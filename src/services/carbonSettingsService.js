import AppSettingsModel from "../models/AppSettingsModel.js";
import { getMethodology } from "../utils/carbonMethodology.js";

// ─── GET /admin/carbon-methodology ───
// ─── PUT /admin/carbon-methodology ───
// Lets an admin replace the CO2 grid factor when a newer one is published
// (or confirm the current one is still the latest), without a code change.
// Ledger entries snapshot the factors, so a change only affects charges
// completed afterwards.

const bad = (message) => ({ status: "fail", code: 400, message });
const MAX_FACTOR = 2; // kg CO2 per kWh; real grids are well under this

const factor = (v) => {
  const n = typeof v === "string" && v.trim() !== "" ? Number(v) : v;
  return typeof n === "number" && Number.isFinite(n) && n >= 0 && n <= MAX_FACTOR ? Math.round(n * 10000) / 10000 : null;
};

export const AdminGetCarbonMethodologyService = async () => ({
  status: "Success",
  message: "CO2 methodology.",
  data: await getMethodology(),
});

// Body: { gridEmissionFactorKgPerKwh, iceEquivalentFactorKgPerKwh, source }
//   to set new factors, or { confirm: true } to record that the current
//   factors were checked and are still the latest, or { reset: true } to go
//   back to the defaults in utils/carbonMethodology.js.
export const AdminUpdateCarbonMethodologyService = async (body = {}, now = new Date()) => {
  if (body.reset === true) {
    await AppSettingsModel.findOneAndUpdate({ key: "main" }, { $unset: { carbon: 1 } }, { upsert: true });
    return { status: "Success", message: "Back to the default CO2 factors.", data: await getMethodology() };
  }

  const current = await getMethodology();

  if (body.confirm === true) {
    await AppSettingsModel.findOneAndUpdate(
      { key: "main" },
      { $set: { carbon: {
        version: current.version,
        gridEmissionFactorKgPerKwh: current.gridEmissionFactorKgPerKwh,
        iceEquivalentFactorKgPerKwh: current.iceEquivalentFactorKgPerKwh,
        source: current.source,
        reviewedAt: now,
      } } },
      { upsert: true }
    );
    return { status: "Success", message: "Marked as checked.", data: await getMethodology() };
  }

  const grid = factor(body.gridEmissionFactorKgPerKwh);
  const ice = factor(body.iceEquivalentFactorKgPerKwh ?? current.iceEquivalentFactorKgPerKwh);
  if (grid === null) return bad(`gridEmissionFactorKgPerKwh must be a number from 0 to ${MAX_FACTOR} (kg CO2 per kWh).`);
  if (ice === null) return bad(`iceEquivalentFactorKgPerKwh must be a number from 0 to ${MAX_FACTOR} (kg CO2 per kWh).`);
  const source = typeof body.source === "string" ? body.source.trim().slice(0, 500) : "";
  if (!source) return bad("source is required: say where the factor comes from, so the number can be checked.");

  const changed = grid !== current.gridEmissionFactorKgPerKwh || ice !== current.iceEquivalentFactorKgPerKwh;
  // A new version name whenever the numbers change, so ledger entries made
  // under different factors can be told apart.
  const version = changed ? `custom-${now.toISOString().slice(0, 10)}-grid${grid}-ice${ice}` : current.version;

  await AppSettingsModel.findOneAndUpdate(
    { key: "main" },
    { $set: { carbon: { version, gridEmissionFactorKgPerKwh: grid, iceEquivalentFactorKgPerKwh: ice, source, reviewedAt: now } } },
    { upsert: true }
  );
  return {
    status: "Success",
    message: changed ? "New CO2 factors saved; they apply to charges completed from now on." : "Saved.",
    data: await getMethodology(),
  };
};
