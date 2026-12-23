import { createHash } from "node:crypto";
import {
  CABIN_CLASSES,
  type CabinClass,
  type CouponStatus,
  type FlightStatus,
  type FlightType,
  type PassengerType,
  type SsrCode,
} from "@airsoko/contracts";
import {
  DAY_MS,
  HOUR_MS,
  MINUTE_MS,
  addLocalDays,
  epochMs,
  flightCapacity,
  flightInventory,
  formatLocalTime,
  seatsOffSale,
  soldByCabin,
  takesSeat,
  toInstant,
  type LayoutSeat,
  type OperationalPolicy,
  type SeatsByCabin,
} from "@airsoko/domain";
import { seededId } from "../ids.ts";
import type {
  ancillaryServices,
  bookingSegments,
  bookings,
  coupons,
  passengers,
  specialServiceRequests,
} from "../schema/index.ts";
import { GIVEN_NAMES, SURNAMES } from "./reference/crew.ts";
import {
  INTERNATIONAL_GIVEN_NAMES,
  INTERNATIONAL_SURNAMES,
} from "./reference/passenger-names.ts";

/**
 * The seeded bookings: who has bought a seat on what, worked out from the
 * flights and the seats alone.
 *
 * Demand follows a booking curve: the nearer a departure, the fuller the
 * flight, and every figure is drawn from the flight's own number and date, so
 * the same day seeds the same passengers. Parties of one to five travel one
 * way, out and back, or on through the hub, and each cabin is sold up to its
 * curve, never past what the inventory kernel would sell -- except for one
 * oversold cabin, placed on purpose with the other cases the booking screens
 * exist to show.
 *
 * A booking made in the console carries no marker, so the clear leaves it
 * alone, and every coupon still on a flight is taken. Its seat and its seat
 * number are not given out again, and what the kernel counts as sold counts
 * toward the curve and against the cap. Bookings are not recorded yet. Once
 * they are, the replay puts them back before the sale (decision 32), and a
 * seeded booking that the console changed comes back the same way: the
 * recorded one wins, and the sale does not make it again.
 *
 * This builds and `bookings.ts` writes, the way `crew-roster.ts` builds what
 * `crew.ts` writes. The unit test runs under `npm test`, which has no
 * database, so nothing imported here may reach the client, however
 * indirectly.
 */

/** The same fixed instant every seeded row carries; it marks them as the seed's. */
const SEED_EPOCH = "2026-01-01T00:00:00.000Z";

// --- The input --------------------------------------------------------------

export interface SaleFlight {
  id: string;
  flightNumber: string;
  serviceDate: string;
  originIata: string;
  destinationIata: string;
  originCountry: string;
  destinationCountry: string;
  originTimeZone: string;
  scheduledDeparture: string;
  scheduledArrival: string;
  /**
   * The delayed departure, when there is one. Check-in opens and closes on the
   * departure the flight is expected to make, as its status does.
   */
  estimatedDeparture: string | null;
  status: FlightStatus;
  flightType: FlightType;
  aircraftId: string | null;
  aircraftTypeCode: string | null;
  plannedTypeCode: string | null;
  distanceNm: number;
  cancellationReason: string | null;
}

export interface SaleFareProduct {
  id: string;
  code: string;
  cabinClass: CabinClass;
  seatSelection: boolean;
}

/**
 * A coupon on a flight that was not the seed's to clear. Its seat, its seat
 * number and, where the kernel counts it, its place in the cabin are taken.
 */
export interface KeptCoupon {
  flightId: string;
  cabinClass: CabinClass;
  passengerType: PassengerType;
  status: CouponStatus;
  seatId: string | null;
  seatLabel: string | null;
}

export interface SaleInput {
  reference: string;
  now: string;
  hub: string;
  flights: readonly SaleFlight[];
  seatsByAircraft: ReadonlyMap<string, readonly LayoutSeat[]>;
  cabinsByAircraft: ReadonlyMap<string, SeatsByCabin>;
  plannedLayouts: ReadonlyMap<string, readonly SeatsByCabin[]>;
  blocksByFlight: ReadonlyMap<string, readonly { seatLabel: string }[]>;
  fareProducts: readonly SaleFareProduct[];
  countries: readonly string[];
  /**
   * The bookings still there once the seed's own were cleared, by id. One with
   * an id the sale would make can only be a seeded booking put back as the
   * console changed it -- by the replay, once bookings are recorded (decision
   * 32) -- so it is left alone.
   */
  takenBookingIds: ReadonlySet<string>;
  /** Booking references and ticket numbers already held by rows that are staying. */
  takenPnrs: ReadonlySet<string>;
  takenTickets: ReadonlySet<string>;
  /**
   * The coupons left on the flights once the seed's own were cleared: the
   * console's bookings, and once bookings are recorded, those the replay
   * restores ahead of the sale (decision 32). What they hold is not the seed's
   * to sell again.
   */
  keptCoupons: readonly KeptCoupon[];
  policy: OperationalPolicy;
}

// --- The output -------------------------------------------------------------

export type BookingRow = typeof bookings.$inferSelect;
export type PassengerRow = typeof passengers.$inferSelect;
export type SegmentRow = typeof bookingSegments.$inferSelect;
export type CouponRow = typeof coupons.$inferSelect;
export type AncillaryRow = typeof ancillaryServices.$inferSelect;
export type SsrRow = typeof specialServiceRequests.$inferSelect;

export type PlacedKind =
  "oversold" | "scenario_f" | "reseat" | "unaccompanied_minor" | "wheelchair";

export interface PlacedCase {
  kind: PlacedKind;
  flightId: string;
  flightNumber: string;
  serviceDate: string;
  /** Figures and seat numbers only, never a name: it goes to the log. */
  summary: string;
}

