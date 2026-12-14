import React, { useEffect, useState, useMemo } from "react";
import { Users, CalendarDays, UserPlus, ShieldCheck, Clock, Stethoscope, Mail, Phone, MessageCircle, FileText, CheckCircle2, XCircle, Building2, Award } from "lucide-react";
import { getConnectedDoctors, normalizeConnectedDoctor } from "../data/seed.js";
import {
  COLORS, Card, MotionCard, Heading, EmptyState, Field, ConfirmButton, TrendPill,
  fmtDate, fmtDateLong, to12h, toast, uid, todayISO,
} from "../shared.jsx";
import { MessageThread, unreadCount } from "./Messaging.jsx";
import {
  isConnected, listCaregivers, inviteCaregiver, updateCaregiverPermissions, revokeCaregiver,
  fetchAppointments, bookAppointment, cancelAppointment,
  fetchAvailability, fetchSharedDoctors,
  fetchPatientInvitations, acceptDoctorInvitation, declineDoctorInvitation,
  updateDoctorPermissions, revokeDoctorRelationship,
} from "../apiStorage.js";

/* =========================================================================
   Care module — Doctors · Appointments · Care Team · Health Data Sharing
   ========================================================================= */

const TABS = [
  { id: "appointments", label: "Appointments", icon: CalendarDays },
  { id: "invitations", label: "Doctor Invitations", icon: Mail },
  { id: "doctors", label: "Doctors", icon: Stethoscope },
  { id: "messages", label: "Messages", icon: MessageCircle },
  { id: "team", label: "Care Team", icon: Users },
  { id: "sharing", label: "Shared Health Data", icon: ShieldCheck },
];

const INVITATION_SCOPES = [
  { key: "medications", label: "Medications & Adherence" },
  { key: "vitals", label: "Vitals (BP, HR, SpO₂, Temp)" },
  { key: "glucose", label: "Blood Glucose" },
  { key: "activity", label: "Activity & Workouts" },
  { key: "sleep", label: "Sleep Tracking" },
  { key: "nutrition", label: "Nutrition & Hydration" },
  { key: "records", label: "Medical Records & Labs" },
];

const INVITE_STATUS_META = {
  pending: { label: "Pending review", bg: COLORS.warningSoft, fg: COLORS.amber },
  accepted: { label: "Accepted", bg: COLORS.successSoft, fg: COLORS.success },
  declined: { label: "Declined", bg: COLORS.dangerSoft, fg: COLORS.coral },
  cancelled: { label: "Cancelled by doctor", bg: COLORS.surface2, fg: COLORS.inkSoft },
  expired: { label: "Expired", bg: COLORS.surface2, fg: COLORS.inkFaint },
  revoked: { label: "Access revoked", bg: COLORS.dangerSoft, fg: COLORS.coral },
};

function defaultPermissionsMap(proposed) {
  const base = {};
  INVITATION_SCOPES.forEach(({ key }) => {
    base[key] = proposed && typeof proposed[key] === "boolean"
      ? proposed[key]
      : ["medications", "vitals", "glucose", "records"].includes(key);
  });
  return base;
}

function effectiveInviteStatus(inv) {
  if (!inv) return "pending";
  if (inv.status === "pending" && inv.expiresAt && inv.expiresAt < todayISO()) {
    return "expired";
  }
  return inv.status || "pending";
}

function scopeSummaryLabels(perms) {
  return INVITATION_SCOPES.filter((s) => perms?.[s.key]).map((s) => s.label);
}

