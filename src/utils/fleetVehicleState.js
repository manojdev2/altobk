// Charge, live state, health and alerts for a fleet vehicle, derived only
// from what drivers and owners entered. Pure: no database, so the API, the
// tests and every client agree on the same numbers.

const STALE_MINS = 24 * 60;
const LOW_CHARGE = 20;
const DAY = 864e5;
const RANK = { high: 0, medium: 1, low: 2 };
const DEFECT_PENALTY = { high: 30, medium: 15, low: 5 };

const time = (d) => (d ? new Date(d).getTime() : NaN);

export const chargeView = (v, now) => {
  const c = v.charge;
  if (!c || typeof c.percent !== "number" || !c.at) {
    return { percent: null, source: null, at: null, ageMins: null, stale: true };
  }
  const ageMins = Math.max(0, Math.round((now.getTime() - time(c.at)) / 60e3));
  return { percent: c.percent, source: c.source || null, at: new Date(c.at), ageMins, stale: ageMins > STALE_MINS };
};

export const liveState = (v, { chargingNow = false } = {}) => {
  if (v.status === "in_workshop" || v.status === "off_road") return v.status;
  return chargingNow ? "charging" : "available";
};

export const healthBand = (score) => (score >= 85 ? "good" : score >= 65 ? "watch" : "act");

const openDefects = (v) => (v.defects || []).filter((d) => !d.resolvedAt);

const serviceOverdue = (v, now) =>
  (v.nextServiceAt && time(v.nextServiceAt) < now.getTime()) ||
  (Number.isFinite(v.nextServiceKm) && Number.isFinite(v.odometerKm) && v.nextServiceKm > 0 && v.odometerKm >= v.nextServiceKm);

const docState = (d, now) => {
  const t = time(d.expiresAt);
  if (Number.isNaN(t)) return "ok";
  if (t < now.getTime()) return "expired";
  return t - now.getTime() <= 30 * DAY ? "expiring" : "ok";
};

const DOC_LABEL = { registration: "Registration", insurance: "Insurance", fitness: "Fitness certificate", permit: "Route permit", other: "Document" };
const docLabel = (d) => (d.ref ? `${DOC_LABEL[d.kind] || "Document"} (${d.ref})` : DOC_LABEL[d.kind] || "Document");

export const healthScore = (v, now) => {
  const reasons = [];
  for (const d of openDefects(v)) {
    const sev = DEFECT_PENALTY[d.severity] ? d.severity : "medium";
    reasons.push({ text: `Open ${sev} defect${d.part ? `: ${d.part}` : ""}`, penalty: DEFECT_PENALTY[sev] });
  }
  if (serviceOverdue(v, now)) reasons.push({ text: "Service overdue", penalty: 20 });
  for (const d of v.documents || []) {
    const s = docState(d, now);
    if (s === "expired") reasons.push({ text: `${docLabel(d)} expired`, penalty: 20 });
    else if (s === "expiring") reasons.push({ text: `${docLabel(d)} expires within 30 days`, penalty: 5 });
  }
  if (Number.isFinite(v.batteryHealthPercent) && v.batteryHealthPercent < 80) {
    reasons.push({ text: `Battery health ${v.batteryHealthPercent}%`, penalty: 10 });
  }
  const score = Math.max(0, 100 - reasons.reduce((s, r) => s + r.penalty, 0));
  return { score, band: healthBand(score), reasons };
};

export const vehicleAlerts = (v, now) => {
  const out = [];
  const c = chargeView(v, now);
  if (c.percent !== null && c.percent < LOW_CHARGE) out.push({ kind: "low_charge", severity: "high", text: `Charge at ${c.percent}%` });
  if (c.stale) out.push({ kind: "stale_charge", severity: "medium", text: c.percent === null ? "No charge reading yet" : "Charge reading is over a day old" });
  for (const d of openDefects(v)) {
    const sev = RANK[d.severity] !== undefined ? d.severity : "medium";
    out.push({ kind: "defect", severity: sev, text: d.part ? `Defect: ${d.part}` : "Defect reported" });
  }
  for (const d of v.documents || []) {
    const s = docState(d, now);
    if (s === "expired") out.push({ kind: "document", severity: "high", text: `${docLabel(d)} expired` });
    else if (s === "expiring") out.push({ kind: "document", severity: "low", text: `${docLabel(d)} expires soon` });
  }
  if (serviceOverdue(v, now)) out.push({ kind: "service", severity: "medium", text: "Service overdue" });
  return out.sort((a, b) => RANK[a.severity] - RANK[b.severity]);
};

export const deriveVehicle = (v, now, { chargingNow = false, driverName = null } = {}) => ({
  ...v,
  charge: chargeView(v, now),
  state: liveState(v, { chargingNow }),
  health: healthScore(v, now),
  alerts: vehicleAlerts(v, now),
  driverName,
});
