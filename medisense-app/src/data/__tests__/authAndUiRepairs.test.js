import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { todayISO, addDays } from "../../shared.jsx";
import { timelineEvents } from "../healthRecords.js";

const sentEmails = [];

vi.mock("resend", () => ({
  Resend: class MockResend {
    constructor(key) {
      this.key = key;
      this.emails = {
        send: async (payload) => {
          sentEmails.push(payload);
          return { data: { id: `mock-email-${sentEmails.length}` }, error: null };
        },
      };
    }
  },
}));

function makeLocalStorageMock() {
  const store = new Map();
  return {
    get length() { return store.size; },
    key(i) { return Array.from(store.keys())[i] ?? null; },
    getItem(k) { return store.has(k) ? store.get(k) : null; },
    setItem(k, v) { store.set(k, String(v)); },
    removeItem(k) { store.delete(k); },
    clear() { store.clear(); },
  };
}

function makeMockRes() {
  const headers = {};
  const res = {
    statusCode: 200,
    headers,
    body: null,
    ended: false,
    setHeader(k, v) { headers[k.toLowerCase()] = v; },
    status(code) { res.statusCode = code; return res; },
    json(data) { res.body = data; return res; },
    end() { res.ended = true; return res; },
  };
  return res;
}

describe("Serverless /api/send-reset-code security & OTP challenge verification", () => {
  const origEnv = { ...process.env };

  beforeEach(() => {
    sentEmails.length = 0;
    process.env.RESEND_API_KEY = "re_test_serverless_key_123456";
    process.env.RESET_TOKEN_SECRET = "test-reset-hmac-secret-at-least-32-chars";
  });

  afterEach(() => {
    process.env = { ...origEnv };
  });

  it("blocks untrusted cross-origin requests and validates methods/emails", async () => {
    const { default: handler } = await import("../../../../api/send-reset-code.js");

    const evilRes = makeMockRes();
    await handler(
      { method: "POST", headers: { origin: "https://evil-phisher.example", host: "medisense.vercel.app" }, body: { email: "a@b.com" } },
      evilRes
    );
    expect(evilRes.statusCode).toBe(403);
    expect(evilRes.headers["access-control-allow-origin"]).toBeUndefined();

    const getRes = makeMockRes();
    await handler({ method: "GET", headers: { host: "medisense.vercel.app" }, body: {} }, getRes);
    expect(getRes.statusCode).toBe(405);
  });

  it("generates OTP server-side without returning code in response, verifies once, and prevents replay/tamper", async () => {
    const { default: handler } = await import("../../../../api/send-reset-code.js");
    const uniqueEmail = `otp-test-${Date.now()}@medisense.test`;

    const sendRes = makeMockRes();
    await handler(
      {
        method: "POST",
        headers: { origin: "https://medisense.vercel.app", host: "medisense.vercel.app" },
        body: { email: uniqueEmail, action: "send" },
      },
      sendRes
    );
    expect(sendRes.statusCode).toBe(200);
    expect(sendRes.body.ok).toBe(true);
    expect(sendRes.body.code).toBeUndefined();
    expect(sendRes.body.devResetToken).toBeUndefined();
    expect(typeof sendRes.body.challenge).toBe("string");
    expect(sentEmails.length).toBe(1);
    expect(sentEmails[0].subject).toBe("MediSense – Password Reset Verification Code");

    // Extract 6-digit OTP emitted to Resend mock email text body (not subject)
    const match = String(sentEmails[0].text || sentEmails[0].html || "").match(/(\d{6})/);
    expect(match).not.toBeNull();
    const realOtp = match[1];

    // Wrong email cannot verify the challenge
    const wrongEmailRes = makeMockRes();
    await handler(
      {
        method: "POST",
        headers: { host: "medisense.vercel.app" },
        body: { action: "verify", email: "other@medisense.test", code: realOtp, challenge: sendRes.body.challenge },
      },
      wrongEmailRes
    );
    expect(wrongEmailRes.statusCode).toBe(400);

    // Correct verification succeeds and returns one-time resetProof (without consuming OTP until final reset)
    const okVerify = makeMockRes();
    await handler(
      {
        method: "POST",
        headers: { host: "medisense.vercel.app" },
        body: { action: "verify", email: uniqueEmail, code: realOtp, challenge: sendRes.body.challenge },
      },
      okVerify
    );
    expect(okVerify.statusCode).toBe(200);
    expect(okVerify.body.verified).toBe(true);
    expect(typeof okVerify.body.resetProof).toBe("string");

    // Final consume succeeds and marks challenge as single-use
    const okConsume = makeMockRes();
    await handler(
      {
        method: "POST",
        headers: { host: "medisense.vercel.app" },
        body: { action: "consume", email: uniqueEmail, resetProof: okVerify.body.resetProof, challenge: sendRes.body.challenge },
      },
      okConsume
    );
    expect(okConsume.statusCode).toBe(200);
    expect(okConsume.body.consumed).toBe(true);

    // Single-use replay is rejected
    const replayRes = makeMockRes();
    await handler(
      {
        method: "POST",
        headers: { host: "medisense.vercel.app" },
        body: { action: "verify", email: uniqueEmail, code: realOtp, challenge: sendRes.body.challenge },
      },
      replayRes
    );
    expect(replayRes.statusCode).toBe(400);
  });
});

