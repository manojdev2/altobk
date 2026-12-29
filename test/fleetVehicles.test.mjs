// Fleet vehicles API, against a throwaway local database:
//   TEST_MONGODB_URI=mongodb://127.0.0.1:27017/anentaa_test node --test test/fleetVehicles.test.mjs
import { test, before, after } from "node:test";
import assert from "node:assert/strict";

const URI = process.env.TEST_MONGODB_URI;
if (!URI || !/^mongodb:\/\/(127\.0\.0\.1|localhost)(:\d+)?\//.test(URI)) {
  console.error("Set TEST_MONGODB_URI to a throwaway local database, e.g. mongodb://127.0.0.1:27017/anentaa_test");
  process.exit(1);
}
process.env.MONGODB_URI = URI.replace(/\/([^/?]+)(\?|$)/, "/$1_fleet$2"); // own DB, so it never races api.test.mjs
process.env.JWT_SECRET = "test-secret";
process.env.JWT_SECRET_EXPIRES_IN = "1d";
process.env.REPORT_TIMEZONE = "Asia/Dhaka";

const { default: app } = await import("../src/app.js");
const { default: mongoose } = await import("mongoose");
const M = async (n) => (await import(`../src/models/${n}.js`)).default;
const Admin = await M("AdminModel"), User = await M("UserModel"), Fleet = await M("FleetModel");
const Station = await M("NearestStationModel"), Booking = await M("BookingModel");
const { generateSlotsArray } = await import("../src/utils/stationHelpers.js");
const { EncodeToken } = await import("../src/utils/tokenHelper.js");

let server, base, adminToken;
let owner, ownerToken, member, memberToken, outsider, outsiderToken, fleet;
let otherOwnerToken;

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
const user = async (name) => {
  const u = await User.create({ fullName: name, email: `${name.toLowerCase()}@test.dev`, password: "x", isVerified: true });
  return [u, EncodeToken(u.email, String(u._id))];
};
const list = async (token = ownerToken) => (await call("GET", "/Fleets/vehicles", { token })).json?.data;

before(async () => {
  await mongoose.connection.asPromise();
  await mongoose.connection.db.dropDatabase();
  server = app.listen(0);
  base = `http://127.0.0.1:${server.address().port}/api/v1`;
  await Admin.create({ name: "Admin", email: "admin@test.dev", password: "Admin@1234" });
  adminToken = (await call("POST", "/admin/login", { body: { email: "admin@test.dev", password: "Admin@1234" } })).json.token;

  [owner, ownerToken] = await user("Owner");
  [member, memberToken] = await user("Member");
  [outsider, outsiderToken] = await user("Outsider");
  fleet = await Fleet.create({ name: "Green Vans", ownerId: owner._id, inviteCode: "ABC123" });
  await User.updateMany({ _id: { $in: [owner._id, member._id] } }, { fleetId: fleet._id });

  const [other, otherToken] = await user("OtherOwner");
  const otherFleet = await Fleet.create({ name: "Other", ownerId: other._id, inviteCode: "XYZ789" });
  await User.updateOne({ _id: other._id }, { fleetId: otherFleet._id });
  otherOwnerToken = otherToken;
});

after(async () => {
  server?.close();
  await mongoose.disconnect();
});

// ── Task 2: roster ──

test("roster: owner only", async () => {
  assert.equal((await call("GET", "/Fleets/vehicles")).status, 401);
  assert.equal((await call("GET", "/Fleets/vehicles", { token: memberToken })).status, 400);
  assert.equal((await call("GET", "/Fleets/vehicles", { token: outsiderToken })).status, 400);
});

