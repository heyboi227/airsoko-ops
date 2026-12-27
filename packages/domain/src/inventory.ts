import {
  CABIN_CLASSES,
  type CabinClass,
  type CabinInventory,
  type CapacitySource,
  type CouponStatus,
  type FlightInventory,
  type FlightLoad,
  type FlightType,
  type Id,
  type Instant,
  type InventoryFigures,
  type InventoryTotals,
  type PassengerType,
  type SeatMap,
  type SeatMapSeat,
  type UnplacedReason,
} from "@airsoko/contracts";
import type { OperationalPolicy } from "./policy.ts";

/**
 * Seat inventory: what a flight has sold, what it sells against, and where
 * everyone sits.
 *
 * Every figure a screen or a rule shows about seats comes from here -- the
 * flight page's cabins and seat map, the capacity rule's "sold", the board,
 * the live drawer and the dashboard -- so none of them can count a seat
 * differently from the others (decision 47 is the same discipline for crew).
 * The loaders gather coupons, seats and blocks; this decides what they mean.
 *
 * "Sold" has one definition (decision 50): a coupon that is held, confirmed or
 * checked in, for a passenger who takes a seat. A lap infant travels on an
 * adult and takes none. A standby passenger is listed for the flight but holds
 * nothing in its inventory until cleared onto it. And only a flight that
 * carries passengers has seats to sell at all.
 */

// --- What counts ------------------------------------------------------------

/** Flights that carry no passengers: positioning, cargo and ferry flights take no bookings. */
export const NON_SELLING_FLIGHT_TYPES = [
  "positioning",
  "cargo",
  "maintenance_ferry",
] as const satisfies readonly FlightType[];

/** Whether a flight of this type sells seats. */
export function takesBookings(flightType: FlightType): boolean {
  return !(NON_SELLING_FLIGHT_TYPES as readonly FlightType[]).includes(flightType);
}

/** Coupon statuses that hold a seat in the flight's inventory. */
export const SOLD_COUPON_STATUSES = [
  "held",
  "confirmed",
  "checked_in",
] as const satisfies readonly CouponStatus[];

/** Whether a passenger of this type takes a seat. A lap infant does not. */
export function takesSeat(passengerType: PassengerType): boolean {
  return passengerType !== "infant";
}

function holdsInventory(status: CouponStatus): boolean {
  return (SOLD_COUPON_STATUSES as readonly CouponStatus[]).includes(status);
}

/** Whether a coupon is one of the flight's sold seats. */
export function isSold(coupon: {
  status: CouponStatus;
  passengerType: PassengerType;
}): boolean {
  return takesSeat(coupon.passengerType) && holdsInventory(coupon.status);
}

/**
 * The coupons on one flight, counted by everything the inventory tells apart.
 * A loader groups them in the database, because a flight list can carry tens
 * of thousands; what each group means is decided here.
 */
export interface CouponTally {
  cabinClass: CabinClass;
  status: CouponStatus;
  passengerType: PassengerType;
  count: number;
}

export type SeatsByCabin = Readonly<Partial<Record<CabinClass, number>>>;

/**
 * Seats sold, by cabin, in the shape the aircraft-assignment rule reads. Only
 * cabins with something sold appear, so an unsold flight reads `{}`.
 */
export function soldByCabin(coupons: readonly CouponTally[]): Record<string, number> {
  const sold: Record<string, number> = {};
  for (const tally of coupons) {
    if (tally.count <= 0 || !isSold(tally)) continue;
    sold[tally.cabinClass] = (sold[tally.cabinClass] ?? 0) + tally.count;
  }
  return sold;
}

// --- Capacity ---------------------------------------------------------------

export interface FlightCapacity {
  source: CapacitySource;
  seatsByCabin: SeatsByCabin;
}

function seatTotal(seats: SeatsByCabin): number {
  return CABIN_CLASSES.reduce((sum, cabin) => sum + (seats[cabin] ?? 0), 0);
}

/**
 * A type's layout, read from the airframes of that type on file: the fewest
 * seats any of them has, cabin by cabin.
 *
 * A schedule names a type, not a layout, and two tails of one type can be
 * fitted differently. Selling against the fewest means a provisional figure
 * never promises a seat that the tail eventually assigned might not have --
 * so whichever airframe of the type is chosen, the capacity rule will not find
 * a cabin sold past it. A cabin one of them lacks is a cabin the type cannot
 * promise, and is left out.
 */
