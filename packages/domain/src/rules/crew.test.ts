import { describe, expect, it } from "vitest";
import { isBlocking } from "@airsoko/contracts";
import { DEFAULT_POLICY } from "../policy.ts";
import {
  evaluateCrewAssignment,
  evaluateCrewFit,
  evaluateCrewRelease,
  evaluateCrewStanding,
  evaluateRecordUnavailability,
  type CrewMemberFacts,
  type CrewOnFlight,
  type CrewedAircraft,
  type RosteredCrewSector,
  type SectorToCrew,
} from "./crew.ts";
import { evaluateAircraftAssignment, type CandidateAircraft } from "./aircraft.ts";

const NOW = "2026-12-06T04:00:00.000Z";
const DATE = "2026-12-06";

const A320: CrewedAircraft = {
  id: "11111111-1111-5111-8111-111111111111",
  registration: "YU-APE",
  typeCode: "A320",
  typeRating: "A320",
  bodyType: "narrow_body",
  seatCapacity: 148,
};

const A319: CrewedAircraft = {
  ...A320,
  id: "11111111-1111-5111-8111-111111111112",
  registration: "YU-APA",
  typeCode: "A319",
  seatCapacity: 126,
};

const A332: CrewedAircraft = {
  id: "11111111-1111-5111-8111-111111111113",
  registration: "YU-ARA",
  typeCode: "A332",
  typeRating: "A330",
  bodyType: "wide_body",
  seatCapacity: 249,
};

function sector(overrides: Partial<SectorToCrew> = {}): SectorToCrew {
  return {
    flightId: "22222222-2222-5222-8222-222222222222",
    flightNumber: "SO412",
    serviceDate: DATE,
    originIata: "BEG",
    destinationIata: "VIE",
    status: "scheduled",
    scheduledDeparture: "2026-12-06T07:00:00.000Z",
    estimatedDeparture: null,
    actualDeparture: null,
    scheduledArrival: "2026-12-06T08:10:00.000Z",
    estimatedArrival: null,
    actualArrival: null,
    aircraft: A320,
    ...overrides,
  };
}

function rostered(
  flightNumber: string,
  departure: string,
  arrival: string,
  overrides: Partial<RosteredCrewSector> = {},
): RosteredCrewSector {
  return {
    flightId: `33333333-3333-5333-8333-${flightNumber.replace(/\D/g, "").padStart(12, "0")}`,
    flightNumber,
    originIata: "BEG",
    destinationIata: "ZRH",
    status: "scheduled",
    position: "captain",
    scheduledDeparture: departure,
    estimatedDeparture: null,
    actualDeparture: null,
    scheduledArrival: arrival,
    estimatedArrival: null,
    actualArrival: null,
    ...overrides,
  };
}

const CURRENT = [
  { code: "MED", name: "Class 1 medical", expiresOn: "2027-06-30" },
  { code: "LPC", name: "Licence proficiency check", expiresOn: "2027-04-30" },
  { code: "SEP", name: "Safety and emergency procedures", expiresOn: "2027-03-31" },
];

function captain(overrides: Partial<CrewMemberFacts> = {}): CrewMemberFacts {
  return {
    id: "44444444-4444-5444-8444-444444444444",
    employeeId: "SO1001",
    firstName: "Marko",
    lastName: "Petrović",
    rank: "captain",
    baseIata: "BEG",
    active: true,
    typeRatings: [{ typeRating: "A320", expiresOn: "2027-05-31" }],
    qualifications: CURRENT,
    unavailability: [],
    roster: [],
    ...overrides,
  };
}

function cabin(overrides: Partial<CrewMemberFacts> = {}): CrewMemberFacts {
  return captain({
    id: "55555555-5555-5555-8555-555555555555",
    employeeId: "SO2001",
    firstName: "Ana",
    lastName: "Ilić",
    rank: "cabin_crew",
    typeRatings: [],
    qualifications: [
      { code: "MED", name: "Cabin crew medical", expiresOn: "2027-06-30" },
      { code: "SEP", name: "Safety and emergency procedures", expiresOn: "2027-03-31" },
      { code: "FA", name: "First aid", expiresOn: "2027-02-28" },
    ],
    ...overrides,
  });
}

