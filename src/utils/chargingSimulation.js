// Charging is simulated: there's no charger link (OCPP) yet, so energy and
// battery are estimated from the time since charging started.
//
// Everything is computed from the values at start (simStartKwh,
// simStartBattery) and the elapsed time, never by adding to the last stored
// value. Adding to the stored value made each status poll count the whole
// elapsed time again, so numbers grew faster the more often the app asked.

// A typical DC fast charger. Was 0.67 kWh/min in the stop handler.
export const SIM_POWER_KW = 40;
// Battery gain per minute, as before.
export const SIM_BATTERY_PCT_PER_MIN = 0.5;

const KWH_PER_MIN = SIM_POWER_KW / 60;

/** Booked minutes from "60 Min" style text, 60 when unreadable. */
export const bookedMinutes = (chargingDuration) => {
  const m = String(chargingDuration || "").match(/(\d+)/);
  return m ? parseInt(m[1], 10) : 60;
};

/** Booked time plus every extension, in milliseconds. */
export const totalDurationMs = (session) => {
  const extraMins = (session.extensions || []).reduce((sum, e) => sum + (e.extendMins || 0), 0);
  return (bookedMinutes(session.chargingDuration) + extraMins) * 60 * 1000;
};

/**
 * Live values for a session at `now`.
 * Charging stops when the booked time (with extensions) runs out or the
 * battery is full, whichever comes first.
 * Sessions started before this fix have no start values; the model defaults
 * both to 0 and nothing else set them, so 0 is their real start.
 */
export const liveChargingState = (session, now = new Date()) => {
  const startKwh = session.simStartKwh ?? 0;
  const startBattery = session.simStartBattery ?? 0;
  const durationMs = totalDurationMs(session);

  if (!session.startedAt) {
    return { kwhUsed: startKwh, batteryPercent: startBattery, timeRemainingMs: durationMs, estimatedEndAt: null };
  }

  const startedMs = new Date(session.startedAt).getTime();
  const elapsedMs = Math.max(0, new Date(now).getTime() - startedMs);
  const minsToFull = Math.max(0, (100 - startBattery) / SIM_BATTERY_PCT_PER_MIN);
  const chargingMins = Math.min(elapsedMs, durationMs) / 60000;
  const activeMins = Math.min(chargingMins, minsToFull);

  return {
    kwhUsed: round1(startKwh + activeMins * KWH_PER_MIN),
    batteryPercent: Math.min(100, Math.round(startBattery + activeMins * SIM_BATTERY_PCT_PER_MIN)),
    timeRemainingMs: Math.max(0, durationMs - elapsedMs),
    estimatedEndAt: new Date(startedMs + durationMs),
  };
};

const round1 = (n) => Math.round(n * 10) / 10;
