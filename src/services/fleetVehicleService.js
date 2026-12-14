import mongoose from "mongoose";
import FleetModel from "../models/FleetModel.js";
import FleetVehicleModel from "../models/FleetVehicleModel.js";
import UserModel from "../models/UserModel.js";
import ChargingSessionModel from "../models/ChargingSessionModel.js";
import { deriveVehicle } from "../utils/fleetVehicleState.js";

// Services return { status, code?, message, data? }; `code` asks for 404.
const ok = (data, message = "OK") => ({ status: "Success", message, data });
const bad = (message) => ({ status: "fail", message });
const notFound = (message = "Vehicle not found.") => ({ status: "fail", code: 404, message });

const STATUSES = ["active", "in_workshop", "off_road"];
const DOC_KINDS = ["registration", "insurance", "fitness", "permit", "other"];
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const num = (v, min, max, label) => {
  if (v === null || v === "") return { value: null };
  const n = Number(v);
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
