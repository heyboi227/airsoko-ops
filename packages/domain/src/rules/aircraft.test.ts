import { describe, expect, it } from "vitest";
import { DEFAULT_POLICY } from "../policy.ts";
import {
  evaluateAircraftAssignment,
  evaluateRotationAssignment,
  evaluateWithdrawAircraft,
  type AssignAircraftContext,
  type CandidateAircraft,
  type SectorToFly,
} from "./aircraft.ts";
import { isBlocking, type CabinClass, type CouponStatus } from "@airsoko/contracts";
import { decide } from "../intent.ts";
import type { FlightSeating, LayoutSeat, SeatBlockFacts, SeatHolder } from "../inventory.ts";

const BEG = { latitude: 44.8184, longitude: 20.3091 };
const VIE = { latitude: 48.1103, longitude: 16.5697 };
const JFK = { latitude: 40.6413, longitude: -73.7781 };

const NOW = "2026-08-30T06:00:00.000Z";

function narrowBody(overrides: Partial<CandidateAircraft> = {}): CandidateAircraft {
  return {
    id: "11111111-1111-5111-8111-111111111111",
    registration: "YU-APE",
    serviceability: "in_service",
    typeCode: "A320",
    typeRating: "A320",
    bodyType: "narrow_body",
    rangeNm: 3300,
    minimumTurnaroundMinutes: 35,
    seatCapacity: 148,
    seatsByCabin: { business: 16, economy: 132 },
    totalHours: 30_000,
    totalCycles: 12_000,
    maintenance: {
      nextCheckType: "a_check",
      nextCheckDueAt: "2026-12-01T00:00:00.000Z",
      nextCheckDueHours: 31_000,
      nextCheckDueCycles: 13_000,
      totalHours: 30_000,
      totalCycles: 12_000,
    },
    ...overrides,
  };
}

function sector(overrides: Partial<SectorToFly> = {}): SectorToFly {
  return {
    flightId: "22222222-2222-5222-8222-222222222222",
    flightNumber: "SO200",
    originIata: "BEG",
    destinationIata: "VIE",
    origin: BEG,
    destination: VIE,
    scheduledDeparture: "2026-08-30T08:00:00.000Z",
    scheduledArrival: "2026-08-30T09:05:00.000Z",
    soldByCabin: {},
    ...overrides,
  };
}

function context(overrides: Partial<AssignAircraftContext> = {}): AssignAircraftContext {
  return {
    now: NOW,
    policy: DEFAULT_POLICY,
    commitments: [],
    maintenanceWindows: [],
    ...overrides,
  };
}

const codes = (evaluation: { findings: { code: string }[] }) =>
  evaluation.findings.map((finding) => finding.code);

