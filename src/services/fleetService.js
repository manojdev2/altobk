import crypto from "crypto";
import FleetModel from "../models/FleetModel.js";
import UserModel from "../models/UserModel.js";
import ChargingSessionModel from "../models/ChargingSessionModel.js";
import NearestStationModel from "../models/NearestStationModel.js";
import BookingModel from "../models/BookingModel.js";
import { liveChargingState } from "../utils/chargingSimulation.js";
import VehicleModel from "../models/VehicleModel.js";
import AppSettingsModel from "../models/AppSettingsModel.js";
import { askGemini } from "../utils/geminiHelper.js";
import { planCharging, plug, DEFAULT_BATTERY_KWH } from "../utils/chargePlan.js";
import { chargeView } from "../utils/fleetVehicleState.js";
import FleetVehicleModel from "../models/FleetVehicleModel.js";
import ChargerModel from "../models/ChargerModel.js";
import { REPORT_TIMEZONE, localDay } from "./reportService.js";
import { vehicleSummary, assignedVehicleId } from "./fleetVehicleService.js";

const generateInviteCode = () => crypto.randomBytes(3).toString("hex").toUpperCase(); // e.g. "A1B2C3"

// Same uptime weighting the trust/verification system uses elsewhere.
const CONFIDENCE_UPTIME = { verified: 100, mixed: 65, reported_broken: 15 };
const SLA_GUARANTEE_THRESHOLD = 90;

const parseTimeToMinutes = (t) => {
  const [time, period] = t.trim().split(" ");
  let [h, m] = time.split(":").map(Number);
  if (period === "PM" && h !== 12) h += 12;
  if (period === "AM" && h === 12) h = 0;
  return h * 60 + m;
};

// Is `slotStartMin` inside the [windowStart, windowEnd) range, handling
// overnight windows where windowEnd wraps past midnight (e.g. 22:00–06:00)?
const isInWindow = (slotStartMin, windowStartMin, windowEndMin) => {
  if (windowStartMin <= windowEndMin) {
    return slotStartMin >= windowStartMin && slotStartMin < windowEndMin;
  }
  return slotStartMin >= windowStartMin || slotStartMin < windowEndMin;
};

// ─── Create a fleet — the creator becomes owner + first member ───
export const CreateFleetService = async (user_id, body) => {
  try {
    const { name } = body;
    if (!name || !name.trim()) return { status: "fail", message: "Fleet name is required." };

    const existing = await UserModel.findById(user_id).select("fleetId");
    if (existing?.fleetId) return { status: "fail", message: "You're already part of a fleet." };

    let inviteCode;
    do {
      inviteCode = generateInviteCode();
    } while (await FleetModel.exists({ inviteCode }));

    const fleet = await FleetModel.create({ name: name.trim(), ownerId: user_id, inviteCode });
    await UserModel.findByIdAndUpdate(user_id, { fleetId: fleet._id });

    return { status: "Success", message: "Fleet created.", data: fleet };
  } catch (e) {
    return { status: "fail", message: e.toString() };
  }
};

// ─── Join an existing fleet via invite code ───
export const JoinFleetService = async (user_id, body) => {
  try {
    const { inviteCode } = body;
    if (!inviteCode) return { status: "fail", message: "Invite code is required." };

    const existing = await UserModel.findById(user_id).select("fleetId");
    if (existing?.fleetId) return { status: "fail", message: "You're already part of a fleet." };

    const fleet = await FleetModel.findOne({ inviteCode: inviteCode.trim().toUpperCase() });
    if (!fleet) return { status: "fail", message: "Invalid invite code." };

    await UserModel.findByIdAndUpdate(user_id, { fleetId: fleet._id });
    return { status: "Success", message: `Joined ${fleet.name}.`, data: fleet };
  } catch (e) {
    return { status: "fail", message: e.toString() };
  }
};

