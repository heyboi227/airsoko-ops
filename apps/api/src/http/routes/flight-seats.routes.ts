import { Router } from "express";
import { idSchema } from "@airsoko/contracts";
import { loadFlightSeatMap } from "../../bookings/state.ts";
import { requireAuth, requirePermission } from "../auth.ts";
import { notFound, pathParam } from "../errors.ts";

/**
 * A flight's seats: where everybody sits, and what is off sale.
 *
 * Seat counts and the map sit under `flight:read`, as the load on the board
 * does; the names of the people in the seats sit under `booking:read`. So the
 * map names a coupon, never a person. Phase 6 task 6 adds the seat operations
 * here.
 *
 * Mounted beside the flights router, under the same prefix.
 */

export const flightSeatsRouter: Router = Router();

flightSeatsRouter.get(
  "/:id/seat-map",
  requireAuth,
  requirePermission("flight:read"),
  async (req, res) => {
    const id = idSchema.parse(pathParam(req, "id"));
    const seatMap = await loadFlightSeatMap(id);
    if (!seatMap) throw notFound(`Flight ${id}`);
    res.json(seatMap);
  },
);
