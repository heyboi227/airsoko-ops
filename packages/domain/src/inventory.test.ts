import { describe, expect, it } from "vitest";
import type { CabinClass, CouponStatus, PassengerType } from "@airsoko/contracts";
import { DEFAULT_POLICY, type OperationalPolicy } from "./policy.ts";
import {
  combineInventories,
  compareSeatLabels,
  flightCapacity,
  flightInventory,
  flightLoad,
  isSold,
  plannedTypeLayout,
  remapSeats,
  seatChange,
  seatMap,
  seatsOffSale,
  soldByCabin,
  takesBookings,
  takesSeat,
  type CouponTally,
  type FlightCapacity,
  type LayoutSeat,
  type SeatBlockFacts,
  type SeatHolder,
  type SeatedCoupon,
  type SeatsByCabin,
} from "./inventory.ts";

const NO_HOLD_BACK: OperationalPolicy = {
  ...DEFAULT_POLICY,
  inventory: { blockedSeatsPerCabin: { business: 0, premium_economy: 0, economy: 0 } },
};

/** An A320 as the seed fits it: four rows of business, twenty-two of economy. */
const A320: FlightCapacity = {
  source: "aircraft",
  seatsByCabin: { business: 16, economy: 132 },
};

function tally(
  cabinClass: CabinClass,
  status: CouponStatus,
  count: number,
  passengerType: PassengerType = "adult",
): CouponTally {
  return { cabinClass, status, passengerType, count };
}

function seat(
  label: string,
  cabinClass: CabinClass,
  overrides: Partial<LayoutSeat> = {},
): LayoutSeat {
  const match = /^(\d+)([A-Z])$/.exec(label);
  return {
    seatId: `seat-${label}`,
    label,
    row: Number(match?.[1] ?? 0),
    letter: match?.[2] ?? "",
    cabinClass,
    isWindow: false,
    isAisle: false,
    isExitRow: false,
    isExtraLegroom: false,
    isServiceable: true,
    ...overrides,
  };
}

/** Rows `from` to `to` of one cabin, each with these letters. */
function rows(
  tail: string,
  cabinClass: CabinClass,
  from: number,
  to: number,
  letters: string,
): LayoutSeat[] {
  const seats: LayoutSeat[] = [];
  for (let row = from; row <= to; row += 1) {
    for (const letter of letters) {
      seats.push(seat(`${row}${letter}`, cabinClass, { seatId: `${tail}-${row}${letter}` }));
    }
  }
  return seats;
}

// Row 4 is business on the A320 and economy on the A319: the case a remap by
// label alone would get wrong.
const A320_SEATS = [
  ...rows("a320", "business", 1, 4, "ACDF"),
  ...rows("a320", "economy", 5, 26, "ABCDEF"),
];
const A319_SEATS = [
  ...rows("a319", "business", 1, 3, "ACDF"),
  ...rows("a319", "economy", 4, 22, "ABCDEF"),
];

function coupon(
  couponId: string,
  seatLabel: string,
  cabinClass: CabinClass,
  status: CouponStatus = "confirmed",
): SeatedCoupon {
  return { couponId, cabinClass, status, seatLabel };
}

function block(
  blockId: string,
  seatLabel: string,
  overrides: Partial<SeatBlockFacts> = {},
): SeatBlockFacts {
  return {
    blockId,
    seatLabel,
    reason: "Broken tray table",
    blockedById: null,
    blockedAt: "2026-12-14T08:00:00.000Z",
    cabinClass: null,
    ...overrides,
  };
}

describe("what counts as sold", () => {
  it("counts held, confirmed and checked-in passengers who take a seat", () => {
    for (const status of ["held", "confirmed", "checked_in"] as const) {
      expect(isSold({ status, passengerType: "adult" })).toBe(true);
      expect(isSold({ status, passengerType: "child" })).toBe(true);
    }
  });

  it("never counts a lap infant, a standby passenger or a cancelled one", () => {
    expect(takesSeat("infant")).toBe(false);
    expect(isSold({ status: "confirmed", passengerType: "infant" })).toBe(false);
    expect(isSold({ status: "standby", passengerType: "adult" })).toBe(false);
    expect(isSold({ status: "cancelled", passengerType: "adult" })).toBe(false);
  });
});

