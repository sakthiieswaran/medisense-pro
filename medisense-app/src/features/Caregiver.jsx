import React, { useEffect, useState } from "react";
import {
  Users, Pill, AlertTriangle, HeartPulse, PhoneCall, ShieldCheck, CheckCircle2,
  Activity as ActivityIcon, Moon, FileText, RefreshCw, CalendarDays, Bell, Lock,
} from "lucide-react";
import {
  COLORS, Card, Heading, EmptyState, StatTile, StatusPill, PinnedCardHeader,
  fmtDate, fmtDateLong, to12h, todayISO, addDays, toast, round1,
} from "../shared.jsx";
import { todaysSchedule, computeAdherence } from "../data/seed.js";
import { VITAL_METRICS, metricSeries, seriesStats } from "../data/healthRecords.js";
import { fetchCaregiverPatients, acceptCaregiverInvite, isConnected } from "../apiStorage.js";

/* =========================================================================
   Caregiver Portal — Least-privilege shared view for family/caregivers
   Displays only health categories explicitly authorized by the patient.
   ========================================================================= */

function parseEmergencyContact(raw) {
  if (!raw) return null;
  if (typeof raw === "string") {
    const clean = raw.trim();
    return clean ? { name: clean, relation: "", phone: "" } : null;
  }
  return raw?.name ? raw : null;
}