export interface SeededSale {
  bookings: BookingRow[];
  passengers: PassengerRow[];
  segments: SegmentRow[];
  coupons: CouponRow[];
  ancillaries: AncillaryRow[];
  ssrs: SsrRow[];
  placed: PlacedCase[];
  /** Placed cases the timetable had no flight for. */
  missing: PlacedKind[];
}

// --- Demand -----------------------------------------------------------------

/** The share of a cabin's sellable seats sold on the day, and less each day further out. */
const LOAD_TODAY = 0.8;
const LOAD_PER_DAY_AHEAD = 0.06;
const CABIN_DEMAND: Readonly<Record<CabinClass, number>> = {
  business: 0.55,
  premium_economy: 0.7,
  economy: 1,
};

/** Party sizes and how often each travels. */
const PARTY_SIZES: readonly (readonly [number, number])[] = [
  [1, 0.58],
  [2, 0.24],
  [3, 0.09],
  [4, 0.07],
  [5, 0.02],
];
const INFANT_SHARE = 0.05;
const CHILD_SHARE = 0.5;

const RETURN_SHARE = 0.4;
const CONNECTION_SHARE = 0.18;
const RETURN_WITHIN_DAYS = 5;
const MINIMUM_STAY_MS = 3 * HOUR_MS;
const MINIMUM_CONNECTION_MS = 45 * MINUTE_MS;
const MAXIMUM_CONNECTION_MS = 6 * HOUR_MS;

const HELD_SHARE = 0.04;
const HELD_AHEAD_MS = 24 * HOUR_MS;
const CANCELLED_BOOKING_SHARE = 0.01;
const CANCELLED_COUPON_SHARE = 0.015;
const CHECKED_IN_SHARE_FLOWN = 0.97;
const CHECK_IN_EARLIEST_MINUTES = 150;
const CHECK_IN_LATEST_MINUTES = 25;
const PRE_SEATED_SHARE = 0.6;
/** The load, as a share of what economy sells, that puts a party on standby. */
const STANDBY_FROM_LOAD = 0.85;

const DEPARTED: ReadonlySet<FlightStatus> = new Set([
  "taxi_out",
  "airborne",
  "taxi_in",
  "arrived",
  "diverted",
]);

// --- Fares ------------------------------------------------------------------

/** Demonstration figures in euros: fare products carry no price. */
const FARE_BASE = 35;
const FARE_PER_NM = 0.12;
const PRODUCT_FACTOR: Readonly<Record<string, number>> = {
  ECOLGT: 1,
  ECOSTD: 1.3,
  ECOFLX: 1.8,
  PRESTD: 2.2,
  PREFLX: 2.8,
  BUSSVR: 3.2,
  BUSFLX: 4.2,
};
const TYPE_FACTOR: Readonly<Record<PassengerType, number>> = {
  adult: 1,
  child: 0.75,
  infant: 0.1,
};
const CHECKED_BAG_AMOUNT = 35;
const EXTRA_LEGROOM_AMOUNT = 18;

type Mix = readonly (readonly [string, number])[];

/** Which products a cabin's passengers buy, by how far they are flying. */
function fareMix(cabin: CabinClass, distanceNm: number): Mix {
  if (cabin === "premium_economy") {
    return [
      ["PRESTD", 0.7],
      ["PREFLX", 0.3],
    ];
  }
  if (cabin === "business") {
    return distanceNm >= 1100
      ? [
          ["BUSSVR", 0.5],
          ["BUSFLX", 0.5],
        ]
      : [
          ["BUSSVR", 0.65],
          ["BUSFLX", 0.35],
        ];
  }
  const [light, standard, flex] =
    distanceNm < 600
      ? [0.5, 0.38, 0.12]
      : distanceNm < 1100
        ? [0.4, 0.45, 0.15]
        : [0.2, 0.6, 0.2];
  return [
    ["ECOLGT", light],
    ["ECOSTD", standard],
    ["ECOFLX", flex],
  ];
}

// --- Words and numbers ------------------------------------------------------

/** IATA's special meal codes: a meal the passenger asked for, not why. */
const MEAL_CODES = ["VGML", "MOML", "KSML", "DBML", "GFML"] as const;
const MEAL_SHARE = 0.01;
const MEAL_FROM_NM = 1100;
const WHEELCHAIR_SHARE = 0.004;
const UNACCOMPANIED_NOTE =
  "Unaccompanied minor: escorted from check-in to handover on arrival.";

/** Passenger names, contacts and references are invented; these keep them so. */
const EMAIL_DOMAINS = ["mail", "post", "inbox"] as const;
const SERBIAN_PARTY_SHARE = 0.55;
const PHONE_SHARE = 0.6;
const PNR_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const TICKET_PREFIX = "0009";

const LETTERS: Readonly<Record<string, string>> = {
  đ: "dj",
  ø: "o",
  æ: "ae",
  ß: "ss",
  ł: "l",
  ı: "i",
};

/** A name as the local part of an address spells it: plain lowercase letters. */
export function emailName(name: string): string {
  return [...name.toLowerCase()]
    .map((letter) => LETTERS[letter] ?? letter)
    .join("")
    .normalize("NFD")
    .replace(/[^a-z]/g, "");
}

// --- Deterministic pseudo-randomness ----------------------------------------

type Rng = () => number;

/** A small fast generator (mulberry32), seeded from a hash of what it is for. */
function stream(key: string): Rng {
  let state = createHash("sha256").update(key).digest().readUInt32BE(0);
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = state;
    mixed = Math.imul(mixed ^ (mixed >>> 15), mixed | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 0x1_0000_0000;
  };
}

