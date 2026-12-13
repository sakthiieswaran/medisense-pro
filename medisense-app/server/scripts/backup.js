/**
 * Online SQLite Backup Utility
 * ----------------------------
 * Safely creates an online, point-in-time snapshot of the active SQLite database
 * while the server is live and accepting queries, using node:sqlite native backup API.
 *
 * Usage:
 *   node scripts/backup.js [output-dir]
 *   npm run backup -- [output-dir]
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import { createOnlineBackup } from "../backupUtils.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const serverDir = path.resolve(__dirname, "..");

dotenv.config({ path: path.join(serverDir, ".env") });

const baseDataDir = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(serverDir, "data");
const sourceDbPath = process.env.DB_PATH
  ? path.resolve(process.env.DB_PATH)
  : path.join(baseDataDir, "medisense.sqlite");

const targetArg = process.argv[2];
const outDir = targetArg
  ? path.resolve(targetArg)
  : process.env.BACKUP_DIR
    ? path.resolve(process.env.BACKUP_DIR)
    : process.env.DATA_DIR
      ? path.join(baseDataDir, "backups")
      : path.join(serverDir, "backups");

const retentionCount = Number(process.env.BACKUP_RETENTION_COUNT || 14);

console.log(`[medisense-backup] Starting online backup from: ${sourceDbPath}`);

try {
  const result = await createOnlineBackup({ dbPath: sourceDbPath, outDir, retentionCount });
  console.log(
    `[medisense-backup] Backup completed (${result.bytes} bytes, retained=${result.retainedCount}): ${result.backupPath}`
  );
} catch (err) {
  console.error("[medisense-backup] Backup failed:", err.message);
  process.exit(1);
}
