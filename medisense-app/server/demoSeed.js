/**
 * MediSense Reproducible & Idempotent Demo Data Seeder
 * ----------------------------------------------------
 * Seeds synthetic, internally consistent demonstration accounts for Patient,
 * Doctor, and Caregiver roles during non-production execution.
 * Never overwrites real users and produces zero duplicates on repeated runs.
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import bcrypt from "bcryptjs";
import { runTransaction, syncStateToRelationalTables, syncRelationshipPermissionsTable } from "./db.js";

function toLocalISO(d) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function addDaysIso(baseIso, delta) {
  const [y, m, d] = baseIso.split("-").map(Number);
  const dt = new Date(y, m - 1, d);
  dt.setDate(dt.getDate() + delta);
  return toLocalISO(dt);
}

function makeSeededRand(seed) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

function buildMinimalPdfBuffer(title, lines) {
  const clean = (s) => String(s || "").replace(/[()\\]/g, " ");
  const textOps = [
    "BT",
    "/F1 16 Tf",
    "50 750 Td",
    `(${clean(title)}) Tj`,
    "/F1 11 Tf",
    "0 -26 Td",
    ...lines.flatMap((line) => [`(${clean(line)}) Tj`, "0 -18 Td"]),
    "ET",
  ].join("\n");

  const streamLen = Buffer.byteLength(textOps, "ascii");
  const pdf = [
    "%PDF-1.4",
    "1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj",
    "2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj",
    "3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >> endobj",
    `4 0 obj << /Length ${streamLen} >>`,
    "stream",
    textOps,
    "endstream",
    "endobj",
    "5 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj",
    "trailer << /Root 1 0 R >>",
    "%%EOF",
  ].join("\n");

  return Buffer.from(pdf, "ascii");
}

function makeDeterministicLogs(prefix, meds, today, seedNum, flakyMedId = "m1") {
  const rand = makeSeededRand(seedNum);
  const logs = [];
  for (let dback = 30; dback >= 1; dback--) {
    const date = addDaysIso(today, -dback);
    for (const m of meds) {
      for (const time of m.times) {
        const roll = rand();
        const isEveningFlaky = m.id === flakyMedId && time === "20:00";
        const missedRate = isEveningFlaky ? 0.25 : 0.06;
        const lateRate = isEveningFlaky ? 0.22 : 0.08;
        let status = "Taken";
        if (roll < missedRate) status = "Missed";
        else if (roll < missedRate + lateRate) status = "Late";
        logs.push({
          id: `${prefix}-log-${m.id}-${dback}-${time.replace(":", "")}`,
          medId: m.id,
          medName: m.name,
          dosage: `${m.dosage}${m.unit}`,
          date,
          scheduledTime: time,
          actualTime: status === "Missed" ? null : time,
          status,
        });
      }
    }
  }
  // Today's morning dose taken for morning medicines so adherence rings showcase progress cleanly
  for (const m of meds) {
    if (m.times.includes("08:00")) {
      logs.push({
        id: `${prefix}-log-${m.id}-today-0800`,
        medId: m.id,
        medName: m.name,
        dosage: `${m.dosage}${m.unit}`,
        date: today,
        scheduledTime: "08:00",
        actualTime: "08:05",
        status: "Taken",
      });
    }
  }
  return logs;
}

function makeDeterministicHealthRecords(prefix, today, seedNum, baseWeight = 72.5, baseGlucose = 104) {
  const rand = makeSeededRand(seedNum);
  const out = [];
  for (let dback = 180; dback >= 0; dback--) {
    if (dback > 30 && dback % 5 !== 0) continue;
    const date = addDaysIso(today, -dback);
    const wave = Math.sin(dback / 28) * 3;
    out.push({
      id: `${prefix}-hr-${dback}`,
      date,
      heartRate: Math.round(68 + rand() * 9 + wave * 0.5),
      restingHeartRate: dback > 45 ? null : Math.round(59 + rand() * 6),
      systolic: Math.round(121 + rand() * 10 - wave * 0.6),
      diastolic: Math.round(77 + rand() * 7),
      glucose: Math.round(baseGlucose + rand() * 18 - wave),
      weight: Math.round((baseWeight + rand() * 1.4 - (180 - dback) * 0.008) * 10) / 10,
      temperature: Math.round((98.1 + rand() * 0.7) * 10) / 10,
      bloodOxygen: dback > 45 ? null : Math.round(96 + rand() * 3),
      respiratoryRate: dback > 45 ? null : Math.round(13 + rand() * 4),
      source: dback % 3 === 0 ? "wearable" : "manual",
    });
  }
  return out;
}

function makeDeterministicLifestyle(prefix, today, seedNum) {
  const rand = makeSeededRand(seedNum);
  const activity = [];
  const sleep = [];
  const mobility = [];
  const hydration = [];
  const nutrition = [];
  const mentalWellbeing = [];
  const workouts = [];

  for (let dback = 30; dback >= 0; dback--) {
    const date = addDaysIso(today, -dback);
    const steps = Math.round(4800 + rand() * 4600);
    activity.push({
      id: `${prefix}-act-${dback}`,
      date,
      steps,
      distanceKm: Math.round(steps * 0.00075 * 10) / 10,
      activeEnergyKcal: Math.round(220 + rand() * 260),
      exerciseMinutes: Math.round(18 + rand() * 32),
      standHours: Math.round(7 + rand() * 5),
    });

    const durationMin = Math.round(375 + rand() * 105);
    const deep = Math.round(durationMin * 0.17);
    const rem = Math.round(durationMin * 0.22);
    const awake = Math.round(durationMin * 0.04);
    sleep.push({
      id: `${prefix}-slp-${dback}`,
      date,
      bedtime: "22:45",
      wake: "06:30",
      durationMin,
      score: Math.round(72 + rand() * 20),
      stages: { deep, rem, core: durationMin - deep - rem - awake, awake },
    });

    mobility.push({
      id: `${prefix}-mob-${dback}`,
      date,
      walkingSpeedKmh: Math.round((4.1 + rand() * 1.1) * 10) / 10,
      stepsSteadinessPct: Math.round(82 + rand() * 14),
      stepLengthCm: Math.round(62 + rand() * 8),
      stairSpeedStepsPerSec: Math.round((0.8 + rand() * 0.35) * 100) / 100,
    });

    if (dback <= 14) {
      hydration.push({
        id: `${prefix}-hyd-${dback}`,
        date,
        ml: dback === 0 ? 1250 : Math.round(1450 + rand() * 750),
        targetMl: 2000,
      });

      const meals = dback === 0 ? ["Breakfast", "Lunch"] : ["Breakfast", "Lunch", "Dinner"];
      meals.forEach((meal, idx) => {
        nutrition.push({
          id: `${prefix}-nut-${dback}-${idx}`,
          date,
          time: ["08:15", "12:45", "19:15"][idx],
          name: meal,
          calories: Math.round(320 + rand() * 340),
          proteinG: Math.round(16 + rand() * 24),
          carbsG: Math.round(28 + rand() * 40),
          fatG: Math.round(9 + rand() * 18),
          fiberG: Math.round(4 + rand() * 6),
          sodiumMg: Math.round(240 + rand() * 480),
          caffeineMg: meal === "Breakfast" ? 75 : 0,
        });
      });

      const moods = ["Very good", "Good", "Good", "Neutral"];
      mentalWellbeing.push({
        id: `${prefix}-mwb-${dback}`,
        date,
        mood: moods[dback % moods.length],
        stressLevel: Math.round(2 + rand() * 3),
        mindfulMinutes: dback % 2 === 0 ? 10 : 5,
        journal: dback === 0 ? "Steady energy after morning walk." : "",
      });
    }

    if (dback % 3 === 0) {
      const types = ["Walking", "Cycling", "Strength training", "Yoga"];
      const wType = types[(dback / 3) % types.length];
      workouts.push({
        id: `${prefix}-wk-${dback}`,
        type: wType,
        date,
        durationMin: 30,
        distanceKm: wType === "Walking" ? 2.8 : wType === "Cycling" ? 7.4 : null,
        calories: 195,
        avgHeartRate: 108,
        notes: "",
      });
    }
  }

  return { activity, sleep, mobility, hydration, nutrition, mentalWellbeing, workouts };
}

function upcomingWeekdayDates(today, count = 8) {
  const out = [];
  let offset = 1;
  while (out.length < count) {
    const iso = addDaysIso(today, offset);
    const [y, m, d] = iso.split("-").map(Number);
    const dow = new Date(y, m - 1, d).getDay();
    if (dow !== 0 && dow !== 6) out.push(iso);
    offset += 1;
  }
  return out;
}

export function buildDemoStatesAndSlots(today = toLocalISO(new Date())) {
  const doctors = [
    {
      id: "doc1",
      userId: "demo-doctor-chen",
      name: "Dr. Sarah Chen",
      specialty: "Primary care / Endocrinology",
      email: "dr.chen@medisense.demo",
      phone: "+1 555-0188",
      clinic: "MediSense Clinic — Suite 4B",
      credentials: "MD, FACP · Board-Certified Endocrinology",
      verified: true,
      isDemo: true,
    },
    {
      id: "doc2",
      userId: "demo-doctor-rao",
      name: "Dr. Vikram Rao",
      specialty: "Cardiology",
      email: "dr.rao@medisense.demo",
      phone: "+1 555-0194",
      clinic: "MediSense Heart & Vascular Center",
      credentials: "MD, FACC · Non-Invasive Cardiology",
      verified: true,
      isDemo: true,
    },
  ];

  const weekdays = upcomingWeekdayDates(today, 8);
  const alexVisitSlotId = "demo-slot-chen-0-1";

  const availabilityRows = [];
  weekdays.forEach((date, dayIdx) => {
    ["09:30", "11:00", "15:00"].forEach((time, tIdx) => {
      const id = `demo-slot-chen-${dayIdx}-${tIdx}`;
      const isAlex = id === alexVisitSlotId;
      availabilityRows.push({
        id,
        doctorUserId: "demo-doctor-chen",
        doctorProfileId: "doc1",
        date,
        time,
        booked: isAlex ? 1 : 0,
        patientUserId: isAlex ? "demo-patient-alex" : null,
        appointmentId: isAlex ? "demo-patient-alex:next" : null,
      });
    });
    if (dayIdx < 4) {
      ["10:15", "14:30"].forEach((time, tIdx) => {
        availabilityRows.push({
          id: `demo-slot-rao-${dayIdx}-${tIdx}`,
          doctorUserId: "demo-doctor-rao",
          doctorProfileId: "doc2",
          date,
          time,
          booked: 0,
          patientUserId: null,
          appointmentId: null,
        });
      });
    }
  });

  const alexMeds = [
    {
      id: "demo-med-alex-1",
      name: "Metformin",
      genericName: "Metformin HCl",
      dosage: "500",
      unit: "mg",
      frequency: "Twice daily",
      timesPerDay: 2,
      times: ["08:00", "20:00"],
      startDate: addDaysIso(today, -90),
      endDate: "",
      withFood: true,
      instructions: "Take after meals to minimize stomach discomfort.",
      notes: "Primary glycemic control therapy.",
      active: true,
      source: "doctor",
      currentStock: 10,
      refillThreshold: 7,
    },
    {
      id: "demo-med-alex-2",
      name: "Lisinopril",
      genericName: "Lisinopril USP",
      dosage: "10",
      unit: "mg",
      frequency: "Once daily",
      timesPerDay: 1,
      times: ["08:00"],
      startDate: addDaysIso(today, -120),
      endDate: "",
      withFood: false,
      instructions: "Take every morning at the same time.",
      notes: "Blood pressure and renal protection.",
      active: true,
      source: "doctor",
      currentStock: 26,
      refillThreshold: 7,
    },
    {
      id: "demo-med-alex-3",
      name: "Aspirin",
      genericName: "Acetylsalicylic acid",
      dosage: "75",
      unit: "mg",
      frequency: "Once daily",
      timesPerDay: 1,
      times: ["08:00"],
      startDate: addDaysIso(today, -180),
      endDate: "",
      withFood: true,
      instructions: "Low-dose antiplatelet taken with breakfast.",
      notes: "Cardiovascular prophylaxis.",
      active: true,
      source: "doctor",
      currentStock: 34,
      refillThreshold: 7,
    },
    {
      id: "demo-med-alex-4",
      name: "Vitamin D3",
      genericName: "Cholecalciferol",
      dosage: "1000",
      unit: "IU",
      frequency: "Once daily",
      timesPerDay: 1,
      times: ["13:00"],
      startDate: addDaysIso(today, -60),
      endDate: "",
      withFood: true,
      instructions: "Take with lunch.",
      notes: "Daily supplement.",
      active: true,
      source: "patient",
      currentStock: 42,
      refillThreshold: 10,
    },
  ];

  const alexLife = makeDeterministicLifestyle("alex", today, 4102);
  const alexHealth = makeDeterministicHealthRecords("alex", today, 9001, 74.2, 108);
  const alexLogs = makeDeterministicLogs("alex", alexMeds, today, 5103, "demo-med-alex-1");

  const alexState = {
    doctor: doctors[0],
    doctors,
    availability: availabilityRows.map((s) => ({
      id: s.id,
      date: s.date,
      time: s.time,
      booked: Boolean(s.booked),
      patientId: s.patientUserId === "demo-patient-alex" ? "demo-patient-alex" : s.patientUserId,
    })),
    patients: [
      {
        id: "demo-patient-alex",
        name: "Alex Johnson",
        age: 68,
        dob: "1958-04-14",
        sex: "Male",
        bloodGroup: "O+",
        email: "alex@medisense.demo",
        phone: "+1 555-0142",
        emergencyContact: { name: "Priya Johnson", relation: "Spouse", phone: "+1 555-0198" },
        conditions: "Type 2 Diabetes, Essential Hypertension",
        allergies: "Penicillin",
        medications: alexMeds,
        logs: alexLogs,
        healthRecords: alexHealth,
        notifications: [
          {
            id: "demo-notif-alex-1",
            type: "missed",
            category: "medication",
            severity: "warning",
            message: "Evening Metformin 500mg dose yesterday at 8:00 PM was marked Missed.",
            date: addDaysIso(today, -1),
            read: false,
          },
          {
            id: "demo-notif-alex-2",
            type: "refill",
            category: "medication",
            severity: "warning",
            message: "Refill reminder: Metformin 500mg has 10 doses (~5 days) remaining.",
            date: today,
            read: false,
          },
          {
            id: "demo-notif-alex-3",
            type: "appointment",
            category: "appointment",
            severity: "info",
            message: `Upcoming Follow-up confirmed with Dr. Sarah Chen on ${weekdays[0]} at 11:00 AM.`,
            date: today,
            read: true,
          },
        ],
        aiMessages: [],
        nextVisit: {
          id: "demo-patient-alex:next",
          date: weekdays[0],
          time: "11:00",
          doctorId: "demo-doctor-chen",
          doctorName: "Dr. Sarah Chen",
          location: "MediSense Clinic — Suite 4B",
          type: "Endocrine Follow-up",
          status: "confirmed",
        },
        appointmentHistory: [
          {
            id: "demo-appt-alex-past-1",
            date: addDaysIso(today, -45),
            time: "10:00",
            doctorId: "demo-doctor-chen",
            doctorName: "Dr. Sarah Chen",
            type: "Quarterly Diabetes Review",
            location: "MediSense Clinic — Suite 4B",
            status: "Completed",
            notes: "HbA1c decreased from 7.4% to 6.8%. Continue Metformin 500mg BID and home BP monitoring.",
          },
          {
            id: "demo-appt-alex-past-2",
            date: addDaysIso(today, -95),
            time: "14:30",
            doctorId: "demo-doctor-rao",
            doctorName: "Dr. Vikram Rao",
            type: "Cardiology Baseline Consult",
            location: "MediSense Heart & Vascular Center",
            status: "Completed",
            notes: "Resting ECG normal sinus rhythm. Maintain Lisinopril 10mg daily and low-sodium diet.",
          },
        ],
        messages: [
          {
            id: "demo-msg-alex-1",
            sender: "doctor",
            text: "Hi Alex, your HbA1c improved to 6.8% on the latest panel. How are the evening Metformin doses going?",
            date: addDaysIso(today, -3),
            time: "09:15",
            read: true,
          },
          {
            id: "demo-msg-alex-2",
            sender: "patient",
            text: "Morning doses are great, though I missed a couple after late dinners. I added an 8 PM phone reminder.",
            date: addDaysIso(today, -2),
            time: "18:40",
            read: true,
          },
          {
            id: "demo-msg-alex-3",
            sender: "doctor",
            text: "Excellent plan. We will review your 30-day glucose chart together during your upcoming follow-up.",
            date: addDaysIso(today, -1),
            time: "10:05",
            read: false,
          },
        ],
        ...alexLife,
        body: {
          heightCm: 175,
          bodyFatPct: 23.4,
          leanMassKg: 54.8,
          waistCm: 94,
          history: alexHealth.map((h) => ({ date: h.date, weightKg: h.weight })),
        },
        records: {
          conditions: [
            { id: "demo-cond-1", name: "Type 2 Diabetes", dateAdded: "2023-05-12", status: "Ongoing", notes: "Managed with Metformin 500mg BID and nutrition." },
            { id: "demo-cond-2", name: "Essential Hypertension", dateAdded: "2024-01-18", status: "Ongoing", notes: "Controlled on Lisinopril 10mg daily." },
          ],
          allergies: [
            { id: "demo-alg-1", allergen: "Penicillin", reaction: "Maculopapular rash", severity: "Moderate", notes: "Verified 2019." },
            { id: "demo-alg-2", allergen: "Sulfonamides", reaction: "Mild hives", severity: "Mild", notes: "Avoid sulfa antibiotics." },
          ],
          labResults: [
            { id: "demo-lab-1", test: "HbA1c", result: "6.8", unit: "%", referenceRange: "4.0–5.6 (non-diabetic)", date: addDaysIso(today, -20), notes: "Down from 7.4% six months ago." },
            { id: "demo-lab-2", test: "Fasting Glucose", result: "108", unit: "mg/dL", referenceRange: "70–99", date: addDaysIso(today, -20), notes: "Borderline improving." },
            { id: "demo-lab-3", test: "LDL Cholesterol", result: "94", unit: "mg/dL", referenceRange: "<100", date: addDaysIso(today, -45), notes: "Within target range." },
            { id: "demo-lab-4", test: "Serum Creatinine", result: "0.92", unit: "mg/dL", referenceRange: "0.6–1.3", date: addDaysIso(today, -45), notes: "Normal renal function." },
          ],
          immunizations: [
            { id: "demo-imm-1", vaccine: "Influenza (Quadrivalent)", date: addDaysIso(today, -110), dose: "Annual Booster", notes: "" },
            { id: "demo-imm-2", vaccine: "Tdap", date: addDaysIso(today, -640), dose: "Booster", notes: "" },
          ],
          procedures: [
            { id: "demo-proc-1", name: "Annual Dilated Retinal Exam", date: addDaysIso(today, -140), provider: "Dr. Sarah Chen", notes: "No diabetic retinopathy detected." },
            { id: "demo-proc-2", name: "12-Lead Resting ECG", date: addDaysIso(today, -95), provider: "Dr. Vikram Rao", notes: "Normal sinus rhythm, 68 BPM." },
          ],
          hospitalizations: [
            { id: "demo-hosp-1", facility: "MediSense Metro Hospital", admitDate: "2023-08-10", dischargeDate: "2023-08-11", reason: "Overnight hypertensive workup", notes: "Initiated Lisinopril; stabilized smoothly." },
          ],
          documents: [
            {
              id: "demo-doc-cmp-alex",
              name: "Comprehensive_Metabolic_Panel_Demo.pdf",
              originalName: "Comprehensive_Metabolic_Panel_Demo.pdf",
              category: "Lab Report",
              mimeType: "application/pdf",
              sizeBytes: 1024,
              sizeKb: 1,
              date: addDaysIso(today, -20),
              createdAt: `${addDaysIso(today, -20)}T09:00:00.000Z`,
              remote: true,
            },
            {
              id: "demo-doc-cardio-alex",
              name: "Cardiology_Consult_Summary_Demo.pdf",
              originalName: "Cardiology_Consult_Summary_Demo.pdf",
              category: "Consultation Note",
              mimeType: "application/pdf",
              sizeBytes: 1024,
              sizeKb: 1,
              date: addDaysIso(today, -95),
              createdAt: `${addDaysIso(today, -95)}T15:00:00.000Z`,
              remote: true,
            },
          ],
        },
        careTeam: [
          { id: "demo-ct-1", name: "Dr. Sarah Chen", role: "Primary care / Endocrinology", type: "doctor", doctorId: "doc1" },
          { id: "demo-ct-2", name: "Dr. Vikram Rao", role: "Cardiology", type: "doctor", doctorId: "doc2" },
          { id: "demo-ct-3", name: "Priya Johnson", role: "Spouse · Primary Caregiver", type: "caregiver" },
        ],
        healthShares: [
          {
            id: "demo-share-doc1",
            granteeName: "Dr. Sarah Chen",
            granteeType: "doctor",
            doctorId: "doc1",
            categories: { medications: true, vitals: true, glucose: true, activity: true, sleep: true, nutrition: true, records: true },
            until: null,
            ongoing: true,
            grantedDate: addDaysIso(today, -120),
          },
          {
            id: "demo-share-cg1",
            granteeName: "Priya Johnson",
            granteeType: "caregiver",
            categories: { medications: true, vitals: true, glucose: true, activity: true, sleep: true, records: true },
            until: null,
            ongoing: true,
            grantedDate: addDaysIso(today, -120),
          },
        ],
        dataSources: [
          { id: "demo-src-1", name: "MediSense manual entry", type: "manual", connected: true, lastSync: today },
          { id: "demo-src-2", name: "Home BP & Pulse Cuff", type: "bp_monitor", connected: true, lastSync: today },
          { id: "demo-src-3", name: "Continuous Glucose Sensor", type: "glucose_monitor", connected: true, lastSync: today },
        ],
        goals: { dailySteps: 7500, sleepHours: 7.5, adherencePct: 95, weightTargetKg: 72 },
        dashboardPrefs: {
          favoriteMetrics: ["heartRate", "bloodPressure", "glucose"],
          enabledCards: ["snapshot", "medications", "goals", "activity", "sleep", "trends", "alerts", "appointment"],
          cardOrder: ["snapshot", "medications", "goals", "activity", "sleep", "trends", "alerts", "appointment"],
        },
      },
    ],
    settings: { reminders: true, doctorAlerts: true, notificationPrefs: { medication: true, health: true, appointments: true, system: true } },
  };

  // Second linked demo patient: Elena Alvarez
  const elenaMeds = [
    {
      id: "demo-med-elena-1",
      name: "Levothyroxine",
      genericName: "Levothyroxine sodium",
      dosage: "75",
      unit: "mcg",
      frequency: "Once daily",
      timesPerDay: 1,
      times: ["07:00"],
      startDate: addDaysIso(today, -150),
      endDate: "",
      withFood: false,
      instructions: "Take 30 minutes before breakfast with water.",
      notes: "Primary thyroid hormone replacement.",
      active: true,
      source: "doctor",
      currentStock: 31,
      refillThreshold: 7,
    },
    {
      id: "demo-med-elena-2",
      name: "Rosuvastatin",
      genericName: "Rosuvastatin calcium",
      dosage: "10",
      unit: "mg",
      frequency: "Once daily",
      timesPerDay: 1,
      times: ["21:00"],
      startDate: addDaysIso(today, -90),
      endDate: "",
      withFood: false,
      instructions: "Take every evening.",
      notes: "Lipid lowering therapy.",
      active: true,
      source: "doctor",
      currentStock: 18,
      refillThreshold: 7,
    },
  ];
  const elenaLife = makeDeterministicLifestyle("elena", today, 7704);
  const elenaHealth = makeDeterministicHealthRecords("elena", today, 8802, 62.0, 92);
  const elenaLogs = makeDeterministicLogs("elena", elenaMeds, today, 3305, "demo-med-elena-2");

  const elenaState = {
    isDemo: true,
    doctor: null,
    doctors: [],
    availability: alexState.availability,
    patients: [
      {
        id: "demo-patient-elena",
        isDemo: true,
        name: "Elena Alvarez",
        age: 56,
        dob: "1970-09-21",
        sex: "Female",
        bloodGroup: "A+",
        email: "elena.demo@medisense.demo",
        phone: "+1 555-0243",
        emergencyContact: { name: "Mateo Alvarez", relation: "Son", phone: "+1 555-0244" },
        conditions: "Hypothyroidism, Hyperlipidemia",
        allergies: "Latex",
        medications: elenaMeds,
        logs: elenaLogs,
        healthRecords: elenaHealth,
        notifications: [
          {
            id: "demo-notif-elena-1",
            type: "missed",
            category: "medication",
            severity: "warning",
            message: "Evening Rosuvastatin 10mg was missed 2 days ago.",
            date: addDaysIso(today, -2),
            read: false,
          },
          {
            id: "demo-notif-elena-inv-1",
            type: "doctor_invitation",
            category: "care",
            severity: "info",
            message: "Dr. Sarah Chen sent a clinician connection invitation. Review under Care → Doctor Invitations.",
            date: today,
            read: false,
          },
        ],
        aiMessages: [],
        nextVisit: null,
        appointmentHistory: [],
        messages: [],
        ...elenaLife,
        body: {
          heightCm: 163,
          bodyFatPct: 26.5,
          leanMassKg: 44.2,
          waistCm: 79,
          history: elenaHealth.map((h) => ({ date: h.date, weightKg: h.weight })),
        },
        records: {
          conditions: [
            { id: "demo-elena-c1", name: "Hypothyroidism", dateAdded: "2021-11-05", status: "Ongoing", notes: "Well controlled on 75mcg daily." },
            { id: "demo-elena-c2", name: "Hyperlipidemia", dateAdded: "2024-03-19", status: "Ongoing", notes: "Managed with Rosuvastatin 10mg." },
          ],
          allergies: [{ id: "demo-elena-a1", allergen: "Latex", reaction: "Contact dermatitis", severity: "Mild", notes: "" }],
          labResults: [
            { id: "demo-elena-l1", test: "TSH", result: "2.1", unit: "mIU/L", referenceRange: "0.4–4.0", date: addDaysIso(today, -35), notes: "Optimal." },
          ],
          immunizations: [{ id: "demo-elena-i1", vaccine: "Influenza", date: addDaysIso(today, -90), dose: "Annual", notes: "" }],
          procedures: [],
          hospitalizations: [],
          documents: [],
        },
        careTeam: [{ id: "demo-elena-cg1", name: "Priya Johnson", role: "Family Caregiver", type: "caregiver", isDemo: true }],
        healthShares: [],
        dataSources: [{ id: "demo-elena-src1", name: "MediSense manual entry", type: "manual", connected: true, lastSync: today }],
        goals: { dailySteps: 8000, sleepHours: 8, adherencePct: 95, weightTargetKg: 60 },
        dashboardPrefs: {
          favoriteMetrics: ["heartRate", "weight", "bloodPressure"],
          enabledCards: ["snapshot", "medications", "goals", "activity", "sleep", "trends", "alerts", "appointment"],
          cardOrder: ["snapshot", "medications", "goals", "activity", "sleep", "trends", "alerts", "appointment"],
        },
      },
    ],
    settings: { reminders: true, doctorAlerts: true, notificationPrefs: { medication: true, health: true, appointments: true, system: true } },
  };

  return { doctors, availabilityRows, alexState, elenaState };
}

export function seedDevDemoAccounts(db, uploadsDir = null) {
  const now = new Date().toISOString();
  const demoUsers = [
    { id: "demo-patient-alex", name: "Alex Johnson", email: "alex@medisense.demo", role: "patient" },
    { id: "demo-patient-elena", name: "Elena Alvarez", email: "elena.demo@medisense.demo", role: "patient" },
    { id: "demo-doctor-chen", name: "Dr. Sarah Chen", email: "dr.chen@medisense.demo", role: "doctor" },
    { id: "demo-doctor-rao", name: "Dr. Vikram Rao", email: "dr.rao@medisense.demo", role: "doctor" },
    { id: "demo-caregiver-priya", name: "Priya Johnson", email: "priya.caregiver@medisense.demo", role: "caregiver" },
  ];

  const passwordHash = bcrypt.hashSync("demo1234", 10);
  const { doctors, availabilityRows, alexState, elenaState } = buildDemoStatesAndSlots(toLocalISO(new Date()));

  const insertUser = db.prepare(`
    INSERT OR IGNORE INTO users (id, name, email, password_hash, role, email_verified, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, 1, ?, ?)
  `);
  const insertConsent = db.prepare(`
    INSERT OR IGNORE INTO consent_records (id, user_id, consent_type, policy_version, granted, granted_at)
    VALUES (?, ?, ?, '1.0', 1, ?)
  `);

  runTransaction(db, () => {
    for (const u of demoUsers) {
      insertUser.run(u.id, u.name, u.email, passwordHash, u.role, now, now);
      insertConsent.run(`consent-seed-${u.id}`, u.id, "privacy_and_health_processing", now);
    }

    // Grant demo caregiver sharing consent explicitly unless already toggled by user/test
    insertConsent.run("consent-seed-cg-alex", "demo-patient-alex", "caregiver_sharing", now);
    insertConsent.run("consent-seed-cg-elena", "demo-patient-elena", "caregiver_sharing", now);

    // Doctor profiles (explicit demo clinicians with verified credentials)
    const insDocProfile = db.prepare(`
      INSERT INTO doctor_profiles (id, user_id, name, specialty, email, phone, clinic, credentials, verified, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        user_id=excluded.user_id,
        specialty=excluded.specialty,
        clinic=excluded.clinic,
        credentials=excluded.credentials,
        verified=excluded.verified
    `);
    for (const doc of doctors) {
      insDocProfile.run(
        doc.id,
        doc.userId,
        doc.name,
        doc.specialty,
        doc.email,
        doc.phone,
        doc.clinic,
        doc.credentials || null,
        doc.verified ? 1 : 0,
        now
      );
    }

    // Seed consent-based demo invitations spanning pending, accepted, declined, expired, and revoked states (clearly marked is_demo = 1)
    const todayStr = toLocalISO(new Date());
    const pastDateIso = (delta) => `${addDaysIso(todayStr, delta)}T10:00:00.000Z`;
    const futureDateIso = (delta) => `${addDaysIso(todayStr, delta)}T23:59:59.000Z`;
    const demoHash = (label) => crypto.createHash("sha256").update(`medisense-demo-invite:${label}`).digest("hex");

    const insDemoInv = db.prepare(`
      INSERT OR IGNORE INTO doctor_invitations
        (id, doctor_user_id, patient_user_id, token_hash, status, message, proposed_permissions_json, expires_at, is_demo, responded_at, cancelled_at, revoked_at, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?)
    `);
    const alexPerms = { medications: true, vitals: true, glucose: true, activity: true, sleep: true, nutrition: true, records: true };
    const raoPerms = { medications: true, vitals: true, glucose: false, activity: false, sleep: false, nutrition: false, records: true };
    const standardPerms = { medications: true, vitals: true, glucose: true, activity: false, sleep: false, nutrition: false, records: true };

    insDemoInv.run(
      "demo-inv-chen-alex",
      "demo-doctor-chen",
      "demo-patient-alex",
      demoHash("chen-alex"),
      "accepted",
      "Endocrinology continuity care & HbA1c monitoring.",
      JSON.stringify(alexPerms),
      futureDateIso(14),
      pastDateIso(-120),
      null,
      null,
      pastDateIso(-121),
      pastDateIso(-120)
    );
    insDemoInv.run(
      "demo-inv-rao-alex",
      "demo-doctor-rao",
      "demo-patient-alex",
      demoHash("rao-alex"),
      "accepted",
      "Cardiology consultation & ECG follow-up.",
      JSON.stringify(raoPerms),
      futureDateIso(14),
      pastDateIso(-95),
      null,
      null,
      pastDateIso(-96),
      pastDateIso(-95)
    );
    // Pending invitation for Elena Alvarez (Elena does NOT inherit Alex's connected doctor automatically)
    insDemoInv.run(
      "demo-inv-chen-elena",
      "demo-doctor-chen",
      "demo-patient-elena",
      demoHash("chen-elena-pending"),
      "pending",
      "I would like to coordinate your thyroid & lipid review once you grant access.",
      JSON.stringify(standardPerms),
      futureDateIso(7),
      null,
      null,
      null,
      now,
      now
    );
    // Historical declined, expired, and revoked invitations for demo visibility
    insDemoInv.run(
      "demo-inv-rao-elena-declined",
      "demo-doctor-rao",
      "demo-patient-elena",
      demoHash("rao-elena-declined"),
      "declined",
      "Optional cardiology wellness screening invite.",
      JSON.stringify(raoPerms),
      futureDateIso(5),
      pastDateIso(-10),
      null,
      null,
      pastDateIso(-12),
      pastDateIso(-10)
    );
    insDemoInv.run(
      "demo-inv-rao-elena-expired",
      "demo-doctor-rao",
      "demo-patient-elena",
      demoHash("rao-elena-expired"),
      "expired",
      "Previous follow-up invitation that passed its 7-day window.",
      JSON.stringify(raoPerms),
      pastDateIso(-3),
      null,
      null,
      null,
      pastDateIso(-11),
      pastDateIso(-3)
    );
    insDemoInv.run(
      "demo-inv-rao-elena-revoked",
      "demo-doctor-rao",
      "demo-patient-elena",
      demoHash("rao-elena-revoked"),
      "revoked",
      "Past consultation access later revoked by patient.",
      JSON.stringify(raoPerms),
      futureDateIso(3),
      pastDateIso(-30),
      null,
      pastDateIso(-15),
      pastDateIso(-31),
      pastDateIso(-15)
    );

    // Doctor-patient relationships (Alex accepted; Elena has NO accepted relationship — only revoked historical record)
    const insDocRel = db.prepare(`
      INSERT OR IGNORE INTO doctor_patient_relationships
        (id, doctor_user_id, patient_user_id, invitation_id, status, permissions_json, is_demo, consent_granted_at, consent_revoked_at, consent_policy_version, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, '1.0', ?, ?)
    `);
    insDocRel.run("demo-doc-rel-1", "demo-doctor-chen", "demo-patient-alex", "demo-inv-chen-alex", "accepted", JSON.stringify(alexPerms), pastDateIso(-120), null, pastDateIso(-120), now);
    insDocRel.run("demo-doc-rel-3", "demo-doctor-rao", "demo-patient-alex", "demo-inv-rao-alex", "accepted", JSON.stringify(raoPerms), pastDateIso(-95), null, pastDateIso(-95), now);
    insDocRel.run("demo-doc-rel-rao-elena-rev", "demo-doctor-rao", "demo-patient-elena", "demo-inv-rao-elena-revoked", "revoked", JSON.stringify(raoPerms), pastDateIso(-30), pastDateIso(-15), pastDateIso(-30), pastDateIso(-15));

    syncRelationshipPermissionsTable(db, "demo-doc-rel-1", alexPerms, now);
    syncRelationshipPermissionsTable(db, "demo-doc-rel-3", raoPerms, now);
    syncRelationshipPermissionsTable(db, "demo-doc-rel-rao-elena-rev", raoPerms, pastDateIso(-15));

    insertConsent.run("consent-seed-doc-alex-chen", "demo-patient-alex", "doctor_care_sharing:demo-doctor-chen", pastDateIso(-120));
    insertConsent.run("consent-seed-doc-alex-rao", "demo-patient-alex", "doctor_care_sharing:demo-doctor-rao", pastDateIso(-95));

    const insAuditEv = db.prepare(`
      INSERT OR IGNORE INTO invitation_audit_events
        (id, invitation_id, relationship_id, actor_user_id, actor_role, event_type, previous_status, new_status, metadata_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    insAuditEv.run("demo-ev-1", "demo-inv-chen-alex", "demo-doc-rel-1", "demo-patient-alex", "patient", "INVITATION_ACCEPTED", "pending", "accepted", JSON.stringify({ isDemo: true }), pastDateIso(-120));
    insAuditEv.run("demo-ev-2", "demo-inv-rao-alex", "demo-doc-rel-3", "demo-patient-alex", "patient", "INVITATION_ACCEPTED", "pending", "accepted", JSON.stringify({ isDemo: true }), pastDateIso(-95));
    insAuditEv.run("demo-ev-3", "demo-inv-chen-elena", null, "demo-doctor-chen", "doctor", "INVITATION_SENT", null, "pending", JSON.stringify({ isDemo: true }), now);
    insAuditEv.run("demo-ev-4", "demo-inv-rao-elena-declined", null, "demo-patient-elena", "patient", "INVITATION_DECLINED", "pending", "declined", JSON.stringify({ isDemo: true }), pastDateIso(-10));
    insAuditEv.run("demo-ev-5", "demo-inv-rao-elena-expired", null, "demo-doctor-rao", "system", "INVITATION_EXPIRED", "pending", "expired", JSON.stringify({ isDemo: true }), pastDateIso(-3));
    insAuditEv.run("demo-ev-6", "demo-inv-rao-elena-revoked", "demo-doc-rel-rao-elena-rev", "demo-patient-elena", "patient", "RELATIONSHIP_REVOKED", "accepted", "revoked", JSON.stringify({ isDemo: true }), pastDateIso(-15));

    // Caregiver relationships (Priya monitors Alex & Elena with different granular permissions)
    const insCgRel = db.prepare(`
      INSERT OR IGNORE INTO caregiver_relationships
        (id, patient_user_id, caregiver_email, caregiver_user_id, caregiver_name, relationship_role, status, permissions_json, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)
    `);
    insCgRel.run(
      "demo-caregiver-rel-1",
      "demo-patient-alex",
      "priya.caregiver@medisense.demo",
      "demo-caregiver-priya",
      "Priya Johnson",
      "Family Caregiver (Spouse)",
      JSON.stringify({
        medications: true,
        vitals: true,
        glucose: true,
        activity: true,
        sleep: true,
        nutrition: false,
        records: true,
        appointments: true,
      }),
      now,
      now
    );
    insCgRel.run(
      "demo-caregiver-rel-2",
      "demo-patient-elena",
      "priya.caregiver@medisense.demo",
      "demo-caregiver-priya",
      "Priya Johnson",
      "Family Caregiver (Aunt)",
      JSON.stringify({
        medications: true,
        vitals: true,
        glucose: false,
        activity: false,
        sleep: false,
        nutrition: false,
        records: false,
        appointments: true,
      }),
      now,
      now
    );

    // Seed doctor availability slots (idempotent via INSERT OR IGNORE)
    const insAvail = db.prepare(`
      INSERT OR IGNORE INTO doctor_availability
        (id, doctor_user_id, doctor_profile_id, slot_date, slot_time, booked, patient_user_id, appointment_id, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const slot of availabilityRows) {
      insAvail.run(
        slot.id,
        slot.doctorUserId,
        slot.doctorProfileId,
        slot.date,
        slot.time,
        slot.booked,
        slot.patientUserId,
        slot.appointmentId,
        now,
        now
      );
    }

    // Seed full KV state if not yet present for demo patients
    const insKvIfMissing = db.prepare(`
      INSERT OR IGNORE INTO user_kv_store (user_id, key, value, updated_at)
      VALUES (?, 'medisense_state_v2', ?, ?)
    `);
    const alexExistingKv = db.prepare("SELECT value FROM user_kv_store WHERE user_id = ? AND key = 'medisense_state_v2'").get("demo-patient-alex");
    if (!alexExistingKv) {
      insKvIfMissing.run("demo-patient-alex", JSON.stringify(alexState), now);
    }
    const elenaExistingKv = db.prepare("SELECT value FROM user_kv_store WHERE user_id = ? AND key = 'medisense_state_v2'").get("demo-patient-elena");
    if (!elenaExistingKv) {
      insKvIfMissing.run("demo-patient-elena", JSON.stringify(elenaState), now);
    }

    // Seed synthetic PDF medical documents when uploadsDir is available
    if (uploadsDir) {
      const alexUploadDir = path.join(uploadsDir, "demo-patient-alex");
      fs.mkdirSync(alexUploadDir, { recursive: true });
      const seedDocs = [
        {
          id: "demo-doc-cmp-alex",
          name: "Comprehensive_Metabolic_Panel_Demo.pdf",
          category: "Lab Report",
          title: "MediSense Lab Report — Alex Johnson (Synthetic Demo)",
          lines: [
            "Patient: Alex Johnson (DOB: 1958-04-14) | Ordering: Dr. Sarah Chen",
            "HbA1c: 6.8 %  | Fasting Glucose: 108 mg/dL",
            "LDL Cholesterol: 94 mg/dL | Serum Creatinine: 0.92 mg/dL",
            "Impression: Improved glycemic control. Continue Metformin 500mg BID.",
          ],
        },
        {
          id: "demo-doc-cardio-alex",
          name: "Cardiology_Consult_Summary_Demo.pdf",
          category: "Consultation Note",
          title: "MediSense Cardiology Consult — Alex Johnson (Synthetic Demo)",
          lines: [
            "Patient: Alex Johnson | Cardiologist: Dr. Vikram Rao",
            "12-Lead Resting ECG: Normal sinus rhythm at 68 BPM.",
            "BP Stable on Lisinopril 10mg QD and Aspirin 75mg QD.",
            "Plan: Routine annual cardiology review.",
          ],
        },
      ];
      const insDocRow = db.prepare(`
        INSERT OR IGNORE INTO documents
          (id, user_id, original_name, stored_name, mime_type, size_bytes, category, storage_path, storage_provider, sha256, created_at)
        VALUES (?, ?, ?, ?, 'application/pdf', ?, ?, ?, 'local', NULL, ?)
      `);
      for (const sd of seedDocs) {
        const storedName = `${sd.id}.pdf`;
        const dest = path.join(alexUploadDir, storedName);
        const buf = buildMinimalPdfBuffer(sd.title, sd.lines);
        if (!fs.existsSync(dest)) {
          fs.writeFileSync(dest, buf);
        }
        insDocRow.run(sd.id, "demo-patient-alex", sd.name, storedName, buf.length, sd.category, dest, now);
      }
    }
  });

  // Project initial demo KV states into relational SQLite tables only if not already synced
  const alexHasMed = db.prepare("SELECT id FROM medications WHERE user_id = ? LIMIT 1").get("demo-patient-alex");
  if (!alexHasMed) {
    syncStateToRelationalTables(db, "demo-patient-alex", alexState);
  }
  const elenaHasMed = db.prepare("SELECT id FROM medications WHERE user_id = ? LIMIT 1").get("demo-patient-elena");
  if (!elenaHasMed) {
    syncStateToRelationalTables(db, "demo-patient-elena", elenaState);
  }
}