function choose<T>(rng: Rng, options: readonly T[]): T {
  const option = options[Math.floor(rng() * options.length)];
  if (option === undefined) throw new Error("choose() called with an empty list");
  return option;
}

/** An integer in [min, max]. */
function between(rng: Rng, min: number, max: number): number {
  return min + Math.floor(rng() * (max - min + 1));
}

/** The value whose share of the whole `at`, in [0, 1), falls in. */
function weighted<T>(at: number, options: readonly (readonly [T, number])[]): T {
  const total = options.reduce((sum, [, share]) => sum + share, 0);
  let reached = 0;
  for (const [option, share] of options) {
    reached += share / total;
    if (at < reached) return option;
  }
  const last = options.at(-1);
  if (!last) throw new Error("weighted() called with an empty list");
  return last[0];
}

// --- Flights as they are sold -----------------------------------------------

type ByCabin = Record<CabinClass, number>;

interface SeatRowPool {
  seats: readonly LayoutSeat[];
  free: boolean[];
}

interface SeatPool {
  rows: SeatRowPool[];
  rng: Rng;
}

interface Load {
  flight: SaleFlight;
  key: string;
  departure: number;
  arrival: number;
  /** The departure check-in is counted from. */
  checkInFrom: number;
  /** Days from the reference date. */
  day: number;
  installed: SeatsByCabin;
  /** What each cabin sells: the kernel's available seats on an empty flight. */
  cap: ByCabin;
  target: ByCabin;
  /** Seats sold, by the coupons already there and by the seed. */
  sold: ByCabin;
  /** The coupons already there, which the seed sells around. */
  kept: readonly KeptCoupon[];
  /** Every coupon the seed sold on the flight, in the order it sold them. */
  coupons: Sold[];
  pools: Map<CabinClass, SeatPool>;
  placed: PlacedKind | null;
}

const noSeats = (): ByCabin => ({ business: 0, premium_economy: 0, economy: 0 });

function loadOf(flight: SaleFlight, input: SaleInput, kept: readonly KeptCoupon[]): Load {
  const key = `${flight.flightNumber}:${flight.serviceDate}`;
  const capacity = flightCapacity({
    flightType: flight.flightType,
    aircraft: flight.aircraftId ? (input.cabinsByAircraft.get(flight.aircraftId) ?? {}) : null,
    plannedTypeLayouts:
      !flight.aircraftId && flight.plannedTypeCode
        ? (input.plannedLayouts.get(flight.plannedTypeCode) ?? [])
        : [],
  });
  const figures = flightInventory({
    capacity,
    coupons: [],
    offSale: seatsOffSale(
      flight.aircraftId ? (input.seatsByAircraft.get(flight.aircraftId) ?? []) : [],
      input.blocksByFlight.get(flight.id) ?? [],
    ),
    policy: input.policy,
  });

  const day = Math.round(
    (epochMs(`${flight.serviceDate}T00:00:00.000Z`) -
      epochMs(`${input.reference}T00:00:00.000Z`)) /
      DAY_MS,
  );
  const base = day <= 0 ? LOAD_TODAY : LOAD_TODAY - LOAD_PER_DAY_AHEAD * day;
  const demand = base * (0.85 + 0.27 * stream(`load:${key}`)());

  const cap = noSeats();
  const target = noSeats();
  for (const cabin of figures.cabins) {
    cap[cabin.cabinClass] = cabin.available;
    target[cabin.cabinClass] = Math.min(
      cabin.available,
      Math.round(cabin.available * demand * CABIN_DEMAND[cabin.cabinClass]),
    );
  }

  // What the coupons already there have sold, as the kernel counts it, is sold:
  // they and the seed meet the curve and keep within the cap together.
  const already = soldByCabin(kept.map((coupon) => ({ ...coupon, count: 1 })));
  const sold = noSeats();
  for (const cabin of CABIN_CLASSES) sold[cabin] = already[cabin] ?? 0;

  return {
    flight,
    key,
    departure: epochMs(flight.scheduledDeparture),
    arrival: epochMs(flight.scheduledArrival),
    checkInFrom: epochMs(flight.estimatedDeparture ?? flight.scheduledDeparture),
    day,
    installed: capacity.seatsByCabin,
    cap,
    target,
    sold,
    kept,
    coupons: [],
    pools: new Map(),
    placed: null,
  };
}

/** The cabin a passenger booked in `cabin` travels in here, or null if there is none. */
function cabinOn(load: Load, cabin: CabinClass): CabinClass | null {
  if ((load.installed[cabin] ?? 0) > 0) return cabin;
  if (cabin === "premium_economy" && (load.installed.economy ?? 0) > 0) return "economy";
  return null;
}

// --- Seats ------------------------------------------------------------------

/** The serviceable seats of one cabin of a flight's airframe still to give, row by row. */
function seatPool(load: Load, cabin: CabinClass, input: SaleInput): SeatPool {
  let pool = load.pools.get(cabin);
  if (pool) return pool;

  const aircraftSeats = load.flight.aircraftId
    ? (input.seatsByAircraft.get(load.flight.aircraftId) ?? [])
    : [];
  // Numbers blocked by hand or held by a coupon already there, and the seats
  // those coupons are in: a flight gives each to one passenger.
  const closedLabels = new Set([
    ...(input.blocksByFlight.get(load.flight.id) ?? []).map((block) => block.seatLabel),
    ...load.kept.flatMap((coupon) => coupon.seatLabel ?? []),
  ]);
  const heldSeats = new Set(load.kept.flatMap((coupon) => coupon.seatId ?? []));
  const rows = new Map<number, LayoutSeat[]>();
  for (const seat of aircraftSeats) {
    if (seat.cabinClass !== cabin) continue;
    const row = rows.get(seat.row) ?? [];
    row.push(seat);
    rows.set(seat.row, row);
  }

  pool = {
    rows: [...rows.entries()]
      .sort(([a], [b]) => a - b)
      .map(([, row]) => {
        const sorted = row.sort((a, b) => (a.letter < b.letter ? -1 : 1));
        return {
          seats: sorted,
          free: sorted.map(
            (seat) =>
              seat.isServiceable &&
              !closedLabels.has(seat.label) &&
              !heldSeats.has(seat.seatId),
          ),
        };
      }),
    rng: stream(`seats:${load.key}:${cabin}`),
  };
  load.pools.set(cabin, pool);
  return pool;
}

