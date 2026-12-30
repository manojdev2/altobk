// Runs one CP-SAT solve in its own thread, then ends. Started by cpSat.js.
//
// The solver library opens a thread for every CPU core it sees, about 20 MB
// each, though a one-worker solve needs none of them. On a small server that
// alone could use up the memory, so it is told there is a single core.
import { parentPort, workerData } from "node:worker_threads";

globalThis.navigator ??= {}; // missing before Node 21
Object.defineProperty(globalThis.navigator, "hardwareConcurrency", { value: 1, configurable: true });
const { CpModel, CpSat, weightedSum } = await import("cp-sat-wasm");

const { items, start, capacity, maxSeconds } = workerData;
const model = new CpModel();
const vars = [], costs = [];
const users = new Map(); // resource -> the choices that would use it
const choice = (cost, hinted) => {
  const x = model.newBoolVar();
  model.addHint(x, hinted);
  vars.push(x);
  costs.push(cost);
  return x;
};

const choices = items.map((item, i) => {
  const skip = choice(item.skipCost, start[i] === -1);
  const picks = item.options.map((o, k) => {
    const x = choice(o.cost, start[i] === k);
    for (const r of o.uses) {
      if (!users.has(r)) users.set(r, []);
      users.get(r).push(x);
    }
    return x;
  });
  model.addExactlyOne([skip, ...picks]);
  return picks;
});
for (const [r, xs] of users) {
  const cap = capacity[r] ?? 1;
  if (xs.length <= cap) continue;
  if (cap === 1) model.addAtMostOne(xs);
  else model.addLinearConstraint(weightedSum(xs, xs.map(() => 1)), 0, cap);
}
model.minimize(weightedSum(vars, costs));

const result = await CpSat.solve(model, { executor: "direct", numWorkers: 1, randomSeed: 1, maxTimeInSeconds: maxSeconds });
parentPort.postMessage({
  status: result.statusName(),
  picks: result.hasSolution ? choices.map((xs) => xs.findIndex((x) => result.booleanValue(x))) : null,
});
