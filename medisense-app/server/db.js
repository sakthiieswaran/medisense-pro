/**
 * MediSense SQLite Database Layer (using Node's built-in node:sqlite)
 * -------------------------------------------------------------------
 * Provides ACID transactions, foreign key enforcement, indexed queries,
 * versioned schema migrations, automatic legacy JSON migration (users.json +
 * store.json), relational domain projection, consent & audit logging, and
 * native SQLite online backup support.
 */
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_DATA_DIR = path.join(__dirname, "data");

export function toPlain(row) {
  if (!row) return null;
  return { ...row };
}

export function runTransaction(db, fn) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const res = fn();
    db.exec("COMMIT");
    return res;
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {}
    throw err;
  }
}

const MIGRATIONS = [
  {
    version: 1,
    name: "initial_relational_schema",
    sql: `
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        email TEXT NOT NULL UNIQUE,
        password_hash TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'patient' CHECK (role IN ('patient', 'doctor', 'caregiver')),
        email_verified INTEGER NOT NULL DEFAULT 0,
        verification_token_hash TEXT,
        reset_token_hash TEXT,
        reset_token_expires_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_users_email ON users(email);

      CREATE TABLE IF NOT EXISTS revoked_tokens (
        jti TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        revoked_at TEXT NOT NULL,
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_revoked_user ON revoked_tokens(user_id);

      CREATE TABLE IF NOT EXISTS patient_profiles (
        user_id TEXT PRIMARY KEY,
        patient_id TEXT NOT NULL,
        name TEXT NOT NULL,
        dob TEXT,
        sex TEXT,
        phone TEXT,
        emergency_contact TEXT,
        conditions TEXT,
        allergies TEXT,
        height_cm REAL,
        goals_json TEXT,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS doctor_profiles (
        id TEXT PRIMARY KEY,
        user_id TEXT UNIQUE,
        name TEXT NOT NULL,
        specialty TEXT,
        email TEXT,
        phone TEXT,
        clinic TEXT,
        created_at TEXT NOT NULL,
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE SET NULL
      );

      CREATE TABLE IF NOT EXISTS caregiver_relationships (
        id TEXT PRIMARY KEY,
        patient_user_id TEXT NOT NULL,
        caregiver_email TEXT NOT NULL,
        caregiver_user_id TEXT,
        caregiver_name TEXT,
        relationship_role TEXT NOT NULL DEFAULT 'Caregiver',
        status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'active', 'revoked')),
        permissions_json TEXT NOT NULL,
        invite_token_hash TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (patient_user_id) REFERENCES users(id) ON DELETE CASCADE,
        FOREIGN KEY (caregiver_user_id) REFERENCES users(id) ON DELETE SET NULL
      );
      CREATE INDEX IF NOT EXISTS idx_caregiver_patient ON caregiver_relationships(patient_user_id);
      CREATE INDEX IF NOT EXISTS idx_caregiver_user ON caregiver_relationships(caregiver_user_id);
      CREATE INDEX IF NOT EXISTS idx_caregiver_email ON caregiver_relationships(caregiver_email);

      CREATE TABLE IF NOT EXISTS medications (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        med_id TEXT NOT NULL,
        name TEXT NOT NULL,
        generic_name TEXT,
        dosage TEXT,
        unit TEXT,
        frequency TEXT,
        times_per_day INTEGER,
        times_json TEXT,
        start_date TEXT,
        end_date TEXT,
        with_food INTEGER NOT NULL DEFAULT 1,
        instructions TEXT,
        notes TEXT,
        active INTEGER NOT NULL DEFAULT 1,
        source TEXT NOT NULL DEFAULT 'doctor',
        current_stock INTEGER,
        refill_threshold INTEGER,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_medications_user ON medications(user_id);

      CREATE TABLE IF NOT EXISTS medication_schedules (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        med_id TEXT NOT NULL,
        scheduled_time TEXT NOT NULL,
        recurrence TEXT NOT NULL DEFAULT 'daily',
        days_of_week TEXT,
        active INTEGER NOT NULL DEFAULT 1,
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_schedules_user ON medication_schedules(user_id);

      CREATE TABLE IF NOT EXISTS dose_history (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        med_id TEXT NOT NULL,
        med_name TEXT NOT NULL,
        dosage TEXT,
        dose_date TEXT NOT NULL,
        scheduled_time TEXT NOT NULL,
        actual_time TEXT,
        status TEXT NOT NULL CHECK (status IN ('Taken', 'Late', 'Missed', 'Skipped', 'Upcoming')),
        updated_at TEXT NOT NULL,
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_dose_user_date ON dose_history(user_id, dose_date);

      CREATE TABLE IF NOT EXISTS health_measurements (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        record_date TEXT NOT NULL,
        metric_type TEXT NOT NULL,
        value_num REAL,
        secondary_num REAL,
        payload_json TEXT,
        source TEXT,
        created_at TEXT NOT NULL,
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_health_user_date ON health_measurements(user_id, record_date);

      CREATE TABLE IF NOT EXISTS medical_records (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        record_type TEXT NOT NULL,
        title TEXT NOT NULL,
        details_json TEXT NOT NULL,
        record_date TEXT,
        created_at TEXT NOT NULL,
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_records_user ON medical_records(user_id, record_type);

      CREATE TABLE IF NOT EXISTS documents (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        original_name TEXT NOT NULL,
        stored_name TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        category TEXT NOT NULL,
        storage_provider TEXT NOT NULL DEFAULT 'local',
        storage_path TEXT NOT NULL,
        sha256 TEXT,
        created_at TEXT NOT NULL,
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_documents_user ON documents(user_id);

      CREATE TABLE IF NOT EXISTS appointments (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        doctor_id TEXT,
        doctor_name TEXT,
        visit_date TEXT NOT NULL,
        visit_time TEXT NOT NULL,
        visit_type TEXT,
        location TEXT,
        status TEXT NOT NULL DEFAULT 'confirmed' CHECK (status IN ('pending', 'confirmed', 'completed', 'cancelled')),
        consultation_notes TEXT,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_appointments_user ON appointments(user_id, visit_date);

      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        thread_patient_id TEXT NOT NULL,
        sender TEXT NOT NULL,
        body TEXT NOT NULL,
        sent_date TEXT NOT NULL,
        sent_time TEXT NOT NULL,
        is_read INTEGER NOT NULL DEFAULT 0,
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_messages_user ON messages(user_id);

      CREATE TABLE IF NOT EXISTS notifications (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        notif_type TEXT,
        category TEXT,
        severity TEXT,
        message TEXT NOT NULL,
        notif_date TEXT NOT NULL,
        is_read INTEGER NOT NULL DEFAULT 0,
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_notifications_user ON notifications(user_id);

      CREATE TABLE IF NOT EXISTS push_subscriptions (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        endpoint TEXT NOT NULL UNIQUE,
        p256dh TEXT NOT NULL,
        auth TEXT NOT NULL,
        created_at TEXT NOT NULL,
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_push_user ON push_subscriptions(user_id);

      CREATE TABLE IF NOT EXISTS consent_records (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        consent_type TEXT NOT NULL,
        policy_version TEXT NOT NULL DEFAULT '1.0',
        granted INTEGER NOT NULL,
        ip_address TEXT,
        granted_at TEXT NOT NULL,
        revoked_at TEXT,
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_consent_user ON consent_records(user_id);

      CREATE TABLE IF NOT EXISTS audit_logs (
        id TEXT PRIMARY KEY,
        user_id TEXT,
        action TEXT NOT NULL,
        resource_type TEXT NOT NULL,
        resource_id TEXT,
        ip_address TEXT,
        metadata_json TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_audit_user ON audit_logs(user_id, created_at);

      CREATE TABLE IF NOT EXISTS user_kv_store (
        user_id TEXT NOT NULL,
        key TEXT NOT NULL,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (user_id, key),
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
      );
    `,
  },
  {
    version: 2,
    name: "doctor_patient_relationships",
    sql: `
      CREATE TABLE IF NOT EXISTS doctor_patient_relationships (
        id TEXT PRIMARY KEY,
        doctor_user_id TEXT NOT NULL,
        patient_user_id TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
        permissions_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (doctor_user_id) REFERENCES users(id) ON DELETE CASCADE,
        FOREIGN KEY (patient_user_id) REFERENCES users(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_doc_rel_doctor ON doctor_patient_relationships(doctor_user_id);
      CREATE INDEX IF NOT EXISTS idx_doc_rel_patient ON doctor_patient_relationships(patient_user_id);
    `,
  },
  {
    version: 3,
    name: "security_hardening_and_availability_indexes",
    sql: `
      CREATE TABLE IF NOT EXISTS doctor_availability (
        id TEXT PRIMARY KEY,
        doctor_user_id TEXT NOT NULL,
        doctor_profile_id TEXT,
        slot_date TEXT NOT NULL,
        slot_time TEXT NOT NULL,
        booked INTEGER NOT NULL DEFAULT 0,
        patient_user_id TEXT,
        appointment_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (doctor_user_id) REFERENCES users(id) ON DELETE CASCADE,
        FOREIGN KEY (patient_user_id) REFERENCES users(id) ON DELETE SET NULL
      );
      CREATE INDEX IF NOT EXISTS idx_availability_doctor ON doctor_availability(doctor_user_id, slot_date);
      CREATE INDEX IF NOT EXISTS idx_availability_open ON doctor_availability(slot_date, booked);
      CREATE INDEX IF NOT EXISTS idx_appointments_doctor ON appointments(doctor_id, visit_date);
      CREATE INDEX IF NOT EXISTS idx_messages_thread ON messages(thread_patient_id, sent_date, sent_time);
      CREATE INDEX IF NOT EXISTS idx_revoked_expires ON revoked_tokens(expires_at);
    `,
    run(db) {
      const cols = new Set(db.prepare("PRAGMA table_info(users)").all().map((c) => c.name));
      if (!cols.has("reset_attempts")) {
        db.exec("ALTER TABLE users ADD COLUMN reset_attempts INTEGER NOT NULL DEFAULT 0;");
      }
      if (!cols.has("session_version")) {
        db.exec("ALTER TABLE users ADD COLUMN session_version INTEGER NOT NULL DEFAULT 1;");
      }
    },
  },
  {
    version: 4,
    name: "sessions_and_security_policies",
    sql: `
      CREATE TABLE IF NOT EXISTS user_sessions (
        sid TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        session_version INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL,
        last_activity_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        revoked_at INTEGER,
        user_agent TEXT,
        ip_address TEXT,
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_user_sessions_user ON user_sessions(user_id, revoked_at);
      CREATE INDEX IF NOT EXISTS idx_user_sessions_expires ON user_sessions(expires_at);
    `,
    run(db) {
      const cols = new Set(db.prepare("PRAGMA table_info(users)").all().map((c) => c.name));
      if (!cols.has("reset_verified_at")) {
        db.exec("ALTER TABLE users ADD COLUMN reset_verified_at TEXT;");
      }
    },
  },
  {
    version: 5,
    name: "mental_wellbeing_entries",
    sql: `
      CREATE TABLE IF NOT EXISTS mental_wellbeing_entries (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        entry_date TEXT NOT NULL,
        entry_time TEXT,
        mood TEXT CHECK (mood IS NULL OR mood IN ('Very good', 'Good', 'Neutral', 'Low', 'Very low')),
        stress_level INTEGER,
        mindful_minutes INTEGER NOT NULL DEFAULT 0,
        journal TEXT NOT NULL DEFAULT '',
        tags_json TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_wellbeing_user_date ON mental_wellbeing_entries(user_id, entry_date DESC);
    `,
  },
  {
    version: 6,
    name: "doctor_invitations_and_relationship_consent",
    sql: `
      CREATE TABLE IF NOT EXISTS doctor_invitations (
        id TEXT PRIMARY KEY,
        doctor_user_id TEXT NOT NULL,
        patient_user_id TEXT NOT NULL,
        token_hash TEXT NOT NULL UNIQUE,
        status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted', 'declined', 'cancelled', 'expired', 'revoked')),
        message TEXT,
        proposed_permissions_json TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        is_demo INTEGER NOT NULL DEFAULT 0,
        responded_at TEXT,
        cancelled_at TEXT,
        revoked_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (doctor_user_id) REFERENCES users(id) ON DELETE CASCADE,
        FOREIGN KEY (patient_user_id) REFERENCES users(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_doc_inv_doctor ON doctor_invitations(doctor_user_id, status);
      CREATE INDEX IF NOT EXISTS idx_doc_inv_patient ON doctor_invitations(patient_user_id, status);
      CREATE INDEX IF NOT EXISTS idx_doc_inv_token ON doctor_invitations(token_hash);
      CREATE INDEX IF NOT EXISTS idx_doc_inv_expires ON doctor_invitations(expires_at);
    `,
    run(db) {
      const docCols = new Set(db.prepare("PRAGMA table_info(doctor_profiles)").all().map((c) => c.name));
      if (!docCols.has("credentials")) {
        db.exec("ALTER TABLE doctor_profiles ADD COLUMN credentials TEXT;");
      }
      if (!docCols.has("verified")) {
        db.exec("ALTER TABLE doctor_profiles ADD COLUMN verified INTEGER NOT NULL DEFAULT 0;");
      }

      // Upgrade doctor_patient_relationships to support full relationship state machine & explicit consent metadata
      db.exec(`
        CREATE TABLE doctor_patient_relationships_v6 (
          id TEXT PRIMARY KEY,
          doctor_user_id TEXT NOT NULL,
          patient_user_id TEXT NOT NULL,
          invitation_id TEXT,
          status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted', 'active', 'declined', 'cancelled', 'expired', 'revoked')),
          permissions_json TEXT NOT NULL,
          is_demo INTEGER NOT NULL DEFAULT 0,
          consent_granted_at TEXT,
          consent_revoked_at TEXT,
          consent_policy_version TEXT NOT NULL DEFAULT '1.0',
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          FOREIGN KEY (doctor_user_id) REFERENCES users(id) ON DELETE CASCADE,
          FOREIGN KEY (patient_user_id) REFERENCES users(id) ON DELETE CASCADE,
          FOREIGN KEY (invitation_id) REFERENCES doctor_invitations(id) ON DELETE SET NULL
        );
        INSERT INTO doctor_patient_relationships_v6
          (id, doctor_user_id, patient_user_id, status, permissions_json, consent_granted_at, created_at, updated_at)
        SELECT
          id,
          doctor_user_id,
          patient_user_id,
          CASE WHEN status = 'revoked' THEN 'revoked' ELSE 'accepted' END,
          permissions_json,
          CASE WHEN status = 'revoked' THEN NULL ELSE created_at END,
          created_at,
          updated_at
        FROM doctor_patient_relationships;
        DROP TABLE doctor_patient_relationships;
        ALTER TABLE doctor_patient_relationships_v6 RENAME TO doctor_patient_relationships;
        CREATE INDEX IF NOT EXISTS idx_doc_rel_doctor ON doctor_patient_relationships(doctor_user_id, status);
        CREATE INDEX IF NOT EXISTS idx_doc_rel_patient ON doctor_patient_relationships(patient_user_id, status);
      `);

      db.exec(`
        CREATE TABLE IF NOT EXISTS relationship_permissions (
          id TEXT PRIMARY KEY,
          relationship_id TEXT NOT NULL,
          scope TEXT NOT NULL,
          granted INTEGER NOT NULL DEFAULT 1,
          updated_at TEXT NOT NULL,
          FOREIGN KEY (relationship_id) REFERENCES doctor_patient_relationships(id) ON DELETE CASCADE,
          UNIQUE (relationship_id, scope)
        );
        CREATE INDEX IF NOT EXISTS idx_rel_perm_rel ON relationship_permissions(relationship_id);

        CREATE TABLE IF NOT EXISTS invitation_audit_events (
          id TEXT PRIMARY KEY,
          invitation_id TEXT,
          relationship_id TEXT,
          actor_user_id TEXT NOT NULL,
          actor_role TEXT NOT NULL,
          event_type TEXT NOT NULL,
          previous_status TEXT,
          new_status TEXT NOT NULL,
          metadata_json TEXT,
          ip_address TEXT,
          created_at TEXT NOT NULL,
          FOREIGN KEY (invitation_id) REFERENCES doctor_invitations(id) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS idx_inv_audit_inv ON invitation_audit_events(invitation_id, created_at);
        CREATE INDEX IF NOT EXISTS idx_inv_audit_rel ON invitation_audit_events(relationship_id, created_at);
      `);

      // Backfill normalized permission rows for any pre-existing relationships
      const existingRels = db.prepare("SELECT id, permissions_json, updated_at FROM doctor_patient_relationships").all();
      const insPerm = db.prepare(`
        INSERT OR IGNORE INTO relationship_permissions (id, relationship_id, scope, granted, updated_at)
        VALUES (?, ?, ?, ?, ?)
      `);
      for (const rel of existingRels) {
        let perms = {};
        try { perms = JSON.parse(rel.permissions_json || "{}"); } catch {}
        for (const scope of ["medications", "vitals", "glucose", "activity", "sleep", "nutrition", "records"]) {
          insPerm.run(crypto.randomUUID(), rel.id, scope, perms[scope] ? 1 : 0, rel.updated_at);
        }
      }
    },
  },
];

