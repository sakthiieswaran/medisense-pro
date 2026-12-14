/**
 * MediSense Backend API
 * ---------------------
 * Production-oriented Express API with:
 *   - SQLite persistence (node:sqlite) with ACID transactions & migrations
 *   - bcrypt credential hashing & JWT authentication with server-side revocation
 *   - Strict role isolation (patient, doctor, caregiver) & cross-user guards
 *   - Helmet security headers, explicit CORS allowlist, express-rate-limit, express-validator
 *   - Real medical document upload & storage (private disk or Supabase Storage)
 *   - Server-enforced caregiver permissions & audit logging
 *   - Gemini AI health-assistant proxy (no external localhost:3001 needed)
 *   - Web Push VAPID notifications & DPDP compliance (consent, export, erasure)
 */
import express from "express";
import cors from "cors";
import helmet from "helmet";
import rateLimit, { ipKeyGenerator } from "express-rate-limit";
import { body, param, validationResult } from "express-validator";
import multer from "multer";
import * as webpush from "web-push";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";
import dotenv from "dotenv";

import {
  initDatabase,
  syncStateToRelationalTables,
  logAudit,
  runTransaction,
  toPlain,
  RELATIONSHIP_SCOPES,
  syncRelationshipPermissionsTable,
} from "./db.js";
import { validateConfig, publicHealthConfig } from "./config.js";
import { createMailer } from "./mailer.js";
import { seedDevDemoAccounts } from "./demoSeed.js";
import { registerAIRoutes } from "./aiProxy.js";
import { analyzeMedications } from "./interactions.js";
import { createOnlineBackup } from "./backupUtils.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.join(__dirname, ".env") });
const SALT_ROUNDS = 12;
const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
const ALLOWED_MIME_TYPES = new Set([
  "application/pdf",
  "image/png",
  "image/jpeg",
  "image/webp",
]);

function sha256Hex(value) {
  return crypto.createHash("sha256").update(String(value)).digest("hex");
}

function safeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const ha = crypto.createHash("sha256").update(a).digest();
  const hb = crypto.createHash("sha256").update(b).digest();
  return crypto.timingSafeEqual(ha, hb);
}

function encodeStoragePath(objectPath) {
  return String(objectPath)
    .split("/")
    .map((seg) => encodeURIComponent(seg))
    .join("/");
}

async function deleteSupabaseObject(supabaseConfig, objectPath) {
  if (!supabaseConfig?.configured || !objectPath) return false;
  try {
    const res = await fetch(
      `${supabaseConfig.url}/storage/v1/object/${encodeURIComponent(supabaseConfig.bucket)}/${encodeStoragePath(objectPath)}`,
      {
        method: "DELETE",
        headers: {
          Authorization: `Bearer ${supabaseConfig.serviceKey}`,
          apikey: supabaseConfig.serviceKey,
        },
        signal: AbortSignal.timeout(10000),
      }
    );
    return res.ok;
  } catch {
    return false;
  }
}

function validateFileSignature(buffer, mimeType) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 4) return false;
  if (mimeType === "application/pdf") {
    return buffer.subarray(0, 4).toString("ascii") === "%PDF";
  }
  if (mimeType === "image/png") {
    return (
      buffer[0] === 0x89 &&
      buffer[1] === 0x50 &&
      buffer[2] === 0x4e &&
      buffer[3] === 0x47
    );
  }
  if (mimeType === "image/jpeg") {
    return buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  }
  if (mimeType === "image/webp") {
    return (
      buffer.length >= 12 &&
      buffer.subarray(0, 4).toString("ascii") === "RIFF" &&
      buffer.subarray(8, 12).toString("ascii") === "WEBP"
    );
  }
  return false;
}

function extForMime(mime) {
  if (mime === "application/pdf") return ".pdf";
  if (mime === "image/png") return ".png";
  if (mime === "image/jpeg") return ".jpg";
  if (mime === "image/webp") return ".webp";
  return ".bin";
}

function sanitizeFilename(name) {
  return String(name || "document")
    .replace(/[^\w.\- ]+/g, "_")
    .replace(/\s+/g, "_")
    .slice(0, 120);
}

function loadOrCreateVapidKeys(dataDir, config) {
  if (config.vapid?.configured) {
    return {
      publicKey: config.vapid.publicKey,
      privateKey: config.vapid.privateKey,
      subject: config.vapid.subject,
    };
  }
  if (config.isProd) return null;

  const vapidFile = path.join(dataDir, "vapid.json");
  try {
    if (fs.existsSync(vapidFile)) {
      const existing = JSON.parse(fs.readFileSync(vapidFile, "utf8"));
      if (existing.publicKey && existing.privateKey) return existing;
    }
    const keys = webpush.generateVAPIDKeys();
    const bundle = {
      publicKey: keys.publicKey,
      privateKey: keys.privateKey,
      subject: config.vapid?.subject || "mailto:dev@medisense.local",
    };
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(vapidFile, JSON.stringify(bundle, null, 2), "utf8");
    return bundle;
  } catch {
    return null;
  }
}

function publicUser(row) {
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    email: row.email,
    role: row.role,
    emailVerified: Boolean(row.email_verified),
    createdAt: row.created_at,
  };
}

/**
 * Filters a patient state object strictly on the server according to caregiver
 * or doctor permissions so unauthorized health categories never cross the wire.
 */
export function filterPatientForPermissions(patientObj, permissions = {}) {
  if (!patientObj) return null;
  const out = {
    id: patientObj.id,
    name: patientObj.name,
    age: patientObj.age,
    emergencyContact: patientObj.emergencyContact,
  };

  if (permissions.medications) {
    out.medications = (patientObj.medications || []).map((m) => ({
      id: m.id,
      name: m.name,
      genericName: m.genericName,
      dosage: m.dosage,
      unit: m.unit,
      frequency: m.frequency,
      times: m.times,
      instructions: m.instructions,
      active: m.active,
      currentStock: m.currentStock,
    }));
    out.logs = patientObj.logs || [];
    out.notifications = (patientObj.notifications || []).filter(
      (n) => n.category === "medication" || n.type === "missed" || n.category === "appointment"
    );
  } else if (permissions.appointments !== false && Array.isArray(patientObj.notifications)) {
    out.notifications = patientObj.notifications.filter((n) => n.category === "appointment");
  }

  if (permissions.appointments !== false) {
    if (patientObj.nextVisit) out.nextVisit = patientObj.nextVisit;
    if (Array.isArray(patientObj.appointmentHistory)) {
      out.appointmentHistory = patientObj.appointmentHistory.slice(0, 6);
    }
  }

  if (permissions.vitals || permissions.glucose) {
    out.healthRecords = (patientObj.healthRecords || []).map((r) => {
      const filtered = { id: r.id, date: r.date, source: r.source };
      if (permissions.vitals) {
        filtered.heartRate = r.heartRate;
        filtered.restingHeartRate = r.restingHeartRate;
        filtered.systolic = r.systolic;
        filtered.diastolic = r.diastolic;
        filtered.temperature = r.temperature;
        filtered.bloodOxygen = r.bloodOxygen;
        filtered.respiratoryRate = r.respiratoryRate;
        filtered.weight = r.weight;
      }
      if (permissions.glucose) {
        filtered.glucose = r.glucose;
      }
      return filtered;
    });
  }

  if (permissions.activity) {
    out.activity = patientObj.activity || [];
    out.workouts = patientObj.workouts || [];
  }
  if (permissions.sleep) {
    out.sleep = patientObj.sleep || [];
  }
  if (permissions.nutrition) {
    out.nutrition = patientObj.nutrition || [];
    out.hydration = patientObj.hydration || [];
  }
  if (permissions.records) {
    out.records = patientObj.records || {};
    out.conditions = patientObj.conditions;
    out.allergies = patientObj.allergies;
  }

  return out;
}

