// Pure checks for the dispatch field rules. No database needed:
//   node --test test/dispatch.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { sanitizeTechnician, sanitizeWorkOrder } from "../src/services/dispatchService.js";

test("technician: name required, skills de-duplicated, colour checked", () => {
  assert.ok(sanitizeTechnician({}).error);
  assert.deepEqual(sanitizeTechnician({ name: " Rafi ", skills: ["AC", "AC", " "] }).data, { name: "Rafi", skills: ["AC"] });
  assert.ok(sanitizeTechnician({ name: "x", color: "red" }).error);
  assert.deepEqual(sanitizeTechnician({ active: 0 }, true).data, { active: false });
});

test("work order: enums, ids, dates and duration are validated", () => {
  assert.ok(sanitizeWorkOrder({}).error);
  assert.ok(sanitizeWorkOrder({ title: "x", priority: "urgent" }).error);
  assert.ok(sanitizeWorkOrder({ title: "x", stationId: "abc" }).error);
  assert.ok(sanitizeWorkOrder({ title: "x", scheduledStart: "not a date" }).error);
  assert.ok(sanitizeWorkOrder({ title: "x", durationMins: 5 }).error);
  const ok = sanitizeWorkOrder({ technicianId: "", scheduledStart: null, checklist: [{ text: "Check RCD" }, { text: "" }] }, true).data;
  assert.equal(ok.technicianId, null);
  assert.equal(ok.scheduledStart, null);
  assert.deepEqual(ok.checklist, [{ text: "Check RCD", done: false }]);
});