/**
 * Up to `count` free seats, together in one row where a row has that many side
 * by side, from a row chosen at random; otherwise the next free ones from
 * there on.
 */
function takeSeats(pool: SeatPool, count: number): LayoutSeat[] {
  const { rows, rng } = pool;
  if (count <= 0 || rows.length === 0) return [];
  const start = Math.floor(rng() * rows.length);

  for (let step = 0; step < rows.length; step += 1) {
    const row = rows[(start + step) % rows.length];
    if (!row) continue;
    const starts: number[] = [];
    let run = 0;
    for (const [index, free] of row.free.entries()) {
      run = free ? run + 1 : 0;
      if (run >= count) starts.push(index - count + 1);
    }
    if (starts.length === 0) continue;
    const at = choose(rng, starts);
    row.free.fill(false, at, at + count);
    return row.seats.slice(at, at + count);
  }

  const taken: LayoutSeat[] = [];
  for (let step = 0; step < rows.length && taken.length < count; step += 1) {
    const row = rows[(start + step) % rows.length];
    if (!row) continue;
    for (const [index, seat] of row.seats.entries()) {
      if (taken.length === count) break;
      if (!row.free[index]) continue;
      row.free[index] = false;
      taken.push(seat);
    }
  }
  return taken;
}

// --- Selling ----------------------------------------------------------------

interface Leg {
  load: Load;
  cabin: CabinClass;
}

interface Order {
  key: string;
  rng: Rng;
  legs: readonly Leg[];
  /** Passengers in order, those who take a seat first and a lap infant last. */
  types: readonly PassengerType[];
  /** A placed case: ticketed and paid, whatever its flight. */
  placed?: boolean;
  standby?: boolean;
  /** Seat numbers held with no seat behind them, one per passenger. */
  labels?: readonly string[];
  /** Given seats whatever their fare would say, or none yet. */
  seating?: "all" | "none";
}

/** A coupon as sold, with what is needed to seat it later. */
interface Sold {
  coupon: CouponRow;
  bookingId: string;
  load: Load;
  cabin: CabinClass;
  /** The key its ancillaries and requests are named under. */
  key: string;
  takesSeat: boolean;
}

interface Ledger {
  input: SaleInput;
  now: number;
  sale: SeededSale;
  /** What each booking costs, in cents, by booking id. */
  cents: Map<string, number>;
  pnrs: Set<string>;
  serial: number;
  products: ReadonlyMap<string, SaleFareProduct>;
  countries: readonly string[];
}

function reference(ledger: Ledger, key: string): string {
  for (let attempt = 0; ; attempt += 1) {
    const digest = createHash("sha256").update(`pnr:${key}:${attempt}`).digest();
    let pnr = "";
    for (let index = 0; index < 6; index += 1) {
      pnr += PNR_ALPHABET[(digest[index] ?? 0) % PNR_ALPHABET.length];
    }
    if (!ledger.pnrs.has(pnr)) {
      ledger.pnrs.add(pnr);
      return pnr;
    }
  }
}

function ticket(ledger: Ledger): string {
  let number: string;
  do {
    ledger.serial += 1;
    number = `${TICKET_PREFIX}${String(ledger.serial).padStart(9, "0")}`;
  } while (ledger.input.takenTickets.has(number));
  return number;
}

function charge(ledger: Ledger, bookingId: string, amount: number): void {
  ledger.cents.set(bookingId, (ledger.cents.get(bookingId) ?? 0) + Math.round(amount * 100));
}

function addAncillary(
  ledger: Ledger,
  sold: Sold,
  suffix: "bag" | "legroom",
  kind: string,
  description: string,
  amount: number,
): void {
  ledger.sale.ancillaries.push({
    id: seededId("ancillary", `${sold.key}:${suffix}`),
    bookingSegmentId: sold.coupon.bookingSegmentId,
    passengerId: sold.coupon.passengerId,
    kind,
    description,
    quantity: 1,
    amount: amount.toFixed(2),
    createdAt: SEED_EPOCH,
    updatedAt: SEED_EPOCH,
  });
  charge(ledger, sold.bookingId, amount);
}

function seatOn(ledger: Ledger, sold: Sold, seat: LayoutSeat): void {
  sold.coupon.seatId = seat.seatId;
  sold.coupon.seatLabel = seat.label;
  if (sold.cabin === "economy" && seat.isExtraLegroom) {
    addAncillary(
      ledger,
      sold,
      "legroom",
      "extra_legroom",
      "Extra legroom seat",
      EXTRA_LEGROOM_AMOUNT,
    );
  }
}

/**
 * One booking: its passengers, a segment for each flight of its journey, a
 * coupon for each passenger on each, their seats, bags and requests. None of
 * them where a booking of its id is there already.
 */
