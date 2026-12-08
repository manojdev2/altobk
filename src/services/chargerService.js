import mongoose from "mongoose";
import ChargerModel from "../models/ChargerModel.js";
import NearestStationModel from "../models/NearestStationModel.js";
import ChargingSessionModel from "../models/ChargingSessionModel.js";
import BookingModel from "../models/BookingModel.js";
import { liveChargingState } from "../utils/chargingSimulation.js";

// Results carry an HTTP code so the controller can answer 404 for "no such
// station" (the admin app treats a 404 *with* this envelope as a real
// not-found, and a 404 without it as "endpoint not deployed yet").
const notFound = (message) => ({ status: "fail", code: 404, message });
const bad = (message) => ({ status: "fail", code: 400, message });

const CHARGER_STATUSES = ["online", "offline", "faulted", "maintenance"];
const CONNECTOR_STATUSES = ["available", "faulted", "offline"];

/** "CCS - 150 kW", "ccs2", "CCS 2" -> "ccs2"-ish keys that can be prefix-compared. */
export const normalizeConnectorType = (t) => String(t || "").toLowerCase().replace(/[^a-z0-9]/g, "");

const typesMatch = (a, b) => {
  const x = normalizeConnectorType(a);
  const y = normalizeConnectorType(b);
  if (!x || !y) return false;
  return x === y || x.startsWith(y) || y.startsWith(x);
};

/**
 * Puts each active charging session on a connector. Sessions don't record
 * which plug they use, so this picks the first free connector of the
 * session's connector type on a charger that's online, falling back to any
 * free connector. Pure, so it can be tested without a database.
 *
 * @returns {{ assignments: Map<string, object>, unassigned: object[] }}
 *   assignments: connectorId -> session
 */
export const assignSessionsToConnectors = (chargers, sessions) => {
  const free = [];
  for (const ch of chargers) {
    if (ch.status !== "online") continue;
    for (const k of ch.connectors) {
      if (k.status === "available") free.push(k);
    }
  }
  const assignments = new Map();
  const unassigned = [];
  const take = (pred) => {
    const i = free.findIndex(pred);
    return i === -1 ? null : free.splice(i, 1)[0];
  };
  // Oldest session first, so a plug doesn't hop between cars on each refresh.
  const ordered = [...sessions].sort((a, b) => new Date(a.startedAt || 0) - new Date(b.startedAt || 0));
  for (const s of ordered) {
    const k = take((c) => typesMatch(c.type, s.connectorType)) || take(() => true);
    if (k) assignments.set(String(k._id), s);
    else unassigned.push(s);
  }
  return { assignments, unassigned };
};

const sanitizeConnectors = (list) => {
  if (!Array.isArray(list)) return { error: "connectors must be a list." };
  const out = [];
  for (const raw of list) {
    const label = String(raw?.label || "").trim();
    const type = String(raw?.type || "").trim();
    if (!label || !type) return { error: "Each connector needs a label and a type." };
    const status = raw?.status || "available";
    if (!CONNECTOR_STATUSES.includes(status)) return { error: `Connector status must be one of: ${CONNECTOR_STATUSES.join(", ")}.` };
    const entry = { label, type, maxPowerKw: Math.max(0, Number(raw?.maxPowerKw) || 0), status };
    if (raw?._id && mongoose.isValidObjectId(raw._id)) entry._id = raw._id; // keep ids stable on edit
    out.push(entry);
  }
  return { connectors: out };
};

/** Picks the editable fields off a request body. `partial` allows leaving fields out (updates). */
const sanitizeCharger = (body, partial) => {
  const out = {};
  if (body.label !== undefined || !partial) {
    const label = String(body.label || "").trim();
    if (!label) return { error: "A charger needs a label." };
    out.label = label;
  }
  if (body.model !== undefined) out.model = String(body.model || "").trim();
  if (body.maxPowerKw !== undefined) out.maxPowerKw = Math.max(0, Number(body.maxPowerKw) || 0);
  if (body.status !== undefined) {
    if (!CHARGER_STATUSES.includes(body.status)) return { error: `Status must be one of: ${CHARGER_STATUSES.join(", ")}.` };
    out.status = body.status;
  }
  if (body.lastError !== undefined) {
    const e = body.lastError;
    out.lastError = e && (e.code || e.message)
      ? { code: String(e.code || "").trim(), message: String(e.message || "").trim(), at: e.at ? new Date(e.at) : new Date() }
      : { code: "", message: "", at: null };
  }
  if (body.connectors !== undefined || !partial) {
    const c = sanitizeConnectors(body.connectors ?? []);
    if (c.error) return c;
    out.connectors = c.connectors;
  }
  return { data: out };
};

