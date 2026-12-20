import { and, asc, eq, inArray, isNotNull, sql } from "drizzle-orm";
import {
  DEFAULT_POLICY,
  SOLD_COUPON_STATUSES,
  flightCapacity,
  flightInventory,
  seatsOffSale,
  soldByCabin,
  type CouponTally,
  type FlightSeating,
  type LayoutSeat,
  type SeatBlockFacts,
  type SeatChange,
  type SeatHolder,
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
  flightInstances,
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

/**
 * The physical seats of each airframe, as the seat map and the remap read
 * them: one query however many are asked about. An airframe with no seats on
 * file reads an empty list.
 */
export async function loadLayoutSeatsByAircraft(
  aircraftIds: readonly string[],
  executor: Executor = db,
): Promise<Map<string, LayoutSeat[]>> {
  const ids = [...new Set(aircraftIds)];
  const layouts = new Map(ids.map((id): [string, LayoutSeat[]] => [id, []]));
  if (ids.length === 0) return layouts;

  const rows = await executor
    .select({
      aircraftId: seats.aircraftId,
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
    .where(inArray(seats.aircraftId, ids));

  for (const { aircraftId, ...seat } of rows) layouts.get(aircraftId)?.push(seat);
  return layouts;
}

/** The physical seats of one airframe, as the seat map and the remap read them. */
export async function loadLayoutSeats(
  aircraftId: string,
  executor: Executor = db,
): Promise<LayoutSeat[]> {
  return (await loadLayoutSeatsByAircraft([aircraftId], executor)).get(aircraftId) ?? [];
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
 * Who and what holds a seat on each flight: the passengers holding a seat
 * label, with the seat they hold on its airframe now, and the seats blocked by
 * hand, with the cabin of the seat each stands on. Two queries however many
 * flights are asked about; a flight with neither reads empty lists.
 *
 * Only held, confirmed and checked-in passengers hold a seat (decision 50). A
 * lap infant could too, if someone gave one a label, and would be carried
 * like anyone else.
 */
export async function loadFlightSeating(
  flightIds: readonly string[],
  executor: Executor = db,
): Promise<Map<string, FlightSeating>> {
  const ids = [...new Set(flightIds)];
  const holders = new Map(ids.map((id): [string, SeatHolder[]] => [id, []]));
  const blocks = new Map(ids.map((id): [string, SeatBlockFacts[]] => [id, []]));

  if (ids.length > 0) {
    const [holderRows, blockRows] = await Promise.all([
      executor
        .select({
          flightId: coupons.flightInstanceId,
          couponId: coupons.id,
          cabinClass: bookingSegments.cabinClass,
          status: coupons.status,
          seatLabel: coupons.seatLabel,
          seatId: coupons.seatId,
        })
        .from(coupons)
        .innerJoin(bookingSegments, eq(bookingSegments.id, coupons.bookingSegmentId))
        .where(
          and(
            inArray(coupons.flightInstanceId, ids),
            isNotNull(coupons.seatLabel),
            inArray(coupons.status, [...SOLD_COUPON_STATUSES]),
          ),
        ),
      executor
        .select({
          flightId: flightSeatBlocks.flightInstanceId,
          blockId: flightSeatBlocks.id,
          seatLabel: flightSeatBlocks.seatLabel,
          reason: flightSeatBlocks.reason,
          blockedById: flightSeatBlocks.blockedById,
          blockedAt: flightSeatBlocks.blockedAt,
          cabinClass: seats.cabinClass,
        })
        .from(flightSeatBlocks)
        .leftJoin(seats, eq(seats.id, flightSeatBlocks.seatId))
        .where(inArray(flightSeatBlocks.flightInstanceId, ids)),
    ]);

    for (const { flightId, seatLabel, ...holder } of holderRows) {
      if (seatLabel !== null) holders.get(flightId)?.push({ ...holder, seatLabel });
    }
    for (const { flightId, ...block } of blockRows) blocks.get(flightId)?.push(block);
  }

  return new Map(
    ids.map((id): [string, FlightSeating] => [
      id,
      { holders: holders.get(id) ?? [], blocks: blocks.get(id) ?? [] },
    ]),
  );
}

/**
 * Hold flights, and the passengers on them, for the rest of the transaction.
 *
 * An aircraft change reads who sits where and then writes it onto another
 * airframe. A passenger seated, moved or cancelled between the read and the
 * write would be written back as they were, or onto a seat someone else now
 * holds. Locking the rows the change reads makes the other writer wait, and
 * then see the seats the change left. Flights before passengers, and each in id
 * order, as a crew change takes flights before people (decision 46), so the
 * two never wait on each other.
 */
export async function lockForSeatChange(
  executor: Executor,
  flightIds: readonly string[],
): Promise<void> {
  const ids = [...new Set(flightIds)].sort();
  if (ids.length === 0) return;
  await executor
    .select({ id: flightInstances.id })
    .from(flightInstances)
    .where(inArray(flightInstances.id, ids))
    .orderBy(asc(flightInstances.id))
    .for("update");
  await executor
    .select({ id: coupons.id })
    .from(coupons)
    .where(inArray(coupons.flightInstanceId, ids))
    .orderBy(asc(coupons.id))
    .for("update");
}

/**
 * Write an aircraft change's seats: each passenger the new airframe seats
 * onto the seat with their label there, each it cannot seat off any seat with
 * their label kept, each block onto its seat there or lifted. The flight must
 * already be on the new airframe, and locked with `lockForSeatChange`.
 */
export async function applySeatChange(
  executor: Executor,
  change: SeatChange,
  now: string,
): Promise<void> {
  if (change.seated.length > 0) {
    await executor.execute(sql`
      update ${coupons}
      set seat_id = moved.seat_id, updated_at = ${now}::timestamptz
      from (values ${sql.join(
        change.seated.map((seat) => sql`(${seat.couponId}::uuid, ${seat.seatId}::uuid)`),
        sql`, `,
      )}) as moved (coupon_id, seat_id)
      where ${coupons.id} = moved.coupon_id
    `);
  }
  if (change.unseated.length > 0) {
    await executor
      .update(coupons)
      .set({ seatId: null, updatedAt: now })
      .where(
        inArray(
          coupons.id,
          change.unseated.map((passenger) => passenger.couponId),
        ),
      );
  }
  if (change.blocksMoved.length > 0) {
    await executor.execute(sql`
      update ${flightSeatBlocks}
      set seat_id = moved.seat_id, updated_at = ${now}::timestamptz
      from (values ${sql.join(
        change.blocksMoved.map((block) => sql`(${block.blockId}::uuid, ${block.seatId}::uuid)`),
        sql`, `,
      )}) as moved (block_id, seat_id)
      where ${flightSeatBlocks.id} = moved.block_id
    `);
  }
  if (change.blocksLifted.length > 0) {
    await executor.delete(flightSeatBlocks).where(
      inArray(
        flightSeatBlocks.id,
        change.blocksLifted.map((block) => block.blockId),
      ),
    );
  }
}

/**
 * Take every seat on the flights off the airframe they are losing: passengers
 * keep their seat labels, to be seated by them on the next airframe, and the
 * blocks are lifted. The flights must be locked with `lockForSeatChange`.
 */
export async function releaseSeats(
  executor: Executor,
  flightIds: readonly string[],
  now: string,
): Promise<void> {
  const ids = [...new Set(flightIds)];
  if (ids.length === 0) return;
  await executor
    .update(coupons)
    .set({ seatId: null, updatedAt: now })
    .where(and(inArray(coupons.flightInstanceId, ids), isNotNull(coupons.seatId)));
  await executor
    .delete(flightSeatBlocks)
    .where(inArray(flightSeatBlocks.flightInstanceId, ids));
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
