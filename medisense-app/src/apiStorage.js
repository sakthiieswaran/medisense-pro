/**
 * MediSense Backend API Client
 * ----------------------------
 * Handles real JWT + bcrypt authentication, password reset, email verification,
 * per-user key/value state sync, multipart medical document upload/download,
 * Gemini AI proxy chat & report summarization, caregiver invitations & permission
 * updates, verified drug interaction queries, Web Push subscriptions, and DPDP
 * consent/export/account-deletion endpoints.
 */

const DEV_FALLBACK_API_BASE = import.meta.env.PROD ? "" : "http://localhost:4000";

function isLocalHostname(hostname) {
  const h = String(hostname || "").toLowerCase();
  return h === "localhost" || h === "127.0.0.1" || h === "::1" || h === "[::1]";
}

export function resolveApiBase(
  env = import.meta.env || {},
  win = typeof window !== "undefined" ? window : undefined,
  devFallback = DEV_FALLBACK_API_BASE
) {
  const winOverride = win && win.__MEDISENSE_API_BASE__;
  if (typeof winOverride === "string" && winOverride.trim()) {
    return winOverride.trim().replace(/\/+$/, "");
  }
  const configured =
    typeof env?.VITE_API_URL === "string" && env.VITE_API_URL.trim()
      ? env.VITE_API_URL.trim().replace(/\/+$/, "")
      : typeof env?.VITE_API_BASE_URL === "string" && env.VITE_API_BASE_URL.trim()
        ? env.VITE_API_BASE_URL.trim().replace(/\/+$/, "")
        : "";
  if (configured) {
    // Safety guard: never allow an accidentally bundled localhost VITE_API_URL to run on a remote production hostname
    try {
      const targetUrl = new URL(configured);
      const pageHost = win?.location?.hostname;
      if (pageHost && !isLocalHostname(pageHost) && isLocalHostname(targetUrl.hostname)) {
        return "";
      }
    } catch {}
    return configured;
  }
  if (env?.PROD) return "";
  return devFallback;
}

export const API_BASE = resolveApiBase();
export const IS_API_CONFIGURED = Boolean(API_BASE);

const TOKEN_KEY = "medisense_auth_token";
const USER_KEY = "medisense_auth_user";
const LOCAL_ACCOUNTS_KEY = "medisense_local_accounts";
const SESSION_META_KEY = "medisense_session_meta";
const AUTH_CHANNEL_NAME = "medisense_auth_sync";

export const DEFAULT_IDLE_TIMEOUT_MS =
  Math.max(1, Number(import.meta.env?.VITE_SESSION_IDLE_MINUTES || 30)) * 60 * 1000;
export const DEFAULT_ABSOLUTE_LIFETIME_MS =
  Math.max(0.1, Number(import.meta.env?.VITE_SESSION_ABSOLUTE_HOURS || 12)) * 60 * 60 * 1000;

let authChannel = null;
function getAuthChannel() {
  if (typeof BroadcastChannel === "undefined") return null;
  if (!authChannel) {
    try { authChannel = new BroadcastChannel(AUTH_CHANNEL_NAME); } catch {}
  }
  return authChannel;
}

export function broadcastAuthEvent(type, detail = {}) {
  try {
    getAuthChannel()?.postMessage({ type, ...detail, ts: Date.now() });
  } catch {}
}

export function subscribeAuthSync(callback) {
  const ch = getAuthChannel();
  const onMsg = (ev) => callback?.(ev?.data);
  if (ch) ch.addEventListener("message", onMsg);
  const onStorage = (ev) => {
    if (ev.key === TOKEN_KEY && !ev.newValue) {
      callback?.({ type: "LOGOUT" });
    } else if (ev.key === TOKEN_KEY && ev.newValue && ev.newValue !== ev.oldValue) {
      callback?.({ type: "LOGIN" });
    }
  };
  if (typeof window !== "undefined") {
    window.addEventListener("storage", onStorage);
  }
  return () => {
    if (ch) ch.removeEventListener("message", onMsg);
    if (typeof window !== "undefined") {
      window.removeEventListener("storage", onStorage);
    }
  };
}

export function getSessionMeta() {
  try {
    return JSON.parse(localStorage.getItem(SESSION_META_KEY) || "null");
  } catch {
    return null;
  }
}

export function saveSessionMeta(meta) {
  try {
    if (meta) localStorage.setItem(SESSION_META_KEY, JSON.stringify(meta));
    else localStorage.removeItem(SESSION_META_KEY);
  } catch {}
}

export function initSessionMeta(user, policy = null, now = Date.now()) {
  const idleTimeoutMs = Number(policy?.idleTimeoutMs || DEFAULT_IDLE_TIMEOUT_MS);
  const absoluteLifetimeMs = Number(policy?.absoluteLifetimeMs || DEFAULT_ABSOLUTE_LIFETIME_MS);
  const expiresAt = policy?.absoluteExpiresAt ? Number(policy.absoluteExpiresAt) : now + absoluteLifetimeMs;
  const meta = {
    userId: user?.id || null,
    loginAt: now,
    lastActivityAt: now,
    expiresAt,
    idleTimeoutMs,
    absoluteLifetimeMs,
  };
  saveSessionMeta(meta);
  return meta;
}

let lastTouchWriteAt = 0;
export function touchSessionActivity(now = Date.now(), { force = false } = {}) {
  const meta = getSessionMeta();
  if (!meta) return null;
  if (!force && now - lastTouchWriteAt < 5000 && now - Number(meta.lastActivityAt || 0) < 5000) {
    return meta;
  }
  lastTouchWriteAt = now;
  const updated = { ...meta, lastActivityAt: now };
  saveSessionMeta(updated);
  return updated;
}