// ─── Current user's fleet membership (owner or member) ───
export const GetMyFleetService = async (user_id) => {
  try {
    const user = await UserModel.findById(user_id).select("fleetId");
    if (!user?.fleetId) return { status: "Success", message: "Not in a fleet.", data: null };

    const fleet = await FleetModel.findById(user.fleetId);
    if (!fleet) return { status: "Success", message: "Not in a fleet.", data: null };

    const memberCount = await UserModel.countDocuments({ fleetId: fleet._id });

    return {
      status: "Success",
      message: "Fleet membership found.",
      data: {
        _id: fleet._id,
        name: fleet.name,
        inviteCode: fleet.inviteCode,
        isOwner: fleet.ownerId.toString() === user_id.toString(),
        memberCount,
      },
    };
  } catch (e) {
    return { status: "fail", message: e.toString() };
  }
};

// ── Shared: verify caller owns a fleet, and gather the full dashboard dataset ──
// Used by both the dashboard endpoint and the AI assistant, so the assistant
// always answers from exactly the same numbers the owner sees on screen.
const getOwnedFleetDashboardData = async (user_id) => {
  const user = await UserModel.findById(user_id).select("fleetId");
  if (!user?.fleetId) return { error: "You're not part of a fleet." };

  const fleet = await FleetModel.findById(user.fleetId);
  if (!fleet) return { error: "Fleet not found." };
  if (fleet.ownerId.toString() !== user_id.toString()) {
    return { error: "Only the fleet owner can access this." };
  }

  const members = await UserModel.find({ fleetId: fleet._id }).select("fullName email trustTier trustScore noShowCount");

  const perMember = await Promise.all(
    members.map(async (m) => {
      const stats = await ChargingSessionModel.aggregate([
        { $match: { userId: m._id, status: "Completed" } },
        { $group: { _id: null, sessions: { $sum: 1 }, kwh: { $sum: "$energyDelivered" }, spend: { $sum: "$totalAmount" } } },
      ]);
      const s = stats[0] || { sessions: 0, kwh: 0, spend: 0 };
      return {
        userId: m._id,
        fullName: m.fullName,
        email: m.email,
        trustTier: m.trustTier,
        trustScore: m.trustScore,
        noShowCount: m.noShowCount,
        sessions: s.sessions,
        kwhUsed: Math.round(s.kwh * 10) / 10,
        spend: Math.round(s.spend * 100) / 100,
      };
    })
  );

  const totals = perMember.reduce(
    (acc, m) => ({
      sessions: acc.sessions + m.sessions,
      kwhUsed: acc.kwhUsed + m.kwhUsed,
      spend: acc.spend + m.spend,
      trustScoreSum: acc.trustScoreSum + (m.trustScore ?? 100),
    }),
    { sessions: 0, kwhUsed: 0, spend: 0, trustScoreSum: 0 }
  );
  const avgTrustScore = perMember.length > 0 ? Math.round(totals.trustScoreSum / perMember.length) : 100;

  // ── Fleet SLA: real uptime across the stations this fleet actually uses ──
  const memberIds = members.map((m) => m._id);
  const usedStationIds = await BookingModel.distinct("stationId", { userId: { $in: memberIds } });
  const usedStations = await NearestStationModel.find({ _id: { $in: usedStationIds } }).select("name communityConfidence");
  const rated = usedStations.filter((s) => CONFIDENCE_UPTIME[s.communityConfidence] !== undefined);
  const slaPercent =
    rated.length > 0
      ? Math.round(rated.reduce((sum, s) => sum + CONFIDENCE_UPTIME[s.communityConfidence], 0) / rated.length)
      : null;

  return {
    fleet,
    data: {
      fleetName: fleet.name,
      inviteCode: fleet.inviteCode,
      memberCount: members.length,
      totals: {
        sessions: totals.sessions,
        kwhUsed: Math.round(totals.kwhUsed * 10) / 10,
        spend: Math.round(totals.spend * 100) / 100,
        avgTrustScore,
      },
      members: perMember.sort((a, b) => b.spend - a.spend),
      stationsUsed: usedStations.map((s) => ({ name: s.name, communityConfidence: s.communityConfidence })),
      sla: {
        uptimePercent: slaPercent,
        stationsRated: rated.length,
        stationsTotal: usedStations.length,
        guaranteeThreshold: SLA_GUARANTEE_THRESHOLD,
        meetsGuarantee: slaPercent === null ? null : slaPercent >= SLA_GUARANTEE_THRESHOLD,
      },
      vehicles: await vehicleSummary(fleet._id),
    },
  };
};