test("roster: add, validate, assign drivers, archive", async () => {
  const a = await call("POST", "/Fleets/vehicles", { token: ownerToken, body: { code: "EV-01", make: "BYD", model: "e6", batteryKwh: 71.7 } });
  assert.equal(a.status, 200, a.text);
  const v = (await list()).find((x) => x.code === "EV-01");
  assert.equal(v.health.score, 100);
  assert.equal(v.charge.percent, null);
  assert.equal(v.state, "available");

  assert.equal((await call("POST", "/Fleets/vehicles", { token: ownerToken, body: { code: "ev-01" } })).status, 400); // duplicate, any case
  assert.equal((await call("POST", "/Fleets/vehicles", { token: ownerToken, body: { code: "EV-09", batteryKwh: 0 } })).status, 400);

  // Assign the member to EV-01, then to EV-02: EV-01 is freed and its log closed.
  const id1 = a.json.data._id;
  const s1 = await call("PUT", `/Fleets/vehicles/${id1}`, { token: ownerToken, body: { driverUserId: String(member._id) } });
  assert.equal(s1.status, 200, s1.text);
  assert.equal(s1.json.data.assignments.length, 1);
  assert.equal(s1.json.data.driverName, "Member");
  const b = await call("POST", "/Fleets/vehicles", { token: ownerToken, body: { code: "EV-02", driverUserId: String(member._id) } });
  assert.equal(b.status, 200, b.text);
  const after1 = (await list()).find((x) => x._id === id1);
  assert.equal(after1.driverUserId, null);
  assert.ok(after1.assignments[0].to, "EV-01's assignment is closed");

  // Only fleet members can drive.
  assert.equal((await call("PUT", `/Fleets/vehicles/${id1}`, { token: ownerToken, body: { driverUserId: String(outsider._id) } })).status, 400);
  // No reaching into another fleet's vehicles.
  assert.equal((await call("PUT", `/Fleets/vehicles/${id1}`, { token: otherOwnerToken, body: { plate: "X" } })).status, 404);
  assert.equal((await call("PUT", "/Fleets/vehicles/not-an-id", { token: ownerToken, body: { plate: "X" } })).status, 404);

  // Archive: gone from the list, code free again, driver unassigned.
  const id2 = b.json.data._id;
  assert.equal((await call("DELETE", `/Fleets/vehicles/${id2}`, { token: ownerToken })).status, 200);
  assert.ok(!(await list()).some((x) => x._id === id2));
  assert.equal((await call("POST", "/Fleets/vehicles", { token: ownerToken, body: { code: "EV-02" } })).status, 200);
});

// ── Task 3: detail, log entries, driver ──

test("driver: sees only their vehicle, reports charge (0 is real), defects and odometer", async () => {
  const [solo, soloToken] = await user("Solo");
  await User.updateOne({ _id: solo._id }, { fleetId: fleet._id });
  assert.equal((await call("GET", "/Fleets/my-vehicle", { token: soloToken })).json.data, null);
  assert.equal((await call("POST", "/Fleets/my-vehicle/charge", { token: soloToken, body: { percent: 50 } })).status, 400);

  const v = (await call("POST", "/Fleets/vehicles", { token: ownerToken, body: { code: "EV-10", driverUserId: String(solo._id), odometerKm: 1000 } })).json.data;
  const mine = await call("GET", "/Fleets/my-vehicle", { token: soloToken });
  assert.equal(mine.json.data.code, "EV-10");

  const c = await call("POST", "/Fleets/my-vehicle/charge", { token: soloToken, body: { percent: 0 } });
  assert.equal(c.status, 200, c.text);
  assert.equal(c.json.data.charge.percent, 0);
  assert.equal(c.json.data.charge.source, "driver");
  assert.equal(c.json.data.alerts[0].kind, "low_charge");
  assert.equal((await call("POST", "/Fleets/my-vehicle/charge", { token: soloToken, body: { percent: 101 } })).status, 400);
  assert.equal((await call("POST", "/Fleets/my-vehicle/charge", { token: soloToken, body: { percent: -1 } })).status, 400);
  assert.equal((await call("POST", "/Fleets/my-vehicle/charge", { token: soloToken, body: { percent: 50.5 } })).status, 400);
  for (const percent of ["", " ", null, true])
    assert.equal((await call("POST", "/Fleets/my-vehicle/charge", { token: soloToken, body: { percent } })).status, 400, `percent ${JSON.stringify(percent)}`);
  for (const km of ["", " ", null, true])
    assert.equal((await call("POST", "/Fleets/my-vehicle/odometer", { token: soloToken, body: { km } })).status, 400, `km ${JSON.stringify(km)}`);

  assert.equal((await call("POST", "/Fleets/my-vehicle/odometer", { token: soloToken, body: { km: 900 } })).status, 400);
  assert.equal((await call("POST", "/Fleets/my-vehicle/odometer", { token: soloToken, body: { km: 1200 } })).json.data.odometerKm, 1200);

  const d = await call("POST", "/Fleets/my-vehicle/defects", { token: soloToken, body: { part: "Brakes", note: "Squeal", severity: "high" } });
  assert.equal(d.status, 200, d.text);
  const detail = (await call("GET", `/Fleets/vehicles/${v._id}`, { token: ownerToken })).json.data;
  assert.equal(detail.health.score, 70);
  assert.ok(detail.alerts.some((a) => a.kind === "defect"));
  assert.equal(String(detail.defects[0].reportedBy), String(solo._id));

  const defectId = detail.defects[0]._id;
  const r = await call("PUT", `/Fleets/vehicles/${v._id}/defects/${defectId}`, { token: ownerToken, body: { resolved: true } });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.data.health.score, 100);
  assert.equal((await call("PUT", `/Fleets/vehicles/${v._id}/defects/nope`, { token: ownerToken, body: { resolved: true } })).status, 404);

  // Members can't open the owner's detail view.
  assert.equal((await call("GET", `/Fleets/vehicles/${v._id}`, { token: soloToken })).status, 400);
});

