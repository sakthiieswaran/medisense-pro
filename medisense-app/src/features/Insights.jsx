import React, { useEffect, useState } from "react";
import { Sparkles, MessageCircle, Download, TrendingUp, Bell, Printer, Trash2, RotateCcw, AlertTriangle, ShieldCheck } from "lucide-react";
import {
  COLORS, Card, Heading, EmptyState, StatTile, SegmentedControl, SeverityDot, ConfirmButton,
  fmtDate, toast, todayISO, addDays, to12h, round1,
} from "../shared.jsx";
import { todaysSchedule, computeAdherence, getConnectedDoctors, normalizeConnectedDoctor } from "../data/seed.js";
import { generateInsights, healthTrendSummaries } from "../data/healthRecords.js";
import { askAI, summarizeReport, isConnected, checkServerHealth, getPrivacySummary, fetchSharedDoctors } from "../apiStorage.js";

/* =========================================================================
   Insights module — AI chat + auto-generated, non-diagnostic observations
   drawn entirely from the central health data layer, plus Reports.
   ========================================================================= */

export function buildAIContext(patient, connectedDoctorsOrSingle) {
  const connectedDoctorsList = Array.isArray(connectedDoctorsOrSingle)
    ? connectedDoctorsOrSingle.filter(Boolean)
    : connectedDoctorsOrSingle
    ? [connectedDoctorsOrSingle]
    : [];
  const schedule = todaysSchedule(patient);
  const d7 = computeAdherence(patient.logs, 7);
  const recentMissed = (Array.isArray(patient?.logs) ? patient.logs : [])
    .filter((l) => l.status === "Missed" && l.date >= addDays(todayISO(), -14))
    .map((l) => `${l.medName} on ${l.date} at ${l.scheduledTime}`);
  const trends = healthTrendSummaries(patient).map((t) => `${t.label}: ${t.direction}`).join("; ");
  const conditions = (patient.records?.conditions || []).map((c) => `${c.name} (${c.status})`).join(", ") || patient.conditions || "none recorded";
  const allergies = (patient.records?.allergies || []).map((a) => `${a.allergen} (${a.severity})`).join(", ") || patient.allergies || "none recorded";
  const labs = (patient.records?.labResults || []).slice(0, 6).map((l) => `${l.test}: ${l.result} ${l.unit || ""} [${l.date}]`).join("; ") || "none";
  const hospitalizations = (patient.records?.hospitalizations || []).slice(0, 3).map((h) => `${h.reason} at ${h.hospital} (${h.admissionDate})`).join("; ") || "none";
  const recentSleep = (patient.sleep || []).slice(-7);
  const avgSleep = recentSleep.length ? round1(recentSleep.reduce((a, s) => a + s.durationMin, 0) / recentSleep.length / 60) : null;
  const recentAct = (patient.activity || []).slice(-7);
  const avgSteps = recentAct.length ? Math.round(recentAct.reduce((a, d) => a + d.steps, 0) / recentAct.length) : null;
  const todayHydration = (patient.hydration || []).find((h) => h.date === todayISO()) || (patient.hydration || [])[(patient.hydration || []).length - 1];
  const latestHr = (patient.healthRecords || []).filter((r) => r.heartRate != null).slice(-1)[0];
  const latestBp = (patient.healthRecords || []).filter((r) => r.systolic != null).slice(-1)[0];

  // Omit private contact PII and private mental wellbeing journal entries
  return `Patient first name: ${String(patient.name || "Patient").split(" ")[0]}, age ${patient.age || "n/a"}.
Conditions: ${conditions}.
Allergies: ${allergies}.
${connectedDoctorsList.length ? `Connected doctors (patient-consented): ${connectedDoctorsList.map((d) => `${d.name}${d.specialty ? ` (${d.specialty})` : ""}${d.clinic ? ` at ${d.clinic}` : ""}`).join("; ")}.` : "Connected doctors: No doctor currently connected (do NOT name or assume a primary doctor)."} Next visit: ${patient.nextVisit ? `${patient.nextVisit.date} ${patient.nextVisit.time}` : "not scheduled"}.
Today's schedule: ${schedule.map((s) => `${s.name} ${s.dosage} at ${to12h(s.time)} (${s.status})`).join("; ") || "none"}.
7-day adherence: ${d7}%.
Recent missed doses (last 14 days): ${recentMissed.join("; ") || "none"}.
Active medications: ${(Array.isArray(patient?.medications) ? patient.medications : []).filter((m) => m?.active).map((m) => `${m.name} ${m.dosage ?? ""}${m.unit ?? ""}, ${m.frequency || ""}`).join("; ") || "none"}.
Latest vitals: HR ${latestHr ? `${latestHr.heartRate} BPM (${latestHr.date})` : "unavailable"}; BP ${latestBp ? `${latestBp.systolic}/${latestBp.diastolic} mmHg (${latestBp.date})` : "unavailable"}.
Hydration: ${todayHydration ? `${todayHydration.ml} ml / ${todayHydration.targetMl || 2000} ml (${todayHydration.date})` : "unavailable"}.
Recent lab results: ${labs}.
Hospitalizations: ${hospitalizations}.
7-day avg sleep: ${avgSleep != null ? `${avgSleep}h/night` : "n/a"}; avg daily steps: ${avgSteps != null ? avgSteps.toLocaleString() : "n/a"}.
Recent health trends (30 days): ${trends || "not enough data"}.`;
}