function issue(ledger: Ledger, order: Order): Sold[] {
  const { input, sale, now } = ledger;
  const { key, rng, legs, types } = order;
  const first = legs[0];
  if (!first) throw new Error(`Booking ${key} has no flight.`);

  const bookingId = seededId("booking", key);
  // It stands as it was put back, as a recorded flight does. Its seats are
  // among the kept coupons, so there is nothing to count here either.
  if (input.takenBookingIds.has(bookingId)) return [];
  const pnr = reference(ledger, key);

  // The party: one surname, and one language of names.
  const serbian = rng() < SERBIAN_PARTY_SHARE;
  const names = serbian ? GIVEN_NAMES : INTERNATIONAL_GIVEN_NAMES;
  const surname = choose(rng, serbian ? SURNAMES : INTERNATIONAL_SURNAMES);
  const born = first.load.flight.serviceDate;

  const party = types.map((type, index) => {
    const given = choose<string>(rng, rng() < 0.5 ? names.women : names.men);
    const age =
      type === "infant"
        ? between(rng, 14, 690)
        : type === "child"
          ? // A child placed alone is eight; the others are 2 to 11.
            order.placed
            ? between(rng, 3_000, 3_200)
            : between(rng, 732, 4_379)
          : between(rng, 6_588, 29_199);
    const dateOfBirth = toInstant(epochMs(`${born}T00:00:00.000Z`) - age * DAY_MS).slice(0, 10);
    return {
      id: seededId("passenger", `${key}:${index}`),
      type,
      firstName: given,
      dateOfBirth,
    };
  });

  const nationality = () => {
    const at = rng();
    if (at < 0.55) return "RS";
    if (at < 0.8) {
      return rng() < 0.5
        ? first.load.flight.originCountry
        : first.load.flight.destinationCountry;
    }
    return choose(rng, ledger.countries);
  };
  const leadNationality = nationality();

  const lead = party[0];
  if (!lead) throw new Error(`Booking ${key} has no passenger.`);
  const email =
    `${emailName(lead.firstName)}.${emailName(surname)}${String(between(rng, 0, 99)).padStart(2, "0")}` +
    `@${choose(rng, EMAIL_DOMAINS)}.example`;
  const phone =
    rng() < PHONE_SHARE ? `+44 7700 900${String(between(rng, 0, 999)).padStart(3, "0")}` : null;

  // What the booking has become. A cancelled flight's passengers are confirmed
  // and waiting to be moved, so none of them has held or cancelled it.
  const protectedLeg = legs.some(
    (leg) => leg.load.flight.status === "cancelled" || leg.load.placed === "oversold",
  );
  const held =
    !order.placed &&
    !order.standby &&
    !protectedLeg &&
    first.load.departure - now >= HELD_AHEAD_MS &&
    rng() < HELD_SHARE;
  const cancelled =
    !order.placed &&
    !order.standby &&
    !held &&
    !protectedLeg &&
    rng() < CANCELLED_BOOKING_SHARE;

  const booking: BookingRow = {
    id: bookingId,
    pnr,
    paymentStatus: held ? "unpaid" : "paid",
    currency: "EUR",
    totalAmount: "0.00",
    contactEmail: email,
    contactPhone: phone,
    createdAt: SEED_EPOCH,
    updatedAt: SEED_EPOCH,
  };
  sale.bookings.push(booking);

  for (const [index, person] of party.entries()) {
    sale.passengers.push({
      id: person.id,
      bookingId,
      firstName: person.firstName,
      lastName: surname,
      dateOfBirth: person.dateOfBirth,
      nationality: index === 0 || person.type !== "adult" ? leadNationality : nationality(),
      passengerType: person.type,
      email: index === 0 ? email : null,
      phone: index === 0 ? phone : null,
      loyaltyNumber: null,
      ticketNumber: held ? null : ticket(ledger),
      createdAt: SEED_EPOCH,
      updatedAt: SEED_EPOCH,
    });
  }

  const fareDraw = rng();
  const wheelchair = party.map(
    (person) => !order.placed && person.type === "adult" && rng() < WHEELCHAIR_SHARE,
  );
  const sold: Sold[] = [];

  for (const [sequence, leg] of legs.entries()) {
    const { load, cabin } = leg;
    const flight = load.flight;

    // Seats go with fares that let a passenger choose one. The oversold flight
    // is seated to its last row, so all its economy passengers are on such a
    // fare, as are those a placed case seats or gives a seat number to.
    const seatsFare =
      (load.placed === "oversold" && cabin === "economy") ||
      order.seating === "all" ||
      order.labels !== undefined;
    const mix = fareMix(cabin, flight.distanceNm).filter(
      ([code]) => !seatsFare || ledger.products.get(code)?.seatSelection === true,
    );
    const code = weighted(fareDraw, mix);
    const product = ledger.products.get(code);
    if (!product) throw new Error(`No fare product ${code} is on sale.`);

    const segmentId = seededId("booking_segment", `${key}:${sequence}`);
    const disrupted = flight.status === "cancelled";
    sale.segments.push({
      id: segmentId,
      bookingId,
      flightInstanceId: flight.id,
      sequence: sequence + 1,
      cabinClass: cabin,
      fareProductId: product.id,
      disruptedAt: disrupted
        ? toInstant(
            Math.min(load.departure - DAY_MS, epochMs(`${input.reference}T00:00:00.000Z`), now),
          )
        : null,
      disruptionNote: disrupted
        ? flight.cancellationReason
          ? `Flight cancelled: ${flight.cancellationReason}`
          : "Flight cancelled."
        : null,
      createdAt: SEED_EPOCH,
      updatedAt: SEED_EPOCH,
    });

    const departed = DEPARTED.has(flight.status);
    const open = !disrupted && !departed && flight.status !== "scheduled";
    let leadStatus: CouponStatus = "confirmed";
    let leadCheckedInAt: string | null = null;
    const legSold: Sold[] = [];

    for (const [index, person] of party.entries()) {
      let status: CouponStatus;
      let checkedInAt: string | null = null;

      if (!takesSeat(person.type)) {
        // An infant travels as the adult carrying them does.
        status = leadStatus;
        checkedInAt = leadCheckedInAt;
      } else if (order.standby) {
        status = "standby";
      } else if (
        cancelled ||
        (!order.placed && !held && !protectedLeg && rng() < CANCELLED_COUPON_SHARE)
      ) {
        status = "cancelled";
      } else if (held) {
        status = "held";
      } else {
        status = "confirmed";
        if (departed || open) {
          const checkIn =
            load.checkInFrom -
            between(rng, CHECK_IN_LATEST_MINUTES, CHECK_IN_EARLIEST_MINUTES) * MINUTE_MS;
          if (checkIn <= now && (!departed || rng() < CHECKED_IN_SHARE_FLOWN)) {
            status = "checked_in";
            checkedInAt = toInstant(checkIn);
          }
        }
      }

      if (index === 0) {
        leadStatus = status;
        leadCheckedInAt = checkedInAt;
      }

      const couponKey = `${key}:${sequence}:${index}`;
      const coupon: CouponRow = {
        id: seededId("coupon", couponKey),
        bookingSegmentId: segmentId,
        passengerId: person.id,
        flightInstanceId: flight.id,
        status,
        seatId: null,
        seatLabel: order.labels?.[index] ?? null,
        checkedInAt,
        createdAt: SEED_EPOCH,
        updatedAt: SEED_EPOCH,
      };
      sale.coupons.push(coupon);

      const travelling = status !== "cancelled";
      const seatTaker = takesSeat(person.type);
      const one: Sold = {
        coupon,
        bookingId,
        load,
        cabin,
        key: couponKey,
        takesSeat: seatTaker,
      };
      legSold.push(one);
      sold.push(one);
      load.coupons.push(one);
      if (seatTaker && travelling && status !== "standby") load.sold[cabin] += 1;

      charge(
        ledger,
        bookingId,
        (FARE_BASE + FARE_PER_NM * flight.distanceNm) *
          (PRODUCT_FACTOR[code] ?? 1) *
          TYPE_FACTOR[person.type],
      );

      if (seatTaker && travelling && cabin === "economy") {
        if (rng() < (code === "ECOLGT" ? 0.25 : 0.08)) {
          addAncillary(
            ledger,
            one,
            "bag",
            "checked_bag",
            "Checked bag, up to 23 kg",
            CHECKED_BAG_AMOUNT,
          );
        }
      }

      const request = (suffix: string, ssr: SsrCode, note: string | null) =>
        sale.ssrs.push({
          id: seededId("ssr", `${couponKey}:${suffix}`),
          bookingSegmentId: segmentId,
          passengerId: person.id,
          code: ssr,
          status: "confirmed",
          note,
          createdAt: SEED_EPOCH,
          updatedAt: SEED_EPOCH,
        });
      if (person.type === "infant") request("infant", "infant", null);
      if (travelling && wheelchair[index]) request("wheelchair", "wheelchair", "WCHR");
      if (
        travelling &&
        !order.placed &&
        seatTaker &&
        flight.distanceNm >= MEAL_FROM_NM &&
        rng() < MEAL_SHARE
      ) {
        request("meal", "special_meal", choose(rng, MEAL_CODES));
      }
    }

    // Seats: a checked-in passenger has one, and most parties on a fare that
    // lets them choose have chosen already. Nobody without an airframe, on
    // standby, cancelled or on a cancelled flight.
    const chosen = rng() < PRE_SEATED_SHARE;
    if (disrupted || !flight.aircraftId || order.labels || order.seating === "none") continue;
    const seating = legSold.filter(
      (one) =>
        one.takesSeat &&
        (one.coupon.status === "checked_in" ||
          (one.coupon.status === "confirmed" &&
            (order.seating === "all" || (product.seatSelection && chosen)))),
    );
    const found = takeSeats(seatPool(load, cabin, input), seating.length);
    for (const [index, one] of seating.entries()) {
      const seat = found[index];
      if (seat) seatOn(ledger, one, seat);
    }
  }

  // A booking with nobody left to travel on any flight has been refunded.
  if (sold.every((one) => one.coupon.status === "cancelled"))
    booking.paymentStatus = "refunded";
  return sold;
}

