import AppSettingsModel from "../models/AppSettingsModel.js";

// ── Emissions-avoided methodology ───────────────────────────────────────
// Baseline (what would have happened): an equivalent internal-combustion
// vehicle emits roughly 120 g CO2/km, and a comparable EV consumes roughly
// 0.15 kWh/km — so each kWh of EV charging displaces about
// 120 / 0.15 = 800 g CO2 = 0.80 kg CO2 of baseline ICE emissions.
// Project (what actually happened): charging that kWh from the grid emits
// the grid emission factor. Default: Bangladesh's national grid emission
// factor, 0.62 tCO2/MWh, published by the Department of Environment for
// 2020-21 and 2021-22 (UNFCCC methodological tool for electricity systems,
// combined margin; see Bangladesh's first Biennial Update Report to the
// UNFCCC). It's a combined margin, the factor normally used for grid power
// that a project displaces, not a plain average.
// v1 used India's CEA all-India average (0.716) by mistake; ledger entries
// made under v1 keep that factor.
//
// emissions avoided = kWh delivered × (ICE baseline factor − grid factor)
//
// Admins can replace the factors in Settings when a newer figure is
// published (PUT /admin/carbon-methodology); the values here are the
// defaults until then. Both factors are snapshotted onto every ledger entry
// (see EmissionsLedgerModel), so a change only affects sessions completed
// after it; past entries stay pinned to the factors in force at the time.
export const METHODOLOGY_VERSION = "v2-bd-doe-grid-cm-2022";
export const GRID_EMISSION_FACTOR_KG_PER_KWH = 0.62;
export const ICE_EQUIVALENT_FACTOR_KG_PER_KWH = 0.8;
export const DEFAULT_SOURCE =
  "Bangladesh Department of Environment, grid emission factor (combined margin) for 2020-21 and 2021-22, as reported in Bangladesh's first Biennial Update Report to the UNFCCC.";
// When the default was last checked against newer publications.
export const DEFAULT_REVIEWED_AT = "2026-12-09";
// Grid factors change as the power mix changes; ask for a check once a year.
export const REVIEW_AFTER_DAYS = 365;

export const DEFAULT_METHODOLOGY = Object.freeze({
  version: METHODOLOGY_VERSION,
  gridEmissionFactorKgPerKwh: GRID_EMISSION_FACTOR_KG_PER_KWH,
  iceEquivalentFactorKgPerKwh: ICE_EQUIVALENT_FACTOR_KG_PER_KWH,
  source: DEFAULT_SOURCE,
  reviewedAt: DEFAULT_REVIEWED_AT,
  isDefault: true,
});

export const avoidedKgFor = (kwhDelivered, m = DEFAULT_METHODOLOGY) => {
  const avoidedPerKwh = m.iceEquivalentFactorKgPerKwh - m.gridEmissionFactorKgPerKwh;
  return Math.max(0, Math.round(kwhDelivered * avoidedPerKwh * 1000) / 1000);
};

/** Emissions avoided with the default factors. */
export const computeEmissionsAvoidedKg = (kwhDelivered) => avoidedKgFor(kwhDelivered, DEFAULT_METHODOLOGY);

export const reviewDue = (m, now = Date.now()) => {
  const t = Date.parse(m?.reviewedAt);
  return !Number.isFinite(t) || now - t > REVIEW_AFTER_DAYS * 864e5;
};

/** The methodology in force: the admin's saved values, else the defaults. */
export const getMethodology = async (now = Date.now()) => {
  const s = await AppSettingsModel.getSettings();
  const c = s?.carbon;
  const m = c && Number.isFinite(c.gridEmissionFactorKgPerKwh) && Number.isFinite(c.iceEquivalentFactorKgPerKwh)
    ? {
        version: c.version,
        gridEmissionFactorKgPerKwh: c.gridEmissionFactorKgPerKwh,
        iceEquivalentFactorKgPerKwh: c.iceEquivalentFactorKgPerKwh,
        source: c.source || "",
        reviewedAt: c.reviewedAt ? new Date(c.reviewedAt).toISOString().slice(0, 10) : null,
        isDefault: false,
      }
    : { ...DEFAULT_METHODOLOGY };
  return { ...m, reviewDue: reviewDue(m, now) };
};