function nowTimeLabel() {
  return new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

function formatGeminiModelLabel(model) {
  const m = String(model || "").trim().toLowerCase();
  if (!m) return "Gemini 3.5 Flash-Lite";
  if (m === "gemini-3.5-flash-lite") return "Gemini 3.5 Flash-Lite";
  if (m === "gemini-3.8-flash") return "Gemini 3.8 Flash";
  if (m === "gemini-3.1-flash-lite") return "Gemini 3.1 Flash-Lite";
  if (m === "gemini-3.1-pro-preview") return "Gemini 3.1 Pro";
  return m;
}

function AIChat({ data, patient, updatePatient }) {
  const [input, setInput] = useState("");
  const [sending, setSending] = useState(false);
  const [streamingReply, setStreamingReply] = useState("");
  const [lastError, setLastError] = useState(null);
  const [failedPrompt, setFailedPrompt] = useState("");
  const [aiStatus, setAiStatus] = useState({ checked: false, aiConfigured: null, aiModel: null, consentGranted: true });
  const messages = patient.aiMessages || [];
  const suggestions = [
    "What medicines do I need to take today?",
    "How has my blood pressure changed over the last 7 days?",
    "Am I maintaining my hydration goal?",
    "Summarize my recent health trends",
    "When is my next doctor appointment?",
    "Which medications have I missed recently?",
  ];
  const [connectedDoctors, setConnectedDoctors] = useState(() => getConnectedDoctors(patient));
  useEffect(() => {
    setConnectedDoctors(getConnectedDoctors(patient));
    if (!isConnected()) return;
    let active = true;
    fetchSharedDoctors()
      .then((res) => { if (active && Array.isArray(res?.doctors)) setConnectedDoctors(res.doctors.map(normalizeConnectedDoctor)); })
      .catch(() => {});
    return () => { active = false; };
  }, [patient]);

  useEffect(() => {
    let active = true;
    (async () => {
      const health = await checkServerHealth();
      let consentGranted = true;
      if (isConnected()) {
        try {
          const priv = await getPrivacySummary();
          const latestAiConsent = (priv?.consents || []).find((c) => c.consent_type === "ai_insights");
          if (latestAiConsent && latestAiConsent.granted === 0) consentGranted = false;
        } catch {}
      }
      if (active) {
        setAiStatus({
          checked: true,
          aiConfigured: health ? Boolean(health.aiConfigured) : null,
          aiModel: health?.aiModel || null,
          consentGranted,
        });
      }
    })();
    return () => { active = false; };
  }, []);

  const send = async (text, { isRetry = false } = {}) => {
    const cleanText = String(text || "").trim();
    if (!cleanText || sending) return;
    setSending(true);
    setStreamingReply("");
    setLastError(null);
    setFailedPrompt("");

    const userMsg = { role: "user", content: cleanText, timestamp: nowTimeLabel() };
    const nextMessages = isRetry ? messages : [...messages, userMsg];
    if (!isRetry) {
      await updatePatient(patient.id, (p) => ({ ...p, aiMessages: nextMessages }));
      setInput("");
    }

    try {
      const reply = await askAI({
        messages: nextMessages.map((m) => ({ role: m.role, content: m.content })),
        patientContext: buildAIContext(patient, connectedDoctors),
        stream: true,
        onChunk: (partial) => setStreamingReply(partial),
      });
      const finalText = reply || "I couldn't generate a response just now. Please try again.";
      setStreamingReply("");
      await updatePatient(patient.id, (p) => ({
        ...p,
        aiMessages: [...nextMessages, { role: "assistant", content: finalText, timestamp: nowTimeLabel() }],
      }));
    } catch (e) {
      setStreamingReply("");
      setFailedPrompt(cleanText);
      const errMsg =
        e.code === "NOT_SIGNED_IN"
          ? "Please sign in with a MediSense account to ask the AI Health Assistant."
          : e.code === "CONSENT_REVOKED"
            ? "AI Insights consent is paused in your Privacy Center. Re-enable 'AI Insights Context' to chat with MediSense AI."
            : e.code === "AI_NOT_CONFIGURED"
              ? "Gemini AI requires GEMINI_API_KEY configured in server environment variables (server/.env or Vercel Project Settings)."
              : e.code === "AI_TIMEOUT"
                ? "The AI service took too long to respond. Click Retry below to try again."
                : e.code === "AI_RATE_LIMITED"
                  ? "Too many AI requests in a short window. Please wait a moment and click Retry."
                  : e.message || "Unable to reach the MediSense AI service right now. Check server status and retry.";
      setLastError({ code: e.code || "AI_ERROR", message: errMsg });
      toast(errMsg, e.code === "AI_NOT_CONFIGURED" ? "warning" : "error", { groupKey: "ai-chat-error" });
    } finally {
      setSending(false);
    }
  };

  const clearChat = async () => {
    setLastError(null);
    setFailedPrompt("");
    await updatePatient(patient.id, (p) => ({ ...p, aiMessages: [] }));
    toast("Conversation cleared", "info");
  };

  const statusPill = !aiStatus.consentGranted
    ? { label: "AI Consent Paused", bg: COLORS.warningSoft, fg: COLORS.amber }
    : !isConnected() && aiStatus.aiConfigured === null
      ? { label: "Serverless / Local Session", bg: COLORS.surface2, fg: COLORS.inkSoft }
      : aiStatus.aiConfigured === false
        ? { label: "GEMINI_API_KEY Missing on Server", bg: COLORS.warningSoft, fg: COLORS.amber }
        : { label: `${formatGeminiModelLabel(aiStatus.aiModel)} · Context Grounded`, bg: COLORS.mint, fg: COLORS.primaryDark };

  return (
    <Card className="p-4 sm:p-5">
      <div className="flex items-center justify-between flex-wrap mb-3 gap-2">
        <div className="flex items-center gap-2 flex-wrap">
          <span className="inline-flex items-center gap-1.5 text-[11.5px] font-semibold px-2.5 py-1 rounded-full" style={{ background: statusPill.bg, color: statusPill.fg }}>
            <Sparkles size={12} /> {statusPill.label}
          </span>
          <span className="text-[12px]" style={{ color: COLORS.inkSoft }}>
            Educational observations only — not medical advice
          </span>
        </div>
        {messages.length > 0 && (
          <ConfirmButton onConfirm={clearChat} icon={Trash2} label="Clear conversation" confirmLabel="Clear" variant="text" />
        )}
      </div>

      {!aiStatus.consentGranted && (
        <div className="mb-3 p-3 rounded-[14px] text-[12.5px] flex items-start gap-2" style={{ background: COLORS.warningSoft, color: COLORS.amber }}>
          <ShieldCheck size={15} className="flex-shrink-0 mt-0.5" />
          <span>AI Insights data processing consent is currently revoked. Re-enable <strong>AI Insights Context</strong> under <strong>Privacy & Data</strong> to resume assistant queries.</span>
        </div>
      )}

      {aiStatus.aiConfigured === false && (
        <div className="mb-3 p-3 rounded-[14px] text-[12.5px] flex items-start gap-2" style={{ background: COLORS.warningSoft, color: COLORS.amber }}>
          <AlertTriangle size={15} className="flex-shrink-0 mt-0.5" />
          <span>Backend AI is waiting for <code>GEMINI_API_KEY</code> in server environment configuration (never set keys in <code>VITE_*</code> variables).</span>
        </div>
      )}

      <div className="min-h-[260px] max-h-[420px] overflow-y-auto space-y-3 mb-4 pr-1">
        {messages.length === 0 && (
          <EmptyState
            icon={MessageCircle}
            title="Ask MediSense AI"
            body="Ask about your medication schedule, blood pressure, hydration goal, labs, or upcoming appointments."
          />
        )}
        {messages.map((m, i) => (
          <div key={i} className={`flex flex-col ${m.role === "user" ? "items-end" : "items-start"}`}>
            <div
              className="max-w-[90%] sm:max-w-[82%] px-3.5 py-2.5 rounded-[18px] text-[13.5px] sm:text-[14px] leading-relaxed whitespace-pre-wrap break-words"
              style={
                m.role === "user"
                  ? { background: COLORS.primary, color: "white" }
                  : { background: COLORS.mint, color: COLORS.ink }
              }
            >
              {m.content}
            </div>
            <div className="text-[10.5px] mt-1 px-1" style={{ color: COLORS.inkFaint }}>
              {m.role === "user" ? "You" : "MediSense AI · Informational"}
              {m.timestamp ? ` · ${m.timestamp}` : ""}
            </div>
          </div>
        ))}
        {streamingReply && (
          <div className="flex flex-col items-start">
            <div className="max-w-[90%] sm:max-w-[82%] px-3.5 py-2.5 rounded-[18px] text-[13.5px] sm:text-[14px] leading-relaxed whitespace-pre-wrap" style={{ background: COLORS.mint, color: COLORS.ink }}>
              {streamingReply}
            </div>
            <div className="text-[10.5px] mt-1 px-1" style={{ color: COLORS.inkFaint }}>Streaming response…</div>
          </div>
        )}
        {sending && !streamingReply && (
          <div className="inline-flex items-center gap-2 px-3 py-2 rounded-[14px] text-[12.5px]" style={{ background: COLORS.surface2, color: COLORS.inkSoft }}>
            <span className="w-2 h-2 rounded-full animate-pulse" style={{ background: COLORS.primary }} />
            Reviewing your MediSense records…
          </div>
        )}
      </div>

      {lastError && (
        <div className="mb-3 p-3 rounded-[14px] flex items-center justify-between gap-3 flex-wrap text-[12.5px]" style={{ background: COLORS.dangerSoft, color: COLORS.coral }}>
          <div className="flex items-start gap-2 min-w-0 flex-1">
            <AlertTriangle size={15} className="flex-shrink-0 mt-0.5" />
            <span>{lastError.message}</span>
          </div>
          {failedPrompt && (
            <button
              type="button"
              onClick={() => send(failedPrompt, { isRetry: true })}
              disabled={sending}
              className="inline-flex items-center gap-1 px-3 py-1.5 rounded-[10px] font-semibold text-white flex-shrink-0"
              style={{ background: COLORS.coral }}
            >
              <RotateCcw size={12} /> Retry
            </button>
          )}
        </div>
      )}

      <div className="flex flex-wrap gap-1.5 sm:gap-2 mb-3">
        {suggestions.map((s) => (
          <button
            key={s}
            type="button"
            disabled={sending}
            onClick={() => send(s)}
            className="text-[12px] px-3 py-1.5 rounded-full border text-left hover:bg-black/5 transition-colors disabled:opacity-50"
            style={{ borderColor: COLORS.hair, color: COLORS.inkSoft }}
          >
            {s}
          </button>
        ))}
      </div>

      <form
        onSubmit={(e) => {
          e.preventDefault();
          send(input);
        }}
        className="flex items-center gap-2"
      >
        <input
          value={input}
          onChange={(e) => setInput(e.target.value)}
          placeholder="Ask about your medications, vitals, hydration, or labs…"
          aria-label="Ask MediSense AI"
          className="flex-1 min-w-0 px-3.5 py-2.5 rounded-[14px] border text-[14px] outline-none bg-transparent focus:ring-2"
          style={{ borderColor: COLORS.hair, "--tw-ring-color": COLORS.primary }}
        />
        <button
          type="submit"
          disabled={sending || !input.trim()}
          className="text-[13.5px] font-medium px-4 py-2.5 rounded-[12px] text-white disabled:opacity-40 flex-shrink-0"
          style={{ background: COLORS.primary }}
        >
          {sending ? "Sending…" : "Send"}
        </button>
      </form>
      <p className="text-[11.5px] mt-3 leading-snug" style={{ color: COLORS.inkFaint }}>
        Important: MediSense AI is for health education and record summaries only — never a diagnosis. If you experience chest pain, trouble breathing, or acute severe symptoms, seek immediate emergency medical care.
      </p>
    </Card>
  );
}

function InsightCards({ patient }) {
  const insights = generateInsights(patient);
  if (insights.length === 0) return <Card className="p-5"><EmptyState icon={Sparkles} title="Not enough data yet" body="Keep logging medications and readings to unlock insights." /></Card>;
  return (
    <div className="space-y-3">
      {insights.map((ins) => (
        <Card key={ins.id} className="p-4 flex items-start gap-3">
          <span className="w-7 h-7 rounded-full flex items-center justify-center flex-shrink-0" style={{ background: ins.type === "recommendation" ? COLORS.warningSoft : COLORS.lavenderSoft }}>
            {ins.type === "recommendation" ? <TrendingUp size={14} color={COLORS.amber} /> : <Sparkles size={14} color={COLORS.lavender} />}
          </span>
          <div>
            <span className="text-[14px]">{ins.text}</span>
            <div className="text-[11px] mt-1 font-medium uppercase tracking-wide" style={{ color: COLORS.inkFaint }}>{ins.type === "recommendation" ? "Recommendation" : "Data observation"}</div>
          </div>
        </Card>
      ))}
    </div>
  );
}

function Notifications({ patient, updatePatient }) {
  const markRead = async (id) => { await updatePatient(patient.id, (p) => ({ ...p, notifications: p.notifications.map((n) => (n.id === id ? { ...n, read: true } : n)) })); };
  const markAllRead = async () => { await updatePatient(patient.id, (p) => ({ ...p, notifications: p.notifications.map((n) => ({ ...n, read: true })) })); toast("All notifications marked as read"); };
  const sorted = [...(patient.notifications || [])].sort((a, b) => (a.date < b.date ? 1 : -1));

  return (
    <div>
      <div className="flex items-center justify-between mb-4">
        <p className="text-[13px]" style={{ color: COLORS.inkSoft }}>Missed doses, adherence changes, and appointment reminders.</p>
        <button onClick={markAllRead} className="text-[13px] font-medium flex-shrink-0" style={{ color: COLORS.primary }}>Mark all as read</button>
      </div>
      <Card>
        {sorted.length === 0 ? <EmptyState icon={Bell} title="No notifications" body="You're all caught up." /> : sorted.map((n, i) => (
          <div key={n.id} onClick={() => markRead(n.id)} className="flex items-start gap-3 px-5 py-4 cursor-pointer" style={{ borderTop: i ? `1px solid ${COLORS.hair}` : "none", background: n.read ? "transparent" : COLORS.mint }}>
            <SeverityDot severity={n.severity} />
            <div className="flex-1">
              <div className="text-[13.5px]" style={{ fontWeight: n.read ? 400 : 600 }}>{n.message}</div>
              <div className="text-[12px] mt-0.5" style={{ color: COLORS.inkSoft }}>{fmtDate(n.date)} · {n.category || "medication"}</div>
            </div>
          </div>
        ))}
      </Card>
    </div>
  );
}

function buildReportHtml({ patient, doctor, doctors, range, sections, stats, trends, aiSummary }) {
  const connectedClinicians = Array.isArray(doctors) ? doctors.filter(Boolean) : doctor ? [doctor] : [];
  const esc = (s) => String(s ?? "").replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]));
  const rows = (items) => items.map((r) => `<tr>${r.map((c) => `<td>${esc(c)}</td>`).join("")}</tr>`).join("");
  let body = "";

  if (aiSummary) {
    body += `<h2>AI Health Summary (Informational)</h2><p style="white-space: pre-wrap;">${esc(aiSummary)}</p>`;
  }

  if (sections.has("Medications")) {
    body += `<h2>Medications</h2><table><thead><tr><th>Name</th><th>Dosage</th><th>Frequency</th><th>Status</th></tr></thead><tbody>${rows(patient.medications.map((m) => [m.name, `${m.dosage}${m.unit}`, m.frequency, m.active ? "Active" : "Paused"]))}</tbody></table>`;
  }
  if (sections.has("Adherence")) {
    body += `<h2>Adherence — last ${range} days</h2><table><tbody>${rows([
      ["Scheduled doses", stats.total], ["Taken", stats.taken], ["Late", stats.late], ["Missed", stats.missed], ["Adherence rate", `${stats.adherencePct}%`],
    ])}</tbody></table>`;
  }
  const trendRows = ["Heart Rate", "Blood Pressure", "Glucose", "Weight"].filter((l) => sections.has(l)).map((label) => {
    const t = trends.find((tr) => tr.label === label);
    return [label, t ? `${t.direction}${t.changePct ? ` (${t.changePct > 0 ? "+" : ""}${t.changePct}%)` : ""}` : "Not enough data"];
  });
  if (trendRows.length) body += `<h2>Health Trends</h2><table><tbody>${rows(trendRows)}</tbody></table>`;

  if (sections.has("Activity") && patient.activity?.length) {
    const totalSteps = patient.activity.slice(-range).reduce((a, d) => a + d.steps, 0);
    body += `<h2>Activity</h2><p>${totalSteps.toLocaleString()} total steps over the period.</p>`;
  }
  if (sections.has("Sleep") && patient.sleep?.length) {
    const recentSleep = patient.sleep.slice(-range);
    const avgH = (recentSleep.reduce((a, s) => a + s.durationMin, 0) / recentSleep.length / 60).toFixed(1);
    body += `<h2>Sleep</h2><p>Average ${avgH}h per night over the period.</p>`;
  }
  if (sections.has("Lab Results") && patient.records?.labResults?.length) {
    body += `<h2>Lab Results</h2><table><thead><tr><th>Test</th><th>Result</th><th>Reference Range</th><th>Date</th></tr></thead><tbody>${rows(patient.records.labResults.map((l) => [l.test, `${l.result} ${l.unit}`, l.referenceRange, l.date]))}</tbody></table>`;
  }
  if (sections.has("Medical Records") && (patient.records?.conditions?.length || patient.records?.allergies?.length)) {
    body += `<h2>Medical Records</h2>`;
    if (patient.records.conditions?.length) body += `<p><strong>Conditions:</strong> ${esc(patient.records.conditions.map((c) => `${c.name} (${c.status})`).join(", "))}</p>`;
    if (patient.records.allergies?.length) body += `<p><strong>Allergies:</strong> ${esc(patient.records.allergies.map((a) => `${a.allergen} (${a.severity})`).join(", "))}</p>`;
  }

  return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>MediSense Health Summary — ${esc(patient.name)}</title>