function onFlight(
  position: CrewOnFlight["position"],
  name = "Someone",
  index = 1,
): CrewOnFlight {
  return {
    assignmentId: `66666666-6666-5666-8666-${String(index).padStart(12, "0")}`,
    crewMemberId: `77777777-7777-5777-8777-${String(index).padStart(12, "0")}`,
    name,
    position,
  };
}

const context = (crewOnFlight: CrewOnFlight[] = []) => ({
  now: NOW,
  policy: DEFAULT_POLICY,
  crewOnFlight,
});

const codes = (evaluation: { findings: { code: string }[] }) =>
  evaluation.findings.map((finding) => finding.code);

describe("Scenario D: crew incompatibility", () => {
  it("refuses a pilot without the rating, naming the type and the rating held", () => {
    const atrCaptain = captain({
      baseIata: "BEG",
      typeRatings: [{ typeRating: "ATR72", expiresOn: "2027-05-31" }],
    });
    const result = evaluateCrewAssignment(atrCaptain, "captain", sector(), context());

    expect(isBlocking(result.findings)).toBe(true);
    expect(codes(result)).toEqual(["CREW_MISSING_TYPE_RATING"]);
    const finding = result.findings[0];
    expect(finding?.title).toBe("Not rated on the A320");
    expect(finding?.detail).toContain("YU-APE, an A320");
    expect(finding?.detail).toContain("holds the ATR72 rating only");
    expect(finding?.subject?.kind).toBe("crew_member");
  });

  it("refuses an overlapping duty, naming the conflicting flight", () => {
    const busy = captain({
      roster: [rostered("SO231", "2026-12-06T06:30:00.000Z", "2026-12-06T08:20:00.000Z")],
    });
    const result = evaluateCrewAssignment(busy, "captain", sector(), context());

    expect(isBlocking(result.findings)).toBe(true);
    const overlap = result.findings.find((item) => item.code === "CREW_OVERLAPPING_DUTY");
    expect(overlap?.severity).toBe("blocking");
    expect(overlap?.title).toBe("Already on SO231");
    expect(overlap?.related.map((item) => item.label)).toEqual(["SO231"]);
    expect(overlap?.detail).toContain("overlaps SO412");
  });
});

