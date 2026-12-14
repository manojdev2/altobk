import mongoose from "mongoose";
import FleetModel from "../models/FleetModel.js";
import FleetVehicleModel from "../models/FleetVehicleModel.js";
import UserModel from "../models/UserModel.js";
import ChargingSessionModel from "../models/ChargingSessionModel.js";
import BookingModel from "../models/BookingModel.js";
import { deriveVehicle } from "../utils/fleetVehicleState.js";

// Services return { status, code?, message, data? }; `code` asks for 404.
const ok = (data, message = "OK") => ({ status: "Success", message, data });
const bad = (message) => ({ status: "fail", message });
const notFound = (message = "Vehicle not found.") => ({ status: "fail", code: 404, message });

const STATUSES = ["active", "in_workshop", "off_road"];
const DOC_KINDS = ["registration", "insurance", "fitness", "permit", "other"];
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// A real number, or a numeric string; blanks, null and booleans are not readings.
const toNumber = (v) => {
  if (typeof v === "number") return v;
  if (typeof v === "string" && v.trim() !== "") return Number(v);
  return NaN;
};

const num = (v, min, max, label) => {
  if (v === null || v === "") return { value: null };
  const n = toNumber(v);
  if (!Number.isFinite(n) || n < min || n > max) return { error: `${label} must be between ${min} and ${max}.` };
  return { value: n };
};

// Validates owner input. `partial` is for updates: only the keys sent are checked and returned.
export const sanitizeFleetVehicle = (body = {}, partial = false) => {
  const out = {};
  const has = (k) => body[k] !== undefined;

  if (!partial || has("code")) {
    const code = String(body.code ?? "").trim();
    if (!code) return { error: "Vehicle code is required." };
    if (code.length > 16) return { error: "Vehicle code is at most 16 characters." };
    out.code = code;
  }
  for (const k of ["plate", "make", "model", "connectorType"]) if (has(k)) out[k] = String(body[k] ?? "").trim().slice(0, 60);

  for (const [k, min, max, label] of [
    ["batteryKwh", 1, 300, "Battery size (kWh)"],
    ["batteryHealthPercent", 0, 100, "Battery health"],
    ["odometerKm", 0, 2_000_000, "Odometer"],
    ["nextServiceKm", 0, 2_000_000, "Next service (km)"],
  ]) {
    if (!has(k)) continue;
    const r = num(body[k], min, max, label);
    if (r.error) return { error: r.error };
    out[k] = r.value;
  }

  if (has("status")) {
    if (!STATUSES.includes(body.status)) return { error: "Unknown status." };
    out.status = body.status;
  }

  for (const k of ["depotStationId", "driverUserId"]) {
    if (!has(k)) continue;
    if (body[k] === null || body[k] === "") out[k] = null;
    else if (mongoose.isValidObjectId(body[k])) out[k] = String(body[k]);
    else return { error: `Invalid ${k === "driverUserId" ? "driver" : "depot"}.` };
  }

  if (has("nextServiceAt")) {
    if (body.nextServiceAt === null || body.nextServiceAt === "") out.nextServiceAt = null;
    else {
      const d = new Date(body.nextServiceAt);
      if (Number.isNaN(d.getTime())) return { error: "Invalid next service date." };
      out.nextServiceAt = d;
    }
  }

  if (has("documents")) {
    if (!Array.isArray(body.documents)) return { error: "Documents must be a list." };
    const docs = [];
    for (const d of body.documents) {
      const kind = DOC_KINDS.includes(d?.kind) ? d.kind : "other";
      let expiresAt = null;
      if (d?.expiresAt) {
        expiresAt = new Date(d.expiresAt);
        if (Number.isNaN(expiresAt.getTime())) return { error: "Invalid document expiry date." };
      }
      docs.push({ kind, ref: String(d?.ref ?? "").trim().slice(0, 60), expiresAt });
    }
    out.documents = docs;
  }
  return { data: out };
};

// ── Access ──