<style>
  * { box-sizing: border-box; }
  body { font-family: -apple-system, "Helvetica Neue", Arial, sans-serif; color: #1C1C1E; margin: 0; padding: 40px 48px; }
  .brand { font-size: 13px; font-weight: 700; color: #0D7377; letter-spacing: 0.02em; text-transform: uppercase; }
  h1 { font-size: 22px; margin: 4px 0 2px; }
  .meta { color: #6E6E73; font-size: 13px; margin-bottom: 24px; }
  h2 { font-size: 15px; margin: 22px 0 8px; padding-bottom: 6px; border-bottom: 1px solid #E5E5EA; }
  table { width: 100%; border-collapse: collapse; font-size: 13px; }
  td, th { text-align: left; padding: 6px 8px; border-bottom: 1px solid #F0F0F2; }
  th { color: #6E6E73; font-weight: 600; }
  p { font-size: 13.5px; line-height: 1.5; }
  .footer { margin-top: 32px; padding-top: 16px; border-top: 1px solid #E5E5EA; font-size: 11px; color: #9A9AA0; }
  @media print { body { padding: 24px; } }
</style></head><body>
  <div class="brand">MediSense</div>
  <h1>Health Summary — ${esc(patient.name)}</h1>
  <div class="meta">Reporting period: last ${range} days · Generated ${todayISO()}${connectedClinicians.length ? ` · Care team: ${esc(connectedClinicians.map((d) => `${d.name}${d.specialty ? `, ${d.specialty}` : ""}`).join("; "))}` : " · Care team: No doctor connected"}</div>
  ${body || "<p>No sections selected.</p>"}
  <div class="footer">MediSense health summary — informational only and does not constitute medical advice. Review with a qualified healthcare professional.</div>
</body></html>`;
}

const REPORT_SECTIONS = ["Medications", "Adherence", "Heart Rate", "Blood Pressure", "Glucose", "Weight", "Activity", "Sleep", "Lab Results", "Medical Records"];
const RANGE_OPTIONS = [{ value: 7, label: "7D" }, { value: 30, label: "30D" }, { value: 90, label: "3M" }];

export function Reports({ patient, doctor, doctors }) {
  const careClinicians = Array.isArray(doctors) ? doctors.filter(Boolean) : doctor ? [doctor] : [];
  const [range, setRange] = useState(30);
  const [sections, setSections] = useState(new Set(["Medications", "Adherence"]));
  const [aiSummary, setAiSummary] = useState("");
  const [summarizing, setSummarizing] = useState(false);
  const toggle = (s) => setSections((prev) => { const n = new Set(prev); n.has(s) ? n.delete(s) : n.add(s); return n; });

  const relevant = patient.logs.filter((l) => l.date >= addDays(todayISO(), -range) && l.status !== "Upcoming");
  const taken = relevant.filter((l) => l.status === "Taken").length;
  const late = relevant.filter((l) => l.status === "Late").length;
  const missed = relevant.filter((l) => l.status === "Missed").length;
  const total = relevant.length;
  const adherencePct = total ? Math.round(((taken + late) / total) * 100) : 0;
  const trends = healthTrendSummaries(patient);
  const stats = { total, taken, late, missed, adherencePct };

  const generateAiReportSummary = async () => {
    setSummarizing(true);
    try {
      const content = buildAIContext(patient, careClinicians);
      const res = await summarizeReport(`${patient.name} — ${range}-day Health Summary`, content);
      setAiSummary(res.summary || "");
      toast("AI summary generated");
    } catch (err) {
      toast(err.message || "AI summary unavailable");
    } finally {
      setSummarizing(false);
    }
  };

  const printReport = () => {
    const html = buildReportHtml({ patient, doctors: careClinicians, range, sections, stats, trends, aiSummary });
    const win = window.open("", "_blank");
    if (!win) { toast("Allow pop-ups to print or save this report as a PDF", "warning"); return; }
    win.document.write(html);
    win.document.close();
    win.onload = () => win.print();
    toast("Opening printable report — choose \"Save as PDF\" in the print dialog");
  };

  const download = () => {
    const lines = [`MediSense Health Summary`, `Patient: ${patient.name}`, `Reporting period: last ${range} days`, ``];
    if (aiSummary) lines.push(`AI Health Summary:`, aiSummary, ``);
    if (sections.has("Medications")) lines.push(`Medications:`, ...patient.medications.map((m) => `- ${m.name} ${m.dosage}${m.unit}, ${m.frequency}`), ``);
    if (sections.has("Adherence")) lines.push(`Adherence:`, `Total scheduled doses: ${total}`, `Taken: ${taken}`, `Late: ${late}`, `Missed: ${missed}`, `Adherence: ${adherencePct}%`, ``);
    ["Heart Rate", "Blood Pressure", "Glucose", "Weight"].forEach((label) => {
      if (!sections.has(label)) return;
      const t = trends.find((tr) => tr.label === label);
      lines.push(`${label}: ${t ? `${t.direction} (${t.changePct > 0 ? "+" : ""}${t.changePct}%)` : "not enough data"}`);
    });
    if (sections.has("Activity") && patient.activity?.length) {
      const totalSteps = patient.activity.slice(-range).reduce((a, d) => a + d.steps, 0);
      lines.push(``, `Activity: ${totalSteps.toLocaleString()} total steps over the period.`);
    }
    if (sections.has("Sleep") && patient.sleep?.length) {
      const avgH = (patient.sleep.slice(-range).reduce((a, s) => a + s.durationMin, 0) / patient.sleep.slice(-range).length / 60).toFixed(1);
      lines.push(`Sleep: average ${avgH}h per night over the period.`);
    }
    if (sections.has("Lab Results") && patient.records?.labResults?.length) {
      lines.push(``, `Lab Results:`, ...patient.records.labResults.map((l) => `- ${l.test}: ${l.result} ${l.unit} (ref ${l.referenceRange}), ${l.date}`));
    }
    if (sections.has("Medical Records") && patient.records?.conditions?.length) {
      lines.push(``, `Conditions:`, ...patient.records.conditions.map((c) => `- ${c.name} (${c.status})`));
    }
    lines.push(``, `MediSense health summary — informational only and does not constitute medical advice.`);
    const blob = new Blob([lines.join("\n")], { type: "text/plain" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url; a.download = `MediSense_Report_${todayISO()}.txt`; a.click();
    URL.revokeObjectURL(url);
    toast("Report downloaded");
  };

  return (
    <div>
      <p className="text-[13px] mb-4" style={{ color: COLORS.inkSoft }}>Select what to include, then generate a summary suitable for reviewing with a healthcare professional.</p>
      <div className="flex items-center justify-between flex-wrap gap-3 mb-4">
        <SegmentedControl options={RANGE_OPTIONS} value={range} onChange={setRange} />
      </div>
      <Card className="p-5 mb-4">
        <div className="text-[13px] font-semibold mb-3" style={{ color: COLORS.inkSoft }}>Include</div>
        <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
          {REPORT_SECTIONS.map((s) => (
            <label key={s} className="flex items-center gap-2 px-3 py-2 rounded-[12px]" style={{ background: COLORS.surface2 }}>
              <input type="checkbox" checked={sections.has(s)} onChange={() => toggle(s)} className="w-4 h-4" style={{ accentColor: COLORS.primary }} />
              <span className="text-[13px]">{s}</span>
            </label>
          ))}
        </div>
      </Card>
      <Card className="p-6">
        <div className="flex items-center justify-between flex-wrap gap-3">
          <div>
            <div className="font-semibold text-[17px]">{patient.name}</div>
            <div className="text-[13px]" style={{ color: COLORS.inkSoft }}>Reporting period: last {range} days</div>
          </div>
          <div className="flex items-center gap-2 flex-wrap">
            {isConnected() && (
              <button onClick={generateAiReportSummary} disabled={summarizing} className="inline-flex items-center gap-1.5 text-[13.5px] font-medium px-4 py-2.5 rounded-full" style={{ background: COLORS.mint, color: COLORS.primaryDark }}>
                <Sparkles size={15} /> {summarizing ? "Summarizing…" : "AI Summary"}
              </button>
            )}
            <button onClick={printReport} className="inline-flex items-center gap-1.5 text-[13.5px] font-medium px-4 py-2.5 rounded-full text-white" style={{ background: COLORS.primary }}><Printer size={15} /> Print / Save as PDF</button>
            <button onClick={download} className="inline-flex items-center gap-1.5 text-[13.5px] font-medium px-4 py-2.5 rounded-full border" style={{ borderColor: COLORS.hair, color: COLORS.primaryDark }}><Download size={15} /> Download as text</button>
          </div>
        </div>
        {aiSummary && (
          <div className="mt-5 p-4 rounded-[16px] text-[13.5px] whitespace-pre-wrap leading-relaxed" style={{ background: COLORS.surface2 }}>
            <div className="font-semibold mb-1.5 flex items-center gap-1.5" style={{ color: COLORS.primaryDark }}><Sparkles size={14} /> AI Health Summary</div>
            {aiSummary}
          </div>
        )}
        <div className="grid grid-cols-2 md:grid-cols-5 gap-3 mt-6">
          <StatTile label="Scheduled doses" value={total} />
          <StatTile label="Taken" value={taken} />
          <StatTile label="Late" value={late} />
          <StatTile label="Missed" value={missed} />
          <StatTile label="Adherence" value={`${adherencePct}%`} />
        </div>
        <div className="text-[12px] mt-5" style={{ color: COLORS.inkSoft }}>Informational health summary — discuss medical decisions with a qualified healthcare professional.</div>
      </Card>
    </div>
  );
}

export default function InsightsHub({ data, patient, updatePatient, initialSection, onConsumeParams }) {
  const [tab, setTab] = useState(initialSection === "reports" ? "reports" : "insights");
  const [connectedDoctors, setConnectedDoctors] = useState(() => getConnectedDoctors(patient));
  useEffect(() => {
    setConnectedDoctors(getConnectedDoctors(patient));
    if (!isConnected()) return;
    let active = true;
    fetchSharedDoctors()
      .then((res) => { if (active && Array.isArray(res?.doctors)) setConnectedDoctors(res.doctors.map(normalizeConnectedDoctor)); })
      .catch(() => {});
    return () => { active = false; };
  }, [patient]);
  React.useEffect(() => {
    if (initialSection) { setTab(initialSection); onConsumeParams?.(); }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialSection]);

  return (
    <div>
      <Heading size={26} className="mb-1">Health Insights & AI</Heading>
      <p className="text-[13px] mb-4" style={{ color: COLORS.inkSoft }}>Data observations and AI analysis. Not medical diagnoses — always consult your healthcare team for clinical care.</p>
      <div className="flex gap-2 mb-5 flex-wrap">
        {[
          { id: "insights", label: "Health Insights", icon: Sparkles },
          { id: "chat", label: "AI Health Assistant", icon: MessageCircle },
          { id: "notifications", label: "Notifications & Alerts", icon: Bell },
          { id: "reports", label: "Clinical Reports", icon: Download },
        ].map((t) => {
          const Icon = t.icon;
          const active = tab === t.id;
          return (
            <button
              key={t.id}
              onClick={() => setTab(t.id)}
              className="flex items-center gap-1.5 px-3.5 py-2 rounded-[10px] text-[13px] font-medium flex-shrink-0 transition-colors focus:outline-none focus:ring-2 focus:ring-offset-1"
              style={{
                background: active ? COLORS.primary : COLORS.surface2,
                color: active ? "white" : COLORS.inkSoft,
                "--tw-ring-color": COLORS.primary,
              }}
            >
              <Icon size={14} strokeWidth={2.2} />
              {t.label}
            </button>
          );
        })}
      </div>
      {tab === "insights" && <InsightCards patient={patient} />}
      {tab === "chat" && <AIChat data={data} patient={patient} updatePatient={updatePatient} />}
      {tab === "notifications" && <Notifications patient={patient} updatePatient={updatePatient} />}
      {tab === "reports" && <Reports patient={patient} doctors={connectedDoctors} />}
    </div>
  );
}