function AuthorizedPatientView({ entry }) {
  const { patientName, permissions = {}, data: patient } = entry;
  if (!patient) {
    return (
      <Card className="p-5">
        <EmptyState icon={Users} title="Waiting for patient data" body="Ask the patient to open MediSense once to sync their latest records." />
      </Card>
    );
  }

  const emergency = parseEmergencyContact(patient.emergencyContact);
  const grantedKeys = Object.entries(permissions).filter(([, v]) => Boolean(v)).map(([k]) => k);
  const schedule = permissions.medications ? todaysSchedule({ medications: patient.medications || [], logs: patient.logs || [] }) : [];
  const adherence7 = permissions.medications && (patient.logs || []).length ? computeAdherence(patient.logs, 7) : null;
  const missedRecent = permissions.medications
    ? (patient.logs || []).filter((l) => l.status === "Missed" && l.date >= addDays(todayISO(), -14))
    : [];
  const notifications = (patient.notifications || []).slice(0, 5);

  const vitalKeys = [];
  if (permissions.vitals) vitalKeys.push("heartRate", "bloodPressure", "bloodOxygen", "temperature");
  if (permissions.glucose) vitalKeys.push("glucose");

  const latestAct = permissions.activity && patient.activity?.length ? patient.activity[patient.activity.length - 1] : null;
  const latestSleep = permissions.sleep && patient.sleep?.length ? patient.sleep[patient.sleep.length - 1] : null;
  const showAppointments = permissions.appointments !== false && (patient.nextVisit || patient.appointmentHistory?.length > 0);

  return (
    <div className="space-y-5">
      <Card className="p-5">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <Heading size={22}>{patientName || patient.name}</Heading>
            <div className="text-[13px] mt-1" style={{ color: COLORS.inkSoft }}>
              {patient.age ? `Age ${patient.age} · ` : ""}Authorized permissions
            </div>
            <div className="flex flex-wrap gap-1.5 mt-2.5">
              {grantedKeys.length === 0 ? (
                <span className="text-[12px]" style={{ color: COLORS.inkSoft }}>No categories shared yet</span>
              ) : (
                grantedKeys.map((k) => (
                  <span key={k} className="text-[11.5px] font-medium px-2.5 py-0.5 rounded-full capitalize" style={{ background: COLORS.mint, color: COLORS.primaryDark }}>
                    {k}
                  </span>
                ))
              )}
            </div>
          </div>

          {emergency && (
            <div className="p-3 rounded-[14px] text-[13px] w-full sm:w-auto" style={{ background: COLORS.surface2 }}>
              <div className="text-[11px] font-semibold uppercase tracking-wide" style={{ color: COLORS.inkSoft }}>Emergency Contact</div>
              <div className="font-medium mt-0.5">{emergency.name}{emergency.relation ? ` (${emergency.relation})` : ""}</div>
              {emergency.phone && (
                <a href={`tel:${emergency.phone}`} className="inline-flex items-center gap-1 text-[12.5px] font-medium mt-1" style={{ color: COLORS.primary }}>
                  <PhoneCall size={12} /> {emergency.phone}
                </a>
              )}
            </div>
          )}
        </div>
      </Card>

      {permissions.medications && (
        <>
          <div className="grid grid-cols-1 min-[380px]:grid-cols-3 gap-3">
            <StatTile label="Active Medications" value={(patient.medications || []).filter((m) => m.active).length} />
            <StatTile label="7d Adherence" value={adherence7 != null ? `${adherence7}%` : "—"} />
            <StatTile label="Missed Doses (14d)" value={missedRecent.length} accent={missedRecent.length ? COLORS.coral : undefined} />
          </div>

          <Card className="p-5">
            <PinnedCardHeader icon={Pill} label="Today's Medication Schedule" tint={COLORS.mint} fg={COLORS.primaryDark} meta={todayISO()} />
            {schedule.length === 0 ? (
              <EmptyState icon={Pill} title="No medications scheduled today" body="No active scheduled doses for this patient today." />
            ) : (
              <div className="space-y-2.5">
                {schedule.map((s, idx) => (
                  <div key={`${s.medId}-${s.time}-${idx}`} className="flex items-center justify-between gap-2 py-2 border-b last:border-0" style={{ borderColor: COLORS.hair }}>
                    <div className="min-w-0">
                      <div className="text-[14px] font-medium truncate">{s.name} · {s.dosage}</div>
                      <div className="text-[12px]" style={{ color: COLORS.inkSoft }}>{to12h(s.time)}</div>
                    </div>
                    <StatusPill status={s.status} />
                  </div>
                ))}
              </div>
            )}
          </Card>

          {missedRecent.length > 0 && (
            <Card className="p-5">
              <PinnedCardHeader icon={AlertTriangle} label="Recent Missed-Dose Alerts" tint={COLORS.dangerSoft} fg={COLORS.coral} />
              <div className="space-y-2">
                {missedRecent.slice(0, 6).map((l, i) => (
                  <div key={l.id || i} className="text-[13px] flex flex-wrap items-center justify-between gap-2 py-1.5 border-b last:border-0" style={{ borderColor: COLORS.hair }}>
                    <span className="font-medium">{l.medName} ({l.dosage})</span>
                    <span style={{ color: COLORS.coral }}>{fmtDate(l.date)} · {to12h(l.scheduledTime)}</span>
                  </div>
                ))}
              </div>
            </Card>
          )}
        </>
      )}

      {notifications.length > 0 && (
        <Card className="p-5">
          <PinnedCardHeader icon={Bell} label="Care Notifications & Alerts" tint={COLORS.warningSoft} fg={COLORS.amber} />
          <div className="space-y-2">
            {notifications.map((n, idx) => (
              <div key={n.id || idx} className="flex items-start justify-between gap-3 py-2 border-b last:border-0 text-[13px]" style={{ borderColor: COLORS.hair }}>
                <span>{n.message}</span>
                <span className="text-[11.5px] flex-shrink-0" style={{ color: COLORS.inkSoft }}>{n.date}</span>
              </div>
            ))}
          </div>
        </Card>
      )}

      {vitalKeys.length > 0 && (
        <Card className="p-5">
          <PinnedCardHeader icon={HeartPulse} label="Authorized Health Vitals" tint={COLORS.dangerSoft} fg={COLORS.coral} meta="Latest readings" />
          <div className="grid grid-cols-1 min-[360px]:grid-cols-2 sm:grid-cols-3 gap-3">
            {vitalKeys.map((key) => {
              const def = VITAL_METRICS[key];
              const series = metricSeries(patient, key, 30);
              const stats = seriesStats(series);
              const lastPoint = series[series.length - 1];
              return (
                <div key={key} className="p-3.5 rounded-[14px]" style={{ background: COLORS.surface2 }}>
                  <div className="text-[12px]" style={{ color: COLORS.inkSoft }}>{def.label}</div>
                  <div className="text-[18px] font-semibold mt-0.5 tabular-nums">
                    {stats.latest != null
                      ? `${stats.latest}${key === "bloodPressure" && lastPoint?.secondary != null ? `/${lastPoint.secondary}` : ""} ${def.unit}`
                      : "—"}
                  </div>
                </div>
              );
            })}
          </div>
        </Card>
      )}

      {(latestAct || latestSleep) && (
        <div className="grid sm:grid-cols-2 gap-4">
          {latestAct && (
            <Card className="p-5">
              <PinnedCardHeader icon={ActivityIcon} label="Latest Activity" tint={COLORS.successSoft} fg={COLORS.success} meta={latestAct.date} />
              <div className="text-[20px] font-semibold">{latestAct.steps.toLocaleString()} steps</div>
              <div className="text-[13px] mt-1" style={{ color: COLORS.inkSoft }}>{latestAct.distanceKm} km · {latestAct.activeEnergyKcal} kcal</div>
            </Card>
          )}
          {latestSleep && (
            <Card className="p-5">
              <PinnedCardHeader icon={Moon} label="Latest Sleep" tint={COLORS.lavenderSoft} fg={COLORS.lavender} meta={latestSleep.date} />
              <div className="text-[20px] font-semibold">{round1(latestSleep.durationMin / 60)} hours</div>
              <div className="text-[13px] mt-1" style={{ color: COLORS.inkSoft }}>Score {latestSleep.score}/100 · {latestSleep.bedtime} → {latestSleep.wake}</div>
            </Card>
          )}
        </div>
      )}

      {showAppointments && (
        <Card className="p-5">
          <PinnedCardHeader icon={CalendarDays} label="Appointments" tint={COLORS.infoSoft} fg={COLORS.info} />
          {patient.nextVisit && (
            <div className="p-3.5 rounded-[14px] mb-3" style={{ background: COLORS.mint }}>
              <div className="text-[11.5px] font-semibold uppercase tracking-wide" style={{ color: COLORS.primaryDark }}>Upcoming Visit</div>
              <div className="text-[14.5px] font-semibold mt-0.5">
                {patient.nextVisit.type || "Follow-up"}{patient.nextVisit.doctorName ? ` with ${patient.nextVisit.doctorName}` : ""}
              </div>
              <div className="text-[12.5px] mt-0.5" style={{ color: COLORS.inkSoft }}>
                {fmtDateLong(patient.nextVisit.date)} at {to12h(patient.nextVisit.time)}
                {patient.nextVisit.location ? ` · ${patient.nextVisit.location}` : ""}
              </div>
            </div>
          )}
          {(patient.appointmentHistory || []).length > 0 && (
            <div className="space-y-2 text-[13px]">
              <div className="font-semibold text-[12px]" style={{ color: COLORS.inkSoft }}>Recent Consultations</div>
              {patient.appointmentHistory.slice(0, 3).map((ap, i) => (
                <div key={ap.id || i} className="py-1.5 border-b last:border-0" style={{ borderColor: COLORS.hair }}>
                  <div className="font-medium">{ap.type || "Visit"} · {ap.date}</div>
                  {ap.notes && <div className="text-[12px] mt-0.5" style={{ color: COLORS.inkSoft }}>{ap.notes}</div>}
                </div>
              ))}
            </div>
          )}
        </Card>
      )}

      {permissions.records && patient.records ? (
        <Card className="p-5">
          <PinnedCardHeader icon={FileText} label="Shared Medical Records" tint={COLORS.infoSoft} fg={COLORS.info} />
          <div className="grid sm:grid-cols-2 gap-4 text-[13px]">
            <div>
              <div className="font-semibold mb-1.5" style={{ color: COLORS.inkSoft }}>Conditions</div>
              {(patient.records.conditions || []).length === 0 ? <span style={{ color: COLORS.inkFaint }}>None listed</span> : (
                <ul className="space-y-1">{patient.records.conditions.map((c) => <li key={c.id}>{c.name} ({c.status})</li>)}</ul>
              )}
            </div>
            <div>
              <div className="font-semibold mb-1.5" style={{ color: COLORS.inkSoft }}>Allergies</div>
              {(patient.records.allergies || []).length === 0 ? <span style={{ color: COLORS.inkFaint }}>None listed</span> : (
                <ul className="space-y-1">{patient.records.allergies.map((a) => <li key={a.id}>{a.allergen} — {a.severity}</li>)}</ul>
              )}
            </div>
          </div>
          {(patient.records.labResults || []).length > 0 && (
            <div className="mt-4 pt-3 border-t text-[13px]" style={{ borderColor: COLORS.hair }}>
              <div className="font-semibold mb-1.5" style={{ color: COLORS.inkSoft }}>Recent Lab Results</div>
              <div className="space-y-1">
                {patient.records.labResults.slice(0, 4).map((l) => (
                  <div key={l.id} className="flex justify-between gap-2">
                    <span>{l.test}</span>
                    <span className="font-medium">{l.result} {l.unit} ({l.date})</span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </Card>
      ) : (
        <Card className="p-4 flex items-center gap-2.5 text-[12.5px]" style={{ background: COLORS.surface2, color: COLORS.inkSoft }}>
          <Lock size={14} className="flex-shrink-0" />
          <span>Medical records are not shared for this patient according to their Care → Shared Health Data permissions.</span>
        </Card>
      )}
    </div>
  );
}

export default function CaregiverHub({ data, offlineDemo }) {
  const [patients, setPatients] = useState([]);
  const [loading, setLoading] = useState(true);
  const [selectedId, setSelectedId] = useState(null);

  const load = async () => {
    setLoading(true);
    try {
      if (isConnected()) {
        const res = await fetchCaregiverPatients();
        const list = res.patients || [];
        setPatients(list);
        const firstActive = list.find((p) => p.status === "active");
        if (firstActive && !selectedId) setSelectedId(firstActive.relationshipId);
      } else if (offlineDemo && data?.patients?.length) {
        const demoList = data.patients.slice(0, 2).map((p, idx) => ({
          relationshipId: `offline-demo-caregiver-${p.id}`,
          status: "active",
          patientName: p.name,
          permissions: idx === 0
            ? { medications: true, vitals: true, glucose: true, activity: true, sleep: true, nutrition: false, records: true, appointments: true }
            : { medications: true, vitals: true, glucose: false, activity: false, sleep: false, nutrition: false, records: false, appointments: true },
          data: p,
        }));
        setPatients(demoList);
        setSelectedId(demoList[0].relationshipId);
      } else {
        setPatients([]);
      }
    } catch (err) {
      toast(err.message || "Failed to load shared patients");
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const acceptInvite = async (relId) => {
    try {
      await acceptCaregiverInvite(relId);
      toast("Caregiver invitation accepted");
      await load();
      setSelectedId(relId);
    } catch (err) {
      toast(err.message || "Could not accept invitation");
    }
  };

  const pending = patients.filter((p) => p.status === "pending");
  const active = patients.filter((p) => p.status === "active");
  const selected = active.find((p) => p.relationshipId === selectedId) || active[0] || null;

  return (
    <div>
      <div className="flex items-start justify-between gap-4 mb-5">
        <div>
          <Heading size={26}>Caregiver Dashboard</Heading>
          <p className="text-[13.5px] mt-1" style={{ color: COLORS.inkSoft }}>
            Monitor shared schedules, missed-dose alerts, and authorized vitals for family members or care recipients.
          </p>
        </div>
        {isConnected() && (
          <button onClick={load} className="inline-flex items-center gap-1.5 text-[13px] font-medium px-3.5 py-2 rounded-full border" style={{ borderColor: COLORS.hair, color: COLORS.inkSoft }}>
            <RefreshCw size={13} /> Refresh
          </button>
        )}
      </div>

      {pending.length > 0 && (
        <div className="space-y-3 mb-5">
          {pending.map((inv) => (
            <Card key={inv.relationshipId} className="p-4 flex items-center justify-between gap-3 flex-wrap" style={{ background: COLORS.mint }}>
              <div className="flex items-center gap-3">
                <ShieldCheck size={20} color={COLORS.primaryDark} />
                <div>
                  <div className="text-[14.5px] font-semibold">Caregiver invitation from {inv.patientName}</div>
                  <div className="text-[12.5px]" style={{ color: COLORS.inkSoft }}>{inv.patientEmail}</div>
                </div>
              </div>
              <button onClick={() => acceptInvite(inv.relationshipId)} className="inline-flex items-center gap-1.5 text-[13px] font-medium px-4 py-2 rounded-full text-white" style={{ background: COLORS.primary }}>
                <CheckCircle2 size={14} /> Accept Access
              </button>
            </Card>
          ))}
        </div>
      )}

      {loading ? (
        <Card className="p-6 text-[13.5px]" style={{ color: COLORS.inkSoft }}>Loading shared patient records…</Card>
      ) : active.length === 0 ? (
        <Card className="p-6">
          <EmptyState
            icon={Users}
            title="No active shared patients yet"
            body="Ask a MediSense patient to invite your email under Care → Shared Health Data."
          />
        </Card>
      ) : (
        <>
          {active.length > 1 && (
            <div className="flex gap-2 mb-5 overflow-x-auto pb-1">
              {active.map((p) => {
                const isSel = selected?.relationshipId === p.relationshipId;
                return (
                  <button
                    key={p.relationshipId}
                    onClick={() => setSelectedId(p.relationshipId)}
                    className="px-4 py-2 rounded-full text-[13px] font-medium flex-shrink-0"
                    style={{ background: isSel ? COLORS.primary : COLORS.surface2, color: isSel ? "white" : COLORS.inkSoft }}
                  >
                    {p.patientName}
                  </button>
                );
              })}
            </div>
          )}
          {selected && <AuthorizedPatientView entry={selected} />}
        </>
      )}
    </div>
  );
}
