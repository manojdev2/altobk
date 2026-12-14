import mongoose from "mongoose";

// A field technician who can be sent to a station to fix or inspect chargers.
const TechnicianSchema = new mongoose.Schema(
  {
    name:   { type: String, required: true, trim: true },
    phone:  { type: String, default: "", trim: true },
    email:  { type: String, default: "", trim: true, lowercase: true },
    // Free-form tags such as "DC fast", "AC", "electrical", "network".
    skills: { type: [String], default: [] },
    // Area they usually cover, e.g. "Gulshan" or "North depot".
    zone:   { type: String, default: "", trim: true },
    // Hex colour used for their row and cards on the schedule.
    color:  { type: String, default: "#10B981", trim: true },
    active: { type: Boolean, default: true },
  },
  { timestamps: true, versionKey: false }
);

const TechnicianModel = mongoose.model("Technician", TechnicianSchema);
export default TechnicianModel;