describe("aircraft assignment", () => {
  it("accepts a serviceable aircraft with a clear diary", () => {
    const result = evaluateAircraftAssignment(narrowBody(), sector(), context());
    expect(result.findings).toHaveLength(0);
    expect(isBlocking(result.findings)).toBe(false);
    // The operator still learns what it does.
    expect(result.consequences.map((c) => c.kind)).toContain("aircraft_assigned");
  });

  // --- The Phase 2 gate ----------------------------------------------------

  it.each(["maintenance", "stored", "out_of_service"] as const)(
    "refuses an aircraft that is %s",
    (serviceability) => {
      const result = evaluateAircraftAssignment(
        narrowBody({ serviceability }),
        sector(),
        context(),
      );
      expect(isBlocking(result.findings)).toBe(true);
      expect(codes(result)).toContain("AIRCRAFT_UNAVAILABLE");
    },
  );

  it("names the aircraft and the reason rather than refusing generically", () => {
    const result = evaluateAircraftAssignment(
      narrowBody({ registration: "YU-APD", serviceability: "maintenance" }),
      sector(),
      context(),
    );
    const finding = result.findings.find((f) => f.code === "AIRCRAFT_UNAVAILABLE");
    expect(finding?.detail).toContain("YU-APD");
    expect(finding?.detail).toContain("maintenance");
    expect(finding?.detail).toContain("SO200");
  });

  // --- Diary conflicts -----------------------------------------------------

  it("blocks an overlapping sector", () => {
    const result = evaluateAircraftAssignment(
      narrowBody(),
      sector(),
      context({
        commitments: [
          {
            flightId: "33333333-3333-5333-8333-333333333333",
            flightNumber: "SO118",
            originIata: "BEG",
            destinationIata: "FCO",
            departure: "2026-08-30T08:30:00.000Z",
            arrival: "2026-08-30T10:00:00.000Z",
          },
        ],
      }),
    );
    expect(codes(result)).toContain("AIRCRAFT_OVERLAPPING_ASSIGNMENT");
    expect(isBlocking(result.findings)).toBe(true);
  });

  it("blocks a turnaround shorter than the type's minimum", () => {
    const result = evaluateAircraftAssignment(
      narrowBody(),
      sector(),
      context({
        commitments: [
          {
            flightId: "33333333-3333-5333-8333-333333333333",
            flightNumber: "SO101",
            originIata: "SJJ",
            destinationIata: "BEG",
            departure: "2026-08-30T06:30:00.000Z",
            // Lands 20 minutes before departure; an A320 needs 35.
            arrival: "2026-08-30T07:40:00.000Z",
          },
        ],
      }),
    );
    const finding = result.findings.find((f) => f.code === "AIRCRAFT_INSUFFICIENT_TURNAROUND");
    expect(finding?.severity).toBe("blocking");
    expect(finding?.detail).toContain("35 minutes");
  });

  it("warns, rather than blocks, on a turnaround that is merely tight", () => {
    const result = evaluateAircraftAssignment(
      narrowBody(),
      sector(),
      context({
        commitments: [
          {
            flightId: "33333333-3333-5333-8333-333333333333",
            flightNumber: "SO101",
            originIata: "SJJ",
            destinationIata: "BEG",
            departure: "2026-08-30T06:00:00.000Z",
            // 40 minutes: above the 35 minimum, inside the 15-minute margin.
            arrival: "2026-08-30T07:20:00.000Z",
          },
        ],
      }),
    );
    const finding = result.findings.find((f) => f.code === "AIRCRAFT_INSUFFICIENT_TURNAROUND");
    expect(finding?.severity).toBe("warning");
    expect(isBlocking(result.findings)).toBe(false);
  });

  it("blocks an aircraft that would have to be in two places", () => {
    const result = evaluateAircraftAssignment(
      narrowBody(),
      sector(),
      context({
        commitments: [
          {
            flightId: "33333333-3333-5333-8333-333333333333",
            flightNumber: "SO301",
            originIata: "CDG",
            // Lands at Paris, but the new sector departs Belgrade.
            destinationIata: "CDG",
            departure: "2026-08-30T04:00:00.000Z",
            arrival: "2026-08-30T06:30:00.000Z",
          },
        ],
      }),
    );
    expect(codes(result)).toContain("AIRCRAFT_IMPOSSIBLE_REPOSITIONING");
    expect(isBlocking(result.findings)).toBe(true);
  });

  it("blocks a sector that runs through booked maintenance", () => {
    const result = evaluateAircraftAssignment(
      narrowBody(),
      sector(),
      context({
        maintenanceWindows: [
          {
            id: "44444444-4444-5444-8444-444444444444",
            checkType: "a_check",
            start: "2026-08-30T07:00:00.000Z",
            end: "2026-08-30T19:00:00.000Z",
          },
        ],
      }),
    );
    expect(isBlocking(result.findings)).toBe(true);
    expect(result.findings.some((f) => f.detail.includes("a check"))).toBe(true);
  });

  // --- Physics -------------------------------------------------------------

  it("blocks a turboprop sent transatlantic", () => {
    const atr = narrowBody({
      registration: "YU-ALA",
      typeCode: "AT76",
      rangeNm: 825,
      seatCapacity: 72,
      seatsByCabin: { economy: 72 },
    });
    const result = evaluateAircraftAssignment(
      atr,
      sector({ destinationIata: "JFK", destination: JFK, flightNumber: "SO500" }),
      context(),
    );
    const finding = result.findings.find((f) => f.code === "AIRCRAFT_RANGE_INSUFFICIENT");
    expect(finding?.severity).toBe("blocking");
    // The numbers are in the message, not just the verdict.
    expect(finding?.detail).toMatch(/nm/);
  });

  it("allows a long-haul type on the same sector", () => {
    const widebody = narrowBody({
      registration: "YU-ARA",
      typeCode: "A332",
      rangeNm: 7250,
      minimumTurnaroundMinutes: 75,
      seatCapacity: 249,
      seatsByCabin: { business: 20, premium_economy: 21, economy: 208 },
    });
    const result = evaluateAircraftAssignment(
      widebody,
      sector({ destinationIata: "JFK", destination: JFK, flightNumber: "SO500" }),
      context(),
    );
    expect(codes(result)).not.toContain("AIRCRAFT_RANGE_INSUFFICIENT");
  });

  // --- Capacity, which is Scenario F ---------------------------------------

  it("blocks when total seats sold exceed the airframe", () => {
    const result = evaluateAircraftAssignment(
      narrowBody({ seatCapacity: 126, seatsByCabin: { business: 12, economy: 114 } }),
      sector({ soldByCabin: { business: 10, economy: 130 } }),
      context(),
    );
    const finding = result.findings.find((f) => f.code === "AIRCRAFT_CAPACITY_BELOW_SOLD");
    expect(finding?.severity).toBe("blocking");
    expect(finding?.title).toContain("14");
  });

  it("blocks a cabin shortfall even when the total would fit", () => {
    // 140 sold against 148 seats overall, but business is oversold 20 into 16.
    const result = evaluateAircraftAssignment(
      narrowBody(),
      sector({ soldByCabin: { business: 20, economy: 120 } }),
      context(),
    );
    expect(codes(result)).toContain("AIRCRAFT_CABIN_CAPACITY_BELOW_SOLD");
    expect(codes(result)).not.toContain("AIRCRAFT_CAPACITY_BELOW_SOLD");
    expect(isBlocking(result.findings)).toBe(true);
  });

  it("names each short cabin with its own shortfall, front to back", () => {
    // An A320's passengers offered an A319: 14 business into 12, 123 economy
    // into 114. Counted economy first, as a loader may hand them over.
    const result = evaluateAircraftAssignment(
      narrowBody({
        registration: "YU-APB",
        typeCode: "A319",
        seatCapacity: 126,
        seatsByCabin: { business: 12, economy: 114 },
      }),
      sector({ soldByCabin: { economy: 123, business: 14 } }),
      context(),
    );

    const total = result.findings.find((f) => f.code === "AIRCRAFT_CAPACITY_BELOW_SOLD");
    expect(total?.title).toBe("11 passengers more than seats");

    const cabins = result.findings.filter(
      (f) => f.code === "AIRCRAFT_CABIN_CAPACITY_BELOW_SOLD",
    );
    expect(cabins.map((f) => f.severity)).toEqual(["blocking", "blocking"]);
    expect(cabins.map((f) => f.title)).toEqual([
      "Business: 2 passengers more than seats",
      "Economy: 9 passengers more than seats",
    ]);
    expect(cabins[0]?.detail).toContain(
      "YU-APB has 12 business seats against 14 sold on SO200",
    );
    expect(cabins[1]?.detail).toContain("114 economy seats against 123 sold");
    expect(cabins[1]?.detail).toContain("9 short");
  });

  it("does not name a cabin that still seats its passengers", () => {
    const result = evaluateAircraftAssignment(
      narrowBody({ seatCapacity: 126, seatsByCabin: { business: 12, economy: 114 } }),
      sector({ soldByCabin: { business: 14, economy: 100 } }),
      context(),
    );
    const cabins = result.findings.filter(
      (f) => f.code === "AIRCRAFT_CABIN_CAPACITY_BELOW_SOLD",
    );
    expect(cabins.map((f) => f.title)).toEqual(["Business: 2 passengers more than seats"]);
  });

  it("says so when the airframe has no such cabin at all", () => {
    const result = evaluateAircraftAssignment(
      narrowBody({
        registration: "YU-ALA",
        typeCode: "AT76",
        seatCapacity: 72,
        seatsByCabin: { economy: 72 },
      }),
      sector({ soldByCabin: { business: 6, economy: 60 } }),
      context(),
    );
    const cabin = result.findings.find((f) => f.code === "AIRCRAFT_CABIN_CAPACITY_BELOW_SOLD");
    expect(cabin?.title).toBe("Business: 6 passengers more than seats");
    expect(cabin?.detail).toContain("YU-ALA has no business cabin");
    expect(cabin?.detail).toContain("6 seats sold in business");
  });

  // --- Maintenance limits --------------------------------------------------

  it("warns when a check is approaching", () => {
    const result = evaluateAircraftAssignment(
      narrowBody({
        maintenance: {
          nextCheckType: "a_check",
          nextCheckDueAt: "2026-09-05T00:00:00.000Z",
          nextCheckDueHours: null,
          nextCheckDueCycles: null,
          totalHours: 30_000,
          totalCycles: 12_000,
        },
      }),
      sector(),
      context(),
    );
    const finding = result.findings.find((f) => f.code === "MAINTENANCE_LIMIT_APPROACHING");
    expect(finding?.severity).toBe("warning");
    expect(isBlocking(result.findings)).toBe(false);
  });

  it("blocks when a check is already overdue", () => {
    const result = evaluateAircraftAssignment(
      narrowBody({
        maintenance: {
          nextCheckType: "c_check",
          nextCheckDueAt: "2026-08-01T00:00:00.000Z",
          nextCheckDueHours: null,
          nextCheckDueCycles: null,
          totalHours: 30_000,
          totalCycles: 12_000,
        },
      }),
      sector(),
      context(),
    );
    expect(codes(result)).toContain("MAINTENANCE_LIMIT_EXCEEDED");
    expect(isBlocking(result.findings)).toBe(true);
  });

  it("catches an hours limit even when the calendar is comfortable", () => {
    const result = evaluateAircraftAssignment(
      narrowBody({
        totalHours: 30_990,
        maintenance: {
          nextCheckType: "a_check",
          nextCheckDueAt: "2027-06-01T00:00:00.000Z",
          nextCheckDueHours: 31_000,
          nextCheckDueCycles: 99_000,
          totalHours: 30_990,
          totalCycles: 12_000,
        },
      }),
      sector(),
      context(),
    );
    const finding = result.findings.find((f) => f.code === "MAINTENANCE_LIMIT_APPROACHING");
    expect(finding?.detail).toContain("flight hours");
  });

  it("reports several problems at once rather than stopping at the first", () => {
    const result = evaluateAircraftAssignment(
      narrowBody({ serviceability: "maintenance", rangeNm: 400 }),
      sector({ destinationIata: "JFK", destination: JFK, soldByCabin: { economy: 500 } }),
      context(),
    );
    expect(codes(result)).toEqual(
      expect.arrayContaining([
        "AIRCRAFT_UNAVAILABLE",
        "AIRCRAFT_RANGE_INSUFFICIENT",
        "AIRCRAFT_CAPACITY_BELOW_SOLD",
      ]),
    );
  });
});

