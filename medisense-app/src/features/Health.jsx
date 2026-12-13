import React, { useState, useMemo, useEffect } from "react";
import { LineChart, Line, BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer, ReferenceArea } from "recharts";
import {
  HeartPulse, Activity as ActivityIcon, Moon, Apple, Ruler, Wind, Footprints, Smile,
  ChevronLeft, ChevronRight, Plus, Droplets, Gauge, Thermometer, Clock, History as HistoryIcon, TrendingUp,
  Pencil, Trash2, ArrowUp, ArrowDown, Minus, Lock, Search as SearchIcon, CalendarDays, Sparkles,
} from "lucide-react";
import {
  COLORS, Card, Heading, EmptyState, Field, Select, SegmentedControl, TrendPill, StatChip, ConfirmButton,
  IconBadge, RingProgress, uid, todayISO, addDays, toast, round1, computeBMI, bmiCategory,
} from "../shared.jsx";
import {
  VITAL_METRICS, metricSeries, seriesStats, metricStatus, computeTrend, CATEGORIES,
  timelineEvents, healthTrendSummaries,
} from "../data/healthRecords.js";
import {
  isConnected, fetchWellbeingEntries, createWellbeingEntry, updateWellbeingEntry, deleteWellbeingEntry,
} from "../apiStorage.js";

/* =========================================================================
   Health module
   Categories: Vitals · Activity · Sleep · Body · Nutrition · Hydration ·
   Mobility · Mental Wellbeing, plus a unified Timeline and a Trends page.
   ========================================================================= */

const RANGE_OPTIONS = [
  { value: 7, label: "7D" }, { value: 30, label: "30D" }, { value: 90, label: "3M" },
  { value: 180, label: "6M" }, { value: 365, label: "1Y" },
];

const CATEGORY_TABS = [
  { id: "vitals", label: "Vitals", icon: HeartPulse },
  { id: "activity", label: "Activity", icon: ActivityIcon },
  { id: "sleep", label: "Sleep", icon: Moon },
  { id: "body", label: "Body", icon: Ruler },
  { id: "nutrition", label: "Nutrition", icon: Apple },
  { id: "hydration", label: "Hydration", icon: Droplets },
  { id: "mobility", label: "Mobility", icon: Footprints },
  { id: "mental", label: "Mental Wellbeing", icon: Smile },
  { id: "trends", label: "Trends", icon: TrendingUp },
  { id: "timeline", label: "Timeline", icon: HistoryIcon },
];

/* ---- Custom Tooltip ---- */
function CustomTooltip({ active, payload, label }) {
  if (!active || !payload || !payload.length) return null;
  return (
    <div style={{
      background: "var(--color-card)",
      border: `1px solid var(--color-hair)`,
      borderRadius: 12,
      boxShadow: "0 4px 16px rgba(0,0,0,0.10)",
      padding: "8px 12px",
      fontSize: 12,
    }}>
      <div style={{ color: COLORS.inkSoft, marginBottom: 4 }}>{label}</div>
      {payload.map((p, i) => (
        <div key={i} style={{ color: p.color || COLORS.ink, fontWeight: 600 }}>
          {p.name ? `${p.name}: ` : ""}{p.value}
        </div>
      ))}
    </div>
  );
}

/* -------------------------------- reusable metric detail -------------------------------- */

