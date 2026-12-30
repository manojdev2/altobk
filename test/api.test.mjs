// API checks for charging, pricing, the attention ranking and the CO2 method.
//
// Needs a throwaway MongoDB that the tests may wipe. It must be on this
// machine; the tests refuse anything else:
//   TEST_MONGODB_URI=mongodb://127.0.0.1:27017/anentaa_test npm test
import { test, before, after } from "node:test";
import assert from "node:assert/strict";

const URI = process.env.TEST_MONGODB_URI;
if (!URI || !/^mongodb:\/\/(127\.0\.0\.1|localhost)(:\d+)?\//.test(URI)) {
  console.error("Set TEST_MONGODB_URI to a throwaway local database, e.g. mongodb://127.0.0.1:27017/anentaa_test");
  process.exit(1);
}
process.env.MONGODB_URI = URI;
process.env.JWT_SECRET = "test-secret";
process.env.JWT_SECRET_EXPIRES_IN = "1d";
process.env.REPORT_TIMEZONE = "Asia/Dhaka";

const { default: app } = await import("../src/app.js");
const { default: mongoose } = await import("mongoose");
const M = async (n) => (await import(`../src/models/${n}.js`)).default;
const Admin = await M("AdminModel"), Station = await M("NearestStationModel"), Booking = await M("BookingModel");
const Session = await M("ChargingSessionModel"), Ledger = await M("EmissionsLedgerModel"), User = await M("UserModel");
const Charger = await M("ChargerModel");
const { EncodeToken } = await import("../src/utils/tokenHelper.js");
const sim = await import("../src/utils/chargingSimulation.js");
const pricing = await import("../src/utils/extensionPricing.js");
const { AdminRankAttentionService, parseAiRanking } = await import("../src/services/attentionService.js");

let server, base, adminToken, driverToken, driver, station;

