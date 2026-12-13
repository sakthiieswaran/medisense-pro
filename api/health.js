import { applyServerlessCors } from "./_shared.js";

export default function handler(req, res) {
  if (!applyServerlessCors(req, res, { methods: "GET, OPTIONS", headers: "Content-Type" })) {
    return res.status(403).json({ error: "Origin not allowed." });
  }
  if (req.method === "OPTIONS") return res.status(200).end();
  if (req.method !== "GET") return res.status(405).json({ error: "Method Not Allowed" });

  const geminiKey = String(process.env.GEMINI_API_KEY || "").trim();
  const rawModel = String(process.env.GEMINI_MODEL || "gemini-3.5-flash-lite").trim();
  const aiModel = /^(gemini-1\.[05]|gemini-2\.[05])(-|$)/i.test(rawModel) || !/^[a-zA-Z0-9._:-]{2,64}$/.test(rawModel)
    ? "gemini-3.5-flash-lite"
    : rawModel;
  const resendKey = String(process.env.RESEND_API_KEY || "").trim();
  const dpoEmail = String(process.env.DPO_EMAIL || "").trim() || null;
  const dpoName = String(process.env.DPO_NAME || "").trim() || null;

  return res.status(200).json({
    ok: true,
    service: "medisense-vercel-serverless",
    mode: "serverless",
    aiConfigured: Boolean(geminiKey && geminiKey.length >= 20 && !/\s/.test(geminiKey) && !/^(your[-_]|replace[-_]|placeholder|changeme|example|<)/i.test(geminiKey)),
    aiModel,
    resendConfigured: Boolean(resendKey && resendKey.length >= 10),
    openFdaEnabled: process.env.ENABLE_OPENFDA_LOOKUP !== "false",
    dpoConfigured: Boolean(dpoEmail),
    dpoContact: dpoEmail ? { name: dpoName || "Data Protection Grievance Officer", email: dpoEmail } : null,
    time: new Date().toISOString(),
  });
}