/** Another flight of the journey with room for `size`: a way home, or onward through the hub. */
function pickOnward(
  rng: Rng,
  candidates: readonly Load[],
  cabin: CabinClass,
  size: number,
): Leg | null {
  const open: Leg[] = [];
  for (const load of candidates) {
    const there = cabinOn(load, cabin);
    if (there && load.target[there] - load.sold[there] >= size) {
      open.push({ load, cabin: there });
    }
  }
  return open.length > 0 ? choose(rng, open) : null;
}

// --- Placed cases -----------------------------------------------------------

/** What Scenario F sells on an A320: 2 business and 9 economy more than an A319 has. */
const SCENARIO_F: Readonly<Partial<Record<CabinClass, number>>> = {
  business: 14,
  economy: 123,
};
const OVERSOLD_BY = 3;
/** Row 27 is an A320neo's; the A320 these passengers are on ends at 26. */
const RESEAT_LABELS = ["27A", "27B", "27C", "27D", "27E", "27F"] as const;

/**
 * Whether what is already sold on a flight leaves a case able to show what it
 * says: its figures not passed, room for the passengers it adds, and its seat
 * numbers not held.
 */
function canShow(kind: PlacedKind, { sold, cap, installed, kept }: Load): boolean {
  if (kind === "oversold") return sold.economy <= (installed.economy ?? 0);
  if (kind === "scenario_f") {
    return CABIN_CLASSES.every((cabin) => sold[cabin] <= (SCENARIO_F[cabin] ?? cap[cabin]));
  }
  if (kind === "reseat") {
    const labels: readonly string[] = RESEAT_LABELS;
    return (
      cap.economy - sold.economy >= labels.length &&
      !kept.some((coupon) => labels.includes(coupon.seatLabel ?? ""))
    );
  }
  return cap.economy > sold.economy;
}

