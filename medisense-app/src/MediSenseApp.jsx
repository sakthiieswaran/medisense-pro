import React, { useState, useEffect, useCallback, useRef, lazy, Suspense } from "react";
import { Routes, Route, Navigate, useNavigate, useLocation, useParams } from "react-router-dom";
import { motion, AnimatePresence } from "framer-motion";
import { Pill, Search as SearchIcon, AlertTriangle } from "lucide-react";
import {
  COLORS, FONT_STACK, FONT_IMPORT, ThemeProvider, ToastHost, toast, uid,
  STORAGE_KEY, SESSION_KEY, IconThemeToggle as IconThemeToggleBtn,
} from "./shared.jsx";
import { buildSeedData, emptyClinicData } from "./data/seed.js";
import {
  whoAmI, logout as apiLogout, getToken, getCachedUser, remoteGet, remoteSet, isConnected, API_BASE, IS_API_CONFIGURED,
  checkSessionValidity, touchSessionActivity, expireSession, subscribeAuthSync, initSessionMeta, getSessionMeta,
} from "./apiStorage.js";
import { startForegroundReminderLoop } from "./lib/pushNotifications.js";

import ErrorBoundary from "./components/ErrorBoundary.jsx";
import { Sidebar, MobileTabBar, MoreSheet } from "./components/nav.jsx";
import LoginPage from "./features/Auth.jsx";

/* Code-split feature modules */
const SearchOverlay = lazy(() => import("./features/Search.jsx"));
const TodayDashboard = lazy(() => import("./features/Today.jsx"));
const HealthHub = lazy(() => import("./features/Health.jsx"));
const MedicationsHub = lazy(() => import("./features/Medications.jsx"));
const RecordsHub = lazy(() => import("./features/Records.jsx"));
const CareHub = lazy(() => import("./features/Care.jsx"));
const CaregiverHub = lazy(() => import("./features/Caregiver.jsx"));
const InsightsHub = lazy(() => import("./features/Insights.jsx"));
const ProfileHub = lazy(() => import("./features/Profile.jsx").then((m) => ({ default: m.ProfileHub })));
const SettingsPage = lazy(() => import("./features/Profile.jsx").then((m) => ({ default: m.SettingsPage })));
const PrivacyCenter = lazy(() => import("./features/Profile.jsx").then((m) => ({ default: m.PrivacyCenter })));
const DoctorPatientsList = lazy(() => import("./features/Doctor.jsx").then((m) => ({ default: m.DoctorPatientsList })));
const DoctorPatientDetail = lazy(() => import("./features/Doctor.jsx").then((m) => ({ default: m.DoctorPatientDetail })));
const DoctorAvailability = lazy(() => import("./features/Doctor.jsx").then((m) => ({ default: m.DoctorAvailability })));
const DoctorProfile = lazy(() => import("./features/Doctor.jsx").then((m) => ({ default: m.DoctorProfile })));

const ALLOW_DEMO = !import.meta.env.PROD || !API_BASE;

function RouteFallback() {
  return (
    <div className="flex flex-col items-center justify-center py-24 gap-3">
      <div
        className="w-8 h-8 rounded-full border-2 animate-spin"
        style={{ borderColor: "var(--color-primary-soft, rgba(13, 115, 119, 0.2))", borderTopColor: COLORS.primary }}
      />
      <span className="text-[13px] font-medium" style={{ color: COLORS.inkSoft }}>Loading view…</span>
    </div>
  );
}

/* =========================================================================
   MediSense — root app with URL routing, server auth hydration, & ErrorBoundary
   ========================================================================= */

