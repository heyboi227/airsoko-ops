import { describe, expect, it } from "vitest";
import {
  DEFAULT_POLICY,
  DAY_MS,
  HOUR_MS,
  MINUTE_MS,
  bookingStatus,
  epochMs,
  flightCapacity,
  flightInventory,
  formatLocalTime,
  seatsOffSale,
  soldByCabin,
  takesSeat,
  type BookingCouponFacts,
  type CouponTally,
  type LayoutSeat,
  type SeatsByCabin,
} from "@airsoko/domain";
import type { CabinClass } from "@airsoko/contracts";
import { seededId } from "../ids.ts";
import { assignRotations, buildFlights, buildRoutes, buildSchedules } from "./generate.ts";
import { unserviceableRegistrations } from "./maintenance-plan.ts";
import { buildFleetLayout, layoutSeatsOf } from "./fleet-layout.ts";
import { seedFareProductCatalogue } from "./reference/fare-products.ts";
import { SEED_AIRCRAFT } from "./reference/fleet.ts";
import { resolveCountries, resolveStations } from "./reference/index.ts";
import {
  buildSeededSale,
  emailName,
  type KeptCoupon,
  type SaleFlight,
  type SaleInput,
  type SeededSale,
} from "./booking-sale.ts";

/**
 * The seeded bookings, held to what the screens and rules assume: one seat to
 * one passenger, every cabin on its aircraft, nothing sold past what the
 * inventory kernel sells except where a case is placed on purpose.
 *
 * Built from the generator, with no database, on two operating days: one in
 * the summer season at midday and one in winter late in the evening.
 */
const CASES = [
  { reference: "2026-09-05", now: "2026-09-05T12:00:00.000Z" },
  { reference: "2026-12-22", now: "2026-12-22T21:30:00.000Z" },
];

/** The coupons the seed sells over its nine days, give or take the demand draws. */
const COUPONS_AT_LEAST = 55_000;
const COUPONS_AT_MOST = 85_000;

const stations = resolveStations();
const byIata = new Map(stations.map((station) => [station.iataCode, station]));
const countries = resolveCountries(stations).map((country) => country.code);
const registrations = new Map(SEED_AIRCRAFT.map((entry) => [entry.registration, entry]));

const { cabinRows, seatRows } = buildFleetLayout();
const seatsByAircraft = layoutSeatsOf(seatRows);
const cabinsByAircraft = new Map<string, SeatsByCabin>();
for (const cabin of cabinRows) {
  cabinsByAircraft.set(cabin.aircraftId, {
    ...cabinsByAircraft.get(cabin.aircraftId),
    [cabin.cabinClass]: cabin.seatCount,
  });
}
const plannedLayouts = new Map<string, SeatsByCabin[]>();
for (const entry of SEED_AIRCRAFT) {
  const layout = cabinsByAircraft.get(seededId("aircraft", entry.registration)) ?? {};
  plannedLayouts.set(entry.icaoTypeCode, [
    ...(plannedLayouts.get(entry.icaoTypeCode) ?? []),
    layout,
  ]);
}

function inputFor(reference: string, now: string): SaleInput {
  const routes = buildRoutes(stations);
  const flights = buildFlights(
    buildSchedules(routes, stations, reference),
    stations,
    reference,
    now,
  );
  assignRotations(flights, now, unserviceableRegistrations(reference, now));
  const routeByKey = new Map(
    routes.map((route) => [`${route.originIata}-${route.destinationIata}`, route]),
  );

  return {
    reference,
    now,
    hub: "BEG",
    flights: flights.map((flight): SaleFlight => {
      const origin = byIata.get(flight.originIata);
      const destination = byIata.get(flight.destinationIata);
      const route = routeByKey.get(flight.routeKey);
      if (!origin || !destination || !route) throw new Error(`Bad flight ${flight.id}`);
      const tail = flight.registration ? registrations.get(flight.registration) : undefined;
      return {
        id: flight.id,
        flightNumber: flight.flightNumber,
        serviceDate: flight.serviceDate,
        originIata: flight.originIata,
        destinationIata: flight.destinationIata,
        originCountry: origin.countryCode,
        destinationCountry: destination.countryCode,
        originTimeZone: origin.timeZone,
        scheduledDeparture: flight.scheduledDeparture,
        scheduledArrival: flight.scheduledArrival,
        estimatedDeparture: flight.estimatedDeparture,
        status: flight.status,
        flightType: "scheduled_passenger",
        aircraftId: flight.registration ? seededId("aircraft", flight.registration) : null,
        aircraftTypeCode: tail?.icaoTypeCode ?? null,
        plannedTypeCode: flight.plannedTypeCode,
        distanceNm: route.distanceNm,
        cancellationReason: flight.cancellationReason,
      };
    }),
    seatsByAircraft,
    cabinsByAircraft,
    plannedLayouts,
    blocksByFlight: new Map(),
    fareProducts: seedFareProductCatalogue(),
    countries,
    takenPnrs: new Set(),
    takenBookingIds: new Set(),
    takenTickets: new Set(),
    keptCoupons: [],
    policy: DEFAULT_POLICY,
  };
}

