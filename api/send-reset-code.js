import crypto from "node:crypto";
import { Resend } from "resend";

const WINDOW_MS = 15 * 60 * 1000;
const MAX_SENDS_PER_TARGET = 5;
const MAX_SENDS_PER_IP = 15;
const MAX_VERIFY_ATTEMPTS = 5;
const OTP_TTL_MS = 15 * 60 * 1000;

const sendBuckets = new Map();
const ipBuckets = new Map();
const verifyAttempts = new Map();
const usedNonces = new Map();

function sanitizeHeader(str) {
  return String(str || "").replace(/[\r\n\0]+/g, " ").trim();
}

function escapeHtml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

function pruneExpiredMaps(now) {
  for (const [k, v] of sendBuckets.entries()) {
    if (now > v.resetAt) sendBuckets.delete(k);
  }
  for (const [k, v] of ipBuckets.entries()) {
    if (now > v.resetAt) ipBuckets.delete(k);
  }
  for (const [k, v] of verifyAttempts.entries()) {
    if (now > v.expiresAt) verifyAttempts.delete(k);
  }
  for (const [k, exp] of usedNonces.entries()) {
    if (now > exp) usedNonces.delete(k);
  }
}

function consumeRateSlot(map, key, limit, now) {
  const rec = map.get(key);
  if (!rec || now > rec.resetAt) {
    map.set(key, { count: 1, resetAt: now + WINDOW_MS });
    return { allowed: true, retryAfterSec: 0 };
  }
  if (rec.count >= limit) {
    return { allowed: false, retryAfterSec: Math.max(1, Math.ceil((rec.resetAt - now) / 1000)) };
  }
  rec.count += 1;
  return { allowed: true, retryAfterSec: 0 };
}

function getClientIp(req) {
  const fwd = req.headers["x-forwarded-for"];
  if (typeof fwd === "string" && fwd.trim()) {
    return fwd.split(",")[0].trim();
  }
  return req.socket?.remoteAddress || "unknown";
}

function isOriginAllowed(req) {
  const origin = req.headers.origin;
  if (!origin) return { allowed: true, headerOrigin: null };

  const configured = (process.env.ALLOWED_ORIGINS || "")
    .split(",")
    .map((o) => o.trim())
    .filter(Boolean);
  if (configured.includes(origin)) {
    return { allowed: true, headerOrigin: origin };
  }

  const host = req.headers["x-forwarded-host"] || req.headers.host || "";
  try {
    const parsed = new URL(origin);
    if (host && parsed.host.toLowerCase() === String(host).toLowerCase()) {
      return { allowed: true, headerOrigin: origin };
    }
    if (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1") {
      return { allowed: true, headerOrigin: origin };
    }
  } catch {
    return { allowed: false, headerOrigin: null };
  }
  return { allowed: false, headerOrigin: null };
}

function getHmacSecret(apiKey) {
  const configured = process.env.RESET_TOKEN_SECRET || process.env.JWT_SECRET;
  if (configured && configured.trim().length >= 16) {
    return configured.trim();
  }
  if (!apiKey) return null;
  return crypto.createHmac("sha256", "medisense-otp-signing-v1").update(apiKey.trim()).digest("hex");
}

