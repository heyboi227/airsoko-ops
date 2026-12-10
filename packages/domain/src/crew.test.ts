import { describe, expect, it } from "vitest";
import {
  canFillPosition,
  complementStanding,
  crewStatusAt,
  dutyPeriods,
  dutyStanding,
  formatDuration,
  isAugmented,
  openPositions,
  qualificationStanding,
  requiredComplement,
  sectorDuty,
  unavailabilityInstants,
  type CrewSector,
} from "./crew.ts";
import { DEFAULT_POLICY, withPolicyOverrides } from "./policy.ts";

function sector(
  flightNumber: string,
  departure: string,
  arrival: string,
  overrides: Partial<CrewSector> = {},
): CrewSector {
  return {
    flightId: `00000000-0000-5000-8000-${flightNumber.replace(/\D/g, "").padStart(12, "0")}`,
    flightNumber,
    originIata: "BEG",
    destinationIata: "VIE",
    status: "scheduled",
    scheduledDeparture: departure,
    estimatedDeparture: null,
    actualDeparture: null,
    scheduledArrival: arrival,
    estimatedArrival: null,
    actualArrival: null,
    ...overrides,
  };
}

describe("who may sit where", () => {
  it("lets a person fill their own rank or one below it, never above", () => {
    expect(canFillPosition("captain", "captain")).toBe(true);
    expect(canFillPosition("captain", "first_officer")).toBe(true);
    expect(canFillPosition("first_officer", "relief_pilot")).toBe(true);
    expect(canFillPosition("first_officer", "captain")).toBe(false);
    expect(canFillPosition("purser", "cabin_crew")).toBe(true);
    expect(canFillPosition("cabin_crew", "purser")).toBe(false);
    expect(canFillPosition("senior_cabin_crew", "purser")).toBe(false);
  });

  it("never crosses between the flight deck and the cabin", () => {
    expect(canFillPosition("purser", "relief_pilot")).toBe(false);
    expect(canFillPosition("captain", "cabin_crew")).toBe(false);
  });
});

describe("required complement", () => {
  it("puts a purser in charge once the cabin needs three", () => {
    // An A320 with 148 seats: three cabin crew, one of them the purser.
    expect(
      requiredComplement({ bodyType: "narrow_body", seatCapacity: 148 }, DEFAULT_POLICY),
    ).toEqual({
      captain: 1,
      first_officer: 1,
      purser: 1,
      cabin_crew: 2,
    });
  });

  it("crews a 72-seat turboprop with two cabin crew and no purser", () => {
    expect(
      requiredComplement({ bodyType: "regional", seatCapacity: 72 }, DEFAULT_POLICY),
    ).toEqual({
      captain: 1,
      first_officer: 1,
      cabin_crew: 2,
    });
  });

  it("adds a relief pilot and scales the cabin on a wide-body", () => {
    expect(
      requiredComplement({ bodyType: "wide_body", seatCapacity: 249 }, DEFAULT_POLICY),
    ).toEqual({
      captain: 1,
      first_officer: 1,
      relief_pilot: 1,
      purser: 1,
      cabin_crew: 4,
    });
  });

  it("counts open positions, and lists a position held beyond the requirement", () => {
    const required = requiredComplement(
      { bodyType: "narrow_body", seatCapacity: 148 },
      DEFAULT_POLICY,
    );
    const standing = complementStanding(required, [
      { position: "captain" },
      { position: "cabin_crew" },
      { position: "cabin_crew" },
      { position: "cabin_crew" },
    ]);
    expect(standing).toEqual([
      { position: "captain", required: 1, assigned: 1 },
      { position: "first_officer", required: 1, assigned: 0 },
      { position: "purser", required: 1, assigned: 0 },
      { position: "cabin_crew", required: 2, assigned: 3 },
    ]);
    // The third cabin crew does not stand in for the purser.
    expect(openPositions(standing)).toBe(2);
  });
});