/** Every row of a sale as one string per table, to compare two sales. */
const rowsOf = (sale: SeededSale) =>
  Object.fromEntries(Object.entries(sale).map(([name, rows]) => [name, JSON.stringify(rows)]));

/** A flight's sellable capacity, worked out as the flight page does. */
function capacityOf(flight: SaleFlight) {
  return flightCapacity({
    flightType: flight.flightType,
    aircraft: flight.aircraftId ? (cabinsByAircraft.get(flight.aircraftId) ?? {}) : null,
    plannedTypeLayouts: plannedLayouts.get(flight.plannedTypeCode ?? "") ?? [],
  });
}

const groupBy = <T>(items: readonly T[], keyOf: (item: T) => string) => {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const key = keyOf(item);
    const group = groups.get(key);
    if (group) group.push(item);
    else groups.set(key, [item]);
  }
  return groups;
};

/** What each cabin of a flight sells while it is empty, as the builder caps it. */
function sellableOf(flight: SaleFlight) {
  return flightInventory({
    capacity: capacityOf(flight),
    coupons: [],
    offSale: seatsOffSale(seatsByAircraft.get(flight.aircraftId ?? "") ?? [], []),
    policy: DEFAULT_POLICY,
  }).cabins;
}

/** A coupon the console holds on a flight: a confirmed adult with no seat, unless said. */
function keptOn(
  flightId: string,
  cabinClass: CabinClass,
  over: Partial<KeptCoupon> = {},
): KeptCoupon {
  return {
    flightId,
    cabinClass,
    passengerType: "adult",
    status: "confirmed",
    seatId: null,
    seatLabel: null,
    ...over,
  };
}

const times = <T>(count: number, make: (index: number) => T): T[] =>
  Array.from({ length: count }, (_, index) => make(index));

/** Whole years between two calendar dates. */
function yearsBetween(born: string, on: string): number {
  const years = Number(on.slice(0, 4)) - Number(born.slice(0, 4));
  return on.slice(5) < born.slice(5) ? years - 1 : years;
}

