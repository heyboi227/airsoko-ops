import { randomInt, randomUUID } from "node:crypto";
import { expect, type APIRequestContext } from "@playwright/test";
import { and, asc, eq, inArray } from "drizzle-orm";
import { CABIN_CLASSES, type CabinClass } from "@airsoko/contracts";
import { db } from "../../apps/api/src/db/client.ts";
import {
  auditEntries,
  bookingSegments,
  bookings,
  coupons,
  fareProducts,
  flightInstances,
  flightSeatBlocks,
  operationalAlerts,
  passengers,
  seats,
} from "../../apps/api/src/db/schema/index.ts";
import { auth } from "./api.ts";
import type { Preview } from "./crew.ts";

/**
 * A private flight with seats sold on it, for Scenario F and the aircraft
 * changes that carry seats.
 *
 * No screen sells a seat yet, so the passengers are written here, straight into
 * the tables the inventory kernel counts. Like `createLiveFixture`, only the
 * rows it creates are written or removed. The seed now sells seats on every
 * seeded flight, and an aircraft swap on one carries them (decision 51). This
 * fixture's flight is private and outside the seeded window, so the seed neither
 * clears nor sells it, and the fixture's figures stay exact.
 *
 * The flight is a copy of a sector the airframe already flies, a month out.
 * On a seeded day no airframe is clear to take over another's sector -- each
 * is committed or out of position -- which would bury the capacity finding
 * among overlap and repositioning ones. A month out, nothing is committed near
 * the copy, so the smaller airframe it is offered is clear in every other
 * respect -- the fixture checks that before it sells a seat -- and whatever
 * refuses the swap is the seats.
 *
 * Direct setup does not arm the application's seed-recording trigger, and the
 * booking tables are not under it.
 */

const FIXTURE_NOTE = "Temporary Scenario F acceptance fixture";

/** Past the seeded window, where nothing in the operation is committed. */
const DAYS_AHEAD = 30;

const FLIGHT_NUMBERS = Array.from({ length: 100 }, (_, i) => `SO${9800 + i}`);

/** The PNR alphabet: I, O, 0 and 1 are left out because they are misread. */
const PNR_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

/** How many passengers each booking carries, in turn. */
const PARTY_SIZES = [2, 1, 3, 2, 1, 2];

const FIRST_NAMES = ["Ana", "Marko", "Jelena", "Stefan", "Milica", "Nikola", "Ivana", "Luka"];
const LAST_NAMES = ["Jovanović", "Petrović", "Nikolić", "Marković", "Đorđević", "Stojanović"];

type Seats = Partial<Record<CabinClass, number>>;

/**
 * How the flight is sold.
 *
 * - `past_smaller`: each cabin the smaller airframe is short of is sold
 *   half-way into the difference, so the change to it is refused (Scenario F).
 * - `within_smaller`: every cabin two seats short of what the smaller airframe
 *   has, and seated from the back of each cabin, so the change fits everyone
 *   by number but not everyone by seat: row 4 is business on an A320 and
 *   economy on an A319, which ends at row 22.
 * - `oversold`: every seat of the current airframe sold, and two passengers
 *   more in its last cabin, so the flight is short on its own airframe.
 */
export type Sale = "past_smaller" | "within_smaller" | "oversold";

export interface BookedFlightOptions {
  /** `past_smaller` unless said otherwise. */
  sale?: Sale;
  /**
   * Copy the sector's return leg too, on the same airframe and sold the same
   * way, so an aircraft change can be carried onto it.
   */
  withReturnLeg?: boolean;
}

/** A coupon on the flight, as an aircraft change leaves it. */
export interface SeatRow {
  id: string;
  status: string;
  cabinClass: CabinClass;
  seatId: string | null;
  seatLabel: string | null;
}

/** A physical seat of an airframe. */
export interface LayoutRow {
  id: string;
  label: string;
  cabinClass: CabinClass;
  isServiceable: boolean;
}