function DoctorInvitations({ data, setData, patient, updatePatient, onAccepted, onOpenDoctors }) {
  const connected = isConnected();
  const [invitations, setInvitations] = useState([]);
  const [loading, setLoading] = useState(connected);
  const [error, setError] = useState("");
  const [busyId, setBusyId] = useState(null);
  const [scopeDrafts, setScopeDrafts] = useState({});

  const loadInvitations = async () => {
    if (!connected) {
      const localList = (data?.doctorInvitations || []).filter(
        (inv) => !inv.patientId || inv.patientId === patient.id
      );
      setInvitations(localList);
      setLoading(false);
      setError("");
      return;
    }
    setLoading(true);
    setError("");
    try {
      const res = await fetchPatientInvitations();
      setInvitations(Array.isArray(res?.invitations) ? res.invitations : []);
    } catch (err) {
      setError(err.message || "Could not load doctor invitations.");
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadInvitations();
  }, [connected, patient.id, data?.doctorInvitations]);

  const draftFor = (inv) => scopeDrafts[inv.id] || defaultPermissionsMap(inv.proposedPermissions);

  const toggleDraftScope = (inv, key) => {
    const cur = draftFor(inv);
    setScopeDrafts((prev) => ({
      ...prev,
      [inv.id]: { ...cur, [key]: !cur[key] },
    }));
  };

  const handleAccept = async (inv) => {
    const chosen = draftFor(inv);
    if (!Object.values(chosen).some(Boolean)) {
      toast("Select at least one data category to share before accepting.", "warning");
      return;
    }
    setBusyId(inv.id);
    try {
      if (connected) {
        await acceptDoctorInvitation(inv.id, chosen);
        await loadInvitations();
      } else {
        const nowIso = todayISO();
        const nextInvitations = (data?.doctorInvitations || []).map((item) =>
          item.id === inv.id ? { ...item, status: "accepted", respondedAt: nowIso, permissions: chosen } : item
        );
        const updatedPatients = (data?.patients || []).map((p) => {
          if (p.id !== patient.id) return p;
          const existingDocs = (p.careTeam || []).filter((m) => !(m.type === "doctor" && (m.doctorId === inv.doctorId || m.id === inv.doctorId)));
          const existingShares = (p.healthShares || []).filter((s) => s.doctorId !== inv.doctorId);
          return {
            ...p,
            careTeam: [
              ...existingDocs,
              {
                id: `doc-rel-${inv.doctorId || inv.id}`,
                name: inv.doctorName,
                role: inv.specialty || "Clinician",
                type: "doctor",
                doctorId: inv.doctorId,
                specialty: inv.specialty,
                clinic: inv.clinic,
                credentials: inv.credentials,
                verified: Boolean(inv.verified),
                status: "accepted",
                consentGrantedAt: nowIso,
                isDemo: Boolean(inv.isDemo),
              },
            ],
            healthShares: [
              ...existingShares,
              {
                id: `share-${inv.doctorId || inv.id}`,
                granteeName: inv.doctorName,
                granteeType: "doctor",
                doctorId: inv.doctorId,
                status: "accepted",
                consentGrantedAt: nowIso,
                categories: chosen,
                isDemo: Boolean(inv.isDemo),
              },
            ],
          };
        });
        await setData({ ...data, doctorInvitations: nextInvitations, patients: updatedPatients });
      }
      toast(`Connected with ${inv.doctorName}`, "success");
      onAccepted?.();
    } catch (err) {
      toast(err.message || "Could not accept invitation.", "warning");
      if (connected) await loadInvitations();
    } finally {
      setBusyId(null);
    }
  };

  const handleDecline = async (inv) => {
    setBusyId(inv.id);
    try {
      if (connected) {
        await declineDoctorInvitation(inv.id);
        await loadInvitations();
      } else {
        const nextInvitations = (data?.doctorInvitations || []).map((item) =>
          item.id === inv.id ? { ...item, status: "declined", respondedAt: todayISO() } : item
        );
        await setData({ ...data, doctorInvitations: nextInvitations });
      }
      toast("Invitation declined", "info");
    } catch (err) {
      toast(err.message || "Could not decline invitation.", "warning");
    } finally {
      setBusyId(null);
    }
  };

  const pending = invitations.filter((inv) => effectiveInviteStatus(inv) === "pending");
  const history = invitations.filter((inv) => effectiveInviteStatus(inv) !== "pending");

  if (loading) {
    return (
      <Card className="p-6 text-[13.5px]" style={{ color: COLORS.inkSoft }}>
        Loading doctor invitations…
      </Card>
    );
  }

  if (error) {
    return (
      <Card className="p-6">
        <div className="text-[14px] font-semibold mb-1">Could not load invitations</div>
        <div className="text-[13px] mb-3" style={{ color: COLORS.inkSoft }}>{error}</div>
        <button onClick={loadInvitations} className="text-[13px] font-medium px-3.5 py-2 rounded-[10px] text-white" style={{ background: COLORS.primary }}>
          Retry
        </button>
      </Card>
    );
  }

  return (
    <div className="space-y-6">
      <Card className="p-4 flex flex-wrap items-center justify-between gap-3" style={{ background: COLORS.primarySoft }}>
        <div className="text-[13px]" style={{ color: COLORS.primaryDark }}>
          <strong>Consent required:</strong> Doctors can only join your care team or access health data after you explicitly accept an invitation. Private wellbeing journal entries stay private and are never shared.
        </div>
        <button
          type="button"
          onClick={onOpenDoctors}
          className="text-[12.5px] font-semibold px-3 py-1.5 rounded-[10px] border bg-white/80"
          style={{ borderColor: COLORS.hair, color: COLORS.primaryDark }}
        >
          View Connected Doctors
        </button>
      </Card>

      <div>
        <div className="font-semibold text-[15px] mb-3">Pending invitations ({pending.length})</div>
        {pending.length === 0 ? (
          <EmptyState
            icon={Mail}
            title="No pending doctor invitations"
            body="When a physician sends you an invitation to connect, it will appear here with their credentials, expiration date, and permission disclosure."
          />
        ) : (
          <div className="space-y-4">
            {pending.map((inv) => {
              const draft = draftFor(inv);
              const isBusy = busyId === inv.id;
              return (
                <Card key={inv.id} className="p-5 space-y-4">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div>
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-semibold text-[16px]">{inv.doctorName}</span>
                        {inv.verified ? (
                          <span className="inline-flex items-center gap-1 text-[11.5px] font-medium px-2 py-0.5 rounded-full" style={{ background: COLORS.successSoft, color: COLORS.success }}>
                            <CheckCircle2 size={12} /> Verified clinician
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1 text-[11.5px] font-medium px-2 py-0.5 rounded-full" style={{ background: COLORS.surface2, color: COLORS.inkSoft }}>
                            Clinician profile unverified
                          </span>
                        )}
                      </div>
                      <div className="text-[13.5px] mt-0.5" style={{ color: COLORS.primaryDark }}>{inv.specialty || "General Medicine"}</div>
                      <div className="flex flex-wrap gap-x-4 gap-y-1 text-[12px] mt-1.5" style={{ color: COLORS.inkSoft }}>
                        {inv.clinic && (
                          <span className="inline-flex items-center gap-1"><Building2 size={12} /> {inv.clinic}</span>
                        )}
                        {inv.credentials && (
                          <span className="inline-flex items-center gap-1"><Award size={12} /> {inv.credentials}</span>
                        )}
                      </div>
                    </div>
                    <div className="text-right text-[12px]" style={{ color: COLORS.inkSoft }}>
                      <div>Invited: {String(inv.createdAt || "").slice(0, 10) || "Recent"}</div>
                      <div className="font-medium mt-0.5" style={{ color: COLORS.amber }}>
                        Expires: {String(inv.expiresAt || "").slice(0, 10) || "—"}
                      </div>
                    </div>
                  </div>

                  {inv.message && (
                    <div className="rounded-[12px] p-3 text-[13px]" style={{ background: COLORS.surface2 }}>
                      <div className="text-[11px] font-medium uppercase tracking-wide mb-0.5" style={{ color: COLORS.inkSoft }}>Personal note from clinician</div>
                      <div>{inv.message}</div>
                    </div>
                  )}

                  <div className="rounded-[12px] p-3.5 border" style={{ borderColor: COLORS.hair }}>
                    <div className="text-[12.5px] font-semibold mb-1">Data access & consent disclosure</div>
                    <div className="text-[12px] mb-3" style={{ color: COLORS.inkSoft }}>
                      Accepting connects <strong>{inv.doctorName}</strong> to your care team with access restricted strictly to the categories checked below. You can change permissions or revoke access at any time.
                    </div>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                      {INVITATION_SCOPES.map((sc) => (
                        <label key={sc.key} className="flex items-center gap-2 text-[13px] cursor-pointer select-none py-1">
                          <input
                            type="checkbox"
                            checked={Boolean(draft[sc.key])}
                            onChange={() => toggleDraftScope(inv, sc.key)}
                            className="rounded accent-teal-600"
                          />
                          <span>{sc.label}</span>
                        </label>
                      ))}
                    </div>
                  </div>

                  <div className="flex flex-wrap gap-2.5 pt-1">
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => handleAccept(inv)}
                      className="inline-flex items-center gap-1.5 text-[13px] font-semibold px-4 py-2 rounded-[10px] text-white disabled:opacity-50"
                      style={{ background: COLORS.primary }}
                    >
                      <CheckCircle2 size={14} /> {isBusy ? "Processing…" : "Accept & grant consent"}
                    </button>
                    <ConfirmButton
                      onConfirm={() => handleDecline(inv)}
                      label="Decline"
                      confirmLabel="Confirm decline"
                      variant="text"
                    />
                  </div>
                </Card>
              );
            })}
          </div>
        )}
      </div>

      {history.length > 0 && (
        <div>
          <div className="font-semibold text-[15px] mb-3">Invitation & relationship history</div>
          <div className="space-y-2.5">
            {history.map((inv) => {
              const st = effectiveInviteStatus(inv);
              const meta = INVITE_STATUS_META[st] || INVITE_STATUS_META.expired;
              return (
                <Card key={inv.id} className="p-4 flex flex-wrap items-center justify-between gap-3">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-medium text-[14px]">{inv.doctorName}</span>
                      <span className="text-[11.5px] font-medium px-2 py-0.5 rounded-full" style={{ background: meta.bg, color: meta.fg }}>
                        {meta.label}
                      </span>
                    </div>
                    <div className="text-[12.5px] mt-0.5" style={{ color: COLORS.inkSoft }}>
                      {[inv.specialty, inv.clinic].filter(Boolean).join(" · ")}
                    </div>
                    <div className="text-[11.5px] mt-1 flex flex-wrap gap-x-3 gap-y-0.5" style={{ color: COLORS.inkFaint }}>
                      <span>Invited {String(inv.createdAt || "").slice(0, 10) || "—"}</span>
                      {inv.respondedAt && <span>Responded {String(inv.respondedAt).slice(0, 10)}</span>}
                      {inv.revokedAt && <span>Revoked {String(inv.revokedAt).slice(0, 10)}</span>}
                      {inv.expiresAt && st === "expired" && <span>Expired {String(inv.expiresAt).slice(0, 10)}</span>}
                    </div>
                  </div>
                </Card>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}

function Doctors({ data, setData, patient, onOpenInvitations, onManageSharing, onRelationshipChange }) {
  const connected = isConnected();
  const [remoteDoctors, setRemoteDoctors] = useState([]);
  const [remoteHistory, setRemoteHistory] = useState([]);
  const [loading, setLoading] = useState(connected);
  const [error, setError] = useState("");

  const loadDoctors = async () => {
    if (!connected) {
      setError("");
      setRemoteDoctors(getConnectedDoctors(patient));
      const revokedFromTeam = (patient.careTeam || [])
        .filter((m) => m.type === "doctor" && m.status === "revoked")
        .map(normalizeConnectedDoctor);
      const revokedInvites = (data?.doctorInvitations || []).filter(
        (i) => (!i.patientId || i.patientId === patient.id) && i.status === "revoked"
      );
      const mergedRevoked = [...revokedFromTeam];
      revokedInvites.forEach((ri) => {
        if (!mergedRevoked.some((r) => r.doctorId === ri.doctorId)) {
          mergedRevoked.push(normalizeConnectedDoctor({
            id: ri.id,
            doctorId: ri.doctorId,
            doctorName: ri.doctorName,
            specialty: ri.specialty,
            clinic: ri.clinic,
            consentGrantedAt: ri.respondedAt,
            consentRevokedAt: ri.revokedAt,
          }));
        }
      });
      setRemoteHistory(mergedRevoked);
      setLoading(false);
      return;
    }
    setLoading(true);
    setError("");
    try {
      const res = await fetchSharedDoctors();
      setRemoteDoctors((Array.isArray(res?.doctors) ? res.doctors : []).map(normalizeConnectedDoctor));
      setRemoteHistory((Array.isArray(res?.history) ? res.history : []).map(normalizeConnectedDoctor));
    } catch (err) {
      setRemoteDoctors([]);
      setRemoteHistory([]);
      setError(err?.message || "Unable to reach MediSense backend to load connected doctors.");
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadDoctors();
  }, [connected, patient, data?.doctorInvitations]);

  const handleRevoke = async (doc) => {
    const doctorId = doc.doctorId || doc.doctorUserId || doc.id;
    try {
      if (connected) {
        await revokeDoctorRelationship(doctorId);
        await loadDoctors();
      } else {
        const nowIso = todayISO();
        const nextPatients = (data?.patients || []).map((p) => {
          if (p.id !== patient.id) return p;
          return {
            ...p,
            careTeam: (p.careTeam || []).map((m) =>
              m.type === "doctor" && (m.doctorId === doctorId || m.id === doc.id)
                ? { ...m, status: "revoked", consentRevokedAt: nowIso }
                : m
            ),
            healthShares: (p.healthShares || []).filter((s) => s.doctorId !== doctorId),
          };
        });
        const nextInvitations = (data?.doctorInvitations || []).map((inv) =>
          inv.doctorId === doctorId && (!inv.patientId || inv.patientId === patient.id) && inv.status === "accepted"
            ? { ...inv, status: "revoked", revokedAt: nowIso }
            : inv
        );
        await setData({ ...data, patients: nextPatients, doctorInvitations: nextInvitations });
      }
      onRelationshipChange?.();
      toast(`Access revoked for ${doc.name}`, "info");
    } catch (err) {
      toast(err.message || "Could not revoke access.", "warning");
    }
  };

  if (loading) {
    return (
      <Card className="p-6 text-[13.5px]" style={{ color: COLORS.inkSoft }}>
        Loading connected doctors…
      </Card>
    );
  }

  if (error) {
    return (
      <Card className="p-6 space-y-2.5">
        <div className="font-semibold text-[15px]" style={{ color: COLORS.coral }}>Unable to load connected doctors</div>
        <div className="text-[13px]" style={{ color: COLORS.inkSoft }}>{error}</div>
        <button
          type="button"
          onClick={loadDoctors}
          className="text-[13px] font-semibold px-3.5 py-2 rounded-[10px] text-white"
          style={{ background: COLORS.primary }}
        >
          Retry
        </button>
      </Card>
    );
  }

  return (
    <div className="space-y-6">
      {remoteDoctors.length === 0 ? (
        <Card className="p-6 text-center space-y-3">
          <div className="mx-auto w-11 h-11 rounded-full flex items-center justify-center" style={{ background: COLORS.surface2 }}>
            <Stethoscope size={20} color={COLORS.inkSoft} />
          </div>
          <div className="font-semibold text-[16px]">No doctor connected</div>
          <p className="text-[13px] max-w-md mx-auto" style={{ color: COLORS.inkSoft }}>
            No clinician is currently authorized to access your health records. Accept an invitation from a physician to establish a consent-based relationship.
          </p>
          <button
            type="button"
            onClick={onOpenInvitations}
            className="text-[13px] font-semibold px-4 py-2 rounded-[10px] text-white"
            style={{ background: COLORS.primary }}
          >
            View doctor invitations
          </button>
        </Card>
      ) : (
        <div className="space-y-3">
          {remoteDoctors.map((doc) => {
            const share = !connected
              ? (patient.healthShares || []).find((s) => s.doctorId === (doc.doctorId || doc.id))
              : null;
            const perms = Object.keys(doc.permissions || {}).length ? doc.permissions : (share?.categories || {});
            const scopeNames = scopeSummaryLabels(perms);
            return (
              <Card key={doc.doctorId || doc.id || doc.name} className="p-5">
                <div className="flex flex-wrap items-start justify-between gap-4">
                  <div className="flex items-start gap-3.5 min-w-0">
                    <div className="w-12 h-12 rounded-full flex items-center justify-center flex-shrink-0" style={{ background: COLORS.primarySoft }}>
                      <Stethoscope size={20} color={COLORS.primary} />
                    </div>
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-semibold text-[17px]">{doc.name}</span>
                        {doc.verified && (
                          <span className="inline-flex items-center gap-1 text-[11px] font-medium px-2 py-0.5 rounded-full" style={{ background: COLORS.successSoft, color: COLORS.success }}>
                            <CheckCircle2 size={11} /> Verified
                          </span>
                        )}
                        {doc.isDemo && (
                          <span className="text-[11px] font-medium px-2 py-0.5 rounded-full" style={{ background: COLORS.surface2, color: COLORS.inkSoft }}>
                            Demo account
                          </span>
                        )}
                      </div>
                      <div className="text-[13.5px] mt-0.5" style={{ color: COLORS.primaryDark }}>
                        {doc.specialty}{doc.clinic ? ` · ${doc.clinic}` : ""}
                      </div>
                      {doc.credentials && (
                        <div className="text-[12px] mt-1 flex items-center gap-1" style={{ color: COLORS.inkSoft }}>
                          <Award size={12} /> {doc.credentials}
                        </div>
                      )}
                      <div className="flex flex-wrap gap-4 mt-2.5 text-[12.5px]" style={{ color: COLORS.inkSoft }}>
                        {doc.email && <span className="flex items-center gap-1.5"><Mail size={13} /> {doc.email}</span>}
                        {doc.phone && <span className="flex items-center gap-1.5"><Phone size={13} /> {doc.phone}</span>}
                      </div>
                      <div className="text-[12px] mt-2" style={{ color: COLORS.inkSoft }}>
                        Consent granted: <strong>{String(doc.consentGrantedAt || share?.consentGrantedAt || "").slice(0, 10) || "Active"}</strong>
                        {scopeNames.length > 0 && <span> · Shared: {scopeNames.join(", ")}</span>}
                      </div>
                    </div>
                  </div>
                  <div className="flex flex-wrap gap-2 flex-shrink-0">
                    <button
                      type="button"
                      onClick={onManageSharing}
                      className="text-[12.5px] font-medium px-3 py-1.5 rounded-[10px] border"
                      style={{ borderColor: COLORS.hair, color: COLORS.primaryDark }}
                    >
                      Manage permissions
                    </button>
                    <ConfirmButton
                      onConfirm={() => handleRevoke(doc)}
                      label="Revoke access"
                      confirmLabel="Confirm revoke"
                      variant="text"
                    />
                  </div>
                </div>
              </Card>
            );
          })}
        </div>
      )}

      {remoteHistory.length > 0 && (
        <div>
          <div className="font-semibold text-[14px] mb-2.5" style={{ color: COLORS.inkSoft }}>Previously connected / revoked</div>
          <div className="space-y-2">
            {remoteHistory.map((h) => (
              <Card key={`rev-${h.doctorId || h.id || h.name}`} className="p-4 flex flex-wrap items-center justify-between gap-2">
                <div>
                  <div className="text-[14px] font-medium">{h.name}</div>
                  <div className="text-[12px]" style={{ color: COLORS.inkSoft }}>
                    {[h.specialty, h.clinic].filter(Boolean).join(" · ")}
                  </div>
                  <div className="text-[11.5px] mt-0.5" style={{ color: COLORS.inkFaint }}>
                    Granted {String(h.consentGrantedAt || "").slice(0, 10) || "—"} · Revoked {String(h.consentRevokedAt || "").slice(0, 10) || "—"}
                  </div>
                </div>
                <span className="text-[11.5px] font-medium px-2.5 py-0.5 rounded-full" style={{ background: COLORS.dangerSoft, color: COLORS.coral }}>
                  Revoked
                </span>
              </Card>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

function Appointments({ data, setData, patient, onOpenInvitations }) {
  const [requesting, setRequesting] = useState(null);
  const [serverSlots, setServerSlots] = useState(null);
  const [serverAppts, setServerAppts] = useState(null);
  const [connectedDoctors, setConnectedDoctors] = useState(() => getConnectedDoctors(patient));
  const [loadError, setLoadError] = useState("");

  const loadClinicData = async () => {
    if (!isConnected()) {
      setLoadError("");
      setConnectedDoctors(getConnectedDoctors(patient));
      return;
    }
    setLoadError("");
    try {
      const [availRes, apptRes, docsRes] = await Promise.all([
        fetchAvailability(),
        fetchAppointments(),
        fetchSharedDoctors(),
      ]);
      const docsList = (docsRes?.doctors || []).map(normalizeConnectedDoctor);
      setConnectedDoctors(docsList);
      if (availRes?.slots) {
        setServerSlots(availRes.slots.map((s) => ({
          id: s.id,
          date: s.slot_date,
          time: s.slot_time,
          booked: Boolean(s.booked),
          doctorId: s.doctor_user_id,
          doctorName: s.doctor_name || "Connected clinician",
          doctorSpecialty: s.doctor_specialty || "Clinician",
          location: s.doctor_clinic || "MediSense Clinic",
          remote: true,
        })));
      }
      if (apptRes?.appointments) {
        setServerAppts(apptRes.appointments);
      }
    } catch (err) {
      setLoadError(err?.message || "Unable to load clinic schedule from MediSense server.");
    }
  };

  useEffect(() => {
    loadClinicData();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [patient.id, patient.careTeam]);

  const activeServerVisit = useMemo(() => {
    if (!serverAppts) return null;
    const confirmed = serverAppts.filter((a) => a.status === "confirmed" && a.visit_date >= todayISO());
    confirmed.sort((a, b) => (a.visit_date + a.visit_time).localeCompare(b.visit_date + b.visit_time));
    return confirmed[0] || null;
  }, [serverAppts]);

  const effectiveNextVisit = activeServerVisit
    ? {
        id: activeServerVisit.id,
        date: activeServerVisit.visit_date,
        time: activeServerVisit.visit_time,
        doctorId: activeServerVisit.doctor_id,
        doctorName: activeServerVisit.doctor_name,
        location: activeServerVisit.location,
        type: activeServerVisit.visit_type,
        remote: true,
      }
    : patient.nextVisit;

  const connectedDocIds = useMemo(
    () => new Set(connectedDoctors.flatMap((d) => [d.doctorUserId, d.doctorId, d.id].filter(Boolean))),
    [connectedDoctors]
  );

  const activeSlotsSource = isConnected() ? (serverSlots || []) : (data.availability || []);
  const freeSlots = activeSlotsSource
    .filter((s) => {
      if (s.booked) return false;
      if (connectedDoctors.length === 0) return false;
      if (!s.doctorId) return true;
      return connectedDocIds.has(s.doctorId);
    })
    .sort((a, b) => (a.date + a.time).localeCompare(b.date + b.time));
  const mySlot = activeSlotsSource.find((s) => s.booked && s.patientId === patient.id);

  const grouped = useMemo(() => {
    const byDate = {};
    freeSlots.forEach((s) => { (byDate[s.date] = byDate[s.date] || []).push(s); });
    return Object.entries(byDate).sort(([a], [b]) => a.localeCompare(b));
  }, [freeSlots]);

  const primaryDoc = connectedDoctors[0] || {};

  const requestSlot = async (slot) => {
    setRequesting(slot.id);
    try {
      const targetDoctorId = slot.doctorId || primaryDoc.doctorUserId || primaryDoc.doctorId || primaryDoc.id;
      const targetDoctorName = slot.doctorName || primaryDoc.name || "Connected clinician";
      let serverAppt = null;
      if (isConnected()) {
        const res = await bookAppointment({
          visitDate: slot.date,
          visitTime: slot.time,
          doctorId: targetDoctorId,
          doctorName: targetDoctorName,
          availabilitySlotId: slot.remote ? slot.id : undefined,
          visitType: "Follow-up",
          location: slot.location || primaryDoc.clinic || "MediSense Clinic",
        });
        serverAppt = res?.appointment || null;
      }

      const availability = (data.availability || []).map((s) => (s.id === slot.id ? { ...s, booked: true, patientId: patient.id } : s));
      const patients = data.patients.map((p) =>
        p.id === patient.id
          ? {
              ...p,
              nextVisit: {
                id: serverAppt?.id,
                date: slot.date,
                time: slot.time,
                doctorId: targetDoctorId,
                doctorName: targetDoctorName,
                location: slot.location || primaryDoc.clinic || "MediSense Clinic",
                type: "Follow-up",
              },
            }
          : p
      );
      await setData({ ...data, availability, patients });
      if (isConnected()) await loadClinicData();
      toast(`Visit booked for ${fmtDate(slot.date)} at ${to12h(slot.time)}`);
    } catch (err) {
      toast(err.message || "Could not book appointment", "warning");
    } finally {
      setRequesting(null);
    }
  };

  const cancelSlot = async () => {
    try {
      if (isConnected() && effectiveNextVisit?.id) {
        await cancelAppointment(effectiveNextVisit.id);
      }
      const availability = (data.availability || []).map((s) =>
        (mySlot && s.id === mySlot.id) || (effectiveNextVisit && s.date === effectiveNextVisit.date && s.time === effectiveNextVisit.time)
          ? { ...s, booked: false, patientId: null }
          : s
      );
      const patients = data.patients.map((p) => (p.id === patient.id ? { ...p, nextVisit: null } : p));
      await setData({ ...data, availability, patients });
      if (isConnected()) await loadClinicData();
      toast("Appointment cancelled", "warning");
    } catch (err) {
      toast(err.message || "Could not cancel appointment", "warning");
    }
  };

  const pastHistory = useMemo(() => {
    const localHist = patient.appointmentHistory || [];
    if (!serverAppts) return localHist;
    const remoteCompletedOrCancelled = serverAppts
      .filter((a) => a.status !== "confirmed")
      .map((a) => ({
        id: a.id,
        date: a.visit_date,
        time: a.visit_time,
        doctorName: a.doctor_name,
        type: a.visit_type,
        status: a.status.charAt(0).toUpperCase() + a.status.slice(1),
        notes: a.consultation_notes,
      }));
    const seen = new Set(remoteCompletedOrCancelled.map((x) => x.id));
    return [...remoteCompletedOrCancelled, ...localHist.filter((x) => !seen.has(x.id))];
  }, [serverAppts, patient.appointmentHistory]);

  return (
    <div>
      <Card className="p-5 mb-6" style={effectiveNextVisit ? { background: COLORS.mint } : {}}>
        <div className="text-[13px] font-medium" style={{ color: effectiveNextVisit ? COLORS.primaryDark : COLORS.inkSoft }}>Your next visit</div>
        {effectiveNextVisit ? (
          <div className="flex flex-wrap items-center justify-between gap-3 mt-2">
            <div className="flex items-center gap-3">
              <div className="w-11 h-11 rounded-[14px] flex items-center justify-center flex-shrink-0" style={{ background: COLORS.card }}>
                <CalendarDays size={18} color={COLORS.primary} />
              </div>
              <div>
                <div className="text-[17px] font-semibold">{fmtDateLong(effectiveNextVisit.date)}</div>
                <div className="text-[14px]" style={{ color: COLORS.inkSoft }}>
                  {to12h(effectiveNextVisit.time)} with {effectiveNextVisit.doctorName || primaryDoc.name || "Your clinician"}
                  {effectiveNextVisit.location ? ` · ${effectiveNextVisit.location}` : ""}
                </div>
              </div>
            </div>
            <ConfirmButton onConfirm={cancelSlot} label="Cancel visit" confirmLabel="Yes, cancel" variant="text" />
          </div>
        ) : (
          <div className="text-[15px] mt-2" style={{ color: COLORS.inkSoft }}>Not scheduled yet — request an open time below.</div>
        )}
      </Card>

      <div className="font-semibold text-[15px] mb-3">{primaryDoc.name ? `${primaryDoc.name}'s open times` : "Available clinic times"}</div>
      {loadError ? (
        <Card className="p-5 flex flex-wrap items-center justify-between gap-3">
          <div>
            <div className="font-semibold text-[14.5px]" style={{ color: COLORS.coral }}>Unable to load clinic schedule</div>
            <div className="text-[13px] mt-0.5" style={{ color: COLORS.inkSoft }}>{loadError}</div>
          </div>
          <button
            type="button"
            onClick={loadClinicData}
            className="text-[13px] font-semibold px-3.5 py-2 rounded-[10px] text-white"
            style={{ background: COLORS.primary }}
          >
            Retry
          </button>
        </Card>
      ) : connectedDoctors.length === 0 ? (
        <Card className="p-5 flex flex-wrap items-center justify-between gap-3">
          <div>
            <div className="font-semibold text-[14.5px]">No doctor connected</div>
            <div className="text-[13px] mt-0.5" style={{ color: COLORS.inkSoft }}>
              Accept a doctor invitation before scheduling appointments with a clinician.
            </div>
          </div>
          <button
            type="button"
            onClick={onOpenInvitations}
            className="text-[13px] font-semibold px-3.5 py-2 rounded-[10px] text-white"
            style={{ background: COLORS.primary }}
          >
            View invitations
          </button>
        </Card>
      ) : grouped.length === 0 ? (
        <Card className="p-5"><EmptyState icon={CalendarDays} title="No open times right now" body="Check back soon, or contact the clinic directly." /></Card>
      ) : (
        <div className="space-y-5">
          {grouped.map(([date, slots]) => (
            <div key={date}>
              <div className="text-[13px] font-semibold mb-2" style={{ color: COLORS.inkSoft }}>{fmtDateLong(date)}</div>
              <div className="grid sm:grid-cols-2 md:grid-cols-3 gap-3">
                {slots.map((slot) => (
                  <MotionCard key={slot.id} className="p-4 flex items-center justify-between">
                    <div>
                      <div className="flex items-center gap-2">
                        <Clock size={14} color={COLORS.inkSoft} />
                        <div className="text-[14px] font-medium">{to12h(slot.time)}</div>
                      </div>
                      {slot.doctorName && <div className="text-[11.5px] mt-0.5" style={{ color: COLORS.inkFaint }}>{slot.doctorName}</div>}
                    </div>
                    <button onClick={() => requestSlot(slot)} disabled={requesting === slot.id}
                      className="text-[12.5px] font-medium px-3.5 py-2 rounded-full text-white transition-transform active:scale-95 hover:opacity-90 disabled:opacity-50 focus:outline-none focus:ring-2 focus:ring-offset-1"
                      style={{ background: COLORS.primary, "--tw-ring-color": COLORS.primary }}>
                      {requesting === slot.id ? "Booking…" : "Request"}
                    </button>
                  </MotionCard>
                ))}
              </div>
            </div>
          ))}
        </div>
      )}

      {pastHistory.length > 0 && (
        <div className="mt-7">
          <div className="font-semibold text-[15px] mb-3">Past Visits & Consultation Notes</div>
          <div className="space-y-3">
            {pastHistory.map((h) => (
              <Card key={h.id} className="p-4">
                <div className="flex items-center justify-between flex-wrap gap-2">
                  <div className="text-[14.5px] font-semibold">{h.type || "Consultation"} · {h.doctorName || primaryDoc.name}</div>
                  <TrendPill direction={h.status === "Cancelled" ? "monitor" : "stable"} label={h.status || "Completed"} />
                </div>
                <div className="text-[12.5px] mt-0.5" style={{ color: COLORS.inkSoft }}>{fmtDateLong(h.date)}{h.time ? ` at ${to12h(h.time)}` : ""}</div>
                {h.notes && (
                  <div className="mt-2.5 p-3 rounded-[12px] text-[13px] flex items-start gap-2" style={{ background: COLORS.surface2 }}>
                    <FileText size={14} color={COLORS.primary} className="flex-shrink-0 mt-0.5" />
                    <span>{h.notes}</span>
                  </div>
                )}
              </Card>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

function CareTeam({ patient, updatePatient }) {
  const [form, setForm] = useState({ name: "", role: "" });
  const team = patient.careTeam || [];
  const add = async () => {
    if (!form.name) return;
    await updatePatient(patient.id, (p) => ({ ...p, careTeam: [...(p.careTeam || []), { id: uid(), name: form.name, role: form.role || "Caregiver", type: "caregiver" }] }));
    setForm({ name: "", role: "" }); toast("Added to care team");
  };
  const remove = async (id) => { await updatePatient(patient.id, (p) => ({ ...p, careTeam: p.careTeam.filter((m) => m.id !== id) })); };

  return (
    <Card className="p-5">
      <div className="font-semibold text-[15px] mb-4">Care Team</div>
      <div className="space-y-3 mb-5">
        {team.map((m) => (
          <div key={m.id} className="flex items-center justify-between py-2 border-b last:border-0" style={{ borderColor: COLORS.hair }}>
            <div><div className="text-[14px] font-medium">{m.name}</div><div className="text-[12.5px]" style={{ color: COLORS.inkSoft }}>{m.role}</div></div>
            {m.type !== "doctor" && <ConfirmButton onConfirm={() => remove(m.id)} label={`Remove ${m.name}`} confirmLabel="Remove" variant="text" />}
          </div>
        ))}
      </div>
      <div className="flex flex-wrap items-end gap-3 p-3 rounded-[16px]" style={{ background: COLORS.surface2 }}>
        <Field label="Name" value={form.name} onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))} />
        <Field label="Role (e.g. Specialist, Caregiver)" value={form.role} onChange={(e) => setForm((f) => ({ ...f, role: e.target.value }))} />
        <button onClick={add} className="flex items-center gap-1.5 text-[13.5px] font-medium px-4 py-2.5 rounded-full text-white" style={{ background: COLORS.primary }}><UserPlus size={14} /> Add</button>
      </div>
    </Card>
  );
}

const SHARE_CATEGORIES = [
  { key: "medications", label: "Medications" },
  { key: "vitals", label: "Vitals" },
  { key: "glucose", label: "Glucose" },
  { key: "activity", label: "Activity" },
  { key: "sleep", label: "Sleep" },
  { key: "nutrition", label: "Nutrition" },
  { key: "records", label: "Medical Records" },
];

function Sharing({ patient, updatePatient, onOpenInvitations, onRelationshipChange }) {
  const shares = patient.healthShares || [];
  const [remoteCaregivers, setRemoteCaregivers] = useState([]);
  const [remoteDoctors, setRemoteDoctors] = useState([]);
  const [inviteEmail, setInviteEmail] = useState("");
  const [inviteName, setInviteName] = useState("");
  const [inviteRole, setInviteRole] = useState("Family Caregiver");
  const [inviting, setInviting] = useState(false);

  const loadRemoteCaregivers = () => {
    if (!isConnected()) return;
    listCaregivers()
      .then((res) => setRemoteCaregivers(res.caregivers || []))
      .catch(() => {});
  };

  const loadRemoteDoctors = () => {
    if (!isConnected()) return;
    fetchSharedDoctors()
      .then((res) => setRemoteDoctors((res.doctors || []).map(normalizeConnectedDoctor)))
      .catch(() => {});
  };

  useEffect(() => {
    loadRemoteCaregivers();
    loadRemoteDoctors();
  }, [patient.id]);

  const toggleCategory = async (shareId, key) => {
    await updatePatient(patient.id, (p) => ({
      ...p, healthShares: (p.healthShares || []).map((s) => (s.id === shareId ? { ...s, categories: { ...s.categories, [key]: !s.categories[key] } } : s)),
    }));
  };
  const revoke = async (shareId) => {
    await updatePatient(patient.id, (p) => ({ ...p, healthShares: (p.healthShares || []).filter((s) => s.id !== shareId) }));
    toast("Access revoked", "warning");
  };

  const toggleRemoteDoctorPerm = async (doc, key) => {
    const next = { ...doc.permissions, [key]: !doc.permissions?.[key] };
    try {
      await updateDoctorPermissions(doc.doctorUserId, next);
      setRemoteDoctors((prev) => prev.map((x) => (x.doctorUserId === doc.doctorUserId ? { ...x, permissions: next } : x)));
      onRelationshipChange?.();
      toast("Doctor permissions updated");
    } catch (err) {
      toast(err.message || "Could not update doctor permissions", "warning");
    }
  };

  const revokeRemoteDoctor = async (doctorUserId) => {
    try {
      await revokeDoctorRelationship(doctorUserId);
      setRemoteDoctors((prev) => prev.filter((x) => x.doctorUserId !== doctorUserId));
      onRelationshipChange?.();
      toast("Doctor access revoked", "warning");
    } catch (err) {
      toast(err.message || "Could not revoke doctor access", "warning");
    }
  };

  const toggleRemotePerm = async (cg, key) => {
    const next = { ...cg.permissions, [key]: !cg.permissions?.[key] };
    try {
      await updateCaregiverPermissions(cg.id, next);
      setRemoteCaregivers((prev) => prev.map((x) => (x.id === cg.id ? { ...x, permissions: next } : x)));
      toast("Caregiver permissions updated");
    } catch (err) {
      toast(err.message || "Could not update permissions");
    }
  };

  const revokeRemote = async (id) => {
    try {
      await revokeCaregiver(id);
      setRemoteCaregivers((prev) => prev.filter((x) => x.id !== id));
      toast("Caregiver access revoked", "warning");
    } catch (err) {
      toast(err.message || "Could not revoke caregiver");
    }
  };

  const sendInvite = async () => {
    if (!inviteEmail.trim()) return;
    if (isConnected()) {
      setInviting(true);
      try {
        await inviteCaregiver({
          email: inviteEmail.trim(),
          name: inviteName.trim() || undefined,
          role: inviteRole.trim() || "Family Caregiver",
          permissions: { medications: true, vitals: true, glucose: false, activity: false, sleep: false, nutrition: false, records: false },
        });
        setInviteEmail("");
        setInviteName("");
        loadRemoteCaregivers();
        toast("Caregiver invited with server-enforced permissions");
      } catch (err) {
        toast(err.message || "Invite failed");
      } finally {
        setInviting(false);
      }
      return;
    }

    await updatePatient(patient.id, (p) => ({
      ...p,
      healthShares: [
        ...(p.healthShares || []),
        {
          id: uid(),
          granteeName: inviteName.trim() || inviteEmail.trim(),
          granteeType: "caregiver",
          categories: { medications: true, vitals: false, glucose: false, activity: false, sleep: false, nutrition: false, records: false },
          until: null,
          ongoing: true,
          grantedDate: todayISO(),
        },
      ],
    }));
    setInviteEmail("");
    setInviteName("");
    toast("Caregiver share added locally");
  };

  return (
    <div>
      <p className="text-[13px] mb-5" style={{ color: COLORS.inkSoft }}>
        Choose exactly which data categories each doctor or caregiver can access. Server-enforced permissions ensure unauthorized categories are never exposed.
      </p>

      {remoteDoctors.length > 0 ? (
        <div className="mb-5 space-y-4">
          <div className="text-[13px] font-semibold" style={{ color: COLORS.inkSoft }}>Connected Doctors (Consent-Authorized)</div>
          {remoteDoctors.map((doc) => (
            <Card key={doc.relationshipId || doc.doctorUserId} className="p-5">
              <div className="flex items-center justify-between gap-2 mb-3 flex-wrap">
                <div>
                  <div className="font-semibold text-[15px] flex items-center gap-2">
                    {doc.doctorName}
                    <TrendPill direction="stable" label={doc.status} />
                  </div>
                  <div className="text-[12.5px]" style={{ color: COLORS.inkSoft }}>
                    {[doc.specialty, doc.clinic, doc.doctorEmail].filter(Boolean).join(" · ")}
                  </div>
                  {doc.consentGrantedAt && (
                    <div className="text-[11.5px] mt-0.5" style={{ color: COLORS.inkFaint }}>
                      Consent granted: {String(doc.consentGrantedAt).slice(0, 10)}
                    </div>
                  )}
                </div>
                <ConfirmButton onConfirm={() => revokeRemoteDoctor(doc.doctorUserId)} label="Revoke access" confirmLabel="Revoke" variant="text" />
              </div>
              <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                {SHARE_CATEGORIES.map((c) => (
                  <label key={c.key} className="flex items-center gap-2 px-3 py-2 rounded-[12px]" style={{ background: COLORS.surface2 }}>
                    <input type="checkbox" checked={!!doc.permissions?.[c.key]} onChange={() => toggleRemoteDoctorPerm(doc, c.key)} className="w-4 h-4" style={{ accentColor: COLORS.primary }} />
                    <span className="text-[13px]">{c.label}</span>
                  </label>
                ))}
              </div>
            </Card>
          ))}
        </div>
      ) : isConnected() && (
        <Card className="p-5 mb-5 flex flex-wrap items-center justify-between gap-3">
          <div>
            <div className="font-semibold text-[15px]">No doctor connected</div>
            <div className="text-[13px] mt-0.5" style={{ color: COLORS.inkSoft }}>
              Doctor access begins only after you accept an invitation from your clinician.
            </div>
          </div>
          <button
            type="button"
            onClick={onOpenInvitations}
            className="text-[13px] font-semibold px-3.5 py-2 rounded-[10px] text-white"
            style={{ background: COLORS.primary }}
          >
            View invitations
          </button>
        </Card>
      )}

      <Card className="p-5 mb-5">
        <div className="font-semibold text-[15px] mb-3">Invite a Family Member or Caregiver</div>
        <div className="grid sm:grid-cols-3 gap-3">
          <Field label="Caregiver email" type="email" value={inviteEmail} onChange={(e) => setInviteEmail(e.target.value)} placeholder="caregiver@example.com" />
          <Field label="Name" value={inviteName} onChange={(e) => setInviteName(e.target.value)} placeholder="Priya Johnson" />
          <Field label="Relationship" value={inviteRole} onChange={(e) => setInviteRole(e.target.value)} placeholder="Spouse, Parent, Nurse" />
        </div>
        <button onClick={sendInvite} disabled={!inviteEmail.trim() || inviting}
          className="mt-3 flex items-center gap-1.5 text-[13.5px] font-medium px-4 py-2.5 rounded-full text-white disabled:opacity-40" style={{ background: COLORS.primary }}>
          <UserPlus size={14} /> {inviting ? "Sending invite…" : "Invite caregiver"}
        </button>
      </Card>

      {remoteCaregivers.length > 0 && (
        <div className="mb-5 space-y-4">
          <div className="text-[13px] font-semibold" style={{ color: COLORS.inkSoft }}>Server-Synced Caregivers</div>
          {remoteCaregivers.map((cg) => (
            <Card key={cg.id} className="p-5">
              <div className="flex items-center justify-between gap-2 mb-3 flex-wrap">
                <div>
                  <div className="font-semibold text-[15px] flex items-center gap-2">
                    {cg.caregiver_name || cg.caregiver_email}
                    <TrendPill direction={cg.status === "active" ? "stable" : "monitor"} label={cg.status} />
                  </div>
                  <div className="text-[12.5px]" style={{ color: COLORS.inkSoft }}>{cg.caregiver_email} · {cg.relationship_role}</div>
                </div>
                <ConfirmButton onConfirm={() => revokeRemote(cg.id)} label="Revoke access" confirmLabel="Revoke" variant="text" />
              </div>
              <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                {SHARE_CATEGORIES.map((c) => (
                  <label key={c.key} className="flex items-center gap-2 px-3 py-2 rounded-[12px]" style={{ background: COLORS.surface2 }}>
                    <input type="checkbox" checked={!!cg.permissions?.[c.key]} onChange={() => toggleRemotePerm(cg, c.key)} className="w-4 h-4" style={{ accentColor: COLORS.primary }} />
                    <span className="text-[13px]">{c.label}</span>
                  </label>
                ))}
              </div>
            </Card>
          ))}
        </div>
      )}

      {shares.length === 0 && remoteCaregivers.length === 0 && remoteDoctors.length === 0 ? (
        <Card className="p-5"><EmptyState icon={ShieldCheck} title="No shared access yet" body="Invite a caregiver above, or accept a clinician's invitation in Doctor Invitations." /></Card>
      ) : shares.map((s) => (
        <Card key={s.id} className="p-5 mb-4">
          <div className="flex items-center justify-between mb-3">
            <div>
              <div className="font-semibold text-[15px]">{s.granteeName}</div>
              <div className="text-[12.5px]" style={{ color: COLORS.inkSoft }}>{s.ongoing ? "Ongoing access" : `Until ${s.until}`} · granted {s.grantedDate}</div>
            </div>
            <ConfirmButton onConfirm={() => revoke(s.id)} label="Revoke access" confirmLabel="Revoke" variant="text" />
          </div>
          <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
            {SHARE_CATEGORIES.map((c) => (
              <label key={c.key} className="flex items-center gap-2 px-3 py-2 rounded-[12px]" style={{ background: COLORS.surface2 }}>
                <input type="checkbox" checked={!!s.categories[c.key]} onChange={() => toggleCategory(s.id, c.key)} className="w-4 h-4" style={{ accentColor: COLORS.primary }} />
                <span className="text-[13px]">{c.label}</span>
              </label>
            ))}
          </div>
        </Card>
      ))}
    </div>
  );
}

export default function CareHub({ data, setData, patient, updatePatient, initialSection, onConsumeParams }) {
  const [tab, setTab] = useState(initialSection || "appointments");
  const [connectedDoctors, setConnectedDoctors] = useState(() => getConnectedDoctors(patient));
  const [pendingInvitesCount, setPendingInvitesCount] = useState(0);
  const [selectedDocIdx, setSelectedDocIdx] = useState(0);

  const refreshCareRelationships = () => {
    if (!isConnected()) {
      setConnectedDoctors(getConnectedDoctors(patient));
      const localPending = (data?.doctorInvitations || []).filter(
        (inv) => (!inv.patientId || inv.patientId === patient.id) && effectiveInviteStatus(inv) === "pending"
      ).length;
      setPendingInvitesCount(localPending);
      return;
    }
    fetchSharedDoctors()
      .then((res) => setConnectedDoctors((res?.doctors || []).map(normalizeConnectedDoctor)))
      .catch(() => {});
    fetchPatientInvitations()
      .then((res) => setPendingInvitesCount((res?.invitations || []).filter((inv) => inv.status === "pending").length))
      .catch(() => {});
  };

  useEffect(() => {
    refreshCareRelationships();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [patient.id, patient.careTeam, data?.doctorInvitations]);

  React.useEffect(() => {
    if (initialSection) { setTab(initialSection); onConsumeParams?.(); }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialSection]);

  const activeMessageDoctor = connectedDoctors[selectedDocIdx] || connectedDoctors[0] || null;

  return (
    <div>
      <Heading size={26} className="mb-4">Care Coordination</Heading>
      <div className="flex md:flex-wrap gap-1.5 overflow-x-auto md:overflow-visible pb-2 mb-5 -mx-1 px-1" style={{ scrollbarWidth: "none" }}>
        {TABS.map((t) => {
          const Icon = t.icon;
          const active = tab === t.id;
          const msgUnread = t.id === "messages" ? unreadCount(patient.messages, "patient") : 0;
          const invCount = t.id === "invitations" ? pendingInvitesCount : 0;
          return (
            <button
              key={t.id}
              onClick={() => setTab(t.id)}
              className="relative flex items-center gap-1.5 px-3.5 py-2 rounded-[10px] text-[13px] font-medium flex-shrink-0 transition-colors focus:outline-none focus:ring-2 focus:ring-offset-1"
              style={{
                background: active ? COLORS.primary : COLORS.surface2,
                color: active ? "white" : COLORS.inkSoft,
                "--tw-ring-color": COLORS.primary,
              }}
            >
              <Icon size={14} strokeWidth={2.2} /> {t.label}
              {invCount > 0 && (
                <span className="px-1.5 py-0.2 rounded-full text-[11px] font-semibold" style={{ background: active ? "rgba(255,255,255,0.25)" : COLORS.warningSoft, color: active ? "white" : COLORS.amber }}>
                  {invCount}
                </span>
              )}
              {msgUnread > 0 && <span className="w-1.5 h-1.5 rounded-full flex-shrink-0" style={{ background: active ? "white" : COLORS.coral }} />}
            </button>
          );
        })}
      </div>
      {tab === "appointments" && <Appointments data={data} setData={setData} patient={patient} onOpenInvitations={() => setTab("invitations")} />}
      {tab === "invitations" && (
        <DoctorInvitations
          data={data}
          setData={setData}
          patient={patient}
          updatePatient={updatePatient}
          onAccepted={refreshCareRelationships}
          onOpenDoctors={() => setTab("doctors")}
        />
      )}
      {tab === "doctors" && (
        <Doctors
          data={data}
          setData={setData}
          patient={patient}
          onOpenInvitations={() => setTab("invitations")}
          onManageSharing={() => setTab("sharing")}
          onRelationshipChange={refreshCareRelationships}
        />
      )}
      {tab === "messages" && (
        connectedDoctors.length === 0 ? (
          <Card className="p-6 text-center space-y-3">
            <div className="font-semibold text-[16px]">No doctor connected</div>
            <p className="text-[13px] max-w-md mx-auto" style={{ color: COLORS.inkSoft }}>
              Direct messaging is enabled after you accept an invitation from a physician.
            </p>
            <button
              type="button"
              onClick={() => setTab("invitations")}
              className="text-[13px] font-semibold px-4 py-2 rounded-[10px] text-white"
              style={{ background: COLORS.primary }}
            >
              View invitations
            </button>
          </Card>
        ) : (
          <div className="space-y-3">
            {connectedDoctors.length > 1 && (
              <div className="flex flex-wrap gap-2">
                {connectedDoctors.map((doc, idx) => (
                  <button
                    key={doc.doctorId || doc.id || idx}
                    type="button"
                    onClick={() => setSelectedDocIdx(idx)}
                    className="text-[12.5px] font-medium px-3 py-1.5 rounded-[10px] border"
                    style={{
                      borderColor: selectedDocIdx === idx ? COLORS.primary : COLORS.hair,
                      background: selectedDocIdx === idx ? COLORS.primarySoft : COLORS.card,
                      color: selectedDocIdx === idx ? COLORS.primaryDark : COLORS.inkSoft,
                    }}
                  >
                    {doc.name}
                  </button>
                ))}
              </div>
            )}
            <MessageThread
              patient={patient}
              updatePatient={updatePatient}
              viewerSender="patient"
              otherName={activeMessageDoctor?.name || "Connected clinician"}
              otherSubtitle={activeMessageDoctor?.specialty}
            />
          </div>
        )
      )}
      {tab === "team" && <CareTeam patient={patient} updatePatient={updatePatient} />}
      {tab === "sharing" && (
        <Sharing
          patient={patient}
          updatePatient={updatePatient}
          onOpenInvitations={() => setTab("invitations")}
          onRelationshipChange={refreshCareRelationships}
        />
      )}
    </div>
  );
}
