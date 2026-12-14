import {
  ListFleetVehiclesService, CreateFleetVehicleService, UpdateFleetVehicleService, ArchiveFleetVehicleService,
  GetFleetVehicleService, AddMaintenanceService, AddDefectService, ResolveDefectService, OwnerChargeReadingService,
  GetMyVehicleService, DriverChargeReadingService, DriverDefectService, DriverOdometerService,
} from "../services/fleetVehicleService.js";

// Services return { status, code?, message, data? }; `code` asks for 404.
const send = (res, result) => {
  const { code, ...body } = result;
  return res.status(result.status === "Success" ? 200 : code || 400).json(body);
};
const handle = (fn) => async (req, res) => {
  try {
    return send(res, await fn(req, req.headers.user_id));
  } catch (e) {
    console.error(e);
    return res.status(500).json({ status: "fail", message: "Something went wrong." });
  }
};

// Fleet owner: vehicle roster
export const ListFleetVehicles = handle((req, uid) => ListFleetVehiclesService(uid));
export const CreateFleetVehicle = handle((req, uid) => CreateFleetVehicleService(uid, req.body));
export const UpdateFleetVehicle = handle((req, uid) => UpdateFleetVehicleService(uid, req.params.id, req.body));
export const ArchiveFleetVehicle = handle((req, uid) => ArchiveFleetVehicleService(uid, req.params.id));
export const GetFleetVehicle = handle((req, uid) => GetFleetVehicleService(uid, req.params.id));
export const AddFleetVehicleMaintenance = handle((req, uid) => AddMaintenanceService(uid, req.params.id, req.body));
export const AddFleetVehicleDefect = handle((req, uid) => AddDefectService(uid, req.params.id, req.body));
export const ResolveFleetVehicleDefect = handle((req, uid) => ResolveDefectService(uid, req.params.id, req.params.defectId, req.body));
export const OwnerFleetVehicleCharge = handle((req, uid) => OwnerChargeReadingService(uid, req.params.id, req.body));

// Fleet member: their assigned vehicle
export const GetMyFleetVehicle = handle((req, uid) => GetMyVehicleService(uid));
export const MyFleetVehicleCharge = handle((req, uid) => DriverChargeReadingService(uid, req.body));
export const MyFleetVehicleDefect = handle((req, uid) => DriverDefectService(uid, req.body));
export const MyFleetVehicleOdometer = handle((req, uid) => DriverOdometerService(uid, req.body));