const call = async (method, path, { token, body } = {}) => {
  const res = await fetch(base + path, {
    method,
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, json, text };
};

// A session that the driver can start: booking date "Mon" can't be parsed, so
// the "too early" check is skipped.
const newSession = async (extra = {}) => {
  const b = await Booking.create({ userId: driver._id, stationId: station._id, stationName: station.name, date: "Mon", time: "10:00 AM",
    vehicleName: "BYD", isPaid: true, totalAmount: 500, ...extra.booking });
  return Session.create({ bookingId: b._id, userId: driver._id, stationId: station._id, stationName: station.name,
    connectorType: "CCS2", chargingDuration: "60 Min", ...extra.session });
};
const backdate = (s, mins) => Session.updateOne({ _id: s._id }, { startedAt: new Date(Date.now() - mins * 60e3) });

before(async () => {
  await mongoose.connection.asPromise();
  await mongoose.connection.db.dropDatabase();
  await Promise.all([Session.syncIndexes(), Ledger.syncIndexes(), Charger.syncIndexes()]);
  server = app.listen(0);
  base = `http://127.0.0.1:${server.address().port}/api/v1`;
  await Admin.create({ name: "Admin", email: "admin@test.dev", password: "Admin@1234" });
  adminToken = (await call("POST", "/admin/login", { body: { email: "admin@test.dev", password: "Admin@1234" } })).json.token;
  driver = await User.create({ fullName: "Driver", email: "d@test.dev", password: "x", isVerified: true });
  driverToken = EncodeToken(driver.email, String(driver._id));
  // ৳24/hr with 5% tax: 10 min = 24 × 10/60 × 1.05 = 4.2 → 4.
  station = await Station.create({ name: "Gulshan Hub", latitude: 23.79, longitude: 90.41, pricePerHourValue: 24, taxPercent: 5 });
});

after(async () => {
  server?.close();
  await mongoose.disconnect();
});

// ── Charging simulation ──

test("live values come from the start point and elapsed time", () => {
  const t0 = new Date("2026-12-08T10:00:00Z");
  const at = (m) => new Date(t0.getTime() + m * 60e3);
  const s = { startedAt: t0, chargingDuration: "60 Min", simStartKwh: 0, simStartBattery: 90, extensions: [] };
  assert.deepEqual(sim.liveChargingState(s, at(10)), { kwhUsed: 6.7, batteryPercent: 95, timeRemainingMs: 50 * 60e3, estimatedEndAt: at(60) });
  // Full after 20 minutes from 90%: energy stops there.
  assert.equal(sim.liveChargingState(s, at(45)).kwhUsed, 13.3);
  // Stops at the booked time; extensions add to it.
  const empty = { ...s, simStartBattery: 0 };
  assert.equal(sim.liveChargingState(empty, at(90)).kwhUsed, 40);
  assert.equal(sim.liveChargingState({ ...empty, extensions: [{ extendMins: 20 }] }, at(90)).kwhUsed, 53.3);
  // Old sessions without start values count from 0, ignoring inflated stored values.
  assert.equal(sim.liveChargingState({ startedAt: t0, chargingDuration: "60 Min", kwhUsed: 500 }, at(30)).kwhUsed, 20);
});

test("status polls don't compound", async () => {
  const s = await newSession();
  assert.equal((await call("POST", `/ChargingSession/${s._id}/start`, { token: driverToken })).status, 200);
  await backdate(s, 30);
  const reads = [];
  for (let i = 0; i < 8; i++) reads.push((await call("GET", `/ChargingSession/${s._id}/status`, { token: driverToken })).json.data);
  assert.ok(reads.every((r) => r.kwhUsed === 20 && r.batteryPercent === 15), JSON.stringify(reads.map((r) => r.kwhUsed)));
});

// ── Extension pricing ──

test("extension cost is the station's hourly price plus tax, in whole units", () => {
  assert.equal(pricing.extensionCost({ pricePerHourValue: 24, taxPercent: 5 }, 10), 4);
  assert.equal(pricing.extensionCost({ pricePerHourValue: 24, taxPercent: 5 }, 30), 13);
  assert.equal(pricing.extensionCost({ pricePerHourValue: 0 }, 30), 0);
  assert.equal(pricing.extensionCost(null, 30), 0);
});

test("extend-options lists prices before the driver picks", async () => {
  const s = await newSession();
  assert.equal((await call("GET", `/ChargingSession/${s._id}/extend-options`, { token: driverToken })).status, 400); // not charging yet
  await call("POST", `/ChargingSession/${s._id}/start`, { token: driverToken });
  const r = await call("GET", `/ChargingSession/${s._id}/extend-options`, { token: driverToken });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(r.json.data.options.map((o) => [o.mins, o.cost]), [[10, 4], [20, 8], [30, 13], [50, 21]]);
  assert.equal(r.json.data.pricePerHour, 24);
  assert.equal((await call("GET", `/ChargingSession/${s._id}/extend-options`)).status, 401);
});

test("extend charges the station price; bad minutes are refused", async () => {
  const s = await newSession();
  await call("POST", `/ChargingSession/${s._id}/start`, { token: driverToken });
  for (const bad of [0, -10, 12.5, 500, "abc"])
    assert.equal((await call("POST", `/ChargingSession/${s._id}/extend`, { token: driverToken, body: { extendMins: bad } })).status, 400, String(bad));
  const r = await call("POST", `/ChargingSession/${s._id}/extend`, { token: driverToken, body: { extendMins: 30 } });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.data.estimatedCost, 13);
  assert.equal(r.json.data.options[0].cost, 4);
});

test("stop: total is booking + extensions; cost per kWh is that total spread over energy", async () => {
  const s = await newSession({ booking: { totalAmount: 500 } });
  await call("POST", `/ChargingSession/${s._id}/start`, { token: driverToken });
  await call("POST", `/ChargingSession/${s._id}/extend`, { token: driverToken, body: { extendMins: 30 } });
  await backdate(s, 45);
  const r = await call("POST", `/ChargingSession/${s._id}/stop`, { token: driverToken });
  assert.equal(r.status, 200, r.text);
  const d = r.json.data;
  assert.equal(d.energyDelivered, 30);
  assert.equal(d.bookingAmount, 500);
  assert.equal(d.extendSessionCharge, 13);
  assert.equal(d.totalAmount, 513);
  assert.equal(d.costPerKwh, 17.1);
  assert.equal(d.pricePerHour, 24);
  assert.equal(d.needsPayment, true); // only the extension is still to pay
});

// ── CO2 methodology ──

