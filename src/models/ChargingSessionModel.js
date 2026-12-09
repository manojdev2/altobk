import mongoose from "mongoose";

const ChargingSessionSchema = new mongoose.Schema(
  {
    // ── References ──
    bookingId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Booking",
      required: true,
    },
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    stationId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "NearestStation",
    },

    // ── Station Info (denormalized from booking) ──
    stationName:       { type: String, default: "" },  // "Power Station"
    address:           { type: String, default: "" },  // "San Francisco, USA"
    stationImage:      { type: String, default: "" },

    // ── Slot / Charger Info ──
    slotLabel:         { type: String, default: "Slot A" },     // "Slot A"
    connectorType:     { type: String, default: "Type A" },     // "Type A"
    chargingDuration:  { type: String, default: "" },           // "60 Min"
    sessionTime:       { type: String, default: "" },           // "3:30 PM"

    // ── Live Charging State ──
    batteryPercent:    { type: Number, default: 0 },   // 85 → shown as 85%
    kwhUsed:           { type: Number, default: 0 },   // 25.4  (shown as "25.4 kwh so far")
    timeRemainingMs:   { type: Number, default: 0 },   // milliseconds remaining (shown as 00:18:30)
    // Values when charging started; live values are worked out from these
    // and the elapsed time (utils/chargingSimulation.js). Null on sessions
    // started before that existed.
    simStartKwh:       { type: Number, default: null },
    simStartBattery:   { type: Number, default: null },

    // ── Session Status ──
    status: {
      type: String,
      enum: ["NotStarted", "Charging", "Stopped", "Completed"],
      default: "NotStarted",
    },

    startedAt:  { type: Date, default: null },
    stoppedAt:  { type: Date, default: null },

    // ── Charging Summary (on Stop) ──
    energyDelivered:    { type: Number, default: 0 },   // 25.4 kwh
    costPerKwh:         { type: Number, default: 0 },   // total ÷ kWh, set at stop (information only)
    pricePerHour:       { type: Number, default: 0 },   // station's hourly price when charging started
    extendSessionCharge:{ type: Number, default: 0 },   // 175 (extra from extending)
    totalAmount:        { type: Number, default: 0 },   // 455

    // ── Extension Payment Tracking ──
    paymentGateway:          { type: String, enum: ["card", "sslcommerz", "stripe", ""], default: "" },
    extensionTransactionId:  { type: String, default: "" },
    stripePaymentIntentId:   { type: String, default: "" },
    extensionPaymentStatus:  { type: String, enum: ["pending", "paid", "failed", "cancelled", ""], default: "" },

    // ── Public share link (GET /public/sessions/:token) ──
    // Random, unguessable; never the session id. Valid while charging and for
    // a day after it ends (see shareService.js).
    shareToken:        { type: String, default: undefined },
    shareCreatedAt:    { type: Date, default: null },

    // ── Extend Sessions log ──
    extensions: [
      {
        extendMins:   { type: Number },   // 30
        estimatedCost:{ type: Number },   // 100
        addedAt:      { type: Date, default: Date.now },
      },
    ],
  },
  {
    timestamps: true,
    versionKey: false,
  }
);

ChargingSessionSchema.index({ shareToken: 1 }, { unique: true, sparse: true });

const ChargingSessionModel = mongoose.model("ChargingSession", ChargingSessionSchema);
export default ChargingSessionModel;
