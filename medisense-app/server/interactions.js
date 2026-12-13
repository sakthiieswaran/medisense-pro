/**
 * Server-side drug interaction & allergy verification service.
 * Uses the shared curated FDA-grounded interaction reference subset and queries
 * the official public openFDA Drug Label API when no local rule exists.
 * Never fabricates interaction records or portrays the offline subset as exhaustive.
 */
import {
  checkInteraction as checkCuratedInteraction,
  checkAllergyAlerts,
  normalizeDrugName,
  areSameSubstance,
  INTERACTION_REFERENCE_META,
} from "../src/data/interactions.js";

function formatOpenFdaEffectiveDate(raw) {
  const digits = String(raw || "").replace(/\D/g, "");
  if (digits.length === 8) {
    return `${digits.slice(0, 4)}-${digits.slice(4, 6)}-${digits.slice(6, 8)}`;
  }
  return raw || null;
}

async function fetchOpenFdaLabel(primary, partner, signal) {
  const safePrimary = String(primary || "").replace(/"/g, "").trim();
  const safePartner = String(partner || "").replace(/"/g, "").trim();
  const search = encodeURIComponent(
    `openfda.generic_name:"${safePrimary}" AND (drug_interactions:"${safePartner}" OR contraindications:"${safePartner}" OR boxed_warning:"${safePartner}")`
  );
  const url = `https://api.fda.gov/drug/label.json?search=${search}&limit=1`;
  const res = await fetch(url, { signal });
  if (!res.ok) {
    return { status: res.status === 404 ? "not_found" : "unavailable", label: null };
  }
  const body = await res.json();
  return { status: "ok", label: body?.results?.[0] || null };
}

async function lookupOpenFdaPair(drugA, drugB) {
  const a = normalizeDrugName(drugA);
  const b = normalizeDrugName(drugB);
  if (!a || !b || a === b) return { result: null, status: "invalid" };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 6000);
  try {
    let partner = b;
    let attempt = await fetchOpenFdaLabel(a, b, controller.signal);
    if (!attempt.label && attempt.status !== "unavailable") {
      partner = a;
      attempt = await fetchOpenFdaLabel(b, a, controller.signal);
    }
    if (!attempt.label) {
      return {
        result: null,
        status: attempt.status === "unavailable" ? "unavailable" : "not_found",
      };
    }

    const label = attempt.label;
    const sections = [
      { name: "boxed_warning", text: Array.isArray(label?.boxed_warning) ? label.boxed_warning[0] : null },
      { name: "contraindications", text: Array.isArray(label?.contraindications) ? label.contraindications[0] : null },
      { name: "drug_interactions", text: Array.isArray(label?.drug_interactions) ? label.drug_interactions[0] : null },
    ].filter((s) => typeof s.text === "string" && s.text.trim());

    const matchedSection =
      sections.find((s) => s.text.toLowerCase().includes(partner)) ||
      sections.find((s) => s.name === "drug_interactions") ||
      sections[0];
    if (!matchedSection) return { result: null, status: "not_found" };

    const sentences = matchedSection.text.split(/(?<=[.!?])\s+/);
    const match = sentences.find((s) => s.toLowerCase().includes(partner)) || sentences[0] || "";
    const excerpt = match.trim().slice(0, 380);
    const isHighRisk =
      matchedSection.name === "contraindications" ||
      matchedSection.name === "boxed_warning" ||
      /contraindicat|fatal|life-threatening|avoid concomitant/i.test(excerpt);

    const updated = formatOpenFdaEffectiveDate(label?.effective_time);
    return {
      status: "matched",
      sourceUpdatedAt: updated,
      result: {
        level: isHighRisk ? "High risk" : "Moderate caution",
        category: "FDA Drug Labeling",
        explanation: excerpt,
        labelExcerpt: excerpt,
        recommendation: isHighRisk
          ? "Potentially serious FDA labeling warning/contraindication. Do not start or combine without urgent consultation with your doctor or pharmacist."
          : "Review the official FDA prescribing information and consult your doctor or pharmacist before adjusting therapy.",
        source: "openFDA Drug Labeling API",
        sourceUpdatedAt: updated,
      },
    };
  } catch {
    return { result: null, status: "unavailable" };
  } finally {
    clearTimeout(timer);
  }
}

export async function analyzeMedications({
  drugA,
  drugB,
  selectedDrugs = [],
  medications = [],
  allergies = [],
  legacyAllergyText = "",
  enableOpenFdaLookup,
}) {
  const openFdaEnabled =
    enableOpenFdaLookup !== undefined
      ? Boolean(enableOpenFdaLookup)
      : process.env.ENABLE_OPENFDA_LOOKUP !== "false";

  if (drugA && drugB && areSameSubstance(drugA, drugB)) {
    const err = new Error("Select two distinct medicines or active ingredients to compare.");
    err.status = 400;
    err.code = "SAME_SUBSTANCE";
    throw err;
  }

  let pairResult = null;
  let openFdaStatus = openFdaEnabled ? "skipped" : "disabled";
  let pairVerificationStatus = "not_checked";
  let sourceUpdatedAt = null;

  if (drugA && drugB) {
    pairResult = checkCuratedInteraction(drugA, drugB);
    if (pairResult) {
      pairResult = {
        ...pairResult,
        sourceUpdatedAt: INTERACTION_REFERENCE_META.lastReviewed,
      };
      openFdaStatus = "curated_match";
      pairVerificationStatus = "verified_curated";
      sourceUpdatedAt = INTERACTION_REFERENCE_META.lastReviewed;
    } else if (openFdaEnabled) {
      const lookup = await lookupOpenFdaPair(drugA, drugB);
      openFdaStatus = lookup?.status || "unavailable";
      pairResult = lookup?.result || null;
      sourceUpdatedAt = lookup?.sourceUpdatedAt || null;
      pairVerificationStatus =
        openFdaStatus === "matched"
          ? "verified_openfda"
          : openFdaStatus === "unavailable"
            ? "openfda_unavailable"
            : "not_listed";
    } else {
      pairVerificationStatus = "not_listed";
    }
  }

  // Deduplicated multi-drug regimen analysis across selectedDrugs or full active medications list
  const rawList = selectedDrugs.length
    ? selectedDrugs
    : medications.length
      ? medications
      : [drugA, drugB].filter(Boolean);

  const uniqueNames = [];
  const seenNorm = new Set();
  for (const item of rawList) {
    const clean = String(item || "").trim();
    const norm = normalizeDrugName(clean);
    if (!clean || !norm || seenNorm.has(norm)) continue;
    seenNorm.add(norm);
    uniqueNames.push({ raw: clean, normalized: norm });
  }

  const allergyAlerts = checkAllergyAlerts(
    uniqueNames.map((u) => u.raw),
    allergies,
    legacyAllergyText
  );

  const pairWarnings = [];
  const uncheckedPairs = [];
  for (let i = 0; i < uniqueNames.length; i++) {
    for (let j = i + 1; j < uniqueNames.length; j++) {
      const a = uniqueNames[i];
      const b = uniqueNames[j];
      const hit = checkCuratedInteraction(a.raw, b.raw);
      if (hit) {
        if (hit.level !== "Safe") {
          pairWarnings.push({
            a: a.raw,
            b: b.raw,
            ...hit,
            verificationStatus: "verified_curated",
            sourceUpdatedAt: INTERACTION_REFERENCE_META.lastReviewed,
          });
        }
      } else if (
        drugA &&
        drugB &&
        ((a.normalized === normalizeDrugName(drugA) && b.normalized === normalizeDrugName(drugB)) ||
          (a.normalized === normalizeDrugName(drugB) && b.normalized === normalizeDrugName(drugA)))
      ) {
        if (pairResult && pairResult.level !== "Safe") {
          pairWarnings.push({
            a: a.raw,
            b: b.raw,
            ...pairResult,
            verificationStatus: pairVerificationStatus,
          });
        } else if (!pairResult) {
          uncheckedPairs.push({ a: a.raw, b: b.raw, status: pairVerificationStatus });
        }
      } else if (selectedDrugs.length > 2 && openFdaEnabled && uncheckedPairs.length < 4) {
        // Live openFDA check for additional pairs in a custom 3+ substance regimen sweep (capped safely)
        const lookup = await lookupOpenFdaPair(a.raw, b.raw);
        if (lookup?.result) {
          pairWarnings.push({
            a: a.raw,
            b: b.raw,
            ...lookup.result,
            verificationStatus: "verified_openfda",
          });
        } else {
          uncheckedPairs.push({ a: a.raw, b: b.raw, status: lookup?.status || "not_found" });
        }
      } else {
        uncheckedPairs.push({ a: a.raw, b: b.raw, status: "not_listed" });
      }
    }
  }

  return {
    pairResult,
    pairVerificationStatus,
    sourceUpdatedAt,
    allergyAlerts,
    pairWarnings,
    uncheckedPairs,
    openFdaStatus,
    substancesChecked: uniqueNames,
    curatedMeta: INTERACTION_REFERENCE_META,
  };
}