// --- Capacity against the airframe on the sector now ------------------------

/** The A320 flying the sector today. */
const FLYING_NOW = {
  id: "55555555-5555-5555-8555-555555555555",
  registration: "YU-APF",
  seatsByCabin: { business: 16, economy: 132 },
};

/** The next size down: an A319. */
function a319(overrides: Partial<CandidateAircraft> = {}): CandidateAircraft {
  return narrowBody({
    id: "66666666-6666-5666-8666-666666666666",
    registration: "YU-APB",
    typeCode: "A319",
    seatCapacity: 126,
    seatsByCabin: { business: 12, economy: 114 },
    ...overrides,
  });
}

const findingsOf = (
  evaluation: { findings: { code: string; severity: string }[] },
  code: string,
) => evaluation.findings.filter((finding) => finding.code === code);

describe("capacity against the airframe flying the sector now", () => {
  it("warns rather than refuses when a tail the same size carries an oversale over", () => {
    // Two passengers more than an A320 seats in economy, onto another A320.
    const result = evaluateAircraftAssignment(
      narrowBody(),
      sector({ soldByCabin: { business: 16, economy: 134 }, currentAircraft: FLYING_NOW }),
      context(),
    );

    expect(isBlocking(result.findings)).toBe(false);
    const total = findingsOf(result, "AIRCRAFT_CAPACITY_BELOW_SOLD");
    expect(total.map((finding) => finding.severity)).toEqual(["warning"]);
    expect(result.findings.find((f) => f.code === "AIRCRAFT_CAPACITY_BELOW_SOLD")?.title).toBe(
      "Still 2 passengers more than seats",
    );

    const cabin = result.findings.find((f) => f.code === "AIRCRAFT_CABIN_CAPACITY_BELOW_SOLD");
    expect(cabin?.severity).toBe("warning");
    expect(cabin?.title).toBe("Economy: still 2 passengers more than seats");
    expect(cabin?.detail).toContain("YU-APE has 132 economy seats against 134 sold on SO200");
    expect(cabin?.detail).toContain("YU-APF is 2 short there now");
    // Carried over is still a decision somebody signs for.
    expect(
      decide("flight.assign_aircraft", result, { acknowledgedWarnings: [] }).preview
        .requiresAcknowledgement,
    ).toEqual(["AIRCRAFT_CAPACITY_BELOW_SOLD", "AIRCRAFT_CABIN_CAPACITY_BELOW_SOLD"]);
  });

  it("refuses a change that makes a shortfall the flight already has deeper", () => {
    const result = evaluateAircraftAssignment(
      a319(),
      sector({ soldByCabin: { business: 16, economy: 134 }, currentAircraft: FLYING_NOW }),
      context(),
    );

    const total = result.findings.find((f) => f.code === "AIRCRAFT_CAPACITY_BELOW_SOLD");
    expect(total?.severity).toBe("blocking");
    expect(total?.title).toBe("24 passengers more than seats");
    expect(total?.detail).toContain("YU-APF has 148, 2 short already");

    const cabins = result.findings.filter(
      (f) => f.code === "AIRCRAFT_CABIN_CAPACITY_BELOW_SOLD",
    );
    expect(cabins.map((f) => [f.severity, f.title])).toEqual([
      ["blocking", "Business: 4 passengers more than seats"],
      ["blocking", "Economy: 20 passengers more than seats"],
    ]);
    // Business was full, not short: nothing to say it was short already.
    expect(cabins[0]?.detail).not.toContain("already");
    expect(cabins[1]?.detail).toContain("YU-APF is 2 short there already");
  });

  it("judges each cabin on its own: one carried over, another made short", () => {
    // Business is two over on the A320 and stays two over; economy fits the
    // A320 and not the candidate.
    const result = evaluateAircraftAssignment(
      narrowBody({ seatCapacity: 134, seatsByCabin: { business: 16, economy: 118 } }),
      sector({ soldByCabin: { business: 18, economy: 120 }, currentAircraft: FLYING_NOW }),
      context(),
    );

    const cabins = result.findings.filter(
      (f) => f.code === "AIRCRAFT_CABIN_CAPACITY_BELOW_SOLD",
    );
    expect(cabins.map((f) => [f.severity, f.title])).toEqual([
      ["warning", "Business: still 2 passengers more than seats"],
      ["blocking", "Economy: 2 passengers more than seats"],
    ]);
    expect(isBlocking(result.findings)).toBe(true);
  });

  it("has nothing to carry over on a flight with no airframe", () => {
    // Otherwise releasing the tail and assigning a smaller one would be a way
    // round the refusal.
    const result = evaluateAircraftAssignment(
      narrowBody(),
      sector({ soldByCabin: { business: 16, economy: 134 }, currentAircraft: null }),
      context(),
    );
    const cabin = result.findings.find((f) => f.code === "AIRCRAFT_CABIN_CAPACITY_BELOW_SOLD");
    expect(cabin?.severity).toBe("blocking");
    expect(cabin?.title).toBe("Economy: 2 passengers more than seats");
  });

  it("says nothing about seats sold when the airframe already flies the sector", () => {
    // Offered again to carry it onto the return leg: this sector's seats do
    // not change.
    const result = evaluateAircraftAssignment(
      narrowBody(),
      sector({
        soldByCabin: { business: 16, economy: 134 },
        currentAircraft: { ...FLYING_NOW, id: narrowBody().id, registration: "YU-APE" },
      }),
      context(),
    );
    expect(codes(result)).not.toContain("AIRCRAFT_CAPACITY_BELOW_SOLD");
    expect(codes(result)).not.toContain("AIRCRAFT_CABIN_CAPACITY_BELOW_SOLD");
  });
});

