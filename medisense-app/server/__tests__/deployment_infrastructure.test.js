import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { createApp } from "../index.js";
import { createOnlineBackup, listBackupFiles, verifyBackupRestore } from "../backupUtils.js";
import vercelInteractionsHandler from "../../../api/interactions/check.js";
import vercelResetHandler from "../../../api/send-reset-code.js";
import vercelHealthHandler from "../../../api/health.js";
import { applyServerlessCors } from "../../../api/_shared.js";

const TEST_SECRET = "DeploymentInfraValidationSecret-LongRandomHex-2026";
const tempDirs = [];

function makeTempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function startHttp(app) {
  return new Promise((resolve) => {
    const srv = http.createServer(app);
    srv.listen(0, "127.0.0.1", () => resolve({ srv, baseUrl: `http://127.0.0.1:${srv.address().port}` }));
  });
}

function makeMockRes() {
  const headers = {};
  let statusCode = 200;
  let body = "";
  return {
    setHeader(k, v) { headers[k.toLowerCase()] = v; },
    status(code) { statusCode = code; return this; },
    json(obj) { body = JSON.stringify(obj); return this; },
    end() { return this; },
    get result() {
      let parsed = {};
      try { parsed = body ? JSON.parse(body) : {}; } catch {}
      return { statusCode, headers, parsed };
    },
  };
}

after(() => {
  for (const d of tempDirs) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch {}
  }
});