/**
 * The flights the placed cases go on, all tomorrow afternoon from the hub, each
 * a different one, in departure order. Never the day after, where the Scenario
 * A acceptance tests move aircraft about.
 */
function placeCases(loads: readonly Load[], input: SaleInput): Map<PlacedKind, Load> {
  const tomorrow = addLocalDays(input.reference, 1);
  const eligible = loads.filter(
    ({ flight }) =>
      flight.serviceDate === tomorrow &&
      flight.status === "scheduled" &&
      flight.flightType === "scheduled_passenger" &&
      flight.originIata === input.hub &&
      formatLocalTime(flight.scheduledDeparture, flight.originTimeZone) >= "12:00",
  );
  const flownBy = (...types: string[]) =>
    eligible.filter(({ flight }) => types.includes(flight.aircraftTypeCode ?? ""));
  const a320 = flownBy("A320");
  const smaller = flownBy("A319", "A20N");

  const placed = new Map<PlacedKind, Load>();
  // Each takes the first flight that can show it and shows nothing else yet.
  const place = (kind: PlacedKind, candidates: readonly Load[]) => {
    const load = candidates.find((one) => one.placed === null && canShow(kind, one));
    if (!load) return;
    load.placed = kind;
    placed.set(kind, load);
  };
  place("oversold", a320);
  place("scenario_f", a320);
  place("reseat", a320);
  place("unaccompanied_minor", smaller);
  place("wheelchair", smaller);
  return placed;
}

/** Make room in the routine sale for the passengers a placed case adds. */
function reserveForPlaced(load: Load): void {
  const { target, cap } = load;
  if (load.placed === "scenario_f") {
    for (const cabin of CABIN_CLASSES) {
      const figure = SCENARIO_F[cabin];
      if (figure !== undefined) target[cabin] = Math.min(figure, cap[cabin]);
    }
  } else if (load.placed === "reseat") {
    target.economy = Math.min(target.economy, cap.economy - RESEAT_LABELS.length);
  } else if (load.placed === "unaccompanied_minor" || load.placed === "wheelchair") {
    target.economy = Math.min(target.economy, cap.economy - 1);
  }
}

/** Confirmed economy passengers on the flight who have no seat. */
function seatless(load: Load): Sold[] {
  return load.coupons.filter(
    (one) =>
      one.cabin === "economy" &&
      one.takesSeat &&
      one.coupon.status === "confirmed" &&
      one.coupon.seatId === null,
  );
}

/** The passengers a placed case adds once its flight's routine sale is done. */
function sellPlaced(ledger: Ledger, load: Load): void {
  const kind = load.placed;
  if (!kind) return;
  const legs = [{ load, cabin: "economy" as const }];
  const order = (index: number) => {
    // Named for the flight too, so that each day's case has ids of its own: a
    // recorded booking from yesterday's does not stand in for tomorrow's.
    const key = `placed:${kind}:${load.key}:${index}`;
    return { key, rng: stream(`booking:${key}`), legs, placed: true };
  };

  if (kind === "oversold") {
    const seats = load.installed.economy ?? 0;
    const added: Sold[] = [];
    for (let index = 0; load.sold.economy < seats + OVERSOLD_BY; index += 1) {
      const next = order(index);
      const size = Math.min(between(next.rng, 1, 3), seats + OVERSOLD_BY - load.sold.economy);
      const types = Array.from({ length: size }, (): PassengerType => "adult");
      added.push(...issue(ledger, { ...next, types, seating: "none" }));
    }

    // Seat the whole cabin, leaving the last three sold without a seat.
    const waiting = new Set(added.slice(-OVERSOLD_BY).map((one) => one.coupon.id));
    for (const one of seatless(load)) {
      if (waiting.has(one.coupon.id)) continue;
      const [seat] = takeSeats(seatPool(load, "economy", ledger.input), 1);
      if (seat) seatOn(ledger, one, seat);
    }
  } else if (kind === "reseat") {
    for (let index = 0; index * 3 < RESEAT_LABELS.length; index += 1) {
      const labels = RESEAT_LABELS.slice(index * 3, index * 3 + 3);
      const types = labels.map((): PassengerType => "adult");
      issue(ledger, { ...order(index), types, labels });
    }
  } else if (kind === "unaccompanied_minor") {
    const [one] = issue(ledger, { ...order(0), types: ["child"], seating: "all" });
    if (!one) return;
    ledger.sale.ssrs.push({
      id: seededId("ssr", `${one.key}:unaccompanied_minor`),
      bookingSegmentId: one.coupon.bookingSegmentId,
      passengerId: one.coupon.passengerId,
      code: "unaccompanied_minor",
      status: "confirmed",
      note: UNACCOMPANIED_NOTE,
      createdAt: SEED_EPOCH,
      updatedAt: SEED_EPOCH,
    });
  } else if (kind === "wheelchair") {
    const [one] = issue(ledger, { ...order(0), types: ["adult"], seating: "all" });
    if (!one) return;
    ledger.sale.ssrs.push({
      id: seededId("ssr", `${one.key}:wheelchair`),
      bookingSegmentId: one.coupon.bookingSegmentId,
      passengerId: one.coupon.passengerId,
      code: "wheelchair",
      status: "confirmed",
      note: "WCHR",
      createdAt: SEED_EPOCH,
      updatedAt: SEED_EPOCH,
    });
  }
}