describe.each(CASES)("the seeded bookings for $reference", ({ reference, now }) => {
  const input = inputFor(reference, now);
  const sale = buildSeededSale(input);
  const nowMs = epochMs(now);
  const tomorrow = new Date(epochMs(`${reference}T00:00:00.000Z`) + DAY_MS)
    .toISOString()
    .slice(0, 10);

  const flights = new Map(input.flights.map((flight) => [flight.id, flight]));
  const bookings = new Map(sale.bookings.map((booking) => [booking.id, booking]));
  const passengers = new Map(sale.passengers.map((person) => [person.id, person]));
  const segments = new Map(sale.segments.map((segment) => [segment.id, segment]));
  const products = new Map(input.fareProducts.map((product) => [product.id, product]));
  const seats = new Map<string, LayoutSeat & { aircraftId: string }>(
    [...seatsByAircraft].flatMap(([aircraftId, list]) =>
      list.map((seat) => [seat.seatId, { ...seat, aircraftId }] as const),
    ),
  );
  const couponsByFlight = groupBy(sale.coupons, (coupon) => coupon.flightInstanceId);
  const couponsByBooking = groupBy(
    sale.coupons,
    (coupon) => segments.get(coupon.bookingSegmentId)?.bookingId ?? "",
  );
  const segmentsByBooking = groupBy(sale.segments, (segment) => segment.bookingId);
  const passengersByBooking = groupBy(sale.passengers, (person) => person.bookingId);

  const flightOf = (id: string) => {
    const flight = flights.get(id);
    if (!flight) throw new Error(`Unknown flight ${id}`);
    return flight;
  };
  const passengerOf = (id: string) => {
    const person = passengers.get(id);
    if (!person) throw new Error(`Unknown passenger ${id}`);
    return person;
  };
  const segmentOf = (id: string) => {
    const segment = segments.get(id);
    if (!segment) throw new Error(`Unknown segment ${id}`);
    return segment;
  };
  /** The coupons of one flight, counted as the loader counts them. */
  const talliesOf = (flightId: string): CouponTally[] =>
    (couponsByFlight.get(flightId) ?? []).map((coupon) => ({
      cabinClass: segmentOf(coupon.bookingSegmentId).cabinClass,
      status: coupon.status,
      passengerType: passengerOf(coupon.passengerId).passengerType,
      count: 1,
    }));
  const placed = (kind: string) => {
    const found = sale.placed.find((item) => item.kind === kind);
    if (!found) throw new Error(`The ${kind} case was not placed.`);
    return found;
  };

  // Two more whole sales, each compared row by row: 3 to 6 s depending on the
  // machine, which is either side of vitest's 5 s default.
  it("is the same sale every time, whatever order the rows come in", () => {
    const again = buildSeededSale(inputFor(reference, now));
    expect(rowsOf(again)).toEqual(rowsOf(sale));

    const shuffled = buildSeededSale({
      ...input,
      flights: [...input.flights].reverse(),
      countries: [...input.countries].reverse(),
      seatsByAircraft: new Map(
        [...input.seatsByAircraft].map(([id, list]) => [id, [...list].reverse()]),
      ),
    });
    expect(rowsOf(shuffled)).toEqual(rowsOf(sale));
  }, 30_000);

  it("gives every row the seed's marker and a distinct id", () => {
    const tables = [
      sale.bookings,
      sale.passengers,
      sale.segments,
      sale.coupons,
      sale.ancillaries,
      sale.ssrs,
    ];
    for (const rows of tables) {
      expect(new Set(rows.map((row) => row.id)).size).toBe(rows.length);
      const stamps = new Set(rows.flatMap((row) => [row.createdAt, row.updatedAt]));
      expect([...stamps]).toEqual(["2026-01-01T00:00:00.000Z"]);
    }
  });

  it("holds every seat to one passenger on each flight", () => {
    const doubled: string[] = [];
    for (const [flightId, list] of couponsByFlight) {
      for (const pick of ["seatId", "seatLabel"] as const) {
        const held = list.flatMap((coupon) => coupon[pick] ?? []);
        if (new Set(held).size !== held.length) doubled.push(`${flightId} ${pick}`);
      }
    }
    expect(doubled).toEqual([]);
  });

  it("puts every cabin on its aircraft and every seat in its cabin", () => {
    const wrong = new Set<string>();
    for (const coupon of sale.coupons) {
      const segment = segmentOf(coupon.bookingSegmentId);
      const flight = flightOf(segment.flightInstanceId);
      if (coupon.flightInstanceId !== segment.flightInstanceId) wrong.add("flight differs");
      const capacity = capacityOf(flight);
      if ((capacity.seatsByCabin[segment.cabinClass] ?? 0) === 0) wrong.add("no such cabin");
      if (coupon.seatId === null) continue;
      const seat = seats.get(coupon.seatId);
      if (
        !seat ||
        seat.aircraftId !== flight.aircraftId ||
        seat.cabinClass !== segment.cabinClass ||
        seat.label !== coupon.seatLabel
      ) {
        wrong.add(`${flight.flightNumber} ${coupon.seatLabel}`);
      }
    }
    expect([...wrong]).toEqual([]);
  });

  it("seats nobody who should have no seat", () => {
    const wrong = new Set<string>();
    for (const coupon of sale.coupons) {
      const flight = flightOf(coupon.flightInstanceId);
      const type = passengerOf(coupon.passengerId).passengerType;
      const segment = segmentOf(coupon.bookingSegmentId);
      const holds = coupon.seatId !== null || coupon.seatLabel !== null;
      if (coupon.seatId !== null && coupon.seatLabel === null) wrong.add("seat without number");
      if (!holds) continue;
      if (["standby", "cancelled", "held"].includes(coupon.status)) wrong.add(coupon.status);
      if (!takesSeat(type)) wrong.add("infant");
      if (!flight.aircraftId) wrong.add("no airframe");
      if (flight.status === "cancelled") wrong.add("cancelled flight");
      if (
        coupon.status === "confirmed" &&
        !products.get(segment.fareProductId)?.seatSelection
      ) {
        wrong.add("a fare that cannot choose");
      }
    }
    expect([...wrong]).toEqual([]);

    // Everyone checked in has a seat.
    const standing = sale.coupons.filter(
      (coupon) =>
        coupon.status === "checked_in" &&
        takesSeat(passengerOf(coupon.passengerId).passengerType) &&
        coupon.seatId === null,
    );
    expect(standing).toEqual([]);
  });

  it("checks in only once check-in has opened", () => {
    const wrong = new Set<string>();
    let checkedIn = 0;
    for (const coupon of sale.coupons) {
      if ((coupon.status === "checked_in") !== (coupon.checkedInAt !== null)) {
        wrong.add("status and time disagree");
      }
      if (coupon.checkedInAt === null) continue;
      checkedIn += 1;
      const flight = flightOf(coupon.flightInstanceId);
      const departure = epochMs(flight.estimatedDeparture ?? flight.scheduledDeparture);
      const at = epochMs(coupon.checkedInAt);
      if (at > nowMs) wrong.add("after now");
      if (at < departure - 150 * MINUTE_MS) wrong.add("before check-in opened");
      if (flight.status === "scheduled" || flight.status === "cancelled") {
        wrong.add(flight.status);
      }
    }
    expect([...wrong]).toEqual([]);
    expect(checkedIn).toBeGreaterThan(0);
  });

  it("holds only bookings a day or more out, unpaid and unticketed", () => {
    const wrong = new Set<string>();
    let held = 0;
    for (const [bookingId, list] of couponsByBooking) {
      const booking = bookings.get(bookingId);
      const people = passengersByBooking.get(bookingId) ?? [];
      const isHeld = list.some((coupon) => coupon.status === "held");
      if (isHeld) {
        held += 1;
        const first = (segmentsByBooking.get(bookingId) ?? []).find(
          (segment) => segment.sequence === 1,
        );
        const departure = epochMs(flightOf(first?.flightInstanceId ?? "").scheduledDeparture);
        if (departure - nowMs < 24 * HOUR_MS) wrong.add("within a day");
        if (booking?.paymentStatus !== "unpaid") wrong.add("paid");
        if (people.some((person) => person.ticketNumber !== null)) wrong.add("ticketed");
        if (list.some((coupon) => coupon.status !== "held")) wrong.add("partly held");
      } else {
        if (booking?.paymentStatus === "unpaid") wrong.add("unpaid but not held");
        if (people.some((person) => person.ticketNumber === null)) wrong.add("no ticket");
        const gone = list.every((coupon) => coupon.status === "cancelled");
        if (gone !== (booking?.paymentStatus === "refunded")) wrong.add("refund");
      }
    }
    expect([...wrong]).toEqual([]);
    expect(held).toBeGreaterThan(0);
  });

  /** The cabins sold past what they sell, but for the oversold one at its figure. */
  const soldPast = (tallies: ReadonlyMap<string, readonly CouponTally[]>) => {
    const oversold = placed("oversold").flightId;
    const past: string[] = [];
    for (const [flightId, list] of tallies) {
      const flight = flightOf(flightId);
      const sold = soldByCabin(list);
      for (const cabin of sellableOf(flight)) {
        const count = sold[cabin.cabinClass] ?? 0;
        if (flightId === oversold && cabin.cabinClass === "economy") {
          expect(count).toBe((capacityOf(flight).seatsByCabin.economy ?? 0) + 3);
        } else if (count > cabin.available) {
          past.push(`${flight.flightNumber} ${cabin.cabinClass} ${count}/${cabin.available}`);
        }
      }
    }
    return past;
  };

  it("sells no cabin past what the kernel sells, but the oversold one", () => {
    const tallies = new Map(
      [...couponsByFlight.keys()].map((flightId) => [flightId, talliesOf(flightId)]),
    );
    expect(soldPast(tallies)).toEqual([]);
  });

  it("writes references and ticket numbers in their forms, each once", () => {
    const pnrs = sale.bookings.map((booking) => booking.pnr);
    expect(pnrs.filter((pnr) => !/^[A-HJ-NP-Z2-9]{6}$/.test(pnr))).toEqual([]);
    expect(new Set(pnrs).size).toBe(pnrs.length);
    const tickets = sale.passengers.flatMap((person) => person.ticketNumber ?? []);
    expect(tickets.filter((number) => !/^\d{13}$/.test(number))).toEqual([]);
    expect(new Set(tickets).size).toBe(tickets.length);

    // References and tickets rows left in the database keep are not reused.
    const [firstPnr] = pnrs;
    const [firstTicket] = tickets;
    const around = buildSeededSale({
      ...input,
      takenPnrs: new Set([firstPnr ?? ""]),
      takenTickets: new Set([firstTicket ?? ""]),
    });
    expect(around.bookings.some((booking) => booking.pnr === firstPnr)).toBe(false);
    expect(around.passengers.some((person) => person.ticketNumber === firstTicket)).toBe(false);
  });

  it("gives contacts only in the invented ranges", () => {
    const wrong = new Set<string>();
    let phones = 0;
    for (const booking of sale.bookings) {
      const [lead] = passengersByBooking.get(booking.id) ?? [];
      if (!/^[a-z]+\.[a-z]+\d\d@(mail|post|inbox)\.example$/.test(booking.contactEmail)) {
        wrong.add("email");
      }
      if (lead && !booking.contactEmail.startsWith(`${emailName(lead.firstName)}.`)) {
        wrong.add("email is not the lead's");
      }
      if (lead?.email !== booking.contactEmail || lead.phone !== booking.contactPhone) {
        wrong.add("lead differs");
      }
      if (booking.contactPhone === null) continue;
      phones += 1;
      if (!/^\+44 7700 900\d{3}$/.test(booking.contactPhone)) wrong.add("phone");
    }
    expect([...wrong]).toEqual([]);
    expect(phones / sale.bookings.length).toBeCloseTo(0.6, 1);
  });

  it("sells about the volume the plan asks for", () => {
    expect(sale.coupons.length).toBeGreaterThan(COUPONS_AT_LEAST);
    expect(sale.coupons.length).toBeLessThan(COUPONS_AT_MOST);
  });

  it("places every case on its own flight with its figures", () => {
    expect(sale.missing).toEqual([]);
    expect(sale.placed.map((item) => item.kind)).toEqual([
      "oversold",
      "scenario_f",
      "reseat",
      "unaccompanied_minor",
      "wheelchair",
    ]);
    expect(new Set(sale.placed.map((item) => item.flightId)).size).toBe(5);

    const types = sale.placed.map((item) => flightOf(item.flightId).aircraftTypeCode);
    expect(types.slice(0, 3)).toEqual(["A320", "A320", "A320"]);
    for (const type of types.slice(3)) expect(["A319", "A20N"]).toContain(type);

    for (const item of sale.placed) {
      const flight = flightOf(item.flightId);
      expect(flight.serviceDate).toBe(tomorrow);
      expect(flight.status).toBe("scheduled");
      expect(flight.originIata).toBe("BEG");
      expect(formatLocalTime(flight.scheduledDeparture, flight.originTimeZone) >= "12:00").toBe(
        true,
      );
    }

    const soldOn = (kind: string) => soldByCabin(talliesOf(placed(kind).flightId));
    const seatless = (kind: string, cabin: CabinClass) =>
      (couponsByFlight.get(placed(kind).flightId) ?? []).filter(
        (coupon) =>
          segmentOf(coupon.bookingSegmentId).cabinClass === cabin &&
          coupon.status === "confirmed" &&
          takesSeat(passengerOf(coupon.passengerId).passengerType) &&
          coupon.seatId === null,
      );

    expect(soldOn("oversold").economy).toBe(135);
    expect(seatless("oversold", "economy")).toHaveLength(3);

    expect(soldOn("scenario_f")).toMatchObject({ business: 14, economy: 123 });

    const reseat = seatless("reseat", "economy").filter((coupon) => coupon.seatLabel !== null);
    expect(reseat.map((coupon) => coupon.seatLabel).sort()).toEqual([
      "27A",
      "27B",
      "27C",
      "27D",
      "27E",
      "27F",
    ]);
    const lacking = seatsByAircraft.get(flightOf(placed("reseat").flightId).aircraftId ?? "");
    expect(lacking?.some((seat) => seat.row === 27)).toBe(false);

    const requests = (kind: string, code: string) =>
      sale.ssrs.filter(
        (ssr) =>
          ssr.code === code &&
          segmentOf(ssr.bookingSegmentId).flightInstanceId === placed(kind).flightId,
      );
    const [minor, ...others] = requests("unaccompanied_minor", "unaccompanied_minor");
    expect(others).toEqual([]);
    const child = passengerOf(minor?.passengerId ?? "");
    expect(child.passengerType).toBe("child");
    expect(minor?.status).toBe("confirmed");
    expect(passengersByBooking.get(child.bookingId)).toHaveLength(1);
    expect(
      yearsBetween(
        child.dateOfBirth,
        flightOf(placed("unaccompanied_minor").flightId).serviceDate,
      ),
    ).toBe(8);

    const chair = requests("wheelchair", "wheelchair").filter(
      (ssr) => passengersByBooking.get(passengerOf(ssr.passengerId).bookingId)?.length === 1,
    );
    expect(chair.length).toBeGreaterThan(0);
    expect(chair.every((ssr) => ssr.note === "WCHR" && ssr.status === "confirmed")).toBe(true);
  });

  it("marks exactly the segments on cancelled flights disrupted", () => {
    const wrong = new Set<string>();
    let disrupted = 0;
    for (const segment of sale.segments) {
      const cancelled = flightOf(segment.flightInstanceId).status === "cancelled";
      if (cancelled !== (segment.disruptedAt !== null)) wrong.add("flag");
      if (cancelled !== (segment.disruptionNote !== null)) wrong.add("note");
      if (segment.disruptedAt === null) continue;
      disrupted += 1;
      if (epochMs(segment.disruptedAt) > nowMs) wrong.add("after now");
      expect(segment.disruptionNote).toMatch(/^Flight cancelled/);
    }
    expect([...wrong]).toEqual([]);
    expect(disrupted).toBeGreaterThan(0);
  });

  it("joins journeys through the hub and returns on the reverse route", () => {
    const window = new Set(input.flights.map((flight) => flight.serviceDate));
    const wrong = new Set<string>();
    let returns = 0;
    let connections = 0;
    for (const [bookingId, list] of segmentsByBooking) {
      const journey = [...list].sort((a, b) => a.sequence - b.sequence);
      for (const segment of journey) {
        if (!window.has(flightOf(segment.flightInstanceId).serviceDate)) wrong.add("window");
      }
      if (journey.length === 1) continue;
      if (journey.length !== 2) wrong.add(`${bookingId} has ${journey.length} segments`);
      const [out, back] = journey.map((segment) => flightOf(segment.flightInstanceId));
      if (!out || !back) continue;
      const gap = epochMs(back.scheduledDeparture) - epochMs(out.scheduledArrival);
      if (back.originIata !== out.destinationIata) wrong.add("starts elsewhere");
      if (back.destinationIata === out.originIata) {
        returns += 1;
        if (gap < 3 * HOUR_MS) wrong.add("return too soon");
      } else {
        connections += 1;
        if (out.destinationIata !== "BEG") wrong.add("connection away from the hub");
        if (gap < 45 * MINUTE_MS || gap > 6 * HOUR_MS) wrong.add("connection time");
      }
    }
    expect([...wrong]).toEqual([]);
    expect(returns).toBeGreaterThan(0);
    expect(connections).toBeGreaterThan(0);
  });

  it("gives every passenger a seeded nationality and an age that fits", () => {
    const known = new Set(input.countries);
    const wrong = new Set<string>();
    for (const [bookingId, people] of passengersByBooking) {
      const first = (segmentsByBooking.get(bookingId) ?? []).find(
        (segment) => segment.sequence === 1,
      );
      const flown = flightOf(first?.flightInstanceId ?? "").serviceDate;
      for (const person of people) {
        if (!known.has(person.nationality ?? "")) wrong.add("nationality");
        const age = yearsBetween(person.dateOfBirth, flown);
        const days =
          (epochMs(`${flown}T00:00:00.000Z`) - epochMs(`${person.dateOfBirth}T00:00:00.000Z`)) /
          DAY_MS;
        if (person.passengerType === "adult" && (age < 18 || age > 79))
          wrong.add(`adult ${age}`);
        if (person.passengerType === "child" && (age < 2 || age > 11))
          wrong.add(`child ${age}`);
        if (person.passengerType === "infant" && (days < 14 || age > 1))
          wrong.add("infant age");
        if (person.passengerType !== "adult" && person.nationality !== people[0]?.nationality) {
          wrong.add("child from elsewhere");
        }
      }
      if (people.some((person) => person.lastName !== people[0]?.lastName)) {
        wrong.add("surname");
      }
    }
    expect([...wrong]).toEqual([]);
  });

  it("sells nothing on a positioning flight", () => {
    const [first] = input.flights;
    if (!first) throw new Error("No flights.");
    const positioning: SaleFlight = {
      ...first,
      id: seededId("flight", "positioning"),
      flightNumber: "SO9999",
      flightType: "positioning",
    };
    const around = buildSeededSale({ ...input, flights: [...input.flights, positioning] });
    expect(
      around.segments.filter((segment) => segment.flightInstanceId === positioning.id),
    ).toEqual([]);
  });

  it("names nobody in a note or a description", () => {
    const names = new Set(
      sale.passengers.flatMap((person) => [person.firstName, person.lastName]),
    );
    const texts = new Set([
      ...sale.ssrs.flatMap((ssr) => ssr.note ?? []),
      ...sale.ancillaries.map((extra) => extra.description),
      ...sale.segments.flatMap((segment) => segment.disruptionNote ?? []),
      ...sale.placed.map((item) => item.summary),
    ]);
    const words = new Set([...texts].flatMap((text) => text.toLowerCase().split(/[^\p{L}]+/u)));
    expect([...names].filter((name) => words.has(name.toLowerCase()))).toEqual([]);
  });

  it("leaves a booking in every state the screens show", () => {
    const seen = new Set(
      [...couponsByBooking.values()].map((list) =>
        bookingStatus(
          list.map((coupon): BookingCouponFacts => {
            const segment = segmentOf(coupon.bookingSegmentId);
            return {
              status: coupon.status,
              sequence: segment.sequence,
              disrupted: segment.disruptedAt !== null,
              flightStatus: flightOf(coupon.flightInstanceId).status,
            };
          }),
        ),
      ),
    );
    expect([...seen].sort()).toEqual([
      "cancelled",
      "checked_in",
      "confirmed",
      "disrupted",
      "flown",
      "held",
    ]);
  });

  it("puts one to three on standby on each of today's full flights still to go", () => {
    const departed = ["taxi_out", "airborne", "taxi_in", "arrived", "diverted", "cancelled"];
    const full = input.flights.filter((flight) => {
      const leaves = epochMs(flight.estimatedDeparture ?? flight.scheduledDeparture);
      if (flight.serviceDate !== reference || departed.includes(flight.status)) return false;
      if (leaves <= nowMs) return false;
      const economy = flightInventory({
        capacity: capacityOf(flight),
        coupons: talliesOf(flight.id),
        policy: DEFAULT_POLICY,
      }).cabins.find((cabin) => cabin.cabinClass === "economy");
      // The seats the hold-back keeps are not for sale.
      const sellable = (economy?.capacity ?? 0) - 4;
      return sellable > 0 && (economy?.sold ?? 0) >= 0.85 * sellable;
    });

    const waiting = groupBy(
      sale.coupons.filter((coupon) => coupon.status === "standby"),
      (coupon) => coupon.flightInstanceId,
    );
    expect([...waiting.keys()].sort()).toEqual(full.map((flight) => flight.id).sort());
    for (const list of waiting.values()) {
      expect(list.length).toBeGreaterThanOrEqual(1);
      expect(list.length).toBeLessThanOrEqual(3);
    }
  });

  // --- Coupons already there --------------------------------------------------

  it("gives nobody a seat or a seat number that is already held", () => {
    // The console holds every other seat the plain sale gave out on the placed
    // flights, and on each a number with no seat behind it, as a change of
    // aircraft leaves one.
    const held = sale.placed.flatMap(({ flightId }) =>
      (couponsByFlight.get(flightId) ?? [])
        .filter((coupon) => coupon.seatId !== null)
        .flatMap((coupon, index) => {
          const { cabinClass } = segmentOf(coupon.bookingSegmentId);
          const { seatId, seatLabel } = coupon;
          if (index % 2 === 0) return [keptOn(flightId, cabinClass, { seatId, seatLabel })];
          return index === 1 ? [keptOn(flightId, cabinClass, { seatLabel })] : [];
        }),
    );
    expect(held.some((coupon) => coupon.seatId === null)).toBe(true);

    const taken = new Set(
      held.flatMap(({ flightId, seatId, seatLabel }) =>
        [seatId, seatLabel].flatMap((value) => (value ? [`${flightId} ${value}`] : [])),
      ),
    );
    const around = buildSeededSale({ ...input, keptCoupons: held });
    const clashes = around.coupons.filter(
      (coupon) =>
        taken.has(`${coupon.flightInstanceId} ${coupon.seatId}`) ||
        taken.has(`${coupon.flightInstanceId} ${coupon.seatLabel}`),
    );
    expect(clashes).toEqual([]);
  });

  it("counts the seats already sold against each cabin's cap", () => {
    const placedOn = new Set(sale.placed.map((item) => item.flightId));
    const routine = input.flights.find(
      (flight) =>
        flight.serviceDate === tomorrow &&
        flight.status === "scheduled" &&
        flight.aircraftTypeCode === "A320" &&
        !placedOn.has(flight.id),
    );
    if (!routine) throw new Error("No routine A320 flight tomorrow.");
    const sellable = new Map(
      sellableOf(routine).map((cabin) => [cabin.cabinClass, cabin.available]),
    );
    const oversold = placed("oversold").flightId;
    const scenarioF = placed("scenario_f").flightId;
    const statuses = ["held", "confirmed", "checked_in"] as const;

    // Business full and all but two economy seats sold, in every state the
    // kernel counts; and the two cases whose figures are totals, part sold.
    const kept = [
      ...times(sellable.get("business") ?? 0, () => keptOn(routine.id, "business")),
      ...times((sellable.get("economy") ?? 0) - 2, (index) =>
        keptOn(routine.id, "economy", { status: statuses[index % 3] ?? "confirmed" }),
      ),
      ...times(10, () => keptOn(oversold, "economy")),
      ...times(5, () => keptOn(scenarioF, "business")),
      ...times(20, () => keptOn(scenarioF, "economy")),
    ];
    const around = buildSeededSale({ ...input, keptCoupons: kept });

    const cabins = new Map(around.segments.map((segment) => [segment.id, segment.cabinClass]));
    const types = new Map(around.passengers.map((person) => [person.id, person.passengerType]));
    const together = groupBy(
      [
        ...around.coupons.map((coupon) => ({
          flightId: coupon.flightInstanceId,
          cabinClass: cabins.get(coupon.bookingSegmentId) as CabinClass,
          passengerType: types.get(coupon.passengerId) as KeptCoupon["passengerType"],
          status: coupon.status,
        })),
        ...kept,
      ].map((coupon) => ({ ...coupon, count: 1 })),
      (coupon) => coupon.flightId,
    );

    expect(soldPast(together)).toEqual([]);
    expect(around.placed.map((item) => item.flightId)).toEqual([...placedOn]);
    expect(soldByCabin(together.get(scenarioF) ?? [])).toEqual({
      business: 14,
      economy: 123,
    });
  });

  it("moves a case off a flight that can no longer show it", () => {
    const flightId = placed("reseat").flightId;
    const around = buildSeededSale({
      ...input,
      keptCoupons: [keptOn(flightId, "economy", { seatLabel: "27A" })],
    });

    expect(around.missing).toEqual([]);
    expect(around.placed.find((item) => item.kind === "reseat")?.flightId).not.toBe(flightId);
    expect(
      around.coupons.filter(
        (coupon) => coupon.flightInstanceId === flightId && coupon.seatLabel === "27A",
      ),
    ).toEqual([]);
  });

  it("takes no room for what the kernel does not count as sold", () => {
    const others = sale.placed.flatMap(({ flightId }) => [
      ...times(200, () => keptOn(flightId, "economy", { status: "standby" })),
      ...times(200, () => keptOn(flightId, "economy", { status: "cancelled" })),
      ...times(200, () => keptOn(flightId, "economy", { passengerType: "infant" })),
    ]);
    const around = buildSeededSale({ ...input, keptCoupons: others });
    expect(rowsOf(around)).toEqual(rowsOf(sale));
  });

  it("leaves a booking that is already there to the recorded one", () => {
    // Two of the sale's own bookings, as the replay would put them back and the
    // loader would find them: a seated journey of two flights, and the placed
    // wheelchair passenger.
    const journey = sale.bookings.find(
      (booking) =>
        (segmentsByBooking.get(booking.id) ?? []).length === 2 &&
        (couponsByBooking.get(booking.id) ?? []).every((coupon) => coupon.seatId !== null),
    );
    const { flightNumber, serviceDate } = placed("wheelchair");
    const wheelchair = bookings.get(
      seededId("booking", `placed:wheelchair:${flightNumber}:${serviceDate}:0`),
    );
    if (!journey || !wheelchair) throw new Error("No booking to put back.");
    const there = [journey, wheelchair];

    const people = there.flatMap((booking) => passengersByBooking.get(booking.id) ?? []);
    const legs = there.flatMap((booking) => segmentsByBooking.get(booking.id) ?? []);
    const flown = there.flatMap((booking) => couponsByBooking.get(booking.id) ?? []);
    const legIds = new Set(legs.map((segment) => segment.id));
    const extras = [...sale.ancillaries, ...sale.ssrs].filter((row) =>
      legIds.has(row.bookingSegmentId),
    );
    const theirs = new Set(
      [...there, ...people, ...legs, ...flown, ...extras].map((row) => row.id),
    );
    const pnrs = new Set(there.map((booking) => booking.pnr));
    const tickets = new Set(people.flatMap((person) => person.ticketNumber ?? []));
    const seatsOfTheirs = new Set(
      flown.map((coupon) => `${coupon.flightInstanceId} ${coupon.seatId}`),
    );

    const around = buildSeededSale({
      ...input,
      takenBookingIds: new Set(there.map((booking) => booking.id)),
      takenPnrs: pnrs,
      takenTickets: tickets,
      keptCoupons: flown.map((coupon) =>
        keptOn(coupon.flightInstanceId, segmentOf(coupon.bookingSegmentId).cabinClass, {
          passengerType: passengerOf(coupon.passengerId).passengerType,
          status: coupon.status,
          seatId: coupon.seatId,
          seatLabel: coupon.seatLabel,
        }),
      ),
    });

    const made = [
      around.bookings,
      around.passengers,
      around.segments,
      around.coupons,
      around.ancillaries,
      around.ssrs,
    ].flatMap((rows) => rows.map((row) => row.id));
    expect(made.filter((id) => theirs.has(id))).toEqual([]);
    expect(around.bookings.filter((booking) => pnrs.has(booking.pnr))).toEqual([]);
    expect(
      around.passengers.filter((person) => tickets.has(person.ticketNumber ?? "")),
    ).toEqual([]);
    expect(
      around.coupons.filter((coupon) =>
        seatsOfTheirs.has(`${coupon.flightInstanceId} ${coupon.seatId}`),
      ),
    ).toEqual([]);

    // The wheelchair case is still placed: its booking is there.
    expect(around.missing).toEqual([]);
    expect(around.placed.map((item) => item.flightId)).toEqual(
      sale.placed.map((item) => item.flightId),
    );
  });
});