function timingSafeHexOrB64Equal(a, b) {
  const bufA = Buffer.from(String(a || ""));
  const bufB = Buffer.from(String(b || ""));
  if (bufA.length === 0 || bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export default async function handler(req, res) {
  const { allowed: originOk, headerOrigin } = isOriginAllowed(req);
  res.setHeader("Vary", "Origin");
  if (headerOrigin) {
    res.setHeader("Access-Control-Allow-Origin", headerOrigin);
  }
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");

  if (!originOk) {
    return res.status(403).json({ error: "Origin not allowed." });
  }

  if (req.method === "OPTIONS") {
    return res.status(200).end();
  }

  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method Not Allowed" });
  }

  const now = Date.now();
  pruneExpiredMaps(now);
  const clientIp = getClientIp(req);
  const { action = "send", email, code, challenge, resetProof, name } = req.body || {};

  const rawEmail = sanitizeHeader(email);
  const normalizedEmail = rawEmail.toLowerCase();
  if (!normalizedEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail)) {
    return res.status(400).json({ error: "A valid email address is required." });
  }

  const apiKey = process.env.RESEND_API_KEY?.trim();
  if (!apiKey) {
    return res.status(503).json({
      error: "RESEND_API_KEY is not configured in environment variables.",
      configured: false,
    });
  }

  const hmacSecret = getHmacSecret(apiKey);
  if (!hmacSecret) {
    return res.status(503).json({
      error: "RESET_TOKEN_SECRET is not configured on this server.",
      configured: false,
    });
  }

  if (action === "verify") {
    const cleanCode = String(code || "").trim();
    if (!/^\d{6}$/.test(cleanCode) || typeof challenge !== "string" || !challenge.includes(".")) {
      return res.status(400).json({ error: "Invalid verification code or challenge token." });
    }

    const [payloadB64, sig] = challenge.split(".");
    const expectedSig = crypto.createHmac("sha256", hmacSecret).update(payloadB64).digest("base64url");
    if (!timingSafeHexOrB64Equal(sig, expectedSig)) {
      return res.status(400).json({ error: "Verification challenge signature is invalid." });
    }

    let parsed;
    try {
      parsed = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8"));
    } catch {
      return res.status(400).json({ error: "Malformed verification challenge." });
    }

    if (!parsed || parsed.email !== normalizedEmail || !parsed.exp || !parsed.nonce || !parsed.otpHash) {
      return res.status(400).json({ error: "Verification code does not match this account." });
    }

    if (now > Number(parsed.exp) || usedNonces.has(parsed.nonce)) {
      return res.status(400).json({ error: "Verification code has expired or already been used." });
    }

    const attemptState = verifyAttempts.get(parsed.nonce) || { count: 0, expiresAt: Number(parsed.exp) };
    if (attemptState.count >= MAX_VERIFY_ATTEMPTS) {
      usedNonces.set(parsed.nonce, Number(parsed.exp));
      return res.status(429).json({ error: "Too many failed attempts. Please request a new code." });
    }

    const candidateHash = crypto
      .createHmac("sha256", hmacSecret)
      .update(`${normalizedEmail}:${parsed.nonce}:${cleanCode}`)
      .digest("hex");

    if (!timingSafeHexOrB64Equal(candidateHash, parsed.otpHash)) {
      attemptState.count += 1;
      verifyAttempts.set(parsed.nonce, attemptState);
      if (attemptState.count >= MAX_VERIFY_ATTEMPTS) {
        usedNonces.set(parsed.nonce, Number(parsed.exp));
        return res.status(429).json({ error: "Too many failed attempts. Please request a new code." });
      }
      return res.status(400).json({ error: "Incorrect 6-digit verification code." });
    }

    usedNonces.set(parsed.nonce, Number(parsed.exp));
    verifyAttempts.delete(parsed.nonce);
    const proofPayload = Buffer.from(
      JSON.stringify({ email: normalizedEmail, exp: now + OTP_TTL_MS, nonce: crypto.randomBytes(16).toString("hex"), kind: "reset-proof" })
    ).toString("base64url");
    const proofSig = crypto.createHmac("sha256", hmacSecret).update(proofPayload).digest("base64url");
    return res.status(200).json({ ok: true, verified: true, resetProof: `${proofPayload}.${proofSig}` });
  }

  if (action === "consume") {
    const proofToken = typeof resetProof === "string" && resetProof.includes(".") ? resetProof : challenge;
    if (typeof proofToken !== "string" || !proofToken.includes(".")) {
      return res.status(400).json({ error: "Verification proof is required." });
    }
    const [payloadB64, sig] = proofToken.split(".");
    const expectedSig = crypto.createHmac("sha256", hmacSecret).update(payloadB64).digest("base64url");
    if (!timingSafeHexOrB64Equal(sig, expectedSig)) {
      return res.status(400).json({ error: "Invalid verification proof." });
    }
    let parsed;
    try {
      parsed = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8"));
    } catch {
      return res.status(400).json({ error: "Malformed verification proof." });
    }
    if (!parsed || parsed.kind !== "reset-proof" || parsed.email !== normalizedEmail || !parsed.exp || !parsed.nonce) {
      return res.status(400).json({ error: "Reset verification proof does not match this account." });
    }
    if (now > Number(parsed.exp) || usedNonces.has(parsed.nonce)) {
      return res.status(400).json({ error: "Reset session expired or already used. Please request a new code." });
    }
    usedNonces.set(parsed.nonce, Number(parsed.exp));
    return res.status(200).json({ ok: true, consumed: true });
  }

  const ipCheck = consumeRateSlot(ipBuckets, clientIp, MAX_SENDS_PER_IP, now);
  if (!ipCheck.allowed) {
    res.setHeader("Retry-After", String(ipCheck.retryAfterSec));
    return res.status(429).json({ error: "Too many reset requests from this network. Please wait before trying again." });
  }

  const targetCheck = consumeRateSlot(sendBuckets, `${clientIp}:${normalizedEmail}`, MAX_SENDS_PER_TARGET, now);
  if (!targetCheck.allowed) {
    res.setHeader("Retry-After", String(targetCheck.retryAfterSec));
    return res.status(429).json({ error: "Too many reset code requests for this email. Please check your inbox or wait a few minutes." });
  }

  const otp = crypto.randomInt(100000, 1000000).toString();
  const exp = now + OTP_TTL_MS;
  const nonce = crypto.randomBytes(16).toString("hex");
  const otpHash = crypto
    .createHmac("sha256", hmacSecret)
    .update(`${normalizedEmail}:${nonce}:${otp}`)
    .digest("hex");
  const payloadB64 = Buffer.from(JSON.stringify({ email: normalizedEmail, exp, nonce, otpHash })).toString("base64url");
  const sig = crypto.createHmac("sha256", hmacSecret).update(payloadB64).digest("base64url");
  const signedChallenge = `${payloadB64}.${sig}`;

  const fromEmail = process.env.RESEND_FROM_EMAIL || "onboarding@resend.dev";
  const fromAddress = fromEmail.includes("<") ? fromEmail : `MediSense <${fromEmail}>`;

  try {
    const resend = new Resend(apiKey);
    const safeName = name ? escapeHtml(name) : "MediSense Member";
    const safeCode = escapeHtml(otp);

    const { data, error } = await resend.emails.send({
      from: fromAddress,
      to: [normalizedEmail],
      subject: "MediSense – Password Reset Verification Code",
      html: `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>MediSense Password Reset Code</title>
</head>
<body style="margin: 0; padding: 0; background-color: #f1f5f9; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif;">
  <table role="presentation" width="100%" border="0" cellspacing="0" cellpadding="0" style="background-color: #f1f5f9; padding: 32px 16px;">
    <tr>
      <td align="center">
        <table role="presentation" width="100%" border="0" cellspacing="0" cellpadding="0" style="max-width: 520px; background-color: #ffffff; border-radius: 16px; border: 1px solid #e2e8f0; overflow: hidden; box-shadow: 0 4px 6px -1px rgba(0, 0, 0, 0.05);">
          <tr>
            <td style="padding: 28px 32px; background: linear-gradient(135deg, #0d7377 0%, #0f5d60 100%);">
              <table role="presentation" border="0" cellspacing="0" cellpadding="0">
                <tr>
                  <td style="background: rgba(255,255,255,0.2); border-radius: 10px; width: 36px; height: 36px; text-align: center; vertical-align: middle;">
                    <span style="font-size: 20px; color: #ffffff; line-height: 36px;">&#10010;</span>
                  </td>
                  <td style="padding-left: 12px;">
                    <span style="font-size: 22px; font-weight: 700; color: #ffffff; letter-spacing: -0.5px;">MediSense</span>
                  </td>
                </tr>
              </table>
              <h1 style="margin: 16px 0 0 0; font-size: 20px; font-weight: 600; color: #ffffff; letter-spacing: -0.3px;">
                Password Reset Verification
              </h1>
            </td>
          </tr>
          <tr>
            <td style="padding: 32px 32px 24px 32px; color: #334155;">
              <p style="margin: 0 0 16px 0; font-size: 15px; line-height: 24px; color: #334155;">
                Hello <strong>${safeName}</strong>,
              </p>
              <p style="margin: 0 0 24px 0; font-size: 15px; line-height: 24px; color: #475569;">
                We received a request to reset the password for your MediSense account. Please enter the following 6-digit verification code in MediSense to set a new password:
              </p>
              <div style="background-color: #f0fdfa; border: 1.5px solid #99f6e4; border-radius: 12px; padding: 22px 20px; text-align: center; margin: 0 0 24px 0;">
                <div style="font-size: 11.5px; font-weight: 700; text-transform: uppercase; letter-spacing: 1.5px; color: #0d7377; margin-bottom: 8px;">
                  Your 6-Digit Verification Code
                </div>
                <div style="font-family: 'SF Mono', Consolas, 'Liberation Mono', Menlo, Monaco, Courier, monospace; font-size: 36px; font-weight: 800; letter-spacing: 8px; color: #0f5d60; line-height: 1.2;">
                  ${safeCode}
                </div>
                <div style="font-size: 12px; color: #64748b; margin-top: 8px;">
                  Valid for 15 minutes &middot; Single-use only
                </div>
              </div>
              <div style="background-color: #f8fafc; border-left: 4px solid #0d7377; padding: 14px 16px; border-radius: 0 8px 8px 0; margin-bottom: 24px;">
                <p style="margin: 0; font-size: 12.5px; line-height: 19px; color: #475569;">
                  <strong style="color: #1e293b;">Security Notice:</strong> Never share this code with anyone. MediSense clinicians and support representatives will never ask for your verification code. If you did not initiate this request, you can safely ignore this email &mdash; your account remains secure.
                </p>
              </div>
              <p style="margin: 0; font-size: 14px; color: #64748b; line-height: 22px;">
                Stay healthy,<br>
                <strong style="color: #1e293b;">The MediSense Health Team</strong>
              </p>
            </td>
          </tr>
          <tr>
            <td style="padding: 20px 32px 28px 32px; border-top: 1px solid #f1f5f9; background-color: #f8fafc; text-align: center;">
              <p style="margin: 0 0 6px 0; font-size: 12px; color: #94a3b8;">
                &copy; 2026 MediSense Health. All rights reserved.
              </p>
              <p style="margin: 0; font-size: 11px; color: #94a3b8; line-height: 18px;">
                HIPAA &amp; DPDP Compliant Healthcare Platform &middot; Private &amp; Encrypted Medical Records
              </p>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`,
      text: `Hello ${name || "there"},\n\nUse this 6-digit verification code to reset your MediSense password:\n\n  ${otp}\n\nThis code will expire in 15 minutes and can only be used once.\n\n— The MediSense Health Team`,
    });

    if (error) {
      console.error("[medisense-serverless] Resend error:", error);
      return res.status(error.statusCode || 500).json({
        error: error.message || "Failed to dispatch email",
      });
    }

    return res.status(200).json({
      ok: true,
      id: data?.id || null,
      challenge: signedChallenge,
      expiresAt: new Date(exp).toISOString(),
    });
  } catch (err) {
    console.error("[medisense-serverless] Unexpected failure:", err);
    return res.status(500).json({ error: err.message || "Internal server error" });
  }
}
