import mongoose from "mongoose";
import TechnicianModel from "../models/TechnicianModel.js";
import WorkOrderModel, { WORK_ORDER_PRIORITIES, WORK_ORDER_STATUSES, WORK_ORDER_TYPES } from "../models/WorkOrderModel.js";
import NearestStationModel from "../models/NearestStationModel.js";
import ChargerModel from "../models/ChargerModel.js";
import { planJobs } from "../utils/jobPlan.js";

// Same result envelope as the other ops services: { status, code?, message, data? }.
const ok = (data, message = "OK") => ({ status: "Success", message, data });
const bad = (message) => ({ status: "fail", code: 400, message });
const notFound = (message) => ({ status: "fail", code: 404, message });

const STATUS_LABEL = {
  new: "New", scheduled: "Scheduled", en_route: "En route", on_site: "On site", done: "Done", cancelled: "Cancelled",
};
const HEX = /^#[0-9a-fA-F]{6}$/;
const str = (v, max = 500) => String(v ?? "").trim().slice(0, max);

// ─── Technicians ───

/** Picks the editable technician fields off a body. Pure, for tests. */
export const sanitizeTechnician = (body = {}, partial = false) => {
  const out = {};
  if (body.name !== undefined || !partial) {
    const name = str(body.name, 80);
    if (!name) return { error: "A technician needs a name." };
    out.name = name;
  }
  if (body.phone !== undefined) out.phone = str(body.phone, 40);
  if (body.email !== undefined) out.email = str(body.email, 120).toLowerCase();
  if (body.zone !== undefined) out.zone = str(body.zone, 80);
  if (body.skills !== undefined) {
    if (!Array.isArray(body.skills)) return { error: "skills must be a list." };
    out.skills = [...new Set(body.skills.map((s) => str(s, 40)).filter(Boolean))].slice(0, 12);
  }
  if (body.color !== undefined) {
    if (!HEX.test(String(body.color))) return { error: "color must look like #10B981." };
    out.color = body.color;
  }
  if (body.active !== undefined) out.active = Boolean(body.active);
  return { data: out };
};

export const GetTechniciansService = async () =>
  ok(await TechnicianModel.find().sort({ active: -1, name: 1 }).lean());

export const CreateTechnicianService = async (body) => {
  const t = sanitizeTechnician(body);
  if (t.error) return bad(t.error);
  return ok(await TechnicianModel.create(t.data), "Technician added.");
};

export const UpdateTechnicianService = async (id, body) => {
  if (!mongoose.isValidObjectId(id)) return notFound("Technician not found.");
  const t = sanitizeTechnician(body, true);
  if (t.error) return bad(t.error);
  const doc = await TechnicianModel.findByIdAndUpdate(id, t.data, { returnDocument: "after", runValidators: true }).lean();
  return doc ? ok(doc, "Technician saved.") : notFound("Technician not found.");
};

export const DeleteTechnicianService = async (id) => {
  if (!mongoose.isValidObjectId(id)) return notFound("Technician not found.");
  const open = await WorkOrderModel.countDocuments({ technicianId: id, status: { $nin: ["done", "cancelled"] } });
  if (open) return bad(`Reassign their ${open} open work order${open === 1 ? "" : "s"} first, or mark them inactive.`);
  const doc = await TechnicianModel.findByIdAndDelete(id);
  return doc ? ok(null, "Technician removed.") : notFound("Technician not found.");
};

// ─── Work orders ───

const sanitizeChecklist = (list) => {
  if (!Array.isArray(list)) return { error: "checklist must be a list." };
  const out = [];
  for (const raw of list.slice(0, 30)) {
    const text = str(raw?.text, 200);
    if (!text) continue;
    const item = { text, done: Boolean(raw?.done) };
    if (raw?._id && mongoose.isValidObjectId(raw._id)) item._id = raw._id;
    out.push(item);
  }
  return { checklist: out };
};

