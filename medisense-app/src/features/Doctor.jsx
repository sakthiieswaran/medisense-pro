import React, { useState, useMemo, useEffect } from "react";
import { Users, AlertTriangle, ChevronRight, ChevronLeft, Plus, Pencil, Trash2, CalendarDays, ShieldCheck, Lock, Sparkles, TrendingUp, FileText, CheckCircle2, Mail, Search, UserPlus, Clock, XCircle, Building2, Award } from "lucide-react";
import { COLORS, Card, MotionCard, Heading, EmptyState, StatTile, Field, Select, ConfirmButton, ThemeToggle, SegmentedControl, useTheme, TrendPill,
  fmtDate, to12h, todayISO, toast, uid,
} from "../shared.jsx";
import { computeAdherence, missedDaysCount } from "../data/seed.js";
import { checkInteraction, checkAllergyAlerts } from "../data/interactions.js";
import { VITAL_METRICS, metricSeries, seriesStats, healthTrendSummaries, generateInsights, CATEGORIES } from "../data/healthRecords.js";
import { MessageThread, unreadCount } from "./Messaging.jsx";
import { AccountSyncCard } from "./Profile.jsx";
import {
  fetchDoctorPatients,
  fetchDoctorPatientDetail,
  doctorPrescribeMedication,
  doctorUpdatePrescription,
  doctorDeletePrescription,
  fetchDoctorAppointments,
  updateAppointment,
  fetchDoctorProfile,
  updateDoctorProfile,
  fetchAvailability,
  createAvailabilitySlot,
  deleteAvailabilitySlot,
  isConnected,
  searchPatientsForInvite,
  sendDoctorInvitation,
  fetchDoctorInvitations,
  cancelDoctorInvitation,
} from "../apiStorage.js";

/* =========================================================================
   Doctor side — Patients · Availability · Profile
   Unchanged behavior from the original app, reorganized into this module.
   ========================================================================= */

const DOCTOR_SCOPE_LABELS = [
  { key: "medications", label: "Medications & Adherence" },
  { key: "vitals", label: "Vitals (BP, HR, SpO₂, Temp)" },
  { key: "glucose", label: "Blood Glucose" },
  { key: "activity", label: "Activity & Workouts" },
  { key: "sleep", label: "Sleep Tracking" },
  { key: "nutrition", label: "Nutrition & Hydration" },
  { key: "records", label: "Medical Records & Labs" },
];

const DOC_INVITE_STATUS_META = {
  pending: { label: "Pending", bg: COLORS.warningSoft, fg: COLORS.amber },
  accepted: { label: "Accepted", bg: COLORS.successSoft, fg: COLORS.success },
  declined: { label: "Declined", bg: COLORS.dangerSoft, fg: COLORS.coral },
  cancelled: { label: "Cancelled", bg: COLORS.surface2, fg: COLORS.inkSoft },
  expired: { label: "Expired", bg: COLORS.surface2, fg: COLORS.inkFaint },
  revoked: { label: "Revoked by patient", bg: COLORS.dangerSoft, fg: COLORS.coral },
};

