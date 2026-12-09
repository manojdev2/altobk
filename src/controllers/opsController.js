import {
  AdminGetStationChargersService,
  AdminCreateChargerService,
  AdminUpdateChargerService,
  AdminDeleteChargerService,
} from "../services/chargerService.js";
import { AdminEnergyReportService } from "../services/reportService.js";
import { AdminRankAttentionService } from "../services/attentionService.js";
import { AdminGetCarbonMethodologyService, AdminUpdateCarbonMethodologyService } from "../services/carbonSettingsService.js";
import { CreateShareLinkService, GetPublicSessionService } from "../services/shareService.js";

// Services return { status, code?, message, data? }. `code` lets a service
// ask for 404 instead of the usual 400 on failure; it isn't sent to clients.
const send = (res, result) => {
  const { code, ...body } = result;
  const http = result.status === "Success" ? 200 : code || 400;
  return res.status(http).json(body);
};

const handle = (fn) => async (req, res) => {
  try {
    return send(res, await fn(req));
  } catch (e) {
    console.error(e);
    return res.status(500).json({ status: "fail", message: "Something went wrong." });
  }
};

// Chargers (admin)
export const AdminGetStationChargers = handle((req) => AdminGetStationChargersService(req.params.id));
export const AdminCreateCharger = handle((req) => AdminCreateChargerService(req.params.id, req.body));
export const AdminUpdateCharger = handle((req) => AdminUpdateChargerService(req.params.id, req.params.chargerId, req.body));
export const AdminDeleteCharger = handle((req) => AdminDeleteChargerService(req.params.id, req.params.chargerId));

// Reports (admin)
export const AdminEnergyReport = handle((req) => AdminEnergyReportService(req.query));

// CO2 methodology (admin)
export const AdminGetCarbonMethodology = handle(() => AdminGetCarbonMethodologyService());
export const AdminUpdateCarbonMethodology = handle((req) => AdminUpdateCarbonMethodologyService(req.body));

// Attention queue ranking (admin)
export const AdminRankAttention = handle((req) => AdminRankAttentionService(req.body));

// Share link (driver) and public status (no auth)
export const CreateShareLink = handle((req) => CreateShareLinkService(req.headers.user_id, req.params.id));
export const GetPublicSession = handle((req) => GetPublicSessionService(req.params.token));
