import type { BookingStatus, CouponStatus, FlightStatus } from "@airsoko/contracts";

/**
 * A booking's status, read off what it holds.
 *
 * Nothing about a booking's state is stored on the booking (decision 50). Its
 * coupons say who is travelling and whether they have checked in, its segments
 * say whether a change to their flight disrupted them, and the flights say
 * which of them have flown. A status column beside those would be a second
 * copy, and the first check-in or cancellation it missed would make it wrong.
 */

/** One coupon of the booking, with what its segment and flight say. */
export interface BookingCouponFacts {
  status: CouponStatus;
  /** The segment's place in the journey: 1 is the first flight. */
  sequence: number;
  /** Whether a change to the segment's flight disrupted it. */
  disrupted: boolean;
  flightStatus: FlightStatus;
}

/**
 * The status a booking reads as, in order of what needs attention:
 *
 *  - `cancelled` once nobody on it is travelling any more;
 *  - `disrupted` while a live segment has been disrupted, because that is
 *    somebody's work to do;
 *  - `held` while any of it is not yet ticketed;
 *  - `flown` once every flight still on it has arrived;
 *  - `checked_in` when everyone on the next flight to go has checked in;
 *  - `confirmed` otherwise.
 */
export function bookingStatus(coupons: readonly BookingCouponFacts[]): BookingStatus {
  const live = coupons.filter((coupon) => coupon.status !== "cancelled");
  if (live.length === 0) return "cancelled";
  if (live.some((coupon) => coupon.disrupted)) return "disrupted";
  if (live.some((coupon) => coupon.status === "held")) return "held";

  const ahead = live.filter((coupon) => coupon.flightStatus !== "arrived");
  if (ahead.length === 0) return "flown";

  const next = Math.min(...ahead.map((coupon) => coupon.sequence));
  const onNext = ahead.filter((coupon) => coupon.sequence === next);
  return onNext.every((coupon) => coupon.status === "checked_in") ? "checked_in" : "confirmed";
}