// ─── Owner-only: consolidated spend/usage dashboard across all members ───
export const GetFleetDashboardService = async (user_id) => {
  try {
    const { error, data } = await getOwnedFleetDashboardData(user_id);
    if (error) return { status: "fail", message: error };
    return { status: "Success", message: "Fleet dashboard.", data };
  } catch (e) {
    return { status: "fail", message: e.toString() };
  }
};

// ─── Owner-only: ask a plain-English question, answered from real fleet data ───
export const AskFleetAssistantService = async (user_id, body) => {
  try {
    const { question } = body;
    if (!question || !question.trim()) return { status: "fail", message: "Ask a question first." };

    const { error, data } = await getOwnedFleetDashboardData(user_id);
    if (error) return { status: "fail", message: error };

    const prompt = `You are a fleet operations assistant. Answer the owner's question using ONLY the JSON data below — never invent numbers that aren't there. If the data doesn't contain the answer, say so plainly. Keep the answer to 2-3 short sentences, no markdown.

Fleet data: ${JSON.stringify(data)}

Question: ${question.trim()}`;

    try {
      const answer = await askGemini(prompt);
      return { status: "Success", message: "Answered.", data: { answer: answer.trim() } };
    } catch (e) {
      return {
        status: "Success",
        message: "Answered (fallback).",
        data: {
          answer:
            "The AI assistant is temporarily unavailable, but here's what I can tell you directly: " +
            `your fleet has ${data.memberCount} driver(s), ${data.totals.sessions} completed sessions, ` +
            `$${data.totals.spend.toFixed(2)} total spend, and an average trust score of ${data.totals.avgTrustScore}.`,
        },
      };
    }
  } catch (e) {
    return { status: "fail", message: e.toString() };
  }
};

// Dates and times below are in the business time zone, not the server's.
const dayLabel = (offset, now = new Date()) => {
  const [y, m, d] = localDay(now).split("-").map(Number);
  const day = new Date(Date.UTC(y, m - 1, d + offset));
  const part = (o) => day.toLocaleDateString("en-US", { timeZone: "UTC", ...o });
  return `${part({ day: "2-digit" })} ${part({ month: "short" })}, ${part({ weekday: "short" })}`; // "06 Jan, Tue", as in availableDates
};
const minutesNow = (now = new Date()) => {
  const [h, m] = now.toLocaleTimeString("en-GB", { timeZone: REPORT_TIMEZONE, hour: "2-digit", minute: "2-digit" }).split(":").map(Number);
  return h * 60 + m;
};

const DAY_MIN = 1440;

/** Who needs charge, how much, and from where. Uses the assigned van's own reading when it's fresh. */
const loadVehicles = async (members, ownerId, currentPercent, targetPercent, dates, nowMin) => {
  const ids = members.map((m) => m._id);
  const [vans, personal, bookings] = await Promise.all([
    FleetVehicleModel.find({ driverUserId: { $in: ids }, archivedAt: null }).lean(),
    VehicleModel.find({ userId: { $in: ids }, isActive: true }).lean(),
    BookingModel.find({ userId: { $in: ids }, date: { $in: dates.map((d) => d.label) }, status: "Upcoming" }).select("userId date slotEnd").lean(),
  ]);
  const depots = await NearestStationModel.find({ _id: { $in: vans.map((v) => v.depotStationId).filter(Boolean) } }).select("latitude longitude").lean();
  const depotById = new Map(depots.map((d) => [String(d._id), d]));
  const now = new Date();

  return members.map((m) => {
    const mine = (x) => String(x) === String(m._id);
    const van = vans.find((v) => mine(v.driverUserId));
    const car = van ? null : personal.find((v) => mine(v.userId));
    const reading = van && chargeView(van, now);
    const depot = van?.depotStationId && depotById.get(String(van.depotStationId));
    const fresh = Boolean(reading && !reading.stale);
    let skip = null;
    if (van && van.status !== "active") skip = van.status === "in_workshop" ? "Vehicle is in the workshop." : "Vehicle is off the road.";
    else if (bookings.some((b) => mine(b.userId) && b.slotEnd && dates.find((d) => d.label === b.date).base + parseTimeToMinutes(b.slotEnd) > nowMin)) skip = "Already has a charge booked.";
    // An owner who only manages the fleet has nothing to charge.
    else if (!van && !car && mine(ownerId)) skip = "No vehicle on file.";
    return {
      id: String(m._id), member: m, skip,
      percent: fresh ? reading.percent : currentPercent,
      chargeSource: fresh ? "reading" : "assumed",
      target: targetPercent,
      batteryKwh: van?.batteryKwh || car?.batteryCapacityKwh || DEFAULT_BATTERY_KWH,
      connector: plug(van?.connectorType || car?.connectorType),
      connectorType: van?.connectorType || car?.connectorType || "Type A",
      lat: depot?.latitude, lng: depot?.longitude,
      vehicleName: van ? [van.make, van.model].filter(Boolean).join(" ") || van.code : car?.name || "",
      vehiclePlate: van ? van.plate || van.code : car?.model || "",
      vehicleImage: car?.image || "",
    };
  });
};