export const RELATIONSHIP_SCOPES = ["medications", "vitals", "glucose", "activity", "sleep", "nutrition", "records"];

export function syncRelationshipPermissionsTable(db, relationshipId, permissionsObj, timestamp = new Date().toISOString()) {
  const upsert = db.prepare(`
    INSERT INTO relationship_permissions (id, relationship_id, scope, granted, updated_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(relationship_id, scope) DO UPDATE SET
      granted=excluded.granted, updated_at=excluded.updated_at
  `);
  for (const scope of RELATIONSHIP_SCOPES) {
    upsert.run(crypto.randomUUID(), relationshipId, scope, permissionsObj?.[scope] ? 1 : 0, timestamp);
  }
}

function applyMigrations(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL
    );
  `);
  const applied = new Set(
    db.prepare("SELECT version FROM schema_migrations").all().map((r) => r.version)
  );
  for (const m of MIGRATIONS) {
    if (applied.has(m.version)) continue;
    runTransaction(db, () => {
      if (m.sql) db.exec(m.sql);
      if (typeof m.run === "function") m.run(db);
      db.prepare("INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)").run(
        m.version,
        m.name,
        new Date().toISOString()
      );
    });
  }
}

function migrateLegacyJsonIfNeeded(db, dataDir) {
  const usersFile = path.join(dataDir, "users.json");
  const storeFile = path.join(dataDir, "store.json");
  if (!fs.existsSync(usersFile) && !fs.existsSync(storeFile)) return;

  let usersObj = {};
  let storeObj = {};
  try {
    if (fs.existsSync(usersFile)) usersObj = JSON.parse(fs.readFileSync(usersFile, "utf8") || "{}");
  } catch {
    usersObj = {};
  }
  try {
    if (fs.existsSync(storeFile)) storeObj = JSON.parse(fs.readFileSync(storeFile, "utf8") || "{}");
  } catch {
    storeObj = {};
  }

  const userEntries = Object.values(usersObj);
  if (!userEntries.length) return;

  runTransaction(db, () => {
    const insertUser = db.prepare(`
      INSERT OR IGNORE INTO users (id, name, email, password_hash, role, email_verified, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const insertKv = db.prepare(`
      INSERT OR IGNORE INTO user_kv_store (user_id, key, value, updated_at)
      VALUES (?, ?, ?, ?)
    `);
    const now = new Date().toISOString();
    for (const u of userEntries) {
      if (!u || !u.id || !u.email || !u.passwordHash) continue;
      insertUser.run(
        String(u.id),
        String(u.name || "MediSense User"),
        String(u.email).trim().toLowerCase(),
        String(u.passwordHash),
        ["patient", "doctor", "caregiver"].includes(u.role) ? u.role : "patient",
        1,
        u.createdAt || now,
        now
      );
      const userStore = storeObj[u.id] || {};
      for (const [k, v] of Object.entries(userStore)) {
        if (typeof v === "string") {
          insertKv.run(String(u.id), String(k), v, now);
        }
      }
    }
  });
}