describe("crew assignment", () => {
  it("accepts a rated, current, free pilot and says what it does", () => {
    const result = evaluateCrewAssignment(captain(), "captain", sector(), context());
    expect(result.findings).toEqual([]);
    expect(result.consequences.map((item) => item.kind)).toEqual(["crew_assigned"]);
    expect(result.consequences[0]?.summary).toContain("4 required positions still open");
  });

  it("flies the A319 on the A320 rating -- one endorsement covers the family", () => {
    const result = evaluateCrewAssignment(
      captain(),
      "captain",
      sector({ aircraft: A319 }),
      context(),
    );
    expect(codes(result)).not.toContain("CREW_MISSING_TYPE_RATING");
  });

  it("refuses a lapsed rating, with its expiry date", () => {
    const result = evaluateCrewAssignment(
      captain({ typeRatings: [{ typeRating: "A320", expiresOn: "2026-12-05" }] }),
      "captain",
      sector(),
      context(),
    );
    expect(codes(result)).toEqual(["CREW_MISSING_TYPE_RATING"]);
    expect(result.findings[0]?.title).toBe("A320 rating lapsed on 2026-12-05");
  });

  it("does not ask cabin crew for a type rating", () => {
    const result = evaluateCrewAssignment(cabin(), "cabin_crew", sector(), context());
    expect(result.findings).toEqual([]);
  });

  it("refuses a rank that cannot fill the position", () => {
    const officer = captain({ rank: "first_officer" });
    expect(codes(evaluateCrewAssignment(officer, "captain", sector(), context()))).toEqual([
      "CREW_RANK_INELIGIBLE",
    ]);
    const steward = cabin();
    const across = evaluateCrewAssignment(steward, "first_officer", sector(), context());
    expect(codes(across)).toContain("CREW_RANK_INELIGIBLE");
    expect(across.findings[0]?.detail).toContain("cabin crew");
  });

  it("lets a captain fly as first officer", () => {
    expect(
      evaluateCrewAssignment(captain(), "first_officer", sector(), context()).findings,
    ).toEqual([]);
  });

  it("refuses a position that is already filled, naming who holds it", () => {
    const result = evaluateCrewAssignment(
      captain(),
      "captain",
      sector(),
      context([onFlight("captain", "Capt. Ivan Jovanović")]),
    );
    expect(codes(result)).toEqual(["CREW_POSITION_NOT_OPEN"]);
    expect(result.findings[0]?.detail).toContain("Capt. Ivan Jovanović holds it");
  });

  it("refuses a position the airframe does not have", () => {
    const result = evaluateCrewAssignment(captain(), "relief_pilot", sector(), context());
    expect(codes(result)).toEqual(["CREW_POSITION_NOT_OPEN"]);
    expect(result.findings[0]?.title).toBe("SO412 has no relief pilot position");
  });

  it("refuses anyone away during the duty, and nobody away only before it", () => {
    const sick = {
      id: "88888888-8888-5888-8888-888888888888",
      kind: "sick" as const,
      startsOn: DATE,
      endsOn: DATE,
      startsAt: "2026-12-05T23:00:00.000Z",
      endsAt: "2026-12-06T23:00:00.000Z",
    };
    const result = evaluateCrewAssignment(
      captain({ unavailability: [sick] }),
      "captain",
      sector(),
      context(),
    );
    expect(codes(result)).toEqual(["CREW_UNAVAILABLE"]);
    expect(result.findings[0]?.title).toBe(`Off sick on ${DATE}`);

    const yesterday = {
      ...sick,
      startsOn: "2026-12-05",
      endsOn: "2026-12-05",
      startsAt: "2026-12-04T23:00:00.000Z",
      endsAt: "2026-12-05T23:00:00.000Z",
    };
    expect(
      evaluateCrewAssignment(
        captain({ unavailability: [yesterday] }),
        "captain",
        sector(),
        context(),
      ).findings,
    ).toEqual([]);
  });

  it("refuses a lapsed or missing required qualification", () => {
    const lapsed = captain({
      qualifications: [
        { code: "MED", name: "Class 1 medical", expiresOn: "2026-11-30" },
        { code: "SEP", name: "Safety and emergency procedures", expiresOn: "2027-03-31" },
      ],
    });
    const result = evaluateCrewAssignment(lapsed, "captain", sector(), context());
    expect(codes(result)).toEqual(["CREW_QUALIFICATION_EXPIRED", "CREW_QUALIFICATION_EXPIRED"]);
    expect(result.findings.map((item) => item.title)).toEqual([
      "Class 1 medical lapsed on 2026-11-30",
      "No LPC on record",
    ]);
  });

  it("does not call touching sectors an overlap", () => {
    const result = evaluateCrewAssignment(
      captain({
        roster: [
          rostered("SO411", "2026-12-06T05:50:00.000Z", "2026-12-06T07:00:00.000Z", {
            originIata: "VIE",
            destinationIata: "BEG",
          }),
        ],
      }),
      "captain",
      sector(),
      context(),
    );
    expect(codes(result)).not.toContain("CREW_OVERLAPPING_DUTY");
  });

  it("warns when the duty would start away from base", () => {
    const result = evaluateCrewAssignment(
      captain({ baseIata: "INI" }),
      "captain",
      sector(),
      context(),
    );
    expect(codes(result)).toEqual(["CREW_BASE_MISMATCH"]);
    expect(result.findings[0]?.severity).toBe("warning");
  });

  it("warns when the sectors either side leave them in the wrong place", () => {
    const result = evaluateCrewAssignment(
      captain({
        roster: [
          rostered("SO231", "2026-12-06T04:00:00.000Z", "2026-12-06T05:45:00.000Z", {
            originIata: "BEG",
            destinationIata: "ZRH",
          }),
          rostered("SO233", "2026-12-06T10:00:00.000Z", "2026-12-06T11:30:00.000Z", {
            originIata: "BEG",
            destinationIata: "ZRH",
          }),
        ],
      }),
      "captain",
      sector(),
      context(),
    );
    expect(codes(result)).toEqual(["CREW_POSITIONING_REQUIRED", "CREW_POSITIONING_REQUIRED"]);
    expect(result.findings.map((item) => item.title)).toEqual([
      "In ZRH after SO231",
      "SO233 departs BEG, not VIE",
    ]);
  });

  it("warns past the duty limit, and says when a short night is why", () => {
    const result = evaluateCrewAssignment(
      captain({
        roster: [
          rostered("SO118", "2026-12-05T17:00:00.000Z", "2026-12-05T19:30:00.000Z", {
            originIata: "VIE",
            destinationIata: "BEG",
          }),
        ],
      }),
      "captain",
      sector(),
      context(),
    );
    expect(codes(result)).toEqual(["CREW_DUTY_LIMIT_EXCEEDED"]);
    const finding = result.findings[0];
    expect(finding?.severity).toBe("warning");
    // Report 16:00 the evening before, release 08:40: 16h 40m.
    expect(finding?.title).toBe("16h 40m duty, over the 13h 00m limit");
    expect(finding?.detail).toContain(
      "The 10h 00m break after SO118 is shorter than the 11h 00m minimum rest",
    );
    expect(finding?.related.map((item) => item.label)).toEqual(["SO118"]);
  });

  it("counts a delay into the duty", () => {
    const long = captain({
      roster: [
        rostered("SO400", "2026-12-06T01:00:00.000Z", "2026-12-06T06:10:00.000Z", {
          originIata: "BEG",
          destinationIata: "BEG",
        }),
      ],
    });
    // On time the day is 00:00 to 08:40: 8h 40m.
    expect(codes(evaluateCrewAssignment(long, "captain", sector(), context()))).toEqual([]);
    // Five hours late into Vienna, release slips to 13:40: 13h 40m.
    const late = sector({
      estimatedDeparture: "2026-12-06T12:00:00.000Z",
      estimatedArrival: "2026-12-06T13:10:00.000Z",
    });
    expect(codes(evaluateCrewAssignment(long, "captain", late, context()))).toEqual([
      "CREW_DUTY_LIMIT_EXCEEDED",
    ]);
  });

  it("holds an augmented crew to the longer limit, and says so when it is passed", () => {
    // Belgrade to Sao Paulo: report 08:30, release 22:10, 13h 40m on duty.
    const southAmerica = sector({
      flightNumber: "SO512",
      destinationIata: "GRU",
      scheduledDeparture: "2026-12-06T09:30:00.000Z",
      scheduledArrival: "2026-12-06T21:40:00.000Z",
      aircraft: A332,
    });
    const rated = captain({ typeRatings: [{ typeRating: "A330", expiresOn: "2027-05-31" }] });
    expect(codes(evaluateCrewAssignment(rated, "captain", southAmerica, context()))).toEqual(
      [],
    );

    // The same day without a relief pilot on board is over the standard limit.
    expect(
      codes(
        evaluateCrewAssignment(
          captain(),
          "captain",
          { ...southAmerica, aircraft: A320 },
          context(),
        ),
      ),
    ).toEqual(["CREW_DUTY_LIMIT_EXCEEDED"]);

    // Three hours late, the augmented crew passes its own: 16h 40m.
    const late = evaluateCrewAssignment(
      rated,
      "captain",
      {
        ...southAmerica,
        estimatedDeparture: "2026-12-06T12:30:00.000Z",
        estimatedArrival: "2026-12-07T00:40:00.000Z",
      },
      context(),
    );
    expect(codes(late)).toEqual(["CREW_DUTY_LIMIT_EXCEEDED"]);
    expect(late.findings[0]?.title).toBe("16h 40m duty, over the 16h 00m limit");
    expect(late.findings[0]?.detail).toContain("16h 00m for an augmented crew");
  });

  it("refuses a departed, cancelled or unequipped flight on that alone", () => {
    const pilot = captain({ typeRatings: [] });
    expect(
      codes(
        evaluateCrewAssignment(pilot, "captain", sector({ status: "airborne" }), context()),
      ),
    ).toEqual(["FLIGHT_ALREADY_DEPARTED"]);
    expect(
      codes(
        evaluateCrewAssignment(pilot, "captain", sector({ status: "cancelled" }), context()),
      ),
    ).toEqual(["FLIGHT_STATUS_TRANSITION_INVALID"]);
    expect(
      codes(evaluateCrewAssignment(pilot, "captain", sector({ aircraft: null }), context())),
    ).toEqual(["FLIGHT_NO_AIRCRAFT_ASSIGNED"]);
  });

  it("reports a complete complement when the last position fills", () => {
    const result = evaluateCrewAssignment(
      cabin(),
      "cabin_crew",
      sector(),
      context([
        onFlight("captain", "A", 1),
        onFlight("first_officer", "B", 2),
        onFlight("purser", "C", 3),
        onFlight("cabin_crew", "D", 4),
      ]),
    );
    expect(result.findings).toEqual([]);
    expect(result.consequences[0]?.summary).toContain("The complement is then complete.");
  });
});

