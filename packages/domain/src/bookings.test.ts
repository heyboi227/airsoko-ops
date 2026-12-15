import { describe, expect, it } from "vitest";
import { bookingStatus, type BookingCouponFacts } from "./bookings.ts";

function coupon(overrides: Partial<BookingCouponFacts> = {}): BookingCouponFacts {
  return {
    status: "confirmed",
    sequence: 1,
    disrupted: false,
    flightStatus: "scheduled",
    ...overrides,
  };
}

describe("bookingStatus", () => {
  it("reads a booking nobody is travelling on any more as cancelled", () => {
    expect(bookingStatus([])).toBe("cancelled");
    expect(
      bookingStatus([
        coupon({ status: "cancelled" }),
        coupon({ status: "cancelled", sequence: 2 }),
      ]),
    ).toBe("cancelled");
  });

  it("reads a booking with a disrupted segment as disrupted, ahead of anything else", () => {
    expect(bookingStatus([coupon({ status: "held", disrupted: true }), coupon()])).toBe(
      "disrupted",
    );
  });

  it("ignores a disruption to a passenger who is no longer travelling", () => {
    expect(bookingStatus([coupon({ status: "cancelled", disrupted: true }), coupon()])).toBe(
      "confirmed",
    );
  });

  it("reads a booking with anyone not yet ticketed as held", () => {
    expect(bookingStatus([coupon({ status: "held" }), coupon({ status: "checked_in" })])).toBe(
      "held",
    );
  });

  it("reads a booking whose flights have all arrived as flown", () => {
    expect(
      bookingStatus([
        coupon({ status: "checked_in", flightStatus: "arrived" }),
        coupon({ sequence: 2, status: "checked_in", flightStatus: "arrived" }),
      ]),
    ).toBe("flown");
  });

  it("reads checked in once everyone on the next flight to go has checked in", () => {
    const outbound = [
      coupon({ status: "checked_in", flightStatus: "arrived" }),
      coupon({ status: "checked_in", flightStatus: "arrived" }),
    ];

    expect(
      bookingStatus([
        ...outbound,
        coupon({ sequence: 2, status: "checked_in" }),
        coupon({ sequence: 2, status: "checked_in" }),
      ]),
    ).toBe("checked_in");
    expect(
      bookingStatus([
        ...outbound,
        coupon({ sequence: 2, status: "checked_in" }),
        coupon({ sequence: 2 }),
      ]),
    ).toBe("confirmed");
  });

  it("reads confirmed otherwise", () => {
    expect(bookingStatus([coupon(), coupon({ sequence: 2 })])).toBe("confirmed");
  });
});