/** Each station with the slots nobody has booked on the given dates. `keep` narrows them further. */
const loadStations = async (stations, dates, keep = () => true) => {
  const ids = stations.map((s) => s._id);
  const [bookings, chargers] = await Promise.all([
    BookingModel.find({ stationId: { $in: ids }, date: { $in: dates.map((d) => d.label) }, status: { $ne: "Cancelled" } }).select("stationId date slotStart slotEnd").lean(),
    ChargerModel.find({ stationId: { $in: ids } }).lean(),
  ]);
  const booked = new Set(bookings.map((b) => `${b.stationId}|${b.date}|${b.slotStart}__${b.slotEnd}`));

  return stations.map((doc) => {
    const s = doc.toObject();
    const posts = chargers.filter((c) => String(c.stationId) === String(s._id));
    const working = posts.filter((c) => c.status === "online").flatMap((c) => c.connectors.filter((k) => k.status === "available").map((k) => plug(k.type)));
    const slots = dates.flatMap(({ label, base }) =>
      (s.slots || [])
        .filter((x) => !booked.has(`${s._id}|${label}|${x.startTime}__${x.endTime}`))
        .map((x) => ({ key: `${label}|${x.startTime}`, date: label, startTime: x.startTime, endTime: x.endTime, start: base + parseTimeToMinutes(x.startTime), end: base + (parseTimeToMinutes(x.endTime) || DAY_MIN) }))
        .filter(keep)
        .sort((a, b) => a.start - b.start)
    );
    return {
      id: String(s._id), station: s, slots,
      lat: s.latitude, lng: s.longitude,
      pricePerHour: s.pricePerHourValue || 0, taxPercent: s.taxPercent || 0,
      connectors: posts.length ? working : null, // null: chargers not recorded, so the plug isn't checked
    };
  });
};

const round2 = (n) => parseFloat(n.toFixed(2));

/** Runs the solver and shapes its answer for the app. Creates no bookings. */
const buildPlan = async ({ vehicles, stations, now }) => {
  const plan = await planCharging({ vehicles: vehicles.filter((v) => !v.skip), stations, now });
  const who = (v) => ({ userId: v.member._id, fullName: v.member.fullName, email: v.member.email });
  return {
    assigned: plan.assigned.map((a) => ({
      ...who(a.vehicle),
      vehicleName: a.vehicle.vehicleName,
      vehiclePlate: a.vehicle.vehiclePlate,
      vehicleImage: a.vehicle.vehicleImage,
      connectorType: a.vehicle.connectorType,
      slots: a.slots.map((s) => ({ startTime: s.startTime, endTime: s.endTime })),
      slotStart: a.slots[0].startTime,
      slotEnd: a.slots.at(-1).endTime,
      durationMin: a.minutes,
      currentBatteryPercent: a.vehicle.percent,
      chargeSource: a.vehicle.chargeSource,
      achievedPercent: a.reached,
      distanceKm: a.km === null ? null : Math.round(a.km * 10) / 10,
      amountEstimation: round2(a.amount),
      tax: round2(a.tax),
      totalAmount: round2(a.amount + a.tax),
      stationId: a.station.station._id,
      stationName: a.station.station.name,
      stationLat: a.station.lat,
      stationLng: a.station.lng,
      matchScore: a.score,
      date: a.slots[0].date,
    })),
    unassigned: [
      ...plan.unassigned.map((u) => ({ ...who(u.vehicle), reason: u.reason })),
      ...vehicles.filter((v) => v.skip).map((v) => ({ ...who(v), reason: v.skip })),
    ],
    optimizer: plan.optimizer,
  };
};