export interface Airframe {
  id: string;
  registration: string;
  serviceability: string;
  seatCapacity: number;
  seatsByCabin: Seats;
  maintenance: { urgency: string };
}

export interface BookedFlightFixture {
  flight: { id: string; flightNumber: string; serviceDate: string };
  /** The flight's return leg, on the same airframe, when one was asked for. */
  returnLeg: { id: string; flightNumber: string; serviceDate: string } | null;
  /** The airframe on the flight, which seats everybody booked unless it is `oversold`. */
  current: Airframe;
  /** The next size down, clear to fly the sector until the seats were sold. */
  smaller: Airframe;
  /** Another airframe fitted exactly like `current`, clear to fly the sector, if any. */
  twin: Airframe | null;
  /** Seats sold per cabin, as the kernel counts them: no infant, nobody cancelled. */
  sold: Seats;
  /** How many passengers more than seats, per cabin, on the smaller airframe. */
  shortfall: Seats;
  /** The cabins `smaller` cannot seat, front to back. */
  shortCabins: CabinClass[];
  /**
   * The flight and every inventory row on it -- its bookings, passengers,
   * segments, coupons and seat blocks, every column -- as one string, to
   * compare byte for byte.
   */
  snapshot(): Promise<string>;
  /** The audit entries and alerts written against the flight. */
  trail(): Promise<{ audit: number; alerts: number }>;
  /** Every coupon on a flight of the fixture, the outbound unless said otherwise, by id. */
  coupons(flightId?: string): Promise<SeatRow[]>;
  /** The seat blocks on a flight of the fixture, by id. */
  blocks(
    flightId?: string,
  ): Promise<{ id: string; seatId: string | null; seatLabel: string }[]>;
  /** The physical seats of an airframe. */
  layout(aircraftId: string): Promise<LayoutRow[]>;
  /** The audit entries written against a flight of the fixture, oldest first. */
  audit(flightId?: string): Promise<{ action: string; newValue: unknown }[]>;
  /** The alerts raised against a flight of the fixture, oldest first. */
  alerts(
    flightId?: string,
  ): Promise<{ code: string | null; severity: string; title: string }[]>;
  remove(): Promise<void>;
}

/** The cabins `smaller` has fewer seats in than `larger`, front to back. */
function cabinsShortOf(larger: Airframe, smaller: Airframe): CabinClass[] {
  return CABIN_CLASSES.filter(
    (cabin) => (smaller.seatsByCabin[cabin] ?? 0) < (larger.seatsByCabin[cabin] ?? 0),
  );
}

/** Nowhere more seats than `larger`: every passenger `smaller` can seat, `larger` can. */
function fitsInside(smaller: Airframe, larger: Airframe): boolean {
  return CABIN_CLASSES.every(
    (cabin) => (smaller.seatsByCabin[cabin] ?? 0) <= (larger.seatsByCabin[cabin] ?? 0),
  );
}

function byRegistration(a: Airframe, b: Airframe): number {
  return a.registration < b.registration ? -1 : a.registration > b.registration ? 1 : 0;
}

/**
 * Aircraft changes that cut seats in at least two cabins and add them in
 * none, so the finding has to say which cabin is short by how many rather
 * than give one total. The smallest cut comes first -- the next size down,
 * an A320 swapped for an A319 -- because that is the change an operator
 * actually reaches for.
 */
function substitutions(fleet: readonly Airframe[]): { current: Airframe; smaller: Airframe }[] {
  const usable = fleet.filter(
    (airframe) =>
      airframe.serviceability === "in_service" && airframe.maintenance.urgency !== "exceeded",
  );
  return usable
    .flatMap((current) =>
      usable
        .filter(
          (smaller) =>
            smaller.id !== current.id &&
            fitsInside(smaller, current) &&
            cabinsShortOf(current, smaller).length >= 2,
        )
        .map((smaller) => ({ current, smaller })),
    )
    .sort(
      (a, b) =>
        a.current.seatCapacity -
          a.smaller.seatCapacity -
          (b.current.seatCapacity - b.smaller.seatCapacity) ||
        byRegistration(a.current, b.current) ||
        byRegistration(a.smaller, b.smaller),
    );
}