// The caller's fleet, if they own it.
export const ownerFleet = async (user_id) => {
  const user = await UserModel.findById(user_id).select("fleetId").lean();
  if (!user?.fleetId) return { error: bad("You're not part of a fleet.") };
  const fleet = await FleetModel.findById(user.fleetId).lean();
  if (!fleet) return { error: bad("Fleet not found.") };
  if (String(fleet.ownerId) !== String(user_id)) return { error: bad("Only the fleet owner can manage vehicles.") };
  return { fleet };
};

const findOwned = async (fleet, id) => {
  if (!mongoose.isValidObjectId(id)) return null;
  return FleetVehicleModel.findOne({ _id: id, fleetId: fleet._id, archivedAt: null });
};

// ── Derivation helpers ──

const chargingDrivers = async (userIds) => {
  if (!userIds.length) return new Set();
  const live = await ChargingSessionModel.find({ userId: { $in: userIds }, status: "Charging" }).select("userId").lean();
  return new Set(live.map((s) => String(s.userId)));
};

// Adds charge, state, health, alerts and the driver's name to each vehicle.
export const deriveMany = async (vehicles, now = new Date()) => {
  const ids = [...new Set(vehicles.map((v) => v.driverUserId).filter(Boolean).map(String))];
  const [users, charging] = await Promise.all([
    UserModel.find({ _id: { $in: ids } }).select("fullName email").lean(),
    chargingDrivers(ids),
  ]);
  const names = new Map(users.map((u) => [String(u._id), u.fullName || u.email]));
  return vehicles.map((v) => {
    const plain = JSON.parse(JSON.stringify(v)); // ObjectIds and dates as strings, same as the API sends
    const d = v.driverUserId ? String(v.driverUserId) : null;
    return deriveVehicle(plain, now, { chargingNow: !!d && charging.has(d), driverName: d ? names.get(d) || null : null });
  });
};

const derive = async (v) => (await deriveMany([v.toObject ? v.toObject() : v]))[0];

// ── Driver assignment ──

// Puts `driverId` (or nobody) on `vehicle`, closing open assignments on this
// vehicle and on any other vehicle the driver had. Caller saves `vehicle`.
const assignDriver = async (fleet, vehicle, driverId, now = new Date()) => {
  const current = vehicle.driverUserId ? String(vehicle.driverUserId) : null;
  if (current === (driverId || null)) return null;

  if (driverId) {
    const member = await UserModel.exists({ _id: driverId, fleetId: fleet._id });
    if (!member) return "Driver must be a member of this fleet.";
    const others = await FleetVehicleModel.find({ fleetId: fleet._id, driverUserId: driverId, archivedAt: null, _id: { $ne: vehicle._id } });
    for (const o of others) {
      o.driverUserId = null;
      for (const a of o.assignments) if (!a.to) a.to = now;
      await o.save();
    }
  }
  for (const a of vehicle.assignments) if (!a.to) a.to = now;
  vehicle.driverUserId = driverId || null;
  if (driverId) vehicle.assignments.push({ driverUserId: driverId, from: now, to: null });
  return null;
};

const codeTaken = (fleet, code, exceptId) =>
  FleetVehicleModel.exists({
    fleetId: fleet._id,
    archivedAt: null,
    code: new RegExp(`^${escapeRe(code)}$`, "i"),
    ...(exceptId ? { _id: { $ne: exceptId } } : {}),
  });

// ── Owner: roster ──

export const ListFleetVehiclesService = async (user_id) => {
  const { fleet, error } = await ownerFleet(user_id);
  if (error) return error;
  const vehicles = await FleetVehicleModel.find({ fleetId: fleet._id, archivedAt: null }).sort({ code: 1 }).lean();
  return ok(await deriveMany(vehicles), "Fleet vehicles.");
};