// --- Seats on an aircraft change --------------------------------------------

/** Physical seats, cabin by cabin: [cabin, first row, last row, letters]. */
function layout(
  tail: string,
  cabins: readonly (readonly [CabinClass, number, number, string])[],
): LayoutSeat[] {
  return cabins.flatMap(([cabinClass, from, to, letters]) => {
    const seats: LayoutSeat[] = [];
    for (let row = from; row <= to; row += 1) {
      for (const letter of letters) {
        seats.push({
          seatId: `${tail}-${row}${letter}`,
          label: `${row}${letter}`,
          row,
          letter,
          cabinClass,
          isWindow: false,
          isAisle: false,
          isExitRow: false,
          isExtraLegroom: false,
          isServiceable: true,
        });
      }
    }
    return seats;
  });
}

// Row 4 is business on the A320 and economy on the A319, which ends at row 22.
const A319_SEATS = layout("a319", [
  ["business", 1, 3, "ACDF"],
  ["economy", 4, 22, "ABCDEF"],
]);

function holder(
  couponId: string,
  seatLabel: string,
  cabinClass: CabinClass,
  status: CouponStatus = "confirmed",
): SeatHolder {
  return { couponId, seatLabel, cabinClass, status, seatId: `a320-${seatLabel}` };
}

function seatBlock(blockId: string, seatLabel: string, cabinClass: CabinClass): SeatBlockFacts {
  return {
    blockId,
    seatLabel,
    reason: "Held for operational use",
    blockedById: null,
    blockedAt: "2026-08-29T08:00:00.000Z",
    cabinClass,
  };
}