/** Booking references nobody holds yet. */
async function freshReferences(count: number): Promise<string[]> {
  const codes = new Set<string>();
  while (codes.size < count) {
    codes.add(
      Array.from({ length: 6 }, () => PNR_ALPHABET[randomInt(PNR_ALPHABET.length)]).join(""),
    );
  }
  const taken = await db
    .select({ pnr: bookings.pnr })
    .from(bookings)
    .where(inArray(bookings.pnr, [...codes]));
  for (const { pnr } of taken) codes.delete(pnr);
  return [...codes];
}

/** Bookings and their flight left behind by a run that stopped before its teardown. */
async function removeStale(): Promise<void> {
  const stale = await db
    .select({ id: flightInstances.id })
    .from(flightInstances)
    .where(eq(flightInstances.notes, FIXTURE_NOTE));
  if (stale.length === 0) return;
  const flightIds = stale.map((row) => row.id);
  const booked = await db
    .selectDistinct({ id: bookingSegments.bookingId })
    .from(bookingSegments)
    .where(inArray(bookingSegments.flightInstanceId, flightIds));
  if (booked.length > 0) {
    await db.delete(bookings).where(
      inArray(
        bookings.id,
        booked.map((row) => row.id),
      ),
    );
  }
  await db.delete(flightInstances).where(inArray(flightInstances.id, flightIds));
}

type FlightRow = typeof flightInstances.$inferSelect;
type Copy = { id: string; flightNumber: string; serviceDate: string };

/**
 * A copy of a sector `airframe` flies, moved to `serviceDate` -- and of the
 * sector it flies home on, when asked. Null if it flies none, or none it comes
 * straight home from.
 */
async function copyRotation(
  airframe: Airframe,
  serviceDate: string,
  withReturnLeg: boolean,
): Promise<{ flight: Copy; returnLeg: Copy | null } | null> {
  const flown = await db
    .select()
    .from(flightInstances)
    .where(
      and(
        eq(flightInstances.aircraftId, airframe.id),
        inArray(flightInstances.flightType, ["scheduled_passenger", "charter"]),
      ),
    )
    .orderBy(asc(flightInstances.scheduledDeparture), asc(flightInstances.id));

  // The airframe's next sector, when it takes the aeroplane straight back.
  const homeFrom = (sector: FlightRow) =>
    flown.find(
      (next) =>
        next.originAirportId === sector.destinationAirportId &&
        next.destinationAirportId === sector.originAirportId &&
        Date.parse(next.scheduledDeparture) >= Date.parse(sector.scheduledArrival),
    ) ?? null;

  const source = withReturnLeg ? flown.find((sector) => homeFrom(sector)) : flown[0];
  if (!source) return null;
  const sourceHome = withReturnLeg ? homeFrom(source) : null;

  // Whole days, so the copies keep their sectors' local times and block.
  const days = Math.round(
    (Date.parse(`${serviceDate}T00:00:00.000Z`) -
      Date.parse(`${source.serviceDate}T00:00:00.000Z`)) /
      86_400_000,
  );
  const moved = (instant: string) =>
    new Date(Date.parse(instant) + days * 86_400_000).toISOString();
  const movedDate = (date: string) => moved(`${date}T00:00:00.000Z`).slice(0, 10);

  const sectors = [source, ...(sourceHome ? [sourceHome] : [])];
  const dates = [...new Set(sectors.map((sector) => movedDate(sector.serviceDate)))];
  const used = new Set(
    (
      await db
        .select({ number: flightInstances.flightNumber })
        .from(flightInstances)
        .where(inArray(flightInstances.serviceDate, dates))
    ).map((row) => row.number),
  );

  const now = new Date().toISOString();
  const copies: Copy[] = [];
  for (const sector of sectors) {
    const flightNumber = FLIGHT_NUMBERS.find((number) => !used.has(number));
    if (!flightNumber) throw new Error(`No fixture flight number is free on ${serviceDate}.`);
    used.add(flightNumber);
    const id = randomUUID();
    const date = movedDate(sector.serviceDate);

    await db.insert(flightInstances).values({
      ...sector,
      id,
      scheduleId: null,
      flightNumber,
      callsign: `ASO${flightNumber.slice(2)}`,
      marketingAirlineId: null,
      marketingFlightNumber: null,
      serviceDate: date,
      scheduledDeparture: moved(sector.scheduledDeparture),
      scheduledArrival: moved(sector.scheduledArrival),
      estimatedDeparture: null,
      estimatedArrival: null,
      actualDeparture: null,
      actualArrival: null,
      status: "scheduled",
      phase: "preflight",
      delayReason: null,
      delayNote: null,
      cancellationReason: null,
      notes: FIXTURE_NOTE,
      overriddenFields: [],
      createdAt: now,
      updatedAt: now,
    });
    copies.push({ id, flightNumber, serviceDate: date });
  }

  const [flight] = copies;
  if (!flight) return null;
  return { flight, returnLeg: copies[1] ?? null };
}