/** The figures of a placed case, for the seed's log. */
function describePlaced(kind: PlacedKind, load: Load): PlacedCase {
  let summary: string;
  if (kind === "oversold") {
    summary =
      `economy sold ${load.sold.economy} of ${load.installed.economy ?? 0} seats, ` +
      `${seatless(load).length} confirmed with no seat`;
  } else if (kind === "scenario_f") {
    summary = `business ${load.sold.business} and economy ${load.sold.economy} sold, as Scenario F sells`;
  } else if (kind === "reseat") {
    summary = `${RESEAT_LABELS.length} passengers hold seats ${RESEAT_LABELS[0]} to ${RESEAT_LABELS.at(-1)}, which the aircraft lacks`;
  } else if (kind === "unaccompanied_minor") {
    summary = "1 unaccompanied minor";
  } else {
    summary = "1 passenger with wheelchair assistance (WCHR)";
  }
  return {
    kind,
    flightId: load.flight.id,
    flightNumber: load.flight.flightNumber,
    serviceDate: load.flight.serviceDate,
    summary,
  };
}

// --- The sale ---------------------------------------------------------------

export function buildSeededSale(input: SaleInput): SeededSale {
  const keptByFlight = new Map<string, KeptCoupon[]>();
  for (const coupon of input.keptCoupons) {
    const list = keptByFlight.get(coupon.flightId);
    if (list) list.push(coupon);
    else keptByFlight.set(coupon.flightId, [coupon]);
  }

  // Departure order, then flight number, so nothing turns on the order the rows
  // came out of the database in.
  const loads = input.flights
    .map((flight) => loadOf(flight, input, keptByFlight.get(flight.id) ?? []))
    .sort(
      (a, b) =>
        a.departure - b.departure || (a.flight.flightNumber < b.flight.flightNumber ? -1 : 1),
    );

  const placed = placeCases(loads, input);
  for (const load of placed.values()) reserveForPlaced(load);

  const byRoute = new Map<string, Load[]>();
  const fromHub: Load[] = [];
  for (const load of loads) {
    const pair = `${load.flight.originIata}-${load.flight.destinationIata}`;
    byRoute.set(pair, [...(byRoute.get(pair) ?? []), load]);
    if (load.flight.originIata === input.hub) fromHub.push(load);
  }

  const ledger: Ledger = {
    input,
    now: epochMs(input.now),
    sale: {
      bookings: [],
      passengers: [],
      segments: [],
      coupons: [],
      ancillaries: [],
      ssrs: [],
      placed: [],
      missing: [],
    },
    cents: new Map(),
    pnrs: new Set(input.takenPnrs),
    serial: 0,
    products: new Map(input.fareProducts.map((product) => [product.code, product])),
    countries: [...input.countries].sort(),
  };

  for (const load of loads) {
    const { flight } = load;
    const homeward = (
      byRoute.get(`${flight.destinationIata}-${flight.originIata}`) ?? []
    ).filter(
      (back) =>
        back.day - load.day >= 0 &&
        back.day - load.day <= RETURN_WITHIN_DAYS &&
        back.departure - load.arrival >= MINIMUM_STAY_MS,
    );
    const onward =
      flight.destinationIata === input.hub
        ? fromHub.filter(
            (next) =>
              next.flight.destinationIata !== flight.originIata &&
              next.departure - load.arrival >= MINIMUM_CONNECTION_MS &&
              next.departure - load.arrival <= MAXIMUM_CONNECTION_MS,
          )
        : [];

    for (const cabin of CABIN_CLASSES) {
      for (let count = 0; load.sold[cabin] < load.target[cabin]; count += 1) {
        const key = `${load.key}:${cabin}:${count}`;
        const rng = stream(`booking:${key}`);
        const size = Math.min(
          weighted(rng(), PARTY_SIZES),
          load.target[cabin] - load.sold[cabin],
        );
        const journey = rng();
        const second =
          journey < RETURN_SHARE
            ? pickOnward(rng, homeward, cabin, size)
            : journey < RETURN_SHARE + CONNECTION_SHARE
              ? pickOnward(rng, onward, cabin, size)
              : null;
        const legs = [{ load, cabin }, ...(second ? [second] : [])];

        const types: PassengerType[] = Array.from({ length: size }, (_, index) =>
          index >= 2 && rng() < CHILD_SHARE ? "child" : "adult",
        );
        if (rng() < INFANT_SHARE) types.push("infant");

        issue(ledger, { key, rng, legs, types });
      }
    }

    sellPlaced(ledger, load);
  }

  // Standby: a few people listed for today's full flights that have not gone.
  for (const load of loads) {
    const { flight } = load;
    if (
      load.day !== 0 ||
      flight.status === "cancelled" ||
      DEPARTED.has(flight.status) ||
      load.checkInFrom <= ledger.now ||
      load.cap.economy === 0 ||
      load.sold.economy < STANDBY_FROM_LOAD * load.cap.economy
    ) {
      continue;
    }
    const waiting = 1 + Math.floor(stream(`standby:${load.key}`)() * 3);
    for (let count = 0; count < waiting; count += 1) {
      const key = `standby:${load.key}:${count}`;
      issue(ledger, {
        key,
        rng: stream(`booking:${key}`),
        legs: [{ load, cabin: "economy" }],
        types: ["adult"],
        standby: true,
      });
    }
  }

  const { sale } = ledger;
  for (const booking of sale.bookings) {
    booking.totalAmount = ((ledger.cents.get(booking.id) ?? 0) / 100).toFixed(2);
  }
  for (const kind of [
    "oversold",
    "scenario_f",
    "reseat",
    "unaccompanied_minor",
    "wheelchair",
  ] as const) {
    const load = placed.get(kind);
    if (load) sale.placed.push(describePlaced(kind, load));
    else sale.missing.push(kind);
  }
  return sale;
}
