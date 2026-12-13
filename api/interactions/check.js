import { analyzeMedications } from "../../medisense-app/server/interactions.js";
import { applyServerlessCors, getClientIp, consumeSlidingWindow } from "../_shared.js";

const WINDOW_MS = 15 * 60 * 1000;
const MAX_REQUESTS_PER_IP = 60;
const ipBuckets = new Map();

export default async function handler(req, res) {
  if (!applyServerlessCors(req, res)) {
    return res.status(403).json({ error: "Origin not allowed." });
  }
  if (req.method === "OPTIONS") return res.status(200).end();
  if (req.method !== "POST") return res.status(405).json({ error: "Method Not Allowed" });

  const rate = consumeSlidingWindow(ipBuckets, getClientIp(req), MAX_REQUESTS_PER_IP, WINDOW_MS);
  if (!rate.allowed) {
    res.setHeader("Retry-After", String(rate.retryAfterSec));
    return res.status(429).json({
      error: "Too many interaction check requests. Please wait a few minutes.",
      code: "RATE_LIMIT_EXCEEDED",
    });
  }

  try {
    const { drugA, drugB, selectedDrugs = [], medications = [], allergies = [], legacyAllergyText = "" } = req.body || {};
    const report = await analyzeMedications({
      drugA,
      drugB,
      selectedDrugs: Array.isArray(selectedDrugs) ? selectedDrugs.slice(0, 30) : [],
      medications: Array.isArray(medisenseList(medications)) ? medisenseList(medications) : [],
      allergies: Array.isArray(allergies) ? allergies.slice(0, 60) : [],
      legacyAllergyText: String(legacyAllergyText || "").slice(0, 500),
      enableOpenFdaLookup: process.env.ENABLE_OPENFDA_LOOKUP !== "false",
    });
    return res.status(200).json(report);
  } catch (err) {
    return res.status(err.status || 400).json({ error: err.message, code: err.code || "INTERACTION_ERROR" });
  }
}

function medisenseList(m) {
  return Array.isArray(m) ? m.slice(0, 60) : [];
}