async function removeFlights(
  ids: readonly string[],
  bookingIds: readonly string[],
): Promise<void> {
  // Bookings first: a segment holds on to its flight, and the bookings take
  // their passengers, segments and coupons with them.
  if (bookingIds.length > 0) await db.delete(bookings).where(inArray(bookings.id, bookingIds));
  if (ids.length === 0) return;
  await db
    .delete(flightInstances)
    .where(and(inArray(flightInstances.id, [...ids]), eq(flightInstances.notes, FIXTURE_NOTE)));
}

/** Seats sold per cabin, and how many more than `smaller` seats, for a sale. */
function salePlan(
  current: Airframe,
  smaller: Airframe,
  sale: Sale,
): { sold: Seats; shortfall: Seats } {
  const sold: Seats = {};
  const shortfall: Seats = {};
  for (const cabin of CABIN_CLASSES) {
    const installed = current.seatsByCabin[cabin] ?? 0;
    if (installed === 0) continue;
    const offered = smaller.seatsByCabin[cabin] ?? 0;
    if (sale === "past_smaller") {
      const short = Math.ceil((installed - offered) / 2);
      if (short > 0) shortfall[cabin] = short;
      sold[cabin] = offered + short;
    } else if (sale === "within_smaller") {
      sold[cabin] = Math.max(0, Math.min(installed, offered) - 2);
    } else {
      sold[cabin] = installed;
    }
  }
  if (sale === "oversold") {
    const last = CABIN_CLASSES.findLast((cabin) => (sold[cabin] ?? 0) > 0);
    if (last) sold[last] = (sold[last] ?? 0) + 2;
    for (const cabin of CABIN_CLASSES) {
      const short = (sold[cabin] ?? 0) - (smaller.seatsByCabin[cabin] ?? 0);
      if (short > 0) shortfall[cabin] = short;
    }
  }
  return { sold, shortfall };
}

/**
 * Sell a flight as `sale` says. With `past_smaller`, the flight is then short
 * on `smaller` overall by exactly the sum of its cabins' shortfalls.
 *
 * Bookings carry one to three passengers. Every fifth is held and unpaid, with
 * no seats; the rest are confirmed and paid, and seated on the airframe when
 * their fare lets them choose -- from the front of each cabin, or with
 * `within_smaller` from the back. A lap infant and a cancelled passenger
 * travel on two of them, and neither holds a seat in the count.
 *
 * Seats are blocked by hand too. One unsold seat, in whichever cabin has the
 * most left -- or with `within_smaller`, two: the frontmost seat `smaller`
 * has by the same number in the same cabin, and the rearmost it has not.
 */
