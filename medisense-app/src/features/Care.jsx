import React, { useEffect, useState, useMemo } from "react";
import { Users, CalendarDays, UserPlus, ShieldCheck, Clock, Stethoscope, Mail, Phone, MessageCircle, FileText } from "lucide-react";
import {
  COLORS, Card, MotionCard, Heading, EmptyState, Field, ConfirmButton, TrendPill,
  fmtDate, fmtDateLong, to12h, toast, uid, todayISO,
} from "../shared.jsx";
import { MessageThread, unreadCount } from "./Messaging.jsx";
import {
  isConnected, listCaregivers, inviteCaregiver, updateCaregiverPermissions, revokeCaregiver,
  fetchAppointments, bookAppointment, cancelAppointment,
  fetchAvailability, fetchClinicDoctors, fetchSharedDoctors, shareWithDoctor, revokeDoctorShare,
} from "../apiStorage.js";

/* =========================================================================
   Care module — Doctors · Appointments · Care Team · Health Data Sharing
   ========================================================================= */

const TABS = [
  { id: "appointments", label: "Appointments", icon: CalendarDays },
  { id: "doctors", label: "Doctors", icon: Stethoscope },
  { id: "messages", label: "Messages", icon: MessageCircle },
  { id: "team", label: "Care Team", icon: Users },
  { id: "sharing", label: "Shared Health Data", icon: ShieldCheck },
];

function Doctors({ data }) {
  const [clinicDoctors, setClinicDoctors] = useState(null);

  useEffect(() => {
    if (!isConnected()) return;
    let active = true;
    fetchClinicDoctors()
      .then((res) => {
        if (active && Array.isArray(res?.doctors)) {
          setClinicDoctors(res.doctors);
        }
      })
      .catch(() => {});
    return () => { active = false; };
  }, []);

  const fallbackDocs = data.doctors?.length ? data.doctors : data.doctor ? [data.doctor] : [];
  const docs = clinicDoctors && clinicDoctors.length > 0 ? clinicDoctors : fallbackDocs;
  if (docs.length === 0) {
    return <Card className="p-5"><EmptyState icon={Stethoscope} title="No clinicians linked" body="Doctors registered in your MediSense clinic will appear here." /></Card>;
  }
  return (
    <div className="space-y-3">
      {docs.map((doc) => (
        <Card key={doc.id || doc.userId || doc.email} className="p-5">
          <div className="flex items-center gap-4">
            <div className="w-14 h-14 rounded-full flex items-center justify-center flex-shrink-0" style={{ background: `linear-gradient(135deg, ${COLORS.primary}, ${COLORS.lavender})` }}>
              <Stethoscope size={22} color="white" />
            </div>
            <div>
              <div className="font-semibold text-[17px]">{doc.name}</div>
              <div className="text-[13.5px]" style={{ color: COLORS.inkSoft }}>{doc.specialty}{doc.clinic ? ` · ${doc.clinic}` : ""}</div>
            </div>
          </div>
          <div className="flex flex-wrap gap-4 mt-4 text-[13px]" style={{ color: COLORS.inkSoft }}>
            {doc.email && <span className="flex items-center gap-1.5"><Mail size={13} /> {doc.email}</span>}
            {doc.phone && <span className="flex items-center gap-1.5"><Phone size={13} /> {doc.phone}</span>}
          </div>
        </Card>
      ))}
    </div>
  );
}