const percentOr = (value, fallback) => {
  const n = Number(value);
  return value == null || value === "" || !Number.isFinite(n) ? fallback : Math.min(100, Math.max(0, n));
};

// ── Shared: turn an approved plan into real bookings — one booking per
// underlying station slot (even when a driver spans several), so every slot
// they occupy is correctly blocked from anyone else booking it individually.
// Assignments may span different stations (per-driver recommendations), so
// each station is looked up by the assignment's own stationId. ──
const commitDepotAssignmentPlan = async (assigned) => {
  const stationCache = new Map();
  const getStation = async (stationId) => {
    const key = stationId.toString();
    if (!stationCache.has(key)) stationCache.set(key, await NearestStationModel.findById(stationId));
    return stationCache.get(key);
  };

  const created = [], skipped = [];
  for (const a of assigned) {
    const station = await getStation(a.stationId);
    const skip = (reason) => skipped.push({ userId: a.userId, fullName: a.fullName, email: a.email, reason });
    if (!station || station.status === "Unavailable") { skip("The station is no longer available."); continue; }

    // The plan comes back from the browser and may be old, so check it again.
    const offered = new Set(station.slots.map((s) => `${s.startTime}__${s.endTime}`));
    if (!a.date || !a.slots?.length || !a.slots.every((s) => offered.has(`${s.startTime}__${s.endTime}`))) { skip("Those times aren't offered by the station."); continue; }
    const taken = await BookingModel.exists({
      stationId: station._id, date: a.date, status: { $ne: "Cancelled" },
      $or: a.slots.map((s) => ({ slotStart: s.startTime, slotEnd: s.endTime })),
    });
    if (taken) { skip("Someone booked that time after this plan was made. Plan again."); continue; }

    const priceOf = (s) => ((station.pricePerHourValue || 0) * ((parseTimeToMinutes(s.endTime) || DAY_MIN) - parseTimeToMinutes(s.startTime))) / 60;
    const bookingIds = [];
    const fleetVehicleId = await assignedVehicleId(a.userId).catch(() => null);

    for (const slot of a.slots) {
      const perSlotAmount = round2(priceOf(slot));
      const perSlotTax = round2((perSlotAmount * (station.taxPercent || 0)) / 100);
      const booking = await BookingModel.create({
        ...(fleetVehicleId ? { fleetVehicleId } : {}),
        userId: a.userId,
        stationId: station._id,
        stationName: station.name,
        address: station.address,
        stationImage: station.images?.[0] || "",
        vehicleName: a.vehicleName,
        vehiclePlate: a.vehiclePlate,
        vehicleImage: a.vehicleImage,
        connectorType: a.connectorType,
        energyKwh: "Depot charge",
        chargingSlot: "Depot",
        chargerType: "Fleet depot",
        date: a.date,
        time: slot.startTime,
        slotStart: slot.startTime,
        slotEnd: slot.endTime,
        chargingDuration: "30 minutes",
        amountEstimation: perSlotAmount,
        tax: perSlotTax,
        totalAmount: round2(perSlotAmount + perSlotTax),
        isPaid: false,
        status: "Upcoming",
      });
      bookingIds.push(booking._id);
    }

    created.push({
      userId: a.userId,
      fullName: a.fullName,
      email: a.email,
      bookingId: bookingIds[0],
      bookingIds,
      stationName: station.name,
      slotStart: a.slotStart,
      slotEnd: a.slotEnd,
    });
  }
  return { created, skipped };
};