export function plannedTypeLayout(layouts: readonly SeatsByCabin[]): SeatsByCabin {
  const layout: Partial<Record<CabinClass, number>> = {};
  if (layouts.length === 0) return layout;
  for (const cabin of CABIN_CLASSES) {
    const fewest = Math.min(...layouts.map((each) => each[cabin] ?? 0));
    if (fewest > 0) layout[cabin] = fewest;
  }
  return layout;
}

/**
 * What a flight sells against: its airframe's cabins, or, with no airframe
 * assigned, its planned type's layout -- provisional, and said to be. A flight
 * with neither has nothing to sell, and nor does one that carries no
 * passengers, whatever its airframe has installed.
 */
export function flightCapacity(input: {
  flightType: FlightType;
  /** The assigned airframe's installed seats by cabin, or null without one. */
  aircraft: SeatsByCabin | null;
  /** Installed seats of each airframe on file of the planned type. */
  plannedTypeLayouts: readonly SeatsByCabin[];
}): FlightCapacity {
  if (!takesBookings(input.flightType)) return { source: "none", seatsByCabin: {} };
  if (input.aircraft) return { source: "aircraft", seatsByCabin: input.aircraft };
  const planned = plannedTypeLayout(input.plannedTypeLayouts);
  if (seatTotal(planned) > 0) return { source: "planned_type", seatsByCabin: planned };
  return { source: "none", seatsByCabin: {} };
}

// --- The figures ------------------------------------------------------------

export interface InventoryInput {
  capacity: FlightCapacity;
  coupons: readonly CouponTally[];
  /**
   * Seats taken off sale on this flight, by cabin: blocked by hand, or
   * unserviceable on the airframe. Count each seat once -- `seatsOffSale`
   * does. Empty for a flight with no airframe, which has no seats to block.
   */
  offSale?: SeatsByCabin;
  policy: OperationalPolicy;
}

interface CabinCounts {
  sold: number;
  checkedIn: number;
  standby: number;
  infants: number;
}

function countCoupons(coupons: readonly CouponTally[]): Map<CabinClass, CabinCounts> {
  const byCabin = new Map<CabinClass, CabinCounts>();
  for (const tally of coupons) {
    if (tally.count <= 0) continue;
    const counts = byCabin.get(tally.cabinClass) ?? {
      sold: 0,
      checkedIn: 0,
      standby: 0,
      infants: 0,
    };
    if (!takesSeat(tally.passengerType)) {
      if (holdsInventory(tally.status)) counts.infants += tally.count;
    } else if (holdsInventory(tally.status)) {
      counts.sold += tally.count;
      if (tally.status === "checked_in") counts.checkedIn += tally.count;
    } else if (tally.status === "standby") {
      counts.standby += tally.count;
    }
    byCabin.set(tally.cabinClass, counts);
  }
  return byCabin;
}

function loadFactorOf(sold: number, capacity: number): number | null {
  if (capacity <= 0) return null;
  return Math.round((sold / capacity) * 10_000) / 10_000;
}

/**
 * One cabin's figures.
 *
 * Seats off sale come first, because they are physical: a broken seat or one
 * blocked by hand cannot be sold whatever the policy says. The policy's
 * hold-back is a number rather than a seat -- room kept back for operational
 * moves -- so it is satisfied by those seats first, and only takes more off
 * sale while there are unsold seats left to hold. That keeps the figures
 * honest: blocked, sold and available add up to the capacity whenever the
 * cabin is not sold into its blocked seats, and available never goes negative.
 */
function cabinFigures(
  capacity: number,
  counts: CabinCounts,
  offSale: number,
  holdBack: number,
): InventoryFigures {
  const blockedSeats = Math.min(Math.max(0, offSale), capacity);
  const unsold = Math.max(0, capacity - blockedSeats - counts.sold);
  const heldBack = Math.min(Math.max(0, holdBack - blockedSeats), unsold);

  return {
    capacity,
    sold: counts.sold,
    blocked: blockedSeats + heldBack,
    available: unsold - heldBack,
    checkedIn: counts.checkedIn,
    standby: counts.standby,
    infants: counts.infants,
    oversold: Math.max(0, counts.sold - capacity),
    loadFactor: loadFactorOf(counts.sold, capacity),
  };
}

