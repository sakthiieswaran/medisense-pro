import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import crypto from "node:crypto";
import { createApp } from "../index.js";
import vercelAiHandler from "../../../api/ai-chat.js";
import vercelHealthHandler from "../../../api/health.js";
import vercelInteractionHandler from "../../../api/interactions/check.js";

const TEST_SECRET = "MaturityTestSecret-LongRandomHexValue-2026-MediSense";
const VALID_ORIGIN = "http://localhost:5173";
const tempDirs = [];

function makeTempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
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

function makeMockRes() {
  const headers = {};
  let statusCode = 200;
  let body = "";
  return {
    setHeader(k, v) {
      headers[k.toLowerCase()] = v;
    },
    status(code) {
      statusCode = code;
      return this;
    },
    json(obj) {
      body = JSON.stringify(obj);
      return this;
    },
    write(chunk) {
      body += chunk;
    },
    end() {
      return this;
    },
    get result() {
      let parsed = {};
      try { parsed = body ? JSON.parse(body) : {}; } catch {}
      return { statusCode, headers, parsed, rawBody: body };
    },
  };
}

function signTestJwt(payload, secret) {
  const hdr = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const body = Buffer.from(JSON.stringify({
    ...payload,
    exp: Math.floor(Date.now() / 1000) + 3600,
  })).toString("base64url");
  const sig = crypto.createHmac("sha256", secret).update(`${hdr}.${body}`).digest("base64url");
  return `${hdr}.${body}.${sig}`;
}