describe("soldByCabin", () => {
  it("reads {} for a flight nobody is booked on", () => {
    expect(soldByCabin([])).toEqual({});
    expect(soldByCabin([tally("economy", "confirmed", 0)])).toEqual({});
  });

  it("adds up the sold passengers of each cabin and leaves everyone else out", () => {
    expect(
      soldByCabin([
        tally("business", "confirmed", 3),
        tally("business", "checked_in", 2),
        tally("economy", "held", 10),
        tally("economy", "confirmed", 40, "child"),
        tally("economy", "confirmed", 4, "infant"),
        tally("economy", "standby", 6),
        tally("premium_economy", "cancelled", 5),
      ]),
    ).toEqual({ business: 5, economy: 50 });
  });
});

describe("capacity", () => {
  it("sells against the assigned airframe's cabins", () => {
    expect(
      flightCapacity({
        flightType: "scheduled_passenger",
        aircraft: { business: 16, economy: 132 },
        plannedTypeLayouts: [{ economy: 180 }],
      }),
    ).toEqual({ source: "aircraft", seatsByCabin: { business: 16, economy: 132 } });
  });

  it("sells against the planned type without a tail, at the fewest seats any airframe of it has", () => {
    expect(
      flightCapacity({
        flightType: "charter",
        aircraft: null,
        plannedTypeLayouts: [
          { business: 16, economy: 132 },
          { business: 12, economy: 138 },
        ],
      }),
    ).toEqual({ source: "planned_type", seatsByCabin: { business: 12, economy: 132 } });
  });

  it("leaves out a cabin that one airframe of the type does not have", () => {
    expect(
      plannedTypeLayout([
        { business: 20, premium_economy: 21, economy: 208 },
        { business: 20, economy: 240 },
      ]),
    ).toEqual({ business: 20, economy: 208 });
  });

  it("has nothing to sell with neither an airframe nor one of its type on file", () => {
    expect(plannedTypeLayout([])).toEqual({});
    expect(
      flightCapacity({
        flightType: "scheduled_passenger",
        aircraft: null,
        plannedTypeLayouts: [],
      }),
    ).toEqual({ source: "none", seatsByCabin: {} });
  });

  it("sells nothing on a flight that carries no passengers, whatever is installed", () => {
    for (const flightType of ["positioning", "cargo", "maintenance_ferry"] as const) {
      expect(takesBookings(flightType)).toBe(false);
      expect(
        flightCapacity({
          flightType,
          aircraft: { business: 16, economy: 132 },
          plannedTypeLayouts: [{ business: 16, economy: 132 }],
        }),
      ).toEqual({ source: "none", seatsByCabin: {} });
    }
    expect(takesBookings("scheduled_passenger")).toBe(true);
    expect(takesBookings("charter")).toBe(true);
  });
});