/** SO200 on the A320, with these passengers and blocks in seats. */
function seatedSector(seating: FlightSeating, overrides: Partial<SectorToFly> = {}) {
  return sector({ soldByCabin: {}, currentAircraft: FLYING_NOW, seating, ...overrides });
}

describe("carrying the seats onto another airframe", () => {
  const seating: FlightSeating = {
    holders: [
      holder("c1", "2C", "business"),
      holder("c2", "4A", "business", "checked_in"),
      holder("c3", "12D", "economy"),
      holder("c4", "25F", "economy", "held"),
    ],
    blocks: [seatBlock("b1", "3D", "business"), seatBlock("b2", "26A", "economy")],
  };

  it("names the passengers the new airframe cannot seat, by seat number and reason", () => {
    const result = evaluateAircraftAssignment(
      a319(),
      seatedSector(seating),
      context({ layout: A319_SEATS }),
    );

    const orphaned = result.findings.filter((f) => f.code === "SEAT_ASSIGNMENTS_ORPHANED");
    expect(orphaned).toHaveLength(1);
    const [finding] = orphaned;
    expect(finding?.severity).toBe("warning");
    expect(finding?.title).toBe("2 passengers on SO200 to re-seat");
    // About the flight, so the alert it becomes opens the flight.
    expect(finding?.subject).toEqual({
      kind: "flight",
      id: "22222222-2222-5222-8222-222222222222",
      label: "SO200",
    });
    expect(finding?.detail).toContain("In another cabin on YU-APB: 4A.");
    expect(finding?.detail).toContain("Not on YU-APB at all: 25F.");
    expect(finding?.detail).toContain("1 of them has checked in");
    expect(finding?.detail).toContain("keep their seat numbers");

    const cleared = result.consequences.find((c) => c.kind === "seat_assignments_cleared");
    expect(cleared?.count).toBe(2);
    expect(cleared?.summary).toContain("2 keep the same seat on YU-APB");

    const lifted = result.consequences.find((c) => c.kind === "seat_blocks_lifted");
    expect(lifted?.count).toBe(1);
    expect(lifted?.summary).toContain("26A");
  });

  it("keeps quiet about seats when everybody keeps theirs", () => {
    const result = evaluateAircraftAssignment(
      a319(),
      seatedSector({
        holders: [holder("c1", "2C", "business"), holder("c3", "12D", "economy")],
        blocks: [],
      }),
      context({ layout: A319_SEATS }),
    );
    expect(codes(result)).not.toContain("SEAT_ASSIGNMENTS_ORPHANED");
    expect(result.consequences.map((c) => c.kind)).not.toContain("seat_assignments_cleared");
    expect(result.consequences.map((c) => c.kind)).not.toContain("seat_blocks_lifted");
  });

  it("does not name a passenger an earlier change already left without a seat", () => {
    const waiting = { ...holder("c4", "25F", "economy"), seatId: null };
    const result = evaluateAircraftAssignment(
      a319(),
      seatedSector({ holders: [waiting], blocks: [] }),
      context({ layout: A319_SEATS }),
    );
    expect(codes(result)).not.toContain("SEAT_ASSIGNMENTS_ORPHANED");
  });

  it("counts a seat number held on a flight with no airframe as a seat to lose", () => {
    // Released earlier: the passenger holds 25F and sits nowhere yet.
    const pending = { ...holder("c4", "25F", "economy"), seatId: null };
    const result = evaluateAircraftAssignment(
      a319(),
      seatedSector({ holders: [pending], blocks: [] }, { currentAircraft: null }),
      context({ layout: A319_SEATS }),
    );
    expect(result.findings.find((f) => f.code === "SEAT_ASSIGNMENTS_ORPHANED")?.title).toBe(
      "1 passenger on SO200 to re-seat",
    );
  });

  it("names the first few seat numbers, then how many more", () => {
    const back = layout("a320", [["economy", 23, 26, "ABCDEF"]]).map((seat) =>
      holder(`c-${seat.label}`, seat.label, "economy"),
    );
    const result = evaluateAircraftAssignment(
      a319(),
      seatedSector({ holders: back, blocks: [] }),
      context({ layout: A319_SEATS }),
    );
    const finding = result.findings.find((f) => f.code === "SEAT_ASSIGNMENTS_ORPHANED");
    expect(finding?.title).toBe("24 passengers on SO200 to re-seat");
    expect(finding?.detail).toContain(
      "Not on YU-APB at all: 23A, 23B, 23C, 23D, 23E, 23F and 18 more.",
    );
  });

  it("says nothing about seats when the airframe does not change, or none are given", () => {
    const same = evaluateAircraftAssignment(
      a319(),
      seatedSector(seating, { currentAircraft: { ...FLYING_NOW, id: a319().id } }),
      context({ layout: A319_SEATS }),
    );
    expect(codes(same)).not.toContain("SEAT_ASSIGNMENTS_ORPHANED");

    const unknown = evaluateAircraftAssignment(a319(), seatedSector(seating), context());
    expect(codes(unknown)).not.toContain("SEAT_ASSIGNMENTS_ORPHANED");
  });
});

