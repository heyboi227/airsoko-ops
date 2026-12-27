import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import type { FlightSummary } from "@airsoko/contracts";
import { takesBookings } from "@airsoko/domain";
import { ACCOUNTS, auth, DEMO_PASSWORD, signIn } from "../support/api.ts";
import { createBookedFlightFixture } from "../support/bookings.ts";

/**
 * The Flight Schedule through the browser.
 *
 * The claims an API test cannot make: an operator standing in front of the
 * flight-control page cannot change the aircraft without first reading what the
 * rules found, cannot move a flight to a state the lifecycle does not offer
 * because the control never shows one, and cannot widen an edit to a whole
 * series without saying so.
 *
 * The tests that write put the flight back. The board is a shared fixture and
 * the suite runs serially, so a test that left a sector delayed would be
 * changing the ground under the next one.
 */

const API_URL = process.env.API_URL ?? "http://localhost:4000";

/** The test's own look at a day's flights, straight from the API the board reads. */
async function flightsOn(request: APIRequestContext, date: string): Promise<FlightSummary[]> {
  const token = await signIn(request, ACCOUNTS.opsController);
  const response = await request.get("/api/flights", {
    headers: auth(token),
    params: { from: date, to: date },
  });
  expect(response.status()).toBe(200);
  return ((await response.json()) as { items: FlightSummary[] }).items;
}

async function signInAs(page: Page, email: string) {
  await page.goto("/");
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill(DEMO_PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("heading", { name: "Dashboard" })).toBeVisible();
}

/**
 * Waits for real rows.
 *
 * The header reads "Refreshing…" while a query is in flight and "N flights"
 * once it is not. As on the fleet page, this proves no query is in flight --
 * not that yours is the one that ran -- so it is always followed by something
 * that retries onto the row actually expected.
 */
async function settled(page: Page) {
  await expect(page.getByText(/^\d+ flights$/)).toBeVisible();
}

async function openBoardAs(page: Page, email: string) {
  await signInAs(page, email);
  await page.getByRole("link", { name: "Flight Schedule" }).click();
  await expect(page.getByRole("heading", { name: "Flight Schedule" })).toBeVisible();
  await settled(page);
}

/** The service date two days out: nothing on it has operated. */
function futureDate(): string {
  const date = new Date();
  date.setUTCDate(date.getUTCDate() + 2);
  return date.toISOString().slice(0, 10);
}