/** Picks the editable work-order fields off a body. Pure, for tests. */
export const sanitizeWorkOrder = (body = {}, partial = false) => {
  const out = {};
  if (body.title !== undefined || !partial) {
    const title = str(body.title, 140);
    if (!title) return { error: "A work order needs a title." };
    out.title = title;
  }
  if (body.description !== undefined) out.description = str(body.description, 2000);
  if (body.resolution !== undefined) out.resolution = str(body.resolution, 2000);
  if (body.issueId !== undefined) out.issueId = str(body.issueId, 120);
  for (const [key, allowed] of [["type", WORK_ORDER_TYPES], ["priority", WORK_ORDER_PRIORITIES], ["status", WORK_ORDER_STATUSES]]) {
    if (body[key] === undefined) continue;
    if (!allowed.includes(body[key])) return { error: `${key} must be one of: ${allowed.join(", ")}.` };
    out[key] = body[key];
  }
  for (const key of ["stationId", "chargerId", "technicianId"]) {
    if (body[key] === undefined) continue;
    if (body[key] === null || body[key] === "") out[key] = null;
    else if (mongoose.isValidObjectId(body[key])) out[key] = body[key];
    else return { error: `${key} is not a valid id.` };
  }
  if (body.scheduledStart !== undefined) {
    if (!body.scheduledStart) out.scheduledStart = null;
    else {
      const d = new Date(body.scheduledStart);
      if (Number.isNaN(d.getTime())) return { error: "scheduledStart is not a valid date." };
      out.scheduledStart = d;
    }
  }
  if (body.durationMins !== undefined) {
    const n = Math.round(Number(body.durationMins));
    if (!Number.isFinite(n) || n < 15 || n > 24 * 60) return { error: "durationMins must be between 15 and 1440." };
    out.durationMins = n;
  }
  if (body.checklist !== undefined) {
    const c = sanitizeChecklist(body.checklist);
    if (c.error) return c;
    out.checklist = c.checklist;
  }
  return { data: out };
};

/** Fills stationName / chargerLabel from the ids, so the list needs no joins. */
const resolveNames = async (data) => {
  if (data.stationId) {
    const s = await NearestStationModel.findById(data.stationId).select("name").lean();
    if (!s) return { error: "Station not found." };
    data.stationName = s.name;
  } else if (data.stationId === null) data.stationName = "";
  if (data.chargerId) {
    const c = await ChargerModel.findById(data.chargerId).select("label stationId").lean();
    if (!c) return { error: "Charger not found." };
    data.chargerLabel = c.label;
    if (!data.stationId) {
      data.stationId = c.stationId;
      const s = await NearestStationModel.findById(c.stationId).select("name").lean();
      data.stationName = s?.name || "";
    }
  } else if (data.chargerId === null) data.chargerLabel = "";
  if (data.technicianId) {
    const t = await TechnicianModel.exists({ _id: data.technicianId });
    if (!t) return { error: "Technician not found." };
  }
  return {};
};

const techName = async (id) => (id ? (await TechnicianModel.findById(id).select("name").lean())?.name || "a technician" : "");

const nextNumber = async () => {
  const last = await WorkOrderModel.findOne().sort({ number: -1 }).select("number").lean();
  return (last?.number || 1000) + 1;
};

export const GetWorkOrdersService = async (query = {}) => {
  const filter = {};
  if (query.status && WORK_ORDER_STATUSES.includes(query.status)) filter.status = query.status;
  if (query.technicianId && mongoose.isValidObjectId(query.technicianId)) filter.technicianId = query.technicianId;
  if (query.stationId && mongoose.isValidObjectId(query.stationId)) filter.stationId = query.stationId;
  const list = await WorkOrderModel.find(filter).sort({ createdAt: -1 }).limit(500).lean();
  return ok(list);
};

/**
 * Suggests a technician and start time for every waiting job on one day. The
 * browser sends the working hours, as it knows the dispatcher's time zone.
 * Nothing is saved here; the page saves each job it accepts.
 */
export const PlanWorkOrdersService = async (body = {}) => {
  const from = Date.parse(body.from), to = Date.parse(body.to);
  if (!(to > from) || to - from > 24 * 3600e3) return bad("from and to must be times on one day.");
  const [orders, techs] = await Promise.all([
    WorkOrderModel.find({ status: { $nin: ["done", "cancelled"] } }).select("-activity -checklist").lean(),
    TechnicianModel.find({ active: true }).lean(),
  ]);
  return ok(await planJobs({ orders, techs, from: Math.max(from, Date.now()), to }));
};

export const GetWorkOrderService = async (id) => {
  if (!mongoose.isValidObjectId(id)) return notFound("Work order not found.");
  const doc = await WorkOrderModel.findById(id).lean();
  return doc ? ok(doc) : notFound("Work order not found.");
};

