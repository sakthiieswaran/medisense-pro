import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApp } from "../index.js";

describe("Security & Clinical API Repairs Verification", () => {
  let server;
  let baseUrl;
  let tmpDir;
  let db;

  let patientToken;
  let patientUser;
  let patientBToken;
  let doctorToken;
  let doctorUser;
  let strangerDoctorToken;
  let caregiverToken;

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "medisense-repairs-"));
    const app = createApp({
      dbPath: path.join(tmpDir, "repairs.sqlite"),
      uploadsDir: path.join(tmpDir, "uploads"),
      disableRateLimit: true,
      env: {
        NODE_ENV: "development",
        JWT_SECRET: "test-repairs-secret-min-32-chars-xxxxxxxxxxxx",
        CORS_ORIGIN: "http://localhost:5173",
        DOCTOR_INVITE_CODE: "CLINIC-REPAIR-2026",
        ENABLE_DEMO_ACCOUNTS: "false",
        RETURN_DEV_TOKENS: "true",
        ENABLE_OPENFDA_LOOKUP: "false",
      },
    });
    db = app.locals.db;

    await new Promise((resolve) => {
      server = app.listen(0, () => {
        baseUrl = `http://localhost:${server.address().port}`;
        resolve();
      });
    });

    const reg = async (payload) => {
      const r = await fetch(`${baseUrl}/api/auth/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      assert.equal(r.status, 201);
      return r.json();
    };

    const p1 = await reg({
      name: "Patient One",
      email: "pat1@repairs.test",
      password: "Password123!",
      role: "patient",
      consentPrivacy: true,
      consentHealthProcessing: true,
    });
    patientToken = p1.token;
    patientUser = p1.user;

    const p2 = await reg({
      name: "Patient Two",
      email: "pat2@repairs.test",
      password: "Password123!",
      role: "patient",
      consentPrivacy: true,
      consentHealthProcessing: true,
    });
    patientBToken = p2.token;

    const doc = await reg({
      name: "Dr. Carter",
      email: "dr.carter@repairs.test",
      password: "Password123!",
      role: "doctor",
      inviteCode: "CLINIC-REPAIR-2026",
      consentPrivacy: true,
      consentHealthProcessing: true,
    });
    doctorToken = doc.token;
    doctorUser = doc.user;

    const doc2 = await reg({
      name: "Dr. Unrelated",
      email: "dr.other@repairs.test",
      password: "Password123!",
      role: "doctor",
      inviteCode: "CLINIC-REPAIR-2026",
      consentPrivacy: true,
      consentHealthProcessing: true,
    });
    strangerDoctorToken = doc2.token;

    const cg = await reg({
      name: "Caregiver Carol",
      email: "carol.cg@repairs.test",
      password: "Password123!",
      role: "caregiver",
      consentPrivacy: true,
      consentHealthProcessing: true,
    });
    caregiverToken = cg.token;

    // Actively invite caregiver & share with Dr. Carter
    await fetch(`${baseUrl}/api/caregivers/invite`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${patientToken}` },
      body: JSON.stringify({
        email: "carol.cg@repairs.test",
        name: "Caregiver Carol",
        role: "Sister",
        permissions: { medications: true, vitals: true, records: true },
      }),
    });

    const inviteDocRes = await fetch(`${baseUrl}/api/doctor/invitations`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${doctorToken}` },
      body: JSON.stringify({
        patientEmail: "pat1@repairs.test",
        message: "Accept to connect with Dr. Carter",
        proposedPermissions: { medications: true, vitals: true, glucose: true, records: true },
      }),
    });
    const inviteDocBody = await inviteDocRes.json();

    await fetch(`${baseUrl}/api/care/invitations/${inviteDocBody.invitation.id}/accept`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${patientToken}` },
      body: JSON.stringify({
        permissions: { medications: true, vitals: true, glucose: true, records: true },
      }),
    });
  });

  after(() => {
    try { db?.close(); } catch {}
    try { server?.close(); } catch {}
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  });

  it("1. Prevents Caregiver IDOR on /api/messages/:patientId and persists read state", async () => {
    // Active caregiver MUST be denied from private patient-doctor messages
    const cgGet = await fetch(`${baseUrl}/api/messages/${patientUser.id}`, {
      headers: { Authorization: `Bearer ${caregiverToken}` },
    });
    assert.equal(cgGet.status, 403);

    const cgPost = await fetch(`${baseUrl}/api/messages/${patientUser.id}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${caregiverToken}` },
      body: JSON.stringify({ text: "Unauthorized injection" }),
    });
    assert.equal(cgPost.status, 403);

    const cgRead = await fetch(`${baseUrl}/api/messages/${patientUser.id}/read`, {
      method: "POST",
      headers: { Authorization: `Bearer ${caregiverToken}` },
    });
    assert.equal(cgRead.status, 403);

    // Unrelated doctor is denied
    const strDocGet = await fetch(`${baseUrl}/api/messages/${patientUser.id}`, {
      headers: { Authorization: `Bearer ${strangerDoctorToken}` },
    });
    assert.equal(strDocGet.status, 403);

    // Authorized doctor sends message, patient reads and marks it read
    const docSend = await fetch(`${baseUrl}/api/messages/${patientUser.id}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${doctorToken}` },
      body: JSON.stringify({ text: "Take morning dose with food." }),
    });
    assert.equal(docSend.status, 201);
    const sentBody = await docSend.json();
    assert.equal(sentBody.message.read, false);

    const patMarkRead = await fetch(`${baseUrl}/api/messages/${patientUser.id}/read`, {
      method: "POST",
      headers: { Authorization: `Bearer ${patientToken}` },
    });
    assert.equal(patMarkRead.status, 200);
    const readRes = await patMarkRead.json();
    assert.equal(readRes.updated, 1);

    const patMsgs = await fetch(`${baseUrl}/api/messages/${patientUser.id}`, {
      headers: { Authorization: `Bearer ${patientToken}` },
    }).then((r) => r.json());
    assert.equal(patMsgs.messages.length, 1);
    assert.equal(patMsgs.messages[0].read, true);
  });

  it("2. Enforces OTP email binding, 5-attempt lockout, and session_version JWT revocation on password reset", async () => {
    const forgotRes = await fetch(`${baseUrl}/api/auth/forgot-password`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "pat2@repairs.test" }),
    });
    assert.equal(forgotRes.status, 200);
    const { devResetToken } = await forgotRes.json();
    assert.ok(devResetToken);

    // Wrong email paired with Patient 2's valid OTP must fail
    const mismatchRes = await fetch(`${baseUrl}/api/auth/reset-password`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: "pat1@repairs.test",
        token: devResetToken,
        newPassword: "NewPassword99!",
      }),
    });
    assert.equal(mismatchRes.status, 400);

    // 5 wrong OTP guesses lock and clear the token
    for (let i = 1; i <= 5; i += 1) {
      const badTry = await fetch(`${baseUrl}/api/auth/reset-password`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          email: "pat2@repairs.test",
          token: `00000${i}`,
          newPassword: "NewPassword99!",
        }),
      });
      assert.equal(badTry.status, i === 5 ? 429 : 400);
    }

    // Even the original OTP must now fail after lockout
    const postLockTry = await fetch(`${baseUrl}/api/auth/reset-password`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: "pat2@repairs.test",
        token: devResetToken,
        newPassword: "NewPassword99!",
      }),
    });
    assert.equal(postLockTry.status, 400);

    // Issue fresh OTP, reset password, verify old JWT immediately fails with 401
    const forgot2 = await fetch(`${baseUrl}/api/auth/forgot-password`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "pat2@repairs.test" }),
    }).then((r) => r.json());

    const resetOk = await fetch(`${baseUrl}/api/auth/reset-password`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: "pat2@repairs.test",
        token: forgot2.devResetToken,
        newPassword: "UpdatedPassword77!",
      }),
    });
    assert.equal(resetOk.status, 200);

    const oldTokenCheck = await fetch(`${baseUrl}/api/me`, {
      headers: { Authorization: `Bearer ${patientBToken}` },
    });
    assert.equal(oldTokenCheck.status, 401);

    const relogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "pat2@repairs.test", password: "UpdatedPassword77!" }),
    });
    assert.equal(relogin.status, 200);
    const { token: freshToken } = await relogin.json();
    patientBToken = freshToken;
  });

  it("3. Supports doctor prescription edit/delete and relational sync cleanup without duplicates", async () => {
    const createRx = await fetch(`${baseUrl}/api/doctor/patients/${patientUser.id}/prescriptions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${doctorToken}` },
      body: JSON.stringify({ name: "Lisinopril", dosage: "10", unit: "mg", frequency: "Once daily" }),
    });
    assert.equal(createRx.status, 201);
    const { medication } = await createRx.json();

    const patchRx = await fetch(`${baseUrl}/api/doctor/patients/${patientUser.id}/prescriptions/${medication.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${doctorToken}` },
      body: JSON.stringify({ dosage: "20", active: false }),
    });
    assert.equal(patchRx.status, 200);
    const updated = await patchRx.json();
    assert.equal(updated.medication.dosage, "20");
    assert.equal(updated.medication.active, false);

    const delRx = await fetch(`${baseUrl}/api/doctor/patients/${patientUser.id}/prescriptions/${medication.id}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${doctorToken}` },
    });
    assert.equal(delRx.status, 200);

    const dbMed = db.prepare("SELECT id FROM medications WHERE med_id = ?").get(medication.id);
    assert.equal(dbMed, undefined);

    // Save KV state with two vitals + nextVisit + respiratoryRate, then remove and verify cleanup & zero duplicate messages
    const state1 = {
      patients: [
        {
          id: patientUser.id,
          name: patientUser.name,
          healthRecords: [
            { id: "hr1", date: "2026-12-10", heartRate: 72, restingHeartRate: 59, respiratoryRate: 15, systolic: 118, diastolic: 76 },
          ],
          nextVisit: { date: "2026-12-28", time: "09:30", doctorId: doctorUser.id, type: "Follow-up" },
          messages: [{ id: "m1", sender: "patient", text: "Hello clinic", date: "2026-12-10", time: "09:00", read: false }],
        },
      ],
    };
    const put1 = await fetch(`${baseUrl}/api/data/medisense_state_v2`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${patientToken}` },
      body: JSON.stringify({ value: JSON.stringify(state1) }),
    });
    assert.equal(put1.status, 200);

    const rrRows = db.prepare("SELECT * FROM health_measurements WHERE user_id = ? AND metric_type = 'respiratoryRate'").all(patientUser.id);
    const rhrRows = db.prepare("SELECT * FROM health_measurements WHERE user_id = ? AND metric_type = 'restingHeartRate'").all(patientUser.id);
    assert.equal(rrRows.length, 1);
    assert.equal(rhrRows.length, 1);

    // Clear nextVisit & healthRecords, re-save same message m1 twice -> verify stale rows cleaned and message deduplicated
    const state2 = {
      patients: [
        {
          id: patientUser.id,
          name: patientUser.name,
          healthRecords: [],
          nextVisit: null,
          messages: [{ id: "m1", sender: "patient", text: "Hello clinic", date: "2026-12-10", time: "09:00", read: true }],
        },
      ],
    };
    await fetch(`${baseUrl}/api/data/medisense_state_v2`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${patientToken}` },
      body: JSON.stringify({ value: JSON.stringify(state2) }),
    });

    const staleMeasurements = db.prepare("SELECT * FROM health_measurements WHERE user_id = ?").all(patientUser.id);
    assert.equal(staleMeasurements.length, 0);
    const nextAppt = db.prepare("SELECT * FROM appointments WHERE id = ?").get(`${patientUser.id}:next`);
    assert.equal(nextAppt, undefined);
    const msgCount = db.prepare("SELECT * FROM messages WHERE user_id = ? AND body = 'Hello clinic'").all(patientUser.id);
    assert.equal(msgCount.length, 1);
    assert.equal(msgCount[0].is_read, 1);
  });

  it("4. Handles clinic doctors directory, availability locking, cancel release, and doctor share revocation", async () => {
    const docs = await fetch(`${baseUrl}/api/doctors`, {
      headers: { Authorization: `Bearer ${patientToken}` },
    }).then((r) => r.json());
    assert.ok(docs.doctors.some((d) => d.email === "dr.carter@repairs.test"));

    // Future availability slot
    const futureDate = "2027-06-15";
    const slotRes = await fetch(`${baseUrl}/api/doctor/availability`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${doctorToken}` },
      body: JSON.stringify({ date: futureDate, time: "10:30" }),
    });
    assert.equal(slotRes.status, 201);
    const { slot } = await slotRes.json();

    // Patient 1 books slot cleanly
    const book1 = await fetch(`${baseUrl}/api/appointments`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${patientToken}` },
      body: JSON.stringify({
        availabilitySlotId: slot.id,
        visitDate: futureDate,
        visitTime: "10:30",
        doctorId: doctorUser.id,
        doctorName: "Dr. Carter",
      }),
    });
    assert.equal(book1.status, 201);
    const { appointment } = await book1.json();

    // Double booking by Patient 2 fails with 409 Conflict
    const book2 = await fetch(`${baseUrl}/api/appointments`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${patientBToken}` },
      body: JSON.stringify({
        availabilitySlotId: slot.id,
        visitDate: futureDate,
        visitTime: "10:30",
        doctorId: doctorUser.id,
      }),
    });
    assert.equal(book2.status, 409);

    // Doctor cannot delete booked slot
    const delBookedSlot = await fetch(`${baseUrl}/api/doctor/availability/${slot.id}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${doctorToken}` },
    });
    assert.equal(delBookedSlot.status, 409);

    // Patient cannot self-mark appointment completed
    const patComplete = await fetch(`${baseUrl}/api/appointments/${appointment.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${patientToken}` },
      body: JSON.stringify({ status: "completed" }),
    });
    assert.equal(patComplete.status, 403);

    // Patient cancels appointment -> frees availability slot
    const cancelRes = await fetch(`${baseUrl}/api/appointments/${appointment.id}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${patientToken}` },
    });
    assert.equal(cancelRes.status, 200);

    // Now doctor can delete the released slot cleanly
    const delFreeSlot = await fetch(`${baseUrl}/api/doctor/availability/${slot.id}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${doctorToken}` },
    });
    assert.equal(delFreeSlot.status, 200);

    // Verify care doctors list & revocation
    const careDocs = await fetch(`${baseUrl}/api/care/doctors`, {
      headers: { Authorization: `Bearer ${patientToken}` },
    }).then((r) => r.json());
    assert.equal(careDocs.doctors.length, 1);

    const revokeDoc = await fetch(`${baseUrl}/api/care/share-doctor/${doctorUser.id}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${patientToken}` },
    });
    assert.equal(revokeDoc.status, 200);

    // Revoked doctor is blocked from accessing patient chart
    const docDenied = await fetch(`${baseUrl}/api/doctor/patients/${patientUser.id}`, {
      headers: { Authorization: `Bearer ${doctorToken}` },
    });
    assert.equal(docDenied.status, 403);

    // Export includes new fields
    const exp = await fetch(`${baseUrl}/api/data/export`, {
      headers: { Authorization: `Bearer ${patientToken}` },
    }).then((r) => r.json());
    assert.ok(Array.isArray(exp.doctorRelationships));
    assert.ok(Array.isArray(exp.messages));
    assert.ok(Array.isArray(exp.notifications));
    assert.ok(Array.isArray(exp.medicationSchedules));
  });
});