describe("flightInventory", () => {
  it("holds the policy's seats back in each cabin of an unsold flight", () => {
    const inventory = flightInventory({ capacity: A320, coupons: [], policy: DEFAULT_POLICY });

    expect(inventory.capacitySource).toBe("aircraft");
    expect(inventory.provisional).toBe(false);
    expect(inventory.cabins).toEqual([
      {
        cabinClass: "business",
        capacity: 16,
        sold: 0,
        blocked: 1,
        available: 15,
        checkedIn: 0,
        standby: 0,
        infants: 0,
        oversold: 0,
        loadFactor: 0,
      },
      {
        cabinClass: "economy",
        capacity: 132,
        sold: 0,
        blocked: 4,
        available: 128,
        checkedIn: 0,
        standby: 0,
        infants: 0,
        oversold: 0,
        loadFactor: 0,
      },
    ]);
    expect(inventory.total).toEqual({
      capacity: 148,
      sold: 0,
      blocked: 5,
      available: 143,
      checkedIn: 0,
      standby: 0,
      infants: 0,
      oversold: 0,
      loadFactor: 0,
    });
  });

  it("counts sold, checked-in, standby and lap infants apart", () => {
    const inventory = flightInventory({
      capacity: A320,
      coupons: [
        tally("economy", "confirmed", 60),
        tally("economy", "checked_in", 30),
        tally("economy", "held", 10, "child"),
        tally("economy", "confirmed", 3, "infant"),
        tally("economy", "standby", 4),
        tally("economy", "cancelled", 7),
      ],
      policy: DEFAULT_POLICY,
    });

    expect(inventory.cabins.find((cabin) => cabin.cabinClass === "economy")).toEqual({
      cabinClass: "economy",
      capacity: 132,
      sold: 100,
      blocked: 4,
      available: 28,
      checkedIn: 30,
      standby: 4,
      infants: 3,
      oversold: 0,
      loadFactor: 0.7576,
    });
  });

  it("lets seats already off sale count towards the hold-back", () => {
    const economy = (offSale: number) =>
      flightInventory({
        capacity: A320,
        coupons: [],
        offSale: { economy: offSale },
        policy: DEFAULT_POLICY,
      }).cabins.find((cabin) => cabin.cabinClass === "economy");

    expect(economy(2)).toMatchObject({ blocked: 4, available: 128 });
    expect(economy(6)).toMatchObject({ blocked: 6, available: 126 });
  });

  it("holds back only seats that are still unsold", () => {
    const business = (sold: number) =>
      flightInventory({
        capacity: A320,
        coupons: [tally("business", "confirmed", sold)],
        policy: DEFAULT_POLICY,
      }).cabins.find((cabin) => cabin.cabinClass === "business");

    expect(business(14)).toMatchObject({ sold: 14, blocked: 1, available: 1 });
    expect(business(15)).toMatchObject({ sold: 15, blocked: 1, available: 0 });
    expect(business(16)).toMatchObject({ sold: 16, blocked: 0, available: 0, loadFactor: 1 });
  });

  it("keeps seats off sale off sale when the cabin is sold into them", () => {
    const inventory = flightInventory({
      capacity: A320,
      coupons: [tally("business", "confirmed", 15)],
      offSale: { business: 2 },
      policy: DEFAULT_POLICY,
    });

    expect(inventory.cabins[0]).toMatchObject({
      sold: 15,
      blocked: 2,
      available: 0,
      oversold: 0,
    });
  });

  it("reports a cabin sold past its seats as oversold, never as negative availability", () => {
    const inventory = flightInventory({
      capacity: A320,
      coupons: [tally("business", "confirmed", 18), tally("economy", "confirmed", 100)],
      policy: DEFAULT_POLICY,
    });

    expect(inventory.cabins[0]).toMatchObject({
      cabinClass: "business",
      sold: 18,
      blocked: 0,
      available: 0,
      oversold: 2,
      loadFactor: 1.125,
    });
    // Spare economy seats do not seat business passengers.
    expect(inventory.total).toMatchObject({ sold: 118, oversold: 2, loadFactor: 0.7973 });
  });

  it("shows a cabin with passengers but no seats rather than dropping it", () => {
    const inventory = flightInventory({
      capacity: A320,
      coupons: [tally("premium_economy", "confirmed", 3)],
      policy: DEFAULT_POLICY,
    });

    expect(inventory.cabins.map((cabin) => cabin.cabinClass)).toEqual([
      "business",
      "premium_economy",
      "economy",
    ]);
    expect(inventory.cabins[1]).toEqual({
      cabinClass: "premium_economy",
      capacity: 0,
      sold: 3,
      blocked: 0,
      available: 0,
      checkedIn: 0,
      standby: 0,
      infants: 0,
      oversold: 3,
      loadFactor: null,
    });
    expect(inventory.total.oversold).toBe(3);
  });

  it("leaves out a cabin with no seats and nobody travelling in it", () => {
    const inventory = flightInventory({
      capacity: A320,
      coupons: [tally("premium_economy", "cancelled", 2)],
      policy: DEFAULT_POLICY,
    });

    expect(inventory.cabins.map((cabin) => cabin.cabinClass)).toEqual(["business", "economy"]);
  });

  it("says when it is selling against the planned type", () => {
    const capacity = flightCapacity({
      flightType: "scheduled_passenger",
      aircraft: null,
      plannedTypeLayouts: [{ business: 16, economy: 132 }],
    });

    expect(flightInventory({ capacity, coupons: [], policy: NO_HOLD_BACK })).toMatchObject({
      capacitySource: "planned_type",
      provisional: true,
      total: { capacity: 148, blocked: 0, available: 148 },
    });
  });

  it("has no load factor without a capacity to divide by", () => {
    const inventory = flightInventory({
      capacity: { source: "none", seatsByCabin: {} },
      coupons: [],
      policy: DEFAULT_POLICY,
    });

    expect(inventory.cabins).toEqual([]);
    expect(inventory.total).toEqual({
      capacity: 0,
      sold: 0,
      blocked: 0,
      available: 0,
      checkedIn: 0,
      standby: 0,
      infants: 0,
      oversold: 0,
      loadFactor: null,
    });
  });
});