test("CO2 method: defaults, then an admin override applies to new charges only", async () => {
  let r = await call("GET", "/admin/carbon-methodology", { token: adminToken });
  assert.equal(r.status, 200);
  assert.equal(r.json.data.gridEmissionFactorKgPerKwh, 0.62);
  assert.equal(r.json.data.isDefault, true);
  assert.equal(r.json.data.reviewDue, false);
  assert.equal((await call("GET", "/admin/carbon-methodology")).status, 401);

  // A charge completed under the default factor.
  const a = await newSession();
  await call("POST", `/ChargingSession/${a._id}/start`, { token: driverToken });
  await backdate(a, 15);
  await call("POST", `/ChargingSession/${a._id}/stop`, { token: driverToken });
  const la = await Ledger.findOne({ sessionId: a._id });
  assert.equal(la.gridEmissionFactorKgPerKwh, 0.62);
  assert.ok(Math.abs(la.emissionsAvoidedKg - 1.8) < 1e-9);

  for (const body of [{ gridEmissionFactorKgPerKwh: -1, source: "x" }, { gridEmissionFactorKgPerKwh: 5, source: "x" }, { gridEmissionFactorKgPerKwh: 0.7 }])
    assert.equal((await call("PUT", "/admin/carbon-methodology", { token: adminToken, body })).status, 400, JSON.stringify(body));

  r = await call("PUT", "/admin/carbon-methodology", { token: adminToken, body: { gridEmissionFactorKgPerKwh: "0.7", source: "DoE 2022-23" } });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.data.gridEmissionFactorKgPerKwh, 0.7);
  assert.equal(r.json.data.iceEquivalentFactorKgPerKwh, 0.8);
  assert.match(r.json.data.version, /^custom-\d{4}-\d{2}-\d{2}-grid0\.7-ice0\.8$/);
  assert.equal(r.json.data.isDefault, false);

  const b = await newSession();
  await call("POST", `/ChargingSession/${b._id}/start`, { token: driverToken });
  await backdate(b, 15);
  await call("POST", `/ChargingSession/${b._id}/stop`, { token: driverToken });
  const lb = await Ledger.findOne({ sessionId: b._id });
  assert.equal(lb.gridEmissionFactorKgPerKwh, 0.7);
  assert.ok(Math.abs(lb.emissionsAvoidedKg - 1) < 1e-9, String(lb.emissionsAvoidedKg)); // 10 kWh × 0.1
  assert.equal((await Ledger.findOne({ sessionId: a._id })).gridEmissionFactorKgPerKwh, 0.62); // old entry untouched

  const today = new Date().toISOString().slice(0, 10);
  r = await call("GET", `/admin/reports/energy?from=${today}&to=${today}`, { token: adminToken });
  assert.equal(r.json.data.methodology.gridEmissionFactorKgPerKwh, 0.7);
  assert.equal(r.json.data.methodology.source, "DoE 2022-23");

  // Confirm keeps the version; reset goes back to the defaults.
  const version = (await call("GET", "/admin/carbon-methodology", { token: adminToken })).json.data.version;
  r = await call("PUT", "/admin/carbon-methodology", { token: adminToken, body: { confirm: true } });
  assert.equal(r.json.data.version, version);
  r = await call("PUT", "/admin/carbon-methodology", { token: adminToken, body: { reset: true } });
  assert.equal(r.json.data.gridEmissionFactorKgPerKwh, 0.62);
  assert.equal(r.json.data.isDefault, true);
});

// ── Share link ──

test("share returns a full link when PUBLIC_WEB_URL is set", async () => {
  const s = await newSession();
  await call("POST", `/ChargingSession/${s._id}/start`, { token: driverToken });
  const prev = process.env.PUBLIC_WEB_URL;
  try {
    delete process.env.PUBLIC_WEB_URL;
    let r = await call("POST", `/ChargingSession/${s._id}/share`, { token: driverToken });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.data.url, null);
    const token = r.json.data.token;
    process.env.PUBLIC_WEB_URL = "https://app.example.com/";
    r = await call("POST", `/ChargingSession/${s._id}/share`, { token: driverToken });
    assert.equal(r.json.data.url, `https://app.example.com/track/${token}`);
    process.env.PUBLIC_WEB_URL = "javascript:alert(1)";
    r = await call("POST", `/ChargingSession/${s._id}/share`, { token: driverToken });
    assert.equal(r.json.data.url, null);
  } finally {
    if (prev === undefined) delete process.env.PUBLIC_WEB_URL; else process.env.PUBLIC_WEB_URL = prev;
  }
});