export function checkSessionValidity(now = Date.now()) {
  const meta = getSessionMeta();
  if (!meta) {
    return { valid: true, meta: null };
  }
  if (meta.expiresAt && now > Number(meta.expiresAt)) {
    return {
      valid: false,
      reason: "absolute",
      message: "Your 12-hour session has expired. Please sign in again.",
    };
  }
  const idleLimit = Number(meta.idleTimeoutMs || DEFAULT_IDLE_TIMEOUT_MS);
  if (meta.lastActivityAt && now - Number(meta.lastActivityAt) > idleLimit) {
    return {
      valid: false,
      reason: "idle",
      message: "Your session expired due to 30 minutes of inactivity. Please sign in again.",
    };
  }
  return { valid: true, meta };
}

export function clearScopedUserStorage(userId = null) {
  try {
    const targetPrefix = userId ? `medisense_storage:${userId}:` : null;
    const toRemove = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (!k) continue;
      if (targetPrefix && k.startsWith(targetPrefix)) {
        toRemove.push(k);
      } else if (k === "medisense_storage:anon:medisense_state_v2" || k === "medisense_storage:anon:medisense_session_v2") {
        toRemove.push(k);
      } else if (userId && k.startsWith("medisense_storage:") && k.endsWith(":medisense_session_v2")) {
        toRemove.push(k);
      }
    }
    for (const k of toRemove) localStorage.removeItem(k);
  } catch {}
}

function isStandaloneMode() {
  return globalThis.__MEDISENSE_STANDALONE_TEST__ === true || !API_BASE;
}

function getLocalAccounts() {
  try {
    return JSON.parse(localStorage.getItem(LOCAL_ACCOUNTS_KEY) || "{}");
  } catch {
    return {};
  }
}

function saveLocalAccounts(accs) {
  try {
    localStorage.setItem(LOCAL_ACCOUNTS_KEY, JSON.stringify(accs));
  } catch {}
}

function randomHex(bytes = 16) {
  if (typeof globalThis.crypto?.getRandomValues === "function") {
    const arr = new Uint8Array(bytes);
    globalThis.crypto.getRandomValues(arr);
    return Array.from(arr, (b) => b.toString(16).padStart(2, "0")).join("");
  }
  let out = "";
  while (out.length < bytes * 2) {
    out += Math.floor(Math.random() * 256).toString(16).padStart(2, "0");
  }
  return out;
}

async function hashLocalPassword(password, existingSalt) {
  const salt = existingSalt || randomHex(16);
  const input = `${salt}:${String(password || "")}`;
  if (globalThis.crypto?.subtle) {
    const bytes = new TextEncoder().encode(input);
    const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes);
    const hex = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
    return `sha256$${salt}$${hex}`;
  }
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < input.length; i++) {
    const c = input.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193);
    h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b);
  }
  return `fnv$${salt}$${(h1 >>> 0).toString(16)}_${(h2 >>> 0).toString(16)}`;
}

async function verifyLocalPassword(storedEntry, candidatePassword) {
  if (!storedEntry || typeof candidatePassword !== "string" || !candidatePassword) return false;
  if (storedEntry.passwordHash) {
    const parts = String(storedEntry.passwordHash).split("$");
    if (parts.length !== 3) return false;
    const expected = await hashLocalPassword(candidatePassword, parts[1]);
    return expected === storedEntry.passwordHash;
  }
  if (storedEntry.password) {
    return storedEntry.password === candidatePassword;
  }
  return false;
}

function sanitizeLocalUser(entry) {
  if (!entry) return null;
  const { password, passwordHash, ...safe } = entry;
  return safe;
}

export function normalizeDocumentMeta(doc) {
  if (!doc) return null;
  const name = doc.originalName || doc.original_name || doc.fileName || "Document";
  const mime = doc.mimeType || doc.mime_type || "application/octet-stream";
  const size = doc.sizeBytes ?? doc.size_bytes ?? 0;
  const created = doc.createdAt || doc.created_at || new Date().toISOString();
  return {
    ...doc,
    originalName: name,
    original_name: name,
    mimeType: mime,
    mime_type: mime,
    sizeBytes: size,
    size_bytes: size,
    createdAt: created,
    created_at: created,
  };
}

function clearAuthCredentials({ clearPhiCache = true, userId = null } = {}) {
  const prevUser = userId || getCachedUser()?.id || null;
  setToken(null);
  setCachedUser(null);
  saveSessionMeta(null);
  clearSyncState();
  if (clearPhiCache) {
    clearScopedUserStorage(prevUser);
  }
}

export function expireSession(reason = "expired", message = "Your session has expired. Please sign in again.") {
  const uid = getCachedUser()?.id || null;
  clearAuthCredentials({ clearPhiCache: !isStandaloneMode(), userId: uid });
  broadcastAuthEvent("EXPIRED", { reason, message, userId: uid });
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent("medisense:auth-expired", { detail: { reason, message } }));
  }
}

function handleAuthExpired(status, message) {
  const msg = String(message || "").toLowerCase();
  if (
    status === 401 ||
    msg.includes("unauthorized") ||
    msg.includes("invalid or expired") ||
    msg.includes("logged out") ||
    msg.includes("session invalidated") ||
    msg.includes("session expired") ||
    msg.includes("inactivity")
  ) {
    const reason = msg.includes("inactivity") ? "idle" : "expired";
    expireSession(reason, message || "Your session has expired. Please sign in again.");
    return true;
  }
  return false;
}

export function getToken() {
  try {
    return localStorage.getItem(TOKEN_KEY);
  } catch {
    return null;
  }
}

function setToken(token) {
  try {
    if (token) localStorage.setItem(TOKEN_KEY, token);
    else localStorage.removeItem(TOKEN_KEY);
  } catch {}
}

export function getCachedUser() {
  try {
    return JSON.parse(localStorage.getItem(USER_KEY) || "null");
  } catch {
    return null;
  }
}

