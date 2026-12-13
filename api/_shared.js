/**
 * Shared Vercel Serverless HTTP Utilities (Origin Allowlist, Client IP, Rate Limiting)
 * Note: Underscore prefix ensures Vercel does not expose this module as a public route.
 */

export function isLocalhostOrigin(originStr) {
  try {
    const parsed = new URL(String(originStr || ""));
    return parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1" || parsed.hostname === "[::1]";
  } catch {
    return false;
  }
}

export function isOriginAllowed(req) {
  const origin = req.headers?.origin;
  if (!origin) return { allowed: true, headerOrigin: null };

  const configured = (process.env.ALLOWED_ORIGINS || process.env.CORS_ORIGIN || "")
    .split(",")
    .map((o) => o.trim())
    .filter(Boolean);
  if (configured.includes(origin)) {
    return { allowed: true, headerOrigin: origin };
  }

  const host = req.headers?.["x-forwarded-host"] || req.headers?.host || "";
  try {
    const parsed = new URL(origin);
    if (host && parsed.host.toLowerCase() === String(host).toLowerCase()) {
      return { allowed: true, headerOrigin: origin };
    }
    const isVercelProd = process.env.VERCEL_ENV === "production";
    if (!isVercelProd && isLocalhostOrigin(origin)) {
      return { allowed: true, headerOrigin: origin };
    }
  } catch {
    return { allowed: false, headerOrigin: null };
  }
  return { allowed: false, headerOrigin: null };
}

export function applyServerlessCors(req, res, { methods = "POST, OPTIONS", headers = "Content-Type, Authorization" } = {}) {
  const { allowed, headerOrigin } = isOriginAllowed(req);
  res.setHeader("Vary", "Origin");
  if (headerOrigin) res.setHeader("Access-Control-Allow-Origin", headerOrigin);
  res.setHeader("Access-Control-Allow-Methods", methods);
  res.setHeader("Access-Control-Allow-Headers", headers);
  return allowed;
}

export function getClientIp(req) {
  const fwd = req.headers?.["x-forwarded-for"];
  if (typeof fwd === "string" && fwd.trim()) return fwd.split(",")[0].trim();
  return req.socket?.remoteAddress || "unknown";
}

export function consumeSlidingWindow(map, key, limit, windowMs, now = Date.now()) {
  for (const [k, v] of map.entries()) {
    if (now > v.resetAt) map.delete(k);
  }
  const cur = map.get(key);
  if (!cur || now > cur.resetAt) {
    map.set(key, { count: 1, resetAt: now + windowMs });
    return { allowed: true, retryAfterSec: 0 };
  }
  if (cur.count >= limit) {
    return { allowed: false, retryAfterSec: Math.max(1, Math.ceil((cur.resetAt - now) / 1000)) };
  }
  cur.count += 1;
  return { allowed: true, retryAfterSec: 0 };
}
