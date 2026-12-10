import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { ACCOUNTS, DEMO_PASSWORD } from "../support/api.ts";

/**
 * Crew through the browser.
 *
 * The claims an API test cannot make: the scheduler is told why a pilot is
 * refused before pressing anything, in the words the rule uses, and the button
 * that would save the assignment is not there to press. The board and the
 * crew room are checked for what they exist to do: find the flight that is
 * short, find the person whose rating has gone.
 *
 * Fixtures are found through the API rather than named, so a reseed on another
 * day finds the same kinds of flight and person. Nothing here writes.
 */

const API_URL = process.env.API_URL ?? "http://localhost:4000";

interface BoardFlight {
  flightId: string;
  flightNumber: string;
  status: string;
  aircraft: { registration: string; typeCode: string; typeRating: string } | null;
  complement: { position: string; required: number; assigned: number }[];
  openPositions: number;
}

interface Candidate {
  crewMemberId: string;
  employeeId: string;
  firstName: string;
  lastName: string;
  typeRatings: string[];
  preview: {
    applicable: boolean;
    findings: { code: string; severity: string; title: string }[];
  };
}

function dayFromToday(days: number): string {
  const date = new Date();
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

/** The test's own look at the data, straight from the API the page reads. */
async function api(request: APIRequestContext) {
  const login = await request.post(`${API_URL}/api/auth/login`, {
    data: { email: ACCOUNTS.crewScheduler, password: DEMO_PASSWORD },
  });
  expect(login.status(), "Has the seed been run? (npm run db:seed)").toBe(200);
  const { accessToken } = (await login.json()) as { accessToken: string };

  return async function get<T>(path: string, params?: Record<string, string>): Promise<T> {
    const response = await request.get(`${API_URL}${path}`, {
      headers: { Authorization: `Bearer ${accessToken}` },
      ...(params ? { params } : {}),
    });
    expect(response.status(), `GET ${path}`).toBe(200);
    return (await response.json()) as T;
  };
}

async function signInAs(page: Page, email: string) {
  await page.goto("/");
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill(DEMO_PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("heading", { name: "Dashboard" })).toBeVisible();
}

test.describe("Scenario D in the browser", () => {
  test("the picker and the review both name the missing rating, and nothing can be saved", async ({
    page,
    request,
  }) => {
    const get = await api(request);

    // A sector past the published roster with the captain's seat open, and a
    // turboprop captain whom the jet's rating -- and only that -- rules out.
    let flight: BoardFlight | undefined;
    let pilot: Candidate | undefined;
    for (const offset of [4, 5, 6]) {
      const { items } = await get<{ items: BoardFlight[] }>("/api/crew/board", {
        date: dayFromToday(offset),
      });
      for (const item of items) {
        const captain = item.complement.find((line) => line.position === "captain");
        if (
          item.status !== "scheduled" ||
          item.aircraft?.typeRating !== "A320" ||
          !captain ||
          captain.assigned > 0
        ) {
          continue;
        }
        const candidates = await get<{ items: Candidate[] }>(
          `/api/flights/${item.flightId}/crew/candidates`,
          { position: "captain" },
        );
        pilot = candidates.items.find((candidate) => {
          const blocking = candidate.preview.findings.filter(
            (finding) => finding.severity === "blocking",
          );
          return (
            candidate.typeRatings.length > 0 &&
            candidate.typeRatings.every((rating) => rating === "ATR72") &&
            blocking.length === 1 &&
            blocking[0]?.code === "CREW_MISSING_TYPE_RATING"
          );
        });
        if (pilot) {
          flight = item;
          break;
        }
      }
      if (flight) break;
    }
    if (!flight?.aircraft || !pilot) {
      throw new Error("No open A320 captain's seat with a turboprop captain to refuse.");
    }

    await signInAs(page, ACCOUNTS.crewScheduler);
    await page.goto(`/flights/${flight.flightId}`);
    await expect(
      page.getByRole("heading", { name: flight.flightNumber, exact: true }),
    ).toBeVisible();

    const panel = page.getByTestId("flight-crew-panel");
    await expect(panel.getByText("Open — no captain rostered")).toBeVisible();
    await panel.getByRole("button", { name: "Assign a captain" }).click();

    const picker = page.getByRole("dialog", {
      name: new RegExp(`^Roster a captain on ${flight.flightNumber}`),
    });
    await expect(picker).toBeVisible();
    await expect(picker).toContainText(`flown on the ${flight.aircraft.typeRating} rating`);
    await picker.getByLabel("Search").fill(pilot.employeeId);

    // The verdict is on the row before anything is pressed.
    const row = picker.getByTestId(`candidate-${pilot.employeeId}`);
    await expect(row).toContainText(`Not rated on the ${flight.aircraft.typeRating}`);
    await row.getByRole("button", { name: "Review" }).click();

    // The review runs the rules again, now, and says exactly what they found.
    const review = page.getByRole("dialog", {
      name: `Roster Capt. ${pilot.firstName} ${pilot.lastName} on ${flight.flightNumber}?`,
    });
    await expect(review).toBeVisible();
    await expect(review).toContainText("1 blocking conflict");
    await expect(review).toContainText(`Not rated on the ${flight.aircraft.typeRating}`);
    await expect(review).toContainText(
      `${flight.flightNumber} is flown by ${flight.aircraft.registration}`,
    );
    await expect(review).toContainText("holds the ATR72 rating only");
    await expect(review.getByRole("button", { name: "Assign" })).toBeDisabled();

    // Backing out returns to the picker; closing it leaves the seat as it was.
    await review.getByRole("button", { name: "Cancel" }).click();
    await expect(picker).toBeVisible();
    await picker.getByRole("button", { name: "Close" }).click();
    await expect(panel.getByText("Open — no captain rostered")).toBeVisible();

    const crew = await get<{ assigned: { crewMemberId: string }[] }>(
      `/api/flights/${flight.flightId}/crew`,
    );
    expect(crew.assigned.map((member) => member.crewMemberId)).not.toContain(
      pilot.crewMemberId,
    );
  });
});

test.describe("the crew screens", () => {
  test("the assignment board finds the short flights and opens one's crew beside the list", async ({
    page,
    request,
  }) => {
    const get = await api(request);
    // Tomorrow is inside the published roster, with seats the seed leaves
    // open on purpose for the scheduler to fill.
    const date = dayFromToday(1);
    const { items } = await get<{ items: BoardFlight[] }>("/api/crew/board", { date });
    const short = items.find((item) => item.status !== "cancelled" && item.openPositions > 0);
    if (!short) throw new Error(`No flight short of crew on ${date}. Has the seed run?`);

    await signInAs(page, ACCOUNTS.crewScheduler);
    await page.getByRole("link", { name: "Crew", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Crew", exact: true })).toBeVisible();
    await page.getByRole("tab", { name: "Assignment board" }).click();
    await expect(page).toHaveURL(/view=board/);

    // The filters live in the URL, and the router applies a URL change in a
    // transition: the address bar moves at once, the page a render later. So
    // the date is waited for where a person would see it -- in the field --
    // before the next control is touched, and the switch is read back the
    // same way rather than by `check()`, which looks immediately.
    const dateField = page.getByLabel("Service date");
    await dateField.fill(date);
    await expect(dateField).toHaveValue(date);
    const shortOnly = page.getByLabel("Short of crew only");
    await shortOnly.click();
    await expect(shortOnly).toBeChecked();
    await expect(page).toHaveURL(
      new RegExp(`date=${date}.*shortOnly=1|shortOnly=1.*date=${date}`),
    );

    const board = page.getByRole("table", { name: "Assignment board" });
    const row = board.getByTestId(`board-row-${short.flightNumber}`);
    await expect(row).toContainText(`${short.openPositions} open`);
    // Only short flights are left on it.
    await expect(board.getByTestId(/^board-row-/)).toHaveCount(
      items.filter((item) => item.status !== "cancelled" && item.openPositions > 0).length,
    );

    await row.getByRole("button", { name: "Manage" }).click();
    await expect(page).toHaveURL(new RegExp(`flight=${short.flightId}`));
    const panel = page.getByTestId("flight-crew-panel");
    await expect(panel).toBeVisible();
    await expect(panel.getByText(/^Open — no .+ rostered$/).first()).toBeVisible();
    await expect(panel).toContainText(
      `${short.openPositions} ${short.openPositions === 1 ? "position" : "positions"} open`,
    );

    // The same crew, on the flight's own page.
    await page.getByRole("link", { name: "Open flight" }).click();
    await expect(page).toHaveURL(`/flights/${short.flightId}`);
    await expect(page.getByTestId("flight-crew-panel")).toContainText(
      `${short.openPositions} ${short.openPositions === 1 ? "position" : "positions"} open`,
    );
  });

  test("the crew room finds a pilot whose rating has lapsed, and the profile says so", async ({
    page,
    request,
  }) => {
    const get = await api(request);
    const { items } = await get<{
      items: {
        employeeId: string;
        firstName: string;
        lastName: string;
        typeRatings: { typeRating: string; expiresOn: string; valid: boolean }[];
      }[];
    }>("/api/crew", { section: "cockpit" });
    const person = items.find((item) => item.typeRatings.some((rating) => !rating.valid));
    const lapsed = person?.typeRatings.find((rating) => !rating.valid);
    if (!person || !lapsed) throw new Error("The seed has no pilot with a lapsed rating.");

    await signInAs(page, ACCOUNTS.crewScheduler);
    await page.goto("/crew");
    await page.getByLabel("Search").fill(person.employeeId);
    await expect(page).toHaveURL(new RegExp(`search=${person.employeeId}`));
    await page.getByTestId(`crew-row-${person.employeeId}`).click();

    const profile = page.getByTestId("crew-profile");
    await expect(profile).toContainText(`${person.firstName} ${person.lastName}`);
    const rating = profile.getByRole("row").filter({ hasText: lapsed.expiresOn });
    await expect(rating).toContainText(lapsed.typeRating);
    await expect(rating).toContainText("Lapsed");

    // The profile is in the URL, so it can be handed to someone else.
    await page.reload();
    await expect(page.getByTestId("crew-profile")).toContainText(person.employeeId);
  });

  test("a role without crew access is shown no names, and told why", async ({ page }) => {
    await signInAs(page, ACCOUNTS.bookingAdmin);
    await expect(page.getByRole("link", { name: "Crew", exact: true })).toHaveCount(0);

    // Typing the address does not get round it: the API refuses, and the
    // page passes on what it said.
    await page.goto("/crew");
    await expect(page.getByRole("alert").filter({ hasText: "crew:read" })).toBeVisible();
    await expect(
      page.getByRole("table", { name: "Crew" }).getByTestId(/^crew-row-/),
    ).toHaveCount(0);

    // A flight still opens; its crew is the part left out.
    await page.goto("/flights");
    await expect(page.getByText(/^\d+ flights$/)).toBeVisible();
    await page.getByRole("row").nth(1).click();
    await expect(page.getByRole("heading", { name: /^SO\d+$/ })).toBeVisible();
    await expect(page.getByText(/Your role does not include crew:read/)).toBeVisible();
    await expect(page.getByTestId("flight-crew-panel")).toHaveCount(0);
  });
});
