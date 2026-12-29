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
import {
  GetTechniciansService, CreateTechnicianService, UpdateTechnicianService, DeleteTechnicianService,
  GetWorkOrdersService, GetWorkOrderService, CreateWorkOrderService, UpdateWorkOrderService,
  AddWorkOrderNoteService, DeleteWorkOrderService, PlanWorkOrdersService,
} from "../services/dispatchService.js";
import { AdminGetFleetsService, AdminGetFleetService } from "../services/fleetVehicleService.js";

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

// Dispatch: technicians and work orders (admin)
const by = (req) => req.admin?.name || req.admin?.email || "Admin";
export const AdminGetTechnicians = handle(() => GetTechniciansService());
export const AdminCreateTechnician = handle((req) => CreateTechnicianService(req.body));
export const AdminUpdateTechnician = handle((req) => UpdateTechnicianService(req.params.id, req.body));
export const AdminDeleteTechnician = handle((req) => DeleteTechnicianService(req.params.id));
export const AdminGetWorkOrders = handle((req) => GetWorkOrdersService(req.query));
export const AdminPlanWorkOrders = handle((req) => PlanWorkOrdersService(req.body));
export const AdminGetWorkOrder = handle((req) => GetWorkOrderService(req.params.id));
export const AdminCreateWorkOrder = handle((req) => CreateWorkOrderService(req.body, by(req)));
export const AdminUpdateWorkOrder = handle((req) => UpdateWorkOrderService(req.params.id, req.body, by(req)));
export const AdminAddWorkOrderNote = handle((req) => AddWorkOrderNoteService(req.params.id, req.body, by(req)));
export const AdminDeleteWorkOrder = handle((req) => DeleteWorkOrderService(req.params.id));

// Fleets and their vehicles (admin, read-only)
export const AdminGetFleets = handle(() => AdminGetFleetsService());
export const AdminGetFleet = handle((req) => AdminGetFleetService(req.params.id));

// Share link (driver) and public status (no auth)
export const CreateShareLink = handle((req) => CreateShareLinkService(req.headers.user_id, req.params.id));
export const GetPublicSession = handle((req) => GetPublicSessionService(req.params.token));
