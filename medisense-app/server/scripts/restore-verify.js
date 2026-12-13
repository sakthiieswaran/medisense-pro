/**
 * Isolated Backup Restore Verification Utility
 * --------------------------------------------
 * Copies the latest (or supplied) SQLite snapshot into a temporary directory,
 * executes PRAGMA integrity_check + migration checks, verifies schema health,
 * and cleans up the temporary copy without touching production files.
 *
 * Usage:
 *   node scripts/restore-verify.js [backup-file-or-dir]
 *   npm run backup:verify
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import { listBackupFiles, verifyBackupRestore } from "../backupUtils.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const serverDir = path.resolve(__dirname, "..");

dotenv.config({ path: path.join(serverDir, ".env") });

const baseDataDir = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(serverDir, "data");
const defaultBackupDir = process.env.BACKUP_DIR
  ? path.resolve(process.env.BACKUP_DIR)
  : process.env.DATA_DIR
    ? path.join(baseDataDir, "backups")
    : path.join(serverDir, "backups");

const arg = process.argv[2] ? path.resolve(process.argv[2]) : defaultBackupDir;
let targetFile = arg;

if (fs.existsSync(arg) && fs.statSync(arg).isDirectory()) {
  const snapshots = listBackupFiles(arg);
  if (!snapshots.length) {
    console.error(`[medisense-restore-verify] No backup snapshots found in ${arg}`);
    process.exit(1);
  }
  targetFile = snapshots[0].fullPath;
}

try {
  const result = verifyBackupRestore(targetFile);
  console.log("[medisense-restore-verify] Verified snapshot cleanly:", JSON.stringify(result));
} catch (err) {
  console.error("[medisense-restore-verify] Verification failed:", err.message);
  process.exit(1);
}
