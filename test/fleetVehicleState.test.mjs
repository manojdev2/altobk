// Pure checks for fleet vehicle charge, health and alerts. No database needed:
//   node --test test/fleetVehicleState.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { chargeView, liveState, healthScore, healthBand, vehicleAlerts, deriveVehicle } from "../src/utils/fleetVehicleState.js";

const now = new Date("2026-12-14T12:00:00Z");
const ago = (mins) => new Date(now.getTime() - mins * 60e3);
const inDays = (d) => new Date(now.getTime() + d * 864e5);
const base = { code: "EV-01", status: "active", charge: null, defects: [], documents: [] };

test("charge: unknown until a reading, then its age; 0% is a real reading", () => {
  assert.deepEqual(chargeView(base, now), { percent: null, source: null, at: null, ageMins: null, stale: true });
  const c = chargeView({ ...base, charge: { percent: 0, source: "driver", at: ago(60) } }, now);
  assert.equal(c.percent, 0);
  assert.equal(c.source, "driver");
  assert.equal(c.ageMins, 60);
  assert.equal(c.stale, false);
  assert.equal(chargeView({ ...base, charge: { percent: 50, source: "owner", at: ago(25 * 60) } }, now).stale, true);
});

test("live state: workshop and off-road win over charging", () => {
  assert.equal(liveState(base, { chargingNow: true }), "charging");
  assert.equal(liveState(base, { chargingNow: false }), "available");
  assert.equal(liveState({ ...base, status: "in_workshop" }, { chargingNow: true }), "in_workshop");
  assert.equal(liveState({ ...base, status: "off_road" }, { chargingNow: false }), "off_road");
});

test("health: penalties add up, resolved defects don't count", () => {
  assert.deepEqual(healthScore(base, now), { score: 100, band: "good", reasons: [] });
  const bad = {
    ...base,
    defects: [{ part: "Brakes", severity: "high", at: ago(10) }, { part: "Mirror", severity: "low", at: ago(10), resolvedAt: ago(5) }],
    documents: [{ kind: "insurance", expiresAt: ago(60) }],
  };
  const h = healthScore(bad, now);
  assert.equal(h.score, 50);
  assert.equal(h.band, "act");
  assert.equal(h.reasons.length, 2);
  assert.equal(healthScore({ ...base, batteryHealthPercent: 79 }, now).score, 90);
  assert.equal(healthScore({ ...base, batteryHealthPercent: 80 }, now).score, 100);
});

test("health: service due by date or odometer; expiring documents", () => {
  assert.equal(healthScore({ ...base, nextServiceAt: ago(1) }, now).score, 80);
  assert.equal(healthScore({ ...base, odometerKm: 20000, nextServiceKm: 20000 }, now).score, 80);
  assert.equal(healthScore({ ...base, documents: [{ kind: "permit", expiresAt: inDays(10) }] }, now).score, 95);
  assert.equal(healthScore({ ...base, documents: [{ kind: "permit", expiresAt: inDays(40) }] }, now).score, 100);
  // Floors at 0.
  const many = Array.from({ length: 5 }, () => ({ part: "x", severity: "high", at: ago(1) }));
  assert.equal(healthScore({ ...base, defects: many }, now).score, 0);
});

test("health bands: 85 good, 84 and 65 watch, 64 act", () => {
  assert.equal(healthBand(85), "good");
  assert.equal(healthBand(84), "watch");
  assert.equal(healthBand(65), "watch");
  assert.equal(healthBand(64), "act");
  // Three expiring documents: 85, still good.
  const exp = Array.from({ length: 3 }, () => ({ kind: "other", expiresAt: inDays(5) }));
  assert.equal(healthScore({ ...base, documents: exp }, now).band, "good");
});

test("alerts: low and stale charge, defects, documents, service; high first", () => {
  assert.deepEqual(vehicleAlerts({ ...base, charge: { percent: 50, source: "driver", at: ago(5) } }, now), []);
  const a = vehicleAlerts({
    ...base,
    charge: { percent: 15, source: "driver", at: ago(30 * 60) },
    defects: [{ part: "Wiper", severity: "low", at: ago(1) }],
    documents: [{ kind: "insurance", expiresAt: ago(1) }, { kind: "permit", expiresAt: inDays(3) }],
    nextServiceAt: ago(1),
  }, now);
  assert.deepEqual(a.map((x) => x.kind).sort(), ["defect", "document", "document", "low_charge", "service", "stale_charge"]);
  const rank = { high: 0, medium: 1, low: 2 };
  assert.ok(a.every((x, i) => i === 0 || rank[a[i - 1].severity] <= rank[x.severity]));
  assert.equal(a[0].severity, "high");
  // Unknown charge is stale but not low.
  assert.deepEqual(vehicleAlerts(base, now).map((x) => x.kind), ["stale_charge"]);
});

test("deriveVehicle bundles everything", () => {
  const d = deriveVehicle({ ...base, charge: { percent: 40, source: "owner", at: ago(2) } }, now, { chargingNow: true, driverName: "Rahim" });
  assert.equal(d.code, "EV-01");
  assert.equal(d.state, "charging");
  assert.equal(d.charge.percent, 40);
  assert.equal(d.health.score, 100);
  assert.deepEqual(d.alerts, []);
  assert.equal(d.driverName, "Rahim");
});

test("sanitize: code required, numbers checked, unknown keys dropped", async () => {
  const { sanitizeFleetVehicle } = await import("../src/services/fleetVehicleService.js");
  assert.ok(sanitizeFleetVehicle({}).error);
  const ok = sanitizeFleetVehicle({ code: " ev-1 ", batteryKwh: "60", foo: 1 }).data;
  assert.equal(ok.code, "ev-1");
  assert.equal(ok.batteryKwh, 60);
  assert.ok(!("foo" in ok));
  assert.ok(sanitizeFleetVehicle({ code: "x", status: "parked" }).error);
  assert.ok(sanitizeFleetVehicle({ code: "x", batteryKwh: 301 }).error);
  assert.ok(sanitizeFleetVehicle({ code: "x".repeat(17) }).error);
  assert.ok(sanitizeFleetVehicle({ code: "x", documents: [{ kind: "insurance", expiresAt: "nope" }] }).error);
  assert.equal(sanitizeFleetVehicle({ driverUserId: "" }, true).data.driverUserId, null);
  assert.ok(sanitizeFleetVehicle({ driverUserId: "abc" }, true).error);
});
