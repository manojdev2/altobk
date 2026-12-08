import mongoose from "mongoose";

// A physical charging post at a station. Stations used to be one bookable
// unit with a single status; this lets admins record each post and its plugs.
//
// There is no hardware link (OCPP) yet, so every status here is set by an
// admin. The only live part is "charging", which the chargers endpoint works
// out from active charging sessions (see chargerService.js).
const ConnectorSchema = new mongoose.Schema(
  {
    label:      { type: String, required: true, trim: true },   // "A"
    type:       { type: String, required: true, trim: true },   // "CCS2" | "Type2" | "CHAdeMO" | "GB/T"
    maxPowerKw: { type: Number, default: 0, min: 0 },
    // Admin-set availability. "charging" is never stored; it's derived.
    status:     { type: String, enum: ["available", "faulted", "offline"], default: "available" },
  },
  { _id: true }
);

const ChargerSchema = new mongoose.Schema(
  {
    stationId:  { type: mongoose.Schema.Types.ObjectId, ref: "NearestStation", required: true, index: true },
    label:      { type: String, required: true, trim: true },   // "Charger 1"
    model:      { type: String, default: "", trim: true },      // "ABB Terra 54"
    maxPowerKw: { type: Number, default: 0, min: 0 },
    status:     { type: String, enum: ["online", "offline", "faulted", "maintenance"], default: "online" },
    // Last fault an admin recorded, kept after it's cleared so there's history.
    lastError: {
      code:    { type: String, default: "" },
      message: { type: String, default: "" },
      at:      { type: Date, default: null },
    },
    connectors: { type: [ConnectorSchema], default: [] },
  },
  { timestamps: true, versionKey: false }
);

const ChargerModel = mongoose.model("Charger", ChargerSchema);
export default ChargerModel;
