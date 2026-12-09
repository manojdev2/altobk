import ChargingSessionModel from "../models/ChargingSessionModel.js";
import BookingModel from "../models/BookingModel.js";
import EmissionsLedgerModel from "../models/EmissionsLedgerModel.js";
import { DEFAULT_METHODOLOGY, avoidedKgFor, getMethodology, reviewDue } from "../utils/carbonMethodology.js";

// Days in the report are the platform's local days, not UTC days.
export const REPORT_TIMEZONE = process.env.REPORT_TIMEZONE || "Asia/Dhaka";
const MAX_DAYS = 366;
const DAY_MS = 86_400_000;

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const parseDay = (s) => {
  if (!DATE_RE.test(s || "")) return null;
  const t = Date.parse(`${s}T00:00:00Z`);
  return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === s ? t : null;
};

/** Every YYYY-MM-DD from `from` to `to`, inclusive. */
export const daysBetween = (from, to) => {
  const out = [];
  for (let t = parseDay(from); t <= parseDay(to); t += DAY_MS) out.push(new Date(t).toISOString().slice(0, 10));
  return out;
};

/** YYYY-MM-DD of an instant in the report's time zone. */
export const localDay = (date, timeZone = REPORT_TIMEZONE) =>
  new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(date);

const round = (n, d = 1) => Math.round(n * 10 ** d) / 10 ** d;

/**
 * Builds the report from plain rows. Kept separate from the queries so it can
 * be tested without a database.
 *
 * rows: { day, kwh, revenue, avoidedKg, stationId, stationName, connectorType, brand }
 */
export const buildEnergyReport = (from, to, rows, m = DEFAULT_METHODOLOGY) => {
  const daily = new Map(daysBetween(from, to).map((d) => [d, { date: d, kwh: 0, sessions: 0, emissionsAvoidedKg: 0 }]));
  const byStation = new Map();
  const byConnector = new Map();
  const byBrand = new Map();
  const totals = { kwh: 0, sessions: 0, revenue: 0, emissionsAvoidedKg: 0 };

  const bump = (map, key, init, kwh) => {
    const row = map.get(key) || { ...init, kwh: 0, sessions: 0 };
    row.kwh += kwh;
    row.sessions += 1;
    map.set(key, row);
  };

  for (const r of rows) {
    const day = daily.get(r.day);
    if (!day) continue; // outside the requested local days
    day.kwh += r.kwh;
    day.sessions += 1;
    day.emissionsAvoidedKg += r.avoidedKg;
    totals.kwh += r.kwh;
    totals.sessions += 1;
    totals.revenue += r.revenue;
    totals.emissionsAvoidedKg += r.avoidedKg;
    bump(byStation, String(r.stationId || r.stationName), { stationId: r.stationId || null, name: r.stationName || "Unknown station" }, r.kwh);
    bump(byConnector, r.connectorType || "Unknown", { type: r.connectorType || "Unknown" }, r.kwh);
    bump(byBrand, r.brand || "Unknown", { brand: r.brand || "Unknown" }, r.kwh);
  }

  const finish = (map) => [...map.values()].map((x) => ({ ...x, kwh: round(x.kwh) })).sort((a, b) => b.kwh - a.kwh);

  return {
    from,
    to,
    timezone: REPORT_TIMEZONE,
    totals: {
      kwh: round(totals.kwh),
      sessions: totals.sessions,
      revenue: round(totals.revenue, 2),
      emissionsAvoidedKg: round(totals.emissionsAvoidedKg),
    },
    methodology: {
      version: m.version,
      gridEmissionFactorKgPerKwh: m.gridEmissionFactorKgPerKwh,
      iceEquivalentFactorKgPerKwh: m.iceEquivalentFactorKgPerKwh,
      source: m.source,
      reviewedAt: m.reviewedAt,
      reviewDue: m.reviewDue ?? reviewDue(m),
    },
    daily: [...daily.values()].map((d) => ({ ...d, kwh: round(d.kwh), emissionsAvoidedKg: round(d.emissionsAvoidedKg) })),
    byStation: finish(byStation),
    byConnector: finish(byConnector),
    byBrand: finish(byBrand),
  };
};

// ─── GET /admin/reports/energy?from=YYYY-MM-DD&to=YYYY-MM-DD ───
// Counts sessions that finished ("Completed") on each local day. "Stopped"
// sessions still owe an extension payment and aren't final yet.
export const AdminEnergyReportService = async (query) => {
  const { from, to } = query || {};
  const fromT = parseDay(from);
  const toT = parseDay(to);
  if (fromT === null || toT === null) return { status: "fail", code: 400, message: "from and to must be dates like 2026-12-08." };
  if (toT < fromT) return { status: "fail", code: 400, message: "to must be on or after from." };
  if ((toT - fromT) / DAY_MS + 1 > MAX_DAYS) return { status: "fail", code: 400, message: `The range can be at most ${MAX_DAYS} days.` };

  // Widen by a day each side to cover any time zone, then filter on the local day.
  const sessions = await ChargingSessionModel.find({
    status: "Completed",
    stoppedAt: { $gte: new Date(fromT - DAY_MS), $lt: new Date(toT + 2 * DAY_MS) },
  })
    .select("bookingId stationId stationName connectorType energyDelivered extendSessionCharge stoppedAt")
    .lean();

  const [bookings, ledger, m] = await Promise.all([
    BookingModel.find({ _id: { $in: sessions.map((s) => s.bookingId) } }).select("vehicleName totalAmount isPaid").lean(),
    EmissionsLedgerModel.find({ sessionId: { $in: sessions.map((s) => s._id) } }).select("sessionId emissionsAvoidedKg").lean(),
    getMethodology(),
  ]);
  const bookingById = new Map(bookings.map((b) => [String(b._id), b]));
  const avoidedBySession = new Map(ledger.map((l) => [String(l.sessionId), l.emissionsAvoidedKg]));

  const rows = sessions.map((s) => {
    const b = bookingById.get(String(s.bookingId));
    const kwh = s.energyDelivered || 0;
    return {
      day: localDay(s.stoppedAt),
      kwh,
      revenue: (b?.isPaid ? b.totalAmount || 0 : 0) + (s.extendSessionCharge || 0),
      // The ledger snapshot is authoritative; older sessions from before the
      // ledger existed fall back to the current methodology.
      avoidedKg: avoidedBySession.get(String(s._id)) ?? avoidedKgFor(kwh, m),
      stationId: s.stationId,
      stationName: s.stationName,
      connectorType: s.connectorType,
      brand: b?.vehicleName, // bookings store the vehicle's brand here
    };
  });

  return { status: "Success", message: "Energy report.", data: buildEnergyReport(from, to, rows, m) };
};