describe("flightLoad", () => {
  it("is the flight's total, with where its capacity comes from and no cabins", () => {
    const inventory = flightInventory({
      capacity: { source: "planned_type", seatsByCabin: { business: 16, economy: 132 } },
      coupons: [tally("economy", "confirmed", 30)],
      policy: DEFAULT_POLICY,
    });

    expect(flightLoad(inventory)).toEqual({
      ...inventory.total,
      capacitySource: "planned_type",
      provisional: true,
    });
  });
});

describe("combineInventories", () => {
  /** One flight with these seats and passengers, and nothing held back. */
  function sector(seatsByCabin: SeatsByCabin, coupons: CouponTally[] = []) {
    return flightInventory({
      capacity: { source: "aircraft", seatsByCabin },
      coupons,
      policy: NO_HOLD_BACK,
    });
  }

  it("adds each cabin across the flights, including one only some of them have", () => {
    const day = combineInventories([
      sector({ economy: 72 }, [tally("economy", "confirmed", 50)]),
      sector({ business: 16, economy: 132 }, [
        tally("business", "checked_in", 10),
        tally("economy", "confirmed", 100),
        tally("economy", "confirmed", 2, "infant"),
        tally("economy", "standby", 3),
      ]),
    ]);

    expect(day.cabins).toEqual([
      {
        cabinClass: "business",
        capacity: 16,
        sold: 10,
        blocked: 0,
        available: 6,
        checkedIn: 10,
        standby: 0,
        infants: 0,
        oversold: 0,
        loadFactor: 0.625,
      },
      {
        cabinClass: "economy",
        capacity: 204,
        sold: 150,
        blocked: 0,
        available: 54,
        checkedIn: 0,
        standby: 3,
        infants: 2,
        oversold: 0,
        loadFactor: 0.7353,
      },
    ]);
    expect(day.total).toEqual({
      capacity: 220,
      sold: 160,
      blocked: 0,
      available: 60,
      checkedIn: 10,
      standby: 3,
      infants: 2,
      oversold: 0,
      loadFactor: 0.7273,
    });
  });

  it("works the load factor out from the sums, not by averaging the flights'", () => {
    const day = combineInventories([
      sector({ economy: 10 }, [tally("economy", "confirmed", 10)]),
      sector({ economy: 190 }, [tally("economy", "confirmed", 38)]),
    ]);

    // 48 of 200 seats, not the 60% half-way between a full flight and a fifth-full one.
    expect(day.total.loadFactor).toBe(0.24);
    expect(day.cabins[0]?.loadFactor).toBe(0.24);
  });

  it("does not let one flight's spare seats offset another's oversold cabin", () => {
    const day = combineInventories([
      sector({ economy: 100 }, [tally("economy", "confirmed", 103)]),
      sector({ economy: 100 }, [tally("economy", "confirmed", 40)]),
    ]);

    expect(day.total).toMatchObject({ capacity: 200, sold: 143, available: 60, oversold: 3 });
  });

  it("brings the cabins out front to back, whatever order the flights come in", () => {
    const day = combineInventories([
      sector({ economy: 100 }),
      sector({ premium_economy: 20 }),
      sector({ business: 8 }),
    ]);

    expect(day.cabins.map((cabin) => cabin.cabinClass)).toEqual([
      "business",
      "premium_economy",
      "economy",
    ]);
  });

  it("has no cabins and no load factor when there are no flights", () => {
    expect(combineInventories([])).toEqual({
      cabins: [],
      total: {
        capacity: 0,
        sold: 0,
        blocked: 0,
        available: 0,
        checkedIn: 0,
        standby: 0,
        infants: 0,
        oversold: 0,
        loadFactor: null,
      },
    });
  });
});

