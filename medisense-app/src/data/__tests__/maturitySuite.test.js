import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { TOAST_DURATIONS, reduceToastQueue } from "../../shared.jsx";
import { analyzeRegimenLocal, areSameSubstance, INTERACTION_REFERENCE_META } from "../interactions.js";
import {
  getSyncState,
  clearSyncState,
  remoteSet,
  askAI,
  createWellbeingEntry,
  fetchWellbeingEntries,
  initSessionMeta,
} from "../../apiStorage.js";

function createMemoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    get length() { return map.size; },
    key(index) { return Array.from(map.keys())[index] ?? null; },
    getItem(k) { return map.has(k) ? map.get(k) : null; },
    setItem(k, v) { map.set(String(k), String(v)); },
    removeItem(k) { map.delete(String(k)); },
    clear() { map.clear(); },
  };
}

describe("Product Maturity Frontend Suite: Toasts, Interactions, Sync Conflict, Wellbeing & AI Client", () => {
  beforeEach(() => {
    vi.stubGlobal("localStorage", createMemoryStorage());
  });

  afterEach(() => {
    delete globalThis.__MEDISENSE_STANDALONE_TEST__;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("enforces role-based toast durations, duplicate suppression, groupKey consolidation, and max-3 queue cap", () => {
    expect(TOAST_DURATIONS).toEqual({
      success: 2500,
      info: 3000,
      warning: 3500,
      error: 4500,
    });

    const cancelled = [];
    const scheduled = [];
    const hooks = {
      onCancelTimer: (id) => cancelled.push(id),
      onScheduleTimer: (id, dur) => scheduled.push({ id, dur }),
    };

    // Rapid wearable toggle sharing groupKey replaces older state instead of stacking
    let queue = [];
    queue = reduceToastQueue(queue, {
      id: "t1",
      message: "Wearable / smart watch disconnected",
      type: "info",
      duration: TOAST_DURATIONS.info,
      groupKey: "data-source-w1",
      count: 1,
    }, hooks);
    queue = reduceToastQueue(queue, {
      id: "t2",
      message: "Wearable / smart watch connected",
      type: "success",
      duration: TOAST_DURATIONS.success,
      groupKey: "data-source-w1",
      count: 1,
    }, hooks);

    expect(queue).toHaveLength(1);
    expect(queue[0].id).toBe("t2");
    expect(cancelled).toContain("t1");

    // Duplicate message collapses with count = 2
    queue = reduceToastQueue(queue, {
      id: "t3",
      message: "Dose logged",
      type: "success",
      duration: 2500,
      count: 1,
    }, hooks);
    queue = reduceToastQueue(queue, {
      id: "t4",
      message: "Dose logged",
      type: "success",
      duration: 2500,
      count: 1,
    }, hooks);
    expect(queue).toHaveLength(2);
    expect(queue[1].count).toBe(2);

    // Cap at 3 simultaneous items, evicting non-persistent entries
    queue = reduceToastQueue(queue, { id: "t5", message: "Alert 3", type: "warning", duration: 3500, count: 1 }, hooks);
    queue = reduceToastQueue(queue, { id: "t6", message: "Alert 4", type: "error", duration: 4500, count: 1 }, hooks);
    expect(queue).toHaveLength(3);
    expect(queue.map((x) => x.id)).toEqual(["t3", "t5", "t6"]);
  });

  it("prevents comparing normalized identical substances and computes honest multi-substance regimen findings", () => {
    expect(areSameSubstance("Metformin 500mg", "metformin")).toBe(true);
    expect(areSameSubstance("Warfarin", "Aspirin")).toBe(false);
    expect(INTERACTION_REFERENCE_META.curatedRuleCount).toBeGreaterThan(5);

    const analysis = analyzeRegimenLocal(
      ["Warfarin 5mg", "warfarin", "Aspirin 81mg", "VitaminC"],
      [{ allergen: "Penicillin", severity: "Moderate", reaction: "Rash" }],
      ""
    );
    // Deduplicates "Warfarin 5mg" and "warfarin"
    expect(analysis.substances).toHaveLength(3);
    const highRiskPair = analysis.pairResults.find((p) => p.match?.level === "High risk");
    expect(highRiskPair).toBeTruthy();
    expect(highRiskPair.verificationStatus).toBe("verified_curated");
    expect(highRiskPair.sourceUpdatedAt).toBe(INTERACTION_REFERENCE_META.lastReviewed);
  });

  it("tracks Account Sync conflict state without silently discarding server data and resets cleanly on clearSyncState", async () => {
    localStorage.setItem("medisense_auth_token", "valid-jwt-token-placeholder-001");
    localStorage.setItem("medisense_sync_meta", JSON.stringify({
      status: "synced",
      lastSyncedAt: "2026-12-12T00:00:00.000Z",
      serverUpdatedAt: "2026-12-12T00:00:00.000Z",
      conflict: null,
      error: null,
    }));

    vi.stubGlobal("fetch", vi.fn(async () => ({
      ok: false,
      status: 409,
      json: async () => ({
        error: "Newer remote data exists on another device.",
        code: "SYNC_CONFLICT",
        serverUpdatedAt: "2026-12-12T01:00:00.000Z",
        serverValue: JSON.stringify({ patients: [{ name: "Server Copy" }] }),
      }),
    })));

    await expect(remoteSet("medisense_state_v2", JSON.stringify({ patients: [{ name: "Local Copy" }] }))).rejects.toMatchObject({
      status: 409,
      code: "SYNC_CONFLICT",
    });

    const syncAfterConflict = getSyncState();
    expect(syncAfterConflict.status).toBe("conflict");
    expect(syncAfterConflict.conflict.serverUpdatedAt).toBe("2026-12-12T01:00:00.000Z");

    clearSyncState();
    expect(getSyncState().status).not.toBe("conflict");
    expect(getSyncState().conflict).toBeNull();

    // Concurrent same-tab writes serialize so the second write sees the first write's updatedAt
    let callSeq = 0;
    const seenBases = [];
    vi.stubGlobal("fetch", vi.fn(async (_url, opts) => {
      callSeq += 1;
      const body = JSON.parse(opts.body);
      seenBases.push(body.baseUpdatedAt || null);
      if (callSeq === 1) await new Promise((r) => setTimeout(r, 15));
      return {
        ok: true,
        status: 200,
        json: async () => ({ updatedAt: `t-${callSeq}`, syncedAt: `t-${callSeq}` }),
      };
    }));
    await Promise.all([
      remoteSet("medisense_state_v2", JSON.stringify({ step: 1 })),
      remoteSet("medisense_state_v2", JSON.stringify({ step: 2 })),
    ]);
    expect(seenBases).toEqual([null, "t-1"]);
    expect(getSyncState().status).toBe("synced");
  });

  it("handles askAI missing key (503), auth error (401), abort timeout (AI_TIMEOUT), and wellbeing endpoint calls", async () => {
    localStorage.setItem("medisense_auth_token", "local_token_abc123456");
    localStorage.setItem("medisense_auth_user", JSON.stringify({ id: "u1", role: "patient" }));
    initSessionMeta({ id: "u1" });

    // Missing key 503 response maps code cleanly
    vi.stubGlobal("fetch", vi.fn(async (url) => {
      if (String(url).includes("/api/ai-chat")) {
        return {
          ok: false,
          status: 503,
          json: async () => ({ error: "GEMINI_API_KEY missing", code: "AI_NOT_CONFIGURED" }),
        };
      }
      if (String(url).includes("/api/wellbeing")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ entries: [{ id: "w1", mood: "Good", note: "Calm morning" }] }),
        };
      }
      return { ok: true, status: 200, json: async () => ({}) };
    }));

    await expect(
      askAI({ messages: [{ role: "user", content: "Status?" }], patientContext: "meds: Metformin", stream: false })
    ).rejects.toMatchObject({
      status: 503,
      code: "AI_NOT_CONFIGURED",
    });

    const wb = await fetchWellbeingEntries({ q: "Calm" });
    expect(wb.entries).toHaveLength(1);
    expect(wb.entries[0].mood).toBe("Good");

    // Provider abort/timeout surfaces AI_TIMEOUT
    vi.stubGlobal("fetch", vi.fn(async () => {
      const abortErr = new Error("Aborted");
      abortErr.name = "AbortError";
      throw abortErr;
    }));
    await expect(askAI({ messages: [{ role: "user", content: "Hello" }], stream: false })).rejects.toMatchObject({
      code: "AI_TIMEOUT",
    });

    // createWellbeingEntry forwards validated payload
    vi.stubGlobal("fetch", vi.fn(async (url, opts) => {
      expect(String(url)).toContain("/api/wellbeing");
      const parsed = JSON.parse(opts.body);
      expect(parsed.mood).toBe("Very good");
      return { ok: true, status: 201, json: async () => ({ entry: { id: "wb2", ...parsed } }) };
    }));
    const created = await createWellbeingEntry({ date: "2026-12-12", mood: "Very good", journal: "Great rest" });
    expect(created.entry.id).toBe("wb2");
  });

  it("refuses silent local fallback in storagePolyfill when backend connection fails while connected", async () => {
    vi.stubGlobal("window", globalThis);
    if (typeof globalThis.CustomEvent !== "function") {
      vi.stubGlobal("CustomEvent", class CustomEvent { constructor(type, init) { this.type = type; this.detail = init?.detail; } });
    }
    vi.stubGlobal("dispatchEvent", vi.fn());
    localStorage.setItem("medisense_auth_token", "valid-jwt-token-placeholder-002");
    localStorage.setItem("medisense_auth_user", JSON.stringify({ id: "u-conn", role: "patient" }));
    await import("../../storagePolyfill.js");

    // Backend 503 during storage.set must throw instead of silently saving to localStorage only
    vi.stubGlobal("fetch", vi.fn(async () => ({
      ok: false,
      status: 503,
      headers: { get: () => "application/json" },
      json: async () => ({ error: "Database unavailable" }),
    })));
    await expect(globalThis.window.storage.set("medisense_state_v2", JSON.stringify({ patients: [] }))).rejects.toThrow(/Database unavailable/);
    expect(localStorage.getItem("medisense_storage:u-conn:medisense_state_v2")).toBeNull();

    // Backend 503 during storage.get must throw instead of silently falling back to cached localStorage
    localStorage.setItem("medisense_storage:u-conn:medisense_state_v2", JSON.stringify({ patients: [{ name: "Stale Cache" }] }));
    await expect(globalThis.window.storage.get("medisense_state_v2")).rejects.toThrow(/Database unavailable/);
  });
});