test.describe("the flight board", () => {
  test("lists the operating day, with both a table and a fleet timeline", async ({ page }) => {
    await openBoardAs(page, ACCOUNTS.opsController);

    await expect(page.getByRole("columnheader", { name: "Flight" })).toBeVisible();
    await expect(page.getByRole("columnheader", { name: "Aircraft" })).toBeVisible();
    // Off and On rather than Departure and Arrival: an operations board uses
    // the words the operation uses.
    await expect(page.getByRole("columnheader", { name: "Off" })).toBeVisible();

    await page.getByRole("tab", { name: "Fleet timeline" }).click();
    await expect(page.getByText(/Times are UTC/)).toBeVisible();
    // The timeline is one row per tail, with the sectors as buttons on it.
    await expect(page.getByRole("button", { name: /BEG to |to BEG/ }).first()).toBeVisible();

    await page.getByRole("tab", { name: "Board" }).click();
    await expect(page.getByRole("columnheader", { name: "Flight" })).toBeVisible();
  });

  test("filters narrow the board and survive a reload", async ({ page }) => {
    await openBoardAs(page, ACCOUNTS.opsController);

    const tally = page.getByText(/^\d+ flights$/);
    const wholeDay = await tally.innerText();

    await page.getByLabel("Airport").fill("VIE");
    await expect(page).toHaveURL(/airportIata=VIE/);

    // Wait for the board to *become* the VIE board, not merely for a query to
    // finish. `settled` cannot tell those apart: the URL updates before the
    // new query starts, and in that gap the previous, wider result is still on
    // screen with nothing in flight. Reading the row count there captures the
    // unfiltered board and then compares it against the filtered one after a
    // reload -- which is exactly how this test first failed.
    await expect(tally).not.toHaveText(wholeDay);
    const narrowed = await tally.innerText();

    await expect(page.getByRole("row").filter({ hasText: "VIE" }).first()).toBeVisible();

    await page.reload();
    await expect(page.getByLabel("Airport")).toHaveValue("VIE");
    await expect(tally).toHaveText(narrowed);
  });

  test("the board shows how full each flight is", async ({ page, playwright }) => {
    const api = await playwright.request.newContext({ baseURL: API_URL });
    const today = new Date().toISOString().slice(0, 10);
    const carrying = (await flightsOn(api, today)).filter(
      (flight) => takesBookings(flight.flightType) && flight.load.capacity > 0,
    );
    await api.dispose();
    expect(carrying.length).toBeGreaterThan(0);

    await openBoardAs(page, ACCOUNTS.opsController);
    // Found by its header rather than by counting columns.
    const headers = await page.getByRole("columnheader").allInnerTexts();
    const column = headers.indexOf("Load");
    expect(column, "a Load column").toBeGreaterThan(-1);

    const rows = await page.locator("tbody tr").evaluateAll(
      (elements, index) =>
        elements.map((element) => ({
          flight: element.children[0]?.firstElementChild?.textContent ?? "",
          load: element.children[index]?.textContent ?? "",
        })),
      column,
    );
    for (const flight of carrying) {
      const load = rows.find((row) => row.flight === flight.flightNumber)?.load;
      expect(load, flight.flightNumber).toMatch(/\d+%/);
      expect(load, flight.flightNumber).toContain(
        `${flight.load.sold}/${flight.load.capacity}`,
      );
    }

    // The rest of the seats are one hover away.
    const first = carrying[0]?.flightNumber ?? "";
    await page
      .getByRole("row")
      .filter({ has: page.getByText(first, { exact: true }) })
      .getByRole("cell")
      .nth(column)
      .getByText(/^\d+%$/)
      .hover();
    await expect(page.getByRole("tooltip")).toContainText(/\d+ of \d+ seats sold/);
  });

  test("a row opens the flight it names", async ({ page }) => {
    await openBoardAs(page, ACCOUNTS.opsController);

    const first = page.getByRole("row").nth(1);
    const flightNumber = (
      await first
        .getByText(/^SO\d+$/)
        .first()
        .innerText()
    ).trim();
    await first.click();

    await expect(page.getByRole("heading", { name: flightNumber })).toBeVisible();
    await expect(page).toHaveURL(/\/flights\/[0-9a-f-]{36}/);
  });

  test("the filters stay inside a laptop's window", async ({ page }) => {
    await openBoardAs(page, ACCOUNTS.opsController);

    // The bar was one row from a window of 1200 px, too narrow for it beside the
    // menu: at 1366 px Delayed was cut off and No aircraft was out of reach.
    for (const width of [1200, 1366, 1440]) {
      await page.setViewportSize({ width, height: 768 });
      // The label's text, not the switch's input: MUI makes that input wider
      // than the switch and clips it.
      for (const name of ["Delayed", "No aircraft"]) {
        await expect(
          page.getByText(name, { exact: true }),
          `${name} at ${width} px`,
        ).toBeInViewport({ ratio: 1 });
      }
      // Through the locator: this project's types have no `document`.
      const overflow = await page
        .locator("html")
        .evaluate((root) => root.scrollWidth - root.clientWidth);
      expect(overflow, `sideways scroll at ${width} px`).toBe(0);
    }
  });
});