export const CreateFleetVehicleService = async (user_id, body) => {
  const { fleet, error } = await ownerFleet(user_id);
  if (error) return error;
  const s = sanitizeFleetVehicle(body);
  if (s.error) return bad(s.error);
  if (await codeTaken(fleet, s.data.code)) return bad(`A vehicle called ${s.data.code} already exists.`);

  const { driverUserId, ...fields } = s.data;
  const vehicle = new FleetVehicleModel({ ...fields, fleetId: fleet._id });
  if (driverUserId) {
    const err = await assignDriver(fleet, vehicle, driverUserId);
    if (err) return bad(err);
  }
  await vehicle.save();
  return ok(await derive(vehicle), "Vehicle added.");
};

export const UpdateFleetVehicleService = async (user_id, id, body) => {
  const { fleet, error } = await ownerFleet(user_id);
  if (error) return error;
  const vehicle = await findOwned(fleet, id);
  if (!vehicle) return notFound();
  const s = sanitizeFleetVehicle(body, true);
  if (s.error) return bad(s.error);
  if (s.data.code && (await codeTaken(fleet, s.data.code, vehicle._id))) return bad(`A vehicle called ${s.data.code} already exists.`);

  const { driverUserId, ...fields } = s.data;
  if (driverUserId !== undefined) {
    const err = await assignDriver(fleet, vehicle, driverUserId);
    if (err) return bad(err);
  }
  vehicle.set(fields);
  await vehicle.save();
  return ok(await derive(vehicle), "Vehicle saved.");
};

// Archives rather than deletes, so bookings and history still point at it.
export const ArchiveFleetVehicleService = async (user_id, id) => {
  const { fleet, error } = await ownerFleet(user_id);
  if (error) return error;
  const vehicle = await findOwned(fleet, id);
  if (!vehicle) return notFound();
  await assignDriver(fleet, vehicle, null);
  vehicle.archivedAt = new Date();
  await vehicle.save();
  return ok({ _id: vehicle._id }, "Vehicle archived.");
};

// ── Detail ──

const MAINT_KINDS = ["service", "tyres", "brakes", "battery", "inspection", "repair"];
const SEVERITIES = ["high", "medium", "low"];

// Vehicle with derived fields, its last bookings and who drove it when.
const detailOf = async (vehicle, { hideCosts = false } = {}) => {
  const d = await derive(vehicle);
  const ids = [...new Set((d.assignments || []).map((a) => a.driverUserId))];
  const [bookings, users] = await Promise.all([
    BookingModel.find({ fleetVehicleId: vehicle._id }).sort({ createdAt: -1 }).limit(10)
      .select("stationName date time totalAmount status isPaid createdAt").lean(),
    UserModel.find({ _id: { $in: ids } }).select("fullName email").lean(),
  ]);
  const names = new Map(users.map((u) => [String(u._id), u.fullName || u.email]));
  d.bookings = JSON.parse(JSON.stringify(bookings));
  d.drivers = [...(d.assignments || [])].reverse().map((a) => ({ ...a, name: names.get(String(a.driverUserId)) || null }));
  d.maintenance = [...(d.maintenance || [])].sort((a, b) => new Date(b.at) - new Date(a.at));
  if (hideCosts) {
    d.maintenance = d.maintenance.map(({ cost, ...m }) => m);
    d.bookings = d.bookings.map(({ totalAmount, isPaid, ...b }) => b);
  }
  return d;
};

const percentOf = (body) => {
  const p = body?.percent;
  const n = toNumber(p);
  return Number.isInteger(n) && n >= 0 && n <= 100 ? n : null;
};

const defectOf = (body, reportedBy) => {
  const severity = SEVERITIES.includes(body?.severity) ? body.severity : "medium";
  const part = String(body?.part ?? "").trim().slice(0, 60);
  const note = String(body?.note ?? "").trim().slice(0, 500);
  if (!part && !note) return { error: "Say what's wrong." };
  return { data: { part, note, severity, reportedBy, at: new Date() } };
};

export const GetFleetVehicleService = async (user_id, id) => {
  const { fleet, error } = await ownerFleet(user_id);
  if (error) return error;
  const vehicle = await findOwned(fleet, id);
  return vehicle ? ok(await detailOf(vehicle), "Vehicle.") : notFound();
};