describe("seatsOffSale", () => {
  it("counts a seat that is both unserviceable and blocked once", () => {
    const seats = [
      seat("1A", "business", { isServiceable: false }),
      seat("1C", "business"),
      seat("5A", "economy"),
      seat("5B", "economy"),
    ];

    expect(seatsOffSale(seats, [{ seatLabel: "1A" }, { seatLabel: "5B" }])).toEqual({
      business: 1,
      economy: 1,
    });
  });

  it("takes nothing off sale for a block on a seat the airframe does not have", () => {
    expect(seatsOffSale([seat("5A", "economy")], [{ seatLabel: "40K" }])).toEqual({});
    expect(seatsOffSale([], [{ seatLabel: "1A" }])).toEqual({});
  });
});

describe("compareSeatLabels", () => {
  it("orders labels by row, then across the row, with anything else last", () => {
    expect(["10A", "2C", "2A", "1F", "X1", "12B"].sort(compareSeatLabels)).toEqual([
      "1F",
      "2A",
      "2C",
      "10A",
      "12B",
      "X1",
    ]);
  });
});

describe("seatMap", () => {
  it("shows each seat as available, occupied, blocked or unserviceable", () => {
    const seats = [
      seat("1F", "business"),
      seat("1D", "business", { isServiceable: false }),
      seat("1C", "business"),
      seat("1A", "business"),
    ];

    const map = seatMap(
      seats,
      [coupon("c1", "1A", "business", "checked_in")],
      [block("b1", "1C")],
    );

    expect(map.seats.map((each) => [each.label, each.status])).toEqual([
      ["1A", "occupied"],
      ["1C", "blocked"],
      ["1D", "unserviceable"],
      ["1F", "available"],
    ]);
    expect(map.seats[0]?.occupant).toEqual({ couponId: "c1", couponStatus: "checked_in" });
    expect(map.seats[1]?.block).toEqual({
      blockId: "b1",
      reason: "Broken tray table",
      blockedById: null,
      blockedAt: "2026-12-14T08:00:00.000Z",
    });
    expect(map.unplaced).toEqual([]);
    expect(map.unplacedBlocks).toEqual([]);
  });

  it("shows a passenger on an unserviceable seat as occupied, and the seat as unserviceable", () => {
    const map = seatMap(
      [seat("1A", "business", { isServiceable: false })],
      [coupon("c1", "1A", "business")],
      [],
    );

    expect(map.seats[0]).toMatchObject({
      status: "occupied",
      isServiceable: false,
      occupant: { couponId: "c1", couponStatus: "confirmed" },
    });
  });

  it("gives a contested seat to the passenger who checked in, then the one ticketed, then by coupon", () => {
    const seats = [seat("5A", "economy")];

    const map = seatMap(
      seats,
      [
        coupon("c3", "5A", "economy", "held"),
        coupon("c2", "5A", "economy", "confirmed"),
        coupon("c1", "5A", "economy", "checked_in"),
      ],
      [],
    );
    expect(map.seats[0]?.occupant?.couponId).toBe("c1");
    expect(map.unplaced).toEqual([
      { couponId: "c2", seatLabel: "5A", cabinClass: "economy", reason: "taken" },
      { couponId: "c3", seatLabel: "5A", cabinClass: "economy", reason: "taken" },
    ]);

    const tie = seatMap(
      seats,
      [coupon("c9", "5A", "economy"), coupon("c4", "5A", "economy")],
      [],
    );
    expect(tie.seats[0]?.occupant?.couponId).toBe("c4");
  });

  it("lists a passenger whose seat this airframe lacks, or has in another cabin", () => {
    const map = seatMap(
      A319_SEATS,
      [
        coupon("c1", "4A", "business"),
        coupon("c2", "25F", "economy"),
        coupon("c3", "2C", "business"),
      ],
      [],
    );

    expect(map.unplaced).toEqual([
      { couponId: "c1", seatLabel: "4A", cabinClass: "business", reason: "cabin_changed" },
      { couponId: "c2", seatLabel: "25F", cabinClass: "economy", reason: "missing" },
    ]);
    expect(map.seats.find((each) => each.label === "2C")?.status).toBe("occupied");
    expect(map.seats.find((each) => each.label === "4A")?.status).toBe("available");
  });

  it("seats nobody on standby and nobody cancelled", () => {
    const map = seatMap(
      [seat("5A", "economy")],
      [coupon("c1", "5A", "economy", "standby"), coupon("c2", "5A", "economy", "cancelled")],
      [],
    );

    expect(map.seats[0]?.status).toBe("available");
    expect(map.unplaced).toEqual([]);
  });

  it("never lets a block take a seat from a passenger", () => {
    const map = seatMap(
      [seat("5A", "economy"), seat("5B", "economy")],
      [coupon("c1", "5A", "economy")],
      [block("b1", "5A"), block("b2", "9Z"), block("b3", "5B", { cabinClass: "business" })],
    );

    expect(map.seats.map((each) => each.status)).toEqual(["occupied", "available"]);
    expect(map.unplacedBlocks).toEqual([
      { blockId: "b1", seatLabel: "5A", reason: "taken" },
      { blockId: "b3", seatLabel: "5B", reason: "cabin_changed" },
      { blockId: "b2", seatLabel: "9Z", reason: "missing" },
    ]);
  });

  it("runs from the front of the aircraft to the back", () => {
    const map = seatMap([...A320_SEATS].reverse(), [], []);

    expect(map.seats).toHaveLength(148);
    expect(map.seats[0]?.label).toBe("1A");
    expect(map.seats.at(-1)?.label).toBe("26F");
  });
});