function useMediSenseData() {
  const [data, setData] = useState(() => emptyClinicData());
  const [loading, setLoading] = useState(false);
  const [syncError, setSyncError] = useState("");

  useEffect(() => {
    const onSyncStatus = (ev) => {
      if (ev?.detail?.ok) setSyncError("");
      else if (ev?.detail?.error) setSyncError(ev.detail.error);
    };
    window.addEventListener("medisense:sync-status", onSyncStatus);
    return () => window.removeEventListener("medisense:sync-status", onSyncStatus);
  }, []);

  const loadForActiveUser = useCallback(async () => {
    setLoading(true);
    setSyncError("");
    try {
      const res = await window.storage.get(STORAGE_KEY, false);
      setData(JSON.parse(res.value));
    } catch (err) {
      const isMissingKey = err?.status === 404 || String(err?.message || "").startsWith("Key not found:");
      if (!isMissingKey && isConnected()) {
        const msg = err?.message || "Cannot reach MediSense backend server.";
        setSyncError(msg);
        throw err;
      }
      setData(ALLOW_DEMO && !IS_API_CONFIGURED ? buildSeedData() : emptyClinicData());
    } finally {
      setLoading(false);
    }
  }, []);

  const persist = useCallback(async (next) => {
    setData(next);
    try {
      await window.storage.set(STORAGE_KEY, JSON.stringify(next), false);
      setSyncError("");
    } catch (err) {
      if (isConnected()) {
        const msg = err?.message || "Could not save changes to MediSense backend server.";
        setSyncError(msg);
        toast(msg, "warning", { groupKey: "sync-error" });
      }
    }
  }, []);

  return { data, setData: persist, resetToSeed: () => { setSyncError(""); setData(emptyClinicData()); }, loadForActiveUser, loading, syncError, setSyncError };
}

function emptyPatient(name, customId = null, email = "") {
  return {
    id: customId || uid(),
    name,
    age: "",
    dob: "",
    sex: "",
    bloodGroup: "",
    email,
    phone: "",
    emergencyContact: "",
    conditions: "",
    allergies: "",
    medications: [],
    logs: [],
    healthRecords: [],
    notifications: [],
    aiMessages: [],
    nextVisit: null,
    appointmentHistory: [],
    messages: [],
    activity: [],
    sleep: [],
    nutrition: [],
    hydration: [],
    mobility: [],
    mentalWellbeing: [],
    workouts: [],
    body: { heightCm: null, bodyFatPct: null, leanMassKg: null, waistCm: null, history: [] },
    records: { conditions: [], allergies: [], labResults: [], immunizations: [], procedures: [], hospitalizations: [], documents: [] },
    careTeam: [],
    healthShares: [],
    dataSources: [{ id: uid(), name: "MediSense manual entry", type: "manual", connected: true, lastSync: new Date().toISOString().slice(0, 10) }],
    goals: { dailySteps: 8000, steps: 8000, sleepHours: 8, adherencePct: 90, weightTargetKg: null },
    dashboardPrefs: {
      favoriteMetrics: ["heartRate", "bloodPressure", "glucose"],
      enabledCards: ["snapshot", "medications", "goals", "activity", "sleep", "trends", "alerts", "appointment"],
      cardOrder: ["snapshot", "medications", "goals", "activity", "sleep", "trends", "alerts", "appointment"],
    },
  };
}

function HealthMetricRoute({ patient, updatePatient, navParams, clearParams }) {
  const { metric } = useParams();
  return (
    <HealthHub
      patient={patient}
      updatePatient={updatePatient}
      initialSection={navParams.section}
      initialMetric={metric || navParams.metric}
      onConsumeParams={clearParams}
    />
  );
}

function DoctorDetailRoute({ data, setData, onBack }) {
  const { patientId } = useParams();
  const target = (data.patients || []).find((p) => p.id === patientId || p.userId === patientId) || null;
  return <DoctorPatientDetail data={data} setData={setData} patient={target} patientId={patientId} onBack={onBack} />;
}

/* -------------------------------- app shell -------------------------------- */

