import { test } from "@playwright/test";

/**
 * The scenarios from section 19 of the brief that are still outstanding.
 *
 * Committed from Phase 0 and marked `fixme` until the phase that builds them.
 * They appear in every test report as outstanding, which is the point: the
 * brief calls these the completion condition, and a plan that keeps them out
 * of the suite until the end lets a screen look finished long before it is.
 *
 * Each one carries the assertion it will make, so removing the `fixme` is
 * filling in a body rather than rediscovering the requirement.
 *
 * Scenario A and Scenario C left this file in Phase 3. They are now executable
 * specifications in `flights.api.spec.ts` and `schedules.api.spec.ts`, and
 * their UI halves in `flights.ui.spec.ts`. Scenario E left in Phase 4 and is
 * exercised by `live.api.spec.ts` and `live.ui.spec.ts`. Scenario D left in
 * Phase 5 for `crew.api.spec.ts` and `crew.ui.spec.ts`. Scenario F's refusal
 * left in Phase 6 for `scenario-f-capacity-reduction.api.spec.ts`; what
 * resolves it is still here.
 */

test.describe("Scenario B: flight cancellation (Phase 7)", () => {
  test.fixme("the confirmation states the consequences before anything happens", async () => {
    // POST /api/flights/:id/cancel with preview: true must return consequences
    // covering bookings flagged, crew released, aircraft released and alerts
    // raised -- with counts, not prose.
  });

  test.fixme("cancellation propagates to every affected module", async () => {
    // After applying: the flight leaves active-map tracking, its bookings are
    // marked disrupted, its crew assignments are released, an alert exists,
    // analytics no longer count it as operating, and an audit entry records it.
  });
});

test.describe("Scenario F: the authorised resolution (Phase 6, task 6)", () => {
  // The refusal is claimed: a smaller airframe below seats sold is refused
  // cabin by cabin, no acknowledgement or role gets it through, and every
  // coupon and seat is byte-identical afterwards. What resolves it is moving
  // passengers to another cabin or flight (decided 14 December), and nothing
  // can move a passenger until task 6.
  test.fixme("moving the passengers is the resolution, and then the swap stands", async () => {
    // On the fixture from `support/bookings.ts`: as a role holding
    // booking:write, move each short cabin's shortfall out -- to a cabin with
    // seats, or to another flight -- each move previewed, applied and audited.
    // The same swap then reviews applicable. Applying it keeps every remaining
    // passenger, on the seat with their label where the new airframe has one
    // in their cabin, and names anyone it cannot seat (SEAT_ASSIGNMENTS_ORPHANED)
    // rather than dropping them.
  });
});