test("owner: maintenance log, owner readings, detail lists the vehicle's bookings and drivers", async () => {
  const v = (await call("POST", "/Fleets/vehicles", { token: ownerToken, body: { code: "EV-20" } })).json.data;
  const m = await call("POST", `/Fleets/vehicles/${v._id}/maintenance`, { token: ownerToken, body: { kind: "tyres", note: "Rotated", cost: 1200, odometerKm: 5000 } });
  assert.equal(m.status, 200, m.text);
  assert.equal(m.json.data.maintenance[0].kind, "tyres");
  assert.equal((await call("POST", `/Fleets/vehicles/${v._id}/maintenance`, { token: ownerToken, body: { kind: "paint" } })).status, 400);
  const o = await call("POST", `/Fleets/vehicles/${v._id}/charge`, { token: ownerToken, body: { percent: 80 } });
  assert.equal(o.json.data.charge.source, "owner");

  // Member drives EV-20 and books: the booking is tagged with the vehicle.
  await call("PUT", `/Fleets/vehicles/${v._id}`, { token: ownerToken, body: { driverUserId: String(member._id) } });
  const station = await Station.create({ name: "Depot Hub", latitude: 23.8, longitude: 90.4, pricePerHourValue: 20, slots: [{ startTime: "10:00 AM", endTime: "11:00 AM" }] });
  const b = await call("POST", "/Bookings", { token: memberToken, body: { stationId: String(station._id), date: "20 Dec, Sun", slotStart: "10:00 AM", slotEnd: "11:00 AM" } });
  assert.ok([200, 201].includes(b.status), b.text);
  const tagged = await Booking.findOne({ userId: member._id }).lean();
  assert.equal(String(tagged.fleetVehicleId), String(v._id));

  // A driver with no vehicle books exactly as before.
  await call("POST", "/Bookings", { token: outsiderToken, body: { stationId: String(station._id), date: "21 Dec, Mon", slotStart: "10:00 AM", slotEnd: "11:00 AM" } });
  const plain = await Booking.findOne({ userId: outsider._id }).lean();
  assert.ok(plain, "outsider booking saved");
  assert.equal(plain.fleetVehicleId, undefined);

  const detail = (await call("GET", `/Fleets/vehicles/${v._id}`, { token: ownerToken })).json.data;
  assert.equal(detail.bookings.length, 1);
  assert.equal(detail.bookings[0].stationName, "Depot Hub");
  assert.equal(detail.drivers[0].name, "Member");

  // The driver's view hides costs.
  const mine = (await call("GET", "/Fleets/my-vehicle", { token: memberToken })).json.data;
  assert.equal(mine.code, "EV-20");
  assert.equal(mine.maintenance[0].cost, undefined);
  assert.equal(mine.bookings.length, 1);
  assert.equal(mine.bookings[0].totalAmount, undefined);
  assert.equal(mine.bookings[0].isPaid, undefined);
});

