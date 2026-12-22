import type { LayoutSeat } from "@airsoko/domain";
import { seededId } from "../ids.ts";
import type { aircraftCabins, seats } from "../schema/index.ts";
import { SEED_AIRCRAFT, SEED_AIRCRAFT_TYPES } from "./reference/fleet.ts";

/**
 * Every cabin and every physical seat of the fleet, as rows ready to insert.
 *
 * Built here, apart from the database, so the booking builder's tests can sell
 * on the same seats `seedFleet` writes without a database to read them back
 * from; see `booking-sale.ts`.
 */

const SEED_EPOCH = "2026-01-01T00:00:00.000Z";

export interface FleetLayout {
  cabinRows: (typeof aircraftCabins.$inferInsert)[];
  seatRows: (typeof seats.$inferInsert)[];
}

export function buildFleetLayout(): FleetLayout {
  const typeByCode = new Map(SEED_AIRCRAFT_TYPES.map((type) => [type.icaoTypeCode, type]));
  const cabinRows: FleetLayout["cabinRows"] = [];
  const seatRows: FleetLayout["seatRows"] = [];

  for (const entry of SEED_AIRCRAFT) {
    const type = typeByCode.get(entry.icaoTypeCode);
    if (!type) continue;

    for (const cabin of type.cabins) {
      const cabinId = seededId("cabin", `${entry.registration}:${cabin.cabinClass}`);
      const rowCount = cabin.lastRow - cabin.firstRow + 1;

      cabinRows.push({
        id: cabinId,
        aircraftId: seededId("aircraft", entry.registration),
        cabinClass: cabin.cabinClass,
        seatCount: rowCount * cabin.seatLetters.length,
        firstRow: cabin.firstRow,
        lastRow: cabin.lastRow,
        seatLetters: cabin.seatLetters,
        pitchInches: cabin.pitchInches,
        createdAt: SEED_EPOCH,
        updatedAt: SEED_EPOCH,
      });

      const firstLetter = cabin.seatLetters[0];
      const lastLetter = cabin.seatLetters[cabin.seatLetters.length - 1];

      for (let row = cabin.firstRow; row <= cabin.lastRow; row += 1) {
        for (const letter of cabin.seatLetters) {
          const label = `${row}${letter}`;
          const isExitRow = cabin.exitRows?.includes(row) ?? false;
          seatRows.push({
            id: seededId("seat", `${entry.registration}:${label}`),
            aircraftId: seededId("aircraft", entry.registration),
            cabinId,
            cabinClass: cabin.cabinClass,
            row,
            letter,
            label,
            isWindow: letter === firstLetter || letter === lastLetter,
            isAisle: cabin.aisleLetters.includes(letter),
            isExitRow,
            // Exit rows and the front row of a cabin have the legroom.
            isExtraLegroom: isExitRow || row === cabin.firstRow,
            isServiceable: true,
          });
        }
      }
    }
  }

  return { cabinRows, seatRows };
}

/** The seats of each airframe as the inventory kernel reads them, by aircraft id. */
export function layoutSeatsOf(seatRows: FleetLayout["seatRows"]): Map<string, LayoutSeat[]> {
  const byAircraft = new Map<string, LayoutSeat[]>();
  for (const seat of seatRows) {
    const list = byAircraft.get(seat.aircraftId) ?? [];
    list.push({
      seatId: seat.id,
      label: seat.label,
      row: seat.row,
      letter: seat.letter,
      cabinClass: seat.cabinClass,
      isWindow: seat.isWindow ?? false,
      isAisle: seat.isAisle ?? false,
      isExitRow: seat.isExitRow ?? false,
      isExtraLegroom: seat.isExtraLegroom ?? false,
      isServiceable: seat.isServiceable ?? true,
    });
    byAircraft.set(seat.aircraftId, list);
  }
  return byAircraft;
}