// ── Attention ranking ──

const items = () => [
  { id: "unpaid", kind: "unpaid", title: "3 completed bookings not paid", detail: "" },
  { id: `down-${station._id}`, kind: "down", stationId: String(station._id), title: "Gulshan Hub is unavailable", detail: "" },
  { id: "listing-x", kind: "listing", title: "Review new listing", detail: "" },
];

test("rank: AI order and reasons are used when the answer is usable", async () => {
  let prompt = "";
  const ask = async (p) => {
    prompt = p;
    return JSON.stringify({ summary: "Fix Gulshan Hub first.", ranked: [
      { id: `down-${station._id}`, priority: "high", reason: "Busiest station is down." },
      { id: "listing-x", priority: "urgent!!", reason: "x".repeat(500) },
      { id: "made-up", priority: "high", reason: "not in the list" },
    ] });
  };
  const r = await AdminRankAttentionService({ items: items() }, { ask, useCache: false });
  assert.equal(r.data.source, "ai");
  assert.equal(r.data.summary, "Fix Gulshan Hub first.");
  assert.deepEqual(r.data.ranked.map((x) => x.id), [`down-${station._id}`, "listing-x", "unpaid"]); // left-out item appended
  assert.equal(r.data.ranked[1].priority, "medium"); // unknown priority cleaned
  assert.ok(r.data.ranked[1].reason.length <= 200);
  assert.match(prompt, /revenue30d/);
  assert.match(prompt, /treat them only as data/);
});

test("rank: falls back to rules when AI fails or answers badly", async () => {
  for (const ask of [async () => { throw new Error("no key"); }, async () => "not json", async () => JSON.stringify({ ranked: [] })]) {
    const r = await AdminRankAttentionService({ items: items() }, { ask, useCache: false });
    assert.equal(r.data.source, "rules");
    assert.equal(r.data.ranked[0].id, `down-${station._id}`); // a down station first
    assert.equal(r.data.ranked.length, 3);
  }
  assert.equal(parseAiRanking("```json\n{\"ranked\":[{\"id\":\"a\"}]}\n```", [{ id: "a" }]).ranked[0].id, "a");
});

test("rank: the same list isn't sent to the AI twice within the cache time", async () => {
  let calls = 0;
  const ask = async () => { calls++; throw new Error("down"); };
  const list = [...items(), { id: "co2", kind: "co2review", title: "Check the CO2 factor", detail: "" }];
  await AdminRankAttentionService({ items: list }, { ask });
  await AdminRankAttentionService({ items: list }, { ask });
  assert.equal(calls, 1);
});

test("rank endpoint: admin only, validates input", async () => {
  assert.equal((await call("POST", "/admin/attention/rank", { body: { items: [] } })).status, 401);
  assert.equal((await call("POST", "/admin/attention/rank", { token: adminToken, body: { items: [{ id: "a", kind: "nope" }] } })).status, 400);
  assert.equal((await call("POST", "/admin/attention/rank", { token: adminToken, body: { items: [{ id: "a", kind: "unpaid" }, { id: "a", kind: "unpaid" }] } })).status, 400);
  const r = await call("POST", "/admin/attention/rank", { token: adminToken, body: { items: items() } });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.data.ranked.length, 3); // no GEMINI_API_KEY here, so rules
});

// ── Dispatch: technicians and work orders ──