test("depot plan bookings carry the driver's vehicle", async () => {
  const v = (await call("POST", "/Fleets/vehicles", { token: ownerToken, body: { code: "EV-30", driverUserId: String(member._id) } })).json.data;
  const station = await Station.create({ name: "Night Depot", latitude: 23.8, longitude: 90.4, pricePerHourValue: 20, taxPercent: 10, slots: [{ startTime: "11:00 PM", endTime: "11:30 PM" }] });
  const r = await call("POST", "/Fleets/depot-schedule/approve", { token: ownerToken, body: { assigned: [{
    userId: String(member._id), stationId: String(station._id), date: "22 Dec, Tue",
    slots: [{ startTime: "11:00 PM", endTime: "11:30 PM" }], amountEstimation: 100, tax: 5,
    vehicleName: "Van", vehiclePlate: "P", vehicleImage: "", connectorType: "CCS2",
  }] } });
  assert.equal(r.status, 200, r.text);
  const booking = await Booking.findOne({ userId: member._id, stationName: "Night Depot" }).lean();
  assert.ok(booking, "depot booking saved");
  assert.equal(String(booking.fleetVehicleId), String(v._id));
  assert.equal(booking.totalAmount, 11, "priced from the station, not from what the browser sent");

  // The same plan again: that slot is gone now, so it isn't booked twice.
  const again = await call("POST", "/Fleets/depot-schedule/approve", { token: ownerToken, body: { assigned: [{
    userId: String(member._id), stationId: String(station._id), date: "22 Dec, Tue", slots: [{ startTime: "11:00 PM", endTime: "11:30 PM" }],
  }] } });
  assert.equal(again.json.data.scheduled.length, 0);
  assert.match(again.json.data.unscheduled[0].reason, /booked that time/);
  assert.equal(await Booking.countDocuments({ stationName: "Night Depot" }), 1);
  // Hand the member back to EV-20 for the tests that follow.
  const ev20 = (await list()).find((x) => x.code === "EV-20");
  await call("PUT", `/Fleets/vehicles/${ev20._id}`, { token: ownerToken, body: { driverUserId: String(member._id) } });
});

test("charging plan: owner only, uses the van's own reading, skips closed stations and existing bookings", async () => {
  await Station.deleteMany({});
  const allDay = generateSlotsArray(0, 23, 30);
  await Station.create({ name: "Shut", latitude: 23.8, longitude: 90.4, pricePerHourValue: 1, status: "Unavailable", slots: allDay });
  await Station.create({ name: "Open", latitude: 23.8, longitude: 90.4, pricePerHourValue: 100, slots: allDay });
  const ev20 = (await list()).find((x) => x.code === "EV-20");
  await call("PUT", `/Fleets/vehicles/${ev20._id}`, { token: ownerToken, body: { status: "active", driverUserId: String(member._id) } });
  await call("POST", `/Fleets/vehicles/${ev20._id}/charge`, { token: ownerToken, body: { percent: 35 } });
  assert.equal((await call("POST", "/Fleets/depot-schedule/recommend", { token: memberToken, body: {} })).status, 400);

  const body = { currentBatteryPercent: 20, targetBatteryPercent: 80, memberUserIds: [String(owner._id), String(member._id)] };
  const plan = (await call("POST", "/Fleets/depot-schedule/recommend", { token: ownerToken, body })).json.data;
  assert.equal(plan.optimizer.engine, "cp-sat");
  assert.equal(plan.optimizer.proven, true);
  assert.equal(plan.assigned.length, 1);
  const [a] = plan.assigned;
  assert.equal(a.userId, String(member._id));
  assert.equal(a.stationName, "Open");
  assert.equal(a.achievedPercent, 80);
  assert.match(plan.unassigned.find((u) => u.userId === String(owner._id)).reason, /No vehicle on file/);

  const done = await call("POST", "/Fleets/depot-schedule/approve", { token: ownerToken, body: { assigned: plan.assigned } });
  assert.equal(done.json.data.scheduled.length, 1);
  assert.equal(await Booking.countDocuments({ stationName: "Open", date: a.date }), a.slots.length);

  const next = (await call("POST", "/Fleets/depot-schedule/recommend", { token: ownerToken, body })).json.data;
  assert.equal(next.assigned.length, 0);
  assert.match(next.unassigned.find((u) => u.userId === String(member._id)).reason, /Already has a charge booked/);
});

