import { CABIN_CLASSES, type CabinClass, type SeatMapSeat } from "@airsoko/contracts";
import { aislesAfter } from "./rules/aircraft-record.ts";

/**
 * A flight's seats arranged for drawing: cabins front to back, each a grid of
 * rows by seat letter, with the aisles where the seats say they are.
 *
 * It lives here rather than in the screen so that it can be tested without a
 * browser, and so that whatever draws a cabin next works it out the same way.
 */

export interface SeatMapRow {
  row: number;
  isExitRow: boolean;
  /** Aligned to the cabin's `columns`: null where the row has no seat of that letter. */
  seats: (SeatMapSeat | null)[];
}

export interface SeatMapCabin {
  cabinClass: CabinClass;
  /** The cabin's seat letters, in order across the aircraft. */
  columns: string[];
  /** The letters after which there is an aisle. */
  aisleAfter: string[];
  rows: SeatMapRow[];
  seatCount: number;
}

export function seatMapCabins(seats: readonly SeatMapSeat[]): SeatMapCabin[] {
  return CABIN_CLASSES.flatMap((cabinClass): SeatMapCabin[] => {
    const cabin = seats.filter((seat) => seat.cabinClass === cabinClass);
    if (cabin.length === 0) return [];

    const columns = [...new Set(cabin.map((seat) => seat.letter))].sort();

    // The same rule that writes a stored cabin back as a layout, so the map and
    // the fleet record cannot disagree. It cannot tell a 1-2-1 cabin from four
    // single seats, so one would be drawn with a gap inside its centre pair
    // too; no cabin in the fleet is 1-2-1.
    const onAisle = new Set(cabin.filter((seat) => seat.isAisle).map((seat) => seat.letter));
    const aisleAfter = aislesAfter(columns, onAisle);

    const byRow = new Map<number, Map<string, SeatMapSeat>>();
    for (const seat of cabin) {
      const row = byRow.get(seat.row) ?? new Map<string, SeatMapSeat>();
      row.set(seat.letter, seat);
      byRow.set(seat.row, row);
    }

    const rows = [...byRow.entries()]
      .sort(([a], [b]) => a - b)
      .map(([row, byLetter]) => ({
        row,
        isExitRow: [...byLetter.values()].some((seat) => seat.isExitRow),
        seats: columns.map((letter) => byLetter.get(letter) ?? null),
      }));

    return [{ cabinClass, columns, aisleAfter, rows, seatCount: cabin.length }];
  });
}
