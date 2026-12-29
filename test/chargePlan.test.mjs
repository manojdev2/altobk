// Charging plan rules and the CP-SAT solver. No database needed:
//   node --test test/chargePlan.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { solvePicks, greedyPicks, planCost } from "../src/utils/cpSat.js";
import { planCharging, plug, roadKm } from "../src/utils/chargePlan.js";

const slots = (from, to, date = "today") =>
  Array.from({ length: (to - from) / 30 }, (_, i) => ({ key: `${date}|${from + i * 30}`, date, start: from + i * 30, end: from + i * 30 + 30 }));
const station = (id, over = {}) => ({
  id, lat: 23.79, lng: 90.41, pricePerHour: 600, taxPercent: 0, connectors: null, slots: slots(600, 720),
  station: { status: "Available", rating: 4, communityConfidence: "unknown" }, ...over,
});
const ev = (id, over = {}) => ({ id, percent: 20, target: 80, batteryKwh: 40, connector: "ccs", lat: 23.79, lng: 90.41, ...over });
const plan = (vehicles, stations, now = 540) => planCharging({ vehicles, stations, now });

test("solver: 3 EVs, 2 stations, range and capacity, lowest cost", async () => {
  const costs = [[15, 40], [25, 20], [30, 10]];
  const range = [12, 50, 35];
  const dist = [[10, 30], [20, 15], [25, 10]];
  const items = costs.map((row, i) => ({
    skipCost: 1000,
    options: row.map((cost, j) => ({ cost, uses: [`s${j}`], j })).filter((o) => dist[i][o.j] <= range[i]),
  }));
  const r = await solvePicks(items, { capacity: { s0: 2, s1: 1 } });
  assert.equal(r.engine, "cp-sat");
  assert.equal(r.proven, true);
  assert.equal(planCost(items, r.picks), 50);
  assert.deepEqual(r.picks.map((k, i) => items[i].options[k].j), [0, 0, 1]);
});

test("solver: matches brute force on random problems, and never does worse than the simple plan", async () => {
  let seed = 11;
  const rnd = (n) => (seed = (seed * 16807) % 2147483647) % n;
  let better = 0;
  for (let round = 0; round < 25; round++) {
    const items = Array.from({ length: 5 }, () => ({
      skipCost: 500 + rnd(500),
      options: Array.from({ length: 4 }, () => ({ cost: rnd(400), uses: [...new Set([`r${rnd(5)}`, `r${rnd(5)}`])] })),
    }));
    let best = Infinity;
    const walk = (i, used, cost) => {
      if (i === items.length) { best = Math.min(best, cost); return; }
      walk(i + 1, used, cost + items[i].skipCost);
      for (const o of items[i].options) if (!o.uses.some((u) => used.has(u))) walk(i + 1, new Set([...used, ...o.uses]), cost + o.cost);
    };
    walk(0, new Set(), 0);
    const r = await solvePicks(items);
    assert.equal(planCost(items, r.picks), best);
    if (planCost(items, greedyPicks(items)) > best) better++;
  }
  assert.ok(better > 0, "expected the solver to beat the simple plan at least once");
});

test("solver: several plans at once all finish", async () => {
  const items = [{ skipCost: 100, options: [{ cost: 1, uses: ["a"] }] }, { skipCost: 100, options: [{ cost: 2, uses: ["a"] }] }];
  const all = await Promise.all(Array.from({ length: 6 }, () => solvePicks(items)));
  for (const r of all) { assert.equal(r.engine, "cp-sat"); assert.deepEqual(r.picks, [0, -1]); }
});

test("plan: no slot is given twice, and each charge is back to back", async () => {
  const r = await plan([ev("a"), ev("b"), ev("c")], [station("s1"), station("s2", { slots: slots(600, 660) })]);
  assert.equal(r.assigned.length, 3);
  const uses = r.assigned.flatMap((a) => a.uses);
  assert.equal(new Set(uses).size, uses.length);
  for (const a of r.assigned) {
    assert.equal(a.reached, 80);
    a.slots.forEach((s, i) => i && assert.equal(s.start, a.slots[i - 1].end));
  }
});

test("plan: leaves the only reachable station for the EV that has no other", async () => {
  // "far" costs more, so taking EVs in order would hand "near" to the first one.
  const near = station("near", { slots: slots(600, 660), pricePerHour: 100 });
  const far = station("far", { lat: 23.99, slots: slots(600, 660), pricePerHour: 900 });
  const r = await plan([ev("full-ish", { percent: 60, target: 90 }), ev("low", { percent: 16 })], [near, far]);
  const at = Object.fromEntries(r.assigned.map((a) => [a.vehicle.id, a.station.id]));
  assert.equal(at.low, "near");
  assert.equal(at["full-ish"], "far");
});

test("plan: battery range, plug and past slots are respected", async () => {
  const why = async (v, s, now) => { const r = await plan([v], [s], now); assert.equal(r.assigned.length, 0); return r.unassigned[0].reason; };
  assert.match(await why(ev("a", { percent: 12 }), station("s", { lat: 24.5 })), /within range at 12%/);
  assert.match(await why(ev("a", { connector: "chademo" }), station("s", { connectors: ["ccs"] })), /matching plug/);
  assert.match(await why(ev("a"), station("s"), 715), /No free charging time/);
  assert.match(await why(ev("a", { percent: 85 }), station("s")), /Already at 85%/);
});

test("plan: when not all fit, the emptiest EV charges", async () => {
  const r = await plan([ev("half", { percent: 50 }), ev("empty", { percent: 12 })], [station("s", { slots: slots(600, 630) })]);
  assert.deepEqual(r.assigned.map((a) => a.vehicle.id), ["empty"]);
  assert.match(r.unassigned[0].reason, /needed it more/);
});

test("plan: a cheaper station wins when both do the job", async () => {
  const r = await plan([ev("a")], [station("dear", { pricePerHour: 900 }), station("cheap", { pricePerHour: 300 })]);
  assert.equal(r.assigned[0].station.id, "cheap");
});

test("plan: 40 EVs over 12 stations is solved in good time", async () => {
  const stations = Array.from({ length: 12 }, (_, i) => station(`s${i}`, { lat: 23.7 + i * 0.015, pricePerHour: 400 + ((i * 137) % 400), slots: slots(420, 1320) }));
  const vehicles = Array.from({ length: 40 }, (_, i) => ev(`v${i}`, { percent: 25 + ((i * 7) % 50), target: 100, batteryKwh: [21.3, 50.3, 71.7][i % 3], lat: 23.72 + (i % 8) * 0.02 }));
  const r = await plan(vehicles, stations, 400);
  console.log(`  40 EVs: ${r.optimizer.optionsConsidered} options, ${r.optimizer.ms} ms, proven ${r.optimizer.proven}`);
  assert.equal(r.optimizer.engine, "cp-sat");
  assert.equal(r.assigned.length, 40);
  assert.ok(r.optimizer.ms < 15000);
});

test("helpers: plugs and distance", () => {
  assert.equal(plug("CCS2"), plug("ccs"));
  assert.equal(plug("Type 2"), plug("Type2"));
  assert.equal(plug(""), null);
  assert.equal(roadKm({ lat: 0, lng: 0 }, { lat: 23, lng: 90 }), null);
});