describe("withdrawing an aircraft", () => {
  it("says nothing when the airframe flies nothing", () => {
    const result = evaluateWithdrawAircraft(
      { id: "11111111-1111-5111-8111-111111111111", registration: "YU-APE" },
      "maintenance",
      [],
    );
    expect(result.findings).toHaveLength(0);
  });

  it("warns with the flights that lose their aircraft", () => {
    const result = evaluateWithdrawAircraft(
      { id: "11111111-1111-5111-8111-111111111111", registration: "YU-APE" },
      "maintenance",
      [
        {
          flightId: "a1111111-1111-5111-8111-111111111111",
          flightNumber: "SO200",
          originIata: "BEG",
          destinationIata: "VIE",
          departure: "2026-08-30T08:00:00.000Z",
          arrival: "2026-08-30T09:05:00.000Z",
        },
        {
          flightId: "a2222222-2222-5222-8222-222222222222",
          flightNumber: "SO201",
          originIata: "VIE",
          destinationIata: "BEG",
          departure: "2026-08-30T10:00:00.000Z",
          arrival: "2026-08-30T11:05:00.000Z",
        },
      ],
    );

    const finding = result.findings[0];
    expect(finding?.severity).toBe("warning");
    expect(finding?.detail).toContain("SO200");
    expect(finding?.detail).toContain("SO201");
    expect(finding?.related).toHaveLength(2);
    expect(result.consequences.map((c) => c.kind)).toContain("aircraft_released");
  });
});
describe("only the adjacent sectors decide where the aircraft is", () => {
  // The rotation SO310 flew before this phase existed: a normal operating day
  // for one tail. Assigning it to a sector inside its own chain must reason
  // about the flight either side, not about every flight it happens to fly.
  it("ignores commitments that are not next to the sector", () => {
    const evaluation = evaluateAircraftAssignment(
      narrowBody(),
      sector({
        originIata: "BEG",
        destinationIata: "VIE",
        origin: BEG,
        destination: VIE,
        scheduledDeparture: "2026-08-30T08:00:00.000Z",
        scheduledArrival: "2026-08-30T09:05:00.000Z",
      }),
      context({
        commitments: [
          // Yesterday evening, ending far away. Irrelevant: the sector before
          // this one already brought the aircraft to BEG.
          {
            flightId: "aaaaaaaa-0000-5000-8000-000000000001",
            flightNumber: "SO901",
            originIata: "BEG",
            destinationIata: "ATH",
            departure: "2026-08-29T16:00:00.000Z",
            arrival: "2026-08-29T18:00:00.000Z",
          },
          {
            flightId: "aaaaaaaa-0000-5000-8000-000000000002",
            flightNumber: "SO902",
            originIata: "ATH",
            destinationIata: "BEG",
            departure: "2026-08-30T05:00:00.000Z",
            arrival: "2026-08-30T07:00:00.000Z",
          },
          // Tomorrow, from VIE, which is where this sector leaves it.
          {
            flightId: "aaaaaaaa-0000-5000-8000-000000000003",
            flightNumber: "SO903",
            originIata: "VIE",
            destinationIata: "BEG",
            departure: "2026-08-30T10:30:00.000Z",
            arrival: "2026-08-30T11:35:00.000Z",
          },
          {
            flightId: "aaaaaaaa-0000-5000-8000-000000000004",
            flightNumber: "SO904",
            originIata: "BEG",
            destinationIata: "ATH",
            departure: "2026-08-30T14:00:00.000Z",
            arrival: "2026-08-30T16:00:00.000Z",
          },
        ],
      }),
    );

    expect(evaluation.findings).toEqual([]);
  });

  it("still catches an overlap anywhere in the window", () => {
    const evaluation = evaluateAircraftAssignment(
      narrowBody(),
      sector(),
      context({
        commitments: [
          {
            flightId: "aaaaaaaa-0000-5000-8000-000000000005",
            flightNumber: "SO905",
            originIata: "BEG",
            destinationIata: "ATH",
            departure: "2026-08-30T08:30:00.000Z",
            arrival: "2026-08-30T10:30:00.000Z",
          },
        ],
      }),
    );

    expect(evaluation.findings.map((finding) => finding.code)).toContain(
      "AIRCRAFT_OVERLAPPING_ASSIGNMENT",
    );
  });
});