describe("crew standing, judged again on read", () => {
  it("ignores the sector itself on the person's roster", () => {
    const self = rostered("SO412", "2026-12-06T07:00:00.000Z", "2026-12-06T08:10:00.000Z", {
      flightId: sector().flightId,
      destinationIata: "VIE",
    });
    expect(
      evaluateCrewStanding(captain({ roster: [self] }), "captain", sector(), {
        policy: DEFAULT_POLICY,
      }).findings,
    ).toEqual([]);
  });
});

describe("crew release", () => {
  const crew = [
    onFlight("captain", "Capt. Marko Petrović", 1),
    onFlight("first_officer", "FO B", 2),
  ];

  it("warns when it empties a required position", () => {
    const result = evaluateCrewRelease(captain(), "captain", sector(), {
      policy: DEFAULT_POLICY,
      crewOnFlight: crew,
      assignmentId: crew[0]!.assignmentId,
    });
    expect(codes(result)).toEqual(["CREW_POSITION_UNFILLED"]);
    expect(result.findings[0]?.title).toBe("SO412 is left without a captain");
    expect(result.consequences.map((item) => item.kind)).toEqual([
      "alerts_raised",
      "crew_released",
    ]);
  });

  it("refuses once the flight has departed", () => {
    const result = evaluateCrewRelease(captain(), "captain", sector({ status: "taxi_out" }), {
      policy: DEFAULT_POLICY,
      crewOnFlight: crew,
      assignmentId: crew[0]!.assignmentId,
    });
    expect(codes(result)).toEqual(["FLIGHT_ALREADY_DEPARTED"]);
  });

  it("asks nothing of a cancelled flight", () => {
    const result = evaluateCrewRelease(captain(), "captain", sector({ status: "cancelled" }), {
      policy: DEFAULT_POLICY,
      crewOnFlight: crew,
      assignmentId: crew[0]!.assignmentId,
    });
    expect(result.findings).toEqual([]);
  });
});

