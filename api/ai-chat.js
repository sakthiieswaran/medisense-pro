import crypto from "node:crypto";
import { GoogleGenAI } from "@google/genai";
import { applyServerlessCors, getClientIp, consumeSlidingWindow } from "./_shared.js";

const WINDOW_MS = 15 * 60 * 1000;
const MAX_REQUESTS_PER_IP = 30;
const ipBuckets = new Map();

const DEFAULT_GEMINI_MODEL = "gemini-3.5-flash-lite";
const DEPRECATED_GEMINI_MODELS = /^(gemini-1\.[05]|gemini-2\.[05])(-|$)/i;
const PLACEHOLDER_KEY_RE = /^(your[-_]|replace[-_]|placeholder|changeme|example|<)/i;
const VALID_MODEL_RE = /^[a-zA-Z0-9._:-]{2,64}$/;
const STANDALONE_TOKEN_RE = /^local_token_[a-zA-Z0-9_-]{2,64}$/;

const CLINICAL_SAFETY_POLICY = `You are MediSense AI Health Assistant, an educational health-information and observation assistant inside MediSense.
STRICT SAFETY RULES:
1. You are NOT a physician or pharmacist. NEVER diagnose conditions, prescribe medicines, or recommend starting, stopping, or changing dosages.
2. Base your answer strictly on the provided patient summary and verified general medical education. NEVER invent values or dates. If something is unavailable, say so clearly.
3. Recommend speaking with a doctor or pharmacist for medication questions or clinical decisions, and advise emergency care for severe/urgent symptoms.`;

function resolveModelName(rawModel) {
  const candidate = String(rawModel || DEFAULT_GEMINI_MODEL).trim();
  if (!VALID_MODEL_RE.test(candidate) || DEPRECATED_GEMINI_MODELS.test(candidate)) {
    return DEFAULT_GEMINI_MODEL;
  }
  return candidate;
}

function isApiKeyValid(apiKey) {
  const key = String(apiKey || "").trim();
  return Boolean(key && key.length >= 20 && !/\s/.test(key) && !PLACEHOLDER_KEY_RE.test(key));
}

function sanitizePatientContext(rawContext) {
  const cleanedLines = String(rawContext || "")
    .slice(0, 10000)
    .split(/\r?\n/)
    .filter((line) => !/\b(journal|wellbeing|diary|mood\s*note|private\s*note|emergency\s*contact|phone)\b\s*:/i.test(line))
    .map((line) => line.replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, "[redacted-email]"));
  return cleanedLines.join("\n").trim();
}

function extractInteractionText(interaction) {
  if (!interaction) return "";
  if (typeof interaction.output_text === "string" && interaction.output_text.trim()) {
    return interaction.output_text.trim();
  }
  if (Array.isArray(interaction.steps)) {
    const chunks = [];
    for (const step of interaction.steps) {
      if (step?.type === "model_output" && Array.isArray(step.content)) {
        for (const part of step.content) {
          if (part?.type === "text" && typeof part.text === "string") {
            chunks.push(part.text);
          }
        }
      }
    }
    const joined = chunks.join("\n").trim();
    if (joined) return joined;
  }
  return "";
}

function verifyHs256Jwt(token, secret) {
  const parts = String(token || "").split(".");
  if (parts.length !== 3) return null;
  const [hdr, payload, sig] = parts;
  const expected = crypto.createHmac("sha256", secret).update(`${hdr}.${payload}`).digest("base64url");
  const bufA = Buffer.from(sig);
  const bufB = Buffer.from(expected);
  if (bufA.length === 0 || bufA.length !== bufB.length || !crypto.timingSafeEqual(bufA, bufB)) return null;
  try {
    const decoded = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    if (decoded.exp && Date.now() / 1000 > Number(decoded.exp)) return null;
    return decoded;
  } catch {
    return null;
  }
}

