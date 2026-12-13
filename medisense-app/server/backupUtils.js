/**
 * MediSense SQLite Online Backup & Restore Verification Utilities
 * ----------------------------------------------------------------
 * Shared helpers used by CLI scripts, scheduled production backups, and
 * automated test suites to create consistent WAL-safe snapshots and verify
 * isolated backup restoration without ever mutating the live database.
 */
import { DatabaseSync, backup } from "node:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { initDatabase } from "./db.js";

const BACKUP_FILE_RE = /^medisense-backup-.*\.sqlite$/;

export function listBackupFiles(backupDir) {
  if (!backupDir || !fs.existsSync(backupDir)) return [];
  return fs
    .readdirSync(backupDir)
    .filter((name) => BACKUP_FILE_RE.test(name))
    .map((name) => {
      const fullPath = path.join(backupDir, name);
      const stat = fs.statSync(fullPath);
      return { name, fullPath, size: stat.size, mtimeMs: stat.mtimeMs };
    })
    .sort((a, b) => b.mtimeMs - a.mtimeMs);
}

export function pruneOldBackups(backupDir, retentionCount = 14) {
  const keep = Math.max(1, Number(retentionCount) || 14);
  const files = listBackupFiles(backupDir);
  const removed = [];
  for (const extra of files.slice(keep)) {
    try {
      fs.unlinkSync(extra.fullPath);
      removed.push(extra.name);
    } catch {}
  }
  return removed;
}

export async function createOnlineBackup({ dbPath = null, db = null, outDir, retentionCount = 14 } = {}) {
  if (!outDir) {
    throw new Error("outDir is required to create an online SQLite backup.");
  }
  if (!db && (!dbPath || !fs.existsSync(dbPath))) {
    throw new Error(`Source database not found${dbPath ? ` at ${dbPath}` : ""}.`);
  }

  fs.mkdirSync(outDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const destPath = path.join(outDir, `medisense-backup-${stamp}.sqlite`);

  let localHandle = null;
  const sourceHandle = db || (localHandle = new DatabaseSync(dbPath, { open: true, readOnly: true }));

  try {
    await backup(sourceHandle, destPath);
    const stat = fs.statSync(destPath);
    const pruned = pruneOldBackups(outDir, retentionCount);
    const remaining = listBackupFiles(outDir).length;
    return {
      ok: true,
      backupPath: destPath,
      bytes: stat.size,
      createdAt: new Date().toISOString(),
      prunedCount: pruned.length,
      retainedCount: remaining,
    };
  } catch (err) {
    if (fs.existsSync(destPath)) {
      try { fs.unlinkSync(destPath); } catch {}
    }
    throw err;
  } finally {
    if (localHandle) {
      try { localHandle.close(); } catch {}
    }
  }
}

export function verifyBackupRestore(backupFilePath) {
  if (!backupFilePath || !fs.existsSync(backupFilePath)) {
    throw new Error(`Backup file not found: ${backupFilePath || "(unspecified)"}`);
  }

  const stat = fs.statSync(backupFilePath);
  if (!stat.size) {
    throw new Error("Backup snapshot file is empty.");
  }

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "medisense-restore-verify-"));
  const tempCopy = path.join(tempDir, "restored.sqlite");

  let restoredDb = null;
  try {
    fs.copyFileSync(backupFilePath, tempCopy);
    restoredDb = initDatabase(tempCopy);
    const integrityRow = restoredDb.prepare("PRAGMA integrity_check").get();
    const integrity = integrityRow?.integrity_check || "unknown";
    if (integrity !== "ok") {
      throw new Error(`SQLite PRAGMA integrity_check failed: ${integrity}`);
    }

    const schemaRow = restoredDb.prepare("SELECT MAX(version) AS v, COUNT(*) AS cnt FROM schema_migrations").get();
    const usersRow = restoredDb.prepare("SELECT COUNT(*) AS cnt FROM users").get();
    const tableCountRow = restoredDb
      .prepare("SELECT COUNT(*) AS cnt FROM sqlite_master WHERE type = 'table'")
      .get();

    return {
      ok: true,
      backupFile: path.basename(backupFilePath),
      bytes: stat.size,
      integrity,
      schemaVersion: Number(schemaRow?.v || 0),
      migrationCount: Number(schemaRow?.cnt || 0),
      tableCount: Number(tableCountRow?.cnt || 0),
      userCount: Number(usersRow?.cnt || 0),
    };
  } finally {
    if (restoredDb) {
      try { restoredDb.close(); } catch {}
    }
    try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
  }
}