/**
 * Capacity, sold, blocked, available, checked in, standby and load factor, for
 * each cabin and for the flight.
 *
 * Every cabin with seats to sell is reported, and so is any cabin with
 * passengers but no seats -- premium economy sold on a flight whose airframe
 * has none is exactly the case an operator has to see, not one to drop
 * because the layout no longer mentions it. Cabins run front to back.
 */
export function flightInventory(input: InventoryInput): FlightInventory {
  const counted = countCoupons(input.coupons);
  const holdBack = input.policy.inventory.blockedSeatsPerCabin;
  const cabins: CabinInventory[] = [];

  for (const cabinClass of CABIN_CLASSES) {
    const capacity = input.capacity.seatsByCabin[cabinClass] ?? 0;
    const counts = counted.get(cabinClass) ?? { sold: 0, checkedIn: 0, standby: 0, infants: 0 };
    const travelling = counts.sold + counts.standby + counts.infants;
    if (capacity <= 0 && travelling === 0) continue;

    cabins.push({
      cabinClass,
      ...cabinFigures(capacity, counts, input.offSale?.[cabinClass] ?? 0, holdBack[cabinClass]),
    });
  }

  return {
    capacitySource: input.capacity.source,
    provisional: input.capacity.source === "planned_type",
    cabins,
    total: totalFigures(cabins),
  };
}

/**
 * Figures added up: a flight's from its cabins, or a day's from its flights'
 * cabins. Oversold is added cabin by cabin, because a spare business seat does
 * not seat an economy passenger, and a spare seat on one flight does not seat
 * anybody on another. The load factor is worked out from the sums, never
 * averaged, so a small full cabin does not count as much as a large empty one.
 */
function totalFigures(figures: readonly InventoryFigures[]): InventoryFigures {
  const sum = (pick: (figures: InventoryFigures) => number) =>
    figures.reduce((total, each) => total + pick(each), 0);
  const capacity = sum((each) => each.capacity);
  const sold = sum((each) => each.sold);

  return {
    capacity,
    sold,
    blocked: sum((each) => each.blocked),
    available: sum((each) => each.available),
    checkedIn: sum((each) => each.checkedIn),
    standby: sum((each) => each.standby),
    infants: sum((each) => each.infants),
    oversold: sum((each) => each.oversold),
    loadFactor: loadFactorOf(sold, capacity),
  };
}

/** How full a flight is, in one line: what the board and the live drawer show. */
export function flightLoad(inventory: FlightInventory): FlightLoad {
  return {
    ...inventory.total,
    capacitySource: inventory.capacitySource,
    provisional: inventory.provisional,
  };
}

/**
 * Several flights' figures as one: a day's seats by cabin, as the dashboard
 * reads them. Each cabin is added across the flights, so a cabin only some of
 * them have is measured against the seats those flights have. No flights is
 * no cabins, and a load factor of null rather than zero.
 */
export function combineInventories(inventories: readonly InventoryTotals[]): InventoryTotals {
  const cabins = CABIN_CLASSES.flatMap((cabinClass): CabinInventory[] => {
    const figures = inventories.flatMap((inventory) =>
      inventory.cabins.filter((cabin) => cabin.cabinClass === cabinClass),
    );
    return figures.length > 0 ? [{ cabinClass, ...totalFigures(figures) }] : [];
  });
  return { cabins, total: totalFigures(cabins) };
}

// --- Seats ------------------------------------------------------------------

/** A physical seat on an airframe, as the seat map and the remap read it. */
export interface LayoutSeat {
  seatId: Id;
  label: string;
  row: number;
  letter: string;
  cabinClass: CabinClass;
  isWindow: boolean;
  isAisle: boolean;
  isExitRow: boolean;
  isExtraLegroom: boolean;
  isServiceable: boolean;
}

/** A seat blocked on a flight by hand. */
export interface SeatBlockFacts {
  blockId: Id;
  seatLabel: string;
  reason: string;
  blockedById: Id | null;
  blockedAt: Instant;
  /**
   * The cabin of the seat it was placed on, when the flight had an airframe.
   * A block follows its label onto another airframe only within that cabin.
   */
  cabinClass: CabinClass | null;
}

/** A coupon that holds a seat label. */
export interface SeatedCoupon {
  couponId: Id;
  /** The segment's cabin: where the passenger is booked, whatever seat they hold. */
  cabinClass: CabinClass;
  status: CouponStatus;
  seatLabel: string;
}

/**
 * Seats off sale on a flight, by cabin: unserviceable on its airframe, or
 * blocked on it by hand. A seat that is both is counted once, and a block on a
 * label the airframe does not have takes nothing off sale.
 */
