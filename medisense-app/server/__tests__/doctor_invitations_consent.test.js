import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApp } from "../index.js";
import { buildAuthorizedPatientContext } from "../aiProxy.js";

describe("Consent-Based Doctor–Patient Invitations, Authorization & AI Context", () => {
  let server;
  let baseUrl;
  let tmpDir;
  let db;

  const reg = async (payload) => {
    const r = await fetch(`${baseUrl}/api/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    assert.equal(r.status, 201, `Expected 201 registering ${payload.email}`);
    return r.json();
  };

  let patientA;
  let patientB;
  let doctorA;
  let doctorB;
  let docAUploadedDocId;

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "medisense-consent-"));
    const app = createApp({
      dbPath: path.join(tmpDir, "consent.sqlite"),
      uploadsDir: path.join(tmpDir, "uploads"),
      disableRateLimit: true,
      env: {
        NODE_ENV: "development",
        JWT_SECRET: "consent-test-jwt-secret-min-32-chars-xxxxxxxxxx",
        CORS_ORIGIN: "http://localhost:5173",
        DOCTOR_INVITE_CODE: "CLINIC-CONSENT-2026",
        ENABLE_DEMO_ACCOUNTS: "true",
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

    patientA = await reg({
      name: "Jordan Taylor",
      email: "jordan.taylor@patient.test",
      password: "Password123!",
      role: "patient",
      consentPrivacy: true,
      consentHealthProcessing: true,
    });

    patientB = await reg({
      name: "Sam Rivera",
      email: "sam.rivera@patient.test",
      password: "Password123!",
      role: "patient",
      consentPrivacy: true,
      consentHealthProcessing: true,
    });

    doctorA = await reg({
      name: "Dr. Elena Vance",
      email: "dr.vance@clinic.test",
      password: "Password123!",
      role: "doctor",
      specialty: "Neurology",
      clinic: "MediSense Neurology Center",
      credentials: "MD, FAAN",
      inviteCode: "CLINIC-CONSENT-2026",
      consentPrivacy: true,
      consentHealthProcessing: true,
    });

    doctorB = await reg({
      name: "Dr. Marcus Cole",
      email: "dr.cole@clinic.test",
      password: "Password123!",
      role: "doctor",
      specialty: "Dermatology",
      clinic: "Skin Care Clinic",
      credentials: "MD",
      inviteCode: "CLINIC-CONSENT-2026",
      consentPrivacy: true,
      consentHealthProcessing: true,
    });

    // Patient A saves clinical state + private wellbeing journal entry + PDF upload
    await fetch(`${baseUrl}/api/sync/state`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${patientA.token}` },
      body: JSON.stringify({
        value: {
          patients: [
            {
              id: patientA.user.id,
              name: patientA.user.name,
              age: 42,
              conditions: "Migraine",
              medications: [],
              logs: [],
              healthRecords: [
                {
                  id: "hr-a1",
                  date: "2026-12-10",
                  bpSystolic: 118,
                  bpDiastolic: 76,
                  heartRate: 68,
                  glucose: 94,
                },
              ],
              records: {
                conditions: [{ id: "c1", name: "Migraine" }],
                allergies: [],
                labResults: [{ id: "l1", test: "Vitamin D", result: "34", unit: "ng/mL", date: "2026-12-01" }],
                immunizations: [],
                procedures: [],
              },
              careTeam: [],
              healthShares: [],
            },
          ],
        },
      }),
    });

    await fetch(`${baseUrl}/api/wellbeing`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${patientA.token}` },
      body: JSON.stringify({
        entryDate: "2026-12-10",
        mood: "Good",
        journalText: "Confidential private journal reflection secret phrase",
      }),
    });

    const pdfBuffer = Buffer.from("%PDF-1.4 consent document content\n%%EOF");
    const boundary = "----ConsentBoundary1";
    const body = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="category"\r\n\r\nLab Report\r\n`),
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="panel.pdf"\r\nContent-Type: application/pdf\r\n\r\n`),
      pdfBuffer,
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);
    const up = await fetch(`${baseUrl}/api/documents`, {
      method: "POST",
      headers: { Authorization: `Bearer ${patientA.token}`, "Content-Type": `multipart/form-data; boundary=${boundary}` },
      body,
    }).then((r) => r.json());
    docAUploadedDocId = up.document.id;
  });

  after(() => {
    try { db?.close(); } catch {}
    try { server?.close(); } catch {}
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  });

  it("1. Newly registered patient has zero connected doctors and zero default Dr. Sarah Chen assignment", async () => {
    const careDocsRes = await fetch(`${baseUrl}/api/care/doctors`, {
      headers: { Authorization: `Bearer ${patientA.token}` },
    });
    assert.equal(careDocsRes.status, 200);
    const careDocs = await careDocsRes.json();
    assert.equal(careDocs.doctors.length, 0);
    assert.equal(careDocs.history.length, 0);

    const invRes = await fetch(`${baseUrl}/api/care/invitations`, {
      headers: { Authorization: `Bearer ${patientA.token}` },
    }).then((r) => r.json());
    assert.equal(invRes.invitations.length, 0);

    const relRows = db.prepare("SELECT * FROM doctor_patient_relationships WHERE patient_user_id = ?").all(patientA.user.id);
    assert.equal(relRows.length, 0);

    const aiCtx = buildAuthorizedPatientContext(db, patientA.user);
    assert.ok(aiCtx.contextText.includes("No doctor currently connected"));
    assert.ok(!aiCtx.contextText.includes("Sarah Chen"));
    assert.ok(!aiCtx.contextText.includes("Confidential private journal reflection"));
  });

  it("2. Enforces role boundaries, anti-enumeration search, direct share rejection, and uninvited access blocks", async () => {
    // Patient calling doctor search/invite/roster endpoints -> 403
    const patSearch = await fetch(`${baseUrl}/api/doctor/patients/search?q=${encodeURIComponent(patientB.user.email)}`, {
      headers: { Authorization: `Bearer ${patientA.token}` },
    });
    assert.equal(patSearch.status, 403);

    const patSendInv = await fetch(`${baseUrl}/api/doctor/invitations`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${patientA.token}` },
      body: JSON.stringify({ patientEmail: patientB.user.email }),
    });
    assert.equal(patSendInv.status, 403);

    // Doctor calling patient invitation endpoints -> 403
    const docPatInv = await fetch(`${baseUrl}/api/care/invitations`, {
      headers: { Authorization: `Bearer ${doctorA.token}` },
    });
    assert.equal(docPatInv.status, 403);

    // Uninvited share-doctor attempt without accepted invitation -> 409 INVITATION_REQUIRED
    const directShare = await fetch(`${baseUrl}/api/care/share-doctor`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${patientA.token}` },
      body: JSON.stringify({ doctorEmail: doctorA.user.email, permissions: { vitals: true } }),
    });
    assert.equal(directShare.status, 409);

    // Uninvited doctor cannot access patient chart, documents, or AI context -> 403
    const uninvitedDetail = await fetch(`${baseUrl}/api/doctor/patients/${patientA.user.id}`, {
      headers: { Authorization: `Bearer ${doctorA.token}` },
    });
    assert.equal(uninvitedDetail.status, 403);

    const uninvitedDoc = await fetch(`${baseUrl}/api/documents/${docAUploadedDocId}/content`, {
      headers: { Authorization: `Bearer ${doctorA.token}` },
    });
    assert.equal(uninvitedDoc.status, 403);

    const uninvitedAi = buildAuthorizedPatientContext(db, doctorA.user, { targetPatientId: patientA.user.id });
    assert.equal(uninvitedAi.authorized, false);

    // Doctor search requires exact verified identifier and returns zero clinical fields
    const partialSearch = await fetch(`${baseUrl}/api/doctor/patients/search?q=jordan`, {
      headers: { Authorization: `Bearer ${doctorA.token}` },
    }).then((r) => r.json());
    assert.equal(partialSearch.results.length, 0);

    const exactSearch = await fetch(`${baseUrl}/api/doctor/patients/search?q=${encodeURIComponent(patientA.user.email)}`, {
      headers: { Authorization: `Bearer ${doctorA.token}` },
    }).then((r) => r.json());
    assert.equal(exactSearch.results.length, 1);
    assert.equal(exactSearch.results[0].displayName, "Jordan Taylor");
    assert.ok(exactSearch.results[0].maskedEmail.includes("***"));
    assert.equal(exactSearch.results[0].conditions, undefined);
    assert.equal(exactSearch.results[0].medications, undefined);
  });

  it("3. Handles doctor search -> invite -> token hash storage -> duplicate rejection -> cross-account IDOR -> decline & cancel", async () => {
    const searchRes = await fetch(`${baseUrl}/api/doctor/patients/search?q=${encodeURIComponent(patientA.user.email)}`, {
      headers: { Authorization: `Bearer ${doctorB.token}` },
    }).then((r) => r.json());
    assert.equal(searchRes.results.length, 1);

    // Doctor B invites Patient A
    const invRes = await fetch(`${baseUrl}/api/doctor/invitations`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${doctorB.token}` },
      body: JSON.stringify({
        patientRef: searchRes.results[0].patientRef,
        message: "Dermatology consult invitation",
        proposedPermissions: { medications: true, vitals: false, records: true },
        expiresInDays: 7,
      }),
    });
    assert.equal(invRes.status, 201);
    const invJson = await invRes.json();
    const invBId = invJson.invitation.id;
    assert.equal(invJson.invitation.token, undefined, "Raw invitation token must not be leaked in API responses");

    // DB stores 64-char SHA-256 token_hash only
    const dbInv = db.prepare("SELECT * FROM doctor_invitations WHERE id = ?").get(invBId);
    assert.match(dbInv.token_hash, /^[a-f0-9]{64}$/);
    assert.equal(dbInv.status, "pending");

    // Duplicate pending invitation -> 409
    const dupInv = await fetch(`${baseUrl}/api/doctor/invitations`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${doctorB.token}` },
      body: JSON.stringify({ patientEmail: patientA.user.email }),
    });
    assert.equal(dupInv.status, 409);

    // IDOR: Patient B cannot accept/decline Patient A's invitation
    const idorPatB = await fetch(`${baseUrl}/api/care/invitations/${invBId}/accept`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${patientB.token}` },
      body: JSON.stringify({ permissions: { vitals: true } }),
    });
    assert.equal(idorPatB.status, 404);

    // IDOR: Doctor A cannot cancel Doctor B's invitation
    const idorDocA = await fetch(`${baseUrl}/api/doctor/invitations/${invBId}/cancel`, {
      method: "POST",
      headers: { Authorization: `Bearer ${doctorA.token}` },
    });
    assert.equal(idorDocA.status, 404);

    // Patient A declines Doctor B
    const decRes = await fetch(`${baseUrl}/api/care/invitations/${invBId}/decline`, {
      method: "POST",
      headers: { Authorization: `Bearer ${patientA.token}` },
    });
    assert.equal(decRes.status, 200);

    // Declined doctor view hides note & masks email and still has 403 access
    const docBInvites = await fetch(`${baseUrl}/api/doctor/invitations`, {
      headers: { Authorization: `Bearer ${doctorB.token}` },
    }).then((r) => r.json());
    const declinedRow = docBInvites.invitations.find((x) => x.id === invBId);
    assert.equal(declinedRow.status, "declined");
    assert.equal(declinedRow.message, null);
    assert.ok(declinedRow.patientEmail.includes("***"));

    const docBAccess = await fetch(`${baseUrl}/api/doctor/patients/${patientA.user.id}`, {
      headers: { Authorization: `Bearer ${doctorB.token}` },
    });
    assert.equal(docBAccess.status, 403);

    // Doctor B sends another invite to Patient B, then cancels it
    const invToCancel = await fetch(`${baseUrl}/api/doctor/invitations`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${doctorB.token}` },
      body: JSON.stringify({ patientEmail: patientB.user.email, message: "Cancelable invite" }),
    }).then((r) => r.json());
    const cancelRes = await fetch(`${baseUrl}/api/doctor/invitations/${invToCancel.invitation.id}/cancel`, {
      method: "POST",
      headers: { Authorization: `Bearer ${doctorB.token}` },
    });
    assert.equal(cancelRes.status, 200);

    // Cancelled invitation cannot be accepted
    const acceptCancelled = await fetch(`${baseUrl}/api/care/invitations/${invToCancel.invitation.id}/accept`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${patientB.token}` },
      body: JSON.stringify({ permissions: { vitals: true } }),
    });
    assert.equal(acceptCancelled.status, 409);
  });

  it("4. Rejects expired invitations (HTTP 410)", async () => {
    const invRes = await fetch(`${baseUrl}/api/doctor/invitations`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${doctorA.token}` },
      body: JSON.stringify({ patientEmail: patientB.user.email, expiresInDays: 7 }),
    }).then((r) => r.json());

    // Backdate expiration directly to simulate elapsed TTL
    db.prepare("UPDATE doctor_invitations SET expires_at = '2020-01-01T00:00:00.000Z' WHERE id = ?").run(invRes.invitation.id);

    const acceptExp = await fetch(`${baseUrl}/api/care/invitations/${invRes.invitation.id}/accept`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${patientB.token}` },
      body: JSON.stringify({ permissions: { vitals: true } }),
    });
    assert.equal(acceptExp.status, 410);
    const body = await acceptExp.json();
    assert.equal(body.code, "INVITATION_EXPIRED");

    const updated = db.prepare("SELECT status FROM doctor_invitations WHERE id = ?").get(invRes.invitation.id);
    assert.equal(updated.status, "expired");
  });

  it("5. Accepts invitation, creates scoped consent & relationship, enforces single-use, updates AI context, and immediately revokes access while preserving history", async () => {
    // Doctor A sends invitation to Patient A
    const sendRes = await fetch(`${baseUrl}/api/doctor/invitations`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${doctorA.token}` },
      body: JSON.stringify({
        patientEmail: patientA.user.email,
        message: "Neurology care invitation",
        proposedPermissions: { medications: true, vitals: true, glucose: true, records: true },
      }),
    }).then((r) => r.json());
    const invId = sendRes.invitation.id;

    // Patient A views invitation details (credentials, specialty, clinic)
    const patList = await fetch(`${baseUrl}/api/care/invitations`, {
      headers: { Authorization: `Bearer ${patientA.token}` },
    }).then((r) => r.json());
    const found = patList.invitations.find((x) => x.id === invId);
    assert.equal(found.doctorName, "Dr. Elena Vance");
    assert.equal(found.specialty, "Neurology");
    assert.equal(found.clinic, "MediSense Neurology Center");

    // Patient A explicitly accepts with ONLY vitals & medications (NOT records yet!)
    const accRes = await fetch(`${baseUrl}/api/care/invitations/${invId}/accept`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${patientA.token}` },
      body: JSON.stringify({
        permissions: { medications: true, vitals: true, glucose: false, records: false },
      }),
    });
    assert.equal(accRes.status, 200);

    // Single-use replay on same invitation is rejected (409)
    const replayRes = await fetch(`${baseUrl}/api/care/invitations/${invId}/accept`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${patientA.token}` },
      body: JSON.stringify({ permissions: { records: true } }),
    });
    assert.equal(replayRes.status, 409);

    // Duplicate invitation when already connected is rejected (409 ALREADY_CONNECTED)
    const dupConn = await fetch(`${baseUrl}/api/doctor/invitations`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${doctorA.token}` },
      body: JSON.stringify({ patientEmail: patientA.user.email }),
    });
    assert.equal(dupConn.status, 409);

    // Records scope is initially denied because Patient A excluded records!
    const docDeniedBeforeGrant = await fetch(`${baseUrl}/api/documents/${docAUploadedDocId}/content`, {
      headers: { Authorization: `Bearer ${doctorA.token}` },
    });
    assert.equal(docDeniedBeforeGrant.status, 403);

    // Patient A updates permissions to grant records access
    const patchPerms = await fetch(`${baseUrl}/api/care/doctors/${doctorA.user.id}/permissions`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${patientA.token}` },
      body: JSON.stringify({ permissions: { medications: true, vitals: true, glucose: false, records: true } }),
    });
    assert.equal(patchPerms.status, 200);

    // Now Doctor A can view Patient A's uploaded PDF, prescribe, message, and view AI context
    const docAllowed = await fetch(`${baseUrl}/api/documents/${docAUploadedDocId}/content`, {
      headers: { Authorization: `Bearer ${doctorA.token}` },
    });
    assert.equal(docAllowed.status, 200);

    const rxRes = await fetch(`${baseUrl}/api/doctor/patients/${patientA.user.id}/prescriptions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${doctorA.token}` },
      body: JSON.stringify({
        name: "Sumatriptan",
        dosage: "50",
        unit: "mg",
        frequency: "As needed",
        times: ["09:00"],
      }),
    });
    assert.equal(rxRes.status, 201);

    const msgRes = await fetch(`${baseUrl}/api/messages/${patientA.user.id}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${doctorA.token}` },
      body: JSON.stringify({ text: "Take Sumatriptan only at migraine onset." }),
    });
    assert.equal(msgRes.status, 201);

    // Patient A AI context references Dr. Elena Vance (and NOT Dr. Sarah Chen, and NOT private journal)
    const patAiCtx = buildAuthorizedPatientContext(db, patientA.user);
    assert.ok(patAiCtx.contextText.includes("Dr. Elena Vance"));
    assert.ok(!patAiCtx.contextText.includes("Sarah Chen"));
    assert.ok(!patAiCtx.contextText.includes("Confidential private journal reflection"));

    // Doctor A AI context works while accepted
    const docAiAllowed = buildAuthorizedPatientContext(db, doctorA.user, { targetPatientId: patientA.user.id });
    assert.equal(docAiAllowed.authorized, true);
    assert.ok(!docAiAllowed.contextText.includes("Confidential private journal reflection"));

    // Patient A revokes relationship
    const revokeRes = await fetch(`${baseUrl}/api/care/doctors/${doctorA.user.id}/revoke`, {
      method: "POST",
      headers: { Authorization: `Bearer ${patientA.token}` },
    });
    assert.equal(revokeRes.status, 200);
    const revokeJson = await revokeRes.json();
    assert.equal(revokeJson.revoked, true);
    assert.ok(revokeJson.consentRevokedAt);

    // Immediate revocation blocks ALL future doctor access
    const postRevDetail = await fetch(`${baseUrl}/api/doctor/patients/${patientA.user.id}`, {
      headers: { Authorization: `Bearer ${doctorA.token}` },
    });
    assert.equal(postRevDetail.status, 403);

    const postRevDoc = await fetch(`${baseUrl}/api/documents/${docAUploadedDocId}/content`, {
      headers: { Authorization: `Bearer ${doctorA.token}` },
    });
    assert.equal(postRevDoc.status, 403);

    const postRevMsg = await fetch(`${baseUrl}/api/messages/${patientA.user.id}`, {
      headers: { Authorization: `Bearer ${doctorA.token}` },
    });
    assert.equal(postRevMsg.status, 403);

    const postRevRx = await fetch(`${baseUrl}/api/doctor/patients/${patientA.user.id}/prescriptions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${doctorA.token}` },
      body: JSON.stringify({ name: "Unauthorized Med", dosage: "10", unit: "mg", frequency: "Daily", times: ["08:00"] }),
    });
    assert.equal(postRevRx.status, 403);

    const docAiRevoked = buildAuthorizedPatientContext(db, doctorA.user, { targetPatientId: patientA.user.id });
    assert.equal(docAiRevoked.authorized, false);

    // Historical clinical records remain preserved for Patient A!
    const patSyncState = await fetch(`${baseUrl}/api/sync/state`, {
      headers: { Authorization: `Bearer ${patientA.token}` },
    }).then((r) => r.json());
    const patMedsInDb = db.prepare("SELECT * FROM medications WHERE user_id = ? AND name = 'Sumatriptan'").all(patientA.user.id);
    assert.equal(patMedsInDb.length, 1);
    assert.ok(patSyncState !== undefined);

    const patMsgs = await fetch(`${baseUrl}/api/messages/${patientA.user.id}`, {
      headers: { Authorization: `Bearer ${patientA.token}` },
    }).then((r) => r.json());
    assert.ok(patMsgs.messages.some((m) => m.text.includes("migraine onset")));

    // Patient A AI context returns to "No doctor currently connected"
    const patAiAfterRevoke = buildAuthorizedPatientContext(db, patientA.user);
    assert.ok(patAiAfterRevoke.contextText.includes("No doctor currently connected"));

    // Patient A care/doctors lists 0 active and 1 revoked historical relationship with timestamps
    const afterDoctors = await fetch(`${baseUrl}/api/care/doctors`, {
      headers: { Authorization: `Bearer ${patientA.token}` },
    }).then((r) => r.json());
    assert.equal(afterDoctors.doctors.length, 0);
    assert.equal(afterDoctors.history.length, 1);
    assert.equal(afterDoctors.history[0].status, "revoked");
    assert.ok(afterDoctors.history[0].consentRevokedAt);
  });
});
