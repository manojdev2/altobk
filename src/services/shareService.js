import crypto from "crypto";
import mongoose from "mongoose";
import ChargingSessionModel from "../models/ChargingSessionModel.js";
import BookingModel from "../models/BookingModel.js";
import NearestStationModel from "../models/NearestStationModel.js";
import { liveChargingState } from "../utils/chargingSimulation.js";

// How long a shared link keeps working after charging ends.
export const SHARE_TTL_AFTER_END_MS = 24 * 60 * 60 * 1000;

const ENDED = ["Stopped", "Completed"];

/** When the link stops working, or null while the session hasn't ended. */
export const shareExpiresAt = (session) =>
  ENDED.includes(session.status) && session.stoppedAt
    ? new Date(new Date(session.stoppedAt).getTime() + SHARE_TTL_AFTER_END_MS)
    : null;

export const isShareExpired = (session, now = Date.now()) => {
  const exp = shareExpiresAt(session);
  return exp !== null && exp.getTime() <= now;
};

// 24 random bytes = 192 bits, base64url so it's safe in a path.
const newToken = () => crypto.randomBytes(24).toString("base64url");

// The customer website, which serves the public page at /track/:token. The
// mobile app has no web address of its own, so it needs the full link from
// here. Unset: url is null and only the token is returned.
const publicTrackUrl = (token) => {
  const origin = (process.env.PUBLIC_WEB_URL || "").trim().replace(/\/+$/, "");
  return /^https?:\/\/[^/\s]+$/.test(origin) ? `${origin}/track/${encodeURIComponent(token)}` : null;
};

// ─── POST /ChargingSession/:id/share ───
// Only the driver who owns the session can share it. Returns the existing
// token if there is one, so re-sharing doesn't break links already sent.
export const CreateShareLinkService = async (user_id, sessionId) => {
  if (!mongoose.isValidObjectId(sessionId)) return { status: "fail", code: 404, message: "Session not found." };
  const session = await ChargingSessionModel.findOne({ _id: sessionId, userId: user_id });
  if (!session) return { status: "fail", code: 404, message: "Session not found." };
  if (isShareExpired(session)) return { status: "fail", code: 400, message: "This charge ended more than a day ago, so it can't be shared." };

  if (!session.shareToken) {
    session.shareToken = newToken();
    session.shareCreatedAt = new Date();
    await session.save();
  }
  return {
    status: "Success",
    message: "Share link ready.",
    data: { token: session.shareToken, url: publicTrackUrl(session.shareToken), expiresAt: shareExpiresAt(session) },
  };
};

const EXPIRED = { status: "fail", code: 404, message: "This link has expired." };

// ─── GET /public/sessions/:token ───
// No auth. Returns nothing that identifies the driver: no name, phone,
// email, plate or payment details. An unknown and an expired token get the
// same answer, so the response doesn't reveal which tokens once existed.
export const GetPublicSessionService = async (token) => {
  if (typeof token !== "string" || token.length < 20 || token.length > 64) return EXPIRED;
  const session = await ChargingSessionModel.findOne({ shareToken: token }).lean();
  if (!session || isShareExpired(session)) return EXPIRED;

  const [booking, station] = await Promise.all([
    BookingModel.findById(session.bookingId).select("vehicleName").lean(),
    session.stationId ? NearestStationModel.findById(session.stationId).select("latitude longitude").lean() : null,
  ]);

  const charging = session.status === "Charging";
  // Worked out now from the start point, so the page is current even when
  // the driver's app isn't open.
  const live = charging ? liveChargingState(session) : null;
  const updatedAt = charging ? new Date() : session.updatedAt ? new Date(session.updatedAt) : new Date();
  const estimatedEndAt = live && live.timeRemainingMs > 0 ? live.estimatedEndAt : null;
  const hasCoords = station && (station.latitude || station.longitude);

  return {
    status: "Success",
    message: "Charging status.",
    data: {
      stationName: session.stationName,
      address: session.address || null,
      latitude: hasCoords ? station.latitude : null,
      longitude: hasCoords ? station.longitude : null,
      connectorType: session.connectorType || null,
      vehicleName: booking?.vehicleName || null,
      status: session.status,
      batteryPercent: live ? live.batteryPercent : session.batteryPercent || 0,
      kwhDelivered: live ? live.kwhUsed : ENDED.includes(session.status) ? session.energyDelivered || session.kwhUsed || 0 : session.kwhUsed || 0,
      // Charging is simulated; there's no real power reading.
      powerKw: null,
      startedAt: session.startedAt,
      estimatedEndAt,
      updatedAt,
    },
  };
};
