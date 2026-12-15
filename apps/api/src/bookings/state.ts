import { and, eq, inArray, sql } from "drizzle-orm";
import {
  DEFAULT_POLICY,
  flightCapacity,
  flightInventory,
  seatsOffSale,
  soldByCabin,
  type CouponTally,
  type LayoutSeat,
  type SeatsByCabin,
} from "@airsoko/domain";
import type { CabinClass, FlightInventory, FlightType } from "@airsoko/contracts";
import { db, type Executor } from "../db/client.ts";
import {
  aircraft,
  aircraftCabins,
  aircraftTypes,
  bookingSegments,
  coupons,
  flightSeatBlocks,
  passengers,
  seats,
} from "../db/schema/index.ts";

/**
 * The bookings, as the operation reads them: how many seats each flight has
 * sold, and how many bookings stand on it.
 *
 * These gather rows and count them in the database, because a flight list can
 * carry tens of thousands of coupons. What the counts mean -- which of them
 * are sold, what is left to sell -- is decided by the inventory kernel in the
 * domain package, so the flight page, the aircraft-assignment rule and every
 * later screen read seats the same way (decision 50).
 */

/**
 * The coupons on each flight, counted by cabin, status and passenger type: one
 * query however many flights are asked about. A flight nobody is booked on
 * has no entry.
 */
export async function loadCouponTallies(
  flightIds: readonly string[],
  executor: Executor = db,
): Promise<Map<string, CouponTally[]>> {
  const ids = [...new Set(flightIds)];
  if (ids.length === 0) return new Map();

  const rows = await executor
    .select({
      flightId: coupons.flightInstanceId,
      cabinClass: bookingSegments.cabinClass,
      status: coupons.status,
      passengerType: passengers.passengerType,
      count: sql<number>`count(*)::int`,
    })
    .from(coupons)
    .innerJoin(bookingSegments, eq(bookingSegments.id, coupons.bookingSegmentId))
    .innerJoin(passengers, eq(passengers.id, coupons.passengerId))
    .where(inArray(coupons.flightInstanceId, ids))
    .groupBy(
      coupons.flightInstanceId,
      bookingSegments.cabinClass,
      coupons.status,
      passengers.passengerType,
    );

  const tallies = new Map<string, CouponTally[]>();
  for (const { flightId, ...tally } of rows) {
    const list = tallies.get(flightId) ?? [];
    list.push(tally);
    tallies.set(flightId, list);
  }
  return tallies;
}

/**
 * Seats sold by cabin on each flight, in the shape the aircraft-assignment
 * rule reads. One query for the whole list; a flight with nothing sold reads
 * `{}`.
 */
export async function loadSoldByCabin(
  flightIds: readonly string[],
  executor: Executor = db,
): Promise<Map<string, Record<string, number>>> {
  const tallies = await loadCouponTallies(flightIds, executor);
  return new Map(flightIds.map((id) => [id, soldByCabin(tallies.get(id) ?? [])]));
}

export interface BookingCounts {
  /** Bookings with a segment on the flight, whoever on them is still travelling. */
  total: number;
  /** Bookings with somebody still travelling on the flight: a coupon not cancelled. */
  live: number;
}

/** How many bookings stand on each flight. One query; a flight with none reads zero. */
export async function loadBookingCounts(
  flightIds: readonly string[],
  executor: Executor = db,
): Promise<Map<string, BookingCounts>> {
  const ids = [...new Set(flightIds)];
  const counts = new Map(ids.map((id): [string, BookingCounts] => [id, { total: 0, live: 0 }]));
  if (ids.length === 0) return counts;

  const rows = await executor
    .select({
      flightId: bookingSegments.flightInstanceId,
      total: sql<number>`count(distinct ${bookingSegments.bookingId})::int`,
      live: sql<number>`(count(distinct ${bookingSegments.bookingId}) filter (where ${coupons.status} <> 'cancelled'))::int`,
    })
    .from(bookingSegments)
    .leftJoin(coupons, eq(coupons.bookingSegmentId, bookingSegments.id))
    .where(inArray(bookingSegments.flightInstanceId, ids))
    .groupBy(bookingSegments.flightInstanceId);

  for (const row of rows) counts.set(row.flightId, { total: row.total, live: row.live });
  return counts;
}

/**
 * The installed layout of every airframe of each type, as the planned-type
 * capacity reads it: what a flight planned on that type sells against until a
 * tail is assigned. Airframes that have left the fleet are not counted.
 */