async function sell(
  flight: { id: string; serviceDate: string },
  current: Airframe,
  smaller: Airframe,
  sale: Sale,
): Promise<{ bookingIds: string[]; sold: Seats; shortfall: Seats }> {
  const { sold, shortfall } = salePlan(current, smaller, sale);

  const [products, layout, smallerLayout] = await Promise.all([
    db
      .select({
        id: fareProducts.id,
        cabinClass: fareProducts.cabinClass,
        seatSelection: fareProducts.seatSelection,
      })
      .from(fareProducts)
      .where(eq(fareProducts.active, true))
      .orderBy(asc(fareProducts.tier)),
    db
      .select({ id: seats.id, label: seats.label, cabinClass: seats.cabinClass })
      .from(seats)
      .where(and(eq(seats.aircraftId, current.id), eq(seats.isServiceable, true)))
      .orderBy(asc(seats.row), asc(seats.letter)),
    db
      .select({ label: seats.label, cabinClass: seats.cabinClass })
      .from(seats)
      .where(eq(seats.aircraftId, smaller.id)),
  ]);

  // With `within_smaller`, the two blocks are chosen before anyone is seated.
  const onSmaller = new Map(smallerLayout.map((seat) => [seat.label, seat.cabinClass]));
  const keepsItsSeat = (seat: { label: string; cabinClass: CabinClass }) =>
    onSmaller.get(seat.label) === seat.cabinClass;
  const reserved =
    sale === "within_smaller"
      ? [layout.find(keepsItsSeat), layout.findLast((seat) => !keepsItsSeat(seat))].filter(
          (seat): seat is (typeof layout)[number] => seat !== undefined,
        )
      : [];
  const reservedIds = new Set(reserved.map((seat) => seat.id));

  const now = new Date().toISOString();
  // Nine months old on the day: on a lap, whenever the suite runs.
  const infantBorn = new Date(
    Date.parse(`${flight.serviceDate}T00:00:00.000Z`) - 274 * 86_400_000,
  )
    .toISOString()
    .slice(0, 10);
  const bookingRows: (typeof bookings.$inferInsert)[] = [];
  const passengerRows: (typeof passengers.$inferInsert)[] = [];
  const segmentRows: (typeof bookingSegments.$inferInsert)[] = [];
  const couponRows: (typeof coupons.$inferInsert)[] = [];
  const seated = new Set<string>();
  const references = await freshReferences(400);
  // The infant and the cancelled passenger go in the front cabin.
  const front = CABIN_CLASSES.find((cabin) => (sold[cabin] ?? 0) > 0);
  let travellers = 0;

  const addPassenger = (
    bookingId: string,
    passengerType: "adult" | "infant",
  ): { id: string } => {
    const index = travellers++;
    const id = randomUUID();
    passengerRows.push({
      id,
      bookingId,
      firstName: FIRST_NAMES[index % FIRST_NAMES.length] ?? "Ana",
      lastName: LAST_NAMES[index % LAST_NAMES.length] ?? "Jovanović",
      dateOfBirth: passengerType === "infant" ? infantBorn : `19${60 + (index % 40)}-05-17`,
      passengerType,
    });
    return { id };
  };

  for (const cabin of CABIN_CLASSES) {
    const count = sold[cabin] ?? 0;
    const cabinProducts = products.filter((product) => product.cabinClass === cabin);
    if (count > 0 && cabinProducts.length === 0) {
      throw new Error(`No active fare product sells ${cabin}; has the seed been run?`);
    }
    const free = layout.filter(
      (seat) => seat.cabinClass === cabin && !reservedIds.has(seat.id),
    );
    const nextSeat = () => (sale === "within_smaller" ? free.pop() : free.shift());

    let placed = 0;
    for (let party = 0; placed < count; party++) {
      const size = Math.min(PARTY_SIZES[party % PARTY_SIZES.length] ?? 1, count - placed);
      const held = party % 5 === 4;
      const product = cabinProducts[party % cabinProducts.length];
      if (!product) throw new Error("unreachable");

      const bookingId = randomUUID();
      const segmentId = randomUUID();
      const pnr = references.pop();
      if (!pnr) throw new Error("Ran out of booking references.");
      bookingRows.push({
        id: bookingId,
        pnr,
        paymentStatus: held ? "unpaid" : "paid",
        totalAmount: (size * (cabin === "economy" ? 129 : 489)).toFixed(2),
        contactEmail: `scenario-f-${pnr.toLowerCase()}@example.test`,
      });
      segmentRows.push({
        id: segmentId,
        bookingId,
        flightInstanceId: flight.id,
        sequence: 1,
        cabinClass: cabin,
        fareProductId: product.id,
      });

      for (let i = 0; i < size; i++) {
        const passenger = addPassenger(bookingId, "adult");
        const seat = !held && product.seatSelection ? nextSeat() : undefined;
        if (seat) seated.add(seat.label);
        couponRows.push({
          id: randomUUID(),
          bookingSegmentId: segmentId,
          passengerId: passenger.id,
          flightInstanceId: flight.id,
          status: held ? "held" : "confirmed",
          seatId: seat?.id ?? null,
          seatLabel: seat?.label ?? null,
        });
      }

      // Two who travel but hold no seat: a lap infant on the first booking,
      // and a passenger on the second who has cancelled.
      if (party < 2 && cabin === front) {
        const passenger = addPassenger(bookingId, party === 0 ? "infant" : "adult");
        couponRows.push({
          id: randomUUID(),
          bookingSegmentId: segmentId,
          passengerId: passenger.id,
          flightInstanceId: flight.id,
          status: party === 0 ? "confirmed" : "cancelled",
        });
      }
      placed += size;
    }
  }

  // One unsold seat taken off sale by hand, in whichever cabin has the most
  // left: it must stay where it is whatever the swap does.
  const spare = layout.filter((seat) => !seated.has(seat.label));
  const roomiest = CABIN_CLASSES.map((cabin) => ({
    cabin,
    left: (current.seatsByCabin[cabin] ?? 0) - (sold[cabin] ?? 0),
  })).sort((a, b) => b.left - a.left)[0];
  const blocked =
    sale === "within_smaller"
      ? reserved
      : [spare.findLast((seat) => seat.cabinClass === roomiest?.cabin)].filter(
          (seat): seat is (typeof layout)[number] => seat !== undefined,
        );

  await db.transaction(async (tx) => {
    await tx.insert(bookings).values(bookingRows);
    await tx.insert(passengers).values(passengerRows);
    await tx.insert(bookingSegments).values(segmentRows);
    await tx.insert(coupons).values(couponRows);
    if (blocked.length > 0) {
      await tx.insert(flightSeatBlocks).values(
        blocked.map((seat) => ({
          id: randomUUID(),
          flightInstanceId: flight.id,
          seatId: seat.id,
          seatLabel: seat.label,
          reason: "Held for operational use",
          blockedAt: now,
        })),
      );
    }
  });

  return { bookingIds: bookingRows.map((row) => row.id), sold, shortfall };
}

