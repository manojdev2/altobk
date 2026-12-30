import express from "express";
import { AdminAuth } from "../middlewares/adminAuth.js";
import { uploadImages } from "../middlewares/upload.js";
import {
  AdminLogin,
  AdminChangePassword,
  AdminSeed,
  AdminDashboard,
  AdminGetBrands,
  AdminCreateBrand,
  AdminUpdateBrand,
  AdminDeleteBrand,
  AdminGetModels,
  AdminCreateModel,
  AdminUpdateModel,
  AdminDeleteModel,
  AdminGetStations,
  AdminGetStation,
  AdminCreateStation,
  AdminUpdateStation,
  AdminDeleteStation,
  AdminGenerateSlots,
  AdminGetAmenitiesList,
  AdminRegenerateQR,
  PublicGetStationQR,
  AdminGetUsers,
  AdminDeleteUser,
  AdminGetBookings,
  AdminGetReviews,
  AdminGetSettings,
  AdminUpdateSettings,
} from "../controllers/adminController.js";
import {
  AdminGetStationChargers,
  AdminCreateCharger,
  AdminUpdateCharger,
  AdminDeleteCharger,
  AdminEnergyReport,
  AdminRankAttention,
  AdminGetCarbonMethodology,
  AdminUpdateCarbonMethodology,
  AdminGetTechnicians,
  AdminCreateTechnician,
  AdminUpdateTechnician,
  AdminDeleteTechnician,
  AdminGetWorkOrders,
  AdminPlanWorkOrders,
  AdminGetWorkOrder,
  AdminCreateWorkOrder,
  AdminUpdateWorkOrder,
  AdminAddWorkOrderNote,
  AdminDeleteWorkOrder,
  AdminGetFleets,
  AdminGetFleet,
} from "../controllers/opsController.js";

const router = express.Router();

// â”€â”€ Public â”€â”€
router.post("/admin/login", AdminLogin);
router.post("/admin/seed",  AdminSeed);   // run once to create first admin

// â”€â”€ Protected (all below require admin JWT) â”€â”€
router.post("/admin/change-password", AdminAuth, AdminChangePassword); // body: { currentPassword, newPassword }
router.get("/admin/dashboard", AdminAuth, AdminDashboard);

// Brands
router.get   ("/admin/brands",      AdminAuth, AdminGetBrands);
router.post  ("/admin/brands",      AdminAuth, AdminCreateBrand);
router.put   ("/admin/brands/:id",  AdminAuth, AdminUpdateBrand);
router.delete("/admin/brands/:id",  AdminAuth, AdminDeleteBrand);

// Models
router.get   ("/admin/models",      AdminAuth, AdminGetModels);     // ?brandId= optional
router.post  ("/admin/models",      AdminAuth, AdminCreateModel);
router.put   ("/admin/models/:id",  AdminAuth, AdminUpdateModel);
router.delete("/admin/models/:id",  AdminAuth, AdminDeleteModel);

// Stations (with optional image upload)
router.get   ("/admin/stations",      AdminAuth, AdminGetStations);
router.get   ("/admin/stations/amenities", AdminAuth, AdminGetAmenitiesList);  // predefined amenity options
router.post  ("/admin/stations",      AdminAuth, uploadImages, AdminCreateStation);
router.get   ("/admin/stations/:id",  AdminAuth, AdminGetStation); // get single station (includes amenities)
router.put   ("/admin/stations/:id",  AdminAuth, uploadImages, AdminUpdateStation);
router.delete("/admin/stations/:id",  AdminAuth, AdminDeleteStation);
router.post  ("/admin/stations/:id/slots", AdminAuth, AdminGenerateSlots);  // Auto-generate time slots
router.post  ("/admin/stations/:id/qr",    AdminAuth, AdminRegenerateQR);   // Regenerate QR code

// Chargers and connectors at a station (admin-entered; "charging" is derived from live sessions)
router.get   ("/admin/stations/:id/chargers",            AdminAuth, AdminGetStationChargers);
router.post  ("/admin/stations/:id/chargers",            AdminAuth, AdminCreateCharger);
router.put   ("/admin/stations/:id/chargers/:chargerId", AdminAuth, AdminUpdateCharger);
router.delete("/admin/stations/:id/chargers/:chargerId", AdminAuth, AdminDeleteCharger);

// Dispatch: field technicians and maintenance work orders
router.get   ("/admin/technicians",          AdminAuth, AdminGetTechnicians);
router.post  ("/admin/technicians",          AdminAuth, AdminCreateTechnician);
router.put   ("/admin/technicians/:id",      AdminAuth, AdminUpdateTechnician);
router.delete("/admin/technicians/:id",      AdminAuth, AdminDeleteTechnician);
router.get   ("/admin/work-orders",          AdminAuth, AdminGetWorkOrders);     // ?status= &technicianId= &stationId=
router.post  ("/admin/work-orders",          AdminAuth, AdminCreateWorkOrder);
router.post  ("/admin/work-orders/plan",     AdminAuth, AdminPlanWorkOrders);    // body: { from, to } working hours of one day; saves nothing
router.get   ("/admin/work-orders/:id",      AdminAuth, AdminGetWorkOrder);
router.put   ("/admin/work-orders/:id",      AdminAuth, AdminUpdateWorkOrder);   // body.restoreCharger puts the charger back online on done
router.post  ("/admin/work-orders/:id/notes", AdminAuth, AdminAddWorkOrderNote);
router.delete("/admin/work-orders/:id",      AdminAuth, AdminDeleteWorkOrder);

// Fleets: read-only overview of fleets and their vehicles
router.get   ("/admin/fleets",               AdminAuth, AdminGetFleets);
router.get   ("/admin/fleets/:id",           AdminAuth, AdminGetFleet);

// Users
router.get   ("/admin/users",     AdminAuth, AdminGetUsers);
router.delete("/admin/users/:id",  AdminAuth, AdminDeleteUser);

// Bookings & Reviews (read-only)
router.get("/admin/bookings", AdminAuth, AdminGetBookings);
router.get("/admin/reviews",  AdminAuth, AdminGetReviews);

// Reports
router.get("/admin/reports/energy", AdminAuth, AdminEnergyReport);
router.post("/admin/attention/rank", AdminAuth, AdminRankAttention);
router.get("/admin/carbon-methodology", AdminAuth, AdminGetCarbonMethodology);
router.put("/admin/carbon-methodology", AdminAuth, AdminUpdateCarbonMethodology);    // AI order + reasons for the dashboard queue   // ?from=YYYY-MM-DD&to=YYYY-MM-DD

// App Settings (payment keys, currency, gateway toggles)
router.get("/admin/settings", AdminAuth, AdminGetSettings);
router.put("/admin/settings", AdminAuth, AdminUpdateSettings);

// Public (no auth) — for QR display page
router.get("/public/stations/:id/qr", PublicGetStationQR);

export default router;

