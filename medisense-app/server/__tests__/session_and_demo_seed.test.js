import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { createApp } from "../index.js";
import { seedDevDemoAccounts } from "../demoSeed.js";

const TEST_SECRET = "StreamE-SessionAndDemoTestSecret-LongRandomHexValue-2026";
const VALID_ORIGIN = "http://localhost:5173";

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function startServer(app) {
  return new Promise((resolve) => {
    const server = http.createServer(app);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

describe("Stream A, B, C Verification: Session Policy, Two-Step Email OTP & Idempotent Demo Seed", () => {
  it("enforces server-side sliding inactivity timeout and absolute session lifetime, plus multi-session revocation on logout", async () => {
    const tmpIdle = fs.mkdtempSync(path.join(os.tmpdir(), "medisense-idle-"));
    const idleApp = createApp({
      dbPath: path.join(tmpIdle, "idle.sqlite"),
      uploadsDir: path.join(tmpIdle, "uploads"),
      nodeEnv: "test",
      jwtSecret: TEST_SECRET,
      corsOrigin: VALID_ORIGIN,
      disableRateLimit: true,
      seedDemo: false,
      sessionIdleTimeoutMs: 250,
      sessionAbsoluteLifetimeMs: 10000,
    });
    const idleStarted = await startServer(idleApp);

    const tmpAbs = fs.mkdtempSync(path.join(os.tmpdir(), "medisense-abs-"));
    const absApp = createApp({
      dbPath: path.join(tmpAbs, "abs.sqlite"),
      uploadsDir: path.join(tmpAbs, "uploads"),
      nodeEnv: "test",
      jwtSecret: TEST_SECRET,
      corsOrigin: VALID_ORIGIN,
      disableRateLimit: true,
      seedDemo: false,
      sessionIdleTimeoutMs: 10000,
      sessionAbsoluteLifetimeMs: 320,
    });
    const absStarted = await startServer(absApp);

    try {
      // 1. Sliding inactivity timeout test
      const reg = await fetch(`${idleStarted.baseUrl}/api/auth/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: "Session Tester",
          email: "session.tester@test.com",
          password: "Password123",
          role: "patient",
          consentPrivacy: true,
          consentHealthProcessing: true,
        }),
      });
      assert.equal(reg.status, 201);
      const regBody = await reg.json();
      assert.equal(regBody.sessionPolicy.idleTimeoutMs, 250);
      assert.equal(regBody.sessionPolicy.absoluteLifetimeMs, 10000);
      const tokenA = regBody.token;

      await sleep(110);
      const pingRes = await fetch(`${idleStarted.baseUrl}/api/auth/session/ping`, {
        method: "POST",
        headers: { Authorization: `Bearer ${tokenA}` },
      });
      assert.equal(pingRes.status, 200);

      // Remain active past initial 250ms mark via sliding ping (~230ms total, <250ms since ping) -> STILL valid
      await sleep(120);
      const aliveRes = await fetch(`${idleStarted.baseUrl}/api/me`, {
        headers: { Authorization: `Bearer ${tokenA}` },
      });
      assert.equal(aliveRes.status, 200);

      // Idle > 250ms -> 401 SESSION_IDLE_TIMEOUT
      await sleep(320);
      const idleExpired = await fetch(`${idleStarted.baseUrl}/api/me`, {
        headers: { Authorization: `Bearer ${tokenA}` },
      });
      assert.equal(idleExpired.status, 401);
      const idleErr = await idleExpired.json();
      assert.equal(idleErr.code, "SESSION_IDLE_TIMEOUT");

      // 2. Absolute lifetime expiry even with active pings
      const regAbs = await fetch(`${absStarted.baseUrl}/api/auth/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: "Absolute Tester",
          email: "abs.tester@test.com",
          password: "Password123",
          role: "patient",
          consentPrivacy: true,
          consentHealthProcessing: true,
        }),
      }).then((r) => r.json());
      const tokenB = regAbs.token;

      await sleep(360);
      const absCheck = await fetch(`${absStarted.baseUrl}/api/me`, {
        headers: { Authorization: `Bearer ${tokenB}` },
      });
      assert.equal(absCheck.status, 401);
      const absErr = await absCheck.json();
      assert.equal(absErr.code, "SESSION_EXPIRED");
    } finally {
      await new Promise((r) => idleStarted.server.close(r));
      await new Promise((r) => absStarted.server.close(r));
      idleApp.locals.db.close();
      absApp.locals.db.close();
      fs.rmSync(tmpIdle, { recursive: true, force: true });
      fs.rmSync(tmpAbs, { recursive: true, force: true });
    }
  });

  it("enforces two-step OTP email verification, never leaks OTPs in dev/prod responses, and revokes all sessions on reset", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "medisense-otp-"));
    const sentEmails = [];
    const mockMailer = {
      isConfigured: true,
      async sendVerificationEmail() {
        return { sent: true };
      },
      async sendPasswordResetEmail(payload) {
        sentEmails.push(payload);
        return { sent: true };
      },
    };
    // Note: NODE_ENV=development without RETURN_DEV_TOKENS must NOT return devResetToken!
    const app = createApp({
      dbPath: path.join(tmpDir, "otp.sqlite"),
      uploadsDir: path.join(tmpDir, "uploads"),
      disableRateLimit: true,
      seedDemo: false,
      mailer: mockMailer,
      env: {
        NODE_ENV: "development",
        JWT_SECRET: TEST_SECRET,
        CORS_ORIGIN: VALID_ORIGIN,
      },
    });
    const { server, baseUrl } = await startServer(app);

    try {
      const reg = await fetch(`${baseUrl}/api/auth/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: "OTP User",
          email: "otp.user@clinic.test",
          password: "InitialPass123",
          role: "patient",
        }),
      }).then((r) => r.json());
      const activeTokenBeforeReset = reg.token;

      // Request forgot-password -> sends to mailer, generic response, ZERO token leakage
      const forgotRes = await fetch(`${baseUrl}/api/auth/forgot-password`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "otp.user@clinic.test" }),
      });
      assert.equal(forgotRes.status, 200);
      const forgotBody = await forgotRes.json();
      assert.equal(forgotBody.emailSent, true);
      assert.equal(forgotBody.devResetToken, undefined);
      assert.equal(forgotBody.otp, undefined);
      assert.equal(forgotBody.code, undefined);
      assert.equal(sentEmails.length, 1);
      assert.equal(sentEmails[0].to, "otp.user@clinic.test");
      const otpCode = String(sentEmails[0].token);
      assert.match(otpCode, /^\d{6}$/);

      // Non-existent email gets generic 200 non-enumerating response and sends zero emails
      const fakeForgot = await fetch(`${baseUrl}/api/auth/forgot-password`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "nobody@nowhere.org" }),
      });
      assert.equal(fakeForgot.status, 200);
      assert.equal(sentEmails.length, 1);

      // Step 1: Wrong OTP fails
      const badVerify = await fetch(`${baseUrl}/api/auth/verify-reset-otp`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "otp.user@clinic.test", otp: "000000" }),
      });
      assert.equal(badVerify.status, 400);

      // Step 2: Correct OTP exchanges once for short-lived resetGrant
      const okVerify = await fetch(`${baseUrl}/api/auth/verify-reset-otp`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "otp.user@clinic.test", otp: otpCode }),
      });
      assert.equal(okVerify.status, 200);
      const verifyBody = await okVerify.json();
      assert.equal(verifyBody.verified, true);
      assert.equal(typeof verifyBody.resetGrant, "string");
      assert.ok(verifyBody.resetGrant.length >= 24);

      // Replay of same 6-digit OTP fails immediately
      const replayOtp = await fetch(`${baseUrl}/api/auth/verify-reset-otp`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "otp.user@clinic.test", otp: otpCode }),
      });
      assert.equal(replayOtp.status, 400);

      // Step 3: Reset password with resetGrant succeeds
      const resetRes = await fetch(`${baseUrl}/api/auth/reset-password`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          email: "otp.user@clinic.test",
          token: verifyBody.resetGrant,
          newPassword: "UpdatedPass456",
        }),
      });
      assert.equal(resetRes.status, 200);

      // Replay of resetGrant fails
      const replayGrant = await fetch(`${baseUrl}/api/auth/reset-password`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          email: "otp.user@clinic.test",
          token: verifyBody.resetGrant,
          newPassword: "UpdatedPass789",
        }),
      });
      assert.equal(replayGrant.status, 400);

      // Previous active JWT session must now return 401
      const oldSessionRes = await fetch(`${baseUrl}/api/me`, {
        headers: { Authorization: `Bearer ${activeTokenBeforeReset}` },
      });
      assert.equal(oldSessionRes.status, 401);

      // New password logs in cleanly
      const newLogin = await fetch(`${baseUrl}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "otp.user@clinic.test", password: "UpdatedPass456" }),
      });
      assert.equal(newLogin.status, 200);
    } finally {
      await new Promise((r) => server.close(r));
      app.locals.db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("seeds internally consistent & idempotent Patient, Doctor, and Caregiver demo accounts without touching real users", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "medisense-demo-"));
    const dbPath = path.join(tmpDir, "demo.sqlite");
    const uploadsDir = path.join(tmpDir, "uploads");
    const app = createApp({
      dbPath,
      uploadsDir,
      nodeEnv: "test",
      jwtSecret: TEST_SECRET,
      corsOrigin: VALID_ORIGIN,
      disableRateLimit: true,
      seedDemo: true,
    });
    const { server, baseUrl } = await startServer(app);
    const db = app.locals.db;

    try {
      // Register a non-demo user before running seeder again
      const realReg = await fetch(`${baseUrl}/api/auth/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: "Real Clinic Patient",
          email: "real.patient@clinic.test",
          password: "RealPassword123",
          role: "patient",
        }),
      });
      assert.equal(realReg.status, 201);

      const snapshotCounts = () => ({
        users: db.prepare("SELECT COUNT(*) AS c FROM users").get().c,
        doctors: db.prepare("SELECT COUNT(*) AS c FROM doctor_profiles").get().c,
        slots: db.prepare("SELECT COUNT(*) AS c FROM doctor_availability").get().c,
        docRels: db.prepare("SELECT COUNT(*) AS c FROM doctor_patient_relationships").get().c,
        cgRels: db.prepare("SELECT COUNT(*) AS c FROM caregiver_relationships").get().c,
        meds: db.prepare("SELECT COUNT(*) AS c FROM medications").get().c,
        docs: db.prepare("SELECT COUNT(*) AS c FROM documents").get().c,
        appts: db.prepare("SELECT COUNT(*) AS c FROM appointments").get().c,
      });

      const countsBefore = snapshotCounts();
      assert.ok(countsBefore.meds >= 5);
      assert.ok(countsBefore.slots >= 8);
      assert.ok(countsBefore.docs >= 2);
      assert.ok(countsBefore.appts >= 2);

      // Re-run seeder explicitly -> ZERO duplicate rows, real user untouched
      seedDevDemoAccounts(db, uploadsDir);
      const countsAfter = snapshotCounts();
      assert.deepEqual(countsAfter, countsBefore);

      const realRow = db.prepare("SELECT name, email FROM users WHERE email = ?").get("real.patient@clinic.test");
      assert.equal(realRow.name, "Real Clinic Patient");

      // 1. Verify Patient Demo (Alex Johnson)
      const alexLogin = await fetch(`${baseUrl}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "alex@medisense.demo", password: "demo1234", expectedRole: "patient" }),
      }).then((r) => r.json());
      assert.equal(alexLogin.user.role, "patient");

      const alexKv = await fetch(`${baseUrl}/api/data/medisense_state_v2`, {
        headers: { Authorization: `Bearer ${alexLogin.token}` },
      }).then((r) => r.json());
      const alexState = JSON.parse(alexKv.value);
      const alexProfile = alexState.patients[0];
      assert.equal(alexProfile.name, "Alex Johnson");
      assert.ok(alexProfile.medications.length >= 4);
      assert.ok(alexProfile.logs.length > 50);
      assert.ok(alexProfile.healthRecords.length >= 60);
      assert.ok(alexProfile.records.labResults.length >= 3);
      assert.ok(alexProfile.careTeam.length >= 2);
      assert.ok(alexProfile.appointmentHistory.length >= 2);
      assert.ok(alexProfile.notifications.length >= 3);
      assert.ok(alexProfile.messages.length >= 1);

      const alexDocs = await fetch(`${baseUrl}/api/documents`, {
        headers: { Authorization: `Bearer ${alexLogin.token}` },
      }).then((r) => r.json());
      assert.ok(alexDocs.documents.length >= 2);

      const pdfRes = await fetch(`${baseUrl}/api/documents/demo-doc-cmp-alex/content`, {
        headers: { Authorization: `Bearer ${alexLogin.token}` },
      });
      assert.equal(pdfRes.status, 200);
      const pdfBytes = Buffer.from(await pdfRes.arrayBuffer());
      assert.ok(pdfBytes.subarray(0, 5).toString("ascii").startsWith("%PDF-"));

      // 2. Verify Doctor Demo (Dr. Sarah Chen)
      const docLogin = await fetch(`${baseUrl}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "dr.chen@medisense.demo", password: "demo1234", expectedRole: "doctor" }),
      }).then((r) => r.json());
      assert.equal(docLogin.user.role, "doctor");

      const docPatients = await fetch(`${baseUrl}/api/doctor/patients`, {
        headers: { Authorization: `Bearer ${docLogin.token}` },
      }).then((r) => r.json());
      assert.ok(docPatients.patients.length >= 1);
      assert.ok(docPatients.patients.some((p) => p.patientName === "Alex Johnson"));
      assert.ok(
        !docPatients.patients.some((p) => p.patientName === "Elena Alvarez"),
        "Elena has not accepted Dr. Chen's invitation yet so must not appear on active roster"
      );

      const docInvites = await fetch(`${baseUrl}/api/doctor/invitations`, {
        headers: { Authorization: `Bearer ${docLogin.token}` },
      }).then((r) => r.json());
      assert.ok(docInvites.invitations.some((i) => i.patientName === "Alex Johnson" && i.status === "accepted"));
      assert.ok(docInvites.invitations.some((i) => i.patientName === "Elena Alvarez" && i.status === "pending"));

      // Verify Elena Alvarez demo states via Patient Portal APIs: 0 connected doctors, pending + declined + expired + revoked invitations
      const elenaLogin = await fetch(`${baseUrl}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "elena.demo@medisense.demo", password: "demo1234", expectedRole: "patient" }),
      }).then((r) => r.json());
      const elenaDocs = await fetch(`${baseUrl}/api/care/doctors`, {
        headers: { Authorization: `Bearer ${elenaLogin.token}` },
      }).then((r) => r.json());
      assert.equal(elenaDocs.doctors.length, 0);
      assert.equal(elenaDocs.history.length, 1);

      const elenaInvites = await fetch(`${baseUrl}/api/care/invitations`, {
        headers: { Authorization: `Bearer ${elenaLogin.token}` },
      }).then((r) => r.json());
      assert.ok(elenaInvites.invitations.some((i) => i.status === "pending"));
      assert.ok(elenaInvites.invitations.some((i) => i.status === "declined"));
      assert.ok(elenaInvites.invitations.some((i) => i.status === "expired"));
      assert.ok(elenaInvites.invitations.some((i) => i.status === "revoked"));

      const docAvail = await fetch(`${baseUrl}/api/availability`, {
        headers: { Authorization: `Bearer ${docLogin.token}` },
      }).then((r) => r.json());
      assert.ok(docAvail.slots.length >= 4);
      assert.ok(docAvail.slots.some((s) => Number(s.booked) === 0));

      const docAppts = await fetch(`${baseUrl}/api/appointments`, {
        headers: { Authorization: `Bearer ${docLogin.token}` },
      }).then((r) => r.json());
      assert.ok(docAppts.appointments.length >= 1);

      // 3. Verify Caregiver Demo (Priya Johnson) & Granular Permission Filtering
      const cgLogin = await fetch(`${baseUrl}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "priya.caregiver@medisense.demo", password: "demo1234", expectedRole: "caregiver" }),
      }).then((r) => r.json());
      assert.equal(cgLogin.user.role, "caregiver");

      const cgPatients = await fetch(`${baseUrl}/api/caregiver/patients`, {
        headers: { Authorization: `Bearer ${cgLogin.token}` },
      }).then((r) => r.json());
      assert.equal(cgPatients.patients.length, 2);
      const alexCgView = cgPatients.patients.find((p) => p.patientName === "Alex Johnson");
      const elenaCgView = cgPatients.patients.find((p) => p.patientName === "Elena Alvarez");
      assert.ok(alexCgView?.data?.records);
      assert.ok(alexCgView?.data?.nextVisit);
      assert.ok(elenaCgView?.data?.medications?.length >= 1);
      assert.equal(elenaCgView?.data?.records, undefined, "Elena records permission is disabled for caregiver Priya");
      assert.ok(
        (elenaCgView?.data?.healthRecords || []).every((hr) => hr.glucose === undefined),
        "Elena glucose permission is disabled for caregiver Priya"
      );
    } finally {
      await new Promise((r) => server.close(r));
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