function DoctorInviteWorkflow({ data, setData, onRefreshRoster }) {
  const connected = isConnected();
  const [query, setQuery] = useState("");
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState("");
  const [results, setResults] = useState(null);
  const [selectedCandidate, setSelectedCandidate] = useState(null);
  const [message, setMessage] = useState("");
  const [expiresInDays, setExpiresInDays] = useState(7);
  const [proposedPerms, setProposedPerms] = useState({
    medications: true,
    vitals: true,
    glucose: true,
    activity: false,
    sleep: false,
    nutrition: false,
    records: true,
  });
  const [sending, setSending] = useState(false);

  const [invitations, setInvitations] = useState([]);
  const [loadingInvites, setLoadingInvites] = useState(connected);
  const [invitesError, setInvitesError] = useState("");
  const [cancellingId, setCancellingId] = useState(null);

  const loadInvitations = async () => {
    if (!connected) {
      const docId = data?.doctor?.id || "doc1";
      const localList = (data?.doctorInvitations || []).filter(
        (inv) => !inv.doctorId || inv.doctorId === docId
      );
      setInvitations(localList);
      setInvitesError("");
      setLoadingInvites(false);
      return;
    }
    setLoadingInvites(true);
    setInvitesError("");
    try {
      const res = await fetchDoctorInvitations();
      setInvitations(Array.isArray(res?.invitations) ? res.invitations : []);
    } catch (err) {
      setInvitations([]);
      setInvitesError(err?.message || "Unable to load doctor invitations from server.");
    } finally {
      setLoadingInvites(false);
    }
  };

  useEffect(() => {
    loadInvitations();
  }, [connected, data?.doctorInvitations, data?.doctor?.id]);

  const handleSearch = async (e) => {
    e?.preventDefault();
    const q = query.trim();
    if (q.length < 3) {
      setSearchError("Enter an exact verified email address or patient reference ID.");
      return;
    }
    setSearching(true);
    setSearchError("");
    setSelectedCandidate(null);
    try {
      if (connected) {
        const res = await searchPatientsForInvite(q);
        setResults(Array.isArray(res?.results) ? res.results : []);
      } else {
        const docId = data?.doctor?.id || "doc1";
        const ql = q.toLowerCase();
        const matches = (data?.patients || [])
          .filter((p) => (p.email || "").toLowerCase() === ql || p.id === q)
          .map((p) => {
            const relActive = (p.careTeam || []).some(
              (m) => m.type === "doctor" && m.doctorId === docId && (!m.status || m.status === "accepted" || m.status === "active")
            );
            const pend = (data?.doctorInvitations || []).find(
              (inv) => inv.patientId === p.id && inv.doctorId === docId && inv.status === "pending" && (!inv.expiresAt || inv.expiresAt >= todayISO())
            );
            return {
              patientRef: p.id,
              displayName: p.name,
              maskedEmail: p.email ? p.email.replace(/^(.{1,2})[^@]*(@.*)$/, "$1***$2") : "—",
              emailVerified: Boolean(p.email),
              relationshipStatus: relActive ? "accepted" : pend ? "pending" : "none",
              pendingInvitationExpiresAt: pend?.expiresAt || null,
            };
          });
        setResults(matches);
      }
    } catch (err) {
      setSearchError(err.message || "Search failed.");
      setResults([]);
    } finally {
      setSearching(false);
    }
  };

  const handleSendInvite = async () => {
    if (!selectedCandidate) return;
    if (!Object.values(proposedPerms).some(Boolean)) {
      toast("Select at least one proposed health scope.", "warning");
      return;
    }
    setSending(true);
    try {
      if (connected) {
        await sendDoctorInvitation({
          patientRef: selectedCandidate.patientRef,
          message: message.trim() || undefined,
          expiresInDays: Number(expiresInDays) || 7,
          proposedPermissions: proposedPerms,
        });
        await loadInvitations();
      } else {
        const doc = data?.doctor || { id: "doc1", name: "Clinician", specialty: "General Medicine" };
        const newInv = {
          id: uid(),
          patientId: selectedCandidate.patientRef,
          patientName: selectedCandidate.displayName,
          patientEmail: selectedCandidate.maskedEmail,
          doctorId: doc.id,
          doctorName: doc.name,
          specialty: doc.specialty,
          clinic: doc.clinic || "",
          credentials: doc.credentials || "",
          verified: Boolean(doc.verified),
          status: "pending",
          message: message.trim(),
          proposedPermissions: proposedPerms,
          createdAt: todayISO(),
          expiresAt: new Date(Date.now() + (Number(expiresInDays) || 7) * 86400000).toISOString().slice(0, 10),
          respondedAt: null,
          isDemo: false,
        };
        await setData({
          ...data,
          doctorInvitations: [newInv, ...(data?.doctorInvitations || [])],
        });
      }
      toast(`Invitation sent to ${selectedCandidate.displayName}`, "success");
      setSelectedCandidate(null);
      setMessage("");
      setQuery("");
      setResults(null);
    } catch (err) {
      toast(err.message || "Could not send invitation.", "warning");
    } finally {
      setSending(false);
    }
  };

  const handleCancel = async (inv) => {
    setCancellingId(inv.id);
    try {
      if (connected) {
        await cancelDoctorInvitation(inv.id);
        await loadInvitations();
      } else {
        const nextList = (data?.doctorInvitations || []).map((x) =>
          x.id === inv.id ? { ...x, status: "cancelled", cancelledAt: todayISO() } : x
        );
        await setData({ ...data, doctorInvitations: nextList });
      }
      onRefreshRoster?.();
      toast("Invitation cancelled", "info");
    } catch (err) {
      toast(err.message || "Could not cancel invitation.", "warning");
    } finally {
      setCancellingId(null);
    }
  };

  const effectiveStatus = (inv) =>
    inv.status === "pending" && inv.expiresAt && String(inv.expiresAt).slice(0, 10) < todayISO()
      ? "expired"
      : inv.status;

  const pending = invitations.filter((inv) => effectiveStatus(inv) === "pending");
  const history = invitations.filter((inv) => effectiveStatus(inv) !== "pending");

  return (
    <div className="space-y-6">
      <Card className="p-5 space-y-4">
        <div>
          <div className="font-semibold text-[16px] flex items-center gap-2">
            <UserPlus size={17} color={COLORS.primary} /> Send Patient Connection Invitation
          </div>
          <p className="text-[12.5px] mt-1" style={{ color: COLORS.inkSoft }}>
            Search by exact verified patient email or reference ID. Patients must explicitly accept your invitation and choose permitted categories before clinical records become visible.
          </p>
        </div>

        <form onSubmit={handleSearch} className="flex flex-wrap gap-2.5">
          <div className="flex-1 min-w-[220px]">
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Patient email (e.g. elena@medisense.demo) or ID"
              className="w-full px-3.5 py-2.5 rounded-[12px] border text-[13.5px] outline-none"
              style={{ borderColor: COLORS.hair, background: COLORS.card, color: COLORS.ink }}
            />
          </div>
          <button
            type="submit"
            disabled={searching}
            className="inline-flex items-center gap-1.5 text-[13px] font-semibold px-4 py-2.5 rounded-[12px] text-white disabled:opacity-50"
            style={{ background: COLORS.primary }}
          >
            <Search size={14} /> {searching ? "Searching…" : "Find patient"}
          </button>
        </form>

        {searchError && (
          <div className="text-[12.5px]" style={{ color: COLORS.coral }}>{searchError}</div>
        )}

        {results !== null && (
          <div className="space-y-2.5">
            {results.length === 0 ? (
              <div className="text-[13px] p-3.5 rounded-[12px]" style={{ background: COLORS.surface2, color: COLORS.inkSoft }}>
                No matching patient account found for that exact identifier.
              </div>
            ) : (
              results.map((cand) => {
                const blocked = cand.relationshipStatus === "accepted" || cand.relationshipStatus === "active" || cand.relationshipStatus === "pending";
                const isSelected = selectedCandidate?.patientRef === cand.patientRef;
                return (
                  <div
                    key={cand.patientRef}
                    className="p-3.5 rounded-[12px] border flex flex-wrap items-center justify-between gap-3"
                    style={{ borderColor: isSelected ? COLORS.primary : COLORS.hair, background: isSelected ? COLORS.primarySoft : COLORS.surface2 }}
                  >
                    <div>
                      <div className="font-semibold text-[14px] flex flex-wrap items-center gap-2">
                        <span>{cand.displayName}</span>
                        {cand.emailVerified && (
                          <span className="text-[11px] font-medium px-2 py-0.5 rounded-full" style={{ background: COLORS.successSoft, color: COLORS.success }}>
                            Verified identifier
                          </span>
                        )}
                      </div>
                      <div className="text-[12px] mt-0.5" style={{ color: COLORS.inkSoft }}>
                        {cand.maskedEmail}
                        {cand.relationshipStatus === "accepted" || cand.relationshipStatus === "active"
                          ? " · Already connected"
                          : cand.relationshipStatus === "pending"
                          ? ` · Pending invitation until ${String(cand.pendingInvitationExpiresAt || "").slice(0, 10)}`
                          : " · Eligible to invite"}
                      </div>
                    </div>
                    {!blocked && (
                      <button
                        type="button"
                        onClick={() => setSelectedCandidate(isSelected ? null : cand)}
                        className="text-[12.5px] font-semibold px-3.5 py-1.5 rounded-[10px] text-white"
                        style={{ background: COLORS.primary }}
                      >
                        {isSelected ? "Selected" : "Prepare invitation"}
                      </button>
                    )}
                  </div>
                );
              })
            )}
          </div>
        )}

        {selectedCandidate && (
          <div className="p-4 rounded-[14px] border space-y-3" style={{ borderColor: COLORS.primary, background: COLORS.card }}>
            <div className="text-[13.5px] font-semibold">
              Compose invitation for {selectedCandidate.displayName} ({selectedCandidate.maskedEmail})
            </div>
            <div>
              <label className="block text-[12px] font-medium mb-1" style={{ color: COLORS.inkSoft }}>Optional personal message</label>
              <textarea
                rows={2}
                maxLength={500}
                value={message}
                onChange={(e) => setMessage(e.target.value)}
                placeholder="Explain why you are requesting access (e.g. follow-up lab review)..."
                className="w-full px-3 py-2 rounded-[10px] border text-[13px] outline-none"
                style={{ borderColor: COLORS.hair, background: COLORS.surface2, color: COLORS.ink }}
              />
            </div>
            <div className="grid sm:grid-cols-2 gap-3">
              <div>
                <label className="block text-[12px] font-medium mb-1" style={{ color: COLORS.inkSoft }}>Invitation validity</label>
                <select
                  value={expiresInDays}
                  onChange={(e) => setExpiresInDays(Number(e.target.value))}
                  className="w-full px-3 py-2 rounded-[10px] border text-[13px]"
                  style={{ borderColor: COLORS.hair, background: COLORS.card, color: COLORS.ink }}
                >
                  <option value={3}>3 days</option>
                  <option value={7}>7 days (Recommended)</option>
                  <option value={14}>14 days</option>
                  <option value={30}>30 days</option>
                </select>
              </div>
            </div>
            <div>
              <div className="text-[12px] font-medium mb-1.5" style={{ color: COLORS.inkSoft }}>
                Proposed data scopes (patient can customize before accepting)
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
                {DOCTOR_SCOPE_LABELS.map((sc) => (
                  <label key={sc.key} className="flex items-center gap-2 text-[12.5px] cursor-pointer">
                    <input
                      type="checkbox"
                      checked={Boolean(proposedPerms[sc.key])}
                      onChange={() => setProposedPerms((p) => ({ ...p, [sc.key]: !p[sc.key] }))}
                      className="rounded accent-teal-600"
                    />
                    <span>{sc.label}</span>
                  </label>
                ))}
              </div>
            </div>
            <div className="flex flex-wrap gap-2 pt-1">
              <button
                type="button"
                disabled={sending}
                onClick={handleSendInvite}
                className="text-[13px] font-semibold px-4 py-2 rounded-[10px] text-white disabled:opacity-50"
                style={{ background: COLORS.primary }}
              >
                {sending ? "Sending…" : "Send invitation"}
              </button>
              <button
                type="button"
                onClick={() => setSelectedCandidate(null)}
                className="text-[13px] font-medium px-3 py-2 rounded-[10px] border"
                style={{ borderColor: COLORS.hair, color: COLORS.inkSoft }}
              >
                Cancel
              </button>
            </div>
          </div>
        )}
      </Card>

      <div>
        <div className="font-semibold text-[15px] mb-2.5">Pending invitations ({pending.length})</div>
        {loadingInvites ? (
          <Card className="p-4 text-[13px]" style={{ color: COLORS.inkSoft }}>Loading invitations…</Card>
        ) : invitesError ? (
          <Card className="p-4 flex flex-wrap items-center justify-between gap-3">
            <div>
              <div className="font-semibold text-[13.5px]" style={{ color: COLORS.coral }}>Unable to load invitations</div>
              <div className="text-[12.5px]" style={{ color: COLORS.inkSoft }}>{invitesError}</div>
            </div>
            <button
              type="button"
              onClick={loadInvitations}
              className="text-[12.5px] font-semibold px-3 py-1.5 rounded-[10px] text-white"
              style={{ background: COLORS.primary }}
            >
              Retry
            </button>
          </Card>
        ) : pending.length === 0 ? (
          <EmptyState icon={Mail} title="No pending invitations" body="Invitations awaiting patient review will appear here with expiration dates." />
        ) : (
          <div className="space-y-2.5">
            {pending.map((inv) => (
              <Card key={inv.id} className="p-4 flex flex-wrap items-center justify-between gap-3">
                <div>
                  <div className="font-medium text-[14.5px] flex flex-wrap items-center gap-2">
                    <span>{inv.patientName}</span>
                    <span className="text-[11px] font-medium px-2 py-0.5 rounded-full" style={{ background: COLORS.warningSoft, color: COLORS.amber }}>
                      Pending
                    </span>
                  </div>
                  <div className="text-[12px] mt-0.5" style={{ color: COLORS.inkSoft }}>
                    {inv.patientEmail} · Sent {String(inv.createdAt || "").slice(0, 10) || "—"} · Expires {String(inv.expiresAt || "").slice(0, 10) || "—"}
                  </div>
                  {inv.message && (
                    <div className="text-[12px] mt-1 italic" style={{ color: COLORS.inkSoft }}>&ldquo;{inv.message}&rdquo;</div>
                  )}
                </div>
                <ConfirmButton
                  onConfirm={() => handleCancel(inv)}
                  label={cancellingId === inv.id ? "Cancelling…" : "Cancel invitation"}
                  confirmLabel="Confirm cancel"
                  variant="text"
                />
              </Card>
            ))}
          </div>
        )}
      </div>

      {history.length > 0 && (
        <div>
          <div className="font-semibold text-[15px] mb-2.5">Invitation & consent history ({history.length})</div>
          <div className="space-y-2">
            {history.map((inv) => {
              const st = effectiveStatus(inv);
              const meta = DOC_INVITE_STATUS_META[st] || DOC_INVITE_STATUS_META.expired;
              return (
                <Card key={inv.id} className="p-4 flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <div className="text-[14px] font-medium">{inv.patientName}</div>
                    <div className="text-[12px]" style={{ color: COLORS.inkSoft }}>
                      {inv.patientEmail} · Sent {String(inv.createdAt || "").slice(0, 10) || "—"}
                      {inv.respondedAt ? ` · Responded ${String(inv.respondedAt).slice(0, 10)}` : ""}
                      {inv.revokedAt ? ` · Revoked ${String(inv.revokedAt).slice(0, 10)}` : ""}
                      {inv.cancelledAt ? ` · Cancelled ${String(inv.cancelledAt).slice(0, 10)}` : ""}
                      {st === "expired" && inv.expiresAt ? ` · Expired ${String(inv.expiresAt).slice(0, 10)}` : ""}
                    </div>
                  </div>
                  <span className="text-[11.5px] font-medium px-2.5 py-0.5 rounded-full" style={{ background: meta.bg, color: meta.fg }}>
                    {meta.label}
                  </span>
                </Card>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}

export function DoctorPatientsList({ data, setData, onSelect }) {
  const [tab, setTab] = useState("patients");
  const [search, setSearch] = useState("");
  const [sortBy, setSortBy] = useState("attention");
  const [serverPatients, setServerPatients] = useState(null);
  const [rosterError, setRosterError] = useState("");
  const [loading, setLoading] = useState(false);

  const loadPatients = () => {
    if (!isConnected()) return;
    setLoading(true);
    setRosterError("");
    fetchDoctorPatients()
      .then((res) => {
        if (Array.isArray(res?.patients)) {
          const mapped = res.patients.map((sp) => ({
            id: sp.patientUserId || sp.relationshipId,
            patientUserId: sp.patientUserId,
            name: sp.patientName || "Patient",
            age: sp.data?.age || "—",
            conditions: sp.conditions || sp.data?.conditions || "Under clinical care",
            medications: sp.data?.medications || [],
            logs: sp.data?.logs || [],
            healthRecords: sp.data?.healthRecords || [],
            messages: sp.data?.messages || [],
            notifications: sp.data?.notifications || [],
            nextVisit: sp.data?.nextVisit || null,
            appointmentHistory: sp.data?.appointmentHistory || [],
            records: sp.data?.records || {},
            allergies: sp.data?.allergies || "",
            healthShares: [
              {
                doctorId: data?.doctor?.id || "self",
                categories: sp.permissions || {},
                ongoing: true,
              },
            ],
          }));
          setServerPatients(mapped);
        }
      })
      .catch((err) => {
        setServerPatients([]);
        setRosterError(err?.message || "Unable to connect to MediSense server to load patients.");
      })
      .finally(() => setLoading(false));
  };

  useEffect(() => {
    loadPatients();
  }, [data?.doctor?.id]);

  const offlineConsentedPatients = useMemo(() => {
    const docId = data?.doctor?.id || "doc1";
    return (data?.patients || []).filter((p) => {
      const hasAcceptedTeam = (p.careTeam || []).some(
        (m) => m.type === "doctor" && m.doctorId === docId && (!m.status || m.status === "accepted" || m.status === "active")
      );
      const hasAcceptedShare = (p.healthShares || []).some(
        (s) => s.granteeType === "doctor" && s.doctorId === docId && (!s.status || s.status === "accepted" || s.status === "active")
      );
      return hasAcceptedTeam || hasAcceptedShare;
    });
  }, [data?.patients, data?.doctor?.id]);

  const patientList = isConnected() ? (serverPatients || []) : offlineConsentedPatients;

  const visible = useMemo(() => {
    let list = patientList.filter((p) => p.name.toLowerCase().includes(search.toLowerCase()) || (p.conditions || "").toLowerCase().includes(search.toLowerCase()));
    if (sortBy === "attention") list = [...list].sort((a, b) => computeAdherence(a.logs, 7) - computeAdherence(b.logs, 7));
    else if (sortBy === "name") list = [...list].sort((a, b) => a.name.localeCompare(b.name));
    else if (sortBy === "visit") list = [...list].sort((a, b) => {
      if (!a.nextVisit && !b.nextVisit) return 0;
      if (!a.nextVisit) return 1;
      if (!b.nextVisit) return -1;
      return (a.nextVisit.date + a.nextVisit.time).localeCompare(b.nextVisit.date + b.nextVisit.time);
    });
    return list;
  }, [patientList, search, sortBy]);

  return (
    <div>
      <Heading size={26} className="mb-1">Doctor Portal</Heading>
      <p className="text-[14px] mb-4" style={{ color: COLORS.inkSoft }}>
        {patientList.length} accepted patient{patientList.length === 1 ? "" : "s"} under your care. {loading && <span className="text-[12px] text-primary">Refreshing from clinic server…</span>}
      </p>

      <div className="flex gap-1.5 overflow-x-auto pb-2 mb-5">
        <button
          type="button"
          onClick={() => setTab("patients")}
          className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-[10px] text-[13px] font-medium flex-shrink-0"
          style={{ background: tab === "patients" ? COLORS.primary : COLORS.surface2, color: tab === "patients" ? "white" : COLORS.inkSoft }}
        >
          <Users size={14} /> Accepted Patients ({patientList.length})
        </button>
        <button
          type="button"
          onClick={() => setTab("invitations")}
          className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-[10px] text-[13px] font-medium flex-shrink-0"
          style={{ background: tab === "invitations" ? COLORS.primary : COLORS.surface2, color: tab === "invitations" ? "white" : COLORS.inkSoft }}
        >
          <UserPlus size={14} /> Invite Patient & History
        </button>
      </div>

      {tab === "invitations" ? (
        <DoctorInviteWorkflow data={data} setData={setData} onRefreshRoster={loadPatients} />
      ) : (
        <>
          <div className="flex flex-wrap gap-3 mb-5">
            <input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search by name or condition…"
              className="w-full sm:w-auto sm:flex-1 sm:min-w-[200px] px-3 py-2.5 rounded-[14px] text-[13.5px] border outline-none focus:ring-2 focus:ring-offset-1"
              style={{ borderColor: COLORS.hair, "--tw-ring-color": COLORS.primary }} />
            <select value={sortBy} onChange={(e) => setSortBy(e.target.value)}
              className="w-full sm:w-auto px-3 py-2.5 rounded-[14px] text-[13.5px] border outline-none focus:ring-2 focus:ring-offset-1"
              style={{ borderColor: COLORS.hair, "--tw-ring-color": COLORS.primary }}>
              <option value="attention">Sort: Needs attention first</option>
              <option value="name">Sort: Name (A–Z)</option>
              <option value="visit">Sort: Next visit</option>
            </select>
          </div>

          {rosterError && (
            <Card className="p-5 mb-4 flex flex-wrap items-center justify-between gap-3">
              <div>
                <div className="font-semibold text-[14.5px]" style={{ color: COLORS.coral }}>Failed to load patients</div>
                <div className="text-[12.5px] mt-0.5" style={{ color: COLORS.inkSoft }}>{rosterError}</div>
              </div>
              <button
                type="button"
                onClick={loadPatients}
                className="text-[12.5px] font-semibold px-3.5 py-2 rounded-[10px] text-white"
                style={{ background: COLORS.primary }}
              >
                Retry
              </button>
            </Card>
          )}

          {!rosterError && visible.length === 0 && (
            <Card className="p-6 text-center space-y-3">
              <EmptyState
                icon={Users}
                title={patientList.length === 0 ? "No accepted patients yet" : "No patients match"}
                body={patientList.length === 0 ? "Patients only appear here after they accept an invitation from you." : "Try a different search term."}
              />
              {patientList.length === 0 && (
                <button
                  type="button"
                  onClick={() => setTab("invitations")}
                  className="text-[13px] font-semibold px-4 py-2 rounded-[10px] text-white"
                  style={{ background: COLORS.primary }}
                >
                  Invite a patient
                </button>
              )}
            </Card>
          )}

          <div className="grid md:grid-cols-2 gap-4">
            {visible.map((p) => {
              const adherence = computeAdherence(p.logs, 7);
              const activeMeds = p.medications.filter((m) => m.active).length;
              const missedDays = missedDaysCount(p.logs, 30);
              const unreadMsgs = unreadCount(p.messages, "doctor");
              return (
                <MotionCard key={p.id} onClick={() => onSelect(p.id)} className="p-5">
                  <div className="flex items-start justify-between">
                    <div>
                      <div className="font-semibold text-[16px]">{p.name}</div>
                      <div className="text-[12.5px]" style={{ color: COLORS.inkSoft }}>Age {p.age} · {p.conditions}</div>
                    </div>
                    <div className="flex flex-col items-end gap-1">
                      {missedDays >= 3 && <span className="text-[11px] font-medium px-2 py-1 rounded-full inline-flex items-center gap-1" style={{ background: COLORS.dangerSoft, color: COLORS.coral }}><AlertTriangle size={11} /> Needs attention</span>}
                      {unreadMsgs > 0 && <span className="text-[11px] font-medium px-2 py-1 rounded-full" style={{ background: COLORS.infoSoft, color: COLORS.info }}>{unreadMsgs} new message{unreadMsgs > 1 ? "s" : ""}</span>}
                    </div>
                  </div>
                  <div className="grid grid-cols-3 gap-2 mt-4">
                    <div><div className="text-[11.5px]" style={{ color: COLORS.inkSoft }}>Adherence (7d)</div><div className="text-[16px] font-semibold" style={{ color: adherence < 75 ? COLORS.coral : COLORS.ink }}>{adherence}%</div></div>
                    <div><div className="text-[11.5px]" style={{ color: COLORS.inkSoft }}>Active meds</div><div className="text-[16px] font-semibold">{activeMeds}</div></div>
                    <div><div className="text-[11.5px]" style={{ color: COLORS.inkSoft }}>Next visit</div><div className="text-[13px] font-medium mt-0.5">{p.nextVisit ? fmtDate(p.nextVisit.date) : "—"}</div></div>
                  </div>
                  <button onClick={(e) => { e.stopPropagation(); onSelect(p.id); }}
                    className="w-full mt-4 text-[13px] font-medium px-3.5 py-2.5 rounded-full border inline-flex items-center justify-center gap-1.5 hover:bg-black/5 focus:outline-none focus:ring-2 focus:ring-offset-1"
                    style={{ borderColor: COLORS.hair, color: COLORS.primaryDark, "--tw-ring-color": COLORS.primary }}>
                    View patient <ChevronRight size={14} />
                  </button>
                </MotionCard>
              );
            })}
          </div>
        </>
      )}
    </div>
  );
}

function emptyMed() {
  return { name: "", genericName: "", dosage: "", unit: "mg", frequency: "Once daily", timesPerDay: 1, times: ["08:00"], startDate: todayISO(), endDate: "", instructions: "", withFood: true, notes: "", active: true };
}

function DoctorMedForm({ med, patient, onCancel, onSave }) {
  const [f, setF] = useState(med);
  const set = (k) => (e) => setF((x) => ({ ...x, [k]: e.target.value }));
  const setTimesPerDay = (n) => {
    n = Math.max(1, Math.min(4, n));
    const times = Array.from({ length: n }, (_, i) => f.times[i] || "08:00");
    setF((x) => ({ ...x, timesPerDay: n, times }));
  };
  const setTime = (i, v) => setF((x) => { const times = [...x.times]; times[i] = v; return { ...x, times }; });

  const safetyAlerts = useMemo(() => {
    const alerts = [];
    if (!f.name?.trim()) return alerts;
    const candidateName = f.name.trim();
    const candidateGeneric = f.genericName?.trim();
    const existingMeds = (patient?.medications || []).filter((m) => m.active && m.id !== f.id);
    for (const m of existingMeds) {
      const ix = checkInteraction(candidateName, m.name) || (candidateGeneric ? checkInteraction(candidateGeneric, m.genericName || m.name) : null);
      if (ix) alerts.push({ type: "interaction", severity: ix.level, message: `${ix.level} interaction with ${m.name}: ${ix.explanation}` });
    }
    const candidateNames = [candidateName, ...(candidateGeneric ? [candidateGeneric] : [])];
    const allergyHits = checkAllergyAlerts(candidateNames, patient?.records?.allergies || [], patient?.allergies || "");
    for (const a of allergyHits) {
      alerts.push({ type: "allergy", severity: a.severity || "Recorded", message: a.reason });
    }
    return alerts;
  }, [f.name, f.genericName, f.id, patient]);

  return (
    <Card className="p-5 mb-6">
      <div className="font-semibold text-[15px] mb-4">{f.id ? "Edit prescription" : "Prescribe new medicine"}</div>
      <div className="grid md:grid-cols-2 gap-3">
        <Field label="Medicine name" value={f.name} onChange={set("name")} placeholder="Metformin" />
        <Field label="Generic name" value={f.genericName} onChange={set("genericName")} placeholder="Metformin HCl" />
        <div className="grid grid-cols-2 gap-3">
          <Field label="Dosage" value={f.dosage} onChange={set("dosage")} placeholder="500" />
          <label className="block">
            <div className="text-[13px] font-medium mb-1">Unit</div>
            <select value={f.unit} onChange={set("unit")} className="w-full px-3 py-2.5 rounded-[14px] text-[14px] border outline-none" style={{ borderColor: COLORS.hair }}>
              {["mg", "mcg", "IU", "ml", "tablet(s)"].map((u) => <option key={u}>{u}</option>)}
            </select>
          </label>
        </div>
        <label className="block">
          <div className="text-[13px] font-medium mb-1">Frequency</div>
          <select value={f.frequency} onChange={set("frequency")} className="w-full px-3 py-2.5 rounded-[14px] text-[14px] border outline-none" style={{ borderColor: COLORS.hair }}>
            {["Once daily", "Twice daily", "Three times daily", "As needed"].map((u) => <option key={u}>{u}</option>)}
          </select>
        </label>
        <div>
          <div className="text-[13px] font-medium mb-1">Times per day</div>
          <div className="flex items-center gap-2 flex-wrap">
            <input type="number" min={1} max={4} value={f.timesPerDay} onChange={(e) => setTimesPerDay(Number(e.target.value))} className="w-20 px-3 py-2.5 rounded-[14px] text-[14px] border outline-none" style={{ borderColor: COLORS.hair }} />
            {f.times.map((t, i) => <input key={i} type="time" value={t} onChange={(e) => setTime(i, e.target.value)} className="px-2 py-2.5 rounded-[14px] text-[14px] border outline-none" style={{ borderColor: COLORS.hair }} />)}
          </div>
        </div>
        <Field label="Start date" value={f.startDate} onChange={set("startDate")} type="date" />
        <Field label="End date (optional)" value={f.endDate} onChange={set("endDate")} type="date" />
        <div className="md:col-span-2"><Field label="Instructions" value={f.instructions} onChange={set("instructions")} placeholder="Take after meals" /></div>
        <div className="md:col-span-2"><Field label="Notes" value={f.notes} onChange={set("notes")} placeholder="Clinical notes (optional)" /></div>
        <label className="flex items-center gap-2 text-[13.5px] font-medium mt-1">
          <input type="checkbox" checked={f.withFood} onChange={(e) => setF((x) => ({ ...x, withFood: e.target.checked }))} /> Take with food
        </label>
      </div>
      {safetyAlerts.length > 0 && (
        <div className="mt-4 p-3.5 rounded-[14px] space-y-1.5" style={{ background: COLORS.dangerSoft, color: COLORS.coral }}>
          <div className="font-semibold text-[13px] flex items-center gap-1.5"><AlertTriangle size={14} /> Prescribing safety alert</div>
          {safetyAlerts.map((a, idx) => (
            <div key={idx} className="text-[12.5px]">{a.message}</div>
          ))}
        </div>
      )}
      <div className="flex items-center gap-2 mt-5">
        <button onClick={() => onSave(f)} disabled={!f.name || !f.dosage}
          className="text-[13.5px] font-medium px-4 py-2.5 rounded-full text-white disabled:opacity-40" style={{ background: COLORS.primary }}>Save prescription</button>
        <button onClick={onCancel} className="text-[13.5px] font-medium px-4 py-2.5 rounded-full border" style={{ borderColor: COLORS.hair }}>Cancel</button>
      </div>
    </Card>
  );
}

function findDoctorShare(patient, doctorId) {
  return (patient?.healthShares || []).find((s) => s.doctorId === doctorId || s.doctorId === "self");
}

function SharedAccessPanel({ patient, doctorId }) {
  const share = findDoctorShare(patient, doctorId);
  if (!share) {
    return (
      <Card className="p-5 mb-6" style={{ background: COLORS.surface2 }}>
        <div className="flex items-center gap-2 mb-1"><Lock size={15} color={COLORS.inkSoft} /><span className="font-semibold text-[14.5px]">No additional data shared</span></div>
        <p className="text-[13px]" style={{ color: COLORS.inkSoft }}>This patient hasn't granted you access to vitals, activity, or other health categories yet. You can still manage their prescriptions below.</p>
      </Card>
    );
  }
  const granted = Object.entries(share.categories).filter(([, v]) => v).map(([k]) => k);
  return (
    <Card className="p-5 mb-6">
      <div className="flex items-center gap-2 mb-2"><ShieldCheck size={15} color={COLORS.primary} /><span className="font-semibold text-[14.5px]">Shared with you</span></div>
      <div className="flex flex-wrap gap-2 mb-1">
        {granted.length === 0 ? <span className="text-[13px]" style={{ color: COLORS.inkSoft }}>No categories currently granted.</span> :
          granted.map((k) => <span key={k} className="text-[12px] font-medium px-2.5 py-1 rounded-full capitalize" style={{ background: COLORS.mint, color: COLORS.primaryDark }}>{k}</span>)}
      </div>
      <div className="text-[12px] mt-1" style={{ color: COLORS.inkFaint }}>{share.ongoing ? "Ongoing access" : `Access until ${share.until}`} · set by the patient under Care → Shared Health Data.</div>
    </Card>
  );
}

function AuthorizedVitalsPanel({ patient, doctorId }) {
  const share = findDoctorShare(patient, doctorId);
  if (!share) return null;
  const keys = [];
  if (share.categories.vitals) keys.push("heartRate", "bloodPressure", "bloodOxygen");
  if (share.categories.glucose) keys.push("glucose");
  if (keys.length === 0) return null;
  return (
    <Card className="p-5 mb-6">
      <div className="font-semibold text-[14.5px] mb-3">Patient vitals (authorized)</div>
      <div className="grid grid-cols-1 min-[360px]:grid-cols-2 sm:grid-cols-3 gap-3">
        {keys.map((k) => {
          const def = VITAL_METRICS[k];
          const stats = seriesStats(metricSeries(patient, k, 14));
          return (
            <div key={k} className="p-3 rounded-[14px]" style={{ background: COLORS.surface2 }}>
              <div className="text-[12px]" style={{ color: COLORS.inkSoft }}>{def.label}</div>
              <div className="text-[17px] font-semibold mt-0.5">{stats.latest ?? "—"} <span className="text-[11px] font-normal" style={{ color: COLORS.inkSoft }}>{def.unit}</span></div>
            </div>
          );
        })}
      </div>
    </Card>
  );
}

function AuthorizedTrendsPanel({ patient, doctorId }) {
  const share = findDoctorShare(patient, doctorId);
  if (!share) return null;
  const allowedLabels = new Set();
  if (share.categories.vitals) { allowedLabels.add("Heart Rate"); allowedLabels.add("Blood Pressure"); allowedLabels.add("Blood Oxygen"); }
  if (share.categories.glucose) allowedLabels.add("Glucose");
  if (share.categories.medications) allowedLabels.add("Medication Adherence");
  const trends = healthTrendSummaries(patient).filter((t) => allowedLabels.has(t.label));
  if (trends.length === 0) return null;
  return (
    <Card className="p-5 mb-6">
      <div className="flex items-center gap-2 mb-3"><TrendingUp size={15} color={COLORS.cyan} /><span className="font-semibold text-[14.5px]">Patient health trends (authorized)</span></div>
      <div className="flex flex-wrap gap-2">
        {trends.map((t) => (
          <div key={t.key} className="flex items-center gap-2 px-3 py-2 rounded-[14px]" style={{ background: COLORS.surface2 }}>
            <span className="text-[13px] font-medium">{t.label}</span>
            <TrendPill direction={t.direction} />
          </div>
        ))}
      </div>
    </Card>
  );
}

function AuthorizedInsightsPanel({ patient, doctorId }) {
  const share = findDoctorShare(patient, doctorId);
  if (!share) return null;
  const allowedCategories = new Set();
  if (share.categories.medications) allowedCategories.add(CATEGORIES.MEDICATION);
  if (share.categories.vitals || share.categories.glucose) allowedCategories.add(CATEGORIES.VITALS);
  if (share.categories.sleep) allowedCategories.add(CATEGORIES.SLEEP);
  const insights = generateInsights(patient).filter((i) => allowedCategories.has(i.category));
  if (insights.length === 0) return null;
  return (
    <Card className="p-5 mb-6">
      <div className="flex items-center gap-2 mb-3"><Sparkles size={15} color={COLORS.lavender} /><span className="font-semibold text-[14.5px]">Patient insights (authorized)</span></div>
      <div className="space-y-2.5">
        {insights.map((ins) => (
          <div key={ins.id} className="text-[13.5px]" style={{ color: COLORS.ink }}>{ins.text}</div>
        ))}
      </div>
      <div className="text-[11px] mt-3" style={{ color: COLORS.inkFaint }}>Rule-based observation of the patient's logged data — not a diagnosis.</div>
    </Card>
  );
}

function AuthorizedRecordsPanel({ patient, doctorId }) {
  const share = findDoctorShare(patient, doctorId);
  if (!share?.categories?.records) return null;
  const conditions = patient.records?.conditions || [];
  const allergies = patient.records?.allergies || [];
  const labs = patient.records?.labResults || [];
  return (
    <Card className="p-5 mb-6">
      <div className="flex items-center gap-2 mb-3"><FileText size={15} color={COLORS.primary} /><span className="font-semibold text-[14.5px]">Medical Records & Labs (authorized)</span></div>
      <div className="grid sm:grid-cols-2 gap-4 text-[13px]">
        <div>
          <div className="font-semibold mb-1" style={{ color: COLORS.inkSoft }}>Conditions</div>
          {conditions.length === 0 ? <span style={{ color: COLORS.inkFaint }}>None recorded</span> : conditions.map((c) => <div key={c.id}>{c.name} ({c.status})</div>)}
        </div>
        <div>
          <div className="font-semibold mb-1" style={{ color: COLORS.inkSoft }}>Allergies</div>
          {allergies.length === 0 ? <span style={{ color: COLORS.inkFaint }}>None recorded</span> : allergies.map((a) => <div key={a.id}>{a.allergen} · {a.severity}</div>)}
        </div>
      </div>
      {labs.length > 0 && (
        <div className="mt-3 pt-3 border-t text-[13px]" style={{ borderColor: COLORS.hair }}>
          <div className="font-semibold mb-1.5" style={{ color: COLORS.inkSoft }}>Recent Lab Results</div>
          <div className="space-y-1">
            {labs.slice(0, 5).map((l) => (
              <div key={l.id} className="flex justify-between"><span>{l.test}</span><span className="font-medium">{l.result} {l.unit} ({l.date})</span></div>
            ))}
          </div>
        </div>
      )}
    </Card>
  );
}

export function DoctorPatientDetail({ data, setData, patient: initialPatient, patientId, onBack }) {
  const targetId = patientId || initialPatient?.patientUserId || initialPatient?.id;
  const [remotePatient, setRemotePatient] = useState(null);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [detailError, setDetailError] = useState("");
  const [detailStatus, setDetailStatus] = useState(null);
  const [serverAppts, setServerAppts] = useState([]);
  const [showForm, setShowForm] = useState(false);
  const [editing, setEditing] = useState(null);
  const [visitDate, setVisitDate] = useState(initialPatient?.nextVisit?.date || "");
  const [visitTime, setVisitTime] = useState(initialPatient?.nextVisit?.time || "");
  const [visitType, setVisitType] = useState(initialPatient?.nextVisit?.type || "Follow-up");
  const [consultNote, setConsultNote] = useState("");

  const loadDetail = () => {
    if (!isConnected() || !targetId) return;
    let active = true;
    setLoadingDetail(true);
    setDetailError("");
    setDetailStatus(null);
    Promise.all([
      fetchDoctorPatientDetail(targetId).catch((err) => ({ __error: err })),
      fetchDoctorAppointments().catch(() => null),
    ]).then(([res, apptsRes]) => {
      if (!active) return;
      if (res?.__error) {
        setRemotePatient(null);
        setDetailStatus(res.__error?.status || 0);
        setDetailError(res.__error?.message || "Unable to load patient chart from server.");
      } else if (res?.patient) {
        const sp = res.patient;
        setRemotePatient({
          ...sp,
          id: sp.id || targetId,
          patientUserId: targetId,
          medications: sp.medications || [],
          logs: sp.logs || [],
          healthRecords: sp.healthRecords || [],
          messages: sp.messages || [],
          notifications: sp.notifications || [],
          appointmentHistory: sp.appointmentHistory || [],
          records: sp.records || {},
          allergies: sp.allergies || "",
          healthShares: [
            {
              doctorId: data?.doctor?.id || "self",
              categories: res.permissions || {},
              ongoing: true,
            },
          ],
        });
      }
      if (apptsRes?.appointments) {
        setServerAppts(apptsRes.appointments.filter((a) => a.user_id === targetId));
      }
    }).finally(() => {
      if (active) setLoadingDetail(false);
    });
    return () => { active = false; };
  };

  useEffect(() => loadDetail(), [targetId, data?.doctor?.id]);

  const patient = isConnected() ? remotePatient : initialPatient;

  useEffect(() => {
    setVisitDate(patient?.nextVisit?.date || "");
    setVisitTime(patient?.nextVisit?.time || "");
    setVisitType(patient?.nextVisit?.type || "Follow-up");
  }, [patient?.id, patient?.nextVisit?.date, patient?.nextVisit?.time, patient?.nextVisit?.type]);

  if (loadingDetail && !patient) {
    return (
      <div className="py-12 text-center text-[14px]" style={{ color: COLORS.inkSoft }}>
        Loading patient clinical chart…
      </div>
    );
  }

  if (isConnected() && detailError) {
    const revoked = detailStatus === 403 || detailStatus === 404;
    return (
      <div>
        <button onClick={onBack} className="inline-flex items-center gap-1.5 text-[13px] font-medium mb-4" style={{ color: COLORS.inkSoft }}>
          <ChevronLeft size={15} /> Back to patients
        </button>
        <Card className="p-6 space-y-3">
          <div className="flex items-center gap-2 font-semibold text-[16px]" style={{ color: COLORS.coral }}>
            <Lock size={17} /> {revoked ? "Patient Access Revoked or Not Authorized" : "Unable to Load Patient Chart"}
          </div>
          <p className="text-[13.5px]" style={{ color: COLORS.inkSoft }}>
            {revoked
              ? "You do not have an active patient-consented relationship to view this patient's records."
              : detailError}
          </p>
          <div className="flex flex-wrap gap-2">
            {!revoked && (
              <button
                type="button"
                onClick={loadDetail}
                className="text-[13px] font-semibold px-4 py-2 rounded-[10px] text-white"
                style={{ background: COLORS.primary }}
              >
                Retry
              </button>
            )}
            <button
              type="button"
              onClick={onBack}
              className="text-[13px] font-medium px-4 py-2 rounded-[10px] border"
              style={{ borderColor: COLORS.hair, color: COLORS.inkSoft }}
            >
              Back to roster
            </button>
          </div>
        </Card>
      </div>
    );
  }

  if (!patient) {
    return (
      <div>
        <button onClick={onBack} className="inline-flex items-center gap-1.5 text-[13px] font-medium mb-4" style={{ color: COLORS.inkSoft }}>
          <ChevronLeft size={15} /> Back to patients
        </button>
        <Card className="p-6"><EmptyState icon={Users} title="Patient not found" body="Select a patient from your roster to view their details." /></Card>
      </div>
    );
  }

  const updatePatient = async (pid, updater) => {
    if (remotePatient) {
      setRemotePatient((prev) => (prev ? updater(prev) : prev));
    }
    if ((data.patients || []).some((p) => p.id === pid || p.id === patient.id)) {
      const patients = data.patients.map((p) => (p.id === pid || p.id === patient.id ? updater(p) : p));
      await setData({ ...data, patients });
    }
  };

  const remoteTargetId = patient.patientUserId || targetId || patient.id;

  const saveMed = async (med) => {
    const isNew = !med.id;
    let savedMed = med;
    if (isConnected() && remoteTargetId) {
      try {
        const res = isNew
          ? await doctorPrescribeMedication(remoteTargetId, med)
          : await doctorUpdatePrescription(remoteTargetId, med.id, med);
        if (res?.medication) savedMed = res.medication;
        toast(`Prescription saved to clinic server for ${patient.name}`);
      } catch (err) {
        toast(err.message || "Could not save prescription to clinic server", "warning");
        return;
      }
    }
    await updatePatient(patient.id, (p) => {
      let medications;
      if (!isNew) medications = (p.medications || []).map((m) => (m.id === med.id ? savedMed : m));
      else medications = [...(p.medications || []), { ...savedMed, id: savedMed.id || uid() }];
      return { ...p, medications };
    });
    setShowForm(false); setEditing(null);
    if (!isConnected()) {
      toast(isNew ? `${med.name} prescribed for ${patient.name}` : `${med.name} updated`);
    }
  };

  const removeMed = async (med) => {
    if (isConnected() && remoteTargetId) {
      try {
        await doctorDeletePrescription(remoteTargetId, med.id);
      } catch (err) {
        toast(err.message || "Could not delete prescription on clinic server", "warning");
        return;
      }
    }
    await updatePatient(patient.id, (p) => ({ ...p, medications: (p.medications || []).filter((m) => m.id !== med.id) }));
    toast(`${med.name} removed from prescriptions`, "warning");
  };

  const toggleActive = async (med) => {
    if (isConnected() && remoteTargetId) {
      try {
        await doctorUpdatePrescription(remoteTargetId, med.id, { active: !med.active });
      } catch (err) {
        toast(err.message || "Could not update prescription status", "warning");
        return;
      }
    }
    await updatePatient(patient.id, (p) => ({
      ...p,
      medications: (p.medications || []).map((m) => (m.id === med.id ? { ...m, active: !m.active } : m)),
    }));
    toast(med.active ? `${med.name} paused` : `${med.name} resumed`);
  };

  const saveVisit = async () => {
    await updatePatient(patient.id, (p) => ({
      ...p,
      nextVisit: visitDate && visitTime ? { date: visitDate, time: visitTime, doctorId: data?.doctor?.id || "self", doctorName: data?.doctor?.name || "Clinician", type: visitType } : null,
    }));
    toast(visitDate && visitTime ? `Next visit set for ${fmtDate(visitDate)}` : "Visit date cleared");
  };

  const completeVisit = async () => {
    const noteText = consultNote.trim() || "Visit completed.";
    if (isConnected() && serverAppts.length > 0) {
      const targetAppt = serverAppts.find((a) => a.status === "confirmed") || serverAppts[0];
      if (targetAppt) {
        try {
          await updateAppointment(targetAppt.id, { status: "completed", notes: noteText });
          setServerAppts((prev) => prev.map((a) => (a.id === targetAppt.id ? { ...a, status: "completed", consultation_notes: noteText } : a)));
        } catch (err) {
          toast(err.message || "Could not update appointment on clinic server", "warning");
          return;
        }
      }
    }
    const entry = {
      id: uid(),
      date: visitDate || todayISO(),
      time: visitTime || "10:00",
      doctorName: data?.doctor?.name || "Clinician",
      type: visitType || "Follow-up",
      status: "Completed",
      notes: noteText,
    };
    await updatePatient(patient.id, (p) => ({
      ...p,
      appointmentHistory: [entry, ...(p.appointmentHistory || [])],
      nextVisit: null,
    }));
    setConsultNote("");
    setVisitDate("");
    setVisitTime("");
    toast("Consultation note saved to visit history");
  };

  return (
    <div>
      <button onClick={onBack} className="inline-flex items-center gap-1.5 text-[13px] font-medium mb-4" style={{ color: COLORS.inkSoft }}>
        <ChevronLeft size={15} /> Back to patients
      </button>

      <Heading size={28}>{patient.name}</Heading>
      <p className="text-[14px] mt-1 mb-6" style={{ color: COLORS.inkSoft }}>Age {patient.age} · {patient.conditions} · Allergies: {patient.allergies}</p>

      <div className="grid grid-cols-1 min-[380px]:grid-cols-3 gap-3 mb-6">
        <StatTile label="Adherence (7d)" value={`${computeAdherence(patient.logs, 7)}%`} />
        <StatTile label="Active meds" value={patient.medications.filter((m) => m.active).length} />
        <StatTile label="Missed days (30d)" value={missedDaysCount(patient.logs, 30)} accent={missedDaysCount(patient.logs, 30) ? COLORS.amber : undefined} />
      </div>

      <SharedAccessPanel patient={patient} doctorId={data?.doctor?.id || "self"} />
      <AuthorizedVitalsPanel patient={patient} doctorId={data?.doctor?.id || "self"} />
      <AuthorizedTrendsPanel patient={patient} doctorId={data?.doctor?.id || "self"} />
      <AuthorizedInsightsPanel patient={patient} doctorId={data?.doctor?.id || "self"} />
      <AuthorizedRecordsPanel patient={patient} doctorId={data?.doctor?.id || "self"} />

      <div className="mb-6">
        <MessageThread patient={patient} updatePatient={updatePatient} viewerSender="doctor" otherName={patient.name} otherSubtitle={`Age ${patient.age} · ${patient.conditions}`} />
      </div>

      <Card className="p-5 mb-6">
        <div className="font-semibold text-[15px] mb-3">Visits & Consultation Notes</div>
        <p className="text-[13px] mb-3" style={{ color: COLORS.inkSoft }}>Schedule an upcoming appointment or log consultation notes from a completed visit.</p>
        <div className="flex flex-wrap items-end gap-3 mb-4">
          <Field label="Visit date" value={visitDate} onChange={(e) => setVisitDate(e.target.value)} type="date" />
          <Field label="Visit time" value={visitTime} onChange={(e) => setVisitTime(e.target.value)} type="time" />
          <Select label="Type" value={visitType} onChange={(e) => setVisitType(e.target.value)} options={["Initial Consult", "Follow-up", "Lab Review", "Urgent", "Tele-consult"]} />
          <button onClick={saveVisit} disabled={!visitDate || !visitTime}
            className="text-[13.5px] font-medium px-4 py-2.5 rounded-full text-white disabled:opacity-40" style={{ background: COLORS.primary }}>Save visit date</button>
          {patient.nextVisit && <ConfirmButton variant="text" label="Clear" confirmLabel="Yes, clear" onConfirm={() => { setVisitDate(""); setVisitTime(""); updatePatient(patient.id, (p) => ({ ...p, nextVisit: null })); toast("Visit date cleared", "warning"); }} />}
        </div>
        <div className="pt-4 border-t space-y-3" style={{ borderColor: COLORS.hair }}>
          <Field label="Consultation note" value={consultNote} onChange={(e) => setConsultNote(e.target.value)} placeholder="Clinical observations, medication changes, follow-up plan…" />
          <button onClick={completeVisit} className="inline-flex items-center gap-1.5 text-[13px] font-medium px-4 py-2 rounded-full border" style={{ borderColor: COLORS.hair, color: COLORS.primaryDark }}>
            <CheckCircle2 size={14} /> Log Completed Visit & Note
          </button>
        </div>
        {(patient.appointmentHistory || []).length > 0 && (
          <div className="mt-4 pt-3 border-t space-y-2" style={{ borderColor: COLORS.hair }}>
            <div className="text-[12.5px] font-semibold" style={{ color: COLORS.inkSoft }}>Past Consultations</div>
            {patient.appointmentHistory.slice(0, 4).map((h) => (
              <div key={h.id} className="text-[13px] py-1.5 flex items-start justify-between gap-2">
                <div><strong>{h.date}</strong> · {h.type}: {h.notes}</div>
                <TrendPill direction="stable" label={h.status || "Completed"} />
              </div>
            ))}
          </div>
        )}
      </Card>

      <div className="flex items-center justify-between mb-3">
        <div className="font-semibold text-[15px]">Prescribed medications</div>
        <button onClick={() => { setEditing(emptyMed()); setShowForm(true); }}
          className="inline-flex items-center gap-1.5 text-[13px] font-medium px-3.5 py-2 rounded-full text-white" style={{ background: COLORS.primary }}>
          <Plus size={14} /> Prescribe new medicine
        </button>
      </div>

      {showForm && <DoctorMedForm med={editing} patient={patient} onCancel={() => { setShowForm(false); setEditing(null); }} onSave={saveMed} />}

      {patient.medications.length === 0 ? (
        <Card className="p-5"><EmptyState icon={Users} title="No medications prescribed" body="Use “Prescribe new medicine” to add one." /></Card>
      ) : (
        <div className="grid md:grid-cols-2 gap-4">
          {patient.medications.map((med) => (
            <Card key={med.id} className="p-5" style={!med.active ? { opacity: 0.55 } : {}}>
              <div className="flex items-start justify-between">
                <div><div className="font-semibold text-[16px]">{med.name}</div><div className="text-[12.5px]" style={{ color: COLORS.inkSoft }}>{med.genericName}</div></div>
                <div className="flex items-center gap-1">
                  <button onClick={() => { setEditing(med); setShowForm(true); }} aria-label={`Edit ${med.name}`} className="p-2 rounded-[14px] hover:bg-black/5"><Pencil size={14} /></button>
                  <ConfirmButton onConfirm={() => removeMed(med)} icon={Trash2} label={`Remove ${med.name}`} confirmLabel="Remove" />
                </div>
              </div>
              <div className="text-[14px] mt-3 font-medium">{med.dosage}{med.unit} · {med.frequency}</div>
              <div className="text-[13px] mt-1" style={{ color: COLORS.inkSoft }}>Times: {med.times.map(to12h).join(", ")}</div>
              <div className="text-[13px] mt-1" style={{ color: COLORS.inkSoft }}>Duration: {fmtDate(med.startDate)} {med.endDate ? `→ ${fmtDate(med.endDate)}` : "→ ongoing"}</div>
              <div className="flex items-center justify-between mt-4 pt-3" style={{ borderTop: `1px solid ${COLORS.hair}` }}>
                <span className="text-[12px]" style={{ color: COLORS.inkSoft }}>{med.withFood ? "With food" : "Without food"}</span>
                <button onClick={() => toggleActive(med)} className="text-[12.5px] font-medium" style={{ color: med.active ? COLORS.coral : COLORS.primary }}>{med.active ? "Pause" : "Resume"}</button>
              </div>
            </Card>
          ))}
        </div>
      )}
    </div>
  );
}

export function DoctorAvailability({ data, setData }) {
  const [date, setDate] = useState("");
  const [time, setTime] = useState("");
  const [serverSlots, setServerSlots] = useState(null);
  const [serverAppts, setServerAppts] = useState([]);
  const [availError, setAvailError] = useState("");

  const loadSlots = () => {
    if (!isConnected()) return;
    setAvailError("");
    Promise.all([
      fetchAvailability(),
      fetchDoctorAppointments(),
    ])
      .then(([availRes, apptRes]) => {
        if (availRes?.slots) {
          setServerSlots(
            availRes.slots.map((s) => ({
              id: s.id,
              date: s.slot_date,
              time: s.slot_time,
              booked: Boolean(s.booked),
              appointmentId: s.appointment_id,
              patientId: null,
              remote: true,
            }))
          );
        }
        if (apptRes?.appointments) setServerAppts(apptRes.appointments);
      })
      .catch((err) => {
        setServerSlots([]);
        setAvailError(err?.message || "Unable to load clinic availability from MediSense server.");
      });
  };

  useEffect(() => {
    loadSlots();
  }, []);

  const slotsSource = isConnected() ? (serverSlots || []) : (data.availability || []);
  const slots = [...slotsSource].sort((a, b) => (a.date + a.time).localeCompare(b.date + b.time));
  const duplicate = date && time && slotsSource.some((s) => s.date === date && s.time === time);
  const isPast = date && date < todayISO();

  const addSlot = async () => {
    if (!date || !time || duplicate || isPast) return;
    if (isConnected()) {
      try {
        await createAvailabilitySlot({ date, time });
        loadSlots();
      } catch (err) {
        toast(err.message || "Could not add availability slot", "warning");
        return;
      }
    } else {
      await setData({ ...data, availability: [...(data.availability || []), { id: uid(), date, time, booked: false, patientId: null }] });
    }
    toast(`Open slot added for ${fmtDate(date)} at ${to12h(time)}`);
    setDate(""); setTime("");
  };

  const removeSlot = async (id) => {
    const slot = slotsSource.find((s) => s.id === id);
    if (isConnected()) {
      try {
        await deleteAvailabilitySlot(id);
        loadSlots();
      } catch (err) {
        toast(err.message || "Could not remove slot", "warning");
        return;
      }
    } else {
      await setData({ ...data, availability: (data.availability || []).filter((s) => s.id !== id) });
    }
    toast(`Slot removed (${fmtDate(slot.date)} ${to12h(slot.time)})`, "warning");
  };

  const patientName = (slot) => {
    if (slot.appointmentId) {
      const a = serverAppts.find((x) => x.id === slot.appointmentId);
      if (a?.patient_name) return a.patient_name;
    }
    const apptMatch = serverAppts.find((x) => x.visit_date === slot.date && x.visit_time === slot.time && x.status === "confirmed");
    if (apptMatch?.patient_name) return apptMatch.patient_name;
    return data.patients?.find((p) => p.id === slot.patientId)?.name || "Booked";
  };

  return (
    <div>
      <Heading size={26} className="mb-1">Availability</Heading>
      <p className="text-[14px] mb-6" style={{ color: COLORS.inkSoft }}>Publish open times patients can book, and see who's booked what.</p>

      {availError && (
        <Card className="p-4 mb-5 flex flex-wrap items-center justify-between gap-3">
          <div>
            <div className="font-semibold text-[14px]" style={{ color: COLORS.coral }}>Failed to load clinic schedule</div>
            <div className="text-[12.5px]" style={{ color: COLORS.inkSoft }}>{availError}</div>
          </div>
          <button
            type="button"
            onClick={loadSlots}
            className="text-[12.5px] font-semibold px-3.5 py-1.5 rounded-[10px] text-white"
            style={{ background: COLORS.primary }}
          >
            Retry
          </button>
        </Card>
      )}

      <Card className="p-5 mb-6">
        <div className="font-semibold text-[14.5px] mb-3">Add an open slot</div>
        <div className="flex flex-wrap items-end gap-3">
          <Field label="Date" value={date} onChange={(e) => setDate(e.target.value)} type="date" />
          <Field label="Time" value={time} onChange={(e) => setTime(e.target.value)} type="time" />
          <button onClick={addSlot} disabled={!date || !time || duplicate || isPast}
            className="text-[13.5px] font-medium px-4 py-2.5 rounded-full text-white disabled:opacity-40" style={{ background: COLORS.primary }}>Add slot</button>
        </div>
        {duplicate && <div className="text-[12.5px] mt-2" style={{ color: COLORS.coral }}>That slot already exists.</div>}
        {isPast && <div className="text-[12.5px] mt-2" style={{ color: COLORS.coral }}>Pick a date that hasn't passed yet.</div>}
      </Card>

      <Card className="overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-[13.5px]">
            <thead><tr style={{ background: COLORS.mint }}>{["Date", "Time", "Status", "Patient", ""].map((h) => <th key={h} className="text-left px-4 py-2.5 font-medium" style={{ color: COLORS.primaryDark }}>{h}</th>)}</tr></thead>
            <tbody>
              {slots.map((s) => (
                <tr key={s.id} style={{ borderTop: `1px solid ${COLORS.hair}` }}>
                  <td className="px-4 py-2.5">{fmtDate(s.date)}</td>
                  <td className="px-4 py-2.5">{to12h(s.time)}</td>
                  <td className="px-4 py-2.5"><span className="text-[12px] font-medium px-2 py-1 rounded-full" style={s.booked ? { background: COLORS.warningSoft, color: COLORS.amber } : { background: COLORS.successSoft, color: COLORS.success }}>{s.booked ? "Booked" : "Free"}</span></td>
                  <td className="px-4 py-2.5">{s.booked ? patientName(s) : "—"}</td>
                  <td className="px-4 py-2.5">{!s.booked && <ConfirmButton onConfirm={() => removeSlot(s.id)} icon={Trash2} label={`Remove ${fmtDate(s.date)} ${to12h(s.time)} slot`} confirmLabel="Remove" />}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {slots.length === 0 && <EmptyState icon={CalendarDays} title="No slots yet" body="Add your first open time above." />}
      </Card>
    </div>
  );
}

export function DoctorProfile({ data, setData }) {
  const doc = data?.doctor || { id: "self", name: "", specialty: "", clinic: "", credentials: "", email: "", phone: "" };
  const [form, setForm] = useState(doc);
  const { textSize, setTextSize, contrast, setContrast } = useTheme();
  const set = (k) => (e) => setForm((f) => ({ ...f, [k]: e.target.value }));

  useEffect(() => {
    if (isConnected()) {
      fetchDoctorProfile()
        .then((res) => {
          if (res?.profile) {
            setForm((prev) => ({ ...prev, ...res.profile }));
          }
        })
        .catch(() => {});
    }
  }, []);

  const save = async () => {
    if (isConnected()) {
      try {
        await updateDoctorProfile(form);
      } catch (err) {
        toast(err.message || "Could not save to clinic server", "warning");
        return;
      }
    }
    await setData({ ...data, doctor: form });
    toast("Profile updated");
  };

  return (
    <div>
      <Heading size={26} className="mb-1">Profile</Heading>
      <p className="text-[14px] mb-6" style={{ color: COLORS.inkSoft }}>Your details as shown to patients.</p>
      <Card className="p-5 max-w-2xl mb-5">
        <div className="grid md:grid-cols-2 gap-3">
          <Field label="Name" value={form.name} onChange={set("name")} />
          <Field label="Specialty" value={form.specialty || ""} onChange={set("specialty")} placeholder="Internal Medicine & Endocrinology" />
          <Field label="Clinic / Hospital" value={form.clinic || ""} onChange={set("clinic")} placeholder="MediSense Clinic — Suite 4B" />
          <Field label="Professional Credentials" value={form.credentials || ""} onChange={set("credentials")} placeholder="MD, FACP" />
          <Field label="Email" value={form.email} onChange={set("email")} />
          <Field label="Phone" value={form.phone} onChange={set("phone")} />
        </div>
      </Card>
      <Card className="p-5 max-w-2xl mb-5">
        <div className="font-semibold text-[15px] mb-4">Appearance</div>
        <div className="flex items-center justify-between mb-5">
          <div><div className="text-[14px] font-medium">Dark mode</div><div className="text-[12.5px] mt-0.5" style={{ color: COLORS.inkSoft }}>Switches the whole app, including charts and cards.</div></div>
          <ThemeToggle />
        </div>
        <div className="flex items-center justify-between mb-5 flex-wrap gap-3">
          <div><div className="text-[14px] font-medium">Text size</div><div className="text-[12.5px] mt-0.5" style={{ color: COLORS.inkSoft }}>Scales text throughout MediSense.</div></div>
          <SegmentedControl options={[{ value: "normal", label: "Default" }, { value: "large", label: "Large" }, { value: "larger", label: "Larger" }]} value={textSize} onChange={setTextSize} />
        </div>
        <div className="flex items-center justify-between flex-wrap gap-3">
          <div><div className="text-[14px] font-medium">High contrast</div><div className="text-[12.5px] mt-0.5" style={{ color: COLORS.inkSoft }}>Stronger borders and text.</div></div>
          <SegmentedControl options={[{ value: "normal", label: "Off" }, { value: "high", label: "On" }]} value={contrast} onChange={setContrast} />
        </div>
      </Card>
      <AccountSyncCard data={data} setData={setData} />
      <button onClick={save} className="text-[13.5px] font-medium px-4 py-2.5 rounded-full text-white" style={{ background: COLORS.primary }}>Save changes</button>
    </div>
  );
}