export const CreateWorkOrderService = async (body, by = "") => {
  const w = sanitizeWorkOrder(body);
  if (w.error) return bad(w.error);
  const data = w.data;
  const names = await resolveNames(data);
  if (names.error) return bad(names.error);
  // Assigned and timed at creation counts as scheduled, unless a status was given.
  if (!body.status && data.technicianId && data.scheduledStart) data.status = "scheduled";
  const activity = [{ kind: "created", text: "Work order created", by }];
  if (data.technicianId) activity.push({ kind: "assigned", text: `Assigned to ${await techName(data.technicianId)}`, by });
  if (data.status === "done") data.completedAt = new Date();

  // Two creates at once can pick the same number; the unique index catches it, so retry.
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const doc = await WorkOrderModel.create({ ...data, number: await nextNumber(), activity });
      return ok(doc.toObject(), `Work order WO-${doc.number} created.`);
    } catch (e) {
      if (e?.code !== 11000) throw e;
    }
  }
  return bad("Couldn't number the work order. Try again.");
};

export const UpdateWorkOrderService = async (id, body, by = "") => {
  if (!mongoose.isValidObjectId(id)) return notFound("Work order not found.");
  const current = await WorkOrderModel.findById(id);
  if (!current) return notFound("Work order not found.");
  const w = sanitizeWorkOrder(body, true);
  if (w.error) return bad(w.error);
  const data = w.data;
  const names = await resolveNames(data);
  if (names.error) return bad(names.error);

  const log = [];
  if (data.status && data.status !== current.status) {
    log.push({ kind: "status", text: `${STATUS_LABEL[current.status]} → ${STATUS_LABEL[data.status]}`, by });
    data.completedAt = data.status === "done" ? new Date() : null;
  }
  if (data.technicianId !== undefined && String(data.technicianId || "") !== String(current.technicianId || "")) {
    log.push({ kind: "assigned", text: data.technicianId ? `Assigned to ${await techName(data.technicianId)}` : "Unassigned", by });
    // Taking the tech off a job that was only scheduled puts it back in the queue.
    if (!data.technicianId && !data.status && current.status === "scheduled") {
      data.status = "new";
      log.push({ kind: "status", text: "Scheduled → New", by });
    }
  }
  if (data.scheduledStart !== undefined && String(data.scheduledStart?.getTime?.() ?? "") !== String(current.scheduledStart?.getTime?.() ?? "")) {
    log.push({
      kind: "scheduled",
      text: data.scheduledStart ? `Scheduled for ${data.scheduledStart.toISOString()}` : "Time cleared",
      by,
    });
  }
  // Giving a new job both a tech and a time moves it to Scheduled.
  const willHaveTech = data.technicianId !== undefined ? data.technicianId : current.technicianId;
  const willHaveTime = data.scheduledStart !== undefined ? data.scheduledStart : current.scheduledStart;
  if (!data.status && current.status === "new" && willHaveTech && willHaveTime) {
    data.status = "scheduled";
    log.push({ kind: "status", text: "New → Scheduled", by });
  }

  Object.assign(current, data);
  if (log.length) current.activity.push(...log);
  await current.save();

  // Closing a job can put its charger back in service.
  if (body.restoreCharger === true && current.status === "done" && current.chargerId) {
    await ChargerModel.updateOne(
      { _id: current.chargerId },
      { $set: { status: "online", "connectors.$[k].status": "available" } },
      { arrayFilters: [{ "k.status": { $in: ["faulted", "offline"] } }] }
    );
    current.activity.push({ kind: "note", text: `${current.chargerLabel || "Charger"} set back online`, by });
    await current.save();
  }
  return ok(current.toObject(), "Work order saved.");
};

export const AddWorkOrderNoteService = async (id, body, by = "") => {
  if (!mongoose.isValidObjectId(id)) return notFound("Work order not found.");
  const text = str(body?.text, 1000);
  if (!text) return bad("A note can't be empty.");
  const doc = await WorkOrderModel.findByIdAndUpdate(
    id,
    { $push: { activity: { kind: "note", text, by, at: new Date() } } },
    { returnDocument: "after" }
  ).lean();
  return doc ? ok(doc, "Note added.") : notFound("Work order not found.");
};

export const DeleteWorkOrderService = async (id) => {
  if (!mongoose.isValidObjectId(id)) return notFound("Work order not found.");
  const doc = await WorkOrderModel.findByIdAndDelete(id);
  return doc ? ok(null, "Work order deleted.") : notFound("Work order not found.");
};