after(() => {
  for (const dir of tempDirs) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

describe("Product Maturity Backend Suite: AI Proxy, Mental Wellbeing, Interactions & Account Sync", () => {
  it("enforces missing key (503), auth (401), cross-patient boundaries (403), SQLite context & PII exclusion, store:false, timeout (504), invalid output (502), and rate limit (429)", async () => {
    const capturedCalls = [];
    let aiBehavior = "ok";

    const mockAiClient = {
      interactions: {
        create: async (params, reqOpts) => {
          capturedCalls.push({ params, reqOpts });
          if (aiBehavior === "timeout") {
            await new Promise((resolve) => setTimeout(resolve, 350));
            return { output_text: "too late" };
          }
          if (aiBehavior === "empty") {
            return { output_text: "", outputs: [] };
          }
          return {
            output_text: "Based on your recorded medications, Metformin is scheduled at 08:00 AM.",
            outputs: [{ type: "text", text: "Based on your recorded medications, Metformin is scheduled at 08:00 AM." }],
          };
        },
      },
    };

    const dirMain = makeTempDir("medisense-ai-main-");
    const app = createApp({
      dbPath: path.join(dirMain, "main.sqlite"),
      uploadsDir: path.join(dirMain, "uploads"),
      nodeEnv: "test",
      jwtSecret: TEST_SECRET,
      corsOrigin: VALID_ORIGIN,
      disableRateLimit: false,
      seedDemo: true,
      aiClient: mockAiClient,
      env: {
        NODE_ENV: "test",
        JWT_SECRET: TEST_SECRET,
        CORS_ORIGIN: VALID_ORIGIN,
        GEMINI_API_KEY: "test-server-key-never-exposed",
        GEMINI_MODEL: "gemini-3.8-flash",
        AI_TIMEOUT_MS: "120",
        ENABLE_OPENFDA_LOOKUP: "false",
      },
    });

    const dirNoKey = makeTempDir("medisense-ai-nokey-");
    const noKeyApp = createApp({
      dbPath: path.join(dirNoKey, "nokey.sqlite"),
      uploadsDir: path.join(dirNoKey, "uploads"),
      nodeEnv: "test",
      jwtSecret: TEST_SECRET,
      corsOrigin: VALID_ORIGIN,
      disableRateLimit: true,
      seedDemo: false,
      env: {
        NODE_ENV: "test",
        JWT_SECRET: TEST_SECRET,
        CORS_ORIGIN: VALID_ORIGIN,
        GEMINI_API_KEY: "",
      },
    });

    const mainSrv = await startServer(app);
    const noKeySrv = await startServer(noKeyApp);

    try {
      // 1. Unauthenticated access rejected with 401
      const unauth = await fetch(`${mainSrv.baseUrl}/api/ai-chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ messages: [{ role: "user", content: "What should I take?" }] }),
      });
      assert.equal(unauth.status, 401);

      // 2. Register user on no-key server -> receives honest 503 AI_NOT_CONFIGURED
      const regNoKey = await fetch(`${noKeySrv.baseUrl}/api/auth/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: "No Key Patient",
          email: "nokey@test.com",
          password: "Password123",
          role: "patient",
          consentPrivacy: true,
          consentHealthProcessing: true,
        }),
      });
      assert.equal(regNoKey.status, 201);
      const noKeyToken = (await regNoKey.json()).token;

      await fetch(`${noKeySrv.baseUrl}/api/privacy/consents`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${noKeyToken}` },
        body: JSON.stringify({ consentType: "ai_assistant", granted: true }),
      });

      const res503 = await fetch(`${noKeySrv.baseUrl}/api/ai-chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${noKeyToken}` },
        body: JSON.stringify({ messages: [{ role: "user", content: "Hello" }] }),
      });
      assert.equal(res503.status, 503);
      const body503 = await res503.json();
      assert.equal(body503.code, "AI_NOT_CONFIGURED");
      assert.ok(!JSON.stringify(body503).includes("test-server-key"));

      // 3. Log in as seeded Patient demo + second unrelated patient on main server
      const demoLogin = await fetch(`${mainSrv.baseUrl}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "alex@medisense.demo", password: process.env.DEMO_PASSWORD || "demo1234", role: "patient" }),
      });
      assert.equal(demoLogin.status, 200);
      const demoBody = await demoLogin.json();
      const demoToken = demoBody.token;

      // Grant AI consent
      await fetch(`${mainSrv.baseUrl}/api/privacy/consents`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${demoToken}` },
        body: JSON.stringify({ consentType: "ai_assistant", granted: true }),
      });

      // Add a private mental wellbeing journal entry and confirm it NEVER goes into Gemini context
      const wbPost = await fetch(`${mainSrv.baseUrl}/api/wellbeing`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${demoToken}` },
        body: JSON.stringify({
          date: "2026-12-10",
          mood: "Low",
          journal: "SUPER_PRIVATE_JOURNAL_SECRET_SHOULD_NOT_BE_SENT_TO_GEMINI",
        }),
      });
      assert.equal(wbPost.status, 201);

      // 4. Successful Gemini Interactions API request with SQLite context & store:false
      const okAi = await fetch(`${mainSrv.baseUrl}/api/ai-chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${demoToken}` },
        body: JSON.stringify({
          stream: false,
          messages: [{ role: "user", content: "What medicines do I take today?" }],
        }),
      });
      assert.equal(okAi.status, 200);
      const okAiJson = await okAi.json();
      assert.match(okAiJson.text, /Metformin/);
      assert.equal(capturedCalls.length, 1);

      const sentParams = capturedCalls[0].params;
      assert.equal(sentParams.model, "gemini-3.8-flash");
      assert.equal(sentParams.store, false);
      assert.equal(sentParams.generation_config?.thinking_level, "low");
      assert.match(sentParams.system_instruction, /Medications/i);
      assert.ok(!sentParams.system_instruction.includes("alex@medisense.demo"), "Must strip email PII from AI context");
      assert.ok(!sentParams.system_instruction.includes("SUPER_PRIVATE_JOURNAL_SECRET_SHOULD_NOT_BE_SENT_TO_GEMINI"), "Must never leak private journal notes into AI context");

      // 5. Cross-patient boundary check (register second user and try reading demo patient context)
      const outsiderReg = await fetch(`${mainSrv.baseUrl}/api/auth/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: "Outsider",
          email: "outsider@test.com",
          password: "Password123",
          role: "patient",
          consentPrivacy: true,
          consentHealthProcessing: true,
        }),
      });
      const outsiderToken = (await outsiderReg.json()).token;
      await fetch(`${mainSrv.baseUrl}/api/privacy/consents`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${outsiderToken}` },
        body: JSON.stringify({ consentType: "ai_assistant", granted: true }),
      });
      const forbiddenCross = await fetch(`${mainSrv.baseUrl}/api/ai-chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${outsiderToken}` },
        body: JSON.stringify({
          stream: false,
          targetPatientId: demoBody.user.id,
          messages: [{ role: "user", content: "Read demo patient meds" }],
        }),
      });
      assert.equal(forbiddenCross.status, 403);

      // 6. Invalid empty response (502 INVALID_AI_RESPONSE)
      aiBehavior = "empty";
      const badResp = await fetch(`${mainSrv.baseUrl}/api/ai-chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${demoToken}` },
        body: JSON.stringify({ stream: false, messages: [{ role: "user", content: "Summarize my health" }] }),
      });
      assert.equal(badResp.status, 502);
      assert.equal((await badResp.json()).code, "INVALID_AI_RESPONSE");

      // 7. Provider timeout (504 AI_TIMEOUT)
      aiBehavior = "timeout";
      const timeoutResp = await fetch(`${mainSrv.baseUrl}/api/ai-chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${demoToken}` },
        body: JSON.stringify({ stream: false, messages: [{ role: "user", content: "Check pressure trend" }] }),
      });
      assert.equal(timeoutResp.status, 504);
      assert.equal((await timeoutResp.json()).code, "AI_TIMEOUT");

      // 8. AI rate limiting (aiLimiter max = 12/min for outsider user)
      aiBehavior = "ok";
      let hit429 = false;
      for (let i = 0; i < 15; i++) {
        const r = await fetch(`${mainSrv.baseUrl}/api/ai-chat`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${outsiderToken}` },
          body: JSON.stringify({ stream: false, messages: [{ role: "user", content: `Ping ${i}` }] }),
        });
        if (r.status === 429) {
          hit429 = true;
          break;
        }
      }
      assert.equal(hit429, true, "AI limiter should reject excessive rapid requests with 429");
    } finally {
      mainSrv.server.closeAllConnections?.();
      noKeySrv.server.closeAllConnections?.();
      mainSrv.server.close();
      noKeySrv.server.close();
    }
  });

  it("validates Vercel serverless /api/ai-chat and /api/interactions/check handlers cleanly", async () => {
    const prevKey = process.env.GEMINI_API_KEY;
    const prevJwt = process.env.JWT_SECRET;
    try {
      process.env.JWT_SECRET = TEST_SECRET;
      delete process.env.GEMINI_API_KEY;

      // Missing auth -> 401
      const resUnauth = makeMockRes();
      await vercelAiHandler({ method: "POST", headers: {}, body: { messages: [{ role: "user", content: "Hi" }] } }, resUnauth);
      assert.equal(resUnauth.result.statusCode, 401);

      // Tampered non-standalone JWT -> 401
      const resBadJwt = makeMockRes();
      await vercelAiHandler(
        {
          method: "POST",
          headers: { authorization: "Bearer eyJinvalid.tampered.token" },
          body: { messages: [{ role: "user", content: "Hi" }] },
        },
        resBadJwt
      );
      assert.equal(resBadJwt.result.statusCode, 401);

      // 14-char standalone demo token (e.g., local_token_p1) accepted even when JWT_SECRET is set, returning 503 if key unset
      const resDemoNoKey = makeMockRes();
      await vercelAiHandler(
        {
          method: "POST",
          headers: { authorization: "Bearer local_token_p1" },
          body: { messages: [{ role: "user", content: "Hi" }] },
        },
        resDemoNoKey
      );
      assert.equal(resDemoNoKey.result.statusCode, 503);
      assert.equal(resDemoNoKey.result.parsed.code, "AI_NOT_CONFIGURED");

      // Empty whitespace message -> 400 INVALID_REQUEST once key check passes
      process.env.GEMINI_API_KEY = "test-placeholder-sufficient-length-key-12345";
      const resEmptyMsg = makeMockRes();
      await vercelAiHandler(
        {
          method: "POST",
          headers: { authorization: "Bearer local_token_p1" },
          body: { messages: [{ role: "user", content: "   " }] },
        },
        resEmptyMsg
      );
      assert.equal(resEmptyMsg.result.statusCode, 400);
      assert.equal(resEmptyMsg.result.parsed.code, "INVALID_REQUEST");

      // Serverless /api/health reports aiConfigured + aiModel without ever exposing GEMINI_API_KEY
      const resHealth = makeMockRes();
      await vercelHealthHandler({ method: "GET", headers: {} }, resHealth);
      assert.equal(resHealth.result.statusCode, 200);
      assert.equal(resHealth.result.parsed.aiConfigured, true);
      assert.equal(resHealth.result.parsed.aiModel, "gemini-3.5-flash-lite");
      assert.ok(!resHealth.result.rawBody.includes("test-placeholder-sufficient-length-key"));
      delete process.env.GEMINI_API_KEY;

      // Valid JWT + missing key -> 503
      const jwt = signTestJwt({ id: "u1", role: "patient" }, TEST_SECRET);
      const resNoKey = makeMockRes();
      await vercelAiHandler(
        {
          method: "POST",
          headers: { authorization: `Bearer ${jwt}` },
          body: { messages: [{ role: "user", content: "Hi" }] },
        },
        resNoKey
      );
      assert.equal(resNoKey.result.statusCode, 503);
      assert.equal(resNoKey.result.parsed.code, "AI_NOT_CONFIGURED");

      // Vercel interactions: duplicate normalized substance -> 400 SAME_SUBSTANCE
      process.env.ENABLE_OPENFDA_LOOKUP = "false";
      const resSame = makeMockRes();
      await vercelInteractionHandler(
        { method: "POST", headers: {}, body: { drugA: "Metformin 500mg", drugB: "metformin" } },
        resSame
      );
      assert.equal(resSame.result.statusCode, 400);
      assert.equal(resSame.result.parsed.code, "SAME_SUBSTANCE");

      // Vercel interactions: multi-substance regimen check
      const resMulti = makeMockRes();
      await vercelInteractionHandler(
        {
          method: "POST",
          headers: {},
          body: { selectedDrugs: ["Warfarin", "Aspirin", "Lisinopril"] },
        },
        resMulti
      );
      assert.equal(resMulti.result.statusCode, 200);
      assert.ok(resMulti.result.parsed.pairWarnings.length >= 1);
      assert.ok(resMulti.result.parsed.curatedMeta.scopeNote);
    } finally {
      if (prevKey !== undefined) process.env.GEMINI_API_KEY = prevKey;
      else delete process.env.GEMINI_API_KEY;
      if (prevJwt !== undefined) process.env.JWT_SECRET = prevJwt;
      else delete process.env.JWT_SECRET;
      delete process.env.ENABLE_OPENFDA_LOOKUP;
    }
  });

  it("enforces Mental Wellbeing daily mood deduplication, Journal CRUD, cross-account isolation, and caregiver privacy protection", async () => {
    const dir = makeTempDir("medisense-wb-");
    const app = createApp({
      dbPath: path.join(dir, "wb.sqlite"),
      uploadsDir: path.join(dir, "uploads"),
      nodeEnv: "test",
      jwtSecret: TEST_SECRET,
      corsOrigin: VALID_ORIGIN,
      disableRateLimit: true,
      seedDemo: false,
    });
    const { server, baseUrl } = await startServer(app);

    try {
      const regA = await fetch(`${baseUrl}/api/auth/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: "Patient A",
          email: "patient.a@wb.test",
          password: "Password123",
          role: "patient",
          consentPrivacy: true,
          consentHealthProcessing: true,
        }),
      });
      const userA = await regA.json();

      const regB = await fetch(`${baseUrl}/api/auth/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: "Patient B",
          email: "patient.b@wb.test",
          password: "Password123",
          role: "patient",
          consentPrivacy: true,
          consentHealthProcessing: true,
        }),
      });
      const userB = await regB.json();

      // Create daily mood check-in
      const firstMood = await fetch(`${baseUrl}/api/wellbeing`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${userA.token}` },
        body: JSON.stringify({ date: "2026-12-11", mood: "Good", stressLevel: 2 }),
      });
      assert.equal(firstMood.status, 201);

      // Duplicate mood on same day rejected with 409 DAILY_MOOD_EXISTS unless replaceDailyMood:true
      const dupMood = await fetch(`${baseUrl}/api/wellbeing`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${userA.token}` },
        body: JSON.stringify({ date: "2026-12-11", mood: "Very good" }),
      });
      assert.equal(dupMood.status, 409);
      assert.equal((await dupMood.json()).code, "DAILY_MOOD_EXISTS");

      const replaceMood = await fetch(`${baseUrl}/api/wellbeing`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${userA.token}` },
        body: JSON.stringify({ date: "2026-12-11", mood: "Very good", replaceDailyMood: true }),
      });
      assert.equal(replaceMood.status, 200);
      assert.equal((await replaceMood.json()).entry.mood, "Very good");

      // Create private journal reflection
      const jCreate = await fetch(`${baseUrl}/api/wellbeing`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${userA.token}` },
        body: JSON.stringify({
          date: "2026-12-11",
          mood: "Good",
          journal: "Morning mindfulness walk helped ease tension",
          tags: ["Walk", "Breathing"],
        }),
      });
      assert.equal(jCreate.status, 201);
      const journalId = (await jCreate.json()).entry.id;

      // Filter retrieval by search query q
      const filtered = await fetch(`${baseUrl}/api/wellbeing?q=mindfulness`, {
        headers: { Authorization: `Bearer ${userA.token}` },
      });
      assert.equal(filtered.status, 200);
      const fBody = await filtered.json();
      assert.equal(fBody.entries.length, 1);
      assert.equal(fBody.entries[0].id, journalId);

      // Edit journal entry
      const jPatch = await fetch(`${baseUrl}/api/wellbeing/${encodeURIComponent(journalId)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${userA.token}` },
        body: JSON.stringify({ journal: "Updated reflection after evening check-in", mood: "Very good" }),
      });
      assert.equal(jPatch.status, 200);
      assert.match((await jPatch.json()).entry.journal, /Updated reflection/);

      // Cross-account isolation: User B cannot view, edit, or delete User A's entries
      const bList = await fetch(`${baseUrl}/api/wellbeing`, {
        headers: { Authorization: `Bearer ${userB.token}` },
      });
      assert.equal((await bList.json()).entries.length, 0);

      const bPatch = await fetch(`${baseUrl}/api/wellbeing/${encodeURIComponent(journalId)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${userB.token}` },
        body: JSON.stringify({ journal: "Tamper attempt" }),
      });
      assert.equal(bPatch.status, 404);

      const bDelete = await fetch(`${baseUrl}/api/wellbeing/${encodeURIComponent(journalId)}`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${userB.token}` },
      });
      assert.equal(bDelete.status, 404);

      // Owner deletes cleanly
      const aDelete = await fetch(`${baseUrl}/api/wellbeing/${encodeURIComponent(journalId)}`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${userA.token}` },
      });
      assert.equal(aDelete.status, 200);
    } finally {
      server.closeAllConnections?.();
      server.close();
    }
  });

  it("enforces cross-device Account Sync optimistic conflict protection (409 SYNC_CONFLICT) & explicit resolution", async () => {
    const dir = makeTempDir("medisense-sync-");
    const app = createApp({
      dbPath: path.join(dir, "sync.sqlite"),
      uploadsDir: path.join(dir, "uploads"),
      nodeEnv: "test",
      jwtSecret: TEST_SECRET,
      corsOrigin: VALID_ORIGIN,
      disableRateLimit: true,
      seedDemo: false,
    });
    const { server, baseUrl } = await startServer(app);

    try {
      const reg = await fetch(`${baseUrl}/api/auth/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: "Sync User",
          email: "sync@test.com",
          password: "Password123",
          role: "patient",
          consentPrivacy: true,
          consentHealthProcessing: true,
        }),
      });
      const { token } = await reg.json();

      // Device 1 writes initial snapshot
      const put1 = await fetch(`${baseUrl}/api/data/medisense_state_v2`, {
        method: "PUT",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ value: JSON.stringify({ version: 1, patients: [{ id: "p1", name: "Sync User", vitals: {} }] }) }),
      });
      assert.equal(put1.status, 200);
      const t1 = (await put1.json()).updatedAt;
      assert.ok(t1);

      // Device 2 reads and updates cleanly with baseUpdatedAt = t1
      await new Promise((r) => setTimeout(r, 15));
      const put2 = await fetch(`${baseUrl}/api/data/medisense_state_v2`, {
        method: "PUT",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          baseUpdatedAt: t1,
          value: JSON.stringify({ version: 2, patients: [{ id: "p1", name: "Sync User", vitals: {} }] }),
        }),
      });
      assert.equal(put2.status, 200);
      const t2 = (await put2.json()).updatedAt;
      assert.ok(t2 >= t1);

      // Stale Device 1 tries pushing using old baseUpdatedAt = t1 -> 409 SYNC_CONFLICT, newer server state preserved
      const stalePut = await fetch(`${baseUrl}/api/data/medisense_state_v2`, {
        method: "PUT",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          baseUpdatedAt: t1,
          value: JSON.stringify({ version: 1.5, patients: [{ id: "p1", name: "Sync User", vitals: {} }] }),
        }),
      });
      assert.equal(stalePut.status, 409);
      const conflictBody = await stalePut.json();
      assert.equal(conflictBody.code, "SYNC_CONFLICT");
      assert.match(conflictBody.serverValue, /"version":2/);

      // Verify server still holds version 2
      const checkGet = await fetch(`${baseUrl}/api/data/medisense_state_v2`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      assert.match((await checkGet.json()).value, /"version":2/);

      // Explicit conflict overwrite resolves cleanly
      const forcePut = await fetch(`${baseUrl}/api/data/medisense_state_v2`, {
        method: "PUT",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          baseUpdatedAt: t1,
          forceOverwrite: true,
          value: JSON.stringify({ version: 3, patients: [{ id: "p1", name: "Sync User", vitals: {} }] }),
        }),
      });
      assert.equal(forcePut.status, 200);
      assert.ok((await forcePut.json()).updatedAt);
    } finally {
      server.closeAllConnections?.();
      server.close();
    }
  });
});
