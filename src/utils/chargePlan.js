import { solvePicks } from "./cpSat.js";
import { computeStationScore } from "./stationScore.js";

// Decides which EV charges where and when. Pure apart from the solver: no
// database, so the rules can be tested on their own. Times are minutes from
// midnight today, so tomorrow at 7:00 is 1860.

// Matches the kWh/min charge rate assumed elsewhere in session simulation
// (see StopChargingService), kept consistent so estimates agree app-wide.
export const CHARGE_RATE_KWH_PER_MIN = 0.67;
export const DEFAULT_BATTERY_KWH = 40; // when there's no battery size on file
const RESERVE_PERCENT = 10;            // never plan to arrive with less than this
const KM_PER_KWH = 5;                  // cautious for a loaded van in city traffic
const ROAD_FACTOR = 1.3;               // straight line to road distance
const CITY_KMH = 25;
const NOTICE_MIN = 15;                 // time to get going before the first slot
const MIN_CHARGE_MIN = 30;
const STATIONS_PER_VEHICLE = 12;

const rad = (d) => (d * Math.PI) / 180;
const hasPlace = (p) => Number.isFinite(p?.lat) && Number.isFinite(p?.lng) && !(p.lat === 0 && p.lng === 0);

/** Rough road distance in km, or null when either place is unknown. */
export const roadKm = (a, b) => {
  if (!hasPlace(a) || !hasPlace(b)) return null;
  const h = Math.sin(rad(b.lat - a.lat) / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(rad(b.lng - a.lng) / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(h)) * ROAD_FACTOR;
};

/** "CCS", "CCS2" and "ccs 2" are the same plug, as are "Type 2" and "Type2". Null when not stated. */
export const plug = (name) => {
  const p = String(name || "").toLowerCase().replace(/[^a-z0-9]/g, "");
  if (!p) return null;
  return p.startsWith("ccs") ? "ccs" : p;
};

/**
 * vehicles: { id, percent, target, batteryKwh, connector, lat, lng }
 * stations: { id, lat, lng, pricePerHour, taxPercent, connectors: [plug] | null, station,
 *             slots: [{ key, date, start, end }] }  free slots only
 * Returns { assigned: [{ vehicle, station, slots, ... }], unassigned: [{ vehicle, reason }], optimizer }
 */
export const planCharging = async ({ vehicles, stations, now }) => {
  const candidates = vehicles.map((v) => {
    const kwh = v.batteryKwh || DEFAULT_BATTERY_KWH;
    if (v.percent >= v.target) return { options: [], reason: `Already at ${v.percent}%.` };

    const fitting = stations.filter((s) => !v.connector || !s.connectors || s.connectors.includes(v.connector));
    if (!fitting.length) return { options: [], reason: "No open station has a matching plug." };

    const rangeKm = (Math.max(0, v.percent - RESERVE_PERCENT) / 100) * kwh * KM_PER_KWH;
    const reachable = fitting
      .map((s) => ({ s, km: roadKm(v, s) }))
      .filter(({ km }) => km === null || km <= rangeKm)
      .map((x) => ({ ...x, score: computeStationScore(x.s.station, x.km === null ? {} : { distanceKm: x.km }).score }))
      .sort((a, b) => b.score - a.score)
      .slice(0, STATIONS_PER_VEHICLE);
    if (!reachable.length) return { options: [], reason: `No station within range at ${v.percent}%.` };

    const options = [];
    for (const { s, km, score } of reachable) {
      const arrival = v.percent - ((km || 0) / KM_PER_KWH / kwh) * 100;
      const needMin = Math.max(MIN_CHARGE_MIN, Math.ceil((((v.target - arrival) / 100) * kwh) / CHARGE_RATE_KWH_PER_MIN));
      const earliest = now + NOTICE_MIN + ((km || 0) / CITY_KMH) * 60;
      for (let i = 0; i < s.slots.length; i++) {
        if (s.slots[i].start < earliest) continue;
        // Offer every length up to a full charge, so a short gap can still be used.
        let minutes = 0;
        for (let j = i; j < s.slots.length && minutes < needMin; j++) {
          const slot = s.slots[j];
          if (j > i && (slot.start !== s.slots[j - 1].end || slot.date !== s.slots[i].date)) break;
          minutes += slot.end - slot.start;
          const reached = Math.min(v.target, Math.round(arrival + ((minutes * CHARGE_RATE_KWH_PER_MIN) / kwh) * 100));
          const net = (s.pricePerHour * minutes) / 60;
          options.push({
            station: s, slots: s.slots.slice(i, j + 1), minutes, reached, km, score,
            amount: net, tax: (net * s.taxPercent) / 100,
            end: slot.end,
            uses: s.slots.slice(i, j + 1).map((x) => `${s.id}|${x.key}`),
          });
        }
      }
    }
    return { options, reason: options.length ? null : "No free charging time left." };
  });

  // What makes a plan good, most important first:
  //   1. as many EVs charged as possible, the emptiest first if not all fit
  //   2. each as close to its target as possible
  //   3. then cheap, well-rated and working, close by, and done early
  const dearest = Math.max(1, ...candidates.flatMap((c) => c.options.map((o) => o.amount + o.tax)));
  const items = candidates.map(({ options }, i) => {
    const v = vehicles[i];
    for (const o of options) {
      o.cost = Math.round(
        (v.target - o.reached) * 5000 +
        ((o.amount + o.tax) / dearest) * 1000 +
        (100 - o.score) * 10 +
        Math.min(o.km || 0, 100) * 10 +
        (Math.max(0, o.end - now) / 1440) * 300
      );
    }
    return { options, skipCost: Math.round(1e7 * (1 + (100 - v.percent) / 250)) };
  });

  const { picks, ...optimizer } = await solvePicks(items);
  const assigned = [], unassigned = [];
  picks.forEach((k, i) => {
    if (k !== -1) assigned.push({ vehicle: vehicles[i], ...items[i].options[k] });
    else unassigned.push({ vehicle: vehicles[i], reason: candidates[i].reason || "Every slot it could use went to an EV that needed it more." });
  });
  return { assigned, unassigned, optimizer: { ...optimizer, optionsConsidered: items.reduce((n, x) => n + x.options.length, 0) } };
};