test.describe("the flight-control page", () => {
  test("shows the six timestamps, the timeline and the pattern behind the flight", async ({
    page,
  }) => {
    await openBoardAs(page, ACCOUNTS.opsController);
    await page.getByRole("row").nth(1).click();

    await expect(page.getByRole("heading", { name: /^SO\d+$/ })).toBeVisible();
    await expect(page.getByText("Scheduled", { exact: true }).first()).toBeVisible();
    await expect(page.getByText("Estimated", { exact: true })).toBeVisible();
    await expect(page.getByText("Actual", { exact: true })).toBeVisible();

    await expect(page.getByText("Operational timeline")).toBeVisible();
    await expect(page.getByText("Pushback")).toBeVisible();
    await expect(page.getByText("On blocks")).toBeVisible();

    // The crew comes from the roster, and the passengers from the bookings:
    // every cabin the flight sells, and their total.
    await expect(page.getByTestId("flight-crew-panel")).toBeVisible();
    await expect(
      page.getByTestId("flight-crew-panel").getByText(/^Reports \d{2}:\d{2}Z/),
    ).toBeVisible();
    const passengers = page.getByTestId("flight-passengers-panel");
    await expect(passengers).toBeVisible();
    await expect(
      passengers.getByRole("rowheader", { name: "Economy", exact: true }),
    ).toBeVisible();
    await expect(passengers.getByRole("rowheader", { name: "Total" })).toBeVisible();
  });

  test("the flight page counts each cabin and draws the seat map", async ({
    page,
    playwright,
  }) => {
    // The fixture asks the picker about several airframes before it sells a seat.
    test.slow();
    const api = await playwright.request.newContext({
      baseURL: API_URL,
      extraHTTPHeaders: { "x-airsoko-recording": "off" },
    });
    const token = await signIn(api, ACCOUNTS.opsController);
    const fixture = await createBookedFlightFixture(api, token);
    try {
      const [block] = await fixture.blocks();
      const seated = (await fixture.coupons()).find(
        (coupon) => coupon.status === "confirmed" && coupon.seatLabel,
      );
      const { passengers } = JSON.parse(await fixture.snapshot()) as {
        passengers: { lastName: string }[];
      };

      await signInAs(page, ACCOUNTS.opsController);
      const panel = page.getByTestId("flight-passengers-panel");
      // With #passengers, as the live drawer links it, the page opens at the
      // panel. The window is too short to show it otherwise.
      await page.setViewportSize({ width: 1600, height: 500 });
      await page.goto(`/flights/${fixture.flight.id}#passengers`);
      await expect(panel).toBeInViewport();
      await page.setViewportSize({ width: 1600, height: 950 });
      const economy = panel
        .getByRole("row")
        .filter({ has: page.getByRole("rowheader", { name: "Economy", exact: true }) });
      // Capacity, then Sold.
      await expect(economy.getByRole("cell").nth(1)).toHaveText(String(fixture.sold.economy));

      // Nothing is drawn, or asked for, until the map is.
      const map = panel.getByRole("region", { name: /^Seat map of / });
      await expect(map).toHaveCount(0);
      await panel.getByRole("button", { name: "Show seat map" }).click();
      await expect(map).toBeVisible();
      await expect(
        map.getByRole("img", { name: new RegExp(`^${block?.seatLabel},.*blocked`) }),
      ).toHaveCount(1);
      await expect(
        map.getByRole("img", { name: new RegExp(`^${seated?.seatLabel},.*occupied`) }),
      ).toHaveCount(1);

      // Counted and seated, but never named: seat numbers are the flight's, and
      // names are a booking's.
      const markup = await panel.innerHTML();
      expect(passengers.length).toBeGreaterThan(0);
      for (const { lastName } of passengers) expect(markup).not.toContain(lastName);
    } finally {
      await fixture.remove();
      await api.dispose();
    }
  });

  test("offers only the states the lifecycle actually allows", async ({ page }) => {
    await signInAs(page, ACCOUNTS.opsController);
    await page.goto(`/flights?date=${futureDate()}&status=scheduled`);
    await settled(page);
    await page.getByRole("row").nth(1).click();
    await expect(page.getByRole("heading", { name: /^SO\d+$/ })).toBeVisible();

    await page.getByRole("button", { name: "Advance status" }).click();
    await page.getByLabel("Move to").click();

    // From `scheduled` the kernel offers check-in open and cancelled, and
    // nothing else. A control that offered "airborne" would be offering
    // something the API refuses -- the "fake control" the brief rules out.
    await expect(page.getByRole("option", { name: "Check-in open" })).toBeVisible();
    await expect(page.getByRole("option", { name: "Airborne" })).toHaveCount(0);
    await expect(page.getByRole("option", { name: "Arrived" })).toHaveCount(0);
  });

  test("a delay is confirmed against its consequences, then cleared", async ({ page }) => {
    await signInAs(page, ACCOUNTS.opsController);
    await page.goto(`/flights?date=${futureDate()}&status=scheduled`);
    await settled(page);

    // A punctual flight, as the API half of this test picks one. The seed
    // delays a few sectors deterministically from the reference date, so on
    // some days the first row two days out already carries a delay -- and the
    // dialog opens at that figure with its reason, not at zero. Filling the
    // slider then changes nothing the assertion below could see, because a
    // seeded 88 on a five-minute step already reads 90 to the browser.
    await page
      .getByRole("row")
      .filter({ hasNotText: /[+-]\d+m/ })
      .nth(1)
      .click();
    const heading = page.getByRole("heading", { name: /^SO\d+$/ });
    await expect(heading).toBeVisible();
    const flightNumber = (await heading.innerText()).trim();

    try {
      await page.getByRole("button", { name: "Record delay" }).click();
      await page.getByRole("slider", { name: "Departure delay in minutes" }).fill("90");
      await expect(page.getByText("Minutes later off blocks: 90")).toBeVisible();
      await page.getByRole("button", { name: "Review" }).click();

      const apply = page.getByRole("button", { name: "Record" });
      await expect(page.getByText(/significant delay/)).toBeVisible();
      await expect(apply).toBeDisabled();

      // Every warning is acknowledged by its own code, and ninety minutes on a
      // tight rotation raises more than one: the delay is significant, and the
      // aircraft's next sector loses its turnaround. Ticking one is not
      // ticking them, which is the whole point of the model -- a single "I
      // understand" would record that somebody clicked.
      const warnings = page.getByRole("checkbox");
      const count = await warnings.count();
      expect(count).toBeGreaterThan(0);

      for (let index = 0; index < count; index += 1) {
        await expect(apply).toBeDisabled();
        await warnings.nth(index).check();
      }
      await expect(apply).toBeEnabled();
      await apply.click();

      await expect(page.getByRole("dialog")).toHaveCount(0);
      await expect(page.getByText("+90m")).toBeVisible();
      // Delay is a condition, not a status: the flight is still scheduled.
      await expect(page.getByText("Scheduled", { exact: true }).first()).toBeVisible();
    } finally {
      await expect(page.getByRole("dialog")).toHaveCount(0);
      await page.getByRole("button", { name: "Record delay" }).click();
      await page.getByRole("slider", { name: "Departure delay in minutes" }).fill("0");
      await page.getByRole("button", { name: "Review" }).click();

      // Clearing a delay puts the flight back on its scheduled times, so the
      // warnings it raised go with it -- but tick anything that survives.
      const remaining = page.getByRole("checkbox");
      for (let index = 0; index < (await remaining.count()); index += 1) {
        await remaining.nth(index).check();
      }
      await page.getByRole("button", { name: "Record" }).click();
      await expect(page.getByRole("dialog")).toHaveCount(0);
      await expect(page.getByText("+90m")).toHaveCount(0);
    }

    expect(flightNumber).toMatch(/^SO\d+$/);
  });
});