describe("duty", () => {
  it("reports an hour before the timetable and releases half an hour after arrival", () => {
    const duty = sectorDuty(
      sector("SO100", "2026-12-06T06:00:00.000Z", "2026-12-06T07:10:00.000Z"),
      DEFAULT_POLICY,
    );
    expect(duty).toEqual({
      report: "2026-12-06T05:00:00.000Z",
      release: "2026-12-06T07:40:00.000Z",
    });
  });

  it("keeps the report time when a flight is late, and releases later", () => {
    const duty = sectorDuty(
      sector("SO100", "2026-12-06T06:00:00.000Z", "2026-12-06T07:10:00.000Z", {
        estimatedDeparture: "2026-12-06T07:30:00.000Z",
        estimatedArrival: "2026-12-06T08:40:00.000Z",
      }),
      DEFAULT_POLICY,
    );
    expect(duty.report).toBe("2026-12-06T05:00:00.000Z");
    expect(duty.release).toBe("2026-12-06T09:10:00.000Z");
  });

  it("reports earlier when a flight is expected to leave early", () => {
    const duty = sectorDuty(
      sector("SO100", "2026-12-06T06:00:00.000Z", "2026-12-06T07:10:00.000Z", {
        estimatedDeparture: "2026-12-06T05:45:00.000Z",
      }),
      DEFAULT_POLICY,
    );
    expect(duty.report).toBe("2026-12-06T04:45:00.000Z");
  });

  it("treats an out-and-back as one duty", () => {
    const periods = dutyPeriods(
      [
        sector("SO101", "2026-12-06T08:45:00.000Z", "2026-12-06T09:55:00.000Z", {
          originIata: "VIE",
          destinationIata: "BEG",
        }),
        sector("SO100", "2026-12-06T06:00:00.000Z", "2026-12-06T08:00:00.000Z"),
      ],
      DEFAULT_POLICY,
    );
    expect(periods).toHaveLength(1);
    expect(periods[0]?.sectors.map((item) => item.flightNumber)).toEqual(["SO100", "SO101"]);
    expect(periods[0]?.report).toBe("2026-12-06T05:00:00.000Z");
    expect(periods[0]?.release).toBe("2026-12-06T10:25:00.000Z");
    expect(periods[0]?.minutes).toBe(325);
    // The duty windows overlap across the turn, so there is no break to name.
    expect(periods[0]?.longestBreak).toBeNull();
  });

  it("starts a new duty after the minimum rest, and not before", () => {
    const evening = sector("SO118", "2026-12-06T18:00:00.000Z", "2026-12-06T20:00:00.000Z");
    const rested = dutyPeriods(
      // Released 20:30, reporting 08:00 the next morning: eleven and a half hours.
      [evening, sector("SO100", "2026-12-07T09:00:00.000Z", "2026-12-07T10:00:00.000Z")],
      DEFAULT_POLICY,
    );
    expect(rested).toHaveLength(2);

    // Released 20:30, reporting 04:30: eight hours is not rest, so it is one duty.
    const short = dutyPeriods(
      [evening, sector("SO100", "2026-12-07T05:30:00.000Z", "2026-12-07T06:30:00.000Z")],
      DEFAULT_POLICY,
    );
    expect(short).toHaveLength(1);
    expect(short[0]?.longestBreak).toEqual({ minutes: 480, after: evening });
    // From the evening report at 17:00 to the morning release at 07:00.
    expect(short[0]?.minutes).toBe(14 * 60);
  });

  it("ignores cancelled sectors", () => {
    const periods = dutyPeriods(
      [
        sector("SO100", "2026-12-06T06:00:00.000Z", "2026-12-06T07:00:00.000Z", {
          status: "cancelled",
        }),
      ],
      DEFAULT_POLICY,
    );
    expect(periods).toEqual([]);
  });

  it("holds a duty flown with a relief pilot to the augmented limit", () => {
    expect(isAugmented({ bodyType: "wide_body" }, DEFAULT_POLICY)).toBe(true);
    expect(isAugmented({ bodyType: "narrow_body" }, DEFAULT_POLICY)).toBe(false);
    expect(isAugmented(null, DEFAULT_POLICY)).toBe(false);

    const [long] = dutyPeriods(
      [
        sector("SO512", "2026-12-06T09:30:00.000Z", "2026-12-06T21:40:00.000Z", {
          augmented: true,
        }),
      ],
      DEFAULT_POLICY,
    );
    expect(long?.minutes).toBe(13 * 60 + 40);
    expect(long?.limitMinutes).toBe(16 * 60);
    expect(dutyStanding(long?.minutes ?? 0, DEFAULT_POLICY, long?.limitMinutes)).toBe("within");
    expect(dutyStanding(15 * 60 + 30, DEFAULT_POLICY, 16 * 60)).toBe("approaching");

    const [standard] = dutyPeriods(
      [sector("SO100", "2026-12-06T06:00:00.000Z", "2026-12-06T07:10:00.000Z")],
      DEFAULT_POLICY,
    );
    expect(standard?.limitMinutes).toBe(13 * 60);
  });

  it("grades a duty against the limit", () => {
    expect(dutyStanding(10 * 60, DEFAULT_POLICY)).toBe("within");
    expect(dutyStanding(12 * 60, DEFAULT_POLICY)).toBe("approaching");
    expect(dutyStanding(13 * 60, DEFAULT_POLICY)).toBe("approaching");
    expect(dutyStanding(13 * 60 + 1, DEFAULT_POLICY)).toBe("exceeded");
    expect(formatDuration(13 * 60 + 5)).toBe("13h 05m");
  });
});