// ── Shared: resolve + authorize a fleet owner's station/roster for depot scheduling ──
const resolveDepotSchedulingContext = async (user_id, stationId, memberUserIds) => {
  const user = await UserModel.findById(user_id).select("fleetId");
  if (!user?.fleetId) return { error: "You're not part of a fleet." };

  const fleet = await FleetModel.findById(user.fleetId);
  if (!fleet || fleet.ownerId.toString() !== user_id.toString()) {
    return { error: "Only the fleet owner can schedule depot charging." };
  }

  const members = await UserModel.find({ _id: { $in: memberUserIds }, fleetId: fleet._id });
  if (members.length === 0) return { error: "No valid fleet members selected." };

  const station = await NearestStationModel.findById(stationId);
  if (!station) return { error: "Station not found." };

  return { fleet, members, station };
};

// ─── Owner-only: one-click plan for the next 24 hours, worked out for the
// whole fleet at once by the CP-SAT solver (see utils/chargePlan.js). ───
export const RecommendDepotPlanService = async (user_id, body) => {
  try {
    const { memberUserIds, currentBatteryPercent, targetBatteryPercent } = body || {};

    const user = await UserModel.findById(user_id).select("fleetId");
    if (!user?.fleetId) return { status: "fail", message: "You're not part of a fleet." };

    const fleet = await FleetModel.findById(user.fleetId);
    if (!fleet || fleet.ownerId.toString() !== user_id.toString()) {
      return { status: "fail", message: "Only the fleet owner can plan depot charging." };
    }

    // Default to the whole fleet roster when the caller doesn't specify one.
    const memberFilter =
      Array.isArray(memberUserIds) && memberUserIds.length > 0 ? { _id: { $in: memberUserIds }, fleetId: fleet._id } : { fleetId: fleet._id };
    const members = await UserModel.find(memberFilter);
    if (members.length === 0) return { status: "fail", message: "This fleet has no drivers to schedule yet." };

    const now = minutesNow();
    const dates = [0, 1].map((i) => ({ label: dayLabel(i), base: i * DAY_MIN }));
    const vehicles = await loadVehicles(members, fleet.ownerId, percentOr(currentBatteryPercent, 20), percentOr(targetBatteryPercent, 100), dates, now);

    const open = await NearestStationModel.find({ listingStatus: { $nin: ["pending", "rejected"] }, status: { $ne: "Unavailable" } });
    if (open.length === 0) return { status: "fail", message: "No stations are available to charge at." };
    const stations = await loadStations(open, dates, (s) => s.start < now + DAY_MIN);
    // Published dates limit a station only while they're current; most lists
    // were filled once, when the station was added, and have since run out.
    const week = Array.from({ length: 7 }, (_, i) => dayLabel(i));
    for (const s of stations) {
      const published = s.station.availableDates || [];
      if (published.some((d) => week.includes(d))) s.slots = s.slots.filter((x) => published.includes(x.date));
    }

    const { assigned, unassigned, optimizer } = await buildPlan({ vehicles, stations, now });

    const stationsUsed = [...new Set(assigned.map((a) => a.stationName))];

    let summary = `${assigned.length} of ${members.length} driver${members.length === 1 ? "" : "s"} matched across ${stationsUsed.length} station${stationsUsed.length === 1 ? "" : "s"}. ${assigned
      .map((a) => `${a.fullName || a.email} → ${a.stationName} (${a.currentBatteryPercent}% → ${a.achievedPercent}% by ${a.slotEnd}).`)
      .join(" ")}`;
    try {
      const prompt = `A fleet manager tapped "Start planning" for overnight depot charging. We matched the whole fleet to ${stations.length} stations at once. Write ONE short, friendly sentence (max 35 words) summarizing the plan. Respond with ONLY strict JSON: {"summary": "<sentence>"}

Assignments: ${JSON.stringify(assigned.map((a) => ({ driver: a.fullName || a.email, station: a.stationName, from: a.currentBatteryPercent, to: a.achievedPercent, readyBy: a.slotEnd })))}
Unassigned: ${JSON.stringify(unassigned.map((u) => u.fullName || u.email))}`;
      const raw = await askGemini(prompt);
      const parsed = JSON.parse(raw.trim().replace(/^```json\s*|\s*```$/g, ""));
      if (parsed.summary) summary = parsed.summary;
    } catch (e) {
      // Gemini unavailable/quota exceeded → keep the deterministic summary.
    }

    return {
      status: "Success",
      message: summary,
      data: { assigned, unassigned, stationsConsidered: stations.length, optimizer },
    };
  } catch (e) {
    return { status: "fail", message: e.toString() };
  }
};