describe("remapSeats", () => {
  it("keeps passengers in their seat label on the new airframe, in the cabin they are booked in", () => {
    const remap = remapSeats(
      [
        coupon("c1", "2C", "business", "checked_in"),
        coupon("c2", "4A", "business"),
        coupon("c3", "12D", "economy"),
        coupon("c4", "25F", "economy", "held"),
      ],
      [],
      A319_SEATS,
    );

    expect(remap.kept).toEqual([
      { couponId: "c1", seatLabel: "2C", seatId: "a319-2C" },
      { couponId: "c3", seatLabel: "12D", seatId: "a319-12D" },
    ]);
    expect(remap.orphaned).toEqual([
      { couponId: "c2", seatLabel: "4A", cabinClass: "business", reason: "cabin_changed" },
      { couponId: "c4", seatLabel: "25F", cabinClass: "economy", reason: "missing" },
    ]);
  });

  it("does not move a passenger onto a seat that cannot be sat in", () => {
    const seats = A319_SEATS.map((each) =>
      each.label === "12D" ? { ...each, isServiceable: false } : each,
    );

    const remap = remapSeats([coupon("c3", "12D", "economy")], [], seats);

    expect(remap.kept).toEqual([]);
    expect(remap.orphaned).toEqual([
      { couponId: "c3", seatLabel: "12D", cabinClass: "economy", reason: "unserviceable" },
    ]);
  });

  it("carries blocks over by label, after the passengers", () => {
    const remap = remapSeats(
      [coupon("c1", "10A", "economy")],
      [
        block("b1", "10A"),
        block("b2", "11B", { cabinClass: "economy" }),
        block("b3", "4C", { cabinClass: "business" }),
        block("b4", "30A", { cabinClass: "economy" }),
        block("b5", "3D"),
      ],
      A319_SEATS,
    );

    expect(remap.blocksKept).toEqual([
      { blockId: "b5", seatLabel: "3D", seatId: "a319-3D" },
      { blockId: "b2", seatLabel: "11B", seatId: "a319-11B" },
    ]);
    expect(remap.blocksDropped).toEqual([
      { blockId: "b3", seatLabel: "4C", reason: "cabin_changed" },
      { blockId: "b1", seatLabel: "10A", reason: "taken" },
      { blockId: "b4", seatLabel: "30A", reason: "missing" },
    ]);
  });

  it("gives the same answer whatever order its inputs arrive in", () => {
    const coupons = [
      coupon("c1", "2C", "business"),
      coupon("c2", "2C", "business"),
      coupon("c3", "12D", "economy", "checked_in"),
      coupon("c4", "12D", "economy"),
    ];
    const blocks = [
      block("b1", "11B"),
      block("b2", "11B", { blockedAt: "2026-12-14T07:00:00.000Z" }),
    ];

    const forward = remapSeats(coupons, blocks, A319_SEATS);
    const backward = remapSeats(
      [...coupons].reverse(),
      [...blocks].reverse(),
      [...A319_SEATS].reverse(),
    );

    expect(backward).toEqual(forward);
    expect(forward.kept.map((each) => each.couponId)).toEqual(["c1", "c3"]);
    // The block placed first keeps the seat.
    expect(forward.blocksKept).toEqual([
      { blockId: "b2", seatLabel: "11B", seatId: "a319-11B" },
    ]);
  });
});