interface Verdict {
  /** The sector alone. */
  preview: Preview;
  /** The sector and its return leg together, when it has one. */
  returnLegPreview: Preview | null;
}

/** The picker's verdicts on every tail for one flight. */
async function verdictsOn(
  request: APIRequestContext,
  token: string,
  flightId: string,
): Promise<Map<string, Verdict>> {
  const response = await request.get(`/api/flights/${flightId}/aircraft/candidates`, {
    headers: auth(token),
  });
  const text = await response.text();
  expect(response.status(), text).toBe(200);
  const { items } = JSON.parse(text) as {
    items: { id: string; preview: Preview; returnLegPreview: Preview | null }[];
  };
  return new Map(
    items.map((item) => [
      item.id,
      { preview: item.preview, returnLegPreview: item.returnLegPreview },
    ]),
  );
}

/** Fitted alike: the same seats in every cabin. */
function fittedAlike(a: Airframe, b: Airframe): boolean {
  return fitsInside(a, b) && fitsInside(b, a);
}

/**
 * Sell seats on a private flight, and find the airframe that cannot carry
 * them.
 *
 * `token` must hold `flight:assign_aircraft`: the smaller airframe is chosen
 * from the picker's own verdicts on the empty flight, so that "clear in every
 * other respect" is the rules' judgement rather than this file's. So is the
 * twin, and with a return leg both verdicts count: the sector alone, and the
 * sector with its return leg.
 */
