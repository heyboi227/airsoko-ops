import { expect, test, type Page } from "@playwright/test";
import { ACCOUNTS, DEMO_PASSWORD } from "../support/api.ts";

/**
 * The dashboard through the browser.
 *
 * What an API test cannot show: that the passengers and the load factor are on
 * the screen a controller opens first, and that nothing there is still waiting
 * to be built.
 */

async function signInAs(page: Page, email: string) {
  await page.goto("/");
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill(DEMO_PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("heading", { name: "Dashboard" })).toBeVisible();
}

test.describe("the dashboard", () => {
  test("shows the day's passengers, the load factor and the trend", async ({ page }) => {
    await signInAs(page, ACCOUNTS.opsController);

    const passengers = page.getByTestId("dashboard-passengers");
    await expect(passengers).toBeVisible();
    await expect(passengers.getByText(/^Load factor (\d+%|—)$/)).toBeVisible();
    await expect(passengers.getByText(/^Economy · /)).toBeVisible();
    await expect(passengers.getByRole("link", { name: "Flight board" })).toBeVisible();

    await expect(page.getByText("Seats sold by service date")).toBeVisible();
    await expect(
      page.getByRole("img", { name: /^Seats sold by service date: \d+ \w+ \d+%/ }),
    ).toBeVisible();

    // Every section answers now.
    await expect(page.getByText(/Phase/)).toHaveCount(0);
  });
});
