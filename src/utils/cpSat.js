import { Worker } from "node:worker_threads";

// Google OR-Tools CP-SAT, compiled for Node, so the API needs no Python service.
//
// Everything we plan has the same shape: each item (an EV, a repair job) takes
// at most one option (this station from 9:00 to 10:00), an option uses some
// resources (that station's 9:00 slot), and no resource is used beyond its
// capacity. Rules such as battery range or opening hours are applied before
// this, by not offering options that break them.
//
//   item   = { skipCost, options: [{ cost, uses: ["station|slot", ...] }] }
//   result = { picks: [option index or -1], engine, proven, ms }
//
// Costs must be whole numbers, and the total is as low as it can be when
// `proven` is true.

const SOLVE_SECONDS = 5;

// One solve at a time, so several plans at once can't add up to too much memory.
let queue = Promise.resolve();
const inTurn = (job) => {
  const run = queue.then(job);
  queue = run.catch(() => {});
  return run;
};

const fits = (option, used, capacity) => option.uses.every((r) => (used.get(r) || 0) < (capacity[r] ?? 1));

/** Items with the most to lose choose first. A starting point for the solver, and the plan if it can't run. */
export const greedyPicks = (items, capacity = {}) => {
  const used = new Map();
  const picks = items.map(() => -1);
  const order = items.map((_, i) => i).sort((a, b) => items[b].skipCost - items[a].skipCost);
  for (const i of order) {
    let best = -1;
    items[i].options.forEach((o, k) => {
      if (o.cost < items[i].skipCost && (best === -1 || o.cost < items[i].options[best].cost) && fits(o, used, capacity)) best = k;
    });
    if (best === -1) continue;
    picks[i] = best;
    for (const r of items[i].options[best].uses) used.set(r, (used.get(r) || 0) + 1);
  }
  return picks;
};

export const planCost = (items, picks) =>
  items.reduce((sum, item, i) => sum + (picks[i] === -1 ? item.skipCost : item.options[picks[i]].cost), 0);

/** Solves in a separate thread, so other requests are still served, and frees its memory after. */
const solveInWorker = (job) =>
  new Promise((resolve, reject) => {
    const worker = new Worker(new URL("./cpSatWorker.js", import.meta.url), { workerData: job });
    const timer = setTimeout(() => finish(reject, new Error("took too long")), job.maxSeconds * 1000 + 15_000);
    const finish = (settle, value) => {
      clearTimeout(timer);
      worker.removeAllListeners("exit"); // ending the thread below is not a failure
      worker.terminate().then(() => settle(value), () => settle(value));
    };
    worker.once("message", (m) => finish(resolve, m));
    worker.once("error", (e) => finish(reject, e));
    worker.once("exit", () => finish(reject, new Error("stopped early")));
  });

export const solvePicks = async (items, { capacity = {}, maxSeconds = SOLVE_SECONDS } = {}) => {
  const started = Date.now();
  const start = greedyPicks(items, capacity);
  const done = (picks, engine, proven) => ({ picks, engine, proven, ms: Date.now() - started });
  if (items.every((i) => i.options.length === 0)) return done(start, "cp-sat", true);

  try {
    // Send only what the solver needs; options can carry whole station records.
    const slim = items.map((i) => ({ skipCost: i.skipCost, options: i.options.map(({ cost, uses }) => ({ cost, uses })) }));
    const { status, picks } = await inTurn(() => solveInWorker({ items: slim, start, capacity, maxSeconds }));
    if (!picks) throw new Error(`no solution: ${status}`);
    return done(picks, "cp-sat", status === "OPTIMAL");
  } catch (e) {
    console.error("[cpSat] solver failed, using the simple plan:", e?.message || e);
    return done(start, "simple", false);
  }
};