// --- Both legs of the turn -------------------------------------------------

describe("carrying the airframe onto the return leg", () => {
  /** VIE-BEG, an hour on the ground after SO200 lands. */
  function returning(overrides: Partial<SectorToFly> = {}): SectorToFly {
    return sector({
      flightId: "33333333-3333-5333-8333-333333333333",
      flightNumber: "SO201",
      originIata: "VIE",
      destinationIata: "BEG",
      origin: VIE,
      destination: BEG,
      scheduledDeparture: "2026-08-30T10:05:00.000Z",
      scheduledArrival: "2026-08-30T11:10:00.000Z",
      ...overrides,
    });
  }

  /** What the API hands the rule: each leg carries the other as a commitment. */
  function turn(
    outboundSector = sector(),
    returnSector = returning(),
    displacing: { id: string; registration: string } | null = null,
  ) {
    const asCommitment = (leg: SectorToFly) => ({
      flightId: leg.flightId,
      flightNumber: leg.flightNumber,
      originIata: leg.originIata,
      destinationIata: leg.destinationIata,
      departure: leg.scheduledDeparture,
      arrival: leg.scheduledArrival,
    });

    return {
      outbound: {
        sector: outboundSector,
        context: context({ commitments: [asCommitment(returnSector)] }),
      },
      returnLeg: {
        sector: returnSector,
        context: context({ commitments: [asCommitment(outboundSector)] }),
        displacing,
      },
    };
  }

  it("is the single sector's evaluation when there is no return leg", () => {
    const alone = evaluateAircraftAssignment(narrowBody(), sector(), context());
    const rotation = evaluateRotationAssignment(
      narrowBody(),
      { sector: sector(), context: context() },
      null,
    );
    expect(rotation).toEqual(alone);
  });

  it("accepts an out-and-back with a workable turnaround", () => {
    const { outbound, returnLeg } = turn();
    const result = evaluateRotationAssignment(narrowBody(), outbound, returnLeg);

    expect(result.findings).toHaveLength(0);
    // Both sectors are named, so the operator sees the whole change.
    const assigned = result.consequences
      .filter((item) => item.kind === "aircraft_assigned")
      .map((item) => item.summary);
    expect(assigned.some((summary) => summary.includes("SO200"))).toBe(true);
    expect(assigned.some((summary) => summary.includes("SO201"))).toBe(true);
  });

  it("refuses the turn when the aeroplane cannot make it round", () => {
    // Twenty minutes on the ground at VIE against a 35-minute minimum. The
    // outbound on its own is clear; only the pair shows the conflict.
    const tight = returning({
      scheduledDeparture: "2026-08-30T09:25:00.000Z",
      scheduledArrival: "2026-08-30T10:30:00.000Z",
    });
    const { outbound, returnLeg } = turn(sector(), tight);

    expect(evaluateAircraftAssignment(narrowBody(), sector(), context()).findings).toHaveLength(
      0,
    );

    const result = evaluateRotationAssignment(narrowBody(), outbound, returnLeg);
    expect(isBlocking(result.findings)).toBe(true);
    expect(codes(result)).toContain("AIRCRAFT_INSUFFICIENT_TURNAROUND");
  });

  it("says a fact worded the same for both sectors once", () => {
    // A check coming due is a fact about the aeroplane. Both legs would word
    // it identically, so it is said once rather than twice over.
    const dueSoon = narrowBody({
      maintenance: {
        nextCheckType: "a_check",
        nextCheckDueAt: "2026-09-05T00:00:00.000Z",
        nextCheckDueHours: null,
        nextCheckDueCycles: null,
        totalHours: 30_000,
        totalCycles: 12_000,
      },
    });
    const { outbound, returnLeg } = turn();
    const result = evaluateRotationAssignment(dueSoon, outbound, returnLeg);

    expect(codes(result).filter((code) => code === "MAINTENANCE_LIMIT_APPROACHING")).toEqual([
      "MAINTENANCE_LIMIT_APPROACHING",
    ]);
  });

  it("refuses each sector by name when the airframe cannot fly either", () => {
    const { outbound, returnLeg } = turn();
    const result = evaluateRotationAssignment(
      narrowBody({ serviceability: "stored" }),
      outbound,
      returnLeg,
    );

    // Two statements about two flights. An operator reading that the outbound
    // is refused should not have to assume the return leg is refused too.
    const refusals = result.findings.filter(
      (finding) => finding.code === "AIRCRAFT_UNAVAILABLE",
    );
    expect(refusals).toHaveLength(2);
    expect(refusals.some((finding) => finding.detail.includes("SO200"))).toBe(true);
    expect(refusals.some((finding) => finding.detail.includes("SO201"))).toBe(true);
  });

  it("says a fact about a sector once per sector", () => {
    // A type mismatch is about the schedule each leg was planned on, so both
    // legs are entitled to say it -- naming their own flight.
    const { outbound, returnLeg } = turn(
      sector({ plannedTypeCode: "AT76" }),
      returning({ plannedTypeCode: "AT76" }),
    );
    const result = evaluateRotationAssignment(narrowBody(), outbound, returnLeg);

    const mismatches = result.findings.filter(
      (finding) => finding.code === "AIRCRAFT_TYPE_MISMATCH_WITH_SCHEDULE",
    );
    expect(mismatches).toHaveLength(2);
    expect(mismatches.map((finding) => finding.title).sort()).toEqual([
      "SO200 is planned on a AT76",
      "SO201 is planned on a AT76",
    ]);
  });

  it("names the passengers to re-seat on each leg, by flight", () => {
    const seating: FlightSeating = {
      holders: [holder("c1", "25F", "economy")],
      blocks: [],
    };
    const { outbound, returnLeg } = turn(
      sector({ currentAircraft: FLYING_NOW, seating }),
      returning({ currentAircraft: FLYING_NOW, seating }),
    );
    const result = evaluateRotationAssignment(
      a319(),
      { ...outbound, context: { ...outbound.context, layout: A319_SEATS } },
      { ...returnLeg, context: { ...returnLeg.context, layout: A319_SEATS } },
    );

    expect(
      result.findings
        .filter((finding) => finding.code === "SEAT_ASSIGNMENTS_ORPHANED")
        .map((finding) => finding.title),
    ).toEqual(["1 passenger on SO200 to re-seat", "1 passenger on SO201 to re-seat"]);
  });

  it("makes taking the return leg off another tail an acknowledgement", () => {
    const { outbound, returnLeg } = turn(sector(), returning(), {
      id: "44444444-4444-5444-8444-444444444444",
      registration: "YU-APF",
    });
    const result = evaluateRotationAssignment(narrowBody(), outbound, returnLeg);

    const displaced = result.findings.find(
      (finding) => finding.code === "AIRCRAFT_RETURN_LEG_DISPLACED",
    );
    expect(displaced?.severity).toBe("warning");
    expect(displaced?.detail).toContain("YU-APF");
    expect(displaced?.detail).toContain("SO201");
    expect(result.consequences.map((item) => item.kind)).toContain("aircraft_released");
  });
});