export async function loadTypeLayouts(
  typeCodes: readonly string[],
  executor: Executor = db,
): Promise<Map<string, SeatsByCabin[]>> {
  const codes = [...new Set(typeCodes)];
  if (codes.length === 0) return new Map();

  const rows = await executor
    .select({
      typeCode: aircraftTypes.icaoTypeCode,
      aircraftId: aircraftCabins.aircraftId,
      cabinClass: aircraftCabins.cabinClass,
      seatCount: aircraftCabins.seatCount,
    })
    .from(aircraftCabins)
    .innerJoin(aircraft, eq(aircraft.id, aircraftCabins.aircraftId))
    .innerJoin(aircraftTypes, eq(aircraftTypes.id, aircraft.aircraftTypeId))
    .where(and(inArray(aircraftTypes.icaoTypeCode, codes), eq(aircraft.active, true)));

  const airframes = new Map<
    string,
    { typeCode: string; seats: Partial<Record<CabinClass, number>> }
  >();
  for (const row of rows) {
    const airframe = airframes.get(row.aircraftId) ?? { typeCode: row.typeCode, seats: {} };
    airframe.seats[row.cabinClass] = row.seatCount;
    airframes.set(row.aircraftId, airframe);
  }

  const layouts = new Map<string, SeatsByCabin[]>();
  for (const { typeCode, seats: layout } of airframes.values()) {
    layouts.set(typeCode, [...(layouts.get(typeCode) ?? []), layout]);
  }
  return layouts;
}

/** The physical seats of one airframe, as the seat map and the remap read them. */
export async function loadLayoutSeats(
  aircraftId: string,
  executor: Executor = db,
): Promise<LayoutSeat[]> {
  return executor
    .select({
      seatId: seats.id,
      label: seats.label,
      row: seats.row,
      letter: seats.letter,
      cabinClass: seats.cabinClass,
      isWindow: seats.isWindow,
      isAisle: seats.isAisle,
      isExitRow: seats.isExitRow,
      isExtraLegroom: seats.isExtraLegroom,
      isServiceable: seats.isServiceable,
    })
    .from(seats)
    .where(eq(seats.aircraftId, aircraftId));
}

/** The labels of the seats blocked by hand on one flight. */
export async function loadBlockedSeatLabels(
  flightId: string,
  executor: Executor = db,
): Promise<{ seatLabel: string }[]> {
  return executor
    .select({ seatLabel: flightSeatBlocks.seatLabel })
    .from(flightSeatBlocks)
    .where(eq(flightSeatBlocks.flightInstanceId, flightId));
}

/**
 * One flight's seat figures, cabin by cabin: what it sells against, what it
 * has sold, and what is left.
 *
 * With an airframe, the seats it has installed, less those broken or blocked
 * by hand. Without one, its planned type's layout, provisionally -- and no
 * seat is off sale, because there are no seats yet to take off it.
 */
export async function loadFlightInventory(
  flight: {
    id: string;
    flightType: FlightType;
    aircraftId: string | null;
    /** The assigned airframe's installed seats by cabin. */
    aircraftSeats: SeatsByCabin | null;
    plannedTypeCode: string | null;
  },
  executor: Executor = db,
): Promise<{ inventory: FlightInventory; soldByCabin: Record<string, number> }> {
  const plannedType = flight.aircraftId ? null : flight.plannedTypeCode;
  const [tallies, layouts, layoutSeats, blocks] = await Promise.all([
    loadCouponTallies([flight.id], executor),
    plannedType ? loadTypeLayouts([plannedType], executor) : new Map<string, SeatsByCabin[]>(),
    flight.aircraftId ? loadLayoutSeats(flight.aircraftId, executor) : [],
    flight.aircraftId ? loadBlockedSeatLabels(flight.id, executor) : [],
  ]);

  const coupons = tallies.get(flight.id) ?? [];
  const capacity = flightCapacity({
    flightType: flight.flightType,
    aircraft: flight.aircraftId ? (flight.aircraftSeats ?? {}) : null,
    plannedTypeLayouts: plannedType ? (layouts.get(plannedType) ?? []) : [],
  });

  return {
    inventory: flightInventory({
      capacity,
      coupons,
      offSale: seatsOffSale(layoutSeats, blocks),
      policy: DEFAULT_POLICY,
    }),
    soldByCabin: soldByCabin(coupons),
  };
}
