import mongoose from "mongoose";

const { ObjectId } = mongoose.Schema.Types;

// A company vehicle owned by a fleet. Charge and health come only from what
// drivers and owners enter (see utils/fleetVehicleState.js), never telemetry.
const FleetVehicleSchema = new mongoose.Schema(
  {
    fleetId: { type: ObjectId, ref: "Fleet", required: true, index: true },
    code: { type: String, required: true, trim: true }, // "EV-031", unique per fleet among non-archived
    plate: { type: String, default: "" },
    make: { type: String, default: "" },
    model: { type: String, default: "" },
    batteryKwh: { type: Number, default: null },
    connectorType: { type: String, default: "" },
    depotStationId: { type: ObjectId, ref: "NearestStation", default: null },
    driverUserId: { type: ObjectId, ref: "User", default: null, index: true },
    status: { type: String, enum: ["active", "in_workshop", "off_road"], default: "active" },
    charge: {
      type: new mongoose.Schema({ percent: Number, source: { type: String, enum: ["driver", "owner"] }, at: Date }, { _id: false }),
      default: null,
    },
    batteryHealthPercent: { type: Number, default: null },
    odometerKm: { type: Number, default: null },
    nextServiceAt: { type: Date, default: null },
    nextServiceKm: { type: Number, default: null },
    documents: [
      {
        _id: false,
        kind: { type: String, enum: ["registration", "insurance", "fitness", "permit", "other"], default: "other" },
        ref: { type: String, default: "" },
        expiresAt: { type: Date, default: null },
      },
    ],
    maintenance: [
      {
        at: { type: Date, default: Date.now },
        kind: { type: String, enum: ["service", "tyres", "brakes", "battery", "inspection", "repair"], default: "service" },
        note: { type: String, default: "" },
        cost: { type: Number, default: 0 },
        odometerKm: { type: Number, default: null },
      },
    ],
    defects: [
      {
        part: { type: String, default: "" },
        note: { type: String, default: "" },
        severity: { type: String, enum: ["high", "medium", "low"], default: "medium" },
        reportedBy: { type: ObjectId, ref: "User", default: null },
        at: { type: Date, default: Date.now },
        resolvedAt: { type: Date, default: null },
      },
    ],
    assignments: [
      {
        _id: false,
        driverUserId: { type: ObjectId, ref: "User", required: true },
        from: { type: Date, required: true },
        to: { type: Date, default: null },
      },
    ],
    archivedAt: { type: Date, default: null },
  },
  { timestamps: true, versionKey: false }
);

const FleetVehicleModel = mongoose.model("FleetVehicle", FleetVehicleSchema);
export default FleetVehicleModel;