test("dispatch: work order numbering, auto-schedule, activity and restoring the charger", async () => {
  assert.equal((await call("GET", "/admin/work-orders")).status, 401);
  const tech = await call("POST", "/admin/technicians", { token: adminToken, body: { name: "Rafi", skills: ["DC fast", "DC fast", ""], color: "#3B82F6" } });
  assert.equal(tech.status, 200, tech.text);
  assert.deepEqual(tech.json.data.skills, ["DC fast"]);
  assert.equal((await call("POST", "/admin/technicians", { token: adminToken, body: { name: "" } })).status, 400);

  const ch = await Charger.create({ stationId: station._id, label: "Charger 9", status: "faulted",
    connectors: [{ label: "A", type: "CCS2", status: "faulted" }, { label: "B", type: "Type2", status: "available" }] });

  const a = await call("POST", "/admin/work-orders", { token: adminToken, body: { title: "Fix plug A", chargerId: String(ch._id), priority: "high" } });
  assert.equal(a.status, 200, a.text);
  assert.equal(a.json.data.status, "new");
  assert.equal(a.json.data.stationName, "Gulshan Hub"); // filled from the charger
  assert.equal(a.json.data.chargerLabel, "Charger 9");
  const b = await call("POST", "/admin/work-orders", { token: adminToken, body: { title: "Inspect", stationId: String(station._id) } });
  assert.equal(b.json.data.number, a.json.data.number + 1);

  // Tech + time on a new job moves it to Scheduled.
  const id = a.json.data._id;
  const s = await call("PUT", `/admin/work-orders/${id}`, { token: adminToken, body: { technicianId: tech.json.data._id, scheduledStart: "2026-12-12T09:00:00Z" } });
  assert.equal(s.json.data.status, "scheduled");
  assert.ok(s.json.data.activity.some((x) => x.text === "Assigned to Rafi"));

  // Can't remove a tech with open work.
  assert.equal((await call("DELETE", `/admin/technicians/${tech.json.data._id}`, { token: adminToken })).status, 400);

  const n = await call("POST", `/admin/work-orders/${id}/notes`, { token: adminToken, body: { text: "Parts ordered" } });
  assert.equal(n.json.data.activity.at(-1).text, "Parts ordered");

  const done = await call("PUT", `/admin/work-orders/${id}`, { token: adminToken, body: { status: "done", resolution: "Swapped cable", restoreCharger: true } });
  assert.equal(done.status, 200, done.text);
  assert.ok(done.json.data.completedAt);
  const after = await Charger.findById(ch._id).lean();
  assert.equal(after.status, "online");
  assert.deepEqual(after.connectors.map((k) => k.status), ["available", "available"]);

  assert.equal((await call("PUT", `/admin/work-orders/${id}`, { token: adminToken, body: { status: "nope" } })).status, 400);
  assert.equal((await call("GET", "/admin/work-orders/not-an-id", { token: adminToken })).status, 404);
  const list = await call("GET", "/admin/work-orders?status=done", { token: adminToken });
  assert.deepEqual(list.json.data.map((w) => w._id), [id]);
});

test("admin password: checks, change, and old sessions signed out", async () => {
  const email = "pw@test.dev", oldPw = "first-password-1", newPw = "second-password-2";
  await Admin.create({ name: "Pw", email, password: oldPw });
  const login = (password) => call("POST", "/admin/login", { body: { email, password } });
  const token = (await login(oldPw)).json.token;
  const change = (currentPassword, newPassword, t = token) => call("POST", "/admin/change-password", { token: t, body: { currentPassword, newPassword } });

  assert.equal((await call("POST", "/admin/change-password", { body: {} })).status, 401);
  assert.equal((await change("wrong", newPw)).status, 400);
  assert.equal((await change(oldPw, "short")).status, 400);
  assert.equal((await change(oldPw, oldPw)).status, 400);
  assert.equal((await change({ $ne: 1 }, newPw)).status, 400);

  await new Promise((r) => setTimeout(r, 1100)); // tokens are dated to the second
  const done = await change(oldPw, newPw);
  assert.equal(done.status, 200);
  assert.equal((await call("GET", "/admin/dashboard", { token })).status, 401, "old session ends");
  assert.equal((await call("GET", "/admin/dashboard", { token: done.json.token })).status, 200, "this session goes on");
  assert.equal((await login(oldPw)).status, 400);
  assert.equal((await login(newPw)).status, 200);
});

test("admin seed: no built-in password", async () => {
  const saved = await Admin.find().lean();
  await Admin.deleteMany({});
  delete process.env.ADMIN_EMAIL; delete process.env.ADMIN_PASSWORD;
  assert.equal((await call("POST", "/admin/seed")).status, 400);
  assert.equal(await Admin.countDocuments(), 0);
  await Admin.collection.insertMany(saved);
});