describe("crew fit on an aircraft swap", () => {
  const flightDeck = [
    {
      crewMemberId: "44444444-4444-5444-8444-444444444444",
      firstName: "Marko",
      lastName: "Petrović",
      rank: "captain" as const,
      position: "captain" as const,
      typeRatings: [{ typeRating: "A320", expiresOn: "2027-05-31" }],
    },
    {
      crewMemberId: "44444444-4444-5444-8444-444444444445",
      firstName: "Jelena",
      lastName: "Marković",
      rank: "first_officer" as const,
      position: "first_officer" as const,
      typeRatings: [{ typeRating: "A320", expiresOn: "2027-05-31" }],
    },
  ];
  const ref = { flightId: sector().flightId, flightNumber: "SO412" };

  it("keeps a crew rated on the family across A320 and A319", () => {
    expect(
      evaluateCrewFit(
        A319,
        ref,
        { serviceDate: DATE, assigned: flightDeck, current: A320 },
        DEFAULT_POLICY,
      ).findings,
    ).toEqual([]);
  });

  it("refuses an airframe the flight deck is not rated on, and names the shortfall", () => {
    const result = evaluateCrewFit(
      A332,
      ref,
      { serviceDate: DATE, assigned: flightDeck, current: A320 },
      DEFAULT_POLICY,
    );
    expect(codes(result)).toEqual([
      "CREW_MISSING_TYPE_RATING",
      "CREW_MISSING_TYPE_RATING",
      "CREW_COMPLEMENT_INSUFFICIENT",
    ]);
    expect(result.findings[0]?.title).toBe("Capt. Marko Petrović is not rated on the A330");
    // Only what the swap adds: the A320 already lacked its purser and cabin crew.
    expect(result.findings[2]?.detail).toContain("a relief pilot and 2 cabin crew short");
  });

  it("says nothing about a flight nobody is rostered on yet", () => {
    expect(
      evaluateCrewFit(
        A332,
        ref,
        { serviceDate: DATE, assigned: [], current: A320 },
        DEFAULT_POLICY,
      ).findings,
    ).toEqual([]);
  });

  it("runs inside the aircraft assignment when the crew is given", () => {
    const candidate: CandidateAircraft = {
      id: A332.id,
      registration: A332.registration,
      serviceability: "in_service",
      typeCode: "A332",
      typeRating: "A330",
      bodyType: "wide_body",
      rangeNm: 7250,
      minimumTurnaroundMinutes: 75,
      seatCapacity: 249,
      seatsByCabin: { business: 20, economy: 229 },
      totalHours: 10_000,
      totalCycles: 3_000,
      maintenance: {
        nextCheckType: null,
        nextCheckDueAt: null,
        nextCheckDueHours: null,
        nextCheckDueCycles: null,
        totalHours: 10_000,
        totalCycles: 3_000,
      },
    };
    const result = evaluateAircraftAssignment(
      candidate,
      {
        flightId: ref.flightId,
        flightNumber: "SO412",
        originIata: "BEG",
        destinationIata: "VIE",
        origin: { latitude: 44.8184, longitude: 20.3091 },
        destination: { latitude: 48.1103, longitude: 16.5697 },
        scheduledDeparture: "2026-12-06T07:00:00.000Z",
        scheduledArrival: "2026-12-06T08:10:00.000Z",
        soldByCabin: {},
      },
      {
        now: NOW,
        policy: DEFAULT_POLICY,
        commitments: [],
        maintenanceWindows: [],
        crew: { serviceDate: DATE, assigned: flightDeck, current: A320 },
      },
    );
    expect(codes(result)).toContain("CREW_MISSING_TYPE_RATING");
    expect(isBlocking(result.findings)).toBe(true);
  });
});