const loadStation = async (stationId) => {
  if (!mongoose.isValidObjectId(stationId)) return null;
  return NearestStationModel.findById(stationId).select("name");
};

const pickLive = (live) => ({ batteryPercent: live.batteryPercent, kwhDelivered: live.kwhUsed });

// ─── GET /admin/stations/:id/chargers ───
export const AdminGetStationChargersService = async (stationId) => {
  const station = await loadStation(stationId);
  if (!station) return notFound("Station not found.");

  const [chargers, sessions] = await Promise.all([
    ChargerModel.find({ stationId }).sort({ label: 1 }).lean(),
    ChargingSessionModel.find({ stationId, status: "Charging" })
      .select("bookingId batteryPercent kwhUsed startedAt connectorType updatedAt chargingDuration extensions simStartKwh simStartBattery")
      .lean(),
  ]);

  const bookings = await BookingModel.find({ _id: { $in: sessions.map((s) => s.bookingId) } })
    .select("vehicleName")
    .lean();
  const vehicleByBooking = new Map(bookings.map((b) => [String(b._id), b.vehicleName || null]));

  const { assignments, unassigned } = assignSessionsToConnectors(chargers, sessions);

  return {
    status: "Success",
    message: "Station chargers.",
    data: {
      stationId: station._id,
      stationName: station.name,
      updatedAt: new Date().toISOString(),
      // Active sessions that couldn't be placed on a free connector, e.g. when
      // no chargers are registered yet.
      unassignedSessions: unassigned.length,
      chargers: chargers.map((ch) => ({
        _id: ch._id,
        label: ch.label,
        model: ch.model || null,
        maxPowerKw: ch.maxPowerKw,
        status: ch.status,
        // No hardware link yet, so nothing reports in.
        lastHeartbeatAt: null,
        lastError: ch.lastError?.message || ch.lastError?.code
          ? { code: ch.lastError.code, message: ch.lastError.message, at: ch.lastError.at }
          : null,
        connectors: ch.connectors.map((k) => {
          const s = assignments.get(String(k._id));
          return {
            _id: k._id,
            label: k.label,
            type: k.type,
            maxPowerKw: k.maxPowerKw,
            status: s ? "charging" : k.status,
            session: s
              ? {
                  sessionId: s._id,
                  bookingId: s.bookingId,
                  vehicleName: vehicleByBooking.get(String(s.bookingId)) || null,
                  ...pickLive(liveChargingState(s)),
                  // Charging is simulated; there's no real power reading.
                  powerKw: null,
                  startedAt: s.startedAt,
                }
              : null,
          };
        }),
      })),
    },
  };
};

// ─── POST /admin/stations/:id/chargers ───
export const AdminCreateChargerService = async (stationId, body) => {
  const station = await loadStation(stationId);
  if (!station) return notFound("Station not found.");
  const { error, data } = sanitizeCharger(body || {}, false);
  if (error) return bad(error);
  const charger = await ChargerModel.create({ ...data, stationId });
  return { status: "Success", message: "Charger added.", data: charger };
};

// ─── PUT /admin/stations/:id/chargers/:chargerId ───
export const AdminUpdateChargerService = async (stationId, chargerId, body) => {
  if (!mongoose.isValidObjectId(stationId) || !mongoose.isValidObjectId(chargerId)) return notFound("Charger not found.");
  const { error, data } = sanitizeCharger(body || {}, true);
  if (error) return bad(error);
  const charger = await ChargerModel.findOneAndUpdate({ _id: chargerId, stationId }, { $set: data }, { returnDocument: "after", runValidators: true });
  if (!charger) return notFound("Charger not found.");
  return { status: "Success", message: "Charger updated.", data: charger };
};

// ─── DELETE /admin/stations/:id/chargers/:chargerId ───
export const AdminDeleteChargerService = async (stationId, chargerId) => {
  if (!mongoose.isValidObjectId(stationId) || !mongoose.isValidObjectId(chargerId)) return notFound("Charger not found.");
  const charger = await ChargerModel.findOneAndDelete({ _id: chargerId, stationId });
  if (!charger) return notFound("Charger not found.");
  return { status: "Success", message: "Charger removed.", data: { _id: charger._id } };
};