export function MetricDetail({ patient, metricKey, updatePatient, onBack }) {
  const [range, setRange] = useState(30);
  const [showAdd, setShowAdd] = useState(false);
  const [val, setVal] = useState("");
  const [val2, setVal2] = useState("");
  const [editingDate, setEditingDate] = useState(null);
  const [editVal, setEditVal] = useState("");
  const [editVal2, setEditVal2] = useState("");
  const def = VITAL_METRICS[metricKey];
  const series = useMemo(() => metricSeries(patient, metricKey, range), [patient, metricKey, range]);
  const stats = seriesStats(series);
  const status = metricStatus(def, stats.latest);
  const trend = computeTrend(series);

  const chartData = series.map((s) => ({ date: s.date.slice(5), value: s.value, secondary: s.secondary }));

  const addReading = async () => {
    if (!val) return;
    await updatePatient(patient.id, (p) => {
      const today = todayISO();
      const existing = p.healthRecords.find((r) => r.date === today);
      const patch = metricKey === "bloodPressure"
        ? { systolic: Number(val), diastolic: Number(val2 || 0), source: "MediSense manual entry" }
        : { [metricKey]: Number(val), source: "MediSense manual entry" };
      const healthRecords = existing
        ? p.healthRecords.map((r) => (r.date === today ? { ...r, ...patch } : r))
        : [...p.healthRecords, { id: uid(), date: today, ...patch }];
      return { ...p, healthRecords };
    });
    setVal(""); setVal2(""); setShowAdd(false);
    toast(`${def.label} reading added`);
  };

  const saveEditReading = async (date) => {
    if (!editVal || !updatePatient) return;
    await updatePatient(patient.id, (p) => ({
      ...p,
      healthRecords: p.healthRecords.map((r) => {
        if (r.date !== date) return r;
        return metricKey === "bloodPressure"
          ? { ...r, systolic: Number(editVal), diastolic: Number(editVal2 || r.diastolic || 0), source: "MediSense manual entry" }
          : { ...r, [metricKey]: Number(editVal), source: "MediSense manual entry" };
      }),
    }));
    setEditingDate(null);
    toast("Reading updated");
  };

  const deleteReading = async (date) => {
    if (!updatePatient) return;
    await updatePatient(patient.id, (p) => ({
      ...p,
      healthRecords: p.healthRecords.map((r) => {
        if (r.date !== date) return r;
        const copy = { ...r };
        if (metricKey === "bloodPressure") {
          delete copy.systolic;
          delete copy.diastolic;
        } else {
          delete copy[metricKey];
        }
        return copy;
      }),
    }));
    toast("Reading deleted");
  };

  const [chartHeight, setChartHeight] = useState(() =>
    typeof window !== "undefined" && window.innerWidth < 640 ? 200 : 280
  );
  useEffect(() => {
    const onResize = () => setChartHeight(window.innerWidth < 640 ? 200 : 280);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  return (
    <div>
      {/* Header */}
      <div className="flex items-center gap-3 mb-5">
        <button
          onClick={onBack}
          className="flex items-center justify-center w-8 h-8 rounded-full"
          style={{ background: COLORS.surface2, color: COLORS.inkSoft }}
          aria-label="Back to Health"
        >
          <ChevronLeft size={16} />
        </button>
        <div>
          <div className="text-[13px]" style={{ color: COLORS.inkSoft }}>{def.unit}</div>
          <Heading size={22}>{def.label}</Heading>
        </div>
      </div>

      {/* Stats row: Latest | Min | Max | Avg */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 mb-4">
        {[
          { label: "Latest", value: stats.latest ?? "—" },
          { label: "Minimum", value: stats.min ?? "—" },
          { label: "Maximum", value: stats.max ?? "—" },
          { label: "Average", value: stats.avg ?? "—" },
        ].map((s) => (
          <div key={s.label} className="rounded-[14px] p-3 text-center" style={{ background: COLORS.surface2 }}>
            <div className="text-[11.5px] font-medium mb-1" style={{ color: COLORS.inkSoft }}>{s.label}</div>
            <div className="text-[18px] font-semibold tabular-nums">{s.value}</div>
          </div>
        ))}
      </div>

      {/* Chart card */}
      <Card className="p-5 mt-2">
        <div className="flex items-center justify-between mb-4 flex-wrap gap-2">
          <SegmentedControl options={RANGE_OPTIONS} value={range} onChange={setRange} />
          <div className="flex items-center gap-2">
            {Array.isArray(def.normal) && (
              <span className="text-[11.5px] px-2.5 py-0.5 rounded-full" style={{ background: COLORS.successSoft, color: COLORS.success }}>
                Target: {def.normal[0]}–{def.normal[1]} {def.unit}
              </span>
            )}
            <TrendPill direction={trend.direction} label={trend.direction === "stable" ? "Stable" : `${trend.changePct > 0 ? "+" : ""}${trend.changePct}%`} />
          </div>
        </div>
        {chartData.length === 0 ? (
          <EmptyState icon={HeartPulse} title="No readings yet" body="Add a reading to start tracking this metric." />
        ) : (
          <div style={{ width: "100%", height: chartHeight }}>
            <ResponsiveContainer>
              <LineChart data={chartData} margin={{ top: 5, right: 5, left: -20, bottom: 0 }}>
                <CartesianGrid stroke={COLORS.hair} vertical={false} strokeDasharray="0" />
                <XAxis dataKey="date" tick={{ fontSize: 11, fill: "var(--color-ink-soft)" }} axisLine={{ stroke: COLORS.hair, strokeWidth: 1 }} tickLine={false} />
                <YAxis tick={{ fontSize: 11, fill: "var(--color-ink-soft)" }} axisLine={false} tickLine={false} domain={["auto", "auto"]} />
                <Tooltip content={<CustomTooltip />} />
                {Array.isArray(def.normal) && def.normal.length === 2 && (
                  <ReferenceArea y1={def.normal[0]} y2={def.normal[1]} fill={COLORS.successSoft} fillOpacity={0.35} />
                )}
                <Line type="monotone" dataKey="value" stroke={COLORS.primary} strokeWidth={2.5} dot={false} />
                {metricKey === "bloodPressure" && <Line type="monotone" dataKey="secondary" stroke={COLORS.lavender} strokeWidth={2} dot={false} />}
              </LineChart>
            </ResponsiveContainer>
          </div>
        )}
      </Card>

      {/* Add reading */}
      {updatePatient && (
        <Card className="p-5 mt-4">
          <div className="text-[13px] font-semibold mb-3" style={{ color: COLORS.inkSoft }}>Add Reading</div>
          {!showAdd ? (
            <button onClick={() => setShowAdd(true)} className="flex items-center gap-2 text-[13.5px] font-medium" style={{ color: COLORS.primary }}>
              <Plus size={15} /> Add a reading
            </button>
          ) : (
            <div className="flex items-end gap-3 flex-wrap">
              <div className="w-32"><Field label={metricKey === "bloodPressure" ? "Systolic" : def.label} value={val} onChange={(e) => setVal(e.target.value)} type="number" /></div>
              {metricKey === "bloodPressure" && <div className="w-32"><Field label="Diastolic" value={val2} onChange={(e) => setVal2(e.target.value)} type="number" /></div>}
              <button onClick={addReading} className="text-[13.5px] font-medium px-4 py-2.5 rounded-[10px] text-white" style={{ background: COLORS.primary }}>Save</button>
              <button onClick={() => setShowAdd(false)} className="text-[13.5px] font-medium px-4 py-2.5 rounded-[10px] border" style={{ borderColor: COLORS.hair, color: COLORS.inkSoft }}>Cancel</button>
            </div>
          )}
        </Card>
      )}

      {/* History */}
      <Card className="p-5 mt-4">
        <div className="text-[13px] font-semibold mb-3" style={{ color: COLORS.inkSoft }}>History</div>
        <div className="space-y-1 max-h-[320px] overflow-y-auto">
          {[...series].reverse().map((s, i) => (
            <div key={s.date + i} className="py-2 border-b last:border-0" style={{ borderColor: COLORS.hair }}>
              {editingDate === s.date ? (
                <div className="flex items-end gap-2 flex-wrap">
                  <span className="text-[12.5px] mr-1" style={{ color: COLORS.inkSoft }}>{s.date}</span>
                  <div className="w-24"><Field label={metricKey === "bloodPressure" ? "Sys" : "Value"} type="number" value={editVal} onChange={(e) => setEditVal(e.target.value)} /></div>
                  {metricKey === "bloodPressure" && <div className="w-24"><Field label="Dia" type="number" value={editVal2} onChange={(e) => setEditVal2(e.target.value)} /></div>}
                  <button onClick={() => saveEditReading(s.date)} className="text-[12.5px] font-medium px-3 py-1.5 rounded-[8px] text-white" style={{ background: COLORS.primary }}>Save</button>
                  <button onClick={() => setEditingDate(null)} className="text-[12.5px] px-2.5 py-1.5" style={{ color: COLORS.inkSoft }}>Cancel</button>
                </div>
              ) : (
                <div className="flex items-center justify-between gap-2 text-[13.5px]">
                  <span style={{ color: COLORS.inkSoft }}>{s.date}</span>
                  <span className="font-semibold tabular-nums">{s.value}{metricKey === "bloodPressure" ? `/${s.secondary}` : ""} <span className="text-[12px] font-normal" style={{ color: COLORS.inkSoft }}>{def.unit}</span></span>
                  <div className="flex items-center gap-1.5">
                    <span className="text-[12px] hidden sm:inline" style={{ color: COLORS.inkFaint }}>{s.source || "manual"}</span>
                    {updatePatient && (
                      <>
                        <button
                          onClick={() => { setEditingDate(s.date); setEditVal(String(s.value)); setEditVal2(s.secondary != null ? String(s.secondary) : ""); }}
                          aria-label={`Edit reading from ${s.date}`}
                          className="p-1.5 rounded-full hover:bg-black/5"
                          style={{ color: COLORS.inkSoft }}
                        >
                          <Pencil size={13} />
                        </button>
                        <button
                          onClick={() => deleteReading(s.date)}
                          aria-label={`Delete reading from ${s.date}`}
                          className="p-1.5 rounded-full hover:bg-black/5"
                          style={{ color: COLORS.danger }}
                        >
                          <Trash2 size={13} />
                        </button>
                      </>
                    )}
                  </div>
                </div>
              )}
            </div>
          ))}
          {series.length === 0 && <EmptyState icon={HeartPulse} title="No history" body="Add readings to see history here." />}
        </div>
      </Card>
    </div>
  );
}

/* -------------------------------- vitals -------------------------------- */

function TrendArrow({ direction }) {
  if (direction === "up") return <ArrowUp size={12} style={{ color: COLORS.success }} />;
  if (direction === "down") return <ArrowDown size={12} style={{ color: COLORS.danger }} />;
  return <Minus size={12} style={{ color: COLORS.inkFaint }} />;
}

function VitalsGrid({ patient, goToMetric }) {
  return (
    <div className="grid grid-cols-1 min-[380px]:grid-cols-2 lg:grid-cols-3 gap-3">
      {Object.values(VITAL_METRICS).filter((d) => d.category === CATEGORIES.VITALS).map((def) => {
        const series = metricSeries(patient, def.key, 7);
        const stats = seriesStats(series);
        const trend = computeTrend(series);
        const status = metricStatus(def, stats.latest);
        return (
          <button
            key={def.key}
            onClick={() => goToMetric(def.key)}
            className="text-left group"
          >
            <Card className="p-4 h-full transition-shadow duration-150 group-hover:shadow-md" style={{ cursor: "pointer" }}>
              <div className="flex items-center justify-between mb-1">
                <div className="text-[12px] font-medium" style={{ color: COLORS.inkSoft }}>{def.label}</div>
                <TrendArrow direction={trend.direction} />
              </div>
              <div className="text-[22px] font-bold mt-1 tabular-nums" style={{ letterSpacing: "-0.02em" }}>
                {stats.latest != null ? stats.latest : "—"}
                <span className="text-[12px] font-normal ml-1" style={{ color: COLORS.inkSoft }}>{def.unit}</span>
              </div>
              {status && (
                <div className="mt-2">
                  <TrendPill direction={status.tone} label={status.label} />
                </div>
              )}
            </Card>
          </button>
        );
      })}
    </div>
  );
}

/* -------------------------------- activity -------------------------------- */

const WORKOUT_TYPES = ["Walking", "Running", "Cycling", "Swimming", "Strength training", "Yoga", "HIIT", "Other"];

function ActivitySection({ patient, updatePatient }) {
  const [range, setRange] = useState(30);
  const [showForm, setShowForm] = useState(false);
  const [showStepsForm, setShowStepsForm] = useState(false);
  const [form, setForm] = useState({ type: "Walking", durationMin: "", distanceKm: "", calories: "", avgHeartRate: "", notes: "" });
  const [stepForm, setStepForm] = useState({ steps: "", distanceKm: "", activeEnergyKcal: "", exerciseMinutes: "" });
  const cutoff = addDays(todayISO(), -range);
  const activity = (patient.activity || []).filter((a) => a.date >= cutoff);
  const todayAct = (patient.activity || []).find((a) => a.date === todayISO());
  const stepGoal = patient.goals?.steps || 8000;
  const chartData = activity.map((a) => ({ date: a.date.slice(5), steps: a.steps }));
  const totals = activity.reduce((acc, a) => ({ steps: acc.steps + a.steps, distance: acc.distance + a.distanceKm, energy: acc.energy + a.activeEnergyKcal, exercise: acc.exercise + a.exerciseMinutes }), { steps: 0, distance: 0, energy: 0, exercise: 0 });
  const workouts = (patient.workouts || []).filter((w) => w.date >= cutoff);

  const saveDailySteps = async () => {
    if (!stepForm.steps) return;
    const today = todayISO();
    const steps = Number(stepForm.steps);
    const entry = {
      id: uid(),
      date: today,
      steps,
      distanceKm: stepForm.distanceKm ? Number(stepForm.distanceKm) : round1((steps * 0.75) / 1000),
      activeEnergyKcal: stepForm.activeEnergyKcal ? Number(stepForm.activeEnergyKcal) : Math.round(steps * 0.04),
      exerciseMinutes: stepForm.exerciseMinutes ? Number(stepForm.exerciseMinutes) : Math.round(steps / 100),
    };
    await updatePatient(patient.id, (p) => {
      const exists = (p.activity || []).some((a) => a.date === today);
      const next = exists
        ? p.activity.map((a) => (a.date === today ? { ...a, ...entry } : a))
        : [...(p.activity || []), entry];
      return { ...p, activity: next };
    });
    setStepForm({ steps: "", distanceKm: "", activeEnergyKcal: "", exerciseMinutes: "" });
    setShowStepsForm(false);
    toast("Daily activity saved");
  };

  const saveWorkout = async () => {
    if (!form.durationMin) return;
    await updatePatient(patient.id, (p) => ({
      ...p,
      workouts: [{ id: uid(), date: todayISO(), type: form.type, durationMin: Number(form.durationMin), distanceKm: form.distanceKm ? Number(form.distanceKm) : null, calories: Number(form.calories) || 0, avgHeartRate: Number(form.avgHeartRate) || null, notes: form.notes }, ...(p.workouts || [])],
    }));
    setForm({ type: "Walking", durationMin: "", distanceKm: "", calories: "", avgHeartRate: "", notes: "" });
    setShowForm(false);
    toast("Workout logged");
  };

  return (
    <div>
      <div className="flex items-center justify-between mb-4 flex-wrap gap-2">
        <SegmentedControl options={RANGE_OPTIONS.slice(0, 3)} value={range} onChange={setRange} />
        <button onClick={() => setShowStepsForm((s) => !s)} className="flex items-center gap-1 text-[13px] font-medium px-3 py-1.5 rounded-[10px] border" style={{ borderColor: COLORS.hair, color: COLORS.primary }}>
          <Plus size={14} /> Log today's steps
        </button>
      </div>

      {showStepsForm && (
        <Card className="p-4 mb-4">
          <div className="text-[13px] font-semibold mb-3" style={{ color: COLORS.inkSoft }}>Today's Steps</div>
          <div className="grid sm:grid-cols-4 gap-3">
            <Field label="Steps" type="number" value={stepForm.steps} onChange={(e) => setStepForm((f) => ({ ...f, steps: e.target.value }))} />
            <Field label="Distance (km)" type="number" value={stepForm.distanceKm} onChange={(e) => setStepForm((f) => ({ ...f, distanceKm: e.target.value }))} />
            <Field label="Energy (kcal)" type="number" value={stepForm.activeEnergyKcal} onChange={(e) => setStepForm((f) => ({ ...f, activeEnergyKcal: e.target.value }))} />
            <Field label="Exercise (min)" type="number" value={stepForm.exerciseMinutes} onChange={(e) => setStepForm((f) => ({ ...f, exerciseMinutes: e.target.value }))} />
          </div>
          <div className="mt-3 flex gap-2">
            <button onClick={saveDailySteps} className="text-[13px] font-medium px-4 py-2 rounded-[10px] text-white" style={{ background: COLORS.primary }}>Save activity</button>
            <button onClick={() => setShowStepsForm(false)} className="text-[13px] px-3 py-2" style={{ color: COLORS.inkSoft }}>Cancel</button>
          </div>
        </Card>
      )}

      <Card className="p-4 mb-4 flex items-center gap-4">
        <RingProgress value={todayAct?.steps || 0} max={stepGoal} color={COLORS.success} size={64} />
        <div>
          <div className="text-[13px] font-medium" style={{ color: COLORS.inkSoft }}>Today's step goal</div>
          <div className="text-[20px] font-semibold tabular-nums">{(todayAct?.steps || 0).toLocaleString()} <span className="text-[13px] font-normal" style={{ color: COLORS.inkSoft }}>/ {stepGoal.toLocaleString()} steps</span></div>
        </div>
      </Card>

      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 mb-4">
        <StatChip icon={Footprints} tint={COLORS.successSoft} fg={COLORS.success} label="Steps" value={totals.steps.toLocaleString()} />
        <StatChip icon={ActivityIcon} tint={COLORS.infoSoft} fg={COLORS.info} label="Distance" value={`${round1(totals.distance)} km`} />
        <StatChip icon={Gauge} tint={COLORS.warningSoft} fg={COLORS.amber} label="Active Energy" value={`${totals.energy} kcal`} />
        <StatChip icon={Clock} tint={COLORS.lavenderSoft} fg={COLORS.lavender} label="Exercise" value={`${totals.exercise} min`} />
      </div>
      <Card className="p-5 mb-4">
        <div className="text-[13px] font-semibold mb-3" style={{ color: COLORS.inkSoft }}>Steps</div>
        {chartData.length === 0 ? (
          <EmptyState icon={Footprints} title="No step data recorded" body="Log today's steps to start viewing your daily activity chart." />
        ) : (
          <div style={{ width: "100%", height: 180 }}>
            <ResponsiveContainer>
              <BarChart data={chartData}>
                <CartesianGrid stroke={COLORS.hair} vertical={false} />
                <XAxis dataKey="date" tick={{ fontSize: 10, fill: "var(--color-ink-soft)" }} axisLine={false} tickLine={false} />
                <YAxis tick={{ fontSize: 10, fill: "var(--color-ink-soft)" }} axisLine={false} tickLine={false} />
                <Tooltip content={<CustomTooltip />} />
                <Bar dataKey="steps" fill={COLORS.success} radius={[6, 6, 0, 0]} />
              </BarChart>
            </ResponsiveContainer>
          </div>
        )}
      </Card>
      <Card className="p-5">
        <div className="flex items-center justify-between mb-3">
          <div className="text-[13px] font-semibold" style={{ color: COLORS.inkSoft }}>Workouts</div>
          <button onClick={() => setShowForm((s) => !s)} className="flex items-center gap-1 text-[13px] font-medium" style={{ color: COLORS.primary }}><Plus size={14} /> Log workout</button>
        </div>
        {showForm && (
          <div className="grid sm:grid-cols-2 gap-3 mb-4 p-4 rounded-[16px]" style={{ background: COLORS.surface2 }}>
            <Select label="Type" value={form.type} onChange={(e) => setForm((f) => ({ ...f, type: e.target.value }))} options={WORKOUT_TYPES} />
            <Field label="Duration (min)" type="number" value={form.durationMin} onChange={(e) => setForm((f) => ({ ...f, durationMin: e.target.value }))} />
            <Field label="Distance (km)" type="number" value={form.distanceKm} onChange={(e) => setForm((f) => ({ ...f, distanceKm: e.target.value }))} />
            <Field label="Calories" type="number" value={form.calories} onChange={(e) => setForm((f) => ({ ...f, calories: e.target.value }))} />
            <Field label="Avg heart rate" type="number" value={form.avgHeartRate} onChange={(e) => setForm((f) => ({ ...f, avgHeartRate: e.target.value }))} />
            <div className="sm:col-span-2 flex gap-2">
              <button onClick={saveWorkout} className="text-[13.5px] font-medium px-4 py-2.5 rounded-[10px] text-white" style={{ background: COLORS.primary }}>Save workout</button>
              <button onClick={() => setShowForm(false)} className="text-[13.5px] px-4 py-2.5" style={{ color: COLORS.inkSoft }}>Cancel</button>
            </div>
          </div>
        )}
        {workouts.length === 0 ? <EmptyState icon={ActivityIcon} title="No workouts logged" body="Log a workout to see it here." /> : (
          <div className="space-y-2">
            {workouts.map((w) => (
              <div key={w.id} className="flex items-center gap-3 py-2 border-b last:border-0" style={{ borderColor: COLORS.hair }}>
                <IconBadge icon={ActivityIcon} tint={COLORS.successSoft} fg={COLORS.success} size={34} />
                <div className="flex-1 min-w-0">
                  <div className="text-[14px] font-medium">{w.type} · {w.durationMin} min</div>
                  <div className="text-[12.5px]" style={{ color: COLORS.inkSoft }}>{w.date} {w.distanceKm ? `· ${w.distanceKm} km` : ""} {w.calories ? `· ${w.calories} kcal` : ""}</div>
                </div>
              </div>
            ))}
          </div>
        )}
      </Card>
    </div>
  );
}

/* -------------------------------- sleep -------------------------------- */

function SleepSection({ patient, updatePatient }) {
  const [range, setRange] = useState(14);
  const [showForm, setShowForm] = useState(false);
  const [form, setForm] = useState({ date: todayISO(), durationHours: "7.5", bedtime: "23:00", wake: "06:30", score: "82" });
  const cutoff = addDays(todayISO(), -range);
  const sleep = (patient.sleep || []).filter((s) => s.date >= cutoff);
  const chartData = sleep.map((s) => ({ date: s.date.slice(5), hours: round1(s.durationMin / 60) }));
  const avgHours = sleep.length ? round1(sleep.reduce((a, s) => a + s.durationMin, 0) / sleep.length / 60) : 0;
  const avgScore = sleep.length ? Math.round(sleep.reduce((a, s) => a + s.score, 0) / sleep.length) : 0;
  const last = sleep[sleep.length - 1];
  const sleepGoalH = patient.goals?.sleepHours || 8;

  const saveSleep = async () => {
    const mins = Math.round(Number(form.durationHours) * 60);
    if (!mins || mins <= 0) return;
    const entry = {
      id: uid(),
      date: form.date || todayISO(),
      durationMin: mins,
      bedtime: form.bedtime || "23:00",
      wake: form.wake || "06:30",
      score: Math.min(100, Math.max(0, Number(form.score) || 80)),
      stages: {
        deep: Math.round(mins * 0.2),
        rem: Math.round(mins * 0.22),
        core: Math.round(mins * 0.52),
        awake: Math.round(mins * 0.06),
      },
    };
    await updatePatient(patient.id, (p) => {
      const exists = (p.sleep || []).some((s) => s.date === entry.date);
      const next = exists
        ? p.sleep.map((s) => (s.date === entry.date ? { ...s, ...entry } : s))
        : [...(p.sleep || []), entry];
      return { ...p, sleep: next };
    });
    setShowForm(false);
    toast("Sleep entry saved");
  };

  return (
    <div>
      <div className="flex items-center justify-between mb-4 flex-wrap gap-2">
        <SegmentedControl options={[{ value: 7, label: "7D" }, { value: 14, label: "14D" }, { value: 30, label: "30D" }]} value={range} onChange={setRange} />
        <button onClick={() => setShowForm((s) => !s)} className="flex items-center gap-1 text-[13px] font-medium px-3 py-1.5 rounded-[10px] border" style={{ borderColor: COLORS.hair, color: COLORS.primary }}>
          <Plus size={14} /> Log sleep
        </button>
      </div>

      {showForm && (
        <Card className="p-4 mb-4">
          <div className="text-[13px] font-semibold mb-3" style={{ color: COLORS.inkSoft }}>Log Sleep</div>
          <div className="grid sm:grid-cols-5 gap-3">
            <Field label="Date" type="date" value={form.date} onChange={(e) => setForm((f) => ({ ...f, date: e.target.value }))} />
            <Field label="Duration (hrs)" type="number" step="0.5" value={form.durationHours} onChange={(e) => setForm((f) => ({ ...f, durationHours: e.target.value }))} />
            <Field label="Bedtime" type="time" value={form.bedtime} onChange={(e) => setForm((f) => ({ ...f, bedtime: e.target.value }))} />
            <Field label="Wake" type="time" value={form.wake} onChange={(e) => setForm((f) => ({ ...f, wake: e.target.value }))} />
            <Field label="Score (0–100)" type="number" value={form.score} onChange={(e) => setForm((f) => ({ ...f, score: e.target.value }))} />
          </div>
          <div className="mt-3 flex gap-2">
            <button onClick={saveSleep} className="text-[13px] font-medium px-4 py-2 rounded-[10px] text-white" style={{ background: COLORS.primary }}>Save sleep</button>
            <button onClick={() => setShowForm(false)} className="text-[13px] px-3 py-2" style={{ color: COLORS.inkSoft }}>Cancel</button>
          </div>
        </Card>
      )}

      {last && (
        <Card className="p-4 mb-4 flex items-center gap-4">
          <RingProgress value={round1(last.durationMin / 60)} max={sleepGoalH} color={COLORS.lavender} size={64} />
          <div>
            <div className="text-[13px] font-medium" style={{ color: COLORS.inkSoft }}>Last night vs {sleepGoalH}h target</div>
            <div className="text-[20px] font-semibold tabular-nums">{round1(last.durationMin / 60)}h <span className="text-[13px] font-normal" style={{ color: COLORS.inkSoft }}>· score {last.score}</span></div>
          </div>
        </Card>
      )}

      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 mb-4">
        <StatChip icon={Moon} tint={COLORS.lavenderSoft} fg={COLORS.lavender} label="Avg duration" value={`${avgHours}h`} />
        <StatChip icon={TrendingUp} tint={COLORS.infoSoft} fg={COLORS.info} label="Avg score" value={avgScore} />
        {last && <StatChip icon={Clock} tint={COLORS.warningSoft} fg={COLORS.amber} label="Last bedtime" value={last.bedtime} />}
        {last && <StatChip icon={Clock} tint={COLORS.successSoft} fg={COLORS.success} label="Last wake" value={last.wake} />}
      </div>
      <Card className="p-5 mb-4">
        <div className="text-[13px] font-semibold mb-3" style={{ color: COLORS.inkSoft }}>Sleep duration</div>
        {chartData.length === 0 ? (
          <EmptyState icon={Moon} title="No sleep logged" body="Log your sleep duration and schedule to track rest consistency." />
        ) : (
          <div style={{ width: "100%", height: 180 }}>
            <ResponsiveContainer>
              <BarChart data={chartData}>
                <CartesianGrid stroke={COLORS.hair} vertical={false} />
                <XAxis dataKey="date" tick={{ fontSize: 10, fill: "var(--color-ink-soft)" }} axisLine={false} tickLine={false} />
                <YAxis tick={{ fontSize: 10, fill: "var(--color-ink-soft)" }} axisLine={false} tickLine={false} />
                <Tooltip content={<CustomTooltip />} />
                <Bar dataKey="hours" fill={COLORS.lavender} radius={[6, 6, 0, 0]} />
              </BarChart>
            </ResponsiveContainer>
          </div>
        )}
      </Card>
      {last && (
        <Card className="p-5">
          <div className="text-[13px] font-semibold mb-3" style={{ color: COLORS.inkSoft }}>Last night's stages</div>
          <div className="flex gap-2 h-3 rounded-full overflow-hidden mb-3">
            {["deep", "rem", "core", "awake"].map((k) => (
              <div key={k} style={{ width: `${(last.stages[k] / last.durationMin) * 100}%`, background: k === "deep" ? COLORS.lavender : k === "rem" ? COLORS.info : k === "core" ? COLORS.cyanSoft : COLORS.hair }} />
            ))}
          </div>
          <div className="flex flex-wrap gap-3 text-[12.5px]" style={{ color: COLORS.inkSoft }}>
            <span>Deep {last.stages.deep}m</span><span>REM {last.stages.rem}m</span><span>Core {last.stages.core}m</span><span>Awake {last.stages.awake}m</span>
          </div>
        </Card>
      )}
    </div>
  );
}

/* -------------------------------- body -------------------------------- */

function BMIGauge({ bmi, bmiInfo }) {
  if (bmi == null) return null;
  // Clamp BMI between 15–40 for display
  const pct = Math.min(100, Math.max(0, ((bmi - 15) / (40 - 15)) * 100));
  const color = bmiInfo?.tone === "stable" ? COLORS.success : bmiInfo?.tone === "monitor" ? COLORS.amber : COLORS.danger;
  return (
    <div className="mt-3">
      <div className="flex items-center justify-between text-[11.5px] mb-1" style={{ color: COLORS.inkSoft }}>
        <span>Underweight</span><span>Normal</span><span>Overweight</span><span>Obese</span>
      </div>
      <div className="relative h-2.5 rounded-full overflow-hidden" style={{ background: COLORS.surface2 }}>
        <div style={{ width: `${pct}%`, background: color, height: "100%", borderRadius: 999, transition: "width 0.4s" }} />
      </div>
      <div className="flex items-center gap-2 mt-2">
        <span className="text-[20px] font-bold tabular-nums">{bmi}</span>
        {bmiInfo && <TrendPill direction={bmiInfo.tone} label={bmiInfo.label} />}
      </div>
    </div>
  );
}

function BodySection({ patient, updatePatient }) {
  const body = patient.body || {};
  const weightRecords = (patient.healthRecords || []).filter((r) => r.weight != null);
  const latestWeight = weightRecords[weightRecords.length - 1]?.weight ?? body.history?.[body.history.length - 1]?.weightKg;
  const bmi = computeBMI(latestWeight, body.heightCm);
  const bmiInfo = bmiCategory(bmi);
  const [weight, setWeight] = useState("");
  const [editingMetrics, setEditingMetrics] = useState(false);
  const [bodyForm, setBodyForm] = useState({
    heightCm: body.heightCm ?? "",
    bodyFatPct: body.bodyFatPct ?? "",
    leanMassKg: body.leanMassKg ?? "",
    waistCm: body.waistCm ?? "",
  });

  const logWeight = async () => {
    if (!weight) return;
    await updatePatient(patient.id, (p) => {
      const today = todayISO();
      const existing = p.healthRecords.find((r) => r.date === today);
      const healthRecords = existing
        ? p.healthRecords.map((r) => (r.date === today ? { ...r, weight: Number(weight) } : r))
        : [...p.healthRecords, { id: uid(), date: today, weight: Number(weight) }];
      return { ...p, healthRecords, body: { ...p.body, history: [...(p.body?.history || []), { id: uid(), date: today, weightKg: Number(weight) }] } };
    });
    setWeight("");
    toast("Weight logged");
  };

  const saveBodyProfile = async () => {
    await updatePatient(patient.id, (p) => ({
      ...p,
      body: {
        ...(p.body || {}),
        heightCm: bodyForm.heightCm ? Number(bodyForm.heightCm) : null,
        bodyFatPct: bodyForm.bodyFatPct ? Number(bodyForm.bodyFatPct) : null,
        leanMassKg: bodyForm.leanMassKg ? Number(bodyForm.leanMassKg) : null,
        waistCm: bodyForm.waistCm ? Number(bodyForm.waistCm) : null,
      },
    }));
    setEditingMetrics(false);
    toast("Body measurements updated");
  };

  const deleteWeightEntry = async (idxFromStart) => {
    await updatePatient(patient.id, (p) => ({
      ...p,
      body: {
        ...(p.body || {}),
        history: (p.body?.history || []).filter((_, i) => i !== idxFromStart),
      },
    }));
    toast("Weight history entry removed");
  };

  return (
    <div>
      <div className="grid grid-cols-2 sm:grid-cols-3 gap-3 mb-4">
        <Card className="p-4"><div className="text-[12.5px]" style={{ color: COLORS.inkSoft }}>Weight</div><div className="text-[20px] font-semibold mt-1">{latestWeight ?? "—"} kg</div></Card>
        <Card className="p-4"><div className="text-[12.5px]" style={{ color: COLORS.inkSoft }}>Height</div><div className="text-[20px] font-semibold mt-1">{body.heightCm ?? "—"} cm</div></Card>
        <Card className="p-4 sm:col-span-1 col-span-2">
          <div className="text-[12.5px]" style={{ color: COLORS.inkSoft }}>BMI</div>
          <BMIGauge bmi={bmi} bmiInfo={bmiInfo} />
        </Card>
        <Card className="p-4"><div className="text-[12.5px]" style={{ color: COLORS.inkSoft }}>Body fat</div><div className="text-[20px] font-semibold mt-1">{body.bodyFatPct ?? "—"}%</div></Card>
        <Card className="p-4"><div className="text-[12.5px]" style={{ color: COLORS.inkSoft }}>Lean mass</div><div className="text-[20px] font-semibold mt-1">{body.leanMassKg ?? "—"} kg</div></Card>
        <Card className="p-4"><div className="text-[12.5px]" style={{ color: COLORS.inkSoft }}>Waist</div><div className="text-[20px] font-semibold mt-1">{body.waistCm ?? "—"} cm</div></Card>
      </div>
      <div className="grid sm:grid-cols-2 gap-4">
        <Card className="p-5">
          <div className="text-[13px] font-semibold mb-3" style={{ color: COLORS.inkSoft }}>Log weight</div>
          <div className="flex items-end gap-3">
            <div className="w-40"><Field label="Weight (kg)" type="number" step="0.1" value={weight} onChange={(e) => setWeight(e.target.value)} /></div>
            <button onClick={logWeight} className="text-[13.5px] font-medium px-4 py-2.5 rounded-[10px] text-white" style={{ background: COLORS.primary }}>Save</button>
          </div>
        </Card>
        <Card className="p-5">
          <div className="flex items-center justify-between mb-3">
            <div className="text-[13px] font-semibold" style={{ color: COLORS.inkSoft }}>Edit body profile</div>
            <button onClick={() => setEditingMetrics((v) => !v)} className="text-[12.5px] font-medium" style={{ color: COLORS.primary }}>
              {editingMetrics ? "Close" : "Edit"}
            </button>
          </div>
          {editingMetrics ? (
            <div className="grid grid-cols-2 gap-3">
              <Field label="Height (cm)" type="number" value={bodyForm.heightCm} onChange={(e) => setBodyForm((f) => ({ ...f, heightCm: e.target.value }))} />
              <Field label="Body fat (%)" type="number" step="0.1" value={bodyForm.bodyFatPct} onChange={(e) => setBodyForm((f) => ({ ...f, bodyFatPct: e.target.value }))} />
              <Field label="Lean mass (kg)" type="number" step="0.1" value={bodyForm.leanMassKg} onChange={(e) => setBodyForm((f) => ({ ...f, leanMassKg: e.target.value }))} />
              <Field label="Waist (cm)" type="number" step="0.1" value={bodyForm.waistCm} onChange={(e) => setBodyForm((f) => ({ ...f, waistCm: e.target.value }))} />
              <div className="col-span-2">
                <button onClick={saveBodyProfile} className="text-[13px] font-medium px-4 py-2 rounded-[10px] text-white" style={{ background: COLORS.primary }}>Save profile</button>
              </div>
            </div>
          ) : (
            <p className="text-[13px]" style={{ color: COLORS.inkSoft }}>Keep height up to date for automatic BMI calculation.</p>
          )}
        </Card>
      </div>
      {(body.history || []).length > 0 && (
        <Card className="p-5 mt-4">
          <div className="text-[13px] font-semibold mb-3" style={{ color: COLORS.inkSoft }}>Weight history</div>
          <div className="space-y-1.5 max-h-[220px] overflow-y-auto">
            {[...(body.history || [])].map((entry, idx) => ({ entry, idx })).reverse().map(({ entry, idx }) => (
              <div key={entry.id || `${entry.date}-${idx}`} className="flex items-center justify-between text-[13.5px] py-1.5 border-b last:border-0" style={{ borderColor: COLORS.hair }}>
                <span style={{ color: COLORS.inkSoft }}>{entry.date}</span>
                <span className="font-medium">{entry.weightKg} kg</span>
                <button onClick={() => deleteWeightEntry(idx)} aria-label="Delete weight entry" className="p-1 rounded-full hover:bg-black/5" style={{ color: COLORS.danger }}>
                  <Trash2 size={13} />
                </button>
              </div>
            ))}
          </div>
        </Card>
      )}
    </div>
  );
}

/* -------------------------------- nutrition + hydration -------------------------------- */

function NutritionSection({ patient, updatePatient }) {
  const today = todayISO();
  const meals = (patient.nutrition || []).filter((n) => n.date === today);
  const totals = meals.reduce((a, m) => ({ calories: a.calories + m.calories, protein: a.protein + m.proteinG, carbs: a.carbs + m.carbsG, fat: a.fat + m.fatG }), { calories: 0, protein: 0, carbs: 0, fat: 0 });
  const activeBurned = (patient.activity || []).find((a) => a.date === today)?.activeEnergyKcal || 0;
  const netCalories = totals.calories - activeBurned;
  const [showForm, setShowForm] = useState(false);
  const [form, setForm] = useState({ name: "", calories: "", proteinG: "", carbsG: "", fatG: "" });

  const saveMeal = async () => {
    if (!form.name || !form.calories) return;
    await updatePatient(patient.id, (p) => ({
      ...p, nutrition: [...(p.nutrition || []), { id: uid(), date: today, time: new Date().toTimeString().slice(0, 5), name: form.name, calories: Number(form.calories), proteinG: Number(form.proteinG) || 0, carbsG: Number(form.carbsG) || 0, fatG: Number(form.fatG) || 0, fiberG: 0, sodiumMg: 0, caffeineMg: 0 }],
    }));
    setForm({ name: "", calories: "", proteinG: "", carbsG: "", fatG: "" });
    setShowForm(false);
    toast("Meal logged");
  };

  const deleteMeal = async (mealId) => {
    await updatePatient(patient.id, (p) => ({
      ...p,
      nutrition: (p.nutrition || []).filter((m) => m.id !== mealId),
    }));
    toast("Meal deleted");
  };

  return (
    <div>
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 mb-4">
        <StatChip icon={Apple} tint={COLORS.warningSoft} fg={COLORS.amber} label="Calories in" value={totals.calories} />
        <StatChip icon={Apple} tint={COLORS.successSoft} fg={COLORS.success} label="Protein" value={`${totals.protein}g`} />
        <StatChip icon={Apple} tint={COLORS.infoSoft} fg={COLORS.info} label="Carbs" value={`${totals.carbs}g`} />
        <StatChip icon={Apple} tint={COLORS.lavenderSoft} fg={COLORS.lavender} label="Fat" value={`${totals.fat}g`} />
      </div>
      <Card className="p-4 mb-4 flex items-center justify-between flex-wrap gap-3">
        <div>
          <div className="text-[12.5px]" style={{ color: COLORS.inkSoft }}>Today's calorie balance</div>
          <div className="text-[15px] font-semibold">Intake {totals.calories} kcal − Active burn {activeBurned} kcal = {netCalories} net kcal</div>
        </div>
        <TrendPill direction={netCalories > 2400 ? "monitor" : "stable"} label={netCalories > 2400 ? "Surplus" : "Balanced"} />
      </Card>
      <Card className="p-5">
        <div className="flex items-center justify-between mb-3">
          <div className="text-[13px] font-semibold" style={{ color: COLORS.inkSoft }}>Today's meals</div>
          <button onClick={() => setShowForm((s) => !s)} className="flex items-center gap-1 text-[13px] font-medium" style={{ color: COLORS.primary }}><Plus size={14} /> Log meal</button>
        </div>
        {showForm && (
          <div className="grid sm:grid-cols-2 gap-3 mb-4 p-4 rounded-[16px]" style={{ background: COLORS.surface2 }}>
            <Field label="Meal / food" value={form.name} onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))} />
            <Field label="Calories" type="number" value={form.calories} onChange={(e) => setForm((f) => ({ ...f, calories: e.target.value }))} />
            <Field label="Protein (g)" type="number" value={form.proteinG} onChange={(e) => setForm((f) => ({ ...f, proteinG: e.target.value }))} />
            <Field label="Carbs (g)" type="number" value={form.carbsG} onChange={(e) => setForm((f) => ({ ...f, carbsG: e.target.value }))} />
            <Field label="Fat (g)" type="number" value={form.fatG} onChange={(e) => setForm((f) => ({ ...f, fatG: e.target.value }))} />
            <div className="flex gap-2 mt-1">
              <button onClick={saveMeal} className="text-[13.5px] font-medium px-4 py-2.5 rounded-[10px] text-white" style={{ background: COLORS.primary }}>Save</button>
              <button onClick={() => setShowForm(false)} className="text-[13.5px] px-4 py-2.5" style={{ color: COLORS.inkSoft }}>Cancel</button>
            </div>
          </div>
        )}
        {meals.length === 0 ? <EmptyState icon={Apple} title="No meals logged today" body="Log a meal to track your nutrition." /> : (
          <div className="space-y-2">
            {meals.map((m) => (
              <div key={m.id} className="flex items-center justify-between text-[13.5px] py-2 border-b last:border-0" style={{ borderColor: COLORS.hair }}>
                <span className="font-medium">{m.name}</span>
                <div className="flex items-center gap-3">
                  <span style={{ color: COLORS.inkSoft }}>{m.calories} kcal · {m.time}</span>
                  <button onClick={() => deleteMeal(m.id)} aria-label={`Delete ${m.name}`} className="p-1 rounded-full hover:bg-black/5" style={{ color: COLORS.danger }}>
                    <Trash2 size={13} />
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </Card>
    </div>
  );
}

function HydrationSection({ patient, updatePatient }) {
  const today = todayISO();
  const list = patient.hydration || [];
  const rec = list.find((h) => h.date === today) || { ml: 0, targetMl: 2000 };
  const [targetInput, setTargetInput] = useState(String(rec.targetMl || 2000));
  useEffect(() => {
    setTargetInput(String(rec.targetMl || 2000));
  }, [rec.targetMl]);
  const last7 = list.filter((h) => h.date >= addDays(today, -6)).map((h) => ({ date: h.date.slice(5), ml: h.ml }));

  const addWater = async (delta) => {
    await updatePatient(patient.id, (p) => {
      const existing = p.hydration?.find((h) => h.date === today);
      const hydration = existing
        ? p.hydration.map((h) => (h.date === today ? { ...h, ml: Math.max(0, h.ml + delta) } : h))
        : [...(p.hydration || []), { id: uid(), date: today, ml: Math.max(0, delta), targetMl: Number(targetInput) || 2000 }];
      return { ...p, hydration };
    });
  };

  const updateTarget = async () => {
    const t = Math.max(500, Number(targetInput) || 2000);
    await updatePatient(patient.id, (p) => {
      const existing = p.hydration?.find((h) => h.date === today);
      const hydration = existing
        ? p.hydration.map((h) => (h.date === today ? { ...h, targetMl: t } : h))
        : [...(p.hydration || []), { id: uid(), date: today, ml: 0, targetMl: t }];
      return { ...p, hydration };
    });
    toast(`Daily hydration goal set to ${t} ml`);
  };

  return (
    <div className="space-y-4">
      <Card className="p-5">
        <div className="flex items-center justify-between flex-wrap gap-3 mb-4">
          <div className="flex items-center gap-4">
            <RingProgress value={rec.ml} max={rec.targetMl} color={COLORS.info} size={64} />
            <div>
              <div className="text-[13px] font-semibold" style={{ color: COLORS.inkSoft }}>Hydration — today</div>
              <div className="text-[22px] font-semibold mt-0.5 tabular-nums">{rec.ml} ml <span className="text-[13px] font-normal" style={{ color: COLORS.inkSoft }}>/ {rec.targetMl} ml</span></div>
            </div>
          </div>
          <div className="flex items-end gap-2">
            <div className="w-28"><Field label="Goal (ml)" type="number" step="100" value={targetInput} onChange={(e) => setTargetInput(e.target.value)} /></div>
            <button onClick={updateTarget} className="text-[12.5px] font-medium px-3 py-2 rounded-[10px] border" style={{ borderColor: COLORS.hair, color: COLORS.primary }}>Set</button>
          </div>
        </div>
        <div className="flex flex-wrap gap-2">
          {[250, 500, 750].map((ml) => (
            <button key={ml} onClick={() => addWater(ml)} className="text-[13px] font-medium px-3.5 py-2 rounded-[10px] border" style={{ borderColor: COLORS.hair, color: COLORS.info }}>+{ml} ml</button>
          ))}
          {rec.ml > 0 && (
            <button onClick={() => addWater(-250)} className="text-[13px] font-medium px-3.5 py-2 rounded-[10px] border" style={{ borderColor: COLORS.hair, color: COLORS.inkSoft }}>-250 ml</button>
          )}
        </div>
      </Card>
      {last7.length > 0 && (
        <Card className="p-5">
          <div className="text-[13px] font-semibold mb-3" style={{ color: COLORS.inkSoft }}>7-day intake</div>
          <div style={{ width: "100%", height: 160 }}>
            <ResponsiveContainer>
              <BarChart data={last7}>
                <CartesianGrid stroke={COLORS.hair} vertical={false} />
                <XAxis dataKey="date" tick={{ fontSize: 10, fill: "var(--color-ink-soft)" }} axisLine={false} tickLine={false} />
                <YAxis tick={{ fontSize: 10, fill: "var(--color-ink-soft)" }} axisLine={false} tickLine={false} />
                <Tooltip content={<CustomTooltip />} />
                <Bar dataKey="ml" fill={COLORS.info} radius={[6, 6, 0, 0]} />
              </BarChart>
            </ResponsiveContainer>
          </div>
        </Card>
      )}
    </div>
  );
}

/* -------------------------------- mobility + mental wellbeing -------------------------------- */

function MobilitySection({ patient }) {
  const latest = (patient.mobility || [])[patient.mobility.length - 1];
  return (
    <div>
      <p className="text-[13px] mb-4" style={{ color: COLORS.inkSoft }}>Mobility metrics are shown from manual/demo data today; device-based measurement will use the same data model once a supported sensor is connected.</p>
      <div className="grid grid-cols-2 gap-3">
        <Card className="p-4"><div className="text-[12.5px]" style={{ color: COLORS.inkSoft }}>Walking speed</div><div className="text-[20px] font-semibold mt-1">{latest?.walkingSpeedKmh ?? "—"} km/h</div></Card>
        <Card className="p-4"><div className="text-[12.5px]" style={{ color: COLORS.inkSoft }}>Walking steadiness</div><div className="text-[20px] font-semibold mt-1">{latest?.stepsSteadinessPct ?? "—"}%</div></Card>
        <Card className="p-4"><div className="text-[12.5px]" style={{ color: COLORS.inkSoft }}>Step length</div><div className="text-[20px] font-semibold mt-1">{latest?.stepLengthCm ?? "—"} cm</div></Card>
        <Card className="p-4"><div className="text-[12.5px]" style={{ color: COLORS.inkSoft }}>Stair speed</div><div className="text-[20px] font-semibold mt-1">{latest?.stairSpeedStepsPerSec ?? "—"} steps/s</div></Card>
      </div>
    </div>
  );
}

const MOOD_META = {
  "Very good": { score: 5, short: "VG", bg: COLORS.successSoft, fg: COLORS.success },
  Good: { score: 4, short: "G", bg: COLORS.mint, fg: COLORS.primaryDark },
  Neutral: { score: 3, short: "N", bg: COLORS.surface2, fg: COLORS.inkSoft },
  Low: { score: 2, short: "L", bg: COLORS.warningSoft, fg: COLORS.amber },
  "Very low": { score: 1, short: "VL", bg: COLORS.dangerSoft, fg: COLORS.coral },
};
const MOOD_LIST = ["Very good", "Good", "Neutral", "Low", "Very low"];

function currentTimeHHMM() {
  const d = new Date();
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

function MentalWellbeingSection({ patient, updatePatient }) {
  const [selectedDate, setSelectedDate] = useState(todayISO());
  const [selectedMood, setSelectedMood] = useState("Good");
  const [stressLevel, setStressLevel] = useState(2);
  const [mindfulMinutes, setMindfulMinutes] = useState(10);
  const [journal, setJournal] = useState("");
  const [searchQuery, setSearchQuery] = useState("");
  const [moodFilter, setMoodFilter] = useState("all");
  const [rangeFilter, setRangeFilter] = useState("30");
  const [editingId, setEditingId] = useState(null);
  const [editDraft, setEditDraft] = useState({ mood: "", journal: "", stressLevel: "" });
  const [saving, setSaving] = useState(false);

  const [calMonth, setCalMonth] = useState(() => {
    const d = new Date();
    return { y: d.getFullYear(), m: d.getMonth() };
  });

  // Sync from dedicated backend /api/wellbeing table on mount when connected
  useEffect(() => {
    if (!isConnected()) return;
    let active = true;
    fetchWellbeingEntries()
      .then((res) => {
        if (!active || !Array.isArray(res?.entries)) return;
        const localCount = (patient.mentalWellbeing || []).length;
        if (res.entries.length > 0 || localCount === 0) {
          const ordered = [...res.entries].reverse();
          if (ordered.length !== localCount) {
            updatePatient(patient.id, (p) => ({ ...p, mentalWellbeing: ordered }));
          }
        }
      })
      .catch(() => {});
    return () => { active = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [patient.id]);

  const entries = useMemo(() => {
    return [...(patient.mentalWellbeing || [])].sort((a, b) => {
      const ka = `${a.date || ""}|${a.time || ""}|${a.createdAt || ""}`;
      const kb = `${b.date || ""}|${b.time || ""}|${b.createdAt || ""}`;
      return ka < kb ? 1 : -1;
    });
  }, [patient.mentalWellbeing]);

  const todayMoodEntry = useMemo(
    () => entries.find((e) => e.date === todayISO() && e.mood),
    [entries]
  );

  const dailyMoodMap = useMemo(() => {
    const map = new Map();
    for (const e of entries) {
      if (e.date && e.mood && !map.has(e.date)) map.set(e.date, e);
    }
    return map;
  }, [entries]);

  const moodDistribution = useMemo(() => {
    const counts = Object.fromEntries(MOOD_LIST.map((m) => [m, 0]));
    for (const e of entries) {
      if (e.mood && counts[e.mood] !== undefined) counts[e.mood] += 1;
    }
    const total = Object.values(counts).reduce((a, b) => a + b, 0);
    return { counts, total };
  }, [entries]);

  const trendChartData = useMemo(() => {
    const cutoff = addDays(todayISO(), -30);
    return [...dailyMoodMap.values()]
      .filter((e) => e.date >= cutoff)
      .sort((a, b) => (a.date > b.date ? 1 : -1))
      .map((e) => ({
        date: e.date.slice(5),
        score: MOOD_META[e.mood]?.score || 3,
        mood: e.mood,
      }));
  }, [dailyMoodMap]);

  const observations = useMemo(() => {
    const out = [];
    const last7 = [...dailyMoodMap.values()].filter((e) => e.date >= addDays(todayISO(), -7));
    if (last7.length >= 2) {
      const avg = last7.reduce((s, e) => s + (MOOD_META[e.mood]?.score || 3), 0) / last7.length;
      const topLabel = avg >= 4.2 ? "Very good" : avg >= 3.4 ? "Good" : avg >= 2.5 ? "Neutral" : "Low";
      out.push(`Over the last 7 days (${last7.length} logged days), your check-ins leaned ${topLabel} (avg ${round1(avg)}/5).`);
    }
    const goodDates = new Set(entries.filter((e) => e.mood === "Very good" || e.mood === "Good").map((e) => e.date));
    const sleepGood = (patient.sleep || []).filter((s) => goodDates.has(s.date) && s.durationMin > 0);
    if (sleepGood.length >= 2) {
      const avgSleep = round1(sleepGood.reduce((a, s) => a + s.durationMin, 0) / sleepGood.length / 60);
      out.push(`On days rated Good or Very good, your recorded sleep averaged ${avgSleep}h.`);
    }
    const prevWeek = [...dailyMoodMap.values()].filter((e) => e.date < addDays(todayISO(), -7) && e.date >= addDays(todayISO(), -14));
    if (last7.length >= 2 && prevWeek.length >= 2) {
      const a7 = last7.reduce((s, e) => s + (MOOD_META[e.mood]?.score || 3), 0) / last7.length;
      const aPrev = prevWeek.reduce((s, e) => s + (MOOD_META[e.mood]?.score || 3), 0) / prevWeek.length;
      if (a7 - aPrev >= 0.4) out.push("Your average mood score is higher this week compared to the prior 7 days.");
      else if (aPrev - a7 >= 0.4) out.push("Your average mood score dipped compared to the prior week — consider reviewing sleep or stress notes.");
    }
    return out;
  }, [dailyMoodMap, entries, patient.sleep]);

  const logMoodCheckin = async (moodValue) => {
    const targetDate = selectedDate || todayISO();
    const existingForDate = entries.find((e) => e.date === targetDate && e.mood);
    const time = currentTimeHHMM();
    setSaving(true);
    try {
      if (isConnected()) {
        const res = await createWellbeingEntry({
          date: targetDate,
          time,
          mood: moodValue,
          stressLevel: Number(stressLevel) || null,
          mindfulMinutes: Number(mindfulMinutes) || 0,
          replaceDailyMood: Boolean(existingForDate),
        });
        const saved = res.entry;
        await updatePatient(patient.id, (p) => {
          const rest = (p.mentalWellbeing || []).filter((x) => x.id !== saved.id);
          return { ...p, mentalWellbeing: [...rest, saved] };
        });
      } else {
        await updatePatient(patient.id, (p) => {
          if (existingForDate) {
            return {
              ...p,
              mentalWellbeing: (p.mentalWellbeing || []).map((x) =>
                x.id === existingForDate.id ? { ...x, mood: moodValue, time, stressLevel: Number(stressLevel) || null } : x
              ),
            };
          }
          return {
            ...p,
            mentalWellbeing: [
              ...(p.mentalWellbeing || []),
              {
                id: uid(),
                date: targetDate,
                time,
                mood: moodValue,
                stressLevel: Number(stressLevel) || null,
                mindfulMinutes: Number(mindfulMinutes) || 0,
                journal: "",
                createdAt: new Date().toISOString(),
              },
            ],
          };
        });
      }
      setSelectedMood(moodValue);
      toast(existingForDate ? `Updated ${targetDate} mood to ${moodValue}` : `Mood check-in saved (${moodValue})`);
    } catch (err) {
      toast(err.message || "Failed to save mood check-in", "error");
    } finally {
      setSaving(false);
    }
  };

  const saveJournal = async () => {
    const clean = journal.trim();
    if (!clean) {
      toast("Write a short reflection before saving", "warning");
      return;
    }
    const time = currentTimeHHMM();
    setSaving(true);
    try {
      let savedEntry;
      if (isConnected()) {
        const res = await createWellbeingEntry({
          date: selectedDate || todayISO(),
          time,
          journal: clean,
          stressLevel: Number(stressLevel) || null,
          mindfulMinutes: Number(mindfulMinutes) || 0,
        });
        savedEntry = res.entry;
      } else {
        savedEntry = {
          id: uid(),
          date: selectedDate || todayISO(),
          time,
          mood: null,
          stressLevel: Number(stressLevel) || null,
          mindfulMinutes: Number(mindfulMinutes) || 0,
          journal: clean,
          createdAt: new Date().toISOString(),
        };
      }
      await updatePatient(patient.id, (p) => ({
        ...p,
        mentalWellbeing: [...(p.mentalWellbeing || []), savedEntry],
      }));
      setJournal("");
      toast("Journal reflection saved");
    } catch (err) {
      toast(err.message || "Could not save journal entry", "error");
    } finally {
      setSaving(false);
    }
  };

  const saveEdit = async (entryId) => {
    if (!editDraft.journal.trim() && !editDraft.mood) {
      toast("Entry must keep a mood or journal note", "warning");
      return;
    }
    setSaving(true);
    try {
      const payload = {
        mood: editDraft.mood || null,
        journal: editDraft.journal.trim(),
        stressLevel: editDraft.stressLevel ? Number(editDraft.stressLevel) : null,
      };
      if (isConnected()) {
        await updateWellbeingEntry(entryId, payload);
      }
      await updatePatient(patient.id, (p) => ({
        ...p,
        mentalWellbeing: (p.mentalWellbeing || []).map((e) =>
          e.id === entryId ? { ...e, ...payload, updatedAt: new Date().toISOString() } : e
        ),
      }));
      setEditingId(null);
      toast("Journal entry updated");
    } catch (err) {
      toast(err.message || "Failed to update entry", "error");
    } finally {
      setSaving(false);
    }
  };

  const removeEntry = async (entryId) => {
    setSaving(true);
    try {
      if (isConnected()) {
        await deleteWellbeingEntry(entryId);
      }
      await updatePatient(patient.id, (p) => ({
        ...p,
        mentalWellbeing: (p.mentalWellbeing || []).filter((e) => e.id !== entryId),
      }));
      toast("Entry deleted", "warning");
    } catch (err) {
      toast(err.message || "Failed to delete entry", "error");
    } finally {
      setSaving(false);
    }
  };

  const filteredEntries = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const minDate = rangeFilter === "all" ? "" : addDays(todayISO(), -Number(rangeFilter));
    return entries.filter((e) => {
      if (minDate && e.date < minDate) return false;
      if (moodFilter !== "all" && e.mood !== moodFilter) return false;
      if (q && !(e.journal || "").toLowerCase().includes(q) && !(e.mood || "").toLowerCase().includes(q) && !(e.date || "").includes(q)) {
        return false;
      }
      return true;
    });
  }, [entries, searchQuery, moodFilter, rangeFilter]);

  const calendarCells = useMemo(() => {
    const first = new Date(calMonth.y, calMonth.m, 1);
    const startOffset = first.getDay();
    const daysInMonth = new Date(calMonth.y, calMonth.m + 1, 0).getDate();
    const cells = Array.from({ length: startOffset }, () => null);
    for (let d = 1; d <= daysInMonth; d++) {
      const iso = `${calMonth.y}-${String(calMonth.m + 1).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
      cells.push({ day: d, iso, entry: dailyMoodMap.get(iso) || null });
    }
    return cells;
  }, [calMonth, dailyMoodMap]);

  const monthLabel = new Date(calMonth.y, calMonth.m, 1).toLocaleDateString("en-US", { month: "long", year: "numeric" });
  const existingForSelected = entries.find((e) => e.date === selectedDate && e.mood);

  return (
    <div className="space-y-4">
      <div className="flex items-start justify-between flex-wrap gap-2 p-3.5 rounded-[14px]" style={{ background: COLORS.mint }}>
        <p className="text-[12.5px] leading-snug flex-1 min-w-[200px]" style={{ color: COLORS.inkSoft }}>
          This section is for personal reflection only and is not a diagnostic or clinical tool. If you're struggling, please reach out to a mental health professional.
        </p>
        <span className="inline-flex items-center gap-1.5 text-[11.5px] font-semibold px-2.5 py-1 rounded-full flex-shrink-0" style={{ background: COLORS.card, color: COLORS.primaryDark }}>
          <Lock size={11} /> Private · Never shared
        </span>
      </div>

      {/* Mood Check-in with Daily Deduplication */}
      <Card className="p-4 sm:p-5">
        <div className="flex items-center justify-between flex-wrap gap-2 mb-3">
          <div>
            <div className="text-[14px] font-semibold" style={{ color: COLORS.ink }}>Daily mood check-in</div>
            <div className="text-[12px]" style={{ color: COLORS.inkSoft }}>
              {existingForSelected
                ? `Recorded for ${selectedDate}: ${existingForSelected.mood}${existingForSelected.time ? ` at ${existingForSelected.time}` : ""}. Selecting another mood updates today's entry.`
                : `One mood check-in per day (${selectedDate}) prevents duplicate logs.`}
            </div>
          </div>
          <input
            type="date"
            value={selectedDate}
            max={todayISO()}
            onChange={(e) => setSelectedDate(e.target.value || todayISO())}
            aria-label="Check-in date"
            className="px-2.5 py-1.5 rounded-[10px] border text-[12.5px]"
            style={{ borderColor: COLORS.hair }}
          />
        </div>

        <div className="flex flex-wrap gap-2 mb-4">
          {MOOD_LIST.map((m) => {
            const active = (existingForSelected?.mood || selectedMood) === m;
            const meta = MOOD_META[m];
            return (
              <button
                key={m}
                type="button"
                disabled={saving}
                onClick={() => logMoodCheckin(m)}
                aria-pressed={active}
                className="text-[13px] font-medium px-3.5 py-2 rounded-full border transition-all disabled:opacity-50"
                style={{
                  borderColor: active ? meta.fg : COLORS.hair,
                  background: active ? meta.bg : "transparent",
                  color: active ? meta.fg : COLORS.ink,
                }}
              >
                {m}
              </button>
            );
          })}
        </div>

        <div className="grid grid-cols-2 gap-3 pt-3 border-t" style={{ borderColor: COLORS.hair }}>
          <label className="block">
            <span className="text-[12px] font-medium block mb-1" style={{ color: COLORS.inkSoft }}>Stress level (1–5)</span>
            <select
              value={stressLevel}
              onChange={(e) => setStressLevel(Number(e.target.value))}
              className="w-full px-3 py-2 rounded-[10px] border text-[13px]"
              style={{ borderColor: COLORS.hair }}
            >
              {[1, 2, 3, 4, 5].map((n) => (
                <option key={n} value={n}>{n} {n === 1 ? "— Calm" : n === 5 ? "— High" : ""}</option>
              ))}
            </select>
          </label>
          <label className="block">
            <span className="text-[12px] font-medium block mb-1" style={{ color: COLORS.inkSoft }}>Mindful minutes</span>
            <input
              type="number"
              min="0"
              max="240"
              value={mindfulMinutes}
              onChange={(e) => setMindfulMinutes(Number(e.target.value || 0))}
              className="w-full px-3 py-2 rounded-[10px] border text-[13px]"
              style={{ borderColor: COLORS.hair }}
            />
          </label>
        </div>
      </Card>

      {/* Mood Trends + Calendar + Distribution */}
      <div className="grid lg:grid-cols-2 gap-4">
        <Card className="p-4 sm:p-5">
          <div className="flex items-center justify-between mb-3">
            <span className="text-[14px] font-semibold flex items-center gap-1.5"><CalendarDays size={15} color={COLORS.primary} /> Mood Calendar</span>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                aria-label="Previous month"
                onClick={() => setCalMonth((c) => (c.m === 0 ? { y: c.y - 1, m: 11 } : { y: c.y, m: c.m - 1 }))}
                className="p-1.5 rounded-[8px] border"
                style={{ borderColor: COLORS.hair }}
              >
                <ChevronLeft size={14} />
              </button>
              <span className="text-[12.5px] font-medium min-w-[110px] text-center">{monthLabel}</span>
              <button
                type="button"
                aria-label="Next month"
                onClick={() => setCalMonth((c) => (c.m === 11 ? { y: c.y + 1, m: 0 } : { y: c.y, m: c.m + 1 }))}
                className="p-1.5 rounded-[8px] border"
                style={{ borderColor: COLORS.hair }}
              >
                <ChevronRight size={14} />
              </button>
            </div>
          </div>
          <div className="grid grid-cols-7 gap-1 text-center text-[11px] font-semibold mb-1.5" style={{ color: COLORS.inkFaint }}>
            {["S", "M", "T", "W", "T", "F", "S"].map((d, i) => <div key={i}>{d}</div>)}
          </div>
          <div className="grid grid-cols-7 gap-1">
            {calendarCells.map((cell, idx) => {
              if (!cell) return <div key={idx} className="h-9" />;
              const meta = cell.entry ? MOOD_META[cell.entry.mood] : null;
              const isSelected = cell.iso === selectedDate;
              return (
                <button
                  key={cell.iso}
                  type="button"
                  onClick={() => setSelectedDate(cell.iso)}
                  title={cell.entry ? `${cell.iso}: ${cell.entry.mood}` : cell.iso}
                  className="h-9 rounded-[10px] flex flex-col items-center justify-center text-[11.5px] font-medium border transition-colors"
                  style={{
                    background: meta ? meta.bg : COLORS.surface2,
                    color: meta ? meta.fg : COLORS.inkSoft,
                    borderColor: isSelected ? COLORS.primary : "transparent",
                  }}
                >
                  <span>{cell.day}</span>
                </button>
              );
            })}
          </div>
        </Card>

        <Card className="p-4 sm:p-5">
          <div className="text-[14px] font-semibold mb-3">Mood Trends & Distribution (30d)</div>
          {trendChartData.length >= 2 ? (
            <div style={{ width: "100%", height: 150 }} className="mb-4">
              <ResponsiveContainer>
                <BarChart data={trendChartData} margin={{ top: 4, right: 4, left: -24, bottom: 0 }}>
                  <CartesianGrid stroke={COLORS.hair} vertical={false} />
                  <XAxis dataKey="date" tick={{ fontSize: 10, fill: COLORS.inkSoft }} axisLine={false} tickLine={false} />
                  <YAxis domain={[0, 5]} ticks={[1, 2, 3, 4, 5]} tick={{ fontSize: 10, fill: COLORS.inkSoft }} axisLine={false} tickLine={false} />
                  <Tooltip content={<CustomTooltip />} />
                  <Bar dataKey="score" name="Mood score" fill={COLORS.primary} radius={[4, 4, 0, 0]} />
                </BarChart>
              </ResponsiveContainer>
            </div>
          ) : (
            <div className="text-[12.5px] py-6 text-center" style={{ color: COLORS.inkSoft }}>Log at least 2 days to visualize your trend chart.</div>
          )}
          <div className="space-y-1.5">
            {MOOD_LIST.map((m) => {
              const count = moodDistribution.counts[m] || 0;
              const pct = moodDistribution.total ? Math.round((count / moodDistribution.total) * 100) : 0;
              const meta = MOOD_META[m];
              return (
                <div key={m} className="flex items-center gap-2 text-[12px]">
                  <span className="w-16 flex-shrink-0" style={{ color: COLORS.inkSoft }}>{m}</span>
                  <div className="flex-1 h-2 rounded-full overflow-hidden" style={{ background: COLORS.surface2 }}>
                    <div className="h-full rounded-full" style={{ width: `${pct}%`, background: meta.fg }} />
                  </div>
                  <span className="w-10 text-right tabular-nums font-medium" style={{ color: COLORS.inkSoft }}>{count}</span>
                </div>
              );
            })}
          </div>
        </Card>
      </div>

      {/* Factual Observations */}
      {observations.length > 0 && (
        <Card className="p-4 sm:p-5">
          <div className="flex items-center gap-2 font-semibold text-[14px] mb-2">
            <Sparkles size={15} color={COLORS.primary} /> Personal Reflection Observations
          </div>
          <ul className="space-y-1.5 text-[13px]" style={{ color: COLORS.inkSoft }}>
            {observations.map((obs, idx) => <li key={idx}>• {obs}</li>)}
          </ul>
          <div className="text-[11px] mt-2" style={{ color: COLORS.inkFaint }}>Summary of your recorded entries only — not a mental health diagnosis.</div>
        </Card>
      )}

      {/* Journal Editor */}
      <Card className="p-4 sm:p-5">
        <div className="text-[14px] font-semibold mb-2">Private Reflection Journal</div>
        <p className="text-[12px] mb-3" style={{ color: COLORS.inkSoft }}>Entries save with automatic timestamps ({selectedDate}) to your private account.</p>
        <textarea
          value={journal}
          onChange={(e) => setJournal(e.target.value)}
          rows={3}
          placeholder="What's on your mind? Sleep, energy, medication side effects, or thoughts for today…"
          className="w-full px-3 py-2.5 rounded-[14px] text-[14px] border outline-none focus:ring-2 focus:ring-offset-1"
          style={{ borderColor: COLORS.hair, "--tw-ring-color": COLORS.primary }}
        />
        <div className="mt-3 flex items-center justify-between flex-wrap gap-2">
          <button
            type="button"
            disabled={saving}
            onClick={saveJournal}
            className="text-[13.5px] font-medium px-4 py-2.5 rounded-[10px] text-white disabled:opacity-50"
            style={{ background: COLORS.primary }}
          >
            {saving ? "Saving…" : "Save journal entry"}
          </button>
          <span className="text-[11.5px]" style={{ color: COLORS.inkFaint }}>{journal.length}/4000 chars</span>
        </div>
      </Card>

      {/* Search, Filter & History */}
      <Card className="p-4 sm:p-5">
        <div className="flex items-center justify-between flex-wrap gap-2 mb-4">
          <div className="text-[14px] font-semibold">History & Journal Entries ({filteredEntries.length})</div>
          <div className="flex flex-wrap gap-2 w-full sm:w-auto">
            <div className="relative flex-1 sm:w-48">
              <SearchIcon size={14} className="absolute left-3 top-1/2 -translate-y-1/2" color={COLORS.inkFaint} />
              <input
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Search entries…"
                aria-label="Search wellbeing entries"
                className="w-full pl-8 pr-3 py-1.5 rounded-[10px] border text-[12.5px]"
                style={{ borderColor: COLORS.hair }}
              />
            </div>
            <select value={moodFilter} onChange={(e) => setMoodFilter(e.target.value)} aria-label="Filter by mood" className="px-2.5 py-1.5 rounded-[10px] border text-[12.5px]" style={{ borderColor: COLORS.hair }}>
              <option value="all">All moods</option>
              {MOOD_LIST.map((m) => <option key={m} value={m}>{m}</option>)}
            </select>
            <select value={rangeFilter} onChange={(e) => setRangeFilter(e.target.value)} aria-label="Filter by timeframe" className="px-2.5 py-1.5 rounded-[10px] border text-[12.5px]" style={{ borderColor: COLORS.hair }}>
              <option value="7">Last 7D</option>
              <option value="30">Last 30D</option>
              <option value="all">All time</option>
            </select>
          </div>
        </div>

        {filteredEntries.length === 0 ? (
          <EmptyState icon={Smile} title="No matching entries" body="Log a mood check-in or write a private journal reflection above." />
        ) : (
          <div className="space-y-3">
            {filteredEntries.map((r) => {
              const meta = r.mood ? MOOD_META[r.mood] : null;
              const isEditing = editingId === r.id;
              return (
                <div key={r.id} className="p-3.5 rounded-[14px] border" style={{ borderColor: COLORS.hair, background: COLORS.surface2 }}>
                  {isEditing ? (
                    <div className="space-y-2.5">
                      <div className="flex flex-wrap gap-2">
                        <select
                          value={editDraft.mood || ""}
                          onChange={(e) => setEditDraft((d) => ({ ...d, mood: e.target.value }))}
                          className="px-2.5 py-1.5 rounded-[10px] border text-[12.5px]"
                          style={{ borderColor: COLORS.hair, background: COLORS.card }}
                        >
                          <option value="">No mood label</option>
                          {MOOD_LIST.map((m) => <option key={m} value={m}>{m}</option>)}
                        </select>
                      </div>
                      <textarea
                        value={editDraft.journal}
                        onChange={(e) => setEditDraft((d) => ({ ...d, journal: e.target.value }))}
                        rows={2}
                        className="w-full px-3 py-2 rounded-[10px] border text-[13px]"
                        style={{ borderColor: COLORS.hair, background: COLORS.card }}
                      />
                      <div className="flex gap-2">
                        <button type="button" onClick={() => saveEdit(r.id)} className="text-[12px] font-medium px-3 py-1.5 rounded-[8px] text-white" style={{ background: COLORS.primary }}>Save changes</button>
                        <button type="button" onClick={() => setEditingId(null)} className="text-[12px] font-medium px-3 py-1.5 rounded-[8px] border" style={{ borderColor: COLORS.hair }}>Cancel</button>
                      </div>
                    </div>
                  ) : (
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center flex-wrap gap-2 text-[12px]" style={{ color: COLORS.inkSoft }}>
                          <span className="font-semibold">{r.date}</span>
                          {r.time && <span>· {r.time}</span>}
                          {meta && (
                            <span className="px-2 py-0.5 rounded-full text-[11px] font-semibold" style={{ background: meta.bg, color: meta.fg }}>
                              {r.mood}
                            </span>
                          )}
                          {r.stressLevel != null && <span>· Stress {r.stressLevel}/5</span>}
                          {r.mindfulMinutes > 0 && <span>· {r.mindfulMinutes}m mindful</span>}
                        </div>
                        {r.journal ? (
                          <div className="text-[13.5px] mt-1.5 whitespace-pre-wrap break-words" style={{ color: COLORS.ink }}>{r.journal}</div>
                        ) : !meta ? (
                          <div className="text-[13px] mt-1" style={{ color: COLORS.inkSoft }}>Mindful reflection logged</div>
                        ) : null}
                      </div>
                      <div className="flex items-center gap-1 flex-shrink-0">
                        <button
                          type="button"
                          aria-label="Edit journal entry"
                          onClick={() => {
                            setEditingId(r.id);
                            setEditDraft({ mood: r.mood || "", journal: r.journal || "", stressLevel: r.stressLevel ?? "" });
                          }}
                          className="p-1.5 rounded-[8px] hover:bg-black/5"
                          style={{ color: COLORS.inkSoft }}
                        >
                          <Pencil size={13} />
                        </button>
                        <ConfirmButton onConfirm={() => removeEntry(r.id)} icon={Trash2} label="Delete entry" confirmLabel="Delete" />
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </Card>
    </div>
  );
}

/* -------------------------------- trends -------------------------------- */

export function HealthTrends({ patient }) {
  const trends = healthTrendSummaries(patient);
  return (
    <div>
      <Heading size={22} className="mb-1">Health Trends</Heading>
      <p className="text-[13px] mb-5" style={{ color: COLORS.inkSoft }}>Based on your recorded data over the last 30 days. This is an observation, not a diagnosis.</p>
      {trends.length === 0 ? <EmptyState icon={TrendingUp} title="Not enough data yet" body="Trends appear once you have a few weeks of readings." /> : (
        <div className="grid sm:grid-cols-2 gap-3">
          {trends.map((t) => (
            <Card key={t.key} className="p-4 flex items-center justify-between">
              <span className="text-[14px] font-medium">{t.label}</span>
              <TrendPill direction={t.direction} />
            </Card>
          ))}
        </div>
      )}
    </div>
  );
}

/* -------------------------------- timeline -------------------------------- */

const TIMELINE_CATEGORIES = [
  { id: "all", label: "All" },
  { id: CATEGORIES.MEDICATION, label: "Medications" },
  { id: CATEGORIES.VITALS, label: "Vitals" },
  { id: CATEGORIES.ACTIVITY, label: "Activity" },
  { id: CATEGORIES.SLEEP, label: "Sleep" },
  { id: CATEGORIES.NUTRITION, label: "Nutrition" },
  { id: CATEGORIES.APPOINTMENT, label: "Appointments" },
];

export function HealthTimeline({ patient }) {
  const [filter, setFilter] = useState("all");
  const [days, setDays] = useState(1);
  const events = timelineEvents(patient, { days }).filter((e) => filter === "all" || e.category === filter);
  const grouped = events.reduce((acc, e) => { (acc[e.date] = acc[e.date] || []).push(e); return acc; }, {});

  return (
    <div>
      <Heading size={22} className="mb-1">Health Timeline</Heading>
      <p className="text-[13px] mb-4" style={{ color: COLORS.inkSoft }}>Every recorded event, in one place.</p>
      <div className="flex flex-wrap gap-2 mb-5">
        <SegmentedControl options={[{ value: 1, label: "Today" }, { value: 7, label: "7D" }, { value: 30, label: "30D" }]} value={days} onChange={setDays} />
        <select value={filter} onChange={(e) => setFilter(e.target.value)}
          className="px-3 py-1.5 rounded-full text-[12.5px] font-medium border" style={{ borderColor: COLORS.hair }}>
          {TIMELINE_CATEGORIES.map((c) => <option key={c.id} value={c.id}>{c.label}</option>)}
        </select>
      </div>
      {Object.keys(grouped).length === 0 ? <EmptyState icon={HistoryIcon} title="Nothing recorded" body="Events will appear here as you log data." /> : (
        Object.entries(grouped).sort((a, b) => (a[0] < b[0] ? 1 : -1)).map(([date, evs]) => (
          <div key={date} className="mb-5">
            <div className="text-[13px] font-semibold mb-2" style={{ color: COLORS.inkSoft }}>{date === todayISO() ? "Today" : date}</div>
            <Card className="p-4">
              {evs.map((e, i) => (
                <div key={e.id} className={`flex items-center gap-3 py-2 ${i < evs.length - 1 ? "border-b" : ""}`} style={{ borderColor: COLORS.hair }}>
                  <span className="text-[12.5px] font-medium w-14 flex-shrink-0" style={{ color: COLORS.inkSoft }}>{e.time}</span>
                  <span className="text-[13.5px]">{e.title}</span>
                </div>
              ))}
            </Card>
          </div>
        ))
      )}
    </div>
  );
}

/* -------------------------------- health hub -------------------------------- */

export default function HealthHub({ patient, updatePatient, initialSection, initialMetric, onConsumeParams }) {
  const [section, setSection] = useState(initialSection || "vitals");
  const [metric, setMetric] = useState(initialMetric || null);

  React.useEffect(() => {
    if (initialSection) setSection(initialSection);
    if (initialMetric) { setSection("vitals"); setMetric(initialMetric); }
    if ((initialSection || initialMetric) && onConsumeParams) onConsumeParams();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialSection, initialMetric]);

  if (metric) return <MetricDetail patient={patient} metricKey={metric} updatePatient={updatePatient} onBack={() => setMetric(null)} />;

  return (
    <div>
      <Heading size={26} className="mb-4">Health</Heading>
      {/* Horizontally scrollable pill tab bar */}
      <div
        className="flex gap-1.5 overflow-x-auto pb-1 mb-5 -mx-1 px-1"
        style={{ scrollbarWidth: "none" }}
      >
        {CATEGORY_TABS.map((tab) => (
          <button
            key={tab.id}
            onClick={() => setSection(tab.id)}
            className="flex items-center gap-1.5 px-3.5 py-2 rounded-full whitespace-nowrap text-[13px] font-medium flex-shrink-0 focus:outline-none"
            style={{
              background: section === tab.id ? COLORS.primary : COLORS.surface2,
              color: section === tab.id ? "white" : COLORS.inkSoft,
            }}
          >
            <tab.icon size={14} strokeWidth={2.2} />
            {tab.label}
          </button>
        ))}
      </div>
      {section === "vitals" && <VitalsGrid patient={patient} goToMetric={setMetric} />}
      {section === "activity" && <ActivitySection patient={patient} updatePatient={updatePatient} />}
      {section === "sleep" && <SleepSection patient={patient} updatePatient={updatePatient} />}
      {section === "body" && <BodySection patient={patient} updatePatient={updatePatient} />}
      {section === "nutrition" && <NutritionSection patient={patient} updatePatient={updatePatient} />}
      {section === "hydration" && <HydrationSection patient={patient} updatePatient={updatePatient} />}
      {section === "mobility" && <MobilitySection patient={patient} />}
      {section === "mental" && <MentalWellbeingSection patient={patient} updatePatient={updatePatient} />}
      {section === "trends" && <HealthTrends patient={patient} />}
      {section === "timeline" && <HealthTimeline patient={patient} />}
    </div>
  );
}