describe("Standalone auth hardening & frontend utility repairs", () => {
  beforeEach(() => {
    vi.stubGlobal("localStorage", makeLocalStorageMock());
    globalThis.__MEDISENSE_STANDALONE_TEST__ = true;
  });

  afterEach(() => {
    delete globalThis.__MEDISENSE_STANDALONE_TEST__;
    vi.unstubAllGlobals();
  });

  it("hashes standalone passwords and rejects unregistered emails, wrong demo password, and local_reset_token bypass", async () => {
    const api = await import("../../apiStorage.js");

    // Unregistered login fails instead of creating an account
    await expect(api.login("stranger@nowhere.test", "Anything1!")).rejects.toThrow(/Incorrect email or password/);

    // Demo login requires correct demo password
    await expect(api.login("alex@medisense.demo", "wrongpass")).rejects.toThrow(/Incorrect email or password/);
    const demoUser = await api.login("alex@medisense.demo", "demo1234", "patient");
    expect(demoUser.role).toBe("patient");

    // Register stores salted hash, not plaintext password
    const user = await api.register("Safe User", "safe@medisense.test", "SecretPass123", { role: "patient" });
    expect(user.email).toBe("safe@medisense.test");
    const saved = JSON.parse(globalThis.localStorage.getItem("medisense_local_accounts"));
    expect(saved["safe@medisense.test"].password).toBeUndefined();
    expect(saved["safe@medisense.test"].passwordHash).toMatch(/^sha256\$|fnv\$/);

    // Password check on standalone login rejects bad password and accepts real password
    await expect(api.login("safe@medisense.test", "WrongPass999")).rejects.toThrow(/Incorrect email or password/);
    const signedIn = await api.login("safe@medisense.test", "SecretPass123", "patient");
    expect(signedIn.id).toBe(user.id);

    // Old backdoor token is rejected (both with no active session and when a reset challenge exists)
    await expect(api.resetPassword("local_reset_token", "HackedPass123", "safe@medisense.test")).rejects.toThrow(
      /Reset session expired or not verified/
    );
    globalThis.localStorage.setItem(
      "medisense_reset_challenges",
      JSON.stringify({ "safe@medisense.test": { challenge: "fake.challenge", expiresAt: Date.now() + 60_000 } })
    );
    await expect(api.resetPassword("local_reset_token", "HackedPass123", "safe@medisense.test")).rejects.toThrow(
      /6-digit verification code/
    );
  });

  it("normalizes snake_case and camelCase document metadata and computes local dates/timeline safely", async () => {
    const { normalizeDocumentMeta } = await import("../../apiStorage.js");
    const norm = normalizeDocumentMeta({
      id: "doc-1",
      original_name: "Lab_Panel.pdf",
      mime_type: "application/pdf",
      size_bytes: 20480,
      created_at: "2026-12-10T10:00:00.000Z",
    });
    expect(norm.originalName).toBe("Lab_Panel.pdf");
    expect(norm.mimeType).toBe("application/pdf");
    expect(norm.sizeBytes).toBe(20480);
    expect(norm.createdAt).toBe("2026-12-10T10:00:00.000Z");

    // Local date math produces valid YYYY-MM-DD across month boundaries
    expect(addDays("2026-03-01", -1)).toBe("2026-02-28");
    expect(todayISO()).toMatch(/^\d{4}-\d{2}-\d{2}$/);

    // timelineEvents skips HR/BP events when those measurements are missing
    const partialPatient = {
      logs: [],
      healthRecords: [
        { id: "r1", date: todayISO(), glucose: 105 },
        { id: "r2", date: todayISO(), heartRate: 70, systolic: 118, diastolic: 76 },
      ],
    };
    const events = timelineEvents(partialPatient, { date: todayISO(), days: 1 });
    expect(events.some((e) => e.id === "r1-hr")).toBe(false);
    expect(events.some((e) => e.id === "r1-bp")).toBe(false);
    expect(events.some((e) => e.id === "r2-hr")).toBe(true);
    expect(events.some((e) => e.id === "r2-bp")).toBe(true);
  });

  it("bumps sw.js cache version, bypasses HTTP cache on HTML navigations, enforces no-cache on index in vercel.json, and renders read receipts", async () => {
    const fs = await import("node:fs");
    const path = await import("node:path");
    const appDir = path.resolve(import.meta.dirname, "../../../");
    const rootDir = path.resolve(appDir, "..");

    const swSrc = fs.readFileSync(path.join(appDir, "public/sw.js"), "utf8");
    expect(swSrc).toContain('CACHE_NAME = "medisense-cache-v4"');
    expect(swSrc).toContain('cache: "no-store"');
    expect(swSrc).not.toContain('APP_SHELL = ["/",');

    const rootVercel = JSON.parse(fs.readFileSync(path.join(rootDir, "vercel.json"), "utf8"));
    const htmlRule = rootVercel.headers.find((h) => h.source === "/index.html");
    const rootRule = rootVercel.headers.find((h) => h.source === "/");
    expect(htmlRule?.headers?.[0]?.value).toContain("no-store");
    expect(rootRule?.headers?.[0]?.value).toContain("no-store");

    const msgSrc = fs.readFileSync(path.join(appDir, "src/features/Messaging.jsx"), "utf8");
    expect(msgSrc).toContain("CheckCheck");
    expect(msgSrc).toContain("Read");
    expect(msgSrc).toContain("Sent");
  });
});