function setCachedUser(user) {
  try {
    if (user) localStorage.setItem(USER_KEY, JSON.stringify(user));
    else localStorage.removeItem(USER_KEY);
  } catch {}
}

export function isConnected() {
  return Boolean(getToken() && API_BASE);
}

async function jsonFetch(path, options = {}) {
  if (!API_BASE) {
    const err = new Error(
      `Cannot execute network request to ${path}: no backend API is configured. Running in Browser/Offline mode.`
    );
    err.code = "API_NOT_CONFIGURED";
    err.status = 0;
    throw err;
  }
  const res = await fetch(`${API_BASE}${path}`, {
    ...options,
    headers: { "Content-Type": "application/json", ...(options.headers || {}) },
  });
  const contentType = res.headers?.get?.("content-type") || "";
  const isJson = contentType.includes("application/json");
  let body = {};
  if (isJson) {
    try {
      body = await res.json();
    } catch {}
  } else {
    try {
      body = await res.json();
    } catch {
      if (res.ok) {
        const err = new Error(
          "MediSense backend API returned a non-JSON response. Verify VITE_API_URL points to your backend server."
        );
        err.code = "API_MISCONFIGURED";
        throw err;
      }
    }
  }
  if (!res.ok) {
    if (res.status === 405) {
      const err = new Error(
        `Backend API endpoint (${path}) returned 405 (Method Not Allowed). Static host does not support direct backend APIs. Please configure VITE_API_URL to point to a live backend server.`
      );
      err.status = 405;
      err.code = "ENDPOINT_NOT_ALLOWED";
      throw err;
    }
    const err = new Error(body.error || `Request failed (${res.status})`);
    err.status = res.status;
    err.code = body.code;
    throw err;
  }
  return body;
}

async function authFetch(path, options = {}) {
  const token = getToken();
  if (!token) throw new Error("Not signed in to an account");
  try {
    return await jsonFetch(path, {
      ...options,
      headers: { Authorization: `Bearer ${token}`, ...(options.headers || {}) },
    });
  } catch (e) {
    handleAuthExpired(e.status, e.message);
    throw e;
  }
}

/* ---------------------------------- health --------------------------------- */

export async function checkServerHealth() {
  try {
    const res = await fetch(`${API_BASE}/api/health`);
    if (!res.ok) return null;
    const ct = res.headers?.get?.("content-type") || "";
    if (!ct.includes("application/json")) return null;
    return await res.json();
  } catch {
    return null;
  }
}

/* ----------------------------------- auth ---------------------------------- */

export async function register(name, email, password, opts = {}) {
  if (isStandaloneMode()) {
    const emailLower = (email || "").toLowerCase().trim();
    const cleanName = String(name || "").trim();
    if (cleanName.length < 2) throw new Error("Name must be at least 2 characters.");
    if (!emailLower || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailLower)) {
      throw new Error("A valid email address is required.");
    }
    if (typeof password !== "string" || password.length < 8 || !/[A-Za-z]/.test(password) || !/[0-9]/.test(password)) {
      throw new Error("Password must be at least 8 characters and include a letter and a number.");
    }
    const accounts = getLocalAccounts();
    if (accounts[emailLower]) {
      throw new Error("An account with that email already exists.");
    }
    const id = "usr_" + randomHex(6);
    const user = {
      id,
      name: cleanName,
      email: emailLower,
      role: opts.role || "patient",
      consentPrivacy: opts.consentPrivacy ?? true,
      consentHealthProcessing: opts.consentHealthProcessing ?? true,
      createdAt: new Date().toISOString(),
      offline: true,
    };
    const passwordHash = await hashLocalPassword(password);
    accounts[emailLower] = { ...user, passwordHash };
    saveLocalAccounts(accounts);
    setToken("local_token_" + id);
    setCachedUser(user);
    initSessionMeta(user);
    broadcastAuthEvent("LOGIN", { userId: user.id });
    return user;
  }

  const body = await jsonFetch("/api/auth/register", {
    method: "POST",
    body: JSON.stringify({
      name,
      email,
      password,
      role: opts.role || "patient",
      inviteCode: opts.inviteCode,
      consentPrivacy: opts.consentPrivacy ?? true,
      consentHealthProcessing: opts.consentHealthProcessing ?? true,
    }),
  });
  setToken(body.token);
  setCachedUser(body.user);
  initSessionMeta(body.user, body.sessionPolicy);
  broadcastAuthEvent("LOGIN", { userId: body.user?.id });
  return body.user;
}

