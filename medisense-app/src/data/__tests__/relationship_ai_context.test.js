import { describe, it, expect } from "vitest";
import { buildAIContext } from "../../features/Insights.jsx";

const SAMPLE_PATIENT = {
  id: "pat-1",
  name: "Taylor Brooks",
  age: 35,
  conditions: "Seasonal allergies",
  allergies: "None",
  medications: [
    { id: "m1", name: "Cetirizine", dosage: "10", unit: "mg", frequency: "Once daily", times: ["08:00"], active: true },
  ],
  logs: [],
  healthRecords: [],
  sleep: [],
  activity: [],
  hydration: [],
  records: { labResults: [] },
  nextVisit: null,
};

describe("buildAIContext doctor relationship grounding", () => {
  it("states No doctor currently connected and never mentions Dr. Sarah Chen when unconnected", () => {
    const ctx = buildAIContext(SAMPLE_PATIENT, []);
    expect(ctx).toContain("No doctor currently connected");
    expect(ctx).not.toContain("Sarah Chen");

    const ctxNull = buildAIContext(SAMPLE_PATIENT, null);
    expect(ctxNull).toContain("No doctor currently connected");
    expect(ctxNull).not.toContain("Sarah Chen");
  });

  it("includes only verified patient-consented doctors when connected", () => {
    const ctx = buildAIContext(SAMPLE_PATIENT, [
      { name: "Dr. Meera Patel", specialty: "Internal Medicine", clinic: "City Care Clinic" },
    ]);
    expect(ctx).toContain("Connected doctors (patient-consented): Dr. Meera Patel (Internal Medicine) at City Care Clinic");
    expect(ctx).not.toContain("Sarah Chen");
  });
});