export function seatsOffSale(
  seats: readonly Pick<LayoutSeat, "label" | "cabinClass" | "isServiceable">[],
  blocks: readonly Pick<SeatBlockFacts, "seatLabel">[],
): Partial<Record<CabinClass, number>> {
  const blocked = new Set(blocks.map((block) => block.seatLabel));
  const offSale: Partial<Record<CabinClass, number>> = {};
  for (const seat of seats) {
    if (seat.isServiceable && !blocked.has(seat.label)) continue;
    offSale[seat.cabinClass] = (offSale[seat.cabinClass] ?? 0) + 1;
  }
  return offSale;
}

/** Plain code-point order, so a sort never depends on the host's locale data. */
function byText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** "12A" as row 12, letter A. A label that is not a row and a letter sorts last. */
function parseLabel(label: string): { row: number; letter: string } {
  const match = /^(\d+)([A-Z]+)$/.exec(label);
  if (!match) return { row: Number.MAX_SAFE_INTEGER, letter: label };
  return { row: Number(match[1]), letter: match[2] ?? "" };
}

/** Seat labels in cabin order: by row, then across the row. */
export function compareSeatLabels(a: string, b: string): number {
  const left = parseLabel(a);
  const right = parseLabel(b);
  return left.row - right.row || byText(left.letter, right.letter);
}

/**
 * Who keeps a contested label. A passenger who has checked in has a boarding
 * pass with the seat printed on it; one who is only held has not paid for it
 * yet. After that the coupon id decides, so the answer is the same every time.
 */
const SEAT_CLAIM_ORDER: Readonly<Record<CouponStatus, number>> = {
  checked_in: 0,
  confirmed: 1,
  held: 2,
  standby: 3,
  cancelled: 4,
};

interface Placement {
  seated: Map<string, SeatedCoupon>;
  unplaced: {
    couponId: Id;
    seatLabel: string;
    cabinClass: CabinClass;
    reason: UnplacedReason;
  }[];
}

/**
 * Put each coupon on the seat its label names, on this airframe.
 *
 * The label is the seat's identity across airframes: 12A is 12A on any tail
 * that has a row 12 with an A in it. It is not enough on its own -- row 4 is
 * business on an A320 and economy on an A319 -- so a seat is kept only in the
 * cabin the passenger is booked in.
 */
function placeCoupons(
  seats: readonly LayoutSeat[],
  coupons: readonly SeatedCoupon[],
  refuseUnserviceable: boolean,
): Placement {
  const byLabel = new Map(seats.map((seat) => [seat.label, seat]));
  const seated = new Map<string, SeatedCoupon>();
  const unplaced: Placement["unplaced"] = [];

  const claimants = coupons
    .filter((coupon) => holdsInventory(coupon.status))
    .sort(
      (a, b) =>
        SEAT_CLAIM_ORDER[a.status] - SEAT_CLAIM_ORDER[b.status] ||
        byText(a.couponId, b.couponId),
    );

  for (const coupon of claimants) {
    const seat = byLabel.get(coupon.seatLabel);
    const reason: UnplacedReason | null = !seat
      ? "missing"
      : seat.cabinClass !== coupon.cabinClass
        ? "cabin_changed"
        : seated.has(coupon.seatLabel)
          ? "taken"
          : refuseUnserviceable && !seat.isServiceable
            ? "unserviceable"
            : null;

    if (reason) {
      unplaced.push({
        couponId: coupon.couponId,
        seatLabel: coupon.seatLabel,
        cabinClass: coupon.cabinClass,
        reason,
      });
    } else {
      seated.set(coupon.seatLabel, coupon);
    }
  }

  unplaced.sort(
    (a, b) => compareSeatLabels(a.seatLabel, b.seatLabel) || byText(a.couponId, b.couponId),
  );
  return { seated, unplaced };
}