function Appointments({ data, setData, patient }) {
  const [requesting, setRequesting] = useState(null);
  const [serverSlots, setServerSlots] = useState(null);
  const [serverAppts, setServerAppts] = useState(null);
  const [clinicDoctors, setClinicDoctors] = useState([]);

  const loadClinicData = async () => {
    if (!isConnected()) return;
    try {
      const [availRes, apptRes, docsRes] = await Promise.all([
        fetchAvailability().catch(() => null),
        fetchAppointments().catch(() => null),
        fetchClinicDoctors().catch(() => null),
      ]);
      if (availRes?.slots) {
        setServerSlots(availRes.slots.map((s) => ({
          id: s.id,
          date: s.slot_date,
          time: s.slot_time,
          booked: Boolean(s.booked),
          doctorId: s.doctor_user_id,
          doctorName: s.doctor_name || data.doctor?.name,
          doctorSpecialty: s.doctor_specialty || data.doctor?.specialty,
          location: s.doctor_clinic || "MediSense Clinic",
          remote: true,
        })));
      }
      if (apptRes?.appointments) {
        setServerAppts(apptRes.appointments);
      }
      if (docsRes?.doctors) {
        setClinicDoctors(docsRes.doctors);
      }
    } catch {}
  };

  useEffect(() => {
    loadClinicData();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [patient.id]);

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

  const activeSlotsSource = serverSlots !== null ? serverSlots : (data.availability || []);
  const freeSlots = activeSlotsSource.filter((s) => !s.booked).sort((a, b) => (a.date + a.time).localeCompare(b.date + b.time));
  const mySlot = activeSlotsSource.find((s) => s.booked && s.patientId === patient.id);

  const grouped = useMemo(() => {
    const byDate = {};
    freeSlots.forEach((s) => { (byDate[s.date] = byDate[s.date] || []).push(s); });
    return Object.entries(byDate).sort(([a], [b]) => a.localeCompare(b));
  }, [freeSlots]);

  const primaryDoc = clinicDoctors[0] || data.doctor || {};

  const requestSlot = async (slot) => {
    setRequesting(slot.id);
    try {
      const targetDoctorId = slot.doctorId || primaryDoc.userId || primaryDoc.id;
      const targetDoctorName = slot.doctorName || primaryDoc.name || "MediSense Physician";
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
      {grouped.length === 0 ? (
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

function Sharing({ patient, updatePatient }) {
  const shares = patient.healthShares || [];
  const [remoteCaregivers, setRemoteCaregivers] = useState([]);
  const [remoteDoctors, setRemoteDoctors] = useState([]);
  const [clinicDoctors, setClinicDoctors] = useState([]);
  const [doctorEmail, setDoctorEmail] = useState("");
  const [sharingDoctor, setSharingDoctor] = useState(false);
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
      .then((res) => setRemoteDoctors(res.doctors || []))
      .catch(() => {});
    fetchClinicDoctors()
      .then((res) => setClinicDoctors(res.doctors || []))
      .catch(() => {});
  };

  useEffect(() => {
    loadRemoteCaregivers();
    loadRemoteDoctors();
  }, []);

  const toggleCategory = async (shareId, key) => {
    await updatePatient(patient.id, (p) => ({
      ...p, healthShares: (p.healthShares || []).map((s) => (s.id === shareId ? { ...s, categories: { ...s.categories, [key]: !s.categories[key] } } : s)),
    }));
  };
  const revoke = async (shareId) => {
    await updatePatient(patient.id, (p) => ({ ...p, healthShares: (p.healthShares || []).filter((s) => s.id !== shareId) }));
    toast("Access revoked", "warning");
  };

  const grantDoctorAccess = async () => {
    if (!doctorEmail.trim()) return;
    setSharingDoctor(true);
    try {
      const perms = { medications: true, vitals: true, glucose: true, activity: false, sleep: false, nutrition: false, records: true };
      const res = await shareWithDoctor(doctorEmail.trim(), perms);
      setDoctorEmail("");
      loadRemoteDoctors();
      toast(`Shared health data with ${res.doctorName || doctorEmail.trim()}`);
    } catch (err) {
      toast(err.message || "Could not share with doctor", "warning");
    } finally {
      setSharingDoctor(false);
    }
  };

  const toggleRemoteDoctorPerm = async (doc, key) => {
    const next = { ...doc.permissions, [key]: !doc.permissions?.[key] };
    try {
      await shareWithDoctor(doc.doctorEmail, next);
      setRemoteDoctors((prev) => prev.map((x) => (x.doctorUserId === doc.doctorUserId ? { ...x, permissions: next } : x)));
      toast("Doctor permissions updated");
    } catch (err) {
      toast(err.message || "Could not update doctor permissions", "warning");
    }
  };

  const revokeRemoteDoctor = async (doctorUserId) => {
    try {
      await revokeDoctorShare(doctorUserId);
      setRemoteDoctors((prev) => prev.filter((x) => x.doctorUserId !== doctorUserId));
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

      {isConnected() && (
        <Card className="p-5 mb-5">
          <div className="font-semibold text-[15px] mb-3">Share Health Data with a Clinic Doctor</div>
          <div className="grid sm:grid-cols-2 gap-3">
            <Field label="Doctor email" type="email" value={doctorEmail} onChange={(e) => setDoctorEmail(e.target.value)} placeholder="dr.chen@medisense.demo" />
            {clinicDoctors.length > 0 && (
              <div>
                <div className="text-[12.5px] font-medium mb-1.5" style={{ color: COLORS.inkSoft }}>Or choose registered physician</div>
                <select
                  value=""
                  onChange={(e) => e.target.value && setDoctorEmail(e.target.value)}
                  className="w-full px-3 py-2.5 rounded-[12px] border text-[13.5px] outline-none"
                  style={{ borderColor: COLORS.hair, background: COLORS.card, color: COLORS.ink }}
                >
                  <option value="">Select clinic doctor…</option>
                  {clinicDoctors.map((d) => (
                    <option key={d.id || d.email} value={d.email}>{d.name} ({d.specialty})</option>
                  ))}
                </select>
              </div>
            )}
          </div>
          <button onClick={grantDoctorAccess} disabled={!doctorEmail.trim() || sharingDoctor}
            className="mt-3 flex items-center gap-1.5 text-[13.5px] font-medium px-4 py-2.5 rounded-full text-white disabled:opacity-40" style={{ background: COLORS.primary }}>
            <Stethoscope size={14} /> {sharingDoctor ? "Sharing…" : "Grant doctor access"}
          </button>
        </Card>
      )}

      {remoteDoctors.length > 0 && (
        <div className="mb-5 space-y-4">
          <div className="text-[13px] font-semibold" style={{ color: COLORS.inkSoft }}>Authorized Doctors (Server-Synced)</div>
          {remoteDoctors.map((doc) => (
            <Card key={doc.relationshipId} className="p-5">
              <div className="flex items-center justify-between gap-2 mb-3 flex-wrap">
                <div>
                  <div className="font-semibold text-[15px] flex items-center gap-2">
                    {doc.doctorName}
                    <TrendPill direction="stable" label={doc.status} />
                  </div>
                  <div className="text-[12.5px]" style={{ color: COLORS.inkSoft }}>{doc.specialty} · {doc.doctorEmail}</div>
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
        <Card className="p-5"><EmptyState icon={ShieldCheck} title="No shared access yet" body="Invite a caregiver above or grant access to your doctor." /></Card>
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
  React.useEffect(() => {
    if (initialSection) { setTab(initialSection); onConsumeParams?.(); }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialSection]);

  return (
    <div>
      <Heading size={26} className="mb-4">Care Coordination</Heading>
      <div className="flex gap-1.5 overflow-x-auto pb-2 mb-5 -mx-1 px-1" style={{ scrollbarWidth: "none" }}>
        {TABS.map((t) => {
          const Icon = t.icon;
          const active = tab === t.id;
          const badge = t.id === "messages" ? unreadCount(patient.messages, "patient") : 0;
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
              {badge > 0 && <span className="w-1.5 h-1.5 rounded-full flex-shrink-0" style={{ background: active ? "white" : COLORS.coral }} />}
            </button>
          );
        })}
      </div>
      {tab === "appointments" && <Appointments data={data} setData={setData} patient={patient} />}
      {tab === "doctors" && <Doctors data={data} />}
      {tab === "messages" && <MessageThread patient={patient} updatePatient={updatePatient} viewerSender="patient" otherName={data.doctor?.name || "Your clinician"} otherSubtitle={data.doctor?.specialty} />}
      {tab === "team" && <CareTeam patient={patient} updatePatient={updatePatient} />}
      {tab === "sharing" && <Sharing patient={patient} updatePatient={updatePatient} />}
    </div>
  );
}