export const AddMaintenanceService = async (user_id, id, body = {}) => {
  const { fleet, error } = await ownerFleet(user_id);
  if (error) return error;
  const vehicle = await findOwned(fleet, id);
  if (!vehicle) return notFound();
  if (!MAINT_KINDS.includes(body.kind)) return bad("Unknown maintenance type.");
  const at = body.at ? new Date(body.at) : new Date();
  if (Number.isNaN(at.getTime())) return bad("Invalid date.");
  const cost = num(body.cost ?? 0, 0, 1e9, "Cost");
  const km = num(body.odometerKm ?? null, 0, 2_000_000, "Odometer");
  if (cost.error || km.error) return bad(cost.error || km.error);
  vehicle.maintenance.push({ at, kind: body.kind, note: String(body.note ?? "").trim().slice(0, 500), cost: cost.value ?? 0, odometerKm: km.value });
  if (km.value !== null && km.value > (vehicle.odometerKm ?? -1)) vehicle.odometerKm = km.value;
  await vehicle.save();
  return ok(await detailOf(vehicle), "Maintenance logged.");
};

export const AddDefectService = async (user_id, id, body) => {
  const { fleet, error } = await ownerFleet(user_id);
  if (error) return error;
  const vehicle = await findOwned(fleet, id);
  if (!vehicle) return notFound();
  const d = defectOf(body, user_id);
  if (d.error) return bad(d.error);
  vehicle.defects.push(d.data);
  await vehicle.save();
  return ok(await detailOf(vehicle), "Defect logged.");
};

export const ResolveDefectService = async (user_id, id, defectId, body = {}) => {
  const { fleet, error } = await ownerFleet(user_id);
  if (error) return error;
  const vehicle = await findOwned(fleet, id);
  if (!vehicle) return notFound();
  const defect = mongoose.isValidObjectId(defectId) ? vehicle.defects.id(defectId) : null;
  if (!defect) return notFound("Defect not found.");
  defect.resolvedAt = body.resolved === false ? null : defect.resolvedAt || new Date();
  await vehicle.save();
  return ok(await detailOf(vehicle), body.resolved === false ? "Defect reopened." : "Defect resolved.");
};

export const OwnerChargeReadingService = async (user_id, id, body) => {
  const { fleet, error } = await ownerFleet(user_id);
  if (error) return error;
  const vehicle = await findOwned(fleet, id);
  if (!vehicle) return notFound();
  const percent = percentOf(body);
  if (percent === null) return bad("Battery % must be a whole number from 0 to 100.");
  vehicle.charge = { percent, source: "owner", at: new Date() };
  await vehicle.save();
  return ok(await detailOf(vehicle), "Charge updated.");
};

// ── Driver (fleet member) ──

const myVehicle = (user_id) => FleetVehicleModel.findOne({ driverUserId: user_id, archivedAt: null });

// The vehicle a driver is assigned, for tagging their bookings. Null when none.
export const assignedVehicleId = async (user_id) => (await myVehicle(user_id).select("_id").lean())?._id || null;

export const GetMyVehicleService = async (user_id) => {
  const vehicle = await myVehicle(user_id);
  return ok(vehicle ? await detailOf(vehicle, { hideCosts: true }) : null, vehicle ? "Your vehicle." : "No vehicle assigned.");
};

const withMine = async (user_id, fn) => {
  const vehicle = await myVehicle(user_id);
  if (!vehicle) return bad("No vehicle is assigned to you.");
  const err = await fn(vehicle);
  if (err) return bad(err);
  await vehicle.save();
  return ok(await detailOf(vehicle, { hideCosts: true }), "Saved.");
};

export const DriverChargeReadingService = (user_id, body) =>
  withMine(user_id, (v) => {
    const percent = percentOf(body);
    if (percent === null) return "Battery % must be a whole number from 0 to 100.";
    v.charge = { percent, source: "driver", at: new Date() };
  });

