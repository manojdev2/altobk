// Technician day plan. No database needed:
//   node --test test/jobPlan.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { planJobs } from "../src/utils/jobPlan.js";

const at = (h, m = 0) => Date.UTC(2026, 0, 5, h, m);
const tech = (_id, over = {}) => ({ _id, name: _id, skills: [], zone: "", ...over });
const job = (_id, over = {}) => ({ _id, title: "Job", type: "repair", priority: "medium", status: "new", durationMins: 60, stationName: "", technicianId: null, scheduledStart: null, ...over });
const plan = (orders, techs, from = at(8), to = at(18)) => planJobs({ orders, techs, from, to });

test("jobs: never overlap each other or work already booked", async () => {
  const booked = job("booked", { status: "scheduled", technicianId: "t1", scheduledStart: new Date(at(9)), durationMins: 90 });
  const { jobs, optimizer } = await plan([booked, job("a"), job("b", { durationMins: 45 }), job("c", { durationMins: 120 })], [tech("t1")]);
  assert.equal(optimizer.engine, "cp-sat");
  assert.equal(jobs.length, 3);
  assert.ok(!jobs.some((j) => j.orderId === "booked"));
  const mins = { a: 60, b: 45, c: 120 };
  const spans = [[at(9), at(10, 30)], ...jobs.map((j) => [j.start, j.start + mins[j.orderId] * 60e3])].sort((x, y) => x[0] - y[0]);
  spans.forEach((s, i) => i && assert.ok(s[0] >= spans[i - 1][1]));
});

test("jobs: skill is matched, critical goes first, a hand-picked technician is kept", async () => {
  const techs = [tech("any"), tech("net", { skills: ["network"] })];
  const { jobs } = await plan([job("fix", { title: "Network drops out" }), job("now", { priority: "critical" }), job("mine", { technicianId: "any" })], techs);
  const by = Object.fromEntries(jobs.map((j) => [j.orderId, j]));
  assert.equal(by.fix.techId, "net");
  assert.equal(by.now.start, at(8));
  assert.equal(by.mine.techId, "any");
});

test("jobs: when time is short the urgent job stays and the rest wait", async () => {
  const { jobs } = await plan([job("low", { priority: "low" }), job("high", { priority: "high" })], [tech("t")], at(17));
  assert.deepEqual(jobs.map((j) => j.orderId), ["high"]);
});

test("jobs: placing jobs one at a time would strand one; the solver fits both", async () => {
  // Taking jobs in order gives "either" to t1, the only one free for "long".
  const busy = job("busy", { status: "scheduled", technicianId: "t2", scheduledStart: new Date(at(9)), durationMins: 540 });
  const { jobs } = await plan([busy, job("either", { title: "AC check" }), job("long", { durationMins: 600, technicianId: "t1" })], [tech("t1", { skills: ["AC"] }), tech("t2")]);
  assert.equal(jobs.length, 2);
});
