import { existsSync, statSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import { ACCOUNTS, DEMO_PASSWORD } from "../support/api.ts";

/**
 * The live map works from the production web build.
 *
 * Every other browser spec drives the Vite dev server, which serves
 * `node_modules` as they are. MapLibre looks for its worker beside its own
 * module, so under the dev server the worker is always there. In the build it
 * was not: nothing copied it into `dist`, the request fell through to
 * `index.html`, and `/live` opened on an empty sea under "A map layer could not
 * load", with no land, no routes and no aircraft (decision 48).
 *
 * So this opens `/live` from `apps/web/dist`. The page keeps the address the
 * API's CORS policy trusts, but every request to that address is answered from
 * the build the way a static host answers it: the file if there is one,
 * `index.html` if there is not. Only the web server is swapped. The API is the
 * one the rest of the suite uses.
 */

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const DIST = resolve(REPO_ROOT, "apps/web/dist");
const WEB_URL = process.env.WEB_URL ?? "http://localhost:5273";

test.beforeAll(() => {
  // As for the API bundle: CI builds first, so a missing build is a failure
  // there. Locally it usually means nobody has built yet. A build from before
  // a change is checked as it stands, so rebuild after changing the web app.
  if (!existsSync(join(DIST, "index.html"))) {
    const how = "npm run build --workspace @airsoko/web";
    if (process.env.CI) throw new Error(`${DIST} is missing. CI must run \`${how}\` first.`);
    test.skip(true, `No production build to check. Run \`${how}\` to include this.`);
  }
});

test.describe("the production web build", () => {
  // A page Playwright fulfils was fetched from nowhere, so Chromium cannot see
  // that it comes from this machine. It treats it as a public site and refuses
  // it the API on localhost (Local Network Access). A real server on localhost
  // is never asked, so the test grants what that server would have had.
  test.use({ permissions: ["local-network-access"] });

  test("opens /live with MapLibre's worker from the build, and the map loads", async ({
    page,
  }) => {
    const fellBack: string[] = [];
    await page.context().route(`${WEB_URL}/**`, async (route) => {
      const { pathname } = new URL(route.request().url());
      const file = join(DIST, decodeURIComponent(pathname));
      const found = file.startsWith(DIST + sep) && existsSync(file) && statSync(file).isFile();
      if (!found) fellBack.push(pathname);
      await route.fulfill({ path: found ? file : join(DIST, "index.html") });
    });

    const problems: string[] = [];
    page.on("pageerror", (error) => problems.push(error.message));
    page.on("console", (message) => {
      // "Worker failed to load. Check that the worker URL is correct." is how
      // MapLibre reported the missing file.
      if (message.type() === "error" && /worker/i.test(message.text()))
        problems.push(message.text());
    });

    await page.goto("/live");
    await page.getByLabel("Email").fill(ACCOUNTS.opsController);
    await page.getByLabel("Password").fill(DEMO_PASSWORD);
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(
      page.getByRole("heading", { name: "Live Operations", exact: true }),
    ).toBeVisible();

    // Ready means MapLibre's `load` fired, which takes a running worker: the
    // land is parsed there. Without one the map never gets this far.
    const map = page.getByRole("region", { name: "Live flight map" });
    await expect(
      map,
      "the map never loaded; is MapLibre's worker in the build?",
    ).toHaveAttribute("data-map-ready", "true");

    // The only address answered with index.html is the page's own. Anything
    // else the page asked for, the worker included, is a file in the build.
    expect(fellBack, "requests the build had no file for").toEqual(["/live"]);

    // Station labels go on only once the map has loaded.
    await expect(map.getByText("BEG", { exact: true })).toBeVisible();
    await expect(page.getByText("A map layer could not load", { exact: false })).toHaveCount(0);
    expect(problems).toEqual([]);
  });
});
