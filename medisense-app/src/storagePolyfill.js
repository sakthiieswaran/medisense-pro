/**
 * Polyfill for window.storage — the persistence API MediSenseApp.jsx is
 * written against (Claude's artifact runtime). This makes the exact same
 * app code work in a normal browser.
 *
 * Two-tier storage:
 *  1. If the person has connected a MediSense account (see Profile &
 *     Settings → Account Sync), reads/writes are mirrored to the real
 *     backend in /server — a Node/Express API with bcrypt-hashed
 *     credentials and a persistent per-user data store.
 *  2. localStorage is always the source of truth for "does this work right
 *     now, offline, with zero setup" — every write lands there first and
 *     every read falls back to it if the backend is unreachable or the
 *     person hasn't connected an account. Personal vs shared data both map
 *     to localStorage here since backend "sharing" isn't part of this demo.
 */
import { isConnected, remoteGet, remoteSet, remoteDelete, remoteList, getCachedUser } from "./apiStorage.js";

const PREFIX = "medisense_storage:";

function scopedPrefix() {
  const user = getCachedUser();
  return user?.id ? `${PREFIX}${user.id}:` : `${PREFIX}anon:`;
}

function scopedKey(key) {
  return scopedPrefix() + key;
}

function readAll() {
  const out = {};
  const activePrefix = scopedPrefix();
  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i);
    if (key && key.startsWith(activePrefix)) {
      out[key.slice(activePrefix.length)] = localStorage.getItem(key);
    }
  }
  return out;
}

window.storage = {
  lastSyncError: null,

  async get(key) {
    if (isConnected()) {
      try {
        const remote = await remoteGet(key);
        window.storage.lastSyncError = null;
        localStorage.setItem(scopedKey(key), remote.value);
        return remote;
      } catch (err) {
        if (err?.status !== 404) {
          window.storage.lastSyncError = err;
          if (typeof window !== "undefined") {
            window.dispatchEvent(
              new CustomEvent("medisense:sync-status", {
                detail: { ok: false, key, error: err?.message || "Failed to reach backend server." },
              })
            );
          }
          throw err;
        }
        // 404 = key not yet stored on server for a brand-new user
      }
    }
    const raw = localStorage.getItem(scopedKey(key));
    if (raw === null) throw new Error(`Key not found: ${key}`);
    return { key, value: raw, shared: false };
  },

  async set(key, value) {
    if (isConnected()) {
      try {
        const res = await remoteSet(key, value);
        window.storage.lastSyncError = null;
        localStorage.setItem(scopedKey(key), value);
        if (typeof window !== "undefined") {
          window.dispatchEvent(
            new CustomEvent("medisense:sync-status", {
              detail: {
                ok: true,
                key,
                updatedAt: res?.updatedAt || new Date().toISOString(),
              },
            })
          );
        }
        return { key, value, shared: false, updatedAt: res?.updatedAt };
      } catch (err) {
        window.storage.lastSyncError = err;
        if (typeof window !== "undefined") {
          window.dispatchEvent(
            new CustomEvent("medisense:sync-status", {
              detail: {
                ok: false,
                conflict: err.code === "SYNC_CONFLICT",
                key,
                error: err.message,
                serverUpdatedAt: err.serverUpdatedAt || null,
              },
            })
          );
        }
        throw err;
      }
    }
    localStorage.setItem(scopedKey(key), value);
    return { key, value, shared: false };
  },

  async delete(key) {
    const target = scopedKey(key);
    const existed = localStorage.getItem(target) !== null;
    if (isConnected()) {
      await remoteDelete(key);
    }
    localStorage.removeItem(target);
    return { key, deleted: existed, shared: false };
  },

  async list(prefix) {
    if (isConnected()) {
      return await remoteList(prefix);
    }
    const keys = Object.keys(readAll()).filter((k) => !prefix || k.startsWith(prefix));
    return { keys, prefix, shared: false };
  },
};