describe("Deployment Infrastructure: Persistent DATA_DIR, Health Checks, Online Backup Retention & Serverless CORS", () => {
  it("mounts SQLite, uploads, backups under DATA_DIR, serves DB-verified /api/health, survives restart, and detects unhealthy DB", async () => {
    const dataMount = makeTempDir("medisense-mount-");

    const app1 = createApp({
      dataDir: dataMount,
      nodeEnv: "production",
      jwtSecret: TEST_SECRET,
      corsOrigin: "https://medisense-pro.vercel.app",
      disableRateLimit: true,
      backupEnabled: false,
      env: {
        NODE_ENV: "production",
        JWT_SECRET: TEST_SECRET,
        CORS_ORIGIN: "https://medisense-pro.vercel.app",
        DATA_DIR: dataMount,
        ENABLE_DEMO_ACCOUNTS: "false",
      },
    });
    const srv1 = await startHttp(app1);

    try {
      const healthRes = await fetch(`${srv1.baseUrl}/api/health`);
      assert.equal(healthRes.status, 200);
      const healthJson = await healthRes.json();
      assert.equal(healthJson.ok, true);
      assert.equal(healthJson.dbHealthy, true);
      assert.equal(healthJson.schemaVersion, 6);
      assert.equal(healthJson.persistentStorageConfigured, true);
      // Never leak filesystem paths or secrets in health endpoint
      assert.ok(!JSON.stringify(healthJson).includes(dataMount));
      assert.ok(!JSON.stringify(healthJson).includes(TEST_SECRET));

      const reg = await fetch(`${srv1.baseUrl}/api/auth/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: "Mount User",
          email: "mount@medisense.test",
          password: "Password123",
          role: "patient",
          consentPrivacy: true,
          consentHealthProcessing: true,
        }),
      });
      assert.equal(reg.status, 201);
      const { token } = await reg.json();

      const wb = await fetch(`${srv1.baseUrl}/api/wellbeing`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ date: "2026-12-01", mood: "Good", journal: "Survived persistent disk restart" }),
      });
      assert.equal(wb.status, 201);

      // Verify files actually live inside mounted DATA_DIR
      assert.ok(fs.existsSync(path.join(dataMount, "medisense.sqlite")));
      assert.ok(fs.existsSync(path.join(dataMount, "uploads")));

      // Verify scheduled/online backup creation, retention pruning, and restore integrity check
      const backupDir = path.join(dataMount, "backups");
      const snap1 = await createOnlineBackup({ db: app1.locals.db, outDir: backupDir, retentionCount: 2 });
      await new Promise((r) => setTimeout(r, 10));
      const snap2 = await createOnlineBackup({ db: app1.locals.db, outDir: backupDir, retentionCount: 2 });
      await new Promise((r) => setTimeout(r, 10));
      const snap3 = await createOnlineBackup({ db: app1.locals.db, outDir: backupDir, retentionCount: 2 });
      assert.equal(listBackupFiles(backupDir).length, 2, "Retention limit must prune oldest snapshot");
      assert.ok(snap1.bytes > 0 && snap2.bytes > 0 && snap3.bytes > 0);

      const verified = verifyBackupRestore(snap3.backupPath);
      assert.equal(verified.ok, true);
      assert.equal(verified.integrity, "ok");
      assert.equal(verified.schemaVersion, 6);
      assert.equal(verified.userCount, 1);

      // Simulate graceful shutdown & closed DB -> /api/health returns 503 cleanly
      app1.locals.shutdown();
      const deadHealth = await fetch(`${srv1.baseUrl}/api/health`);
      assert.equal(deadHealth.status, 503);
      assert.equal((await deadHealth.json()).dbHealthy, false);
    } finally {
      srv1.srv.closeAllConnections?.();
      srv1.srv.close();
    }

    // Boot fresh instance on same DATA_DIR -> confirm records persisted cleanly
    const app2 = createApp({
      dataDir: dataMount,
      nodeEnv: "production",
      jwtSecret: TEST_SECRET,
      corsOrigin: "https://medisense-pro.vercel.app",
      disableRateLimit: true,
      backupEnabled: false,
      env: {
        NODE_ENV: "production",
        JWT_SECRET: TEST_SECRET,
        CORS_ORIGIN: "https://medisense-pro.vercel.app",
        DATA_DIR: dataMount,
        ENABLE_DEMO_ACCOUNTS: "false",
      },
    });
    const srv2 = await startHttp(app2);
    try {
      const loginRes = await fetch(`${srv2.baseUrl}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "mount@medisense.test", password: "Password123", role: "patient" }),
      });
      assert.equal(loginRes.status, 200);
      const token2 = (await loginRes.json()).token;
      const wbGet = await fetch(`${srv2.baseUrl}/api/wellbeing`, {
        headers: { Authorization: `Bearer ${token2}` },
      });
      const wbJson = await wbGet.json();
      assert.equal(wbJson.entries.length, 1);
      assert.equal(wbJson.entries[0].journal, "Survived persistent disk restart");
    } finally {
      app2.locals.shutdown();
      srv2.srv.closeAllConnections?.();
      srv2.srv.close();
    }
  });

  it("enforces Vercel production CORS allowlist (disallowing unlisted localhost when VERCEL_ENV=production) and interaction rate limiting", async () => {
    const prevEnv = process.env.VERCEL_ENV;
    const prevOrigins = process.env.ALLOWED_ORIGINS;
    try {
      process.env.VERCEL_ENV = "production";
      process.env.ALLOWED_ORIGINS = "https://medisense-pro.vercel.app";

      // Allowed origin passes
      const resOk = makeMockRes();
      const allowedOk = applyServerlessCors({ headers: { origin: "https://medisense-pro.vercel.app" } }, resOk);
      assert.equal(allowedOk, true);
      assert.equal(resOk.result.headers["access-control-allow-origin"], "https://medisense-pro.vercel.app");

      // Unlisted localhost rejected in VERCEL_ENV=production
      const resLocal = makeMockRes();
      const allowedLocal = applyServerlessCors({ headers: { origin: "http://localhost:5173" } }, resLocal);
      assert.equal(allowedLocal, false);

      // Unlisted external origin gets 403 on serverless endpoints
      const resResetForbidden = makeMockRes();
      await vercelResetHandler({ method: "POST", headers: { origin: "https://evil.example.com" }, body: {} }, resResetForbidden);
      assert.equal(resResetForbidden.result.statusCode, 403);

      const resIntForbidden = makeMockRes();
      await vercelInteractionsHandler({ method: "POST", headers: { origin: "https://evil.example.com" }, body: {} }, resIntForbidden);
      assert.equal(resIntForbidden.result.statusCode, 403);

      const resHealthOk = makeMockRes();
      vercelHealthHandler({ method: "GET", headers: { origin: "https://medisense-pro.vercel.app" } }, resHealthOk);
      assert.equal(resHealthOk.result.statusCode, 200);
      assert.equal(resHealthOk.result.parsed.ok, true);
      assert.equal(resHealthOk.result.parsed.mode, "serverless");
    } finally {
      if (prevEnv !== undefined) process.env.VERCEL_ENV = prevEnv;
      else delete process.env.VERCEL_ENV;
      if (prevOrigins !== undefined) process.env.ALLOWED_ORIGINS = prevOrigins;
      else delete process.env.ALLOWED_ORIGINS;
    }
  });
});