describe("crew status", () => {
  const day = [
    sector("SO100", "2026-12-06T06:00:00.000Z", "2026-12-06T08:00:00.000Z"),
    sector("SO101", "2026-12-06T08:45:00.000Z", "2026-12-06T10:45:00.000Z"),
  ];
  const leave = {
    id: "aaaaaaaa-aaaa-5aaa-8aaa-aaaaaaaaaaaa",
    kind: "leave" as const,
    startsOn: "2026-12-10",
    endsOn: "2026-12-14",
    startsAt: "2026-12-09T23:00:00.000Z",
    endsAt: "2026-12-14T23:00:00.000Z",
  };
  const person = { active: true, unavailability: [leave], sectors: day };

  it("is on duty from report to release", () => {
    expect(crewStatusAt(person, "2026-12-06T05:00:00.000Z", DEFAULT_POLICY)).toEqual({
      status: "on_duty",
      until: "2026-12-06T11:15:00.000Z",
    });
  });

  it("is resting for the minimum rest after release, then available", () => {
    expect(crewStatusAt(person, "2026-12-06T12:00:00.000Z", DEFAULT_POLICY)).toEqual({
      status: "resting",
      until: "2026-12-06T22:15:00.000Z",
    });
    expect(crewStatusAt(person, "2026-12-06T22:15:00.000Z", DEFAULT_POLICY).status).toBe(
      "available",
    );
  });

  it("reads an absence over the roster", () => {
    expect(
      crewStatusAt(
        {
          ...person,
          sectors: [sector("SO100", "2026-12-11T06:00:00.000Z", "2026-12-11T08:00:00.000Z")],
        },
        "2026-12-11T06:30:00.000Z",
        DEFAULT_POLICY,
      ),
    ).toEqual({ status: "leave", until: leave.endsAt });
  });

  it("calls someone no longer active unavailable", () => {
    expect(
      crewStatusAt({ ...person, active: false }, "2026-12-06T05:00:00.000Z", DEFAULT_POLICY)
        .status,
    ).toBe("unavailable");
  });
});

describe("qualifications", () => {
  const policy = withPolicyOverrides({ qualifications: { expiringWithinDays: 30 } });

  it("grades a qualification by the days it has left", () => {
    expect(qualificationStanding("2026-12-05", "2026-12-06", policy)).toEqual({
      standing: "expired",
      daysRemaining: -1,
    });
    // It lapses at the end of its expiry date, not the start.
    expect(qualificationStanding("2026-12-06", "2026-12-06", policy).standing).toBe("expiring");
    expect(qualificationStanding("2027-01-05", "2026-12-06", policy).standing).toBe("expiring");
    expect(qualificationStanding("2027-01-06", "2026-12-06", policy).standing).toBe("valid");
    expect(qualificationStanding(null, "2026-12-06", policy)).toEqual({
      standing: "valid",
      daysRemaining: null,
    });
  });
});

describe("unavailability", () => {
  it("runs from the midnight starting the first day to the midnight ending the last", () => {
    const midnight = (date: string) => `${date}T00:00:00.000Z`;
    expect(unavailabilityInstants("2026-12-10", "2026-12-14", midnight)).toEqual({
      startsAt: "2026-12-10T00:00:00.000Z",
      endsAt: "2026-12-15T00:00:00.000Z",
    });
  });
});