// ─── Owner-only: preview who would be assigned where — no bookings created ───
export const PreviewDepotAssignmentService = async (user_id, body) => {
  try {
    const { stationId, date, windowStart, windowEnd, memberUserIds, currentBatteryPercent, targetBatteryPercent } = body;
    if (!stationId || !date || !windowStart || !windowEnd || !Array.isArray(memberUserIds) || memberUserIds.length === 0) {
      return { status: "fail", message: "stationId, date, windowStart, windowEnd and memberUserIds are required." };
    }

    const ctx = await resolveDepotSchedulingContext(user_id, stationId, memberUserIds);
    if (ctx.error) return { status: "fail", message: ctx.error };

    const from = parseTimeToMinutes(windowStart), to = parseTimeToMinutes(windowEnd);
    const dates = [{ label: date, base: 0 }];
    // Only today has slots that are already in the past.
    const now = date === dayLabel(0) ? minutesNow() : -DAY_MIN;
    const vehicles = await loadVehicles(ctx.members, ctx.fleet.ownerId, percentOr(currentBatteryPercent, 20), percentOr(targetBatteryPercent, 100), dates, now);
    const stations = await loadStations([ctx.station], dates, (s) => isInWindow(s.start, from, to));
    if (!ctx.station.slots.some((s) => isInWindow(parseTimeToMinutes(s.startTime), from, to))) {
      return { status: "fail", message: "No station slots fall within that time window." };
    }
    const plan = await buildPlan({ vehicles, stations, now });

    // Deterministic summary always available; Gemini upgrades it if reachable.
    let summary = `${plan.assigned.length} of ${ctx.members.length} driver${ctx.members.length === 1 ? "" : "s"} can charge at ${ctx.station.name} in this window. ${plan.assigned
      .map((a) => `${a.fullName || a.email}: ${a.currentBatteryPercent}% → ${a.achievedPercent}% by ${a.slotEnd}.`)
      .join(" ")}`;
    try {
      const prompt = `A fleet manager is planning overnight depot charging. Write ONE short, friendly sentence (max 30 words) summarizing this plan. Respond with ONLY strict JSON: {"summary": "<sentence>"}

Plan: ${JSON.stringify(
        plan.assigned.map((a) => ({
          driver: a.fullName || a.email,
          from: a.currentBatteryPercent,
          to: a.achievedPercent,
          readyBy: a.slotEnd,
        }))
      )}
Unassigned: ${JSON.stringify(plan.unassigned.map((u) => u.fullName || u.email))}`;
      const raw = await askGemini(prompt);
      const parsed = JSON.parse(raw.trim().replace(/^```json\s*|\s*```$/g, ""));
      if (parsed.summary) summary = parsed.summary;
    } catch (e) {
      // Gemini unavailable/quota exceeded → keep the deterministic summary.
    }

    return {
      status: "Success",
      message: summary,
      data: { stationId, stationName: ctx.station.name, date, windowStart, windowEnd, assigned: plan.assigned, unassigned: plan.unassigned, optimizer: plan.optimizer },
    };
  } catch (e) {
    return { status: "fail", message: e.toString() };
  }
};