// --- Scenario A, through the browser ---------------------------------------

test.describe("Scenario A: aircraft reassignment", () => {
  test("an unavailable airframe is refused with the reason on screen", async ({ page }) => {
    await signInAs(page, ACCOUNTS.opsController);
    await page.goto(`/flights?date=${futureDate()}&status=scheduled`);
    await settled(page);
    await page.getByRole("row").nth(1).click();
    await expect(page.getByRole("heading", { name: /^SO\d+$/ })).toBeVisible();

    await page.getByRole("button", { name: "Change aircraft" }).click();
    await expect(page.getByText(/checked against this sector/)).toBeVisible();
    await expect(page.getByRole("columnheader", { name: "Checks" })).toBeVisible();

    // Unserviceable airframes are listed rather than hidden, and the picker
    // says so before anything is chosen: the row carries the rules' verdict
    // and names the finding behind it. The serviceability chip reads exactly
    // "Maintenance"; a tail whose check is merely due carries "Maintenance
    // due soon" in its checks column, and that is not the row wanted here.
    const maintenance = page
      .getByRole("row")
      .filter({ has: page.getByText("Maintenance", { exact: true }) })
      .first();
    await expect(maintenance.getByText(/^\d+ conflicts?$/)).toBeVisible();
    await expect(maintenance.getByText(/^YU-\w+ is maintenance$/)).toBeVisible();

    // And refused when chosen, which is the Phase 2 gate reached from the
    // Phase 3 screen.
    await maintenance.getByRole("button", { name: "Review" }).click();

    await expect(
      page.getByText("blocking conflict").or(page.getByText("blocking conflicts")),
    ).toBeVisible();
    // First: an out-and-back is refused on each of its legs by name, so the
    // confirmation lists the refusal once per sector.
    await expect(page.getByText(/cannot be assigned to SO\d+/).first()).toBeVisible();
    await expect(page.getByRole("button", { name: "Assign", exact: true })).toBeDisabled();
  });

  test("the return leg is offered with the choice, and named", async ({ page }) => {
    await signInAs(page, ACCOUNTS.opsController);
    await page.goto(`/flights?date=${futureDate()}&status=scheduled`);
    await settled(page);

    // An out-and-back rather than a one-way: the picker only offers the return
    // leg where the timetable has one, so the first flight that has one is the
    // one this test wants.
    const offer = page.getByRole("checkbox", { name: /Carry the airframe onto SO/ });
    for (const index of [1, 2, 3, 4, 5]) {
      await page.goto(`/flights?date=${futureDate()}&status=scheduled`);
      await settled(page);
      await page.getByRole("row").nth(index).click();
      await expect(page.getByRole("heading", { name: /^SO\d+$/ })).toBeVisible();
      await page.getByRole("button", { name: "Change aircraft" }).click();
      // The tally, not the table's header: the header is there while the list
      // still loads, and the offer comes with the list.
      await expect(page.getByText(/^\d+ clear · \d+ with warnings/)).toBeVisible();
      if (await offer.isVisible()) break;
      await page.getByRole("button", { name: "Close" }).click();
    }
    await expect(offer).toBeVisible();

    // On by default: the whole turn moves unless somebody splits it.
    await expect(offer).toBeChecked();
    await expect(page.getByText(/turns around on|comes home from/)).toBeVisible();
    await expect(page.getByText(/and against SO\d+ on the same terms/)).toBeVisible();

    // Declining it puts the picker back to judging this sector alone.
    await offer.uncheck();
    await expect(page.getByText(/and against SO\d+ on the same terms/)).toBeHidden();
  });

  test("releasing an airframe warns before it leaves a sector with nothing to fly", async ({
    page,
  }) => {
    await signInAs(page, ACCOUNTS.opsController);
    await page.goto(`/flights?date=${futureDate()}&status=scheduled`);
    await settled(page);

    const row = page.getByRole("row").filter({ hasText: /YU-/ }).first();
    await row.click();
    await expect(page.getByRole("heading", { name: /^SO\d+$/ })).toBeVisible();

    await page.getByRole("button", { name: "Change aircraft" }).click();
    await page.getByRole("button", { name: /^Release YU-/ }).click();

    const release = page.getByRole("button", { name: "Release", exact: true });
    // First: where the same airframe flies the return leg, it comes off both,
    // and each sector says so for itself.
    await expect(page.getByText(/is left without an aircraft/).first()).toBeVisible();
    // The warning has to be accepted by its code before anything is written.
    await expect(release).toBeDisabled();

    await page.getByRole("button", { name: "Cancel" }).click();
    // Nothing was applied: the aircraft is still on the flight.
    await expect(page.getByText(/^YU-/).first()).toBeVisible();
  });
});