export async function createBookedFlightFixture(
  request: APIRequestContext,
  token: string,
  options: BookedFlightOptions = {},
): Promise<BookedFlightFixture> {
  const saleKind = options.sale ?? "past_smaller";
  const withReturnLeg = options.withReturnLeg ?? false;
  await removeStale();

  const response = await request.get("/api/aircraft", { headers: auth(token) });
  expect(response.status()).toBe(200);
  const fleet = ((await response.json()) as { items: Airframe[] }).items;

  const date = new Date();
  date.setUTCDate(date.getUTCDate() + DAYS_AHEAD);
  const serviceDate = date.toISOString().slice(0, 10);

  // One copy per airframe tried, each with the picker's verdicts on every
  // tail while nothing is sold on it. Copies not chosen are removed.
  const copies = new Map<
    string,
    { flight: Copy; returnLeg: Copy | null; verdicts: Map<string, Verdict> } | null
  >();
  const flightsOf = (copy: { flight: Copy; returnLeg: Copy | null }) => [
    copy.flight.id,
    ...(copy.returnLeg ? [copy.returnLeg.id] : []),
  ];
  const discard = async (keep?: string) => {
    for (const copy of copies.values()) {
      if (copy && copy.flight.id !== keep) await removeFlights(flightsOf(copy), []);
    }
  };
  const clear = (verdict: Verdict | undefined) =>
    Boolean(
      verdict?.preview.applicable && (!withReturnLeg || verdict.returnLegPreview?.applicable),
    );

  let bookingIds: string[] = [];
  let chosen: { flight: Copy; returnLeg: Copy | null } | undefined;
  try {
    for (const { current, smaller } of substitutions(fleet)) {
      if (!copies.has(current.id)) {
        const rotation = await copyRotation(current, serviceDate, withReturnLeg);
        const copy = rotation ? { ...rotation, verdicts: new Map<string, Verdict>() } : null;
        copies.set(current.id, copy);
        if (copy) copy.verdicts = await verdictsOn(request, token, copy.flight.id);
      }
      const copy = copies.get(current.id);
      if (!copy || !clear(copy.verdicts.get(smaller.id))) continue;
      const twin =
        fleet
          .filter((airframe) => airframe.id !== current.id && fittedAlike(airframe, current))
          .sort(byRegistration)
          .find((airframe) => clear(copy.verdicts.get(airframe.id))) ?? null;
      if (saleKind === "oversold" && !twin) continue;

      const { flight, returnLeg } = copy;
      chosen = copy;
      await discard(flight.id);
      const sale = await sell(flight, current, smaller, saleKind);
      bookingIds = sale.bookingIds;
      if (returnLeg) {
        bookingIds = [
          ...bookingIds,
          ...(await sell(returnLeg, current, smaller, saleKind)).bookingIds,
        ];
      }
      const ids = bookingIds;
      const flightIds = flightsOf(copy);

      return {
        flight,
        returnLeg,
        current,
        smaller,
        twin,
        sold: sale.sold,
        shortfall: sale.shortfall,
        shortCabins: CABIN_CLASSES.filter((cabin) => (sale.shortfall[cabin] ?? 0) > 0),

        async snapshot() {
          const [rows, bookingRows, passengerRows, segmentRows, couponRows, blockRows] =
            await Promise.all([
              db
                .select()
                .from(flightInstances)
                .where(inArray(flightInstances.id, flightIds))
                .orderBy(asc(flightInstances.id)),
              db
                .select()
                .from(bookings)
                .where(inArray(bookings.id, ids))
                .orderBy(asc(bookings.id)),
              db
                .select()
                .from(passengers)
                .where(inArray(passengers.bookingId, ids))
                .orderBy(asc(passengers.id)),
              db
                .select()
                .from(bookingSegments)
                .where(inArray(bookingSegments.flightInstanceId, flightIds))
                .orderBy(asc(bookingSegments.id)),
              db
                .select()
                .from(coupons)
                .where(inArray(coupons.flightInstanceId, flightIds))
                .orderBy(asc(coupons.id)),
              db
                .select()
                .from(flightSeatBlocks)
                .where(inArray(flightSeatBlocks.flightInstanceId, flightIds))
                .orderBy(asc(flightSeatBlocks.id)),
            ]);
          return JSON.stringify(
            {
              flights: rows,
              bookings: bookingRows,
              passengers: passengerRows,
              segments: segmentRows,
              coupons: couponRows,
              blocks: blockRows,
            },
            null,
            1,
          );
        },

        async trail() {
          const [audit, alerts] = await Promise.all([
            db
              .select({ id: auditEntries.id })
              .from(auditEntries)
              .where(eq(auditEntries.resourceId, flight.id)),
            db
              .select({ id: operationalAlerts.id })
              .from(operationalAlerts)
              .where(eq(operationalAlerts.resourceId, flight.id)),
          ]);
          return { audit: audit.length, alerts: alerts.length };
        },

        coupons: (flightId = flight.id) =>
          db
            .select({
              id: coupons.id,
              status: coupons.status,
              cabinClass: bookingSegments.cabinClass,
              seatId: coupons.seatId,
              seatLabel: coupons.seatLabel,
            })
            .from(coupons)
            .innerJoin(bookingSegments, eq(bookingSegments.id, coupons.bookingSegmentId))
            .where(eq(coupons.flightInstanceId, flightId))
            .orderBy(asc(coupons.id)),

        blocks: (flightId = flight.id) =>
          db
            .select({
              id: flightSeatBlocks.id,
              seatId: flightSeatBlocks.seatId,
              seatLabel: flightSeatBlocks.seatLabel,
            })
            .from(flightSeatBlocks)
            .where(eq(flightSeatBlocks.flightInstanceId, flightId))
            .orderBy(asc(flightSeatBlocks.id)),

        layout: (aircraftId) =>
          db
            .select({
              id: seats.id,
              label: seats.label,
              cabinClass: seats.cabinClass,
              isServiceable: seats.isServiceable,
            })
            .from(seats)
            .where(eq(seats.aircraftId, aircraftId)),

        audit: (flightId = flight.id) =>
          db
            .select({ action: auditEntries.action, newValue: auditEntries.newValue })
            .from(auditEntries)
            .where(eq(auditEntries.resourceId, flightId))
            .orderBy(asc(auditEntries.occurredAt), asc(auditEntries.id)),

        alerts: (flightId = flight.id) =>
          db
            .select({
              code: operationalAlerts.code,
              severity: operationalAlerts.severity,
              title: operationalAlerts.title,
            })
            .from(operationalAlerts)
            .where(eq(operationalAlerts.resourceId, flightId))
            .orderBy(asc(operationalAlerts.raisedAt), asc(operationalAlerts.id)),

        remove: () => removeFlights(flightIds, ids),
      };
    }
  } catch (error) {
    if (chosen) await removeFlights(flightsOf(chosen), bookingIds);
    await discard(chosen?.flight.id);
    throw error;
  }

  await discard();
  throw new Error(
    `No airframe smaller in two cabins than another is clear to fly a sector${
      withReturnLeg ? " and its return leg" : ""
    } on ${serviceDate}${saleKind === "oversold" ? ", with a twin of the larger to take it" : ""}. ` +
      "The fixture needs an aircraft change that cuts seats in more than one cabin.",
  );
}