export const DriverDefectService = (user_id, body) =>
  withMine(user_id, (v) => {
    const d = defectOf(body, user_id);
    if (d.error) return d.error;
    v.defects.push(d.data);
  });

export const DriverOdometerService = (user_id, body) =>
  withMine(user_id, (v) => {
    const km = toNumber(body?.km);
    if (!Number.isFinite(km) || km < 0 || km > 2_000_000) return "Enter the odometer reading in km.";
    if (v.odometerKm !== null && km < v.odometerKm) return `The odometer can't go below ${v.odometerKm} km.`;
    v.odometerKm = km;
  });

// ── Summaries (fleet dashboard and admin) ──

const summarize = (derived) => {
  const total = derived.length;
  return {
    total,
    charging: derived.filter((v) => v.state === "charging").length,
    inWorkshop: derived.filter((v) => v.state === "in_workshop").length,
    lowCharge: derived.filter((v) => v.alerts.some((a) => a.kind === "low_charge")).length,
    avgHealth: total ? Math.round(derived.reduce((s, v) => s + v.health.score, 0) / total) : null,
    needsAction: derived.filter((v) => v.health.band === "act" || v.alerts.some((a) => a.severity === "high")).length,
  };
};

const fleetVehicles = async (fleetIds) =>
  deriveMany(await FleetVehicleModel.find({ fleetId: { $in: fleetIds }, archivedAt: null }).sort({ code: 1 }).lean());

// Added to the owner's fleet dashboard as `vehicles`.
export const vehicleSummary = async (fleetId) => {
  const { needsAction, ...s } = summarize(await fleetVehicles([fleetId]));
  return s;
};

const fleetRows = async (fleets) => {
  const ids = fleets.map((f) => f._id);
  const [owners, counts, vehicles] = await Promise.all([
    UserModel.find({ _id: { $in: fleets.map((f) => f.ownerId) } }).select("fullName email").lean(),
    UserModel.aggregate([{ $match: { fleetId: { $in: ids } } }, { $group: { _id: "$fleetId", n: { $sum: 1 } } }]),
    fleetVehicles(ids),
  ]);
  const owner = new Map(owners.map((u) => [String(u._id), u]));
  const members = new Map(counts.map((c) => [String(c._id), c.n]));
  return fleets.map((f) => {
    const mine = vehicles.filter((v) => String(v.fleetId) === String(f._id));
    const s = summarize(mine);
    const o = owner.get(String(f.ownerId));
    return {
      _id: String(f._id),
      name: f.name,
      inviteCode: f.inviteCode,
      createdAt: f.createdAt,
      ownerName: o?.fullName || o?.email || null,
      ownerEmail: o?.email || null,
      memberCount: members.get(String(f._id)) || 0,
      vehicleCount: s.total,
      needsAction: s.needsAction,
      avgHealth: s.avgHealth,
      _vehicles: mine,
    };
  });
};

export const AdminGetFleetsService = async () => {
  const fleets = await FleetModel.find().sort({ createdAt: -1 }).lean();
  const rows = await fleetRows(fleets);
  return ok(rows.map(({ _vehicles, ...r }) => r), "Fleets.");
};

export const AdminGetFleetService = async (id) => {
  if (!mongoose.isValidObjectId(id)) return notFound("Fleet not found.");
  const fleet = await FleetModel.findById(id).lean();
  if (!fleet) return notFound("Fleet not found.");
  const [{ _vehicles, ...row }] = await fleetRows([fleet]);
  const users = await UserModel.find({ fleetId: fleet._id }).select("fullName email trustTier").lean();
  const byDriver = new Map(_vehicles.filter((v) => v.driverUserId).map((v) => [String(v.driverUserId), v.code]));
  const members = users.map((u) => ({
    _id: String(u._id),
    fullName: u.fullName,
    email: u.email,
    trustTier: u.trustTier,
    isOwner: String(u._id) === String(fleet.ownerId),
    vehicleCode: byDriver.get(String(u._id)) || null,
  }));
  return ok({ fleet: row, members, vehicles: _vehicles }, "Fleet.");
};