export async function login(email, password, expectedRole) {
  if (isStandaloneMode()) {
    const emailLower = (email || "").toLowerCase().trim();
    if (!emailLower || !password) {
      throw new Error("Email and password are required.");
    }

    const demoAccounts = {
      "alex@medisense.demo": { id: "p1", name: "Alex Johnson", email: emailLower, role: "patient", offline: true },
      "patient@medisense.demo": { id: "p1", name: "Alex Johnson", email: emailLower, role: "patient", offline: true },
      "priya.caregiver@medisense.demo": { id: "c1", name: "Priya Johnson", email: emailLower, role: "caregiver", offline: true },
      "caregiver@medisense.demo": { id: "c1", name: "Priya Johnson", email: emailLower, role: "caregiver", offline: true },
      "dr.chen@medisense.demo": { id: "d1", name: "Dr. Sarah Chen", email: emailLower, role: "doctor", offline: true },
      "doctor@medisense.demo": { id: "d1", name: "Dr. Sarah Chen", email: emailLower, role: "doctor", offline: true },
    };

    const accounts = getLocalAccounts();
    const existing = accounts[emailLower];
    if (existing) {
      const validPw = await verifyLocalPassword(existing, password);
      if (!validPw) {
        throw new Error("Incorrect email or password.");
      }
      if (expectedRole && existing.role !== expectedRole) {
        throw new Error(`This account is registered as "${existing.role}", not "${expectedRole}".`);
      }
      if (existing.password && !existing.passwordHash) {
        const passwordHash = await hashLocalPassword(password);
        const { password: _removed, ...rest } = existing;
        accounts[emailLower] = { ...rest, passwordHash };
        saveLocalAccounts(accounts);
      }
      const safeUser = sanitizeLocalUser(existing);
      setToken("local_token_" + safeUser.id);
      setCachedUser(safeUser);
      initSessionMeta(safeUser);
      broadcastAuthEvent("LOGIN", { userId: safeUser.id });
      return safeUser;
    }

    const demoUser = demoAccounts[emailLower];
    if (demoUser) {
      if (password !== "demo1234") {
        throw new Error("Incorrect email or password.");
      }
      if (expectedRole && demoUser.role !== expectedRole) {
        throw new Error(`This account is registered as "${demoUser.role}", not "${expectedRole}".`);
      }
      setToken("local_token_" + demoUser.id);
      setCachedUser(demoUser);
      initSessionMeta(demoUser);
      broadcastAuthEvent("LOGIN", { userId: demoUser.id });
      return demoUser;
    }

    throw new Error("Incorrect email or password.");
  }

  const body = await jsonFetch("/api/auth/login", {
    method: "POST",
    body: JSON.stringify({ email, password, expectedRole }),
  });
  setToken(body.token);
  setCachedUser(body.user);
  initSessionMeta(body.user, body.sessionPolicy);
  broadcastAuthEvent("LOGIN", { userId: body.user?.id });
  return body.user;
}

export async function logout() {
  const token = getToken();
  const prevUser = getCachedUser();
  clearAuthCredentials({ clearPhiCache: !isStandaloneMode(), userId: prevUser?.id });
  broadcastAuthEvent("LOGOUT", { userId: prevUser?.id });
  if (token && !isStandaloneMode()) {
    try {
      await fetch(`${API_BASE}/api/auth/logout`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
      });
    } catch {}
  }
}

let inFlightWhoAmI = null;
export async function whoAmI() {
  const validity = checkSessionValidity();
  if (!validity.valid) {
    expireSession(validity.reason, validity.message);
    throw new Error(validity.message);
  }
  if (isStandaloneMode()) {
    return getCachedUser();
  }
  if (inFlightWhoAmI) return inFlightWhoAmI;
  inFlightWhoAmI = authFetch("/api/me")
    .then((body) => {
      setCachedUser(body.user);
      if (body.sessionPolicy) {
        const cur = getSessionMeta();
        if (!cur || cur.userId !== body.user?.id) {
          initSessionMeta(body.user, body.sessionPolicy);
        } else {
          saveSessionMeta({
            ...cur,
            idleTimeoutMs: body.sessionPolicy.idleTimeoutMs,
            absoluteLifetimeMs: body.sessionPolicy.absoluteLifetimeMs,
            expiresAt: body.sessionPolicy.absoluteExpiresAt || cur.expiresAt,
          });
        }
      }
      return body.user;
    })
    .finally(() => {
      inFlightWhoAmI = null;
    });
  return inFlightWhoAmI;
}

export async function pingSession() {
  touchSessionActivity(Date.now(), { force: true });
  if (isStandaloneMode() || !isConnected()) return { ok: true };
  return authFetch("/api/auth/session/ping", { method: "POST" });
}

const RESET_CODES_KEY = "medisense_reset_challenges";

function getResetCodes() {
  try {
    return JSON.parse(localStorage.getItem(RESET_CODES_KEY) || "{}");
  } catch {
    return {};
  }
}

function saveResetCodes(codes) {
  try {
    localStorage.setItem(RESET_CODES_KEY, JSON.stringify(codes));
  } catch {}
}

export async function forgotPassword(email) {
  if (isStandaloneMode()) {
    const cleanEmail = String(email || "").toLowerCase().trim();
    if (!cleanEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      throw new Error("Please enter a valid email address.");
    }
    let res;
    let data = {};
    try {
      res = await fetch("/api/send-reset-code", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "send", email: cleanEmail }),
      });
      data = await res.json().catch(() => ({}));
    } catch {
      throw new Error("Password reset service is currently unreachable. Connect to MediSense server or deploy /api/send-reset-code.");
    }

    if (!res.ok) {
      if (res.status === 404 || res.status === 405 || res.status === 503) {
        throw new Error(data.error || "Password reset emails require the MediSense server or Resend API to be configured.");
      }
      throw new Error(data.error || `Failed to send reset code (${res.status}).`);
    }

    if (data.challenge) {
      const codes = getResetCodes();
      codes[cleanEmail] = {
        challenge: data.challenge,
        expiresAt: data.expiresAt ? new Date(data.expiresAt).getTime() : Date.now() + 15 * 60 * 1000,
      };
      saveResetCodes(codes);
    }

    return {
      ok: true,
      emailSent: true,
      message: `If an account exists for ${cleanEmail}, a 6-digit password reset code has been sent.`,
    };
  }
  return jsonFetch("/api/auth/forgot-password", {
    method: "POST",
    body: JSON.stringify({ email }),
  });
}

