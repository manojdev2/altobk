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