describe("seatChange", () => {
  /** A passenger in `seatLabel` on the A320, or owed it where `seatId` is null. */
  function holder(
    couponId: string,
    seatLabel: string,
    cabinClass: CabinClass,
    options: { status?: CouponStatus; seatId?: string | null } = {},
  ): SeatHolder {
    return {
      ...coupon(couponId, seatLabel, cabinClass, options.status),
      seatId: options.seatId === undefined ? `a320-${seatLabel}` : options.seatId,
    };
  }

  it("moves each passenger onto the seat with their label, and clears the rest with the label kept", () => {
    const change = seatChange(
      {
        holders: [
          holder("c1", "2C", "business"),
          holder("c2", "4A", "business", { status: "checked_in" }),
          holder("c3", "12D", "economy"),
          holder("c4", "25F", "economy", { status: "held" }),
        ],
        blocks: [],
      },
      A319_SEATS,
      true,
    );

    expect(change.seated).toEqual([
      { couponId: "c1", seatLabel: "2C", seatId: "a319-2C" },
      { couponId: "c3", seatLabel: "12D", seatId: "a319-12D" },
    ]);
    // Row 4 is economy on the A319, and it has no row 25.
    expect(change.unseated).toEqual([
      {
        couponId: "c2",
        seatLabel: "4A",
        cabinClass: "business",
        reason: "cabin_changed",
        checkedIn: true,
      },
      {
        couponId: "c4",
        seatLabel: "25F",
        cabinClass: "economy",
        reason: "missing",
        checkedIn: false,
      },
    ]);
    expect(change.reseated).toBe(0);
    expect(change.stillUnseated).toBe(0);
  });

  it("does not count a passenger already waiting for a seat as losing one", () => {
    // Left without a seat by an earlier change: 25F on an A319. Moving to an
    // A320 gives them 25F back; moving to another A319 leaves them waiting.
    const waiting = holder("c4", "25F", "economy", { seatId: null });

    const back = seatChange({ holders: [waiting], blocks: [] }, A320_SEATS, true);
    expect(back.seated).toEqual([{ couponId: "c4", seatLabel: "25F", seatId: "a320-25F" }]);
    expect(back.reseated).toBe(1);
    expect(back.unseated).toEqual([]);

    const still = seatChange({ holders: [waiting], blocks: [] }, A319_SEATS, true);
    expect(still.unseated).toEqual([]);
    expect(still.stillUnseated).toBe(1);
  });

  it("counts every label it cannot honour as a lost seat on a flight with no airframe", () => {
    // Released: nobody sits anywhere, and the label is the seat they are owed.
    const change = seatChange(
      {
        holders: [
          holder("c1", "2C", "business", { seatId: null }),
          holder("c4", "25F", "economy", { seatId: null }),
        ],
        blocks: [],
      },
      A319_SEATS,
      false,
    );

    expect(change.seated).toEqual([{ couponId: "c1", seatLabel: "2C", seatId: "a319-2C" }]);
    expect(change.unseated.map((passenger) => passenger.seatLabel)).toEqual(["25F"]);
    expect(change.reseated).toBe(0);
    expect(change.stillUnseated).toBe(0);
  });

  it("moves each block to the seat with its label, and lifts the ones with none", () => {
    const change = seatChange(
      {
        holders: [],
        blocks: [
          block("b1", "3D", { cabinClass: "business" }),
          block("b2", "4C", { cabinClass: "business" }),
          block("b3", "26A", { cabinClass: "economy" }),
        ],
      },
      A319_SEATS,
      true,
    );

    expect(change.blocksMoved).toEqual([{ blockId: "b1", seatLabel: "3D", seatId: "a319-3D" }]);
    expect(change.blocksLifted).toEqual([
      { blockId: "b2", seatLabel: "4C", reason: "cabin_changed" },
      { blockId: "b3", seatLabel: "26A", reason: "missing" },
    ]);
  });
});
