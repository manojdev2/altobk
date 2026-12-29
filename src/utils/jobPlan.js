import { solvePicks } from "./cpSat.js";

// Decides which technician does which waiting job, and when. Jobs already on
// the board are never moved. Same solver as the charging plan.

const TICK = 15 * 60_000;       // how finely a technician's day is divided
const START_EVERY = 30 * 60_000; // jobs start on the hour or half hour, as on the board
// Leaving a job out costs more than leaving out every less urgent one like it.
const WEIGHT = { critical: 8, high: 4, medium: 2, low: 1 };
const HURRY = { critical: 1000, high: 20, medium: 10, low: 5 }; // cost per minute of delay

/** 2 for a matching skill, plus 1 for a zone that covers the station. */
const fit = (tech, job) => {
  const words = `${job.title} ${job.description || ""} ${job.type}`.toLowerCase();
  const station = (job.stationName || "").toLowerCase();
  return (tech.skills.some((s) => s && words.includes(s.toLowerCase())) ? 2 : 0) + (tech.zone && station.includes(tech.zone.toLowerCase()) ? 1 : 0);
};

/** Returns { jobs: [{ orderId, techId, start }], optimizer }. `from` and `to` bound the working day. */
export const planJobs = async ({ orders, techs, from, to }) => {
  const byId = new Map(techs.map((t) => [String(t._id), t]));
  const waits = (o) => !o.technicianId || !o.scheduledStart || !byId.has(String(o.technicianId));
  const ticks = (start, mins) => {
    const out = [];
    for (let t = Math.floor(start / TICK); t * TICK < start + mins * 60_000; t++) out.push(t);
    return out;
  };

  const taken = new Set();
  for (const o of orders) {
    if (waits(o)) continue;
    for (const t of ticks(new Date(o.scheduledStart).getTime(), o.durationMins)) taken.add(`${o.technicianId}|${t}`);
  }

  const first = Math.ceil(from / START_EVERY) * START_EVERY;
  const waiting = orders.filter((o) => (o.status === "new" || o.status === "scheduled") && waits(o));
  const items = waiting.map((job) => {
    const own = job.technicianId && byId.get(String(job.technicianId)); // chosen by hand, so keep them
    const options = [];
    for (const tech of own ? [own] : techs) {
      const mismatch = 3 - fit(tech, job);
      for (let start = first; start + job.durationMins * 60_000 <= to; start += START_EVERY) {
        const uses = ticks(start, job.durationMins).map((t) => `${tech._id}|${t}`);
        if (uses.some((u) => taken.has(u))) continue;
        // Critical jobs go to whoever is free soonest; the rest to who suits them.
        const cost = Math.round(((start - from) / 60_000) * HURRY[job.priority]) + mismatch * (job.priority === "critical" ? 100 : 100_000);
        options.push({ tech, start, uses, cost });
      }
    }
    return { options, skipCost: WEIGHT[job.priority] * 10_000_000 };
  });

  const { picks, ...optimizer } = await solvePicks(items);
  const jobs = picks.flatMap((k, i) => (k === -1 ? [] : [{ orderId: String(waiting[i]._id), techId: String(items[i].options[k].tech._id), start: items[i].options[k].start }]));
  return { jobs, optimizer };
};