test("technician day plan: admin only, checks the hours, saves nothing", async () => {
  const hours = { from: new Date(Date.now() + 3600e3).toISOString(), to: new Date(Date.now() + 9 * 3600e3).toISOString() };
  assert.equal((await call("POST", "/admin/work-orders/plan", { token: ownerToken, body: hours })).status, 401);
  assert.equal((await call("POST", "/admin/work-orders/plan", { token: adminToken, body: {} })).status, 400);
  const tech = (await call("POST", "/admin/technicians", { token: adminToken, body: { name: "Kabir" } })).json.data;
  const job = (await call("POST", "/admin/work-orders", { token: adminToken, body: { title: "Fix screen" } })).json.data;
  const r = await call("POST", "/admin/work-orders/plan", { token: adminToken, body: hours });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(r.json.data.jobs.map((j) => [j.orderId, j.techId]), [[job._id, tech._id]]);
  assert.equal((await call("GET", `/admin/work-orders/${job._id}`, { token: adminToken })).json.data.technicianId, null);
});

// ── Task 4: admin overview and dashboard summary ──

test("admin: fleets list and detail, admin only", async () => {
  assert.equal((await call("GET", "/admin/fleets")).status, 401);
  assert.equal((await call("GET", `/admin/fleets/${fleet._id}`)).status, 401);
  assert.equal((await call("GET", "/admin/fleets", { token: ownerToken })).status, 401);

  const rows = (await call("GET", "/admin/fleets", { token: adminToken })).json.data;
  const row = rows.find((r) => r._id === String(fleet._id));
  const live = (await list()).length;
  assert.equal(row.name, "Green Vans");
  assert.equal(row.ownerName, "Owner");
  assert.equal(row.vehicleCount, live);
  assert.equal(typeof row.needsAction, "number");
  const empty = rows.find((r) => r.name === "Other");
  assert.equal(empty.vehicleCount, 0);
  assert.equal(empty.avgHealth, null);

  const d = await call("GET", `/admin/fleets/${fleet._id}`, { token: adminToken });
  assert.equal(d.status, 200, d.text);
  assert.equal(d.json.data.fleet.name, "Green Vans");
  assert.equal(d.json.data.vehicles.length, live);
  const m = d.json.data.members.find((x) => x.fullName === "Member");
  assert.equal(m.vehicleCode, "EV-20");
  assert.equal((await call("GET", "/admin/fleets/not-an-id", { token: adminToken })).status, 404);
});

test("dashboard keeps its keys and gains a vehicle summary", async () => {
  const d = await call("GET", "/Fleets/dashboard", { token: ownerToken });
  assert.equal(d.status, 200, d.text);
  for (const k of ["fleetName", "inviteCode", "memberCount", "totals", "members", "stationsUsed", "sla"]) assert.ok(k in d.json.data, k);
  const v = d.json.data.vehicles;
  assert.equal(v.total, (await list()).length);
  for (const k of ["charging", "inWorkshop", "lowCharge", "avgHealth"]) assert.ok(k in v, k);
});