describe("recording an absence", () => {
  const period = { kind: "sick" as const, startsOn: DATE, endsOn: "2026-12-07" };

  it("names the sectors it takes the person off, and says so is acknowledged", () => {
    const affected = [
      {
        ...rostered("SO412", "2026-12-06T07:00:00.000Z", "2026-12-06T08:10:00.000Z"),
        assignmentId: "99999999-9999-5999-8999-999999999991",
      },
      {
        ...rostered("SO413", "2026-12-06T09:00:00.000Z", "2026-12-06T10:10:00.000Z"),
        assignmentId: "99999999-9999-5999-8999-999999999992",
      },
    ];
    const result = evaluateRecordUnavailability(captain(), period, affected);
    expect(codes(result)).toEqual(["CREW_UNAVAILABLE"]);
    expect(result.findings[0]?.severity).toBe("warning");
    expect(result.findings[0]?.detail).toContain("SO412 and SO413");
    expect(result.consequences.map((item) => item.kind)).toEqual([
      "crew_released",
      "alerts_raised",
      "crew_availability_changed",
    ]);
  });

  it("asks nothing when the person is not rostered in the period", () => {
    const result = evaluateRecordUnavailability(captain(), period, []);
    expect(result.findings).toEqual([]);
    expect(result.consequences.map((item) => item.kind)).toEqual(["crew_availability_changed"]);
  });
});