/** Put each block on its seat, after the passengers: a block never takes a seat from one. */
function placeBlocks(
  seats: readonly LayoutSeat[],
  seated: ReadonlyMap<string, SeatedCoupon>,
  blocks: readonly SeatBlockFacts[],
) {
  const byLabel = new Map(seats.map((seat) => [seat.label, seat]));
  const placed = new Map<string, SeatBlockFacts>();
  const unplaced: { blockId: Id; seatLabel: string; reason: UnplacedReason }[] = [];

  const ordered = [...blocks].sort(
    (a, b) => byText(a.blockedAt, b.blockedAt) || byText(a.blockId, b.blockId),
  );

  for (const block of ordered) {
    const seat = byLabel.get(block.seatLabel);
    const reason: UnplacedReason | null = !seat
      ? "missing"
      : block.cabinClass && seat.cabinClass !== block.cabinClass
        ? "cabin_changed"
        : seated.has(block.seatLabel) || placed.has(block.seatLabel)
          ? "taken"
          : null;

    if (reason) unplaced.push({ blockId: block.blockId, seatLabel: block.seatLabel, reason });
    else placed.set(block.seatLabel, block);
  }

  unplaced.sort(
    (a, b) => compareSeatLabels(a.seatLabel, b.seatLabel) || byText(a.blockId, b.blockId),
  );
  return { placed, unplaced };
}

/**
 * The seat map of one flight on one airframe: every seat with what it is doing,
 * and every passenger or block whose label this airframe cannot honour.
 *
 * An occupied seat reads as occupied even when it is unserviceable, with
 * `isServiceable` saying so: a passenger sitting on a broken seat is the thing
 * to notice, and either word alone would hide half of it.
 */
export function seatMap(
  seats: readonly LayoutSeat[],
  coupons: readonly SeatedCoupon[],
  blocks: readonly SeatBlockFacts[],
): SeatMap {
  const placement = placeCoupons(seats, coupons, false);
  const blocking = placeBlocks(seats, placement.seated, blocks);

  const mapped = [...seats]
    .sort((a, b) => compareSeatLabels(a.label, b.label))
    .map((seat): SeatMapSeat => {
      const occupant = placement.seated.get(seat.label);
      const block = blocking.placed.get(seat.label);
      return {
        seatId: seat.seatId,
        label: seat.label,
        row: seat.row,
        letter: seat.letter,
        cabinClass: seat.cabinClass,
        isWindow: seat.isWindow,
        isAisle: seat.isAisle,
        isExitRow: seat.isExitRow,
        isExtraLegroom: seat.isExtraLegroom,
        isServiceable: seat.isServiceable,
        status: occupant
          ? "occupied"
          : !seat.isServiceable
            ? "unserviceable"
            : block
              ? "blocked"
              : "available",
        occupant: occupant
          ? { couponId: occupant.couponId, couponStatus: occupant.status }
          : null,
        block: block
          ? {
              blockId: block.blockId,
              reason: block.reason,
              blockedById: block.blockedById,
              blockedAt: block.blockedAt,
            }
          : null,
      };
    });

  return { seats: mapped, unplaced: placement.unplaced, unplacedBlocks: blocking.unplaced };
}

// --- The remap --------------------------------------------------------------

export interface SeatRemap {
  /** Passengers who keep their seat label on the new airframe, and the seat they now hold. */
  kept: { couponId: Id; seatLabel: string; seatId: Id }[];
  /**
   * Passengers the new airframe has no seat for. Their seat is cleared and
   * their label kept, so they can be re-seated knowing where they were.
   */
  orphaned: {
    couponId: Id;
    seatLabel: string;
    cabinClass: CabinClass;
    reason: UnplacedReason;
  }[];
  /** Blocks that follow their label onto the new airframe. */
  blocksKept: { blockId: Id; seatLabel: string; seatId: Id }[];
  /** Blocks with no seat to stand on there. */
  blocksDropped: { blockId: Id; seatLabel: string; reason: UnplacedReason }[];
}

/**
 * Where everyone sits when the flight changes airframe.
 *
 * Seats move by label: a passenger in 12A is in 12A on the new tail if it has a
 * 12A, in the cabin they are booked in, that can be sat in. Anyone else is
 * orphaned rather than moved to a seat nobody chose for them -- re-seating is a
 * decision, and the aircraft change raises it rather than making it. Blocks
 * follow their label the same way, after the passengers, so a block never
 * displaces somebody.
 *
 * Pure: the caller writes the result, and the same answer comes back for the
 * same coupons, blocks and seats every time.
 */
