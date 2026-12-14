import mongoose from "mongoose";

// A maintenance job at a station: what's wrong, who's going, when, and what
// happened. Status moves new -> scheduled -> en_route -> on_site -> done
// (or cancelled); every change is written to `activity`.
export const WORK_ORDER_STATUSES = ["new", "scheduled", "en_route", "on_site", "done", "cancelled"];
export const WORK_ORDER_PRIORITIES = ["critical", "high", "medium", "low"];
export const WORK_ORDER_TYPES = ["repair", "inspection", "preventive", "install"];

const ChecklistItemSchema = new mongoose.Schema(
  { text: { type: String, required: true, trim: true }, done: { type: Boolean, default: false } },
  { _id: true }
);

const ActivitySchema = new mongoose.Schema(
  {
    kind: { type: String, enum: ["created", "status", "assigned", "scheduled", "note"], required: true },
    text: { type: String, required: true },
    by:   { type: String, default: "" },
    at:   { type: Date, default: Date.now },
  },
  { _id: true }
);

const WorkOrderSchema = new mongoose.Schema(
  {
    number:       { type: Number, required: true, unique: true },   // shown as WO-1001
    title:        { type: String, required: true, trim: true },
    description:  { type: String, default: "", trim: true },
    type:         { type: String, enum: WORK_ORDER_TYPES, default: "repair" },
    priority:     { type: String, enum: WORK_ORDER_PRIORITIES, default: "medium" },
    status:       { type: String, enum: WORK_ORDER_STATUSES, default: "new", index: true },
    stationId:    { type: mongoose.Schema.Types.ObjectId, ref: "NearestStation", default: null, index: true },
    stationName:  { type: String, default: "" },
    chargerId:    { type: mongoose.Schema.Types.ObjectId, ref: "Charger", default: null },
    chargerLabel: { type: String, default: "" },
    technicianId: { type: mongoose.Schema.Types.ObjectId, ref: "Technician", default: null, index: true },
    scheduledStart: { type: Date, default: null, index: true },
    durationMins: { type: Number, default: 60, min: 15, max: 24 * 60 },
    // Admin issue this came from (the Issues page id), so it isn't dispatched twice.
    issueId:      { type: String, default: "", index: true },
    checklist:    { type: [ChecklistItemSchema], default: [] },
    resolution:   { type: String, default: "", trim: true },
    completedAt:  { type: Date, default: null },
    activity:     { type: [ActivitySchema], default: [] },
  },
  { timestamps: true, versionKey: false }
);

const WorkOrderModel = mongoose.model("WorkOrder", WorkOrderSchema);
export default WorkOrderModel;
