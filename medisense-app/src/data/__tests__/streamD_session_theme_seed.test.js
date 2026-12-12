import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { buildSeedData } from "../seed.js";
import { readInitialTheme } from "../../shared.jsx";

const mockResendSent = [];

vi.mock("resend", () => ({
  Resend: class MockResend {
    constructor(key) {
      this.key = key;
      this.emails = {
        send: async (payload) => {
          mockResendSent.push(payload);
          return { data: { id: `mock-stream-d-${mockResendSent.length}` }, error: null };
        },
      };
    }
  },
}));

function createMemoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    get length() {
      return map.size;
    },
    key(index) {
      return Array.from(map.keys())[index] ?? null;
    },
    getItem(k) {
      return map.has(k) ? map.get(k) : null;
    },
    setItem(k, v) {
      map.set(String(k), String(v));
    },
    removeItem(k) {
      map.delete(String(k));
    },
    clear() {
      map.clear();
    },
  };
}

describe("Stream D: Theme initialization default, session policy & expanded demo seed", () => {
  beforeEach(() => {
    vi.stubGlobal("localStorage", createMemoryStorage());
  });

  afterEach(() => {
    delete globalThis.__MEDISENSE_STANDALONE_TEST__;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("defaults to light theme on fresh visits regardless of OS dark preference, and preserves explicit saved dark/light settings", () => {
    // Fresh empty storage -> strictly 'light' even if matchMedia matches dark
    vi.stubGlobal("window", {
      matchMedia: () => ({ matches: true }),
    });
    expect(readInitialTheme(createMemoryStorage())).toBe("light");

    // Explicitly saved dark preference in root key persists across refresh
    expect(readInitialTheme(createMemoryStorage({ medisense_theme_v1: "dark" }))).toBe("dark");
    // Explicitly saved light preference persists
    expect(readInitialTheme(createMemoryStorage({ medisense_theme_v1: "light" }))).toBe("light");
    // Legacy user-scoped theme preference fallback works
    expect(readInitialTheme(createMemoryStorage({ "medisense_storage:p1:medisense_theme_v1": '"dark"' }))).toBe("dark");
  });

  it("tracks 30-minute inactivity & 12-hour absolute lifetime, syncs cross-tab logout, and clears scoped PHI cache on expire", async () => {
    globalThis.__MEDISENSE_STANDALONE_TEST__ = true;
    const store = globalThis.localStorage;
    store.setItem("medisense_storage:p99:medisense_state_v2", JSON.stringify({ secret: "phi" }));
    store.setItem("medisense_storage:anon:medisense_state_v2", JSON.stringify({ secret: "anon" }));

    const listeners = [];
    const dispatches = [];
    vi.stubGlobal("window", {
      addEventListener: (ev, cb) => listeners.push({ ev, cb }),
      removeEventListener: (ev, cb) => {
        const idx = listeners.findIndex((l) => l.ev === ev && l.cb === cb);
        if (idx >= 0) listeners.splice(idx, 1);
      },
      dispatchEvent: (ev) => dispatches.push(ev),
    });

    const api = await import("../../apiStorage.js");
    const t0 = 1_700_000_000_000;
    const meta = api.initSessionMeta({ id: "p99" }, null, t0);
    expect(meta.idleTimeoutMs).toBe(30 * 60 * 1000);
    expect(meta.absoluteLifetimeMs).toBe(12 * 60 * 60 * 1000);

    // Within idle & lifetime -> valid
    expect(api.checkSessionValidity(t0 + 10 * 60 * 1000).valid).toBe(true);

    // Exceeding 30 minutes of inactivity -> idle expiration
    const idleCheck = api.checkSessionValidity(t0 + 31 * 60 * 1000);
    expect(idleCheck.valid).toBe(false);
    expect(idleCheck.reason).toBe("idle");

    // Touching activity keeps within idle window, until 12-hour absolute limit expires
    api.touchSessionActivity(t0 + 11.9 * 60 * 60 * 1000, { force: true });
    const absCheck = api.checkSessionValidity(t0 + 12.1 * 60 * 60 * 1000);
    expect(absCheck.valid).toBe(false);
    expect(absCheck.reason).toBe("absolute");

    // Cross-tab storage removal triggers LOGOUT sync callback
    const syncedEvents = [];
    const unsub = api.subscribeAuthSync((e) => syncedEvents.push(e));
    const storageListener = listeners.find((l) => l.ev === "storage");
    expect(storageListener).toBeTruthy();
    storageListener.cb({ key: "medisense_auth_token", oldValue: "tok", newValue: null });
    expect(syncedEvents.some((e) => e.type === "LOGOUT")).toBe(true);
    unsub();

    // Scoped PHI cache cleanup removes patient state cleanly
    api.clearScopedUserStorage("p99");
    expect(store.getItem("medisense_storage:p99:medisense_state_v2")).toBeNull();
    expect(store.getItem("medisense_storage:anon:medisense_state_v2")).toBeNull();
  });

  it("supports complete two-step OTP verify + password reset workflow via verifyResetOtp & resetPassword", async () => {
    globalThis.__MEDISENSE_STANDALONE_TEST__ = true;
    mockResendSent.length = 0;
    const { default: handler } = await import("../../../../api/send-reset-code.js");
    process.env.RESEND_API_KEY = "re_test_stream_e_mock_123456";
    process.env.RESEND_FROM_EMAIL = "MediSense <onboarding@resend.dev>";

    vi.stubGlobal("fetch", async (url, init = {}) => {
      if (String(url) === "/api/send-reset-code") {
        let statusCode = 200;
        let jsonBody = {};
        await handler(
          { method: "POST", headers: { host: "localhost:5173" }, body: JSON.parse(init.body || "{}") },
          {
            setHeader() {},
            status(code) {
              statusCode = code;
              return this;
            },
            json(payload) {
              jsonBody = payload;
              return this;
            },
            end() {
              return this;
            },
          }
        );
        return { ok: statusCode >= 200 && statusCode < 300, status: statusCode, json: async () => jsonBody };
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    });

    const api = await import("../../apiStorage.js");
    await api.register("Flow Tester", "flow.tester@gmail.com", "OldPassword123", { role: "patient" });
    await api.logout();

    const forgotRes = await api.forgotPassword("flow.tester@gmail.com");
    expect(forgotRes.emailSent).toBe(true);
    expect(mockResendSent.length).toBe(1);
    expect(mockResendSent[0].to).toEqual(["flow.tester@gmail.com"]);
    expect(mockResendSent[0].subject).toBe("MediSense – Password Reset Verification Code");

    const otp = mockResendSent[0].text.match(/(\d{6})/)?.[1];
    expect(otp).toMatch(/^\d{6}$/);

    // Verify OTP -> grants reset token
    const verifyRes = await api.verifyResetOtp("flow.tester@gmail.com", otp);
    expect(verifyRes.verified).toBe(true);
    expect(typeof verifyRes.resetGrant).toBe("string");

    // Reset password using resetGrant
    const resetRes = await api.resetPassword(verifyRes.resetGrant, "NewPassword456", "flow.tester@gmail.com");
    expect(resetRes.ok).toBe(true);

    // Old password rejected, new password accepted
    await expect(api.login("flow.tester@gmail.com", "OldPassword123")).rejects.toThrow(/Incorrect email or password/);
    const signedIn = await api.login("flow.tester@gmail.com", "NewPassword456");
    expect(signedIn.email).toBe("flow.tester@gmail.com");
  });

  it("populates comprehensive consistent patient & doctor demo records in buildSeedData()", () => {
    const data = buildSeedData();
    expect(data.patients.length).toBeGreaterThanOrEqual(3);
    const alex = data.patients.find((p) => p.id === "p1");
    expect(alex).toBeTruthy();
    expect(alex.name).toBe("Alex Johnson");
    expect(typeof alex.emergencyContact).toBe("object");
    expect(alex.emergencyContact.name).toBe("Priya Johnson");
    expect(alex.medications.length).toBeGreaterThanOrEqual(4);
    expect(alex.careTeam.length).toBeGreaterThanOrEqual(2);
    expect(alex.appointmentHistory.length).toBeGreaterThanOrEqual(1);
    expect(alex.nextVisit).toBeTruthy();

    const elena = data.patients.find((p) => p.id === "p2");
    expect(elena).toBeTruthy();
    expect(elena.name).toBe("Elena Alvarez");
    expect(elena.medications.length).toBeGreaterThanOrEqual(1);
  });
});