export function remapSeats(
  coupons: readonly SeatedCoupon[],
  blocks: readonly SeatBlockFacts[],
  seats: readonly LayoutSeat[],
): SeatRemap {
  const byLabel = new Map(seats.map((seat) => [seat.label, seat]));
  const placement = placeCoupons(seats, coupons, true);
  const blocking = placeBlocks(seats, placement.seated, blocks);

  const seatIdOf = (label: string): Id => {
    const seat = byLabel.get(label);
    if (!seat) throw new Error(`Seat ${label} was placed but is not on the airframe.`);
    return seat.seatId;
  };

  return {
    kept: [...placement.seated.entries()]
      .sort(([a], [b]) => compareSeatLabels(a, b))
      .map(([seatLabel, coupon]) => ({
        couponId: coupon.couponId,
        seatLabel,
        seatId: seatIdOf(seatLabel),
      })),
    orphaned: placement.unplaced,
    blocksKept: [...blocking.placed.entries()]
      .sort(([a], [b]) => compareSeatLabels(a, b))
      .map(([seatLabel, block]) => ({
        blockId: block.blockId,
        seatLabel,
        seatId: seatIdOf(seatLabel),
      })),
    blocksDropped: blocking.unplaced,
  };
}

// --- An aircraft change -----------------------------------------------------

/** A passenger holding a seat label on a flight, and the seat it names on the airframe now. */
export interface SeatHolder extends SeatedCoupon {
  /**
   * The seat they hold on the flight's current airframe. Null when the flight
   * has no airframe, or when an earlier change found no seat for their label:
   * either way, the label is the seat they are still owed.
   */
  seatId: Id | null;
}

/** Who and what holds a seat on one flight: what an aircraft change carries over. */
export interface FlightSeating {
  /** Passengers holding a seat label. Only held, confirmed and checked-in passengers hold one. */
  holders: readonly SeatHolder[];
  /** Seats blocked on the flight by hand. */
  blocks: readonly SeatBlockFacts[];
}

/** A passenger the new airframe has no seat for. */
export interface UnseatedPassenger {
  couponId: Id;
  seatLabel: string;
  cabinClass: CabinClass;
  reason: UnplacedReason;
  /** Checked in, with the seat on a boarding pass. */
  checkedIn: boolean;
}

/** What an aircraft change does to the seats on one flight. */
export interface SeatChange {
  /** Passengers on the seat with their label on the new airframe, and that seat's id. */
  seated: { couponId: Id; seatLabel: string; seatId: Id }[];
  /**
   * Passengers who lose a seat: they sit in it on the current airframe -- or
   * hold its label on a flight with none -- and the new airframe has no seat
   * for them. Their seat is cleared and their label kept.
   */
  unseated: UnseatedPassenger[];
  /** Of `seated`, passengers with no seat on the current airframe who now have one. */
  reseated: number;
  /** Passengers with no seat on the current airframe and none on the new one either. */
  stillUnseated: number;
  /** Blocks that move to the seat with their label on the new airframe. */
  blocksMoved: { blockId: Id; seatLabel: string; seatId: Id }[];
  /** Blocks with no seat to stand on there. They are lifted rather than left on nothing. */
  blocksLifted: { blockId: Id; seatLabel: string; reason: UnplacedReason }[];
}

/**
 * The remap, as an aircraft change writes and reports it.
 *
 * `remapSeats` says where everyone sits on the new airframe. This says what
 * that changes. A passenger in a seat that the new airframe lacks loses it --
 * and so does one owed a seat on a flight with no airframe, whose label is the
 * only seat they have. A passenger who already had no seat on the current
 * airframe, because an earlier change found none, loses nothing new: they are
 * still waiting, and are counted apart.
 */
export function seatChange(
  seating: FlightSeating,
  seats: readonly LayoutSeat[],
  /** Whether the flight has an airframe now, whose seats its passengers sit in. */
  hasAirframe: boolean,
): SeatChange {
  const remap = remapSeats(seating.holders, seating.blocks, seats);
  const holders = new Map(seating.holders.map((holder) => [holder.couponId, holder]));
  const sitting = (couponId: Id) => (holders.get(couponId)?.seatId ?? null) !== null;
  const loses = (couponId: Id) => !hasAirframe || sitting(couponId);

  const unseated = remap.orphaned
    .filter((orphan) => loses(orphan.couponId))
    .map((orphan) => ({
      ...orphan,
      checkedIn: holders.get(orphan.couponId)?.status === "checked_in",
    }));

  return {
    seated: remap.kept,
    unseated,
    reseated: hasAirframe ? remap.kept.filter((kept) => !sitting(kept.couponId)).length : 0,
    stillUnseated: remap.orphaned.length - unseated.length,
    blocksMoved: remap.blocksKept,
    blocksLifted: remap.blocksDropped,
  };
}