export function createApp(options = {}) {
  const config = validateConfig(options.env || process.env, options);
  const { nodeEnv, jwtSecret, jwtExpiry, allowedOrigins } = config;

  const dbPath = options.dbPath || config.storage.dbPath;
  const dataDir = dbPath === ":memory:" ? config.storage.dataDir : path.dirname(dbPath);
  const uploadsDir = options.uploadsDir || config.storage.uploadsDir;
  const backupDir = options.backupDir || config.storage.backupDir;
  fs.mkdirSync(uploadsDir, { recursive: true });

  const db = initDatabase(dbPath);
  const mailer = options.mailer || createMailer(config.smtp, config.resend);

  if (config.enableDemoAccounts) {
    seedDevDemoAccounts(db, uploadsDir);
  }

  const backupState = {
    enabled: Boolean(config.storage.backupEnabled && dbPath !== ":memory:"),
    lastBackupAt: null,
    lastBackupBytes: null,
    lastBackupError: null,
  };

  let backupTimer = null;
  const runScheduledBackup = async () => {
    if (!backupState.enabled) return;
    try {
      const snap = await createOnlineBackup({
        db,
        outDir: backupDir,
        retentionCount: config.storage.backupRetentionCount,
      });
      backupState.lastBackupAt = snap.createdAt;
      backupState.lastBackupBytes = snap.bytes;
      backupState.lastBackupError = null;
    } catch (err) {
      backupState.lastBackupError = err?.message || "Backup failed";
      console.warn("[medisense-backup] Scheduled backup warning:", backupState.lastBackupError);
    }
  };

  if (backupState.enabled && nodeEnv !== "test") {
    const intervalMs = Math.max(60_000, config.storage.backupIntervalHours * 3600 * 1000);
    backupTimer = setInterval(runScheduledBackup, intervalMs);
    backupTimer.unref?.();
    const bootTimer = setTimeout(runScheduledBackup, 15_000);
    bootTimer.unref?.();
  }

  const vapid = loadOrCreateVapidKeys(dataDir, config);
  if (vapid) {
    try {
      webpush.setVapidDetails(vapid.subject, vapid.publicKey, vapid.privateKey);
    } catch (e) {
      console.warn("[medisense-push] Could not initialize web-push VAPID:", e.message);
    }
  }

  const app = express();
  app.disable("x-powered-by");
  app.set("query parser", "simple");
  app.set("trust proxy", 1);

  app.use(
    helmet({
      crossOriginResourcePolicy: { policy: "cross-origin" },
      referrerPolicy: { policy: "no-referrer" },
    })
  );

  app.use(
    cors({
      origin(origin, callback) {
        if (!origin) return callback(null, true);
        if (allowedOrigins.includes(origin)) return callback(null, true);
        return callback(new Error("Origin not allowed by CORS"));
      },
      methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
      allowedHeaders: ["Content-Type", "Authorization"],
      maxAge: 86400,
    })
  );

  app.use(express.json({ limit: "6mb" }));
  app.use(express.urlencoded({ extended: false, limit: "100kb" }));

  const disableRateLimit = options.disableRateLimit === true;
  const authLimiter = disableRateLimit
    ? (req, res, next) => next()
    : rateLimit({
        windowMs: 15 * 60 * 1000,
        max: nodeEnv === "production" ? 10 : 40,
        standardHeaders: true,
        legacyHeaders: false,
        message: { error: "Too many authentication attempts. Please wait 15 minutes and try again." },
      });

  const passwordResetLimiter = disableRateLimit
    ? (req, res, next) => next()
    : rateLimit({
        windowMs: 15 * 60 * 1000,
        max: nodeEnv === "production" ? 5 : 25,
        standardHeaders: true,
        legacyHeaders: false,
        keyGenerator: (req) => {
          const ip = ipKeyGenerator(req.ip || "127.0.0.1");
          const email = req.body?.email ? String(req.body.email).toLowerCase().trim() : "";
          return `${ip}_${email}`;
        },
        validate: { keyGeneratorIpFallback: false },
        message: {
          error: "Too many password reset requests. Please wait a few minutes before trying again.",
          code: "RATE_LIMIT_EXCEEDED",
        },
      });

  const aiLimiter = disableRateLimit
    ? (req, res, next) => next()
    : rateLimit({
        windowMs: 60 * 1000,
        max: 12,
        keyGenerator: (req) => req.user?.id || ipKeyGenerator(req.ip || "127.0.0.1"),
        message: { error: "AI request limit reached (12 per minute). Please wait briefly." },
      });

  const inviteLimiter = disableRateLimit
    ? (req, res, next) => next()
    : rateLimit({
        windowMs: 15 * 60 * 1000,
        max: 30,
        standardHeaders: true,
        legacyHeaders: false,
        keyGenerator: (req) => req.user?.id || ipKeyGenerator(req.ip || "127.0.0.1"),
        message: { error: "Too many invitation actions. Please wait a few minutes.", code: "RATE_LIMIT_EXCEEDED" },
      });

  const doctorSearchLimiter = disableRateLimit
    ? (req, res, next) => next()
    : rateLimit({
        windowMs: 15 * 60 * 1000,
        max: 25,
        standardHeaders: true,
        legacyHeaders: false,
        keyGenerator: (req) => req.user?.id || ipKeyGenerator(req.ip || "127.0.0.1"),
        message: { error: "Too many patient lookups. Please wait before searching again.", code: "RATE_LIMIT_EXCEEDED" },
      });

  const DEFAULT_DOCTOR_SCOPES = {
    medications: true,
    vitals: true,
    glucose: true,
    activity: false,
    sleep: false,
    nutrition: false,
    records: true,
  };

  function normalizeDoctorPermissions(raw, fallback = DEFAULT_DOCTOR_SCOPES) {
    const out = {};
    const src = raw && typeof raw === "object" ? raw : {};
    for (const scope of RELATIONSHIP_SCOPES) {
      out[scope] = src[scope] !== undefined ? Boolean(src[scope]) : Boolean(fallback?.[scope]);
    }
    return out;
  }

  function getAcceptedDoctorRel(doctorUserId, patientUserId) {
    return toPlain(
      db.prepare(`
        SELECT * FROM doctor_patient_relationships
        WHERE doctor_user_id = ? AND patient_user_id = ? AND status IN ('accepted', 'active')
      `).get(doctorUserId, patientUserId)
    );
  }

  function recordInvitationAudit({
    invitationId = null,
    relationshipId = null,
    actorUserId,
    actorRole,
    eventType,
    previousStatus = null,
    newStatus,
    metadata = null,
    ip = null,
  }) {
    db.prepare(`
      INSERT INTO invitation_audit_events
        (id, invitation_id, relationship_id, actor_user_id, actor_role, event_type, previous_status, new_status, metadata_json, ip_address, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      crypto.randomUUID(),
      invitationId,
      relationshipId,
      actorUserId,
      actorRole,
      eventType,
      previousStatus,
      newStatus,
      metadata ? JSON.stringify(metadata) : null,
      ip,
      new Date().toISOString()
    );
  }

  function expireStaleInvitations({ doctorUserId = null, patientUserId = null } = {}) {
    const now = new Date().toISOString();
    let where = "status = 'pending' AND expires_at <= ?";
    const params = [now];
    if (doctorUserId) {
      where += " AND doctor_user_id = ?";
      params.push(doctorUserId);
    }
    if (patientUserId) {
      where += " AND patient_user_id = ?";
      params.push(patientUserId);
    }
    const stale = db.prepare(`SELECT * FROM doctor_invitations WHERE ${where}`).all(...params).map(toPlain);
    if (!stale.length) return;
    runTransaction(db, () => {
      const upd = db.prepare("UPDATE doctor_invitations SET status = 'expired', updated_at = ? WHERE id = ? AND status = 'pending'");
      for (const inv of stale) {
        const res = upd.run(now, inv.id);
        if (res.changes > 0) {
          recordInvitationAudit({
            invitationId: inv.id,
            actorUserId: inv.doctor_user_id,
            actorRole: "system",
            eventType: "INVITATION_EXPIRED",
            previousStatus: "pending",
            newStatus: "expired",
            metadata: { expiresAt: inv.expires_at },
          });
        }
      }
    });
  }

  function maskEmailAddress(email) {
    const [local = "", domain = ""] = String(email || "").split("@");
    if (!local || !domain) return "verified account";
    const visible = local.length <= 2 ? local[0] || "*" : local.slice(0, 2);
    return `${visible}***@${domain}`;
  }

  function signPatientSearchToken({ doctorUserId, patientUserId }) {
    const payload = Buffer.from(
      JSON.stringify({
        sub: "doctor-invite-target",
        d: doctorUserId,
        p: patientUserId,
        exp: Date.now() + 15 * 60 * 1000,
      })
    ).toString("base64url");
    const sig = crypto.createHmac("sha256", jwtSecret).update(payload).digest("base64url");
    return `${payload}.${sig}`;
  }

  function verifyPatientSearchToken(token, doctorUserId) {
    const parts = String(token || "").split(".");
    if (parts.length !== 2) return null;
    const [payloadB64, sig] = parts;
    const expected = crypto.createHmac("sha256", jwtSecret).update(payloadB64).digest("base64url");
    if (!safeEqual(sig, expected)) return null;
    try {
      const parsed = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8"));
      if (parsed?.sub !== "doctor-invite-target" || parsed.d !== doctorUserId || !parsed.p) return null;
      if (Date.now() > Number(parsed.exp || 0)) return null;
      return String(parsed.p);
    } catch {
      return null;
    }
  }

  const apiLimiter = disableRateLimit
    ? (req, res, next) => next()
    : rateLimit({
        windowMs: 15 * 60 * 1000,
        max: 400,
      });

  app.use("/api/", apiLimiter);

  const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: MAX_UPLOAD_BYTES },
  });

  function buildSessionPolicy(absExpiresAt = Date.now() + config.sessionAbsoluteLifetimeMs) {
    return {
      idleTimeoutMs: config.sessionIdleTimeoutMs,
      absoluteLifetimeMs: config.sessionAbsoluteLifetimeMs,
      absoluteExpiresAt: absExpiresAt,
    };
  }

  function signToken(user, req = null) {
    const jti = crypto.randomUUID();
    const sid = crypto.randomUUID();
    const sv = Number(user.session_version || 1);
    const nowMs = Date.now();
    const absExpiresAt = nowMs + config.sessionAbsoluteLifetimeMs;
    db.prepare(`
      INSERT INTO user_sessions (sid, user_id, session_version, created_at, last_activity_at, expires_at, revoked_at, user_agent, ip_address)
      VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?)
    `).run(
      sid,
      user.id,
      sv,
      nowMs,
      nowMs,
      absExpiresAt,
      req ? String(req.headers["user-agent"] || "").slice(0, 255) : null,
      req?.ip || null
    );
    db.prepare("DELETE FROM user_sessions WHERE expires_at < ?").run(nowMs - 86400000);
    return jwt.sign(
      { sub: user.id, role: user.role, jti, sv, sid },
      jwtSecret,
      { expiresIn: jwtExpiry, algorithm: "HS256" }
    );
  }

  function validateRequest(req, res, next) {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ error: errors.array()[0].msg, details: errors.array() });
    }
    next();
  }

  function requireAuth(req, res, next) {
    const header = req.headers.authorization || "";
    const token = header.startsWith("Bearer ") ? header.slice(7) : null;
    if (!token) return res.status(401).json({ error: "Missing or invalid Authorization header", code: "NO_TOKEN" });
    try {
      const payload = jwt.verify(token, jwtSecret, { algorithms: ["HS256"] });
      if (payload.jti) {
        const revoked = db.prepare("SELECT jti FROM revoked_tokens WHERE jti = ?").get(payload.jti);
        if (revoked) return res.status(401).json({ error: "Session has been logged out", code: "SESSION_REVOKED" });
      }
      const user = toPlain(db.prepare("SELECT * FROM users WHERE id = ?").get(payload.sub));
      if (!user) return res.status(401).json({ error: "Invalid or expired session", code: "INVALID_SESSION" });
      if (Number(payload.sv || 1) !== Number(user.session_version || 1)) {
        return res.status(401).json({ error: "Session invalidated. Please sign in again.", code: "SESSION_REVOKED" });
      }
      if (payload.sid) {
        const nowMs = Date.now();
        const sess = toPlain(
          db.prepare("SELECT * FROM user_sessions WHERE sid = ? AND user_id = ?").get(payload.sid, user.id)
        );
        if (!sess || sess.revoked_at != null) {
          return res.status(401).json({ error: "Session has been logged out or revoked.", code: "SESSION_REVOKED" });
        }
        if (nowMs > Number(sess.expires_at)) {
          db.prepare("UPDATE user_sessions SET revoked_at = ? WHERE sid = ?").run(nowMs, sess.sid);
          return res.status(401).json({ error: "Your 12-hour session has expired. Please sign in again.", code: "SESSION_EXPIRED" });
        }
        if (nowMs - Number(sess.last_activity_at) > config.sessionIdleTimeoutMs) {
          db.prepare("UPDATE user_sessions SET revoked_at = ? WHERE sid = ?").run(nowMs, sess.sid);
          return res.status(401).json({ error: "Your session expired due to inactivity. Please sign in again.", code: "SESSION_IDLE_TIMEOUT" });
        }
        db.prepare("UPDATE user_sessions SET last_activity_at = ? WHERE sid = ?").run(nowMs, sess.sid);
        req.sessionRecord = { ...sess, last_activity_at: nowMs };
      }
      req.user = user;
      req.tokenPayload = payload;
      next();
    } catch {
      return res.status(401).json({ error: "Invalid or expired session", code: "SESSION_EXPIRED" });
    }
  }

  function requireRole(...roles) {
    return (req, res, next) => {
      if (!req.user || !roles.includes(req.user.role)) {
        logAudit(db, {
          userId: req.user?.id || null,
          action: "ROLE_ACCESS_DENIED",
          resourceType: "auth",
          ip: req.ip,
          metadata: { required: roles, actual: req.user?.role },
        });
        return res.status(403).json({ error: "Forbidden for your account role" });
      }
      next();
    };
  }

  /* -------------------------------- health -------------------------------- */

  const startedAtMs = Date.now();

  app.get("/api/health", (req, res) => {
    const envSource = options.env || process.env;
    const dpoEmail = String(envSource.DPO_EMAIL ?? process.env.DPO_EMAIL ?? "").trim() || null;
    const dpoName = String(envSource.DPO_NAME ?? process.env.DPO_NAME ?? "").trim() || null;

    let dbHealthy = false;
    let schemaVersion = 0;
    try {
      db.prepare("SELECT 1 AS ok").get();
      const row = db.prepare("SELECT MAX(version) AS v FROM schema_migrations").get();
      schemaVersion = Number(row?.v || 0);
      dbHealthy = schemaVersion > 0;
    } catch {
      dbHealthy = false;
    }

    const payload = {
      ok: dbHealthy,
      service: "medisense-server",
      dbHealthy,
      schemaVersion,
      uptimeSec: Math.round((Date.now() - startedAtMs) / 1000),
      ...publicHealthConfig(config),
      pushConfigured: Boolean(vapid?.publicKey),
      dpoConfigured: Boolean(dpoEmail),
      dpoContact: dpoEmail ? { name: dpoName || "Data Protection Grievance Officer", email: dpoEmail } : null,
      backup: {
        enabled: backupState.enabled,
        lastBackupAt: backupState.lastBackupAt,
        healthy: !backupState.lastBackupError,
      },
      time: new Date().toISOString(),
    };

    return res.status(dbHealthy ? 200 : 503).json(payload);
  });

  /* --------------------------------- auth --------------------------------- */

  app.post(
    "/api/auth/register",
    authLimiter,
    [
      body("name").trim().isLength({ min: 2, max: 120 }).withMessage("Name must be 2–120 characters."),
      body("email").trim().isEmail().normalizeEmail().withMessage("Please enter a valid email address."),
      body("password")
        .isString()
        .isLength({ min: 8, max: 128 })
        .withMessage("Password must be at least 8 characters.")
        .matches(/[A-Za-z]/)
        .withMessage("Password must include at least one letter.")
        .matches(/[0-9]/)
        .withMessage("Password must include at least one number."),
      body("role").optional().isIn(["patient", "caregiver", "doctor"]).withMessage("Invalid role."),
    ],
    validateRequest,
    async (req, res) => {
      const { name, email, password, role = "patient", inviteCode, consentPrivacy, consentHealthProcessing } = req.body;

      // In production require explicit DPDP consent flags; allow legacy API callers if omitted only in non-strict dev or require true when provided
      if (consentPrivacy === false || consentHealthProcessing === false || (config.isProd && (!consentPrivacy || !consentHealthProcessing))) {
        return res.status(400).json({ error: "Consent to Privacy Notice and health data processing is required." });
      }

      if (role === "doctor") {
        const expectedCode = config.doctorInviteCode;
        const code = inviteCode || req.body.doctorInviteCode;
        if (config.isProd) {
          if (!expectedCode || !safeEqual(String(code || ""), expectedCode)) {
            return res.status(403).json({ error: "Doctor accounts require a valid clinic provisioning code." });
          }
        } else if (expectedCode && !safeEqual(String(code || ""), expectedCode)) {
          return res.status(403).json({ error: "Invalid clinic invite code for doctor account." });
        }
      }

      const normalizedEmail = email.toLowerCase();
      const existing = db.prepare("SELECT id FROM users WHERE email = ?").get(normalizedEmail);
      if (existing) {
        return res.status(409).json({ error: "An account with that email already exists." });
      }

      const id = crypto.randomUUID();
      const now = new Date().toISOString();
      const passwordHash = bcrypt.hashSync(password, SALT_ROUNDS);
      const rawVerifyToken = crypto.randomBytes(24).toString("hex");
      const verifyHash = sha256Hex(rawVerifyToken);

      runTransaction(db, () => {
        db.prepare(`
          INSERT INTO users (id, name, email, password_hash, role, email_verified, verification_token_hash, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?)
        `).run(id, name.trim(), normalizedEmail, passwordHash, role, verifyHash, now, now);

        db.prepare(`
          INSERT INTO consent_records (id, user_id, consent_type, policy_version, granted, ip_address, granted_at)
          VALUES (?, ?, 'privacy_and_health_processing', '1.0', 1, ?, ?)
        `).run(crypto.randomUUID(), id, req.ip || null, now);

        // Auto-link any pending caregiver invitations sent to this email
        if (role === "caregiver") {
          db.prepare(`
            UPDATE caregiver_relationships
            SET caregiver_user_id = ?, caregiver_name = COALESCE(caregiver_name, ?), status = 'active', updated_at = ?
            WHERE caregiver_email = ? AND status = 'pending'
          `).run(id, name.trim(), now, normalizedEmail);
        }

        // Provision doctor profile on doctor registration
        if (role === "doctor") {
          const specialty = String(req.body.specialty || "General Medicine").trim().slice(0, 120);
          const clinic = String(req.body.clinic || "MediSense Clinic").trim().slice(0, 160);
          const credentials = req.body.credentials ? String(req.body.credentials).trim().slice(0, 160) : null;
          db.prepare(`
            INSERT INTO doctor_profiles (id, user_id, name, specialty, email, phone, clinic, credentials, verified, created_at)
            VALUES (?, ?, ?, ?, ?, NULL, ?, ?, 0, ?)
          `).run(crypto.randomUUID(), id, name.trim(), specialty, normalizedEmail, clinic, credentials, now);
        }
      });

      logAudit(db, { userId: id, action: "USER_REGISTER", resourceType: "auth", resourceId: id, ip: req.ip, metadata: { role } });

      let verificationEmailSent = false;
      if (mailer.isConfigured) {
        const reqOrigin = req.headers.origin;
        const originBase = (reqOrigin && allowedOrigins.includes(reqOrigin)) ? reqOrigin : allowedOrigins?.[0];
        const verifyUrl = originBase
          ? `${String(originBase).replace(/\/+$/, "")}/?verifyToken=${encodeURIComponent(rawVerifyToken)}`
          : undefined;
        const mailResult = await mailer.sendVerificationEmail({
          to: normalizedEmail,
          name: name.trim(),
          token: rawVerifyToken,
          verifyUrl,
        });
        verificationEmailSent = Boolean(mailResult?.sent);
      } else if (!config.isProd) {
        console.log(`[medisense-mail] Verification token generated for ${normalizedEmail} (delivery skipped: SMTP not configured; tokens are never logged)`);
      }

      const user = toPlain(db.prepare("SELECT * FROM users WHERE id = ?").get(id));
      const token = signToken(user, req);
      const payload = {
        token,
        user: publicUser(user),
        verificationEmailSent,
        sessionPolicy: buildSessionPolicy(),
      };
      if (!config.isProd && config.returnDevTokens) {
        payload.devVerificationToken = rawVerifyToken;
      }
      return res.status(201).json(payload);
    }
  );

  app.post(
    "/api/auth/login",
    authLimiter,
    [
      body("email").trim().isEmail().normalizeEmail().withMessage("Valid email is required."),
      body("password").isString().notEmpty().withMessage("Password is required."),
      body("expectedRole").optional().isIn(["patient", "doctor", "caregiver"]),
    ],
    validateRequest,
    (req, res) => {
      const { email, password, expectedRole } = req.body;
      const user = toPlain(db.prepare("SELECT * FROM users WHERE email = ?").get(email.toLowerCase()));
      if (!user || !bcrypt.compareSync(password, user.password_hash)) {
        logAudit(db, { userId: user?.id || null, action: "LOGIN_FAILED", resourceType: "auth", ip: req.ip, metadata: { email: email.toLowerCase() } });
        return res.status(401).json({ error: "Incorrect email or password." });
      }
      if (expectedRole && user.role !== expectedRole) {
        logAudit(db, { userId: user.id, action: "ROLE_MISMATCH_LOGIN", resourceType: "auth", ip: req.ip, metadata: { expectedRole, actualRole: user.role } });
        return res.status(403).json({
          error: `This account is registered as "${user.role}", not "${expectedRole}". Switch to the ${user.role} tab to sign in.`,
        });
      }

      logAudit(db, { userId: user.id, action: "LOGIN_SUCCESS", resourceType: "auth", resourceId: user.id, ip: req.ip });
      return res.json({
        token: signToken(user, req),
        user: publicUser(user),
        sessionPolicy: buildSessionPolicy(),
      });
    }
  );

  app.post("/api/auth/logout", requireAuth, (req, res) => {
    const jti = req.tokenPayload?.jti;
    const sid = req.tokenPayload?.sid;
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const expIso = req.tokenPayload?.exp
      ? new Date(req.tokenPayload.exp * 1000).toISOString()
      : new Date(nowMs + 86400000).toISOString();
    if (jti) {
      db.prepare(`
        INSERT OR IGNORE INTO revoked_tokens (jti, user_id, expires_at, revoked_at)
        VALUES (?, ?, ?, ?)
      `).run(jti, req.user.id, expIso, nowIso);
    }
    if (sid) {
      db.prepare("UPDATE user_sessions SET revoked_at = ? WHERE sid = ? AND user_id = ?").run(nowMs, sid, req.user.id);
    }
    db.prepare("DELETE FROM revoked_tokens WHERE expires_at < ?").run(nowIso);
    logAudit(db, { userId: req.user.id, action: "LOGOUT", resourceType: "auth", ip: req.ip });
    res.json({ ok: true });
  });

  app.post(
    "/api/auth/verify-email",
    authLimiter,
    [body("token").isString().isLength({ min: 10 }).withMessage("Valid verification token is required.")],
    validateRequest,
    (req, res) => {
      const hash = sha256Hex(req.body.token);
      const user = toPlain(db.prepare("SELECT * FROM users WHERE verification_token_hash = ?").get(hash));
      if (!user) return res.status(400).json({ error: "Invalid or expired verification token." });
      db.prepare("UPDATE users SET email_verified = 1, verification_token_hash = NULL, updated_at = ? WHERE id = ?").run(
        new Date().toISOString(),
        user.id
      );
      logAudit(db, { userId: user.id, action: "EMAIL_VERIFIED", resourceType: "auth", ip: req.ip });
      res.json({ ok: true, emailVerified: true });
    }
  );

  app.post(
    "/api/auth/forgot-password",
    passwordResetLimiter,
    [body("email").trim().isEmail().normalizeEmail().withMessage("Valid email is required.")],
    validateRequest,
    async (req, res) => {
      if (config.isProd && !mailer.isConfigured) {
        return res.status(503).json({
          error: "Password reset email delivery is unavailable because SMTP is not configured on this server.",
          emailSent: false,
          code: "SMTP_NOT_CONFIGURED",
        });
      }

      const normalized = req.body.email.toLowerCase();
      const user = toPlain(db.prepare("SELECT * FROM users WHERE email = ?").get(normalized));
      let devToken;
      let deliveryFailed = false;
      let deliveryReason = null;

      if (user) {
        devToken = crypto.randomInt(100000, 1000000).toString();
        const hash = sha256Hex(devToken);
        const expires = new Date(Date.now() + 30 * 60 * 1000).toISOString();
        db.prepare(
          "UPDATE users SET reset_token_hash = ?, reset_token_expires_at = ?, reset_attempts = 0, updated_at = ? WHERE id = ?"
        ).run(
          hash,
          expires,
          new Date().toISOString(),
          user.id
        );
        logAudit(db, { userId: user.id, action: "PASSWORD_RESET_REQUESTED", resourceType: "auth", ip: req.ip });

        if (mailer.isConfigured) {
          const mailResult = await mailer.sendPasswordResetEmail({
            to: normalized,
            name: user.name,
            token: devToken,
          });
          if (!mailResult?.sent) {
            deliveryFailed = true;
            deliveryReason = mailResult?.reason;
          }
        } else if (!config.isProd) {
          console.log(`[medisense-mail] Password reset OTP generated for ${normalized} (delivery skipped: mailer not configured; tokens are never logged)`);
        }
      }

      if (deliveryFailed) {
        const isRateLimit = deliveryReason === "RATE_LIMIT_EXCEEDED";
        return res.status(isRateLimit ? 429 : 502).json({
          error: isRateLimit
            ? "Email delivery rate limit reached. Please wait a few minutes before trying again."
            : "Unable to send password reset email right now. Please try again later.",
          emailSent: false,
          code: deliveryReason || "SMTP_DELIVERY_FAILED",
        });
      }

      const resp = mailer.isConfigured
        ? {
            ok: true,
            emailSent: true,
            message: "If an account exists for that email, a 6-digit password reset code has been sent.",
          }
        : {
            ok: true,
            emailSent: false,
            message:
              "Email service is not configured on this server. In development, check the server console for the reset code.",
          };

      if (devToken && !config.isProd && config.returnDevTokens) {
        resp.devResetToken = devToken;
      }
      return res.json(resp);
    }
  );

  app.post(
    "/api/auth/verify-reset-otp",
    authLimiter,
    [
      body("email").trim().isEmail().normalizeEmail().withMessage("Valid email is required."),
      body("otp").optional().isString().matches(/^\d{6}$/).withMessage("Valid 6-digit verification code is required."),
      body("token").optional().isString().matches(/^\d{6}$/).withMessage("Valid 6-digit verification code is required."),
    ],
    validateRequest,
    (req, res) => {
      const code = req.body.otp || req.body.token;
      if (!code) {
        return res.status(400).json({ error: "A 6-digit verification code is required." });
      }
      const nowIso = new Date().toISOString();
      const candidate = toPlain(db.prepare("SELECT * FROM users WHERE email = ?").get(req.body.email.toLowerCase()));
      if (!candidate || !candidate.reset_token_hash || !candidate.reset_token_expires_at || candidate.reset_token_expires_at < nowIso) {
        return res.status(400).json({ error: "Verification code is invalid or has expired." });
      }
      const currentAttempts = Number(candidate.reset_attempts || 0);
      if (currentAttempts >= 5) {
        db.prepare("UPDATE users SET reset_token_hash = NULL, reset_token_expires_at = NULL, reset_verified_at = NULL, updated_at = ? WHERE id = ?").run(
          nowIso,
          candidate.id
        );
        return res.status(429).json({ error: "Too many invalid verification attempts. Please request a new code." });
      }
      const hashBuf = Buffer.from(sha256Hex(code), "hex");
      const storedBuf = Buffer.from(candidate.reset_token_hash, "hex");
      const match = hashBuf.length === storedBuf.length && crypto.timingSafeEqual(hashBuf, storedBuf);
      if (!match) {
        const nextAttempts = currentAttempts + 1;
        if (nextAttempts >= 5) {
          db.prepare(
            "UPDATE users SET reset_attempts = ?, reset_token_hash = NULL, reset_token_expires_at = NULL, reset_verified_at = NULL, updated_at = ? WHERE id = ?"
          ).run(nextAttempts, nowIso, candidate.id);
          logAudit(db, { userId: candidate.id, action: "PASSWORD_RESET_LOCKED", resourceType: "auth", ip: req.ip });
          return res.status(429).json({ error: "Too many invalid verification attempts. Please request a new code." });
        }
        db.prepare("UPDATE users SET reset_attempts = ?, updated_at = ? WHERE id = ?").run(nextAttempts, nowIso, candidate.id);
        return res.status(400).json({ error: "Incorrect 6-digit verification code." });
      }

      const resetGrant = crypto.randomBytes(24).toString("hex");
      const grantHash = sha256Hex(resetGrant);
      const grantExpires = new Date(Date.now() + 10 * 60 * 1000).toISOString();
      const updated = db.prepare(`
        UPDATE users
        SET reset_token_hash = ?, reset_token_expires_at = ?, reset_verified_at = ?, reset_attempts = 0, updated_at = ?
        WHERE id = ? AND reset_token_hash = ?
      `).run(grantHash, grantExpires, nowIso, nowIso, candidate.id, candidate.reset_token_hash);

      if (updated.changes !== 1) {
        return res.status(409).json({ error: "Verification code was already consumed. Request a new code." });
      }
      logAudit(db, { userId: candidate.id, action: "PASSWORD_RESET_OTP_VERIFIED", resourceType: "auth", ip: req.ip });
      return res.json({ ok: true, verified: true, resetGrant });
    }
  );

  app.post(
    "/api/auth/reset-password",
    authLimiter,
    [
      body("email").optional().trim().isEmail().normalizeEmail().withMessage("Valid email is required."),
      body("token").isString().isLength({ min: 6, max: 128 }).withMessage("Valid reset token is required."),
      body("newPassword")
        .isString()
        .isLength({ min: 8, max: 128 })
        .withMessage("New password must be at least 8 characters.")
        .matches(/[A-Za-z]/)
        .withMessage("Password must include a letter.")
        .matches(/[0-9]/)
        .withMessage("Password must include a number."),
    ],
    validateRequest,
    (req, res) => {
      const hash = sha256Hex(req.body.token);
      const nowIso = new Date().toISOString();
      const nowMs = Date.now();
      let user = null;

      if (req.body.email) {
        const candidate = toPlain(db.prepare("SELECT * FROM users WHERE email = ?").get(req.body.email.toLowerCase()));
        if (!candidate || !candidate.reset_token_hash || !candidate.reset_token_expires_at || candidate.reset_token_expires_at < nowIso) {
          return res.status(400).json({ error: "Reset code is invalid or has expired." });
        }
        const currentAttempts = Number(candidate.reset_attempts || 0);
        if (currentAttempts >= 5) {
          db.prepare("UPDATE users SET reset_token_hash = NULL, reset_token_expires_at = NULL, reset_verified_at = NULL, updated_at = ? WHERE id = ?").run(
            nowIso,
            candidate.id
          );
          return res.status(429).json({ error: "Too many invalid reset attempts. Please request a new reset code." });
        }
        const hashBuf = Buffer.from(hash, "hex");
        const storedBuf = Buffer.from(candidate.reset_token_hash, "hex");
        const match = hashBuf.length === storedBuf.length && crypto.timingSafeEqual(hashBuf, storedBuf);
        if (!match) {
          const nextAttempts = currentAttempts + 1;
          if (nextAttempts >= 5) {
            db.prepare(
              "UPDATE users SET reset_attempts = ?, reset_token_hash = NULL, reset_token_expires_at = NULL, reset_verified_at = NULL, updated_at = ? WHERE id = ?"
            ).run(nextAttempts, nowIso, candidate.id);
            logAudit(db, { userId: candidate.id, action: "PASSWORD_RESET_LOCKED", resourceType: "auth", ip: req.ip });
            return res.status(429).json({ error: "Too many invalid reset attempts. Please request a new reset code." });
          }
          db.prepare("UPDATE users SET reset_attempts = ?, updated_at = ? WHERE id = ?").run(nextAttempts, nowIso, candidate.id);
          return res.status(400).json({ error: "Reset code is invalid or has expired." });
        }
        user = candidate;
      } else {
        user = toPlain(db.prepare("SELECT * FROM users WHERE reset_token_hash = ?").get(hash));
        if (!user || !user.reset_token_expires_at || user.reset_token_expires_at < nowIso || Number(user.reset_attempts || 0) >= 5) {
          return res.status(400).json({ error: "Reset code is invalid or has expired." });
        }
      }

      const newHash = bcrypt.hashSync(req.body.newPassword, SALT_ROUNDS);
      let updatedCount = 0;
      runTransaction(db, () => {
        const resUpdate = db.prepare(`
          UPDATE users
          SET password_hash = ?, reset_token_hash = NULL, reset_token_expires_at = NULL, reset_verified_at = NULL, reset_attempts = 0,
              session_version = COALESCE(session_version, 1) + 1, updated_at = ?
          WHERE id = ? AND reset_token_hash = ?
        `).run(newHash, nowIso, user.id, user.reset_token_hash);
        updatedCount = resUpdate.changes;
        if (updatedCount === 1) {
          db.prepare("UPDATE user_sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL").run(nowMs, user.id);
        }
      });
      if (updatedCount !== 1) {
        return res.status(409).json({ error: "Reset code has already been used or superseded." });
      }
      logAudit(db, { userId: user.id, action: "PASSWORD_RESET_COMPLETED", resourceType: "auth", ip: req.ip });
      res.json({ ok: true, message: "Password updated. You can now sign in with your new password." });
    }
  );

  app.post("/api/auth/session/ping", requireAuth, (req, res) => {
    const abs = req.sessionRecord?.expires_at ? Number(req.sessionRecord.expires_at) : Date.now() + config.sessionAbsoluteLifetimeMs;
    res.json({ ok: true, sessionPolicy: buildSessionPolicy(abs) });
  });

  app.get("/api/me", requireAuth, (req, res) => {
    const abs = req.sessionRecord?.expires_at ? Number(req.sessionRecord.expires_at) : Date.now() + config.sessionAbsoluteLifetimeMs;
    res.json({ user: publicUser(req.user), sessionPolicy: buildSessionPolicy(abs) });
  });

  app.delete(
    "/api/auth/account",
    requireAuth,
    [body("password").isString().notEmpty().withMessage("Password confirmation is required to delete your account.")],
    validateRequest,
    async (req, res) => {
      if (!bcrypt.compareSync(req.body.password, req.user.password_hash)) {
        return res.status(401).json({ error: "Password confirmation does not match." });
      }
      const userId = req.user.id;
      const userDocs = db.prepare("SELECT storage_path, storage_provider FROM documents WHERE user_id = ?").all(userId);
      for (const doc of userDocs) {
        if (doc.storage_provider === "local" && doc.storage_path && fs.existsSync(doc.storage_path)) {
          try { fs.unlinkSync(doc.storage_path); } catch {}
        } else if (doc.storage_provider === "supabase" && config.supabase.configured) {
          await deleteSupabaseObject(config.supabase, doc.storage_path);
        }
      }
      const userUploadDir = path.join(uploadsDir, userId);
      if (fs.existsSync(userUploadDir)) {
        try { fs.rmSync(userUploadDir, { recursive: true, force: true }); } catch {}
      }

      runTransaction(db, () => {
        logAudit(db, { userId: null, action: "ACCOUNT_ERASED_DPDP", resourceType: "user", resourceId: sha256Hex(userId), ip: req.ip });
        db.prepare("DELETE FROM users WHERE id = ?").run(userId);
      });
      res.json({ ok: true, deleted: true });
    }
  );

  /* -------------------------- per-user kv data store -------------------------- */

  app.get("/api/data", requireAuth, (req, res) => {
    const prefix = typeof req.query.prefix === "string" ? req.query.prefix : "";
    const rows = db.prepare("SELECT key FROM user_kv_store WHERE user_id = ?").all(req.user.id);
    const keys = rows.map((r) => r.key).filter((k) => !prefix || k.startsWith(prefix));
    res.json({ keys, prefix: prefix || undefined, shared: false });
  });

  /* ----------------------- DPDP export & consent endpoints ---------------------- */
  // Defined BEFORE /api/data/:key so /api/data/export is matched explicitly.

  app.get("/api/data/export", requireAuth, (req, res) => {
    const uid = req.user.id;
    const kvRows = db.prepare("SELECT key, value, updated_at FROM user_kv_store WHERE user_id = ?").all(uid);
    const parsedKv = {};
    for (const r of kvRows) {
      try { parsedKv[r.key] = JSON.parse(r.value); } catch { parsedKv[r.key] = r.value; }
    }
    const exportBundle = {
      schemaVersion: "1.0",
      exportedAt: new Date().toISOString(),
      regulation: "DPDP Act Data Portability Export",
      user: publicUser(req.user),
      profile: toPlain(db.prepare("SELECT * FROM patient_profiles WHERE user_id = ?").get(uid)),
      medications: db.prepare("SELECT * FROM medications WHERE user_id = ?").all(uid).map(toPlain),
      doseHistory: db.prepare("SELECT * FROM dose_history WHERE user_id = ?").all(uid).map(toPlain),
      healthMeasurements: db.prepare("SELECT * FROM health_measurements WHERE user_id = ?").all(uid).map(toPlain),
      medicalRecords: db.prepare("SELECT * FROM medical_records WHERE user_id = ?").all(uid).map(toPlain),
      documents: db.prepare("SELECT id, original_name, mime_type, size_bytes, category, sha256, created_at FROM documents WHERE user_id = ?").all(uid).map(toPlain),
      appointments: db.prepare("SELECT * FROM appointments WHERE user_id = ?").all(uid).map(toPlain),
      caregiverRelationships: db.prepare("SELECT id, caregiver_email, caregiver_name, relationship_role, status, permissions_json, created_at FROM caregiver_relationships WHERE patient_user_id = ?").all(uid).map(toPlain),
      doctorRelationships: db.prepare("SELECT dpr.id, dpr.doctor_user_id, dpr.invitation_id, u.name AS doctor_name, u.email AS doctor_email, dpr.status, dpr.permissions_json, dpr.is_demo, dpr.consent_granted_at, dpr.consent_revoked_at, dpr.created_at FROM doctor_patient_relationships dpr LEFT JOIN users u ON u.id = dpr.doctor_user_id WHERE dpr.patient_user_id = ?").all(uid).map(toPlain),
      doctorInvitations: db.prepare("SELECT di.id, di.doctor_user_id, u.name AS doctor_name, di.status, di.message, di.proposed_permissions_json, di.expires_at, di.is_demo, di.responded_at, di.cancelled_at, di.revoked_at, di.created_at FROM doctor_invitations di LEFT JOIN users u ON u.id = di.doctor_user_id WHERE di.patient_user_id = ?").all(uid).map(toPlain),
      invitationAuditEvents: db.prepare("SELECT iae.id, iae.invitation_id, iae.relationship_id, iae.actor_role, iae.event_type, iae.previous_status, iae.new_status, iae.created_at FROM invitation_audit_events iae LEFT JOIN doctor_invitations di ON di.id = iae.invitation_id LEFT JOIN doctor_patient_relationships dpr ON dpr.id = iae.relationship_id WHERE di.patient_user_id = ? OR dpr.patient_user_id = ? OR iae.actor_user_id = ? ORDER BY iae.created_at DESC").all(uid, uid, uid).map(toPlain),
      messages: db.prepare("SELECT id, sender, body, sent_date, sent_time, is_read FROM messages WHERE thread_patient_id = ? OR user_id = ? ORDER BY sent_date ASC, sent_time ASC").all(uid, uid).map(toPlain),
      notifications: db.prepare("SELECT * FROM notifications WHERE user_id = ?").all(uid).map(toPlain),
      medicationSchedules: db.prepare("SELECT id, med_id, name, times_json, start_date, end_date, active FROM medications WHERE user_id = ?").all(uid).map(toPlain),
      consents: db.prepare("SELECT id, consent_type, policy_version, granted, granted_at, revoked_at FROM consent_records WHERE user_id = ?").all(uid).map(toPlain),
      auditLogs: db.prepare("SELECT id, action, resource_type, created_at FROM audit_logs WHERE user_id = ? ORDER BY created_at DESC LIMIT 100").all(uid).map(toPlain),
      appState: parsedKv,
    };
    logAudit(db, { userId: uid, action: "DATA_EXPORT_DPDP", resourceType: "data", ip: req.ip });
    res.json(exportBundle);
  });

  app.get(
    "/api/data/:key",
    requireAuth,
    [param("key").matches(/^[a-zA-Z0-9_.-]{1,64}$/).withMessage("Invalid storage key.")],
    validateRequest,
    (req, res) => {
      const row = db
        .prepare("SELECT value, updated_at FROM user_kv_store WHERE user_id = ? AND key = ?")
        .get(req.user.id, req.params.key);
      if (!row) return res.status(404).json({ error: `Key not found: ${req.params.key}` });
      res.json({ key: req.params.key, value: row.value, updatedAt: row.updated_at, shared: false });
    }
  );

  app.put(
    "/api/data/:key",
    requireAuth,
    [
      param("key").matches(/^[a-zA-Z0-9_.-]{1,64}$/).withMessage("Invalid storage key."),
      body("value").isString().withMessage("`value` must be a string (JSON stringified)."),
      body("baseUpdatedAt").optional({ nullable: true }).isString(),
      body("forceOverwrite").optional().isBoolean(),
    ],
    validateRequest,
    (req, res) => {
      const { value, baseUpdatedAt, forceOverwrite = false } = req.body;
      if (Buffer.byteLength(value, "utf8") > 5 * 1024 * 1024) {
        return res.status(413).json({ error: "Value exceeds 5MB limit." });
      }
      const existing = db
        .prepare("SELECT value, updated_at FROM user_kv_store WHERE user_id = ? AND key = ?")
        .get(req.user.id, req.params.key);

      if (
        existing &&
        baseUpdatedAt &&
        !forceOverwrite &&
        String(existing.updated_at) > String(baseUpdatedAt)
      ) {
        return res.status(409).json({
          error: "Newer health data was saved on another device. Choose how to resolve the sync conflict.",
          code: "SYNC_CONFLICT",
          serverUpdatedAt: existing.updated_at,
          serverValue: existing.value,
        });
      }

      const now = new Date().toISOString();
      db.prepare(`
        INSERT INTO user_kv_store (user_id, key, value, updated_at)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(user_id, key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at
      `).run(req.user.id, req.params.key, value, now);

      if (req.params.key === "medisense_state_v2") {
        syncStateToRelationalTables(db, req.user.id, value);
      }
      res.json({ key: req.params.key, value, updatedAt: now, syncedAt: now, shared: false });
    }
  );

  app.delete(
    "/api/data/:key",
    requireAuth,
    [param("key").matches(/^[a-zA-Z0-9_.-]{1,64}$/).withMessage("Invalid storage key.")],
    validateRequest,
    (req, res) => {
      const info = db
        .prepare("DELETE FROM user_kv_store WHERE user_id = ? AND key = ?")
        .run(req.user.id, req.params.key);
      res.json({ key: req.params.key, deleted: info.changes > 0, shared: false });
    }
  );

  app.get("/api/privacy/consents", requireAuth, (req, res) => {
    const consents = db
      .prepare("SELECT id, consent_type, policy_version, granted, granted_at, revoked_at FROM consent_records WHERE user_id = ? ORDER BY granted_at DESC")
      .all(req.user.id)
      .map(toPlain);
    const auditLogs = db
      .prepare("SELECT id, action, resource_type, resource_id, created_at FROM audit_logs WHERE user_id = ? ORDER BY created_at DESC LIMIT 50")
      .all(req.user.id)
      .map(toPlain);
    const envSource = options.env || process.env;
    const dpoEmail = String(envSource.DPO_EMAIL ?? process.env.DPO_EMAIL ?? "").trim() || null;
    const dpoName = String(envSource.DPO_NAME ?? process.env.DPO_NAME ?? "").trim() || null;
    res.json({
      consents,
      auditLogs,
      dpoConfigured: Boolean(dpoEmail),
      dpoContact: dpoEmail ? { name: dpoName || "Data Protection Grievance Officer", email: dpoEmail } : null,
    });
  });

  app.post(
    "/api/privacy/consents",
    requireAuth,
    [
      body("consentType").isIn(["privacy_and_health_processing", "ai_insights", "push_reminders", "caregiver_sharing"]),
      body("granted").isBoolean(),
    ],
    validateRequest,
    (req, res) => {
      const now = new Date().toISOString();
      const { consentType, granted } = req.body;
      db.prepare(`
        INSERT INTO consent_records (id, user_id, consent_type, policy_version, granted, ip_address, granted_at, revoked_at)
        VALUES (?, ?, ?, '1.0', ?, ?, ?, ?)
      `).run(
        crypto.randomUUID(),
        req.user.id,
        consentType,
        granted ? 1 : 0,
        req.ip || null,
        now,
        granted ? null : now
      );
      logAudit(db, {
        userId: req.user.id,
        action: granted ? "CONSENT_GRANTED" : "CONSENT_REVOKED",
        resourceType: "consent",
        resourceId: consentType,
        ip: req.ip,
      });
      res.json({ ok: true });
    }
  );

  /* -------------------------- medical documents upload -------------------------- */

  app.get("/api/documents", requireAuth, (req, res) => {
    const rows = db
      .prepare("SELECT id, original_name, mime_type, size_bytes, category, storage_provider, sha256, created_at FROM documents WHERE user_id = ? ORDER BY created_at DESC")
      .all(req.user.id)
      .map(toPlain);
    res.json({ documents: rows });
  });

  app.post("/api/documents", requireAuth, upload.single("file"), async (req, res) => {
    const file = req.file;
    if (!file) return res.status(400).json({ error: "No file uploaded." });
    if (!ALLOWED_MIME_TYPES.has(file.mimetype)) {
      return res.status(400).json({ error: "Unsupported file format. Only PDF, PNG, JPG, and WEBP are allowed." });
    }
    if (!validateFileSignature(file.buffer, file.mimetype)) {
      return res.status(400).json({ error: "File contents do not match the declared file type." });
    }

    const docId = crypto.randomUUID();
    const category = String(req.body?.category || "Other").slice(0, 60);
    const storedName = `${docId}${extForMime(file.mimetype)}`;
    const sha256 = sha256Hex(file.buffer);
    const now = new Date().toISOString();

    let storageProvider = "local";
    let storagePath = "";

    if (config.supabase.configured) {
      try {
        const objectPath = `${req.user.id}/${storedName}`;
        const upRes = await fetch(
          `${config.supabase.url}/storage/v1/object/${encodeURIComponent(config.supabase.bucket)}/${encodeStoragePath(objectPath)}`,
          {
            method: "POST",
            headers: {
              Authorization: `Bearer ${config.supabase.serviceKey}`,
              apikey: config.supabase.serviceKey,
              "Content-Type": file.mimetype,
              "x-upsert": "true",
            },
            body: file.buffer,
            signal: AbortSignal.timeout(10000),
          }
        );
        if (!upRes.ok) throw new Error(`Supabase upload HTTP ${upRes.status}`);
        storageProvider = "supabase";
        storagePath = objectPath;
      } catch (err) {
        console.warn("[medisense-docs] Supabase upload failed:", err?.message || "unknown error");
        if (config.isProd) {
          return res.status(502).json({
            error: "Cloud document storage upload failed. Please try again shortly.",
          });
        }
      }
    }

    if (storageProvider === "local") {
      const userDir = path.join(uploadsDir, req.user.id);
      fs.mkdirSync(userDir, { recursive: true });
      storagePath = path.join(userDir, storedName);
      fs.writeFileSync(storagePath, file.buffer);
    }

    db.prepare(`
      INSERT INTO documents (id, user_id, original_name, stored_name, mime_type, size_bytes, category, storage_provider, storage_path, sha256, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      docId,
      req.user.id,
      sanitizeFilename(file.originalname),
      storedName,
      file.mimetype,
      file.size,
      category,
      storageProvider,
      storagePath,
      sha256,
      now
    );

    logAudit(db, {
      userId: req.user.id,
      action: "DOCUMENT_UPLOADED",
      resourceType: "document",
      resourceId: docId,
      ip: req.ip,
      metadata: { mimeType: file.mimetype, sizeBytes: file.size, category },
    });

    res.status(201).json({
      document: {
        id: docId,
        original_name: sanitizeFilename(file.originalname),
        mime_type: file.mimetype,
        size_bytes: file.size,
        category,
        storage_provider: storageProvider,
        sha256,
        created_at: now,
      },
    });
  });

  app.get("/api/documents/:id/content", requireAuth, async (req, res) => {
    const doc = toPlain(db.prepare("SELECT * FROM documents WHERE id = ?").get(req.params.id));
    if (!doc) return res.status(404).json({ error: "Document not found" });

    // Strict ownership check (or active caregiver/doctor with records permission)
    let authorized = doc.user_id === req.user.id;
    const checkRecordsPerm = (permsJson) => {
      try {
        const parsed = JSON.parse(permsJson || "[]");
        if (Array.isArray(parsed)) return parsed.includes("records");
        if (parsed && typeof parsed === "object") return Boolean(parsed.records);
        return false;
      } catch {
        return false;
      }
    };

    if (!authorized && req.user.role === "caregiver") {
      const rel = toPlain(
        db.prepare(`
          SELECT permissions_json FROM caregiver_relationships
          WHERE patient_user_id = ? AND caregiver_user_id = ? AND status = 'active'
        `).get(doc.user_id, req.user.id)
      );
      if (rel && checkRecordsPerm(rel.permissions_json)) {
        authorized = true;
      }
    }
    if (!authorized && req.user.role === "doctor") {
      const docRel = toPlain(
        db.prepare(`
          SELECT permissions_json FROM doctor_patient_relationships
          WHERE patient_user_id = ? AND doctor_user_id = ? AND status IN ('accepted', 'active')
        `).get(doc.user_id, req.user.id)
      );
      if (docRel && checkRecordsPerm(docRel.permissions_json)) {
        authorized = true;
      }
    }

    if (!authorized) {
      logAudit(db, {
        userId: req.user.id,
        action: "DOCUMENT_ACCESS_DENIED",
        resourceType: "document",
        resourceId: doc.id,
        ip: req.ip,
      });
      return res.status(403).json({ error: "Access denied to this document" });
    }

    logAudit(db, {
      userId: req.user.id,
      action: "DOCUMENT_ACCESSED",
      resourceType: "document",
      resourceId: doc.id,
      ip: req.ip,
      metadata: { originalName: doc.original_name, mimeType: doc.mime_type },
    });

    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Content-Type", doc.mime_type);
    res.setHeader(
      "Content-Disposition",
      `inline; filename="${sanitizeFilename(doc.original_name)}"`
    );

    if (doc.storage_provider === "supabase" && config.supabase.configured) {
      try {
        const dlRes = await fetch(
          `${config.supabase.url}/storage/v1/object/${encodeURIComponent(config.supabase.bucket)}/${encodeStoragePath(doc.storage_path)}`,
          {
            headers: {
              Authorization: `Bearer ${config.supabase.serviceKey}`,
              apikey: config.supabase.serviceKey,
            },
            signal: AbortSignal.timeout(10000),
          }
        );
        if (!dlRes.ok) return res.status(502).json({ error: "Failed to retrieve document from cloud storage" });
        const arrBuf = await dlRes.arrayBuffer();
        return res.send(Buffer.from(arrBuf));
      } catch {
        return res.status(502).json({ error: "Failed to retrieve document from cloud storage" });
      }
    }

    if (!doc.storage_path || !fs.existsSync(doc.storage_path)) {
      return res.status(404).json({ error: "Document file not found" });
    }
    return res.sendFile(path.resolve(doc.storage_path));
  });

  app.delete("/api/documents/:id", requireAuth, async (req, res) => {
    const doc = toPlain(db.prepare("SELECT * FROM documents WHERE id = ? AND user_id = ?").get(req.params.id, req.user.id));
    if (!doc) return res.status(404).json({ error: "Document not found" });

    if (doc.storage_provider === "local" && doc.storage_path && fs.existsSync(doc.storage_path)) {
      try { fs.unlinkSync(doc.storage_path); } catch {}
    } else if (doc.storage_provider === "supabase" && config.supabase.configured) {
      await deleteSupabaseObject(config.supabase, doc.storage_path);
    }
    db.prepare("DELETE FROM documents WHERE id = ? AND user_id = ?").run(req.params.id, req.user.id);
    logAudit(db, { userId: req.user.id, action: "DOCUMENT_DELETED", resourceType: "document", resourceId: req.params.id, ip: req.ip });
    res.json({ ok: true, deleted: true });
  });

  /* --------------------- caregiver invitations & enforcement --------------------- */

  app.get("/api/caregivers", requireAuth, requireRole("patient"), (req, res) => {
    const rows = db
      .prepare(`
        SELECT id, caregiver_email, caregiver_name, relationship_role, status, permissions_json, created_at, updated_at
        FROM caregiver_relationships
        WHERE patient_user_id = ? AND status != 'revoked'
        ORDER BY created_at DESC
      `)
      .all(req.user.id)
      .map((r) => ({
        ...toPlain(r),
        permissions: JSON.parse(r.permissions_json || "{}"),
      }));
    res.json({ caregivers: rows });
  });

  app.post(
    "/api/caregivers/invite",
    requireAuth,
    requireRole("patient"),
    [
      body("email").trim().isEmail().normalizeEmail().withMessage("Valid caregiver email is required."),
      body("name").optional().trim().isLength({ max: 120 }),
      body("role").optional().trim().isLength({ max: 80 }),
      body("permissions").optional().isObject(),
    ],
    validateRequest,
    (req, res) => {
      const caregiverEmail = req.body.email.toLowerCase();
      if (caregiverEmail === req.user.email) {
        return res.status(400).json({ error: "You cannot invite yourself as a caregiver." });
      }
      const existingCaregiverUser = toPlain(
        db.prepare("SELECT id, name, role FROM users WHERE email = ?").get(caregiverEmail)
      );
      const id = crypto.randomUUID();
      const now = new Date().toISOString();
      const perms = {
        medications: true,
        vitals: false,
        glucose: false,
        activity: false,
        sleep: false,
        nutrition: false,
        records: false,
        ...(req.body.permissions || {}),
      };
      const status = existingCaregiverUser && existingCaregiverUser.role === "caregiver" ? "active" : "pending";

      db.prepare(`
        INSERT INTO caregiver_relationships
          (id, patient_user_id, caregiver_email, caregiver_user_id, caregiver_name, relationship_role, status, permissions_json, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        id,
        req.user.id,
        caregiverEmail,
        existingCaregiverUser?.role === "caregiver" ? existingCaregiverUser.id : null,
        req.body.name || existingCaregiverUser?.name || caregiverEmail.split("@")[0],
        req.body.role || "Caregiver",
        status,
        JSON.stringify(perms),
        now,
        now
      );

      logAudit(db, {
        userId: req.user.id,
        action: "CAREGIVER_INVITED",
        resourceType: "caregiver",
        resourceId: id,
        ip: req.ip,
        metadata: { caregiverEmail, permissions: perms },
      });

      res.status(201).json({
        caregiver: {
          id,
          caregiver_email: caregiverEmail,
          caregiver_name: req.body.name || existingCaregiverUser?.name || caregiverEmail.split("@")[0],
          relationship_role: req.body.role || "Caregiver",
          status,
          permissions: perms,
          created_at: now,
        },
      });
    }
  );

  app.patch(
    "/api/caregivers/:id",
    requireAuth,
    requireRole("patient"),
    [body("permissions").isObject()],
    validateRequest,
    (req, res) => {
      const rel = toPlain(
        db.prepare("SELECT * FROM caregiver_relationships WHERE id = ? AND patient_user_id = ?").get(
          req.params.id,
          req.user.id
        )
      );
      if (!rel) return res.status(404).json({ error: "Caregiver relationship not found" });
      const nextPerms = {
        ...JSON.parse(rel.permissions_json || "{}"),
        ...req.body.permissions,
      };
      db.prepare("UPDATE caregiver_relationships SET permissions_json = ?, updated_at = ? WHERE id = ?").run(
        JSON.stringify(nextPerms),
        new Date().toISOString(),
        rel.id
      );
      logAudit(db, { userId: req.user.id, action: "CAREGIVER_PERMISSIONS_UPDATED", resourceType: "caregiver", resourceId: rel.id, ip: req.ip, metadata: nextPerms });
      res.json({ ok: true, permissions: nextPerms });
    }
  );

  app.delete("/api/caregivers/:id", requireAuth, requireRole("patient"), (req, res) => {
    const info = db
      .prepare("UPDATE caregiver_relationships SET status = 'revoked', updated_at = ? WHERE id = ? AND patient_user_id = ?")
      .run(new Date().toISOString(), req.params.id, req.user.id);
    if (info.changes === 0) return res.status(404).json({ error: "Caregiver relationship not found" });
    logAudit(db, { userId: req.user.id, action: "CAREGIVER_REVOKED", resourceType: "caregiver", resourceId: req.params.id, ip: req.ip });
    res.json({ ok: true, revoked: true });
  });

  app.get("/api/caregiver/patients", requireAuth, requireRole("caregiver"), (req, res) => {
    const rels = db
      .prepare(`
        SELECT cr.*, u.name AS owner_name, u.email AS owner_email
        FROM caregiver_relationships cr
        JOIN users u ON u.id = cr.patient_user_id
        WHERE (cr.caregiver_user_id = ? OR cr.caregiver_email = ?) AND cr.status != 'revoked'
      `)
      .all(req.user.id, req.user.email)
      .map(toPlain);

    const patients = [];
    for (const rel of rels) {
      if (rel.status === "pending") {
        patients.push({
          relationshipId: rel.id,
          status: "pending",
          patientName: rel.owner_name,
          patientEmail: rel.owner_email,
          permissions: JSON.parse(rel.permissions_json || "{}"),
          data: null,
        });
        continue;
      }

      const sharingConsent = toPlain(
        db.prepare(`
          SELECT granted FROM consent_records
          WHERE user_id = ? AND consent_type = 'caregiver_sharing'
          ORDER BY granted_at DESC LIMIT 1
        `).get(rel.patient_user_id)
      );
      if (sharingConsent && sharingConsent.granted === 0) {
        patients.push({
          relationshipId: rel.id,
          status: "consent_revoked",
          patientUserId: rel.patient_user_id,
          patientName: rel.owner_name,
          permissions: {},
          data: null,
          message: "Patient has paused caregiver data sharing in their Privacy Center.",
        });
        continue;
      }

      const kv = db
        .prepare("SELECT value FROM user_kv_store WHERE user_id = ? AND key = 'medisense_state_v2'")
        .get(rel.patient_user_id);
      let primaryPatient = null;
      if (kv?.value) {
        try {
          const parsed = JSON.parse(kv.value);
          primaryPatient = parsed?.patients?.[0] || null;
        } catch {}
      }
      if (!primaryPatient) {
        const prof = toPlain(
          db.prepare("SELECT * FROM patient_profiles WHERE user_id = ?").get(rel.patient_user_id)
        );
        primaryPatient = prof
          ? { id: prof.patient_id, name: prof.name, emergencyContact: prof.emergency_contact, medications: [], logs: [], healthRecords: [] }
          : { id: rel.patient_user_id, name: rel.owner_name, medications: [], logs: [], healthRecords: [] };
      }

      const permissions = JSON.parse(rel.permissions_json || "{}");
      patients.push({
        relationshipId: rel.id,
        status: "active",
        patientUserId: rel.patient_user_id,
        patientName: primaryPatient.name || rel.owner_name,
        permissions,
        data: filterPatientForPermissions(primaryPatient, permissions),
      });
    }

    res.json({ patients });
  });

  app.post("/api/caregiver/accept/:relationshipId", requireAuth, requireRole("caregiver"), (req, res) => {
    const rel = toPlain(
      db.prepare(`
        SELECT * FROM caregiver_relationships
        WHERE id = ? AND (caregiver_user_id = ? OR caregiver_email = ?) AND status = 'pending'
      `).get(req.params.relationshipId, req.user.id, req.user.email)
    );
    if (!rel) return res.status(404).json({ error: "Pending invitation not found" });

    db.prepare(`
      UPDATE caregiver_relationships
      SET caregiver_user_id = ?, caregiver_name = ?, status = 'active', updated_at = ?
      WHERE id = ?
    `).run(req.user.id, req.user.name, new Date().toISOString(), rel.id);

    logAudit(db, { userId: req.user.id, action: "CAREGIVER_INVITE_ACCEPTED", resourceType: "caregiver", resourceId: rel.id, ip: req.ip });
    res.json({ ok: true });
  });

  /* --------------------------- doctor ecosystem API --------------------------- */

  app.get("/api/doctor/patients/search", requireAuth, requireRole("doctor"), doctorSearchLimiter, (req, res) => {
    const rawQ = String(req.query.q || "").trim();
    if (rawQ.length < 3) {
      return res.status(400).json({ error: "Enter an exact verified email address (or patient reference ID) to search." });
    }
    const lowerQ = rawQ.toLowerCase();
    expireStaleInvitations({ doctorUserId: req.user.id });

    let candidate = null;
    if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(lowerQ)) {
      candidate = toPlain(
        db.prepare("SELECT id, name, email, role, email_verified FROM users WHERE LOWER(email) = ? AND role = 'patient'").get(lowerQ)
      );
    } else if (rawQ.length >= 12) {
      candidate = toPlain(
        db.prepare(`
          SELECT u.id, u.name, u.email, u.role, u.email_verified
          FROM users u
          LEFT JOIN patient_profiles pp ON pp.user_id = u.id
          WHERE u.role = 'patient' AND (u.id = ? OR pp.patient_id = ?)
          LIMIT 1
        `).get(rawQ, rawQ)
      );
    }

    if (!candidate) {
      return res.json({ results: [] });
    }

    const rel = toPlain(
      db.prepare(`
        SELECT id, status, consent_granted_at
        FROM doctor_patient_relationships
        WHERE doctor_user_id = ? AND patient_user_id = ?
        ORDER BY updated_at DESC LIMIT 1
      `).get(req.user.id, candidate.id)
    );
    const pendingInv = toPlain(
      db.prepare(`
        SELECT id, status, expires_at
        FROM doctor_invitations
        WHERE doctor_user_id = ? AND patient_user_id = ? AND status = 'pending'
        ORDER BY created_at DESC LIMIT 1
      `).get(req.user.id, candidate.id)
    );

    const isConnectedRel = rel && (rel.status === "accepted" || rel.status === "active");
    logAudit(db, {
      userId: req.user.id,
      action: "DOCTOR_PATIENT_SEARCH",
      resourceType: "doctor_invitation",
      ip: req.ip,
      metadata: { matched: true },
    });

    return res.json({
      results: [
        {
          patientRef: signPatientSearchToken({ doctorUserId: req.user.id, patientUserId: candidate.id }),
          displayName: candidate.name,
          maskedEmail: maskEmailAddress(candidate.email),
          emailVerified: Boolean(candidate.email_verified),
          relationshipStatus: isConnectedRel ? "accepted" : rel?.status || "none",
          pendingInvitationId: pendingInv?.id || null,
          pendingInvitationExpiresAt: pendingInv?.expires_at || null,
        },
      ],
    });
  });

  app.get("/api/doctor/invitations", requireAuth, requireRole("doctor"), (req, res) => {
    expireStaleInvitations({ doctorUserId: req.user.id });
    const rows = db
      .prepare(`
        SELECT di.id, di.doctor_user_id, di.patient_user_id, di.status, di.message,
               di.proposed_permissions_json, di.expires_at, di.is_demo,
               di.responded_at, di.cancelled_at, di.revoked_at, di.created_at, di.updated_at,
               u.name AS patient_name, u.email AS patient_email
        FROM doctor_invitations di
        JOIN users u ON u.id = di.patient_user_id
        WHERE di.doctor_user_id = ?
        ORDER BY di.created_at DESC
      `)
      .all(req.user.id)
      .map(toPlain);

    const invitations = rows.map((inv) => {
      let proposedPermissions = { ...DEFAULT_DOCTOR_SCOPES };
      try { proposedPermissions = normalizeDoctorPermissions(JSON.parse(inv.proposed_permissions_json || "{}")); } catch {}
      // Declined/revoked/expired invitations hide personal contact email to minimize unnecessary patient exposure
      const showContactHint = inv.status === "accepted";
      return {
        id: inv.id,
        status: inv.status,
        patientName: inv.patient_name,
        patientEmail: showContactHint ? inv.patient_email : maskEmailAddress(inv.patient_email),
        message: inv.status === "declined" ? null : inv.message,
        proposedPermissions,
        expiresAt: inv.expires_at,
        isDemo: Boolean(inv.is_demo),
        respondedAt: inv.responded_at,
        cancelledAt: inv.cancelled_at,
        revokedAt: inv.revoked_at,
        createdAt: inv.created_at,
        updatedAt: inv.updated_at,
      };
    });
    res.json({ invitations });
  });

  app.post(
    "/api/doctor/invitations",
    requireAuth,
    requireRole("doctor"),
    inviteLimiter,
    [
      body("patientRef").optional({ nullable: true }).isString(),
      body("patientEmail").optional({ nullable: true }).trim().isEmail().normalizeEmail(),
      body("message").optional({ nullable: true }).trim().isLength({ max: 500 }),
      body("expiresInDays").optional().isInt({ min: 1, max: 30 }),
      body("proposedPermissions").optional().isObject(),
    ],
    validateRequest,
    (req, res) => {
      const { patientRef, patientEmail, message = "", expiresInDays = 7, proposedPermissions } = req.body || {};
      let targetPatient = null;

      if (patientRef) {
        const verifiedPatientId = verifyPatientSearchToken(patientRef, req.user.id);
        if (!verifiedPatientId) {
          return res.status(400).json({ error: "Invalid or expired patient search token. Please search for the patient again." });
        }
        targetPatient = toPlain(
          db.prepare("SELECT id, name, email, role FROM users WHERE id = ? AND role = 'patient'").get(verifiedPatientId)
        );
      } else if (patientEmail) {
        targetPatient = toPlain(
          db.prepare("SELECT id, name, email, role FROM users WHERE LOWER(email) = ? AND role = 'patient'").get(String(patientEmail).toLowerCase())
        );
      } else {
        return res.status(400).json({ error: "Select a searched patient or enter an exact patient email address." });
      }

      if (!targetPatient) {
        return res.status(404).json({ error: "No matching patient account found." });
      }
      if (targetPatient.id === req.user.id) {
        return res.status(400).json({ error: "You cannot invite your own account." });
      }

      expireStaleInvitations({ doctorUserId: req.user.id, patientUserId: targetPatient.id });

      const activeRel = getAcceptedDoctorRel(req.user.id, targetPatient.id);
      if (activeRel) {
        return res.status(409).json({ error: "This patient is already connected with your practice.", code: "ALREADY_CONNECTED" });
      }

      const duplicatePending = toPlain(
        db.prepare(`
          SELECT id, expires_at FROM doctor_invitations
          WHERE doctor_user_id = ? AND patient_user_id = ? AND status = 'pending'
          LIMIT 1
        `).get(req.user.id, targetPatient.id)
      );
      if (duplicatePending) {
        return res.status(409).json({
          error: "A pending invitation already exists for this patient.",
          code: "DUPLICATE_PENDING_INVITATION",
          invitationId: duplicatePending.id,
          expiresAt: duplicatePending.expires_at,
        });
      }

      const nowMs = Date.now();
      const now = new Date(nowMs).toISOString();
      const days = Math.max(1, Math.min(30, Number(expiresInDays) || 7));
      const expiresAt = new Date(nowMs + days * 24 * 60 * 60 * 1000).toISOString();
      const invId = crypto.randomUUID();
      const rawToken = crypto.randomBytes(32).toString("hex");
      const tokenHash = sha256Hex(rawToken);
      const perms = normalizeDoctorPermissions(proposedPermissions, DEFAULT_DOCTOR_SCOPES);
      const cleanMessage = message ? String(message).trim().slice(0, 500) : null;
      const isDemo = req.user.email?.endsWith(".demo") || targetPatient.email?.endsWith(".demo") ? 1 : 0;

      runTransaction(db, () => {
        // Guarantee a verified-ownership doctor profile row exists for invitation metadata
        const docProf = db.prepare("SELECT id FROM doctor_profiles WHERE user_id = ?").get(req.user.id);
        if (!docProf) {
          db.prepare(`
            INSERT INTO doctor_profiles (id, user_id, name, specialty, email, phone, clinic, verified, created_at)
            VALUES (?, ?, ?, 'General Medicine', ?, NULL, 'MediSense Clinic', 0, ?)
          `).run(crypto.randomUUID(), req.user.id, req.user.name, req.user.email, now);
        }

        db.prepare(`
          INSERT INTO doctor_invitations
            (id, doctor_user_id, patient_user_id, token_hash, status, message, proposed_permissions_json, expires_at, is_demo, created_at, updated_at)
          VALUES (?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?)
        `).run(
          invId,
          req.user.id,
          targetPatient.id,
          tokenHash,
          cleanMessage,
          JSON.stringify(perms),
          expiresAt,
          isDemo,
          now,
          now
        );

        recordInvitationAudit({
          invitationId: invId,
          actorUserId: req.user.id,
          actorRole: "doctor",
          eventType: "INVITATION_SENT",
          previousStatus: null,
          newStatus: "pending",
          metadata: { expiresAt, proposedPermissions: perms },
          ip: req.ip,
        });

        db.prepare(`
          INSERT INTO notifications (id, user_id, notif_type, category, severity, message, notif_date, is_read)
          VALUES (?, ?, 'doctor_invitation', 'care', 'info', ?, ?, 0)
        `).run(
          `${targetPatient.id}:inv-${invId}`,
          targetPatient.id,
          `${req.user.name} sent you a clinician connection invitation. Review it under Care → Doctor Invitations.`,
          now.slice(0, 10)
        );
      });

      logAudit(db, {
        userId: req.user.id,
        action: "DOCTOR_INVITATION_SENT",
        resourceType: "doctor_invitation",
        resourceId: invId,
        ip: req.ip,
        metadata: { expiresAt, isDemo: Boolean(isDemo) },
      });

      return res.status(201).json({
        invitation: {
          id: invId,
          status: "pending",
          patientName: targetPatient.name,
          patientEmail: maskEmailAddress(targetPatient.email),
          message: cleanMessage,
          proposedPermissions: perms,
          expiresAt,
          isDemo: Boolean(isDemo),
          createdAt: now,
        },
      });
    }
  );

  function handleCancelDoctorInvitation(req, res) {
    expireStaleInvitations({ doctorUserId: req.user.id });
    const now = new Date().toISOString();
    let result;
    try {
      result = runTransaction(db, () => {
        const inv = toPlain(
          db.prepare("SELECT * FROM doctor_invitations WHERE id = ? AND doctor_user_id = ?").get(req.params.id, req.user.id)
        );
        if (!inv) return { status: 404, error: "Invitation not found." };
        if (inv.status !== "pending") {
          return { status: 409, error: `Cannot cancel invitation with status "${inv.status}".` };
        }
        db.prepare(`
          UPDATE doctor_invitations
          SET status = 'cancelled', cancelled_at = ?, updated_at = ?
          WHERE id = ? AND status = 'pending'
        `).run(now, now, inv.id);

        recordInvitationAudit({
          invitationId: inv.id,
          actorUserId: req.user.id,
          actorRole: "doctor",
          eventType: "INVITATION_CANCELLED",
          previousStatus: "pending",
          newStatus: "cancelled",
          ip: req.ip,
        });
        return { status: 200, id: inv.id };
      });
    } catch (err) {
      return res.status(500).json({ error: err.message || "Unable to cancel invitation." });
    }
    if (result.status !== 200) {
      return res.status(result.status).json({ error: result.error });
    }
    logAudit(db, {
      userId: req.user.id,
      action: "DOCTOR_INVITATION_CANCELLED",
      resourceType: "doctor_invitation",
      resourceId: result.id,
      ip: req.ip,
    });
    return res.json({ ok: true, status: "cancelled" });
  }

  app.post("/api/doctor/invitations/:id/cancel", requireAuth, requireRole("doctor"), inviteLimiter, handleCancelDoctorInvitation);
  app.delete("/api/doctor/invitations/:id", requireAuth, requireRole("doctor"), inviteLimiter, handleCancelDoctorInvitation);

  app.get("/api/doctor/patients", requireAuth, requireRole("doctor"), (req, res) => {
    const rels = db
      .prepare(`
        SELECT dpr.*, u.name AS patient_name, u.email AS patient_email
        FROM doctor_patient_relationships dpr
        JOIN users u ON u.id = dpr.patient_user_id
        WHERE dpr.doctor_user_id = ? AND dpr.status IN ('accepted', 'active')
        ORDER BY dpr.updated_at DESC
      `)
      .all(req.user.id)
      .map(toPlain);

    const patients = [];
    for (const rel of rels) {
      const kv = db
        .prepare("SELECT value FROM user_kv_store WHERE user_id = ? AND key = 'medisense_state_v2'")
        .get(rel.patient_user_id);
      let primaryPatient = null;
      if (kv?.value) {
        try {
          const parsed = JSON.parse(kv.value);
          primaryPatient = parsed?.patients?.[0] || null;
        } catch {}
      }
      if (!primaryPatient) {
        const prof = toPlain(
          db.prepare("SELECT * FROM patient_profiles WHERE user_id = ?").get(rel.patient_user_id)
        );
        primaryPatient = prof
          ? { id: prof.patient_id, name: prof.name, emergencyContact: prof.emergency_contact, conditions: prof.conditions || "", medications: [], logs: [], healthRecords: [] }
          : { id: rel.patient_user_id, name: rel.patient_name, conditions: "", medications: [], logs: [], healthRecords: [] };
      }

      const permissions = JSON.parse(rel.permissions_json || "{}");
      patients.push({
        relationshipId: rel.id,
        invitationId: rel.invitation_id || null,
        status: rel.status,
        consentGrantedAt: rel.consent_granted_at || rel.created_at,
        isDemo: Boolean(rel.is_demo),
        patientUserId: rel.patient_user_id,
        patientName: primaryPatient.name || rel.patient_name,
        patientEmail: rel.patient_email,
        conditions: primaryPatient.conditions || "",
        permissions,
        data: filterPatientForPermissions(primaryPatient, permissions),
      });
    }

    res.json({ patients });
  });

  app.get("/api/doctor/patients/:patientId", requireAuth, requireRole("doctor"), (req, res) => {
    const rel = getAcceptedDoctorRel(req.user.id, req.params.patientId);
    if (!rel) return res.status(403).json({ error: "Access denied: patient has not consented to share records with your account." });

    const kv = db
      .prepare("SELECT value FROM user_kv_store WHERE user_id = ? AND key = 'medisense_state_v2'")
      .get(req.params.patientId);
    let primaryPatient = null;
    if (kv?.value) {
      try {
        const parsed = JSON.parse(kv.value);
        primaryPatient = parsed?.patients?.[0] || null;
      } catch {}
    }
    if (!primaryPatient) {
      const prof = toPlain(db.prepare("SELECT * FROM patient_profiles WHERE user_id = ?").get(req.params.patientId));
      if (!prof) return res.status(404).json({ error: "Patient record not found" });
      primaryPatient = { id: prof.patient_id, name: prof.name, medications: [], logs: [], healthRecords: [] };
    }

    const permissions = JSON.parse(rel.permissions_json || "{}");
    logAudit(db, {
      userId: req.user.id,
      action: "DOCTOR_PATIENT_ACCESSED",
      resourceType: "patient",
      resourceId: req.params.patientId,
      ip: req.ip,
    });
    res.json({ patient: filterPatientForPermissions(primaryPatient, permissions), permissions });
  });

  app.post(
    "/api/doctor/patients/:patientId/prescriptions",
    requireAuth,
    requireRole("doctor"),
    [
      body("name").trim().isLength({ min: 2, max: 120 }).withMessage("Medication name is required."),
      body("dosage").trim().notEmpty().withMessage("Dosage is required."),
      body("unit").optional().trim(),
      body("frequency").optional().trim(),
      body("times").optional().isArray(),
    ],
    validateRequest,
    (req, res) => {
      const rel = getAcceptedDoctorRel(req.user.id, req.params.patientId);
      if (!rel) return res.status(403).json({ error: "Access denied to prescribe for this patient" });
      const perms = JSON.parse(rel.permissions_json || "{}");
      if (perms.medications === false) {
        return res.status(403).json({ error: "Patient has restricted medication management permissions." });
      }

      const medId = crypto.randomUUID();
      const now = new Date().toISOString();
      const {
        name, genericName, dosage, unit = "mg", frequency = "Once daily",
        timesPerDay = 1, times = ["08:00"], startDate = now.slice(0, 10),
        endDate = "", withFood = true, instructions = "", notes = "",
      } = req.body;

      const newMed = {
        id: medId,
        name: name.trim(),
        genericName: genericName?.trim() || null,
        dosage: String(dosage).trim(),
        unit: unit || "mg",
        frequency: frequency || "Once daily",
        timesPerDay: Number(timesPerDay) || times.length || 1,
        times: Array.isArray(times) ? times : ["08:00"],
        startDate,
        endDate: endDate || "",
        withFood: Boolean(withFood),
        instructions: instructions || "",
        notes: notes || "",
        active: true,
        source: "doctor",
      };

      runTransaction(db, () => {
        db.prepare(`
          INSERT INTO medications (id, user_id, med_id, name, generic_name, dosage, unit, frequency, times_per_day, times_json, start_date, end_date, with_food, instructions, notes, active, source, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 'doctor', ?)
        `).run(
          `${req.params.patientId}:${medId}`,
          req.params.patientId,
          medId,
          newMed.name,
          newMed.genericName,
          newMed.dosage,
          newMed.unit,
          newMed.frequency,
          newMed.timesPerDay,
          JSON.stringify(newMed.times),
          newMed.startDate,
          newMed.endDate || null,
          newMed.withFood ? 1 : 0,
          newMed.instructions,
          newMed.notes,
          now
        );

        const kv = db.prepare("SELECT value FROM user_kv_store WHERE user_id = ? AND key = 'medisense_state_v2'").get(req.params.patientId);
        if (kv?.value) {
          try {
            const state = JSON.parse(kv.value);
            if (state?.patients?.[0]) {
              state.patients[0].medications = [...(state.patients[0].medications || []), newMed];
              state.patients[0].notifications = [
                {
                  id: `doc-rx-${medId}`,
                  type: "prescription",
                  category: "medication",
                  severity: "info",
                  message: `New prescription added by ${req.user.name}: ${newMed.name} ${newMed.dosage}${newMed.unit}`,
                  date: now.slice(0, 10),
                  read: false,
                },
                ...(state.patients[0].notifications || []),
              ];
              db.prepare("UPDATE user_kv_store SET value = ?, updated_at = ? WHERE user_id = ? AND key = 'medisense_state_v2'").run(
                JSON.stringify(state),
                now,
                req.params.patientId
              );
            }
          } catch {}
        }
      });

      logAudit(db, {
        userId: req.user.id,
        action: "PRESCRIPTION_PRESCRIBED",
        resourceType: "medication",
        resourceId: medId,
        ip: req.ip,
        metadata: { patientUserId: req.params.patientId, medicationName: newMed.name, dosage: newMed.dosage },
      });

      res.status(201).json({ ok: true, medication: newMed });
    }
  );

  app.patch(
    "/api/doctor/patients/:patientId/prescriptions/:medId",
    requireAuth,
    requireRole("doctor"),
    [
      body("name").optional().trim().isLength({ min: 2, max: 120 }),
      body("dosage").optional().trim().notEmpty(),
      body("unit").optional().trim().isLength({ max: 30 }),
      body("frequency").optional().trim().isLength({ max: 80 }),
      body("times").optional().isArray(),
      body("active").optional().isBoolean(),
    ],
    validateRequest,
    (req, res) => {
      const rel = getAcceptedDoctorRel(req.user.id, req.params.patientId);
      if (!rel) return res.status(403).json({ error: "Access denied to modify prescriptions for this patient" });
      const perms = JSON.parse(rel.permissions_json || "{}");
      if (perms.medications === false) {
        return res.status(403).json({ error: "Patient has restricted medication management permissions." });
      }

      const existing = toPlain(
        db.prepare("SELECT * FROM medications WHERE user_id = ? AND (med_id = ? OR id = ?)").get(
          req.params.patientId,
          req.params.medId,
          req.params.medId
        )
      );
      if (!existing) return res.status(404).json({ error: "Prescription not found." });

      const now = new Date().toISOString();
      const bodyTimes = Array.isArray(req.body.times) ? req.body.times : JSON.parse(existing.times_json || "[\"08:00\"]");
      const updatedMed = {
        id: existing.med_id,
        name: req.body.name !== undefined ? req.body.name.trim() : existing.name,
        genericName: req.body.genericName !== undefined ? (req.body.genericName?.trim() || null) : existing.generic_name,
        dosage: req.body.dosage !== undefined ? String(req.body.dosage).trim() : existing.dosage,
        unit: req.body.unit !== undefined ? req.body.unit : existing.unit,
        frequency: req.body.frequency !== undefined ? req.body.frequency : existing.frequency,
        timesPerDay: req.body.timesPerDay !== undefined ? Number(req.body.timesPerDay) : (bodyTimes.length || existing.times_per_day || 1),
        times: bodyTimes,
        startDate: req.body.startDate !== undefined ? req.body.startDate : existing.start_date,
        endDate: req.body.endDate !== undefined ? (req.body.endDate || "") : (existing.end_date || ""),
        withFood: req.body.withFood !== undefined ? Boolean(req.body.withFood) : Boolean(existing.with_food),
        instructions: req.body.instructions !== undefined ? req.body.instructions : (existing.instructions || ""),
        notes: req.body.notes !== undefined ? req.body.notes : (existing.notes || ""),
        active: req.body.active !== undefined ? Boolean(req.body.active) : Boolean(existing.active),
        source: existing.source || "doctor",
      };

      runTransaction(db, () => {
        db.prepare(`
          UPDATE medications
          SET name = ?, generic_name = ?, dosage = ?, unit = ?, frequency = ?, times_per_day = ?,
              times_json = ?, start_date = ?, end_date = ?, with_food = ?, instructions = ?, notes = ?, active = ?, updated_at = ?
          WHERE id = ?
        `).run(
          updatedMed.name,
          updatedMed.genericName,
          updatedMed.dosage,
          updatedMed.unit,
          updatedMed.frequency,
          updatedMed.timesPerDay,
          JSON.stringify(updatedMed.times),
          updatedMed.startDate,
          updatedMed.endDate || null,
          updatedMed.withFood ? 1 : 0,
          updatedMed.instructions,
          updatedMed.notes,
          updatedMed.active ? 1 : 0,
          now,
          existing.id
        );

        const kv = db.prepare("SELECT value FROM user_kv_store WHERE user_id = ? AND key = 'medisense_state_v2'").get(req.params.patientId);
        if (kv?.value) {
          try {
            const state = JSON.parse(kv.value);
            if (state?.patients?.[0]) {
              const list = state.patients[0].medications || [];
              const idx = list.findIndex((m) => m.id === existing.med_id || m.id === req.params.medId);
              if (idx >= 0) {
                list[idx] = { ...list[idx], ...updatedMed };
              } else {
                list.push(updatedMed);
              }
              state.patients[0].medications = list;
              db.prepare("UPDATE user_kv_store SET value = ?, updated_at = ? WHERE user_id = ? AND key = 'medisense_state_v2'").run(
                JSON.stringify(state),
                now,
                req.params.patientId
              );
            }
          } catch {}
        }
      });

      logAudit(db, {
        userId: req.user.id,
        action: "PRESCRIPTION_UPDATED",
        resourceType: "medication",
        resourceId: existing.med_id,
        ip: req.ip,
        metadata: { patientUserId: req.params.patientId, active: updatedMed.active },
      });

      res.json({ ok: true, medication: updatedMed });
    }
  );

  app.delete(
    "/api/doctor/patients/:patientId/prescriptions/:medId",
    requireAuth,
    requireRole("doctor"),
    (req, res) => {
      const rel = getAcceptedDoctorRel(req.user.id, req.params.patientId);
      if (!rel) return res.status(403).json({ error: "Access denied to remove prescriptions for this patient" });
      const perms = JSON.parse(rel.permissions_json || "{}");
      if (perms.medications === false) {
        return res.status(403).json({ error: "Patient has restricted medication management permissions." });
      }

      const existing = toPlain(
        db.prepare("SELECT * FROM medications WHERE user_id = ? AND (med_id = ? OR id = ?)").get(
          req.params.patientId,
          req.params.medId,
          req.params.medId
        )
      );
      if (!existing) return res.status(404).json({ error: "Prescription not found." });

      const now = new Date().toISOString();
      runTransaction(db, () => {
        db.prepare("DELETE FROM medications WHERE id = ?").run(existing.id);

        const kv = db.prepare("SELECT value FROM user_kv_store WHERE user_id = ? AND key = 'medisense_state_v2'").get(req.params.patientId);
        if (kv?.value) {
          try {
            const state = JSON.parse(kv.value);
            if (state?.patients?.[0]) {
              state.patients[0].medications = (state.patients[0].medications || []).filter(
                (m) => m.id !== existing.med_id && m.id !== req.params.medId
              );
              db.prepare("UPDATE user_kv_store SET value = ?, updated_at = ? WHERE user_id = ? AND key = 'medisense_state_v2'").run(
                JSON.stringify(state),
                now,
                req.params.patientId
              );
            }
          } catch {}
        }
      });

      logAudit(db, {
        userId: req.user.id,
        action: "PRESCRIPTION_DELETED",
        resourceType: "medication",
        resourceId: existing.med_id,
        ip: req.ip,
        metadata: { patientUserId: req.params.patientId, medicationName: existing.name },
      });

      res.json({ ok: true });
    }
  );

  app.get("/api/doctor/appointments", requireAuth, requireRole("doctor"), (req, res) => {
    const docProf = toPlain(db.prepare("SELECT id FROM doctor_profiles WHERE user_id = ?").get(req.user.id));
    const docId = docProf?.id || req.user.id;
    const appts = db
      .prepare(`
        SELECT a.*, u.name AS patient_name, u.email AS patient_email
        FROM appointments a
        JOIN users u ON u.id = a.user_id
        WHERE (a.doctor_id = ? OR a.doctor_id = ?)
          AND EXISTS (
            SELECT 1 FROM doctor_patient_relationships dpr
            WHERE dpr.doctor_user_id = ? AND dpr.patient_user_id = a.user_id AND dpr.status IN ('accepted', 'active')
          )
        ORDER BY a.visit_date DESC, a.visit_time ASC
      `)
      .all(docId, req.user.id, req.user.id)
      .map(toPlain);
    res.json({ appointments: appts });
  });

  app.get("/api/doctor/profile", requireAuth, requireRole("doctor"), (req, res) => {
    let profile = toPlain(db.prepare("SELECT * FROM doctor_profiles WHERE user_id = ?").get(req.user.id));
    if (!profile) {
      profile = {
        id: crypto.randomUUID(),
        user_id: req.user.id,
        name: req.user.name,
        specialty: "General Medicine",
        email: req.user.email,
        phone: null,
        clinic: "MediSense Clinic",
        credentials: null,
        verified: 0,
        created_at: new Date().toISOString(),
      };
      db.prepare(`
        INSERT INTO doctor_profiles (id, user_id, name, specialty, email, phone, clinic, credentials, verified, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(profile.id, profile.user_id, profile.name, profile.specialty, profile.email, profile.phone, profile.clinic, profile.credentials, profile.verified, profile.created_at);
    }
    res.json({ profile });
  });

  app.put(
    "/api/doctor/profile",
    requireAuth,
    requireRole("doctor"),
    [
      body("name").optional().trim().isLength({ min: 2, max: 120 }).withMessage("Name must be 2-120 characters."),
      body("specialty").optional().trim().isLength({ min: 2, max: 120 }).withMessage("Specialty must be 2-120 characters."),
      body("phone").optional({ nullable: true }).trim().isLength({ max: 40 }),
      body("clinic").optional().trim().isLength({ min: 2, max: 160 }),
      body("credentials").optional({ nullable: true }).trim().isLength({ max: 160 }),
    ],
    validateRequest,
    (req, res) => {
      const { name, specialty, phone, clinic, credentials } = req.body || {};
      const now = new Date().toISOString();
      db.prepare(`
        INSERT INTO doctor_profiles (id, user_id, name, specialty, email, phone, clinic, credentials, verified, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
        ON CONFLICT(user_id) DO UPDATE SET
          name=COALESCE(excluded.name, name),
          specialty=COALESCE(excluded.specialty, specialty),
          phone=COALESCE(excluded.phone, phone),
          clinic=COALESCE(excluded.clinic, clinic),
          credentials=COALESCE(excluded.credentials, credentials)
      `).run(
        crypto.randomUUID(),
        req.user.id,
        name || req.user.name,
        specialty || "General Medicine",
        req.user.email,
        phone || null,
        clinic || "MediSense Clinic",
        credentials || null,
        now
      );
      const updated = toPlain(db.prepare("SELECT * FROM doctor_profiles WHERE user_id = ?").get(req.user.id));
      res.json({ profile: updated });
    }
  );

  app.get("/api/doctors", requireAuth, (req, res) => {
    const doctors = db
      .prepare(`
        SELECT dp.id, dp.user_id AS userId, dp.name, dp.specialty, dp.clinic, dp.credentials, dp.verified, dp.email
        FROM doctor_profiles dp
        JOIN users u ON u.id = dp.user_id
        WHERE u.role = 'doctor'
        ORDER BY dp.name ASC
      `)
      .all()
      .map((d) => ({ ...toPlain(d), verified: Boolean(d.verified) }));
    res.json({ doctors });
  });

  app.get("/api/availability", requireAuth, (req, res) => {
    let targetDocUserId = req.query.doctorId ? String(req.query.doctorId) : null;
    if (!targetDocUserId && req.user.role === "doctor") {
      targetDocUserId = req.user.id;
    }
    if (targetDocUserId) {
      const docProf = toPlain(db.prepare("SELECT user_id FROM doctor_profiles WHERE id = ?").get(targetDocUserId));
      if (docProf?.user_id) targetDocUserId = docProf.user_id;
    }

    const today = new Date().toISOString().slice(0, 10);
    let slots;
    if (targetDocUserId) {
      slots = db
        .prepare(`
          SELECT da.*, dp.name AS doctor_name, dp.specialty AS doctor_specialty, dp.clinic AS doctor_clinic
          FROM doctor_availability da
          LEFT JOIN doctor_profiles dp ON dp.user_id = da.doctor_user_id
          WHERE da.doctor_user_id = ? AND da.slot_date >= ?
          ORDER BY da.slot_date ASC, da.slot_time ASC
        `)
        .all(targetDocUserId, today)
        .map(toPlain);
    } else {
      slots = db
        .prepare(`
          SELECT da.*, dp.name AS doctor_name, dp.specialty AS doctor_specialty, dp.clinic AS doctor_clinic
          FROM doctor_availability da
          LEFT JOIN doctor_profiles dp ON dp.user_id = da.doctor_user_id
          WHERE da.booked = 0 AND da.slot_date >= ?
          ORDER BY da.slot_date ASC, da.slot_time ASC
        `)
        .all(today)
        .map(toPlain);
    }
    res.json({ slots });
  });

  app.post(
    "/api/doctor/availability",
    requireAuth,
    requireRole("doctor"),
    [
      body("date").isISO8601().withMessage("Valid slot date is required (YYYY-MM-DD)."),
      body("time").matches(/^([01]\d|2[0-3]):([0-5]\d)$/).withMessage("Valid slot time is required (HH:MM)."),
    ],
    validateRequest,
    (req, res) => {
      const slotDate = String(req.body.date).slice(0, 10);
      const slotTime = req.body.time;
      const existing = toPlain(
        db.prepare("SELECT id FROM doctor_availability WHERE doctor_user_id = ? AND slot_date = ? AND slot_time = ?").get(
          req.user.id,
          slotDate,
          slotTime
        )
      );
      if (existing) {
        return res.status(409).json({ error: "An availability slot already exists at that date and time." });
      }
      const docProf = toPlain(db.prepare("SELECT id FROM doctor_profiles WHERE user_id = ?").get(req.user.id));
      const id = crypto.randomUUID();
      const now = new Date().toISOString();
      db.prepare(`
        INSERT INTO doctor_availability (id, doctor_user_id, doctor_profile_id, slot_date, slot_time, booked, patient_user_id, appointment_id, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, 0, NULL, NULL, ?, ?)
      `).run(id, req.user.id, docProf?.id || null, slotDate, slotTime, now, now);
      res.status(201).json({
        slot: {
          id,
          doctor_user_id: req.user.id,
          doctor_profile_id: docProf?.id || null,
          slot_date: slotDate,
          slot_time: slotTime,
          booked: 0,
          created_at: now,
          updated_at: now,
        },
      });
    }
  );

  app.delete("/api/doctor/availability/:slotId", requireAuth, requireRole("doctor"), (req, res) => {
    const slot = toPlain(
      db.prepare("SELECT * FROM doctor_availability WHERE id = ? AND doctor_user_id = ?").get(req.params.slotId, req.user.id)
    );
    if (!slot) return res.status(404).json({ error: "Availability slot not found." });
    if (slot.booked) {
      return res.status(409).json({ error: "Cannot delete a slot that has already been booked." });
    }
    db.prepare("DELETE FROM doctor_availability WHERE id = ?").run(slot.id);
    res.json({ ok: true });
  });

  app.get("/api/care/invitations", requireAuth, requireRole("patient"), (req, res) => {
    expireStaleInvitations({ patientUserId: req.user.id });
    const rows = db
      .prepare(`
        SELECT di.id, di.doctor_user_id, di.status, di.message, di.proposed_permissions_json,
               di.expires_at, di.is_demo, di.responded_at, di.cancelled_at, di.revoked_at, di.created_at, di.updated_at,
               u.name AS doctor_name, u.email_verified AS doctor_account_verified,
               dp.specialty, dp.clinic, dp.credentials, dp.verified AS profile_verified
        FROM doctor_invitations di
        JOIN users u ON u.id = di.doctor_user_id
        LEFT JOIN doctor_profiles dp ON dp.user_id = di.doctor_user_id
        WHERE di.patient_user_id = ?
        ORDER BY
          CASE WHEN di.status = 'pending' THEN 0 ELSE 1 END ASC,
          di.created_at DESC
      `)
      .all(req.user.id)
      .map(toPlain);

    const eventsByInv = new Map();
    const auditRows = db
      .prepare(`
        SELECT iae.*
        FROM invitation_audit_events iae
        JOIN doctor_invitations di ON di.id = iae.invitation_id
        WHERE di.patient_user_id = ?
        ORDER BY iae.created_at ASC
      `)
      .all(req.user.id)
      .map(toPlain);
    for (const ev of auditRows) {
      if (!eventsByInv.has(ev.invitation_id)) eventsByInv.set(ev.invitation_id, []);
      eventsByInv.get(ev.invitation_id).push({
        id: ev.id,
        eventType: ev.event_type,
        previousStatus: ev.previous_status,
        newStatus: ev.new_status,
        actorRole: ev.actor_role,
        createdAt: ev.created_at,
      });
    }

    const invitations = rows.map((inv) => {
      let proposedPermissions = { ...DEFAULT_DOCTOR_SCOPES };
      try { proposedPermissions = normalizeDoctorPermissions(JSON.parse(inv.proposed_permissions_json || "{}")); } catch {}
      const verified = Boolean(inv.profile_verified);
      return {
        id: inv.id,
        doctorUserId: inv.doctor_user_id,
        doctorName: inv.doctor_name,
        specialty: inv.specialty || "General Medicine",
        clinic: verified && inv.clinic ? inv.clinic : inv.clinic || null,
        credentials: verified && inv.credentials ? inv.credentials : null,
        verified,
        message: inv.message || null,
        proposedPermissions,
        status: inv.status,
        isDemo: Boolean(inv.is_demo),
        expiresAt: inv.expires_at,
        respondedAt: inv.responded_at,
        cancelledAt: inv.cancelled_at,
        revokedAt: inv.revoked_at,
        createdAt: inv.created_at,
        updatedAt: inv.updated_at,
        auditTrail: eventsByInv.get(inv.id) || [],
      };
    });

    res.json({ invitations });
  });

  app.post(
    "/api/care/invitations/:id/accept",
    requireAuth,
    requireRole("patient"),
    inviteLimiter,
    [body("permissions").optional().isObject()],
    validateRequest,
    (req, res) => {
      const now = new Date().toISOString();
      let outcome;
      try {
        outcome = runTransaction(db, () => {
          const inv = toPlain(
            db.prepare("SELECT * FROM doctor_invitations WHERE id = ? AND patient_user_id = ?").get(req.params.id, req.user.id)
          );
          if (!inv) return { status: 404, code: "INVITATION_NOT_FOUND", error: "Doctor invitation not found." };

          if (inv.status === "pending" && String(inv.expires_at) <= now) {
            db.prepare("UPDATE doctor_invitations SET status = 'expired', updated_at = ? WHERE id = ? AND status = 'pending'").run(now, inv.id);
            recordInvitationAudit({
              invitationId: inv.id,
              actorUserId: req.user.id,
              actorRole: "system",
              eventType: "INVITATION_EXPIRED",
              previousStatus: "pending",
              newStatus: "expired",
              metadata: { checkedDuringAccept: true },
              ip: req.ip,
            });
            return { status: 410, code: "INVITATION_EXPIRED", error: "This invitation has expired." };
          }

          if (inv.status !== "pending") {
            return {
              status: inv.status === "expired" ? 410 : 409,
              code: `INVITATION_${String(inv.status).toUpperCase()}`,
              error: `Invitation has already been ${inv.status} and cannot be accepted again.`,
            };
          }

          let proposed = { ...DEFAULT_DOCTOR_SCOPES };
          try { proposed = normalizeDoctorPermissions(JSON.parse(inv.proposed_permissions_json || "{}")); } catch {}
          const consentedPerms = normalizeDoctorPermissions(req.body?.permissions, proposed);

          const updInv = db.prepare(`
            UPDATE doctor_invitations
            SET status = 'accepted', responded_at = ?, updated_at = ?
            WHERE id = ? AND patient_user_id = ? AND status = 'pending'
          `).run(now, now, inv.id, req.user.id);
          if (updInv.changes === 0) {
            return { status: 409, code: "INVITATION_ALREADY_USED", error: "Invitation was already processed." };
          }

          const relId = `doc-rel-${inv.doctor_user_id}-${req.user.id}`;
          db.prepare(`
            INSERT INTO doctor_patient_relationships
              (id, doctor_user_id, patient_user_id, invitation_id, status, permissions_json, is_demo, consent_granted_at, consent_revoked_at, consent_policy_version, created_at, updated_at)
            VALUES (?, ?, ?, ?, 'accepted', ?, ?, ?, NULL, '1.0', ?, ?)
            ON CONFLICT(id) DO UPDATE SET
              invitation_id=excluded.invitation_id,
              status='accepted',
              permissions_json=excluded.permissions_json,
              is_demo=excluded.is_demo,
              consent_granted_at=excluded.consent_granted_at,
              consent_revoked_at=NULL,
              updated_at=excluded.updated_at
          `).run(relId, inv.doctor_user_id, req.user.id, inv.id, JSON.stringify(consentedPerms), inv.is_demo ? 1 : 0, now, now, now);

          syncRelationshipPermissionsTable(db, relId, consentedPerms, now);

          db.prepare(`
            INSERT INTO consent_records (id, user_id, consent_type, policy_version, granted, ip_address, granted_at, revoked_at)
            VALUES (?, ?, ?, '1.0', 1, ?, ?, NULL)
          `).run(crypto.randomUUID(), req.user.id, `doctor_care_sharing:${inv.doctor_user_id}`, req.ip || null, now);

          recordInvitationAudit({
            invitationId: inv.id,
            relationshipId: relId,
            actorUserId: req.user.id,
            actorRole: "patient",
            eventType: "INVITATION_ACCEPTED",
            previousStatus: "pending",
            newStatus: "accepted",
            metadata: { permissions: consentedPerms, consentGrantedAt: now },
            ip: req.ip,
          });

          const docRow = toPlain(
            db.prepare(`
              SELECT u.name AS doctor_name, u.email AS doctor_email, dp.specialty, dp.clinic, dp.credentials, dp.verified
              FROM users u
              LEFT JOIN doctor_profiles dp ON dp.user_id = u.id
              WHERE u.id = ?
            `).get(inv.doctor_user_id)
          );

          return {
            status: 200,
            relationship: {
              relationshipId: relId,
              invitationId: inv.id,
              doctorUserId: inv.doctor_user_id,
              doctorName: docRow?.doctor_name || "Doctor",
              doctorEmail: docRow?.doctor_email || null,
              specialty: docRow?.specialty || "General Medicine",
              clinic: docRow?.clinic || null,
              credentials: docRow?.verified ? docRow?.credentials : null,
              verified: Boolean(docRow?.verified),
              status: "accepted",
              isDemo: Boolean(inv.is_demo),
              permissions: consentedPerms,
              consentGrantedAt: now,
              updatedAt: now,
            },
          };
        });
      } catch (err) {
        return res.status(500).json({ error: err.message || "Failed to accept invitation." });
      }

      if (outcome.status !== 200) {
        return res.status(outcome.status).json({ error: outcome.error, code: outcome.code });
      }

      logAudit(db, {
        userId: req.user.id,
        action: "DOCTOR_INVITATION_ACCEPTED",
        resourceType: "doctor_relationship",
        resourceId: outcome.relationship.relationshipId,
        ip: req.ip,
        metadata: { invitationId: req.params.id, permissions: outcome.relationship.permissions },
      });

      return res.json({ ok: true, relationship: outcome.relationship });
    }
  );

  app.post("/api/care/invitations/:id/decline", requireAuth, requireRole("patient"), inviteLimiter, (req, res) => {
    const now = new Date().toISOString();
    let outcome;
    try {
      outcome = runTransaction(db, () => {
        const inv = toPlain(
          db.prepare("SELECT * FROM doctor_invitations WHERE id = ? AND patient_user_id = ?").get(req.params.id, req.user.id)
        );
        if (!inv) return { status: 404, code: "INVITATION_NOT_FOUND", error: "Doctor invitation not found." };

        if (inv.status === "pending" && String(inv.expires_at) <= now) {
          db.prepare("UPDATE doctor_invitations SET status = 'expired', updated_at = ? WHERE id = ? AND status = 'pending'").run(now, inv.id);
          recordInvitationAudit({
            invitationId: inv.id,
            actorUserId: req.user.id,
            actorRole: "system",
            eventType: "INVITATION_EXPIRED",
            previousStatus: "pending",
            newStatus: "expired",
            ip: req.ip,
          });
          return { status: 410, code: "INVITATION_EXPIRED", error: "This invitation has expired." };
        }

        if (inv.status !== "pending") {
          return {
            status: inv.status === "expired" ? 410 : 409,
            code: `INVITATION_${String(inv.status).toUpperCase()}`,
            error: `Invitation has already been ${inv.status}.`,
          };
        }

        db.prepare(`
          UPDATE doctor_invitations
          SET status = 'declined', responded_at = ?, updated_at = ?
          WHERE id = ? AND patient_user_id = ? AND status = 'pending'
        `).run(now, now, inv.id, req.user.id);

        recordInvitationAudit({
          invitationId: inv.id,
          actorUserId: req.user.id,
          actorRole: "patient",
          eventType: "INVITATION_DECLINED",
          previousStatus: "pending",
          newStatus: "declined",
          ip: req.ip,
        });

        return { status: 200, id: inv.id };
      });
    } catch (err) {
      return res.status(500).json({ error: err.message || "Failed to decline invitation." });
    }

    if (outcome.status !== 200) {
      return res.status(outcome.status).json({ error: outcome.error, code: outcome.code });
    }

    logAudit(db, {
      userId: req.user.id,
      action: "DOCTOR_INVITATION_DECLINED",
      resourceType: "doctor_invitation",
      resourceId: outcome.id,
      ip: req.ip,
    });

    return res.json({ ok: true, status: "declined" });
  });

  app.get("/api/care/doctors", requireAuth, requireRole("patient"), (req, res) => {
    const rows = db
      .prepare(`
        SELECT dpr.id AS relationship_id, dpr.doctor_user_id, dpr.invitation_id, dpr.status,
               dpr.permissions_json, dpr.is_demo, dpr.consent_granted_at, dpr.consent_revoked_at,
               dpr.consent_policy_version, dpr.created_at, dpr.updated_at,
               u.name AS doctor_name, u.email AS doctor_email,
               dp.specialty, dp.clinic, dp.phone, dp.credentials, dp.verified
        FROM doctor_patient_relationships dpr
        JOIN users u ON u.id = dpr.doctor_user_id
        LEFT JOIN doctor_profiles dp ON dp.user_id = dpr.doctor_user_id
        WHERE dpr.patient_user_id = ?
        ORDER BY dpr.updated_at DESC
      `)
      .all(req.user.id)
      .map((r) => {
        const plain = toPlain(r);
        let permissions = {};
        try { permissions = JSON.parse(plain.permissions_json || "{}"); } catch {}
        return {
          relationshipId: plain.relationship_id,
          invitationId: plain.invitation_id || null,
          doctorUserId: plain.doctor_user_id,
          doctorName: plain.doctor_name,
          doctorEmail: plain.status === "accepted" || plain.status === "active" ? plain.doctor_email : maskEmailAddress(plain.doctor_email),
          specialty: plain.specialty || "General Medicine",
          clinic: plain.clinic || null,
          phone: plain.status === "accepted" || plain.status === "active" ? plain.phone || null : null,
          credentials: plain.verified ? plain.credentials || null : null,
          verified: Boolean(plain.verified),
          status: plain.status === "active" ? "accepted" : plain.status,
          isDemo: Boolean(plain.is_demo),
          permissions: normalizeDoctorPermissions(permissions, {}),
          consentGrantedAt: plain.consent_granted_at || plain.created_at,
          consentRevokedAt: plain.consent_revoked_at || null,
          consentPolicyVersion: plain.consent_policy_version || "1.0",
          updatedAt: plain.updated_at,
        };
      });

    const activeDoctors = rows.filter((r) => r.status === "accepted");
    const history = rows.filter((r) => r.status !== "accepted");
    res.json({ doctors: activeDoctors, history });
  });

  app.patch(
    "/api/care/doctors/:doctorId/permissions",
    requireAuth,
    requireRole("patient"),
    [body("permissions").isObject().withMessage("permissions object is required.")],
    validateRequest,
    (req, res) => {
      const now = new Date().toISOString();
      const rel = toPlain(
        db.prepare(`
          SELECT * FROM doctor_patient_relationships
          WHERE patient_user_id = ? AND (doctor_user_id = ? OR id = ?) AND status IN ('accepted', 'active')
        `).get(req.user.id, req.params.doctorId, req.params.doctorId)
      );
      if (!rel) {
        return res.status(404).json({ error: "Active doctor relationship not found." });
      }
      let existingPerms = { ...DEFAULT_DOCTOR_SCOPES };
      try { existingPerms = normalizeDoctorPermissions(JSON.parse(rel.permissions_json || "{}")); } catch {}
      const updatedPerms = normalizeDoctorPermissions(req.body.permissions, existingPerms);

      runTransaction(db, () => {
        db.prepare(`
          UPDATE doctor_patient_relationships
          SET permissions_json = ?, updated_at = ?
          WHERE id = ?
        `).run(JSON.stringify(updatedPerms), now, rel.id);
        syncRelationshipPermissionsTable(db, rel.id, updatedPerms, now);
        recordInvitationAudit({
          invitationId: rel.invitation_id || null,
          relationshipId: rel.id,
          actorUserId: req.user.id,
          actorRole: "patient",
          eventType: "RELATIONSHIP_PERMISSIONS_UPDATED",
          previousStatus: rel.status,
          newStatus: rel.status,
          metadata: { permissions: updatedPerms },
          ip: req.ip,
        });
      });

      logAudit(db, {
        userId: req.user.id,
        action: "DOCTOR_PERMISSIONS_UPDATED",
        resourceType: "doctor_relationship",
        resourceId: rel.id,
        ip: req.ip,
        metadata: { permissions: updatedPerms },
      });

      return res.json({ ok: true, permissions: updatedPerms, updatedAt: now });
    }
  );

  function handleRevokeDoctorRelationship(req, res) {
    const now = new Date().toISOString();
    let revokedRel = null;
    runTransaction(db, () => {
      const rel = toPlain(
        db.prepare(`
          SELECT * FROM doctor_patient_relationships
          WHERE patient_user_id = ? AND (doctor_user_id = ? OR id = ?) AND status IN ('accepted', 'active')
        `).get(req.user.id, req.params.doctorId, req.params.doctorId)
      );
      if (!rel) return;

      db.prepare(`
        UPDATE doctor_patient_relationships
        SET status = 'revoked', consent_revoked_at = ?, updated_at = ?
        WHERE id = ?
      `).run(now, now, rel.id);

      db.prepare(`
        UPDATE doctor_invitations
        SET status = 'revoked', revoked_at = ?, updated_at = ?
        WHERE (id = ? OR (doctor_user_id = ? AND patient_user_id = ?)) AND status = 'accepted'
      `).run(now, now, rel.invitation_id || "", rel.doctor_user_id, req.user.id);

      db.prepare(`
        INSERT INTO consent_records (id, user_id, consent_type, policy_version, granted, ip_address, granted_at, revoked_at)
        VALUES (?, ?, ?, '1.0', 0, ?, ?, ?)
      `).run(crypto.randomUUID(), req.user.id, `doctor_care_sharing:${rel.doctor_user_id}`, req.ip || null, now, now);

      recordInvitationAudit({
        invitationId: rel.invitation_id || null,
        relationshipId: rel.id,
        actorUserId: req.user.id,
        actorRole: "patient",
        eventType: "RELATIONSHIP_REVOKED",
        previousStatus: rel.status,
        newStatus: "revoked",
        ip: req.ip,
      });

      revokedRel = rel;
    });

    if (!revokedRel) {
      return res.status(404).json({ error: "Doctor share relationship not found." });
    }
    logAudit(db, {
      userId: req.user.id,
      action: "DOCTOR_SHARE_REVOKED",
      resourceType: "doctor_relationship",
      resourceId: revokedRel.id,
      ip: req.ip,
    });
    res.json({ ok: true, revoked: true, consentRevokedAt: now });
  }

  app.post("/api/care/doctors/:doctorId/revoke", requireAuth, requireRole("patient"), handleRevokeDoctorRelationship);
  app.delete("/api/care/share-doctor/:doctorId", requireAuth, requireRole("patient"), handleRevokeDoctorRelationship);

  app.post(
    "/api/care/share-doctor",
    requireAuth,
    requireRole("patient"),
    [body("doctorEmail").trim().isEmail().normalizeEmail().withMessage("Doctor email is required.")],
    validateRequest,
    (req, res) => {
      const email = req.body.doctorEmail.toLowerCase();
      const doctorUser = toPlain(db.prepare("SELECT id, name, role FROM users WHERE email = ? AND role = 'doctor'").get(email));
      if (!doctorUser) {
        return res.status(404).json({ error: "No registered doctor found with that email address." });
      }
      // Enforce explicit invitation -> consent before any doctor relationship becomes active
      const existingRel = getAcceptedDoctorRel(doctorUser.id, req.user.id);
      if (!existingRel) {
        return res.status(409).json({
          error: "No active doctor-patient connection exists yet. Accept an invitation from this doctor under Care → Doctor Invitations first.",
          code: "INVITATION_REQUIRED",
        });
      }

      let currentPerms = { ...DEFAULT_DOCTOR_SCOPES };
      try { currentPerms = normalizeDoctorPermissions(JSON.parse(existingRel.permissions_json || "{}")); } catch {}
      const permissions = normalizeDoctorPermissions(req.body.permissions, currentPerms);
      const now = new Date().toISOString();

      runTransaction(db, () => {
        db.prepare(`
          UPDATE doctor_patient_relationships
          SET permissions_json = ?, updated_at = ?
          WHERE id = ?
        `).run(JSON.stringify(permissions), now, existingRel.id);
        syncRelationshipPermissionsTable(db, existingRel.id, permissions, now);
        recordInvitationAudit({
          invitationId: existingRel.invitation_id || null,
          relationshipId: existingRel.id,
          actorUserId: req.user.id,
          actorRole: "patient",
          eventType: "RELATIONSHIP_PERMISSIONS_UPDATED",
          previousStatus: existingRel.status,
          newStatus: existingRel.status,
          metadata: { permissions },
          ip: req.ip,
        });
      });

      logAudit(db, {
        userId: req.user.id,
        action: "DOCTOR_PERMISSIONS_UPDATED",
        resourceType: "doctor_relationship",
        resourceId: existingRel.id,
        ip: req.ip,
        metadata: { doctorEmail: email, permissions },
      });
      res.json({ ok: true, doctorName: doctorUser.name, permissions });
    }
  );

  /* ---------------------- cross-account messaging API ---------------------- */

  app.get("/api/messages/:patientId", requireAuth, (req, res) => {
    const targetPatientId = req.params.patientId;
    if (req.user.role === "patient") {
      if (req.user.id !== targetPatientId) {
        return res.status(403).json({ error: "Cannot access messages for another patient" });
      }
    } else if (req.user.role === "doctor") {
      const rel = getAcceptedDoctorRel(req.user.id, targetPatientId);
      if (!rel) return res.status(403).json({ error: "Not authorized to view messages with this patient" });
    } else {
      return res.status(403).json({ error: "Not authorized to access patient-doctor messages" });
    }

    const rows = db
      .prepare(`
        SELECT id, sender, body AS text, sent_date AS date, sent_time AS time, is_read AS read
        FROM messages
        WHERE thread_patient_id = ? OR user_id = ?
        ORDER BY sent_date ASC, sent_time ASC
      `)
      .all(targetPatientId, targetPatientId)
      .map((r) => {
        const plain = toPlain(r);
        return { ...plain, read: Boolean(plain.read) };
      });

    res.json({ messages: rows });
  });

  app.post(
    "/api/messages/:patientId",
    requireAuth,
    [body("text").trim().isLength({ min: 1, max: 2000 }).withMessage("Message body is required.")],
    validateRequest,
    (req, res) => {
      const targetPatientId = req.params.patientId;
      if (req.user.role === "patient") {
        if (req.user.id !== targetPatientId) {
          return res.status(403).json({ error: "Cannot send message as another patient" });
        }
      } else if (req.user.role === "doctor") {
        const rel = getAcceptedDoctorRel(req.user.id, targetPatientId);
        if (!rel) return res.status(403).json({ error: "Not authorized to message this patient" });
      } else {
        return res.status(403).json({ error: "Not authorized to send patient-doctor messages" });
      }

      const now = new Date();
      const msgId = crypto.randomUUID();
      const date = now.toISOString().slice(0, 10);
      const time = `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;
      const sender = req.user.role === "doctor" ? "doctor" : "patient";
      const text = req.body.text.trim();

      db.prepare(`
        INSERT INTO messages (id, user_id, thread_patient_id, sender, body, sent_date, sent_time, is_read)
        VALUES (?, ?, ?, ?, ?, ?, ?, 0)
      `).run(msgId, targetPatientId, targetPatientId, sender, text, date, time);

      const kv = db.prepare("SELECT value FROM user_kv_store WHERE user_id = ? AND key = 'medisense_state_v2'").get(targetPatientId);
      if (kv?.value) {
        try {
          const state = JSON.parse(kv.value);
          if (state?.patients?.[0]) {
            state.patients[0].messages = [...(state.patients[0].messages || []), { id: msgId, sender, text, date, time, read: false }];
            db.prepare("UPDATE user_kv_store SET value = ?, updated_at = ? WHERE user_id = ? AND key = 'medisense_state_v2'").run(
              JSON.stringify(state),
              now.toISOString(),
              targetPatientId
            );
          }
        } catch {}
      }

      logAudit(db, {
        userId: req.user.id,
        action: "MESSAGE_SENT",
        resourceType: "message",
        resourceId: msgId,
        ip: req.ip,
        metadata: { targetPatientId, sender },
      });

      res.status(201).json({ message: { id: msgId, sender, text, date, time, read: false } });
    }
  );

  app.post("/api/messages/:patientId/read", requireAuth, (req, res) => {
    const targetPatientId = req.params.patientId;
    if (req.user.role === "patient") {
      if (req.user.id !== targetPatientId) {
        return res.status(403).json({ error: "Cannot update messages for another patient" });
      }
    } else if (req.user.role === "doctor") {
      const rel = getAcceptedDoctorRel(req.user.id, targetPatientId);
      if (!rel) return res.status(403).json({ error: "Not authorized for this patient's thread" });
    } else {
      return res.status(403).json({ error: "Not authorized to update patient-doctor messages" });
    }

    const mySender = req.user.role === "doctor" ? "doctor" : "patient";
    const info = db
      .prepare(`
        UPDATE messages
        SET is_read = 1
        WHERE (thread_patient_id = ? OR user_id = ?) AND sender != ? AND is_read = 0
      `)
      .run(targetPatientId, targetPatientId, mySender);

    const kv = db.prepare("SELECT value FROM user_kv_store WHERE user_id = ? AND key = 'medisense_state_v2'").get(targetPatientId);
    if (kv?.value) {
      try {
        const state = JSON.parse(kv.value);
        if (state?.patients?.[0] && Array.isArray(state.patients[0].messages)) {
          state.patients[0].messages = state.patients[0].messages.map((m) =>
            m.sender !== mySender ? { ...m, read: true } : m
          );
          db.prepare("UPDATE user_kv_store SET value = ?, updated_at = ? WHERE user_id = ? AND key = 'medisense_state_v2'").run(
            JSON.stringify(state),
            new Date().toISOString(),
            targetPatientId
          );
        }
      } catch {}
    }

    res.json({ ok: true, updated: info.changes });
  });

  /* ---------------------------- appointments API ---------------------------- */

  app.get("/api/appointments", requireAuth, (req, res) => {
    let appts;
    if (req.user.role === "doctor") {
      const docProf = toPlain(db.prepare("SELECT id FROM doctor_profiles WHERE user_id = ?").get(req.user.id));
      const docId = docProf?.id || req.user.id;
      appts = db.prepare(`
        SELECT a.*, u.name AS patient_name, u.email AS patient_email
        FROM appointments a
        JOIN users u ON u.id = a.user_id
        WHERE (a.doctor_id = ? OR a.doctor_id = ?)
          AND EXISTS (
            SELECT 1 FROM doctor_patient_relationships dpr
            WHERE dpr.doctor_user_id = ? AND dpr.patient_user_id = a.user_id AND dpr.status IN ('accepted', 'active')
          )
        ORDER BY a.visit_date DESC, a.visit_time ASC
      `).all(docId, req.user.id, req.user.id).map(toPlain);
    } else {
      appts = db.prepare("SELECT * FROM appointments WHERE user_id = ? ORDER BY visit_date DESC, visit_time ASC").all(req.user.id).map(toPlain);
    }
    res.json({ appointments: appts });
  });

  app.post(
    "/api/appointments",
    requireAuth,
    requireRole("patient"),
    [
      body("visitDate").isISO8601().withMessage("Valid visit date is required (YYYY-MM-DD)."),
      body("visitTime").matches(/^([01]\d|2[0-3]):([0-5]\d)$/).withMessage("Valid visit time is required (HH:MM)."),
      body("doctorId").optional({ nullable: true }).isString(),
      body("doctorName").optional({ nullable: true }).isString(),
      body("availabilitySlotId").optional({ nullable: true }).isString(),
      body("visitType").optional({ nullable: true }).isString(),
      body("location").optional({ nullable: true }).isString(),
      body("notes").optional({ nullable: true }).isString(),
    ],
    validateRequest,
    (req, res) => {
      const apptId = crypto.randomUUID();
      const now = new Date().toISOString();
      const {
        visitDate,
        visitTime,
        doctorId,
        doctorName,
        availabilitySlotId,
        visitType = "Follow-up",
        location = "MediSense Clinic",
        notes,
      } = req.body;

      let resolvedDocUserId = null;
      if (doctorId) {
        const docUser = toPlain(db.prepare("SELECT user_id FROM doctor_profiles WHERE id = ?").get(doctorId))
          || toPlain(db.prepare("SELECT id FROM users WHERE id = ? AND role = 'doctor'").get(doctorId));
        resolvedDocUserId = docUser ? (docUser.user_id || docUser.id) : null;
      }

      const normDate = String(visitDate).slice(0, 10);
      let targetSlot = null;
      if (availabilitySlotId) {
        targetSlot = toPlain(db.prepare("SELECT * FROM doctor_availability WHERE id = ?").get(availabilitySlotId));
        if (!targetSlot) return res.status(404).json({ error: "Requested availability slot was not found." });
        if (targetSlot.booked) return res.status(409).json({ error: "This time slot is already booked." });
        if (!resolvedDocUserId) resolvedDocUserId = targetSlot.doctor_user_id;
      } else if (resolvedDocUserId) {
        targetSlot = toPlain(
          db.prepare("SELECT * FROM doctor_availability WHERE doctor_user_id = ? AND slot_date = ? AND slot_time = ?").get(
            resolvedDocUserId,
            normDate,
            visitTime
          )
        );
        if (targetSlot && targetSlot.booked) {
          return res.status(409).json({ error: "This time slot is already booked." });
        }
      }

      let resolvedDocName = doctorName ? String(doctorName).trim() : null;
      if (resolvedDocUserId) {
        const docRow = toPlain(db.prepare("SELECT name FROM users WHERE id = ?").get(resolvedDocUserId));
        if (docRow?.name) resolvedDocName = docRow.name;
      }

      runTransaction(db, () => {
        db.prepare(`
          INSERT INTO appointments (id, user_id, doctor_id, doctor_name, visit_date, visit_time, visit_type, location, status, consultation_notes, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'confirmed', ?, ?)
        `).run(
          apptId,
          req.user.id,
          resolvedDocUserId || doctorId || null,
          resolvedDocName || "Clinician",
          normDate,
          visitTime,
          visitType,
          location,
          notes || null,
          now
        );

        if (targetSlot) {
          db.prepare("UPDATE doctor_availability SET booked = 1, patient_user_id = ?, appointment_id = ?, updated_at = ? WHERE id = ?").run(
            req.user.id,
            apptId,
            now,
            targetSlot.id
          );
        }
      });

      logAudit(db, {
        userId: req.user.id,
        action: "APPOINTMENT_BOOKED",
        resourceType: "appointment",
        resourceId: apptId,
        ip: req.ip,
        metadata: { visitDate: normDate, visitTime, doctorName: resolvedDocName || null },
      });

      res.status(201).json({
        appointment: {
          id: apptId,
          user_id: req.user.id,
          doctor_id: resolvedDocUserId || doctorId,
          doctor_name: resolvedDocName || "Clinician",
          visit_date: normDate,
          visit_time: visitTime,
          visit_type: visitType,
          location,
          status: "confirmed",
          consultation_notes: notes || null,
          updated_at: now,
        },
      });
    }
  );

  app.patch(
    "/api/appointments/:id",
    requireAuth,
    [
      body("status").optional().isIn(["confirmed", "completed", "cancelled"]).withMessage("Invalid appointment status."),
      body("notes").optional({ nullable: true }).isString().isLength({ max: 2000 }),
    ],
    validateRequest,
    (req, res) => {
      const appt = toPlain(db.prepare("SELECT * FROM appointments WHERE id = ?").get(req.params.id));
      if (!appt) return res.status(404).json({ error: "Appointment not found." });

      let authorized = req.user.role === "patient" && appt.user_id === req.user.id;
      if (!authorized && req.user.role === "doctor") {
        const docProf = toPlain(db.prepare("SELECT id FROM doctor_profiles WHERE user_id = ?").get(req.user.id));
        const docId = docProf?.id;
        const matchesDoc = appt.doctor_id === req.user.id || (docId && appt.doctor_id === docId);
        const rel = getAcceptedDoctorRel(req.user.id, appt.user_id);
        authorized = Boolean(matchesDoc || rel);
      }
      if (!authorized) {
        return res.status(403).json({ error: "Not authorized to modify this appointment." });
      }

      if (req.user.role === "patient" && req.body.status === "completed") {
        return res.status(403).json({ error: "Only doctors can mark appointments completed." });
      }

      const nextStatus = req.body.status || appt.status;
      const nextNotes = req.body.notes !== undefined ? req.body.notes : appt.consultation_notes;
      const now = new Date().toISOString();

      runTransaction(db, () => {
        db.prepare("UPDATE appointments SET status = ?, consultation_notes = ?, updated_at = ? WHERE id = ?").run(
          nextStatus,
          nextNotes,
          now,
          appt.id
        );
        if (nextStatus === "cancelled") {
          db.prepare(
            "UPDATE doctor_availability SET booked = 0, patient_user_id = NULL, appointment_id = NULL, updated_at = ? WHERE appointment_id = ? OR (patient_user_id = ? AND slot_date = ? AND slot_time = ?)"
          ).run(
            now,
            appt.id,
            appt.user_id,
            appt.visit_date,
            appt.visit_time
          );
        }
        const kv = db.prepare("SELECT value FROM user_kv_store WHERE user_id = ? AND key = 'medisense_state_v2'").get(appt.user_id);
        if (kv?.value) {
          try {
            const state = JSON.parse(kv.value);
            const pat = state?.patients?.[0];
            if (pat) {
              if (Array.isArray(pat.appointments)) {
                pat.appointments = pat.appointments.map((a) =>
                  a.id === appt.id ? { ...a, status: nextStatus, notes: nextNotes ?? a.notes } : a
                );
              }
              if (pat.nextVisit?.id === appt.id && nextStatus === "cancelled") {
                pat.nextVisit = null;
              }
              db.prepare("UPDATE user_kv_store SET value = ?, updated_at = ? WHERE user_id = ? AND key = 'medisense_state_v2'").run(
                JSON.stringify(state),
                now,
                appt.user_id
              );
            }
          } catch {}
        }
      });

      logAudit(db, {
        userId: req.user.id,
        action: nextStatus === "cancelled" ? "APPOINTMENT_CANCELLED" : "APPOINTMENT_UPDATED",
        resourceType: "appointment",
        resourceId: appt.id,
        ip: req.ip,
        metadata: { status: nextStatus },
      });

      res.json({
        appointment: {
          ...appt,
          status: nextStatus,
          consultation_notes: nextNotes,
          updated_at: now,
        },
      });
    }
  );

  app.delete("/api/appointments/:id", requireAuth, (req, res) => {
    const appt = toPlain(db.prepare("SELECT * FROM appointments WHERE id = ?").get(req.params.id));
    if (!appt) return res.status(404).json({ error: "Appointment not found." });

    let authorized = req.user.role === "patient" && appt.user_id === req.user.id;
    if (!authorized && req.user.role === "doctor") {
      const docProf = toPlain(db.prepare("SELECT id FROM doctor_profiles WHERE user_id = ?").get(req.user.id));
      const matchesDoc = appt.doctor_id === req.user.id || (docProf?.id && appt.doctor_id === docProf.id);
      authorized = Boolean(matchesDoc);
    }
    if (!authorized) {
      return res.status(403).json({ error: "Not authorized to cancel this appointment." });
    }

    const now = new Date().toISOString();
    runTransaction(db, () => {
      db.prepare("UPDATE appointments SET status = 'cancelled', updated_at = ? WHERE id = ?").run(now, appt.id);
      db.prepare(
        "UPDATE doctor_availability SET booked = 0, patient_user_id = NULL, appointment_id = NULL, updated_at = ? WHERE appointment_id = ? OR (patient_user_id = ? AND slot_date = ? AND slot_time = ?)"
      ).run(
        now,
        appt.id,
        appt.user_id,
        appt.visit_date,
        appt.visit_time
      );
      const kv = db.prepare("SELECT value FROM user_kv_store WHERE user_id = ? AND key = 'medisense_state_v2'").get(appt.user_id);
      if (kv?.value) {
        try {
          const state = JSON.parse(kv.value);
          const pat = state?.patients?.[0];
          if (pat) {
            if (Array.isArray(pat.appointments)) {
              pat.appointments = pat.appointments.map((a) =>
                a.id === appt.id ? { ...a, status: "cancelled" } : a
              );
            }
            if (pat.nextVisit?.id === appt.id) {
              pat.nextVisit = null;
            }
            db.prepare("UPDATE user_kv_store SET value = ?, updated_at = ? WHERE user_id = ? AND key = 'medisense_state_v2'").run(
              JSON.stringify(state),
              now,
              appt.user_id
            );
          }
        } catch {}
      }
    });

    logAudit(db, {
      userId: req.user.id,
      action: "APPOINTMENT_CANCELLED",
      resourceType: "appointment",
      resourceId: appt.id,
      ip: req.ip,
    });

    res.json({ ok: true, status: "cancelled" });
  });

  /* ------------------------- private mental wellbeing API ---------------------- */

  function mapWellbeingRow(row) {
    if (!row) return null;
    let tags = [];
    try { tags = JSON.parse(row.tags_json || "[]"); } catch {}
    return {
      id: row.id.includes(":") ? row.id.split(":").slice(1).join(":") : row.id,
      date: row.entry_date,
      time: row.entry_time || null,
      mood: row.mood || null,
      stressLevel: row.stress_level != null ? Number(row.stress_level) : null,
      mindfulMinutes: Number(row.mindful_minutes || 0),
      journal: row.journal || "",
      tags,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  function syncWellbeingArrayToKv(userId) {
    const rows = db
      .prepare("SELECT * FROM mental_wellbeing_entries WHERE user_id = ? ORDER BY entry_date ASC, created_at ASC")
      .all(userId)
      .map((r) => mapWellbeingRow(toPlain(r)));
    let kvUpdatedAt = null;
    const kv = db.prepare("SELECT value, updated_at FROM user_kv_store WHERE user_id = ? AND key = 'medisense_state_v2'").get(userId);
    if (kv?.value) {
      kvUpdatedAt = kv.updated_at || null;
      try {
        const parsed = JSON.parse(kv.value);
        if (parsed?.patients?.[0]) {
          parsed.patients[0].mentalWellbeing = rows;
          kvUpdatedAt = new Date().toISOString();
          db.prepare("UPDATE user_kv_store SET value = ?, updated_at = ? WHERE user_id = ? AND key = 'medisense_state_v2'").run(
            JSON.stringify(parsed),
            kvUpdatedAt,
            userId
          );
        }
      } catch {}
    }
    return { rows, kvUpdatedAt };
  }

  function resolveWellbeingRowForUser(userId, rawId) {
    const clean = String(rawId || "").trim();
    if (!clean) return null;
    const candidateScoped = clean.startsWith(`${userId}:`) ? clean : `${userId}:${clean}`;
    return toPlain(
      db.prepare("SELECT * FROM mental_wellbeing_entries WHERE user_id = ? AND (id = ? OR id = ?)").get(userId, clean, candidateScoped)
    );
  }

  app.get("/api/wellbeing", requireAuth, (req, res) => {
    const q = String(req.query.q || "").trim().toLowerCase();
    const moodFilter = String(req.query.mood || "").trim();
    const fromDate = String(req.query.from || "").trim();
    const toDate = String(req.query.to || "").trim();

    let sql = "SELECT * FROM mental_wellbeing_entries WHERE user_id = ?";
    const args = [req.user.id];
    if (moodFilter) {
      sql += " AND mood = ?";
      args.push(moodFilter);
    }
    if (fromDate) {
      sql += " AND entry_date >= ?";
      args.push(fromDate);
    }
    if (toDate) {
      sql += " AND entry_date <= ?";
      args.push(toDate);
    }
    sql += " ORDER BY entry_date DESC, created_at DESC";

    let entries = db.prepare(sql).all(...args).map((r) => mapWellbeingRow(toPlain(r)));
    if (q) {
      entries = entries.filter(
        (e) =>
          (e.journal || "").toLowerCase().includes(q) ||
          (e.mood || "").toLowerCase().includes(q) ||
          (e.date || "").includes(q)
      );
    }

    const moodCounts = { "Very good": 0, Good: 0, Neutral: 0, Low: 0, "Very low": 0 };
    for (const e of entries) {
      if (e.mood && moodCounts[e.mood] !== undefined) moodCounts[e.mood] += 1;
    }

    res.json({
      entries,
      summary: {
        totalEntries: entries.length,
        moodDistribution: moodCounts,
      },
    });
  });

  app.post(
    "/api/wellbeing",
    requireAuth,
    [
      body("date").optional().isISO8601().withMessage("Valid date (YYYY-MM-DD) is required."),
      body("time").optional({ nullable: true }).isString().isLength({ max: 16 }),
      body("mood").optional({ nullable: true }).isIn(["Very good", "Good", "Neutral", "Low", "Very low"]),
      body("journal").optional({ nullable: true }).isString().isLength({ max: 4000 }),
      body("stressLevel").optional({ nullable: true }).isInt({ min: 1, max: 5 }),
      body("mindfulMinutes").optional({ nullable: true }).isInt({ min: 0, max: 1440 }),
      body("replaceDailyMood").optional().isBoolean(),
    ],
    validateRequest,
    (req, res) => {
      const now = new Date();
      const entryDate = String(req.body.date || now.toISOString().slice(0, 10)).slice(0, 10);
      const entryTime =
        req.body.time ||
        `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;
      const mood = req.body.mood || null;
      const journal = String(req.body.journal || "").trim();
      const stressLevel = req.body.stressLevel != null ? Number(req.body.stressLevel) : null;
      const mindfulMinutes = req.body.mindfulMinutes != null ? Number(req.body.mindfulMinutes) : 0;
      const replaceDailyMood = Boolean(req.body.replaceDailyMood);

      if (!mood && !journal && !mindfulMinutes) {
        return res.status(400).json({ error: "Please select a mood or enter a journal note." });
      }

      const nowIso = now.toISOString();
      if (mood && !journal) {
        const existingMood = toPlain(
          db
            .prepare("SELECT * FROM mental_wellbeing_entries WHERE user_id = ? AND entry_date = ? AND mood IS NOT NULL LIMIT 1")
            .get(req.user.id, entryDate)
        );
        if (existingMood) {
          if (!replaceDailyMood) {
            return res.status(409).json({
              error: `A mood check-in (${existingMood.mood}) is already recorded for ${entryDate}. Update today's mood instead.`,
              code: "DAILY_MOOD_EXISTS",
              entry: mapWellbeingRow(existingMood),
            });
          }
          db.prepare(
            "UPDATE mental_wellbeing_entries SET mood = ?, entry_time = ?, stress_level = COALESCE(?, stress_level), updated_at = ? WHERE id = ? AND user_id = ?"
          ).run(mood, entryTime, stressLevel, nowIso, existingMood.id, req.user.id);
          const updatedRow = toPlain(db.prepare("SELECT * FROM mental_wellbeing_entries WHERE id = ?").get(existingMood.id));
          const { kvUpdatedAt } = syncWellbeingArrayToKv(req.user.id);
          return res.status(200).json({ entry: mapWellbeingRow(updatedRow), updated: true, kvUpdatedAt });
        }
      }

      const rawId = crypto.randomUUID().slice(0, 12);
      const scopedId = `${req.user.id}:${rawId}`;
      db.prepare(`
        INSERT INTO mental_wellbeing_entries
          (id, user_id, entry_date, entry_time, mood, stress_level, mindful_minutes, journal, tags_json, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        scopedId,
        req.user.id,
        entryDate,
        entryTime,
        mood,
        stressLevel,
        mindfulMinutes,
        journal,
        JSON.stringify(Array.isArray(req.body.tags) ? req.body.tags.slice(0, 10) : []),
        nowIso,
        nowIso
      );
      const createdRow = toPlain(db.prepare("SELECT * FROM mental_wellbeing_entries WHERE id = ?").get(scopedId));
      const { kvUpdatedAt } = syncWellbeingArrayToKv(req.user.id);
      return res.status(201).json({ entry: mapWellbeingRow(createdRow), kvUpdatedAt });
    }
  );

  app.patch(
    "/api/wellbeing/:id",
    requireAuth,
    [
      body("mood").optional({ nullable: true }).isIn(["Very good", "Good", "Neutral", "Low", "Very low"]),
      body("journal").optional({ nullable: true }).isString().isLength({ max: 4000 }),
      body("stressLevel").optional({ nullable: true }).isInt({ min: 1, max: 5 }),
      body("mindfulMinutes").optional({ nullable: true }).isInt({ min: 0, max: 1440 }),
    ],
    validateRequest,
    (req, res) => {
      const existing = resolveWellbeingRowForUser(req.user.id, req.params.id);
      if (!existing) {
        return res.status(404).json({ error: "Wellbeing entry not found." });
      }
      const nextMood = req.body.mood !== undefined ? req.body.mood : existing.mood;
      const nextJournal = req.body.journal !== undefined ? String(req.body.journal || "").trim() : existing.journal;
      const nextStress = req.body.stressLevel !== undefined ? req.body.stressLevel : existing.stress_level;
      const nextMindful = req.body.mindfulMinutes !== undefined ? Number(req.body.mindfulMinutes || 0) : existing.mindful_minutes;
      const nowIso = new Date().toISOString();

      db.prepare(`
        UPDATE mental_wellbeing_entries
        SET mood = ?, journal = ?, stress_level = ?, mindful_minutes = ?, updated_at = ?
        WHERE id = ? AND user_id = ?
      `).run(nextMood, nextJournal, nextStress, nextMindful, nowIso, existing.id, req.user.id);

      const updatedRow = toPlain(db.prepare("SELECT * FROM mental_wellbeing_entries WHERE id = ?").get(existing.id));
      const { kvUpdatedAt } = syncWellbeingArrayToKv(req.user.id);
      return res.json({ entry: mapWellbeingRow(updatedRow), kvUpdatedAt });
    }
  );

  app.delete("/api/wellbeing/:id", requireAuth, (req, res) => {
    const existing = resolveWellbeingRowForUser(req.user.id, req.params.id);
    if (!existing) {
      return res.status(404).json({ error: "Wellbeing entry not found." });
    }
    db.prepare("DELETE FROM mental_wellbeing_entries WHERE id = ? AND user_id = ?").run(existing.id, req.user.id);
    const { kvUpdatedAt } = syncWellbeingArrayToKv(req.user.id);
    return res.json({ ok: true, deletedId: req.params.id, kvUpdatedAt });
  });

  /* --------------------------- drug interaction API --------------------------- */

  app.post(
    "/api/interactions/check",
    requireAuth,
    [
      body("drugA").optional({ nullable: true }).isString().isLength({ max: 120 }),
      body("drugB").optional({ nullable: true }).isString().isLength({ max: 120 }),
      body("selectedDrugs").optional().isArray({ max: 30 }),
      body("medications").optional().isArray({ max: 60 }),
      body("allergies").optional().isArray({ max: 60 }),
      body("legacyAllergyText").optional({ nullable: true }).isString().isLength({ max: 500 }),
    ],
    validateRequest,
    async (req, res) => {
      const { drugA, drugB, selectedDrugs = [], medications = [], allergies = [], legacyAllergyText = "" } = req.body || {};
      try {
        const report = await analyzeMedications({
          drugA,
          drugB,
          selectedDrugs: Array.isArray(selectedDrugs) ? selectedDrugs.slice(0, 30) : [],
          medications: Array.isArray(medications) ? medications.slice(0, 60) : [],
          allergies: Array.isArray(allergies) ? allergies.slice(0, 60) : [],
          legacyAllergyText: String(legacyAllergyText || "").slice(0, 500),
          enableOpenFdaLookup: config.enableOpenFdaLookup,
        });
        return res.json(report);
      } catch (err) {
        return res.status(err.status || 400).json({ error: err.message, code: err.code || "INTERACTION_VALIDATION_ERROR" });
      }
    }
  );

  /* ------------------------- web push notifications API ------------------------ */

  app.get("/api/push/public-key", requireAuth, (req, res) => {
    if (!vapid?.publicKey) {
      return res.status(503).json({ error: "Web Push VAPID keys are not configured on the server." });
    }
    res.json({ publicKey: vapid.publicKey });
  });

  app.post(
    "/api/push/subscribe",
    requireAuth,
    [
      body("endpoint").isURL().withMessage("Valid push endpoint URL is required."),
      body("keys.p256dh").isString().notEmpty(),
      body("keys.auth").isString().notEmpty(),
    ],
    validateRequest,
    (req, res) => {
      const { endpoint, keys } = req.body;
      const now = new Date().toISOString();
      db.prepare(`
        INSERT INTO push_subscriptions (id, user_id, endpoint, p256dh, auth, created_at)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(endpoint) DO UPDATE SET user_id=excluded.user_id, p256dh=excluded.p256dh, auth=excluded.auth
      `).run(crypto.randomUUID(), req.user.id, endpoint, keys.p256dh, keys.auth, now);
      res.status(201).json({ ok: true });
    }
  );

  app.post("/api/push/unsubscribe", requireAuth, (req, res) => {
    const { endpoint } = req.body || {};
    if (endpoint) {
      db.prepare("DELETE FROM push_subscriptions WHERE user_id = ? AND endpoint = ?").run(req.user.id, endpoint);
    } else {
      db.prepare("DELETE FROM push_subscriptions WHERE user_id = ?").run(req.user.id);
    }
    res.json({ ok: true });
  });

  app.post("/api/push/test", requireAuth, async (req, res) => {
    if (!vapid) {
      return res.status(503).json({ error: "Web Push VAPID keys are not configured." });
    }
    const subs = db.prepare("SELECT * FROM push_subscriptions WHERE user_id = ?").all(req.user.id).map(toPlain);
    if (!subs.length) {
      return res.status(400).json({ error: "No active push subscriptions found for this device." });
    }
    const payload = JSON.stringify({
      title: "MediSense Medication Reminder",
      body: req.body?.body || "Push notifications are active on this device.",
      url: "/medications",
    });
    let delivered = 0;
    for (const s of subs) {
      try {
        await webpush.sendNotification(
          { endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } },
          payload
        );
        delivered += 1;
      } catch (err) {
        if (err.statusCode === 410 || err.statusCode === 404) {
          db.prepare("DELETE FROM push_subscriptions WHERE id = ?").run(s.id);
        }
      }
    }
    res.json({ ok: true, delivered });
  });

  /* ------------------------------ AI routes ------------------------------ */

  registerAIRoutes(app, { requireAuth, aiLimiter, logAudit, db, geminiConfig: config.gemini, aiClient: options.aiClient });

  /* ------------------------------ fallback ------------------------------ */

  app.use((req, res) => res.status(404).json({ error: "Not found" }));

  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    if (err?.message === "Origin not allowed by CORS") {
      return res.status(403).json({ error: "Origin not allowed by CORS" });
    }
    if (err?.type === "entity.parse.failed") {
      return res.status(400).json({ error: "Invalid JSON payload." });
    }
    if (err?.code === "LIMIT_FILE_SIZE") {
      return res.status(413).json({ error: "File exceeds maximum 10MB upload limit." });
    }
    if (err instanceof multer.MulterError) {
      return res.status(400).json({ error: err.message || "Invalid file upload." });
    }
    if (config.isProd) {
      console.error("[medisense-server] unhandled error:", err?.message || "Unknown internal error");
    } else {
      console.error("[medisense-server] unhandled error:", err);
    }
    return res.status(500).json({ error: "Internal server error" });
  });

  app.locals.db = db;
  app.locals.config = config;
  app.locals.backupState = backupState;
  app.locals.runScheduledBackup = runScheduledBackup;
  app.locals.shutdown = () => {
    if (backupTimer) {
      clearInterval(backupTimer);
      backupTimer = null;
    }
    try {
      if (dbPath !== ":memory:") {
        db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
      }
    } catch {}
    try {
      db.close();
    } catch {}
  };
  return app;
}

const isEntrypoint =
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isEntrypoint) {
  const app = createApp();
  const { port, nodeEnv } = app.locals.config;
  const server = app.listen(port, "0.0.0.0", () => {
    const label = nodeEnv === "production" ? `0.0.0.0:${port}` : `http://localhost:${port}`;
    console.log(`MediSense server listening on ${label} (${nodeEnv})`);
  });
  server.keepAliveTimeout = 65000;
  server.headersTimeout = 66000;
  server.requestTimeout = 30000;

  let shuttingDown = false;
  const handleShutdown = (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[medisense-server] Received ${signal}; draining HTTP connections and checkpointing SQLite...`);
    const forceTimer = setTimeout(() => {
      app.locals.shutdown?.();
      process.exit(1);
    }, 10000);
    forceTimer.unref?.();
    server.close(() => {
      clearTimeout(forceTimer);
      app.locals.shutdown?.();
      process.exit(0);
    });
  };

  process.on("SIGTERM", () => handleShutdown("SIGTERM"));
  process.on("SIGINT", () => handleShutdown("SIGINT"));
}