export async function verifyResetOtp(email, otp) {
  const cleanEmail = String(email || "").toLowerCase().trim();
  const cleanOtp = String(otp || "").trim();
  if (!cleanEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
    throw new Error("Please enter a valid email address.");
  }
  if (!/^\d{6}$/.test(cleanOtp)) {
    throw new Error("Please enter the 6-digit verification code sent to your email.");
  }

  if (isStandaloneMode()) {
    const codes = getResetCodes();
    const entry = codes[cleanEmail];
    if (!entry?.challenge || (entry.expiresAt && entry.expiresAt < Date.now())) {
      delete codes[cleanEmail];
      saveResetCodes(codes);
      throw new Error("No active reset challenge found or code expired. Please request a new code.");
    }
    const verifyRes = await fetch("/api/send-reset-code", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "verify",
        email: cleanEmail,
        code: cleanOtp,
        challenge: entry.challenge,
      }),
    });
    const verifyBody = await verifyRes.json().catch(() => ({}));
    if (!verifyRes.ok || !verifyBody.verified || !verifyBody.resetProof) {
      throw new Error(verifyBody.error || "Invalid or expired 6-digit verification code.");
    }
    codes[cleanEmail] = {
      resetProof: verifyBody.resetProof,
      expiresAt: Date.now() + 15 * 60 * 1000,
    };
    saveResetCodes(codes);
    return { ok: true, verified: true, resetGrant: verifyBody.resetProof };
  }

  return jsonFetch("/api/auth/verify-reset-otp", {
    method: "POST",
    body: JSON.stringify({ email: cleanEmail, otp: cleanOtp }),
  });
}

export async function resetPassword(token, newPassword, email) {
  if (isStandaloneMode()) {
    const cleanToken = String(token || "").trim();
    const cleanEmail = String(email || "").toLowerCase().trim();
    if (!cleanEmail) {
      throw new Error("Email address is required to verify your reset code.");
    }
    if (typeof newPassword !== "string" || newPassword.length < 8 || !/[A-Za-z]/.test(newPassword) || !/[0-9]/.test(newPassword)) {
      throw new Error("New password must be at least 8 characters and include a letter and a number.");
    }

    const codes = getResetCodes();
    const entry = codes[cleanEmail];
    if (!entry || (entry.expiresAt && entry.expiresAt < Date.now())) {
      delete codes[cleanEmail];
      saveResetCodes(codes);
      throw new Error("Reset session expired or not verified. Please request a new code.");
    }

    let consumePayload;
    if (entry.resetProof && cleanToken === entry.resetProof) {
      consumePayload = { action: "consume", email: cleanEmail, challenge: entry.resetProof };
    } else if (/^\d{6}$/.test(cleanToken) && entry.challenge) {
      consumePayload = { action: "verify", email: cleanEmail, code: cleanToken, challenge: entry.challenge };
    } else {
      throw new Error("Please verify your 6-digit verification code first.");
    }

    const verifyRes = await fetch("/api/send-reset-code", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(consumePayload),
    });
    const verifyBody = await verifyRes.json().catch(() => ({}));
    if (!verifyRes.ok) {
      throw new Error(verifyBody.error || "Invalid or expired verification code.");
    }

    const accounts = getLocalAccounts();
    if (accounts[cleanEmail]) {
      const passwordHash = await hashLocalPassword(newPassword);
      const { password: _removed, ...rest } = accounts[cleanEmail];
      accounts[cleanEmail] = { ...rest, passwordHash };
      saveLocalAccounts(accounts);
    }
    delete codes[cleanEmail];
    saveResetCodes(codes);

    return { ok: true, message: "Password updated successfully. You can now sign in with your new password." };
  }
  return jsonFetch("/api/auth/reset-password", {
    method: "POST",
    body: JSON.stringify({ ...(email ? { email } : {}), token, newPassword }),
  });
}

export async function verifyEmail(token) {
  if (isStandaloneMode()) {
    return { ok: true, emailVerified: true, message: "Browser Mode: Email verified." };
  }
  return jsonFetch("/api/auth/verify-email", {
    method: "POST",
    body: JSON.stringify({ token }),
  });
}

export async function deleteAccount(password) {
  const cached = getCachedUser();
  if (isStandaloneMode()) {
    if (cached?.email) {
      const accounts = getLocalAccounts();
      delete accounts[cached.email.toLowerCase()];
      saveLocalAccounts(accounts);
    }
    clearAuthCredentials({ clearPhiCache: true, userId: cached?.id });
    broadcastAuthEvent("LOGOUT", { userId: cached?.id });
    return { ok: true };
  }
  const res = await authFetch("/api/auth/account", {
    method: "DELETE",
    body: JSON.stringify({ password }),
  });
  clearAuthCredentials({ clearPhiCache: true, userId: cached?.id });
  broadcastAuthEvent("LOGOUT", { userId: cached?.id });
  return res;
}

/* ------------------------------- data storage ------------------------------ */

const SYNC_STATUS_KEY = "medisense_sync_meta";
let syncListeners = [];

export function getSyncState() {
  try {
    return JSON.parse(localStorage.getItem(SYNC_STATUS_KEY) || "null") || {
      status: isConnected() ? "synced" : "local",
      lastSyncedAt: null,
      serverUpdatedAt: null,
      conflict: null,
      error: null,
    };
  } catch {
    return { status: "local", lastSyncedAt: null, serverUpdatedAt: null, conflict: null, error: null };
  }
}

export function setSyncState(patch) {
  const next = { ...getSyncState(), ...patch };
  try {
    localStorage.setItem(SYNC_STATUS_KEY, JSON.stringify(next));
  } catch {}
  syncListeners.forEach((fn) => fn(next));
  return next;
}

export function clearSyncState() {
  try {
    localStorage.removeItem(SYNC_STATUS_KEY);
  } catch {}
  const reset = { status: "local", lastSyncedAt: null, serverUpdatedAt: null, conflict: null, error: null };
  syncListeners.forEach((fn) => fn(reset));
}

export function subscribeSyncStatus(cb) {
  syncListeners.push(cb);
  return () => {
    syncListeners = syncListeners.filter((fn) => fn !== cb);
  };
}