// ─── Owner-only: commit a previously-computed plan (from preview OR recommend)
// into real bookings. Works whether the plan spans one station or many, since
// each assignment already carries its own stationId/date/slots. ───
export const ApproveDepotPlanService = async (user_id, body) => {
  try {
    const { assigned } = body;
    if (!Array.isArray(assigned) || assigned.length === 0) {
      return { status: "fail", message: "No assignments to approve." };
    }

    const user = await UserModel.findById(user_id).select("fleetId");
    if (!user?.fleetId) return { status: "fail", message: "You're not part of a fleet." };

    const fleet = await FleetModel.findById(user.fleetId);
    if (!fleet || fleet.ownerId.toString() !== user_id.toString()) {
      return { status: "fail", message: "Only the fleet owner can approve depot charging." };
    }

    // Safety: every driver in the plan must actually belong to this fleet.
    const memberIds = new Set((await UserModel.find({ fleetId: fleet._id }).select("_id")).map((m) => m._id.toString()));
    const invalid = assigned.some((a) => !memberIds.has(a.userId?.toString()));
    if (invalid) return { status: "fail", message: "This plan includes a driver outside your fleet." };

    const settings = await AppSettingsModel.getSettings();
    const { created: scheduled, skipped: unscheduled } = await commitDepotAssignmentPlan(assigned);

    const stationsUsed = [...new Set(scheduled.map((s) => s.stationName))];
    return {
      status: "Success",
      message: `Scheduled ${scheduled.length} of ${assigned.length} driver${assigned.length === 1 ? "" : "s"} across ${stationsUsed.length} station${stationsUsed.length === 1 ? "" : "s"}.`,
      data: { currencySymbol: settings.currencySymbol, scheduled, unscheduled },
    };
  } catch (e) {
    return { status: "fail", message: e.toString() };
  }
};

// ─── Owner-only: where the fleet is actually charging right now — real
// upcoming bookings grouped by station, with live battery % overlaid for any
// driver currently mid-session (same pattern ChargePoint/Geotab use: station
// location + live SOC, not raw GPS tracking we don't have). ───
export const GetFleetChargingStationsService = async (user_id) => {
  try {
    const user = await UserModel.findById(user_id).select("fleetId");
    if (!user?.fleetId) return { status: "fail", message: "You're not part of a fleet." };

    const fleet = await FleetModel.findById(user.fleetId);
    if (!fleet || fleet.ownerId.toString() !== user_id.toString()) {
      return { status: "fail", message: "Only the fleet owner can view this." };
    }

    const members = await UserModel.find({ fleetId: fleet._id }).select("fullName email");
    const memberIds = members.map((m) => m._id);
    const memberById = Object.fromEntries(members.map((m) => [m._id.toString(), m]));

    // Real scheduled charging — not cancelled or already completed.
    const bookings = await BookingModel.find({ userId: { $in: memberIds }, status: "Upcoming" }).select(
      "userId stationId date slotStart slotEnd"
    );

    // Anyone actively plugged in right now gets their live battery % shown.
    const liveSessions = await ChargingSessionModel.find({ userId: { $in: memberIds }, status: "Charging" }).select(
      "userId batteryPercent kwhUsed startedAt chargingDuration extensions simStartKwh simStartBattery"
    );
    const liveByUser = Object.fromEntries(liveSessions.map((s) => [s.userId.toString(), s]));

    const stationIds = [...new Set(bookings.map((b) => b.stationId.toString()))];
    const stations = await NearestStationModel.find({ _id: { $in: stationIds } }).select("name latitude longitude");
    const stationById = Object.fromEntries(stations.map((s) => [s._id.toString(), s]));

    const byStation = new Map();
    for (const b of bookings) {
      const station = stationById[b.stationId.toString()];
      if (!station) continue;
      const key = station._id.toString();
      if (!byStation.has(key)) {
        byStation.set(key, {
          stationId: station._id,
          stationName: station.name,
          lat: station.latitude,
          lng: station.longitude,
          drivers: [],
        });
      }
      const member = memberById[b.userId.toString()];
      const live = liveByUser[b.userId.toString()];
      byStation.get(key).drivers.push({
        userId: b.userId,
        fullName: member?.fullName || "",
        email: member?.email || "",
        date: b.date,
        slotStart: b.slotStart,
        slotEnd: b.slotEnd,
        isLive: !!live,
        batteryPercent: live ? liveChargingState(live).batteryPercent : null,
      });
    }

    return {
      status: "Success",
      message: `${bookings.length} scheduled charge${bookings.length === 1 ? "" : "s"} across ${byStation.size} station${byStation.size === 1 ? "" : "s"}.`,
      data: { stations: Array.from(byStation.values()) },
    };
  } catch (e) {
    return { status: "fail", message: e.toString() };
  }
};