function AppShell({ data, setData, session, onLogout, syncError, onRetrySync }) {
  const { role, patientId, offlineDemo } = session;
  const [navParams, setNavParams] = useState({});
  const [moreOpen, setMoreOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);

  const navigate = useNavigate();
  const location = useLocation();

  const patient = role === "patient"
    ? (data.patients.find((p) => p.id === patientId) || data.patients[0] || emptyPatient("Patient"))
    : null;
  const unread = patient ? (patient.notifications || []).filter((n) => !n.read).length : 0;

  const latestPatientRef = useRef(patient);
  latestPatientRef.current = patient;

  useEffect(() => {
    if (role !== "patient") return undefined;
    return startForegroundReminderLoop(
      () => latestPatientRef.current,
      ({ body }) => toast(body, "warning")
    );
  }, [role]);

  const updatePatient = useCallback(async (pid, updater) => {
    let updatedPatient = null;
    const patients = data.patients.map((p) => {
      if (p.id === pid) {
        updatedPatient = updater(p);
        return updatedPatient;
      }
      return p;
    });
    if (updatedPatient && session?.patientId === pid && updatedPatient.name && updatedPatient.name !== session.name) {
      const nextSess = { ...session, name: updatedPatient.name };
      try { await window.storage.set(SESSION_KEY, JSON.stringify(nextSess), false); } catch {}
    }
    await setData({ ...data, patients });
  }, [data, setData, session]);

  const goTo = useCallback((id, params = {}) => {
    setNavParams(params);
    setMoreOpen(false);
    if (role === "doctor") {
      if (id === "patients") {
        navigate(params.patientId ? `/doctor/patients/${encodeURIComponent(params.patientId)}` : "/doctor");
      } else if (id === "availability") {
        navigate("/doctor/availability");
      } else if (id === "profile") {
        navigate("/doctor/profile");
      } else if (id === "settings") {
        navigate("/doctor/settings");
      } else {
        navigate("/doctor");
      }
      return;
    }

    if (role === "caregiver") {
      if (id === "settings") navigate("/settings");
      else navigate("/caregiver");
      return;
    }

    // Patient routes
    if (id === "today") navigate("/");
    else if (id === "health") navigate(params.metric ? `/health/${encodeURIComponent(params.metric)}` : "/health");
    else if (id === "medications") navigate("/medications");
    else if (id === "records") navigate("/records");
    else if (id === "care") navigate("/care");
    else if (id === "insights") navigate("/insights");
    else if (id === "reports") navigate("/reports");
    else if (id === "profile") navigate("/profile");
    else if (id === "settings") navigate("/settings");
    else if (id === "privacy") navigate("/privacy");
    else navigate("/");
  }, [navigate, role]);

  const clearParams = useCallback(() => setNavParams({}), []);

  useEffect(() => {
    const onKey = (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setSearchOpen(true);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const activeId = (() => {
    const p = location.pathname;
    if (role === "doctor") {
      if (p.startsWith("/doctor/availability")) return "availability";
      if (p.startsWith("/doctor/profile")) return "profile";
      if (p.startsWith("/doctor/settings")) return "settings";
      return "patients";
    }
    if (role === "caregiver") {
      return p.startsWith("/settings") ? "settings" : "caregiver";
    }
    if (p.startsWith("/health")) return "health";
    if (p.startsWith("/medications")) return "medications";
    if (p.startsWith("/records")) return "records";
    if (p.startsWith("/care")) return "care";
    if (p.startsWith("/insights")) return "insights";
    if (p.startsWith("/reports")) return "insights";
    if (p.startsWith("/profile")) return "profile";
    if (p.startsWith("/settings")) return "settings";
    if (p.startsWith("/privacy")) return "privacy";
    return "today";
  })();

  const morePatientIds = ["care", "insights", "reports", "profile", "settings", "privacy"];
  const moreDoctorIds = ["profile", "settings"];
  const moreCaregiverIds = ["settings"];
  const moreActive = role === "doctor"
    ? moreDoctorIds.includes(activeId)
    : role === "caregiver"
    ? moreCaregiverIds.includes(activeId)
    : morePatientIds.includes(activeId);

  const settingsPatientFallback = patient || data.patients?.[0] || emptyPatient(session.name || "Caregiver");

  return (
    <div style={{ background: COLORS.bg, minHeight: "100%", fontFamily: FONT_STACK, color: COLORS.ink }}>
      <style>{FONT_IMPORT}</style>
      <a href="#main-content" className="skip-link">Skip to content</a>
      <div className="flex">
        <Sidebar role={role} user={{ ...session, name: (role === "patient" && patient?.name) ? patient.name : session.name }} activeId={activeId} onSelect={(id) => goTo(id)} onLogout={onLogout} onSearch={() => setSearchOpen(true)} />

        <div className="flex-1 min-w-0">
          <div
            className="md:hidden flex items-center justify-between px-4 sm:px-5 pb-3.5 sticky top-0 z-10"
            style={{
              background: "var(--color-glass)",
              backdropFilter: "blur(20px) saturate(180%)",
              borderBottom: `1px solid ${COLORS.hair}`,
              paddingTop: "max(env(safe-area-inset-top), 14px)",
            }}
          >
            <div className="flex items-center gap-2.5">
              <div className="w-8 h-8 rounded-[10px] flex items-center justify-center text-white font-bold" style={{ background: COLORS.primary }}>
                <Pill size={16} color="white" />
              </div>
              <div>
                <span className="font-bold text-[16px] tracking-tight block leading-tight" style={{ color: COLORS.ink }}>MediSense</span>
                <span className="text-[10.5px] uppercase tracking-wider font-semibold" style={{ color: COLORS.primary }}>
                  {role === "doctor" ? "Clinical Portal" : role === "caregiver" ? "Caregiver Portal" : "Health Portal"}
                </span>
              </div>
            </div>
            <div className="flex items-center gap-1.5">
              {role !== "caregiver" && (
                <button onClick={() => setSearchOpen(true)} aria-label="Search MediSense" className="w-9 h-9 rounded-full flex items-center justify-center" style={{ background: COLORS.card, boxShadow: COLORS.cardShadow }}>
                  <SearchIcon size={15} color={COLORS.inkSoft} />
                </button>
              )}
              <IconThemeToggleBtn />
            </div>
          </div>

          <main id="main-content" className="p-3.5 sm:p-6 md:p-7 lg:p-8 pb-[calc(env(safe-area-inset-bottom)+88px)] md:pb-8 max-w-6xl mx-auto">
            {syncError && (
              <div
                role="alert"
                className="mb-4 px-4 py-3 rounded-[14px] border flex flex-wrap items-center justify-between gap-3 text-[13px]"
                style={{ background: COLORS.dangerSoft, borderColor: COLORS.coral, color: COLORS.coral }}
              >
                <div className="flex items-center gap-2 font-medium">
                  <AlertTriangle size={16} className="flex-shrink-0" />
                  <span>Backend connection issue: {syncError}</span>
                </div>
                {onRetrySync && (
                  <button
                    type="button"
                    onClick={() => onRetrySync().catch(() => {})}
                    className="text-[12.5px] font-semibold px-3 py-1.5 rounded-[10px] text-white"
                    style={{ background: COLORS.coral }}
                  >
                    Retry sync
                  </button>
                )}
              </div>
            )}
            <ErrorBoundary resetKey={location.pathname} onReset={() => goTo(role === "doctor" ? "patients" : role === "caregiver" ? "caregiver" : "today")}>
              <Suspense fallback={<RouteFallback />}>
                <div key={location.pathname} style={{ animation: "fadeIn 0.18s ease-out" }}>
                  {role === "patient" && (
                    <Routes>
                      <Route path="/" element={<TodayDashboard data={data} patient={patient} updatePatient={updatePatient} goTo={goTo} />} />
                      <Route path="/health" element={<HealthHub patient={patient} updatePatient={updatePatient} initialSection={navParams.section} initialMetric={navParams.metric} onConsumeParams={clearParams} />} />
                      <Route path="/health/:metric" element={<HealthMetricRoute patient={patient} updatePatient={updatePatient} navParams={navParams} clearParams={clearParams} />} />
                      <Route path="/medications" element={<MedicationsHub patient={patient} updatePatient={updatePatient} />} />
                      <Route path="/records" element={<RecordsHub patient={patient} updatePatient={updatePatient} />} />
                      <Route path="/care" element={<CareHub data={data} setData={setData} patient={patient} updatePatient={updatePatient} initialSection={navParams.section} onConsumeParams={clearParams} />} />
                      <Route path="/care/invitations" element={<CareHub data={data} setData={setData} patient={patient} updatePatient={updatePatient} initialSection="invitations" onConsumeParams={clearParams} />} />
                      <Route path="/care/doctors" element={<CareHub data={data} setData={setData} patient={patient} updatePatient={updatePatient} initialSection="doctors" onConsumeParams={clearParams} />} />
                      <Route path="/insights" element={<InsightsHub data={data} patient={patient} updatePatient={updatePatient} initialSection={navParams.section} onConsumeParams={clearParams} />} />
                      <Route path="/reports" element={<InsightsHub data={data} patient={patient} updatePatient={updatePatient} initialSection="reports" onConsumeParams={clearParams} />} />
                      <Route path="/profile" element={<ProfileHub data={data} setData={setData} patient={patient} updatePatient={updatePatient} />} />
                      <Route path="/settings" element={<SettingsPage data={data} setData={setData} patient={patient} updatePatient={updatePatient} />} />
                      <Route path="/privacy" element={<PrivacyCenter data={data} patient={patient} updatePatient={updatePatient} onAccountDeleted={onLogout} />} />
                      <Route path="*" element={<Navigate to="/" replace />} />
                    </Routes>
                  )}

                  {role === "doctor" && (
                    <Routes>
                      <Route path="/doctor" element={<DoctorPatientsList data={data} setData={setData} onSelect={(pid) => goTo("patients", { patientId: pid })} />} />
                      <Route path="/doctor/patients/:patientId" element={<DoctorDetailRoute data={data} setData={setData} onBack={() => navigate("/doctor")} />} />
                      <Route path="/doctor/availability" element={<DoctorAvailability data={data} setData={setData} />} />
                      <Route path="/doctor/profile" element={<DoctorProfile data={data} setData={setData} />} />
                      <Route path="/doctor/settings" element={<DoctorProfile data={data} setData={setData} />} />
                      <Route path="*" element={<Navigate to="/doctor" replace />} />
                    </Routes>
                  )}

                  {role === "caregiver" && (
                    <Routes>
                      <Route path="/caregiver" element={<CaregiverHub data={data} offlineDemo={offlineDemo} />} />
                      <Route path="/settings" element={<SettingsPage data={data} setData={setData} patient={settingsPatientFallback} updatePatient={updatePatient} />} />
                      <Route path="*" element={<Navigate to="/caregiver" replace />} />
                    </Routes>
                  )}
                </div>
              </Suspense>
            </ErrorBoundary>
          </main>
        </div>
      </div>

      <MobileTabBar role={role} activeId={activeId} onSelect={(id) => goTo(id)} moreActive={moreActive} onMoreClick={() => setMoreOpen(true)} unread={unread} />
      <MoreSheet open={moreOpen} onClose={() => setMoreOpen(false)} role={role} activeId={activeId} onSelect={(id) => goTo(id)} onLogout={onLogout} />
      <Suspense fallback={null}>
        {role === "patient" && patient && <SearchOverlay open={searchOpen} onClose={() => setSearchOpen(false)} data={data} patient={patient} role="patient" goTo={goTo} />}
        {role === "doctor" && <SearchOverlay open={searchOpen} onClose={() => setSearchOpen(false)} data={data} role="doctor" goTo={goTo} />}
      </Suspense>
    </div>
  );
}

/* ------------------------------------ root app ----------------------------------- */

export default function MediSenseApp() {
  const { data, setData, resetToSeed, loadForActiveUser, loading, syncError } = useMediSenseData();
  const [session, setSession] = useState(null);
  const [sessionNotice, setSessionNotice] = useState("");
  const [startupError, setStartupError] = useState("");
  const [authChecking, setAuthChecking] = useState(true);
  const navigate = useNavigate();
  const initStartedRef = useRef(false);

  const bootstrapSession = useCallback(async () => {
    setAuthChecking(true);
    setStartupError("");
    try {
      const token = getToken();
      if (token) {
        const validity = checkSessionValidity();
        if (!validity.valid) {
          expireSession(validity.reason, validity.message);
          return;
        }
        try {
          const user = await whoAmI();
          if (user) {
            await loadForActiveUser();
            const savedRaw = await window.storage.get(SESSION_KEY, false).catch(() => null);
            const saved = savedRaw ? JSON.parse(savedRaw.value) : null;
            setSession({
              loggedIn: true,
              role: user.role,
              name: user.name,
              userId: user.id,
              patientId: saved?.patientId,
              offlineDemo: Boolean(user.offline),
            });
            if (!getSessionMeta()) initSessionMeta(user);
            else touchSessionActivity();
            return;
          }
        } catch (err) {
          const postValidity = checkSessionValidity();
          if (postValidity.valid && getToken()) {
            const cached = getCachedUser();
            if (IS_API_CONFIGURED && cached && !cached.offline) {
              setStartupError(
                err?.message || `Cannot connect to the MediSense backend server (${API_BASE}). Please retry or verify the backend service is running.`
              );
              return;
            }
            if (cached) {
              await loadForActiveUser();
              const savedRaw = await window.storage.get(SESSION_KEY, false).catch(() => null);
              const saved = savedRaw ? JSON.parse(savedRaw.value) : null;
              setSession({
                loggedIn: true,
                role: cached.role,
                name: cached.name,
                userId: cached.id,
                patientId: saved?.patientId,
                offlineDemo: Boolean(cached.offline),
              });
              if (!getSessionMeta()) initSessionMeta(cached);
              else touchSessionActivity();
              return;
            }
          }
        }
      }

      if (ALLOW_DEMO) {
        const s = await window.storage.get(SESSION_KEY, false).catch(() => null);
        const parsed = s ? JSON.parse(s.value) : null;
        if (parsed?.loggedIn && parsed?.offlineDemo) {
          const validity = checkSessionValidity();
          if (validity.valid) {
            await loadForActiveUser();
            setSession(parsed);
            if (!getSessionMeta()) initSessionMeta({ id: parsed.userId });
            else touchSessionActivity();
          } else {
            setSessionNotice(validity.message);
            try { await window.storage.delete(SESSION_KEY); } catch {}
          }
        }
      }
    } finally {
      setAuthChecking(false);
    }
  }, [loadForActiveUser]);

  // Verify existing server JWT or explicit dev offline demo session on startup (once per boot)
  useEffect(() => {
    const onAuthExpired = (ev) => {
      const msg = ev?.detail?.message || "Your session has expired. Please sign in again.";
      setSession(null);
      setStartupError("");
      resetToSeed();
      setSessionNotice(msg);
      toast(msg, "warning");
      navigate("/");
    };
    window.addEventListener("medisense:auth-expired", onAuthExpired);

    const unsubscribeSync = subscribeAuthSync((msg) => {
      if (!msg?.type) return;
      if (msg.type === "LOGOUT" || msg.type === "EXPIRED") {
        setSession(null);
        setStartupError("");
        resetToSeed();
        if (msg.type === "EXPIRED") {
          setSessionNotice(msg.message || "Your session expired. Please sign in again.");
        } else {
          setSessionNotice("You were signed out in another tab.");
        }
        navigate("/");
      } else if (msg.type === "LOGIN") {
        const currentUserId = getCachedUser()?.id;
        setSession((cur) => {
          if (cur && cur.userId && msg.userId && cur.userId !== msg.userId) {
            setSessionNotice("Session updated from another tab. Reloading account…");
            window.location.reload();
          } else if (cur && cur.userId && currentUserId && cur.userId !== currentUserId) {
            return null;
          }
          return cur;
        });
      }
    });

    if (!initStartedRef.current) {
      initStartedRef.current = true;
      bootstrapSession();
    }

    return () => {
      window.removeEventListener("medisense:auth-expired", onAuthExpired);
      unsubscribeSync?.();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Track user interaction & enforce 30-min inactivity + 12-hour absolute lifetime while logged in
  useEffect(() => {
    if (!session?.loggedIn) return undefined;

    const recordActivity = () => {
      const check = checkSessionValidity();
      if (!check.valid) {
        expireSession(check.reason, check.message);
        return;
      }
      touchSessionActivity();
    };

    const verifyTimer = () => {
      const check = checkSessionValidity();
      if (!check.valid) {
        expireSession(check.reason, check.message);
      }
    };

    const onVisibility = () => {
      if (document.visibilityState === "visible") verifyTimer();
    };

    const events = ["pointerdown", "keydown", "scroll", "touchstart"];
    events.forEach((evt) => window.addEventListener(evt, recordActivity, { passive: true }));
    window.addEventListener("focus", verifyTimer);
    document.addEventListener("visibilitychange", onVisibility);
    const interval = window.setInterval(verifyTimer, 15000);

    return () => {
      events.forEach((evt) => window.removeEventListener(evt, recordActivity));
      window.removeEventListener("focus", verifyTimer);
      document.removeEventListener("visibilitychange", onVisibility);
      window.clearInterval(interval);
    };
  }, [session?.loggedIn]);

  const handleAuthenticated = async (user, { isNewRegistration } = {}) => {
    setSessionNotice("");
    let workingData = null;
    if (isConnected()) {
      try {
        const remote = await remoteGet(STORAGE_KEY);
        if (remote?.value) {
          workingData = JSON.parse(remote.value);
        }
      } catch {
        // No server state saved yet for this user
      }
    } else {
      try {
        const localRaw = await window.storage.get(STORAGE_KEY, false);
        if (localRaw?.value) {
          workingData = JSON.parse(localRaw.value);
        }
      } catch {}
    }

    let resolvedPatientId;
    const isAlexDemo = ALLOW_DEMO && user.email?.toLowerCase() === "alex@medisense.demo";
    if (user.role === "patient") {
      if (!workingData || (isNewRegistration && !isAlexDemo)) {
        if (isAlexDemo && !workingData) {
          const seed = buildSeedData();
          workingData = seed;
          resolvedPatientId = seed.patients[0].id;
        } else {
          const fresh = { ...emptyPatient(user.name, user.id, user.email), careTeam: [], healthShares: [] };
          workingData = emptyClinicData({ patients: [fresh] });
          resolvedPatientId = fresh.id;
        }
      } else {
        const matched = workingData.patients?.find((p) => p.id === user.id || p.email?.toLowerCase() === user.email?.toLowerCase());
        if (matched) {
          resolvedPatientId = matched.id;
        } else if (isAlexDemo && workingData.patients?.[0]) {
          resolvedPatientId = workingData.patients[0].id;
        } else {
          const fresh = emptyPatient(user.name, user.id, user.email);
          workingData = { ...workingData, patients: [fresh] };
          resolvedPatientId = fresh.id;
        }
      }
      await setData(workingData);
      if (isConnected()) {
        try { await remoteSet(STORAGE_KEY, JSON.stringify(workingData)); } catch {}
      }
    } else {
      const isDemoClinician = ALLOW_DEMO && user.email?.toLowerCase().endsWith("@medisense.demo");
      if (!workingData || (isNewRegistration && !isDemoClinician)) {
        if (isDemoClinician) {
          workingData = buildSeedData();
        } else {
          workingData = emptyClinicData({
            doctor: user.role === "doctor" ? {
              id: user.id,
              name: user.name || "Clinician",
              specialty: user.specialty || "General Medicine",
              clinic: user.clinic || "",
              credentials: user.credentials || "",
              verified: Boolean(user.verified),
              email: user.email || "",
              phone: "",
            } : null,
          });
        }
      }
      if (user.role === "doctor") {
        workingData = {
          ...workingData,
          doctor: {
            ...(workingData.doctor || {}),
            id: user.id,
            name: user.name || workingData.doctor?.name || "Clinician",
            specialty: user.specialty || workingData.doctor?.specialty || "General Medicine",
            clinic: user.clinic ?? workingData.doctor?.clinic ?? "",
            credentials: user.credentials ?? workingData.doctor?.credentials ?? "",
            verified: typeof user.verified === "boolean" ? user.verified : Boolean(workingData.doctor?.verified),
            email: user.email || workingData.doctor?.email || "",
          },
        };
      }
      await setData(workingData);
    }

    const sess = {
      loggedIn: true,
      role: user.role,
      name: user.name,
      userId: user.id,
      patientId: resolvedPatientId,
      offlineDemo: Boolean(user.offline),
    };
    setSession(sess);
    try { await window.storage.set(SESSION_KEY, JSON.stringify(sess), false); } catch {}
    navigate(user.role === "doctor" ? "/doctor" : user.role === "caregiver" ? "/caregiver" : "/");
    toast(`Welcome, ${user.name}`);
  };

  const handleOfflineDemo = async (role) => {
    if (!ALLOW_DEMO) return;
    setSessionNotice("");
    const demoData = buildSeedData();
    await setData(demoData);
    const sess =
      role === "patient"
        ? { loggedIn: true, role: "patient", name: demoData.patients[0].name, userId: "p1", patientId: demoData.patients[0].id, offlineDemo: true }
        : role === "caregiver"
          ? { loggedIn: true, role: "caregiver", name: "Priya Johnson", userId: "c1", offlineDemo: true }
          : { loggedIn: true, role: "doctor", name: demoData.doctor.name, userId: "d1", offlineDemo: true };
    initSessionMeta({ id: sess.userId });
    setSession(sess);
    try { await window.storage.set(SESSION_KEY, JSON.stringify(sess), false); } catch {}
    navigate(role === "doctor" ? "/doctor" : role === "caregiver" ? "/caregiver" : "/");
    toast(
      role === "doctor"
        ? `Offline demo: ${demoData.doctor.name}`
        : role === "caregiver"
          ? "Offline caregiver demo enabled"
          : "Offline patient demo enabled"
    );
  };

  const handleLogout = async () => {
    setSessionNotice("");
    try { await window.storage.delete(SESSION_KEY); } catch {}
    await apiLogout();
    setSession(null);
    resetToSeed();
    navigate("/");
  };

  if (loading || authChecking || !data) {
    return (
      <ThemeProvider>
        <div style={{ background: COLORS.bg, height: "100vh", fontFamily: FONT_STACK }} className="flex flex-col items-center justify-center gap-3">
          <style>{FONT_IMPORT}</style>
          <motion.div initial={{ scale: 0.8, opacity: 0 }} animate={{ scale: [0.9, 1.05, 0.9], opacity: 1 }}
            transition={{ opacity: { duration: 0.3 }, scale: { duration: 1.4, repeat: Infinity, ease: "easeInOut" } }}
            className="w-10 h-10 rounded-[11px] flex items-center justify-center" style={{ background: COLORS.primary }}>
            <Pill size={20} color="white" />
          </motion.div>
          <div className="text-[14px]" style={{ color: COLORS.inkSoft }}>Loading MediSense…</div>
        </div>
      </ThemeProvider>
    );
  }

  return (
    <ThemeProvider>
      <div className="medisense-scroll-root" style={{ height: "100vh", overflow: "auto", background: COLORS.bg }}>
        <ToastHost />
        {startupError ? (
          <div style={{ background: COLORS.bg, minHeight: "100vh", fontFamily: FONT_STACK }} className="flex items-center justify-center p-6">
            <div className="max-w-md w-full rounded-[20px] border p-6 text-center space-y-4" style={{ background: COLORS.card, borderColor: COLORS.hair }}>
              <div className="w-12 h-12 rounded-full mx-auto flex items-center justify-center" style={{ background: COLORS.dangerSoft }}>
                <AlertTriangle size={22} color={COLORS.coral} />
              </div>
              <div className="text-[18px] font-bold" style={{ color: COLORS.ink }}>MediSense Server Unavailable</div>
              <p className="text-[13.5px]" style={{ color: COLORS.inkSoft }}>{startupError}</p>
              <div className="flex flex-wrap justify-center gap-2.5 pt-1">
                <button
                  type="button"
                  onClick={bootstrapSession}
                  className="text-[13.5px] font-semibold px-4 py-2.5 rounded-[12px] text-white"
                  style={{ background: COLORS.primary }}
                >
                  Retry connection
                </button>
                <button
                  type="button"
                  onClick={async () => { setStartupError(""); await handleLogout(); }}
                  className="text-[13.5px] font-medium px-4 py-2.5 rounded-[12px] border"
                  style={{ borderColor: COLORS.hair, color: COLORS.inkSoft }}
                >
                  Sign out
                </button>
              </div>
            </div>
          </div>
        ) : !session?.loggedIn ? (
          <LoginPage
            onAuthenticated={handleAuthenticated}
            onOfflineDemo={ALLOW_DEMO ? handleOfflineDemo : undefined}
            sessionNotice={sessionNotice}
          />
        ) : (
          <AppShell data={data} setData={setData} session={session} onLogout={handleLogout} syncError={syncError} onRetrySync={loadForActiveUser} />
        )}
      </div>
    </ThemeProvider>
  );
}