export async function remoteGet(key) {
  if (!API_BASE) throw new Error("No backend configured");
  const res = await authFetch(`/api/data/${encodeURIComponent(key)}`);
  if (key === "medisense_state_v2" && res?.updatedAt) {
    setSyncState({
      status: "synced",
      lastSyncedAt: new Date().toISOString(),
      serverUpdatedAt: res.updatedAt,
      conflict: null,
      error: null,
    });
  }
  return res;
}
const kvWriteQueue = new Map();

export function remoteSet(key, value, options = {}) {
  const prev = kvWriteQueue.get(key) || Promise.resolve();
  const next = prev.catch(() => {}).then(() => _executeRemoteSet(key, value, options));
  kvWriteQueue.set(key, next);
  return next;
}

async function _executeRemoteSet(key, value, { baseUpdatedAt, forceOverwrite = false } = {}) {
  if (!API_BASE) throw new Error("No backend configured");
  const effectiveBase = baseUpdatedAt !== undefined ? baseUpdatedAt : getSyncState().serverUpdatedAt;
  if (key === "medisense_state_v2") {
    setSyncState({ status: "syncing", error: null });
  }
  const token = getToken();
  if (!token) throw new Error("Not signed in to an account");
  const res = await fetch(`${API_BASE}/api/data/${encodeURIComponent(key)}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({
      value,
      ...(effectiveBase ? { baseUpdatedAt: effectiveBase } : {}),
      ...(forceOverwrite ? { forceOverwrite: true } : {}),
    }),
  });
  let body = {};
  try { body = await res.json(); } catch {}
  if (res.status === 409 && body.code === "SYNC_CONFLICT") {
    if (key === "medisense_state_v2") {
      setSyncState({
        status: "conflict",
        error: body.error,
        conflict: {
          serverUpdatedAt: body.serverUpdatedAt,
          serverValue: body.serverValue,
          localValue: value,
        },
      });
    }
    const err = new Error(body.error || "Sync conflict detected");
    err.status = 409;
    err.code = "SYNC_CONFLICT";
    err.serverUpdatedAt = body.serverUpdatedAt;
    err.serverValue = body.serverValue;
    throw err;
  }
  if (!res.ok) {
    handleAuthExpired(res.status, body.error);
    if (key === "medisense_state_v2") {
      setSyncState({ status: "error", error: body.error || `Sync failed (${res.status})` });
    }
    const err = new Error(body.error || `Request failed (${res.status})`);
    err.status = res.status;
    err.code = body.code;
    throw err;
  }
  if (key === "medisense_state_v2") {
    setSyncState({
      status: "synced",
      lastSyncedAt: body.syncedAt || new Date().toISOString(),
      serverUpdatedAt: body.updatedAt || body.syncedAt || new Date().toISOString(),
      conflict: null,
      error: null,
    });
  }
  return body;
}
export async function remoteDelete(key) {
  if (!API_BASE) throw new Error("No backend configured");
  return authFetch(`/api/data/${encodeURIComponent(key)}`, { method: "DELETE" });
}
export async function remoteList(prefix) {
  if (!API_BASE) throw new Error("No backend configured");
  const qs = prefix ? `?prefix=${encodeURIComponent(prefix)}` : "";
  return authFetch(`/api/data${qs}`);
}

export async function exportAllData() {
  return authFetch("/api/data/export");
}

/* ---------------------------------- DPDP ----------------------------------- */

export async function getPrivacySummary() {
  return authFetch("/api/privacy/consents");
}

export async function updateConsent(consentType, granted) {
  return authFetch("/api/privacy/consents", {
    method: "POST",
    body: JSON.stringify({ consentType, granted }),
  });
}

/* -------------------------------- documents -------------------------------- */

export async function listDocuments() {
  const res = await authFetch("/api/documents");
  return {
    ...res,
    documents: Array.isArray(res?.documents) ? res.documents.map(normalizeDocumentMeta) : [],
  };
}

export async function uploadDocument(file, category = "Other") {
  const token = getToken();
  if (!token) throw new Error("Not signed in to server");
  const form = new FormData();
  form.append("category", category);
  form.append("file", file);
  const res = await fetch(`${API_BASE}/api/documents`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}` },
    body: form,
  });
  let body = {};
  try {
    body = await res.json();
  } catch {}
  if (!res.ok) {
    handleAuthExpired(res.status, body.error);
    throw new Error(body.error || `Upload failed (${res.status})`);
  }
  return normalizeDocumentMeta(body.document);
}

export async function fetchDocumentBlob(id) {
  const token = getToken();
  if (!token) throw new Error("Not signed in to server");
  const res = await fetch(`${API_BASE}/api/documents/${encodeURIComponent(id)}/content`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) {
    let msg = `Download failed (${res.status})`;
    try {
      const b = await res.json();
      if (b.error) msg = b.error;
    } catch {}
    handleAuthExpired(res.status, msg);
    throw new Error(msg);
  }
  return res.blob();
}

export async function deleteDocument(id) {
  return authFetch(`/api/documents/${encodeURIComponent(id)}`, { method: "DELETE" });
}

/* ----------------------------------- AI ------------------------------------ */

