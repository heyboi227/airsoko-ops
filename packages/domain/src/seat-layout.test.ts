import { describe, expect, it } from "vitest";
import type { CabinClass, SeatMapSeat } from "@airsoko/contracts";
import { seatMapCabins } from "./seat-layout.ts";

/**
 * A seat as the map sends one, with the aisle letters of the layout it is in.
 * The aisle flag is what the layout is read from, so each test states it.
 */
function seat(
  row: number,
  letter: string,
  cabinClass: CabinClass,
  aisleLetters: string,
  overrides: Partial<SeatMapSeat> = {},
): SeatMapSeat {
  return {
    seatId: `${row}${letter}`,
    label: `${row}${letter}`,
    row,
    letter,
    cabinClass,
    isWindow: false,
    isAisle: aisleLetters.includes(letter),
    isExitRow: false,
    isExtraLegroom: false,
    isServiceable: true,
    status: "available",
    occupant: null,
    block: null,
    ...overrides,
  };
}

function rows(
  from: number,
  to: number,
  letters: string,
  cabinClass: CabinClass,
  aisleLetters: string,
): SeatMapSeat[] {
  const seats: SeatMapSeat[] = [];
  for (let row = from; row <= to; row += 1) {
    for (const letter of letters) seats.push(seat(row, letter, cabinClass, aisleLetters));
  }
  return seats;
}

describe("the seat map layout", () => {
  it("draws a 2-2 business cabin in front of a 3-3 economy cabin", () => {
    // Given back to front, to show the order comes from the cabins and rows.
    const layout = seatMapCabins(
      [
        ...rows(5, 7, "ABCDEF", "economy", "CD"),
        ...rows(1, 2, "ACDF", "business", "CD"),
      ].reverse(),
    );

    expect(layout.map((cabin) => cabin.cabinClass)).toEqual(["business", "economy"]);

    const [business, economy] = layout;
    expect(business?.columns).toEqual(["A", "C", "D", "F"]);
    expect(business?.aisleAfter).toEqual(["C"]);
    expect(business?.rows.map((row) => row.row)).toEqual([1, 2]);
    expect(business?.seatCount).toBe(8);

    expect(economy?.columns).toEqual(["A", "B", "C", "D", "E", "F"]);
    expect(economy?.aisleAfter).toEqual(["C"]);
    expect(economy?.rows.map((row) => row.row)).toEqual([5, 6, 7]);
    expect(economy?.seatCount).toBe(18);
    expect(economy?.rows[0]?.seats.map((each) => each?.label)).toEqual([
      "5A",
      "5B",
      "5C",
      "5D",
      "5E",
      "5F",
    ]);
  });

  // The fleet's own wide-body letters.
  it("puts two aisles in a 2-4-2 cabin", () => {
    const [cabin] = seatMapCabins(rows(20, 21, "ABCDEFGH", "economy", "BCFG"));

    expect(cabin?.columns).toEqual(["A", "B", "C", "D", "E", "F", "G", "H"]);
    expect(cabin?.aisleAfter).toEqual(["B", "F"]);
  });

  it("puts two aisles in a 2-3-2 cabin", () => {
    const [cabin] = seatMapCabins(rows(10, 11, "ABCDEFG", "premium_economy", "BCEF"));

    expect(cabin?.columns).toEqual(["A", "B", "C", "D", "E", "F", "G"]);
    expect(cabin?.aisleAfter).toEqual(["B", "E"]);
  });

  it("leaves a gap, in its place, where a row has no seat of a letter", () => {
    const [cabin] = seatMapCabins(
      rows(5, 6, "ABCDEF", "economy", "CD").filter((each) => each.label !== "6B"),
    );

    expect(cabin?.columns).toEqual(["A", "B", "C", "D", "E", "F"]);
    expect(cabin?.rows[1]?.seats.map((each) => each?.label ?? null)).toEqual([
      "6A",
      null,
      "6C",
      "6D",
      "6E",
      "6F",
    ]);
    expect(cabin?.seatCount).toBe(11);
  });

  it("flags the exit rows", () => {
    const seats = rows(10, 12, "ABCDEF", "economy", "CD").map((each) =>
      each.row === 11 ? { ...each, isExitRow: true } : each,
    );

    const [cabin] = seatMapCabins(seats);

    expect(cabin?.rows.map((row) => row.isExitRow)).toEqual([false, true, false]);
  });

  it("draws nothing for no seats", () => {
    expect(seatMapCabins([])).toEqual([]);
  });
});