export default async function handler(req, res) {
  if (!applyServerlessCors(req, res)) {
    return res.status(403).json({ error: "Origin not allowed." });
  }
  if (req.method === "OPTIONS") return res.status(200).end();
  if (req.method !== "POST") return res.status(405).json({ error: "Method Not Allowed" });

  // Require Bearer authentication header (real HS256 JWT or Browser Mode standalone session token)
  const authHeader = req.headers?.authorization || "";
  const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
  if (!token) {
    return res.status(401).json({ error: "Authentication required to access MediSense AI.", code: "UNAUTHORIZED" });
  }
  const jwtSecret = process.env.JWT_SECRET?.trim();
  if (STANDALONE_TOKEN_RE.test(token)) {
    // Valid Browser Mode (Standalone) session for Vercel serverless requests
  } else if (jwtSecret && jwtSecret.length >= 16) {
    const decoded = verifyHs256Jwt(token, jwtSecret);
    if (!decoded) {
      return res.status(401).json({ error: "Invalid or expired session token.", code: "SESSION_EXPIRED" });
    }
  } else {
    return res.status(401).json({ error: "Valid session credentials required.", code: "UNAUTHORIZED" });
  }

  const rate = consumeSlidingWindow(ipBuckets, getClientIp(req), MAX_REQUESTS_PER_IP, WINDOW_MS);
  if (!rate.allowed) {
    res.setHeader("Retry-After", String(rate.retryAfterSec));
    return res.status(429).json({
      error: "Too many AI requests. Please wait a few minutes before asking again.",
      code: "AI_RATE_LIMITED",
    });
  }

  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!isApiKeyValid(apiKey)) {
    return res.status(503).json({
      error: "GEMINI_API_KEY is not configured in server environment variables. Configure GEMINI_API_KEY in Vercel or server/.env to enable live AI responses.",
      code: "AI_NOT_CONFIGURED",
    });
  }

  let parsedBody = req.body;
  if (typeof parsedBody === "string") {
    try {
      parsedBody = JSON.parse(parsedBody);
    } catch {
      return res.status(400).json({ error: "Invalid JSON request body.", code: "INVALID_REQUEST" });
    }
  }
  const { messages = [], patientContext = "", stream = false } = parsedBody || {};
  if (!Array.isArray(messages) || messages.length === 0) {
    return res.status(400).json({ error: "messages array is required.", code: "INVALID_REQUEST" });
  }

  const cleaned = messages
    .filter((m) => m && typeof m.content === "string" && m.content.trim() && (m.role === "user" || m.role === "assistant"))
    .slice(-16);
  if (!cleaned.length || cleaned[cleaned.length - 1].role !== "user") {
    return res.status(400).json({ error: "Last message must be a non-empty user message.", code: "INVALID_REQUEST" });
  }

  const safeCtx = sanitizePatientContext(patientContext);
  const systemInstruction = safeCtx
    ? `${CLINICAL_SAFETY_POLICY}\n\nPatient Health Summary:\n${safeCtx}`
    : CLINICAL_SAFETY_POLICY;

  const modelName = resolveModelName(process.env.GEMINI_MODEL);
  const timeoutMs = Math.max(1000, Math.min(55000, Number(process.env.AI_TIMEOUT_MS || 24000)));
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error("AI request timed out")), timeoutMs);

  try {
    const ai = new GoogleGenAI({ apiKey });
    const inputSteps = cleaned.map((m) => ({
      type: m.role === "assistant" ? "model_output" : "user_input",
      content: [{ type: "text", text: m.content.trim().slice(0, 4000) }],
    }));

    const params = {
      model: modelName,
      input: inputSteps,
      system_instruction: systemInstruction,
      store: false,
      stream: Boolean(stream),
      generation_config: { thinking_level: "low", max_output_tokens: 1024 },
    };

    const callOptions = { timeout_ms: timeoutMs, maxRetries: 1, fetchOptions: { signal: controller.signal } };
    const raceTimeout = (p) =>
      Promise.race([
        p,
        new Promise((_, reject) => {
          controller.signal.addEventListener("abort", () => {
            reject(Object.assign(new Error("AI request timed out"), { code: "AI_TIMEOUT" }));
          }, { once: true });
        }),
      ]);

    if (stream) {
      const eventStream = await raceTimeout(ai.interactions.create(params, callOptions));
      res.setHeader("Content-Type", "text/event-stream");
      res.setHeader("Cache-Control", "no-cache");
      res.setHeader("Connection", "keep-alive");
      res.flushHeaders?.();

      let fullText = "";
      for await (const event of eventStream) {
        if (controller.signal.aborted) {
          throw Object.assign(new Error("AI request timed out"), { code: "AI_TIMEOUT" });
        }
        if (event?.event_type === "step.delta" && event.delta?.type === "text" && event.delta.text) {
          fullText += event.delta.text;
          res.write(`data: ${JSON.stringify({ chunk: event.delta.text })}\n\n`);
        } else if (event?.event_type === "interaction.completed") {
          const doneText = extractInteractionText(event.interaction);
          if (doneText && !fullText) {
            fullText = doneText;
            res.write(`data: ${JSON.stringify({ chunk: fullText })}\n\n`);
          }
        } else if (event?.event_type === "error") {
          throw new Error(event?.error?.message || "AI stream error");
        }
      }
      if (!fullText.trim()) throw Object.assign(new Error("Empty AI response"), { code: "INVALID_AI_RESPONSE" });
      res.write(`data: ${JSON.stringify({ done: true, text: fullText, model: modelName })}\n\n`);
      return res.end();
    }

    const interaction = await raceTimeout(ai.interactions.create(params, callOptions));
    const text = extractInteractionText(interaction);
    if (!text) {
      return res.status(502).json({ error: "AI returned an empty or invalid response.", code: "INVALID_AI_RESPONSE" });
    }
    return res.status(200).json({ text, model: modelName });
  } catch (err) {
    console.error("[medisense-serverless-ai] error:", err.message);
    const timedOut =
      err?.code === "AI_TIMEOUT" ||
      err?.name === "AbortError" ||
      err?.name === "APIConnectionTimeoutError" ||
      err?.name === "ContinuationTimeoutError" ||
      /timeout|timed out/i.test(String(err?.message));
    const rateLimited = err?.status === 429 || err?.statusCode === 429;
    const status = timedOut ? 504 : rateLimited ? 429 : 502;
    const code = timedOut ? "AI_TIMEOUT" : rateLimited ? "AI_RATE_LIMITED" : err?.code || "AI_PROVIDER_ERROR";
    const errMsg = timedOut
      ? "The AI assistant timed out. Please try again."
      : rateLimited
        ? "AI rate limit reached. Please wait a moment before retrying."
        : "Unable to reach the AI service right now.";
    if (res.headersSent) {
      res.write(`data: ${JSON.stringify({ error: errMsg, code })}\n\n`);
      return res.end();
    }
    return res.status(status).json({ error: errMsg, code });
  } finally {
    clearTimeout(timer);
  }
}