export async function askAI({ messages, patientContext = "", targetPatientId = null, stream = true, onChunk }) {
  const token = getToken();
  if (!token) {
    const err = new Error("Sign in to MediSense to ask the AI Health Assistant.");
    err.code = "NOT_SIGNED_IN";
    throw err;
  }

  const endpoint = `${API_BASE || ""}/api/ai-chat`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30000);

  let res;
  try {
    res = await fetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ messages, patientContext, targetPatientId, stream }),
      signal: controller.signal,
    });
  } catch (networkErr) {
    clearTimeout(timer);
    if (networkErr?.name === "AbortError") {
      const err = new Error("The AI assistant request timed out. Please retry.");
      err.code = "AI_TIMEOUT";
      throw err;
    }
    const err = new Error("Could not reach the MediSense AI server. Check your connection or backend server.");
    err.code = "AI_UNREACHABLE";
    throw err;
  }

  if (!res.ok) {
    clearTimeout(timer);
    let body = {};
    try {
      body = await res.json();
    } catch {}
    if (res.status === 404 || res.status === 405) {
      const err = new Error(
        "AI endpoint is not configured on this static host. Configure GEMINI_API_KEY in Vercel or connect to your MediSense backend server (VITE_API_URL)."
      );
      err.status = res.status;
      err.code = "AI_NOT_CONFIGURED";
      throw err;
    }
    handleAuthExpired(res.status, body.error);
    const err = new Error(body.error || `AI request failed (${res.status})`);
    err.status = res.status;
    err.code = body.code || (res.status === 429 ? "AI_RATE_LIMITED" : res.status === 504 ? "AI_TIMEOUT" : "AI_ERROR");
    throw err;
  }

  const contentType = res.headers?.get?.("content-type") || "";
  if (stream && contentType.includes("text/event-stream") && res.body) {
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let fullText = "";

    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n\n");
        buffer = lines.pop() || "";
        for (const block of lines) {
          const line = block.trim();
          if (!line.startsWith("data:")) continue;
          try {
            const evt = JSON.parse(line.slice(5).trim());
            if (evt.error) {
              const e = new Error(evt.error);
              e.code = evt.code || "AI_ERROR";
              throw e;
            }
            if (evt.chunk) {
              fullText += evt.chunk;
              onChunk?.(fullText);
            }
            if (evt.done && evt.text) {
              fullText = evt.text;
            }
          } catch (err) {
            if (err instanceof Error && !err.message.includes("JSON")) throw err;
          }
        }
      }
    } finally {
      clearTimeout(timer);
    }
    if (!fullText.trim()) {
      const err = new Error("AI assistant returned an empty response. Please retry.");
      err.code = "INVALID_AI_RESPONSE";
      throw err;
    }
    return fullText;
  }

  clearTimeout(timer);
  const json = await res.json().catch(() => ({}));
  if (!json.text) {
    const err = new Error("AI assistant returned an invalid response. Please retry.");
    err.code = "INVALID_AI_RESPONSE";
    throw err;
  }
  return json.text;
}

export async function summarizeReport(title, content) {
  return authFetch("/api/ai-summarize-report", {
    method: "POST",
    body: JSON.stringify({ title, content }),
  });
}

/* ----------------------------- mental wellbeing ---------------------------- */

export async function fetchWellbeingEntries(params = {}) {
  const qs = new URLSearchParams();
  if (params.q) qs.set("q", params.q);
  if (params.mood) qs.set("mood", params.mood);
  if (params.from) qs.set("from", params.from);
  if (params.to) qs.set("to", params.to);
  const tail = qs.toString() ? `?${qs.toString()}` : "";
  return authFetch(`/api/wellbeing${tail}`);
}

export async function createWellbeingEntry(payload) {
  const res = await authFetch("/api/wellbeing", {
    method: "POST",
    body: JSON.stringify(payload),
  });
  if (res?.kvUpdatedAt) {
    setSyncState({
      status: "synced",
      lastSyncedAt: new Date().toISOString(),
      serverUpdatedAt: res.kvUpdatedAt,
      conflict: null,
      error: null,
    });
  }
  return res;
}

export async function updateWellbeingEntry(id, payload) {
  const res = await authFetch(`/api/wellbeing/${encodeURIComponent(id)}`, {
    method: "PATCH",
    body: JSON.stringify(payload),
  });
  if (res?.kvUpdatedAt) {
    setSyncState({
      status: "synced",
      lastSyncedAt: new Date().toISOString(),
      serverUpdatedAt: res.kvUpdatedAt,
      conflict: null,
      error: null,
    });
  }
  return res;
}

export async function deleteWellbeingEntry(id) {
  const res = await authFetch(`/api/wellbeing/${encodeURIComponent(id)}`, {
    method: "DELETE",
  });
  if (res?.kvUpdatedAt) {
    setSyncState({
      status: "synced",
      lastSyncedAt: new Date().toISOString(),
      serverUpdatedAt: res.kvUpdatedAt,
      conflict: null,
      error: null,
    });
  }
  return res;
}

/* -------------------------------- caregivers ------------------------------- */

export async function listCaregivers() {
  return authFetch("/api/caregivers");
}