/**
 * Syncs the JSON state blob (`medisense_state_v2`) into normalized relational
 * tables inside an ACID transaction so SQL queries, caregiver permission checks,
 * audit reporting, and analytics work natively against SQLite tables.
 */
export function syncStateToRelationalTables(db, userId, stateJson) {
  let state;
  try {
    state = typeof stateJson === "string" ? JSON.parse(stateJson) : stateJson;
  } catch {
    return;
  }
  if (!state || typeof state !== "object") return;
  const now = new Date().toISOString();
  const patients = Array.isArray(state.patients) ? state.patients : [];
  const primaryPatient = patients[0];
  if (!primaryPatient) return;

  runTransaction(db, () => {
    const emergencyStr = primaryPatient.emergencyContact && typeof primaryPatient.emergencyContact === "object"
      ? `${primaryPatient.emergencyContact.name || ""}${primaryPatient.emergencyContact.phone ? ` — ${primaryPatient.emergencyContact.phone}` : ""}`.trim() || null
      : primaryPatient.emergencyContact || null;

    db.prepare(`
      INSERT INTO patient_profiles (user_id, patient_id, name, dob, sex, phone, emergency_contact, conditions, allergies, height_cm, goals_json, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(user_id) DO UPDATE SET
        patient_id=excluded.patient_id, name=excluded.name, dob=excluded.dob, sex=excluded.sex,
        phone=excluded.phone, emergency_contact=excluded.emergency_contact, conditions=excluded.conditions,
        allergies=excluded.allergies, height_cm=excluded.height_cm, goals_json=excluded.goals_json,
        updated_at=excluded.updated_at
    `).run(
      userId,
      String(primaryPatient.id || "p1"),
      String(primaryPatient.name || "Patient"),
      primaryPatient.dob || null,
      primaryPatient.sex || null,
      primaryPatient.phone || null,
      emergencyStr,
      primaryPatient.conditions || null,
      primaryPatient.allergies || null,
      primaryPatient.body?.heightCm != null ? Number(primaryPatient.body.heightCm) : null,
      JSON.stringify(primaryPatient.goals || {}),
      now
    );

    // Never synthesize unverified doctor profiles from patient KV state.
    db.prepare("DELETE FROM medications WHERE user_id = ?").run(userId);
    db.prepare("DELETE FROM medication_schedules WHERE user_id = ?").run(userId);
    const insMed = db.prepare(`
      INSERT INTO medications (id, user_id, med_id, name, generic_name, dosage, unit, frequency, times_per_day, times_json, start_date, end_date, with_food, instructions, notes, active, source, current_stock, refill_threshold, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const insSched = db.prepare(`
      INSERT INTO medication_schedules (id, user_id, med_id, scheduled_time, recurrence, days_of_week, active)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    for (const m of primaryPatient.medications || []) {
      const medId = String(m.id || crypto.randomUUID());
      insMed.run(
        `${userId}:${medId}`,
        userId,
        medId,
        String(m.name || "Medication"),
        m.genericName || null,
        m.dosage != null ? String(m.dosage) : null,
        m.unit || null,
        m.frequency || null,
        m.timesPerDay != null ? Number(m.timesPerDay) : (m.times?.length || 1),
        JSON.stringify(m.times || []),
        m.startDate || null,
        m.endDate || null,
        m.withFood ? 1 : 0,
        m.instructions || null,
        m.notes || null,
        m.active !== false ? 1 : 0,
        m.source || "doctor",
        m.currentStock != null && m.currentStock !== "" ? Number(m.currentStock) : null,
        m.refillThreshold != null && m.refillThreshold !== "" ? Number(m.refillThreshold) : null,
        now
      );
      for (const time of m.times || []) {
        insSched.run(
          crypto.randomUUID(),
          userId,
          medId,
          String(time),
          m.recurrence || "daily",
          m.daysOfWeek ? JSON.stringify(m.daysOfWeek) : null,
          m.active !== false ? 1 : 0
        );
      }
    }

    const insDose = db.prepare(`
      INSERT INTO dose_history (id, user_id, med_id, med_name, dosage, dose_date, scheduled_time, actual_time, status, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        med_id=excluded.med_id, med_name=excluded.med_name, dosage=excluded.dosage,
        dose_date=excluded.dose_date, scheduled_time=excluded.scheduled_time,
        actual_time=excluded.actual_time, status=excluded.status, updated_at=excluded.updated_at
    `);
    for (const l of (primaryPatient.logs || []).slice(-500)) {
      const status = ["Taken", "Late", "Missed", "Skipped", "Upcoming"].includes(l.status) ? l.status : "Upcoming";
      insDose.run(
        `${userId}:${l.id || crypto.randomUUID()}`,
        userId,
        String(l.medId || ""),
        String(l.medName || ""),
        l.dosage || null,
        String(l.date || ""),
        String(l.scheduledTime || "08:00"),
        l.actualTime || null,
        status,
        now
      );
    }

    db.prepare("DELETE FROM health_measurements WHERE user_id = ?").run(userId);
    const insHealth = db.prepare(`
      INSERT INTO health_measurements (id, user_id, record_date, metric_type, value_num, secondary_num, payload_json, source, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        value_num=excluded.value_num, secondary_num=excluded.secondary_num,
        payload_json=excluded.payload_json, source=excluded.source
    `);
    for (const r of (primaryPatient.healthRecords || []).slice(-450)) {
      const rowId = r.id || crypto.randomUUID();
      if (r.heartRate != null) insHealth.run(`${userId}:${rowId}:hr`, userId, r.date, "heartRate", Number(r.heartRate), null, null, r.source || "manual", now);
      if (r.restingHeartRate != null) insHealth.run(`${userId}:${rowId}:rhr`, userId, r.date, "restingHeartRate", Number(r.restingHeartRate), null, null, r.source || "manual", now);
      if (r.systolic != null) insHealth.run(`${userId}:${rowId}:bp`, userId, r.date, "bloodPressure", Number(r.systolic), r.diastolic != null ? Number(r.diastolic) : null, null, r.source || "manual", now);
      if (r.glucose != null) insHealth.run(`${userId}:${rowId}:glu`, userId, r.date, "glucose", Number(r.glucose), null, null, r.source || "manual", now);
      if (r.weight != null) insHealth.run(`${userId}:${rowId}:wt`, userId, r.date, "weight", Number(r.weight), null, null, r.source || "manual", now);
      if (r.temperature != null) insHealth.run(`${userId}:${rowId}:tmp`, userId, r.date, "temperature", Number(r.temperature), null, null, r.source || "manual", now);
      if (r.bloodOxygen != null) insHealth.run(`${userId}:${rowId}:spo2`, userId, r.date, "bloodOxygen", Number(r.bloodOxygen), null, null, r.source || "manual", now);
      if (r.respiratoryRate != null) insHealth.run(`${userId}:${rowId}:rr`, userId, r.date, "respiratoryRate", Number(r.respiratoryRate), null, null, r.source || "manual", now);
    }

    db.prepare("DELETE FROM medical_records WHERE user_id = ?").run(userId);
    const insRec = db.prepare(`
      INSERT INTO medical_records (id, user_id, record_type, title, details_json, record_date, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    const rec = primaryPatient.records || {};
    for (const c of rec.conditions || []) insRec.run(`${userId}:cond:${c.id || crypto.randomUUID()}`, userId, "condition", String(c.name || "Condition"), JSON.stringify(c), c.dateAdded || null, now);
    for (const a of rec.allergies || []) insRec.run(`${userId}:alg:${a.id || crypto.randomUUID()}`, userId, "allergy", String(a.allergen || "Allergy"), JSON.stringify(a), null, now);
    for (const l of rec.labResults || []) insRec.run(`${userId}:lab:${l.id || crypto.randomUUID()}`, userId, "lab", String(l.test || "Lab"), JSON.stringify(l), l.date || null, now);
    for (const v of rec.immunizations || []) insRec.run(`${userId}:imm:${v.id || crypto.randomUUID()}`, userId, "immunization", String(v.vaccine || "Vaccine"), JSON.stringify(v), v.date || null, now);
    for (const pr of rec.procedures || []) insRec.run(`${userId}:proc:${pr.id || crypto.randomUUID()}`, userId, "procedure", String(pr.name || "Procedure"), JSON.stringify(pr), pr.date || null, now);
    for (const h of rec.hospitalizations || []) insRec.run(`${userId}:hosp:${h.id || crypto.randomUUID()}`, userId, "hospitalization", String(h.reason || h.facility || "Hospitalization"), JSON.stringify(h), h.admitDate || null, now);

    const insAppt = db.prepare(`
      INSERT INTO appointments (id, user_id, doctor_id, doctor_name, visit_date, visit_time, visit_type, location, status, consultation_notes, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        doctor_id=excluded.doctor_id, doctor_name=excluded.doctor_name,
        visit_date=excluded.visit_date, visit_time=excluded.visit_time,
        visit_type=excluded.visit_type, location=excluded.location,
        status=excluded.status, consultation_notes=excluded.consultation_notes,
        updated_at=excluded.updated_at
    `);
    if (primaryPatient.nextVisit) {
      const nv = primaryPatient.nextVisit;
      insAppt.run(
        `${userId}:next`,
        userId,
        nv.doctorId || null,
        nv.doctorName || null,
        String(nv.date || ""),
        String(nv.time || ""),
        nv.type || "Follow-up",
        nv.location || null,
        ["pending", "confirmed", "completed", "cancelled"].includes(nv.status) ? nv.status : "confirmed",
        nv.notes || null,
        now
      );
    } else {
      db.prepare("DELETE FROM appointments WHERE id = ? AND user_id = ?").run(`${userId}:next`, userId);
    }
    for (const ap of primaryPatient.appointmentHistory || []) {
      insAppt.run(
        `${userId}:${ap.id || crypto.randomUUID()}`,
        userId,
        ap.doctorId || null,
        ap.doctorName || null,
        String(ap.date || ""),
        String(ap.time || ""),
        ap.type || "Visit",
        ap.location || null,
        ["pending", "confirmed", "completed", "cancelled"].includes(ap.status) ? ap.status : "completed",
        ap.notes || null,
        now
      );
    }

    const findExistingMsg = db.prepare("SELECT id, is_read FROM messages WHERE id = ? OR id = ?");
    const updMsgRead = db.prepare("UPDATE messages SET is_read = ? WHERE id = ?");
    const insMsg = db.prepare(`
      INSERT INTO messages (id, user_id, thread_patient_id, sender, body, sent_date, sent_time, is_read)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        is_read=CASE WHEN messages.is_read = 1 OR excluded.is_read = 1 THEN 1 ELSE 0 END
    `);
    for (const msg of (primaryPatient.messages || []).slice(-200)) {
      const rawId = String(msg.id || crypto.randomUUID());
      const prefixedId = `${userId}:${rawId}`;
      const existing = findExistingMsg.get(rawId, prefixedId);
      if (existing) {
        if (msg.read && !existing.is_read) {
          updMsgRead.run(1, existing.id);
        }
        continue;
      }
      insMsg.run(
        prefixedId,
        userId,
        String(userId),
        String(msg.sender || "patient"),
        String(msg.text || ""),
        String(msg.date || ""),
        String(msg.time || ""),
        msg.read ? 1 : 0
      );
    }

    const insNotif = db.prepare(`
      INSERT INTO notifications (id, user_id, notif_type, category, severity, message, notif_date, is_read)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        is_read=excluded.is_read
    `);
    for (const n of (primaryPatient.notifications || []).slice(-100)) {
      insNotif.run(
        `${userId}:${n.id || crypto.randomUUID()}`,
        userId,
        n.type || "general",
        n.category || "medication",
        n.severity || "info",
        String(n.message || ""),
        String(n.date || ""),
        n.read ? 1 : 0
      );
    }

    // Synchronize mental wellbeing mood & journal entries cleanly (private to owner)
    if (Array.isArray(primaryPatient.mentalWellbeing)) {
      db.prepare("DELETE FROM mental_wellbeing_entries WHERE user_id = ?").run(userId);
      const insWb = db.prepare(`
        INSERT INTO mental_wellbeing_entries
          (id, user_id, entry_date, entry_time, mood, stress_level, mindful_minutes, journal, tags_json, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          entry_date=excluded.entry_date, entry_time=excluded.entry_time, mood=excluded.mood,
          stress_level=excluded.stress_level, mindful_minutes=excluded.mindful_minutes,
          journal=excluded.journal, tags_json=excluded.tags_json, updated_at=excluded.updated_at
      `);
      const validMoods = new Set(["Very good", "Good", "Neutral", "Low", "Very low"]);
      for (const wb of primaryPatient.mentalWellbeing.slice(-500)) {
        const entryId = String(wb.id || crypto.randomUUID());
        const scopedId = entryId.startsWith(`${userId}:`) ? entryId : `${userId}:${entryId}`;
        const moodVal = validMoods.has(wb.mood) ? wb.mood : null;
        const entryDate = String(wb.date || now.slice(0, 10)).slice(0, 10);
        const entryTime = wb.time ? String(wb.time).slice(0, 8) : null;
        const stress = wb.stressLevel != null && wb.stressLevel !== "" ? Number(wb.stressLevel) : null;
        const mindful = Number.isFinite(Number(wb.mindfulMinutes)) ? Math.max(0, Math.round(Number(wb.mindfulMinutes))) : 0;
        insWb.run(
          scopedId,
          userId,
          entryDate,
          entryTime,
          moodVal,
          Number.isFinite(stress) ? stress : null,
          mindful,
          String(wb.journal || "").slice(0, 4000),
          JSON.stringify(Array.isArray(wb.tags) ? wb.tags.slice(0, 10) : []),
          String(wb.createdAt || now),
          String(wb.updatedAt || now)
        );
      }
    }

    // Doctor-patient relationships are managed strictly via consent-based invitations (never synthesized from KV payloads).
  });
}

export function logAudit(db, { userId = null, action, resourceType, resourceId = null, ip = null, metadata = null }) {
  try {
    db.prepare(`
      INSERT INTO audit_logs (id, user_id, action, resource_type, resource_id, ip_address, metadata_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      crypto.randomUUID(),
      userId,
      action,
      resourceType,
      resourceId,
      ip,
      metadata ? JSON.stringify(metadata) : null,
      new Date().toISOString()
    );
  } catch (err) {
    console.error("[medisense-audit] failed to write audit log:", err.message);
  }
}

export function initDatabase(dbPath) {
  const targetPath = dbPath || path.join(DEFAULT_DATA_DIR, "medisense.sqlite");
  if (targetPath !== ":memory:") {
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  }
  const db = new DatabaseSync(targetPath);
  if (targetPath !== ":memory:") {
    db.exec("PRAGMA journal_mode = WAL;");
    db.exec("PRAGMA synchronous = NORMAL;");
  }
  db.exec("PRAGMA busy_timeout = 5000;");
  db.exec("PRAGMA foreign_keys = ON;");

  applyMigrations(db);
  if (targetPath !== ":memory:") {
    migrateLegacyJsonIfNeeded(db, path.dirname(targetPath));
  }
  return db;
}