// --- Scenario C, through the browser ---------------------------------------

test.describe("Scenario C: the edit scope is explicit", () => {
  test("rescheduling offers the three scopes, narrowest first", async ({ page }) => {
    await signInAs(page, ACCOUNTS.opsController);
    await page.goto(`/flights?date=${futureDate()}&status=scheduled`);
    await settled(page);
    await page.getByRole("row").nth(1).click();
    await expect(page.getByRole("heading", { name: /^SO\d+$/ })).toBeVisible();

    await page.getByRole("button", { name: "Reschedule" }).click();

    const occurrence = page.getByRole("radio", { name: /This occurrence only/ });
    await expect(occurrence).toBeChecked();
    await expect(
      page.getByRole("radio", { name: /This and future occurrences/ }),
    ).toBeVisible();
    await expect(page.getByRole("radio", { name: /The entire series/ })).toBeVisible();

    // Each option says what it reaches. "This and future" splitting the season
    // is not something an operator should discover by doing it.
    await expect(page.getByText(/the season splits in two/i)).toBeVisible();
  });

  test("the schedules page names its exceptions", async ({ page }) => {
    await signInAs(page, ACCOUNTS.opsController);
    await page.goto("/flights/schedules");
    await expect(page.getByRole("heading", { name: "Recurring schedules" })).toBeVisible();

    await expect(page.getByRole("columnheader", { name: "Operates" })).toBeVisible();
    await expect(page.getByRole("columnheader", { name: "Occurrences" })).toBeVisible();

    await page.getByRole("row").nth(1).click();
    // The drawer's own heading, not the list's "Occurrences" column header and
    // not the exception banner above the table -- both of which `getByText`
    // matches, the banner only once the seed or the suite has produced two
    // exceptions, so a plain text match passes or fails on the count.
    await expect(page.getByRole("heading", { name: /^Occurrences/ })).toBeVisible();
    await expect(page.getByText(/Follows the pattern/)).toBeVisible();
    await expect(page.getByText(/A season runs for months/)).toBeVisible();
  });
});

// --- Scenario G, through the browser ---------------------------------------

test.describe("Scenario G: the boundary is visible as well as enforced", () => {
  test("a booking administrator reads the board but cannot act on a flight", async ({
    page,
  }) => {
    await openBoardAs(page, ACCOUNTS.bookingAdmin);

    // Reading is their job and it works.
    await expect(page.getByRole("columnheader", { name: "Flight" })).toBeVisible();
    await expect(page.getByRole("button", { name: "New flight" })).toBeDisabled();

    await page.getByRole("row").nth(1).click();
    await expect(page.getByRole("heading", { name: /^SO\d+$/ })).toBeVisible();

    // Disabled with the reason, not hidden: an operator should learn what they
    // lack, rather than wonder where a control went. The API refuses the same
    // calls regardless -- that half is asserted in flights.api.spec.ts.
    await expect(page.getByRole("button", { name: "Change aircraft" })).toBeDisabled();
    await expect(page.getByRole("button", { name: "Record delay" })).toBeDisabled();
    await expect(page.getByRole("button", { name: "Reschedule" })).toBeDisabled();
    await expect(page.getByRole("button", { name: "Remove" })).toHaveCount(0);
  });
});