export async function inviteCaregiver(payload) {
  return authFetch("/api/caregivers/invite", {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

export async function updateCaregiverPermissions(id, permissions) {
  return authFetch(`/api/caregivers/${encodeURIComponent(id)}`, {
    method: "PATCH",
    body: JSON.stringify({ permissions }),
  });
}

export async function revokeCaregiver(id) {
  return authFetch(`/api/caregivers/${encodeURIComponent(id)}`, {
    method: "DELETE",
  });
}

export async function fetchCaregiverPatients() {
  return authFetch("/api/caregiver/patients");
}

export async function acceptCaregiverInvite(relationshipId) {
  return authFetch(`/api/caregiver/accept/${encodeURIComponent(relationshipId)}`, {
    method: "POST",
  });
}

/* --------------------------------- doctor ---------------------------------- */

export async function fetchDoctorPatients() {
  return authFetch("/api/doctor/patients");
}

export async function fetchDoctorPatientDetail(patientId) {
  return authFetch(`/api/doctor/patients/${encodeURIComponent(patientId)}`);
}

export async function doctorPrescribeMedication(patientId, medData) {
  return authFetch(`/api/doctor/patients/${encodeURIComponent(patientId)}/prescriptions`, {
    method: "POST",
    body: JSON.stringify(medData),
  });
}

export async function doctorUpdatePrescription(patientId, medId, updates) {
  return authFetch(
    `/api/doctor/patients/${encodeURIComponent(patientId)}/prescriptions/${encodeURIComponent(medId)}`,
    {
      method: "PATCH",
      body: JSON.stringify(updates),
    }
  );
}

export async function doctorDeletePrescription(patientId, medId) {
  return authFetch(
    `/api/doctor/patients/${encodeURIComponent(patientId)}/prescriptions/${encodeURIComponent(medId)}`,
    {
      method: "DELETE",
    }
  );
}

export async function fetchDoctorAppointments() {
  return authFetch("/api/doctor/appointments");
}

export async function fetchDoctorProfile() {
  return authFetch("/api/doctor/profile");
}

export async function updateDoctorProfile(profileData) {
  return authFetch("/api/doctor/profile", {
    method: "PUT",
    body: JSON.stringify(profileData),
  });
}

export async function fetchClinicDoctors() {
  return authFetch("/api/doctors");
}

export async function fetchSharedDoctors() {
  return authFetch("/api/care/doctors");
}

export async function shareWithDoctor(doctorEmail, permissions) {
  return authFetch("/api/care/share-doctor", {
    method: "POST",
    body: JSON.stringify({ doctorEmail, permissions }),
  });
}

export async function revokeDoctorShare(doctorId) {
  return authFetch(`/api/care/share-doctor/${encodeURIComponent(doctorId)}`, {
    method: "DELETE",
  });
}

export async function searchPatientsForInvite(query) {
  return authFetch(`/api/doctor/patients/search?q=${encodeURIComponent(String(query || "").trim())}`);
}

export async function sendDoctorInvitation(payload) {
  return authFetch("/api/doctor/invitations", {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

export async function fetchDoctorInvitations() {
  return authFetch("/api/doctor/invitations");
}

export async function cancelDoctorInvitation(id) {
  return authFetch(`/api/doctor/invitations/${encodeURIComponent(id)}/cancel`, {
    method: "POST",
  });
}

export async function fetchPatientInvitations() {
  return authFetch("/api/care/invitations");
}

export async function acceptDoctorInvitation(id, permissions) {
  return authFetch(`/api/care/invitations/${encodeURIComponent(id)}/accept`, {
    method: "POST",
    body: JSON.stringify(permissions ? { permissions } : {}),
  });
}

export async function declineDoctorInvitation(id) {
  return authFetch(`/api/care/invitations/${encodeURIComponent(id)}/decline`, {
    method: "POST",
  });
}

export async function updateDoctorPermissions(doctorId, permissions) {
  return authFetch(`/api/care/doctors/${encodeURIComponent(doctorId)}/permissions`, {
    method: "PATCH",
    body: JSON.stringify({ permissions }),
  });
}

export async function revokeDoctorRelationship(doctorId) {
  return authFetch(`/api/care/doctors/${encodeURIComponent(doctorId)}/revoke`, {
    method: "POST",
  });
}

export async function fetchAvailability(doctorId) {
  const qs = doctorId ? `?doctorId=${encodeURIComponent(doctorId)}` : "";
  return authFetch(`/api/availability${qs}`);
}

export async function createAvailabilitySlot(slotData) {
  return authFetch("/api/doctor/availability", {
    method: "POST",
    body: JSON.stringify(slotData),
  });
}

export async function deleteAvailabilitySlot(slotId) {
  return authFetch(`/api/doctor/availability/${encodeURIComponent(slotId)}`, {
    method: "DELETE",
  });
}

/* -------------------------------- messages --------------------------------- */

export async function fetchMessages(patientId) {
  return authFetch(`/api/messages/${encodeURIComponent(patientId)}`);
}

export async function sendChatMessage(patientId, text) {
  return authFetch(`/api/messages/${encodeURIComponent(patientId)}`, {
    method: "POST",
    body: JSON.stringify({ text }),
  });
}

export async function markMessagesRead(patientId) {
  return authFetch(`/api/messages/${encodeURIComponent(patientId)}/read`, {
    method: "POST",
  });
}

/* ------------------------------ appointments ------------------------------- */

export async function fetchAppointments() {
  return authFetch("/api/appointments");
}

export async function bookAppointment(apptData) {
  return authFetch("/api/appointments", {
    method: "POST",
    body: JSON.stringify(apptData),
  });
}

export async function updateAppointment(id, updates) {
  return authFetch(`/api/appointments/${encodeURIComponent(id)}`, {
    method: "PATCH",
    body: JSON.stringify(updates),
  });
}

export async function cancelAppointment(id) {
  return authFetch(`/api/appointments/${encodeURIComponent(id)}`, {
    method: "DELETE",
  });
}

/* ------------------------------ interactions ------------------------------- */

export async function checkInteractionsServer(payload) {
  const token = getToken();
  const endpoint = `${API_BASE || ""}/api/interactions/check`;
  const res = await fetch(endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(payload),
  });
  let body = {};
  try { body = await res.json(); } catch {}
  if (!res.ok) {
    handleAuthExpired(res.status, body.error);
    const err = new Error(body.error || `Interaction check failed (${res.status})`);
    err.status = res.status;
    err.code = body.code;
    throw err;
  }
  return body;
}

/* ---------------------------------- push ----------------------------------- */

export async function getPushPublicKey() {
  return authFetch("/api/push/public-key");
}

export async function subscribePush(subscription) {
  return authFetch("/api/push/subscribe", {
    method: "POST",
    body: JSON.stringify(subscription),
  });
}

export async function unsubscribePush(endpoint) {
  return authFetch("/api/push/unsubscribe", {
    method: "POST",
    body: JSON.stringify({ endpoint }),
  });
}

export async function sendTestPush(body) {
  return authFetch("/api/push/test", {
    method: "POST",
    body: JSON.stringify({ body }),
  });
}
