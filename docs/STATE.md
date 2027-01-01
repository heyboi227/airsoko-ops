# State

Where the build currently stands. Updated at the end of every phase, and as work lands in between.

**Phase 6 (Bookings and inventory) — in progress.** Four of its eight tasks are done, and task 5,
the bookings workspace, is next. Phase 5 and every phase before it are complete.

---

## What Phase 5 delivered

**Gate (Scenario D):** a scheduler attempts to assign a pilot without the required aircraft
rating or with an overlapping duty. The system presents a precise blocking reason and does
not silently save an invalid assignment.

**Met.** Scenario D passes at the API and in the browser, and its three `fixme` stubs have
left `pending-scenarios.api.spec.ts`.

- **Profiles, qualifications and availability.** 367 crew at two bases, each with rank, type
  ratings held against a rating code rather than an aircraft type (decision 39), recurrent
  checks shown as valid, expiring or lapsed, languages, absences, the roster from two days
  back and the duty periods it makes. Absences are periods: recording one previews the
  sectors it covers, then takes the person off each with an alert per open seat; withdrawing
  one frees the days and puts nobody back (decision 41).
- **Complement and assignments.** The complement follows the airframe: two pilots, a relief
  pilot on a wide-body, one cabin crew member per fifty seats with a minimum of two, and a
  purser from three (decision 42). Assigning and releasing go through the mutation pipeline:
  preview, acknowledgement, audit and alerts, with the flight and the person locked so two
  schedulers cannot fill one seat (decision 46). The candidate picker shows everyone who could
  hold the rank with the verdict the review would give: clear first, refused last and greyed,
  with the reason (decision 47).
- **Overlap, qualification and duty checks.** Missing or lapsed type ratings, lapsed required
  checks, absences, overlapping blocks, rank and open position block; the duty limit,
  positioning and base warn (decision 43). Duty is derived from the flights and never stored:
  report from the timetable, release from the expected arrival, periods joined by breaks
  shorter than the minimum rest, a 13-hour limit and 16 hours augmented (decision 40). Every
  person on a flight is judged again on each read, so a lapse or an overrunning delay shows
  against their name.
- **An aircraft swap checks the crew.** A pilot on the sector who is not rated on the new
  airframe blocks the swap; positions the new airframe adds are a warning (decision 44).
- **Screens.** **Crew** has a crew room (filters kept in the URL, a profile drawer with
  ratings, checks, absences, duties and roster) and an assignment board (a day's flights
  against their complement, a "short of crew only" filter, each flight's crew in a drawer).
  The flight page has a crew panel with assign and release; the live drawer shows the crew
  from the same flight record; the dashboard has a crew panel linking to the short flights.
- **Seed.** Five published days (two flown, today, two ahead), pairings that keep a crew with
  its aeroplane through a duty, and the cases the screens exist to show placed on purpose,
  including seven open seats tomorrow (decision 45). Crew assignments and absences made
  through the application are recorded seed data (decision 32).

### Verify it

Sign in as `crew@airsoko.example`. In **Crew**, search for `SO-1004` and open the profile: the
A320 rating reads **Lapsed**. Switch to **Assignment board**, step to tomorrow and tick
**Short of crew only**: seven flights are short of one seat each, and **Manage** opens one
flight's crew beside the list. Then open a flight four or more days out, flown by an A320, and
choose **Assign a captain**. Search for `SO-1201`, a captain rated on the ATR 72 only. The row
already reads "Not rated on the A320", and **Review** shows one blocking conflict, naming the
airframe and the rating held, with **Assign** disabled. Roster a clear captain on one sector and
try them on a sector whose block overlaps it: the review names the first flight, as a link.

`crew.api.spec.ts` covers Scenario D (the rating, the overlap, and nothing persisted after
either refusal, read from the flight, the person and the board), plus the assign and release
round trip, the picker's order, the board against each flight and the dashboard, an absence
from preview to withdrawal, and the permission boundary. `crew.ui.spec.ts` drives Scenario D
in the browser, the board, the crew room and a role without crew access. Two
`recorded-entries.api.spec.ts` tests pin crew assignments and absences as recorded entries.
`packages/domain/src/crew.test.ts`, `packages/domain/src/rules/crew.test.ts` and
`apps/api/src/db/seed/crew-roster.test.ts` cover the duty model, the rules and the seed's roster.

### Verification results

- `npm run verify` passed: all workspaces type-check, lint and format checks pass, 322 unit
  tests pass (247 at Phase 4), and both production builds succeed with every chunk inside its
  budget.
- `npm run test:e2e` passed: 139 acceptance tests, with the six remaining future-phase
  scenario tests (two each for Scenarios B, F and G) still skipped.
- The crew screens were checked in a browser at 1,600px: the crew room, the profile drawer, the
  board and its drawer, the picker and the refusal in the review. The production build was
  loaded too, since the crew screens' weight moved the data layer into a chunk of its own
  (decision 38).

The main additions are `packages/domain/src/crew.ts`, `packages/domain/src/rules/crew.ts`,
`packages/contracts/src/crew.ts`, `apps/api/src/crew/state.ts`,
`apps/api/src/http/routes/crew.routes.ts`, `apps/api/src/http/routes/flight-crew.routes.ts`,
`apps/api/src/db/seed/crew-roster.ts`, migration `0008_crew_rostering.sql`,
`apps/web/src/pages/CrewPage.tsx` and `apps/web/src/components/crew/`.

### Known limitations

- **Positioning is not modelled.** There is no deadhead sector to put a crew on. Seven seeded
  sectors that start away from a base carry honest positioning or base warnings (decision 45).
- **`crew:assign` is unused.** The crew scheduler holds it, but assignment is gated on
  `flight:assign_crew`, which the operations controller also holds. One of the two should go;
  until then `flight:assign_crew` is the one checked.
- **No editing of people.** Profiles, ratings and recurrent checks come from the seed; there is
  no form for them yet.
- **Crew follow the assigned airframe, not the planned type.** A flight with no aircraft has no
  complement and cannot be crewed: 16 of tomorrow's flights, because tails still end the day
  where their last sector left them (Phase 3's known simplification).
- **Cancelling a flight does not release its crew.** The panel offers the release, with no
  warning about the seat; doing it as part of cancellation is Scenario B, in Phase 7.
- **Open-seat alerts stay open when the seat is filled.** Nothing resolves alerts before
  Phase 7, so acceptance runs add open alerts. A reseed keeps them; `npm run db:reset`
  starts again from an empty database.
- **Nobody is rostered from three days out.** Those days are the scheduler's by design.
- **Withdrawing an absence puts nobody back**, by design (decision 41).
- **A reseed replaces only the seed's own crew rows.** An absence or assignment made through
  the application with recording declined survives it, unless the seed rosters the same person
  on the same flight.

The production web build's missing MapLibre worker, listed here at the end of Phase 5, has
since been fixed (see Phase 4's **Fixed since**).

---

## What Phase 4 delivered

**Gate:** selecting either a map marker or list row selects the same flight,
opens its detail drawer, and navigates to its existing control record.

**Met.** Scenario E passes at the API and in the browser.

- MapLibre 2D map with bundled land, hub and station labels, great-circle routes,
  rotating aircraft, animated received positions, pan, zoom and route fitting.
- One shared selection across the map, list and drawer. Flight and aircraft
  links open their existing records, and selection survives a page reload.
- Validated telemetry contracts, a replaceable API provider, and a deterministic
  schedule simulator. The board's summary loader supplies identity, endpoints,
  aircraft, times and delay; the simulator never writes a flight status.
- URL-backed search and status, delay, type, registration, origin, destination,
  airport, route, domestic/international and UTC-date filters.
- Authenticated polling with cancellation, request timeout, hidden-tab pause,
  reconnection, visible frame age and stale/unavailable states.
- Contextual schedule, phase, position, altitude, speed, heading, progress,
  remaining distance/time, gates and aircraft capacity in the drawer.

### Verify it

Open `/live`, search for a flight number and select the row. Its route is framed
and the marker is selected; select a marker to perform the same action in the
other direction. **Open flight** reaches `/flights/:id`; **Open aircraft** reaches
the selected airframe in Fleet. Disconnecting the API leaves the last frame
visible with its age, then reconnects when service returns.

`live.api.spec.ts` and `live.ui.spec.ts` implement Scenario E. Their temporary
flight fixtures move at any time of day without changing an existing flight.
`telemetry.test.ts` covers phase boundaries, effective times, consistency between
speed and position, stale and unavailable cases, short sectors and the dateline.

### Verification results

- `npm run verify` passed: all workspaces type-check, lint and format checks
  pass, 247 unit tests pass, and both production builds succeed.
- `npm run test:e2e` passed: 122 acceptance tests, with the nine existing
  future-phase scenarios still skipped.
- The live page was visually inspected at 1,600px and 1,100px widths. The map,
  route, selected marker, list and contextual drawer render together; narrower
  screens stack the panels without horizontal clipping.
- At the gate Vite still gave its advisory about chunks larger than 500 kB; the
  bundle has since been split (see **Fixed since**). The map is loaded on demand
  rather than included in the initial route's module.

The main additions are `packages/contracts/src/telemetry.ts`,
`packages/domain/src/telemetry.ts`, `apps/api/src/telemetry/provider.ts`,
`apps/web/src/pages/LiveOperationsPage.tsx` and `apps/web/src/components/live/`.
The existing flight loader, live routes, navigation and Fleet selection were
extended to connect them.

### Known limitations

- The simulation observes records; controllers still advance operational status.
  An overdue airborne record has no current position until its times/status are
  corrected. Selecting a date filters records and does not replay historical movement.
- Diversions cannot be simulated until a destination is confirmed. External mode
  explicitly reports unavailable positions; a real tracking adapter is not installed.
- The map caps a window at 1,000 flights and reports when it does so. Land is a bundled
  1:50m outline, with no external tiles or fonts required.

Implementation details and the polling decision are recorded in decision 35.

### Fixed since

- **Station dots sat south-east of their airports.** The dot was part of the HTML
  label, so it took the label's ten-pixel offset with it while the arcs ended at the
  true coordinate — a visible miss at every zoom, and a few hundred kilometres at
  zoom 1. Dots are a GL `circle` layer now, above the routes, and the label sits beside
  the dot rather than carrying it. Aircraft markers shrink as the view widens, and
  zoomed out the labels step back to the selected flight and its two airports, so a
  continent is legible rather than a pile of overlapping circles. Recorded in
  decision 35.
- **The recorded-entries specs went red for a whole day.** They filed their test flight
  by copying the local times off today's first Belgrade departure, and the board
  prints what is expected — actual, else estimated, else scheduled. On 2026-09-08 the
  seed handed that sector an 88-minute delay, so the copied block was 60 minutes for
  492 nm: a blocking finding, which no acknowledgement clears, and every pull request
  that UTC day failed without a line of its own changing. The sector now comes from a
  seeded pattern, whose times are the published ones whatever the clock says.
- **A clean install wrote 43,010 icon files to draw sixteen.** `@mui/icons-material`
  shipped every Material icon in all five styles, 62% of `node_modules`, to supply the
  sixteen the web app used. On a Windows machine with real-time antivirus scanning, each
  file was scanned as `npm ci` wrote it, and a clean install took twenty minutes; on
  Linux the whole install took eight seconds. The sixteen icons are now drawn in
  `apps/web/src/components/icons.tsx` with MUI's `createSvgIcon`, under the package's
  own names, so the markup and the `data-testid` values are unchanged. The package is no
  longer a dependency, and `node_modules` went from 69,173 files to 26,164. Adding an
  icon is a copy, not an install. Recorded in decision 37.
- **Coastal airports sat offshore.** The bundled land was Natural Earth's 1:110m
  outline, coarse enough at zoom 3 to 5 to leave coastal airports in the sea. It is now
  the 1:50m dataset, with 1,420 shapes and 60,669 points against 127 and 5,143, and
  1.6 MB against 224 KB. The file, `apps/web/public/map/land.geojson`, is kept byte for
  byte as published so that it can be checked against its source, which is why
  `.prettierignore` names it. The README beside it says where it came from and how to
  check it.
- **Unselected routes were too faint to read.** With **Show all routes** on, an
  unselected route was `#607e92` at 1 px and 50% opacity, a contrast of 1.8:1 against
  the land and 2.0:1 against the water. It is now `#8faab9` at 1.25 px and 70%, 3.45:1
  and 4.14:1, past the 3:1 that WCAG 1.4.11 asks of a graphic. The selected route stays
  at 7.9:1 and 2.5 px, and now sorts above the rest, because other flights between the
  same two airports share its arc.
- **Every build warned about its size, so the warning had stopped meaning anything.**
  The web app built one 1,775 kB `index` chunk, and Vite warned on every build. The
  dashboard now loads on demand with its charts, as the live page already did, and
  React, MUI's styling layer and MUI's components ship as chunks of their own. Every
  chunk is held to 500 kB except MapLibre's, a single module that cannot be divided and
  is fetched only when `/live` opens. Vite's advisory takes one limit for the whole
  build, so it is set above MapLibre, and a small plugin in `apps/web/vite.config.ts`
  warns when any other chunk passes 500 kB. Decision 38 records the reasoning and the
  sizes at the time.
- **Two acceptance specs could fail on the data rather than the code.** The fleet
  withdrawal test chose its airframe from a list that might not yet be the filtered one,
  where the first row with a flight number could be an airframe in the air. It now
  asserts that no row reads anything but "On ground" before it chooses. The two
  Scenario A tests that take a flight's aircraft away and put it back could have the
  restore refused with a 422 if the airframe had passed a maintenance limit after the
  seed ran (`MAINTENANCE_LIMIT_EXCEEDED` blocks outright), leaving the flight on the
  wrong aircraft for every test after it. Both now read the fleet once and pass over
  flights whose aircraft is past a limit, on either leg for the return-leg test.
- **A late flight made up time no aeroplane could.** The seed let every late flight
  recover 40% of its delay in the air, whatever its length. Over ten days of generated
  sectors, 864 of 8,023 were flown in under 90% of their block, one 65-minute block in
  31 minutes. It was the same fault that, on the day the recorded-entries specs went
  red, turned an 88-minute delay on the 95-minute BEG-MXP into a 60-minute flight.
  Recovery is now capped: it is the smaller of 40% of the delay and a tenth of the
  block, and a test runs five reference dates through the seed's pipeline and holds
  every expected sector to 90% of its block. The consequence is that delays now last
  longer, and more of the delay reaches the next sector. Over 20 to 29 October in the
  generator, the share of flights arriving 15 or more minutes late went from 12.4% to
  13.9% and the mean arrival delay of late flights from 22 to 29 minutes, while rotation
  delays rose by 7% and flights left without an aircraft by 14%. Phase 3's known
  simplifications used to quote 145 of 820 flights without an aircraft, counted before the
  cap; the figure there now was counted after it.
- **A flight could leave by one delay and land by another.** `assignRotations` kept the
  longer of a flight's own delay and the knock-on from its inbound, but always took the
  knock-on's departure time and blamed the rotation. Where the flight's own delay was
  the longer, the sector left by the knock-on and landed by its own: SO102 left
  35 minutes late and landed 95 late. A knock-on now moves a flight only when it is
  longer than the flight's own delay; otherwise the flight leaves when its own delay
  lets it, for its own reason. A test holds every expected sector to landing no further
  behind than it left. Rotation-attributed delays fell from 1,035 to 1,002 over 20 to
  29 October.
- **Putting an airframe back could take a return leg it never flew.** The Scenario A
  test that releases a flight's aircraft and puts it back restored with the return leg
  included, which the API assumes unless told otherwise. A release takes the return leg
  off only when one airframe flies both halves of the turn, so wherever another tail
  brought the service home, the restore also tried to take that leg from its own tail.
  On 2026-12-02 the seed handed the test SO310 BEG-MXP on YU-APB, whose return leg
  YU-ANA flies while YU-APB goes on to SO331 from MXP. The rules refused the move as
  an impossible repositioning, the flight stayed without an aircraft, and the retry
  failed the same way on the data the first attempt had left behind. Where the rules
  let such a move through, the test would have passed and left the return leg on the
  wrong tail for every test after it. The test now reads the return leg before the
  release, includes it in the restore only when the same airframe flew it, and checks
  that the leg ends on the tail it started with.
- **The production build drew an empty map.** MapLibre parses the map's data in a Web
  Worker and looks for the worker's file beside its own module. The dev server serves
  `node_modules` as they are, so the file was always there, and the dev server is all the
  acceptance tests drove. The build bundles MapLibre into a chunk and never copied the
  worker, so served from `dist`, `/live` asked for `assets/maplibre-gl-worker.mjs`, got
  `index.html` and logged "Worker failed to load". The map never finished loading: water
  and nothing else, no land, routes, stations or aircraft (the markers wait for the map),
  and "A map layer could not load" across it. It was found during Phase 5. `LiveMap.tsx`
  now imports the worker with `?url`, so the build ships the file unchanged under a hashed
  name, and gives its address to MapLibre's `setWorkerUrl()`. The build fails if the
  worker is missing or nothing refers to it, and `production-build.ui.spec.ts` opens
  `/live` from `apps/web/dist` and fails unless the map loads with nothing missing. CI's
  acceptance job now builds the web app as well as the API before the suite. Recorded in
  decision 48.

---

## What Phase 3 delivered

**Gate:** a conflicting change is refused with a precise reason, and nothing invalid is
persisted. **Met** — pinned by acceptance tests at both the API and the browser.

| Area                                                            | Status                             |
| --------------------------------------------------------------- | ---------------------------------- |
| Flight board, filterable by date, route, status, aircraft, type | Done, URL-backed filters           |
| Fleet timeline — the operating day by airframe                  | Done                               |
| Flight-control page: times, aircraft, gates, timeline, rotation | Done                               |
| Aircraft assignment through `evaluateAircraftAssignment`        | Done, Scenario A                   |
| Releasing an airframe, with the alert it raises                 | Done                               |
| Status lifecycle, and the transitions it refuses                | Done, 10 unit tests                |
| Recording and clearing a delay                                  | Done                               |
| Gates, terminals, counters and carousels                        | Done                               |
| Creating, duplicating and rescheduling a flight                 | Done                               |
| Removing a flight that never operated                           | Done, distinct from cancelling     |
| Recurring schedules: list, create, edit, delete                 | Done                               |
| Occurrence generation over an explicit window                   | Done, decision 30                  |
| Per-occurrence exceptions and the three edit scopes             | Done, Scenario C, migration `0005` |
| `GET /api/routes`, so a flight or pattern can pick a pair       | Done, read-only at the gate        |

### Verified

- 195 domain unit tests pass, up from 118, and 102 acceptance tests across the API and
  the browser; `npm run verify` exits 0. The 11 still skipped are the `fixme` scenarios
  Phases 5 to 7 build.
- Scenario A and Scenario C have left `pending-scenarios.api.spec.ts`. They are
  executable specifications now, in `flights.api.spec.ts` and `schedules.api.spec.ts`,
  with their browser halves in `flights.ui.spec.ts`.
- An unserviceable, overlapping, out-of-position, out-of-range or too-small airframe is
  refused by name, with the figure and the conflicting flight. The refusal reaches the
  screen: the Assign button stays disabled and the reason is on it.
- Releasing an airframe warns, names the sector it strands, and raises a critical alert.
  Without the acknowledgement the API returns 412 and the flight keeps its aircraft.
- Editing one occurrence of a four-week service moves that date, records which fields
  now diverge, and leaves the other three and the pattern untouched.
- "This and future" splits the season in two: the old pattern keeps its times and its
  earlier flights, a new one carries the change forward.
- A series edit leaves a hand-edited occurrence byte-identical unless overwriting is
  asked for, and says how many it is leaving before it does anything.
- A flight that has already operated is never rewritten by a plan change.
- Every instant on the wire is ISO 8601 in UTC — asserted, because it was not before.
- Recording ninety minutes on a hub departure raises two warnings, not one: the delay
  is significant, and the airframe's next sector is left with one minute on the ground
  against a thirty-five-minute minimum. Both must be acknowledged by their own code
  before the change applies. That is the cross-module check working on real data, and
  the browser test asserts the Apply button stays disabled until the last tick.
- A booking administrator reads the board and is refused all four flight mutations at
  the API, in preview mode as well as apply.

### Fixed here, from earlier phases

Two Phase 2 rules were wrong in ways only real data could show; both are decision 29.
`evaluateAircraftAssignment` compared a sector against every commitment rather than the
adjacent ones, which made every aircraft in a rotation unassignable. And instants had
been leaving the database in Postgres's wire format since Phase 0, against a contract
that says they are ISO 8601 — decision 28.

Two smaller ones: the seed's schedule upsert did not own the columns it writes, so a
season shortened by an edit survived a reseed; and `z.coerce.boolean()` read the string
`"false"` as `true` on three query filters.

### Known simplifications

- **Cancellation is not built.** Scenario B carries it to the flight's bookings and crew,
  which did not exist when this phase closed, so it stays in Phase 7 where the plan has
  always put it. Until then it is a status and nothing more. **Advance status** on the
  flight page offers it until pushback, and since Phase 6 it is refused while anyone is
  booked on the flight (decision 50), which covers every flight the seed generates. A
  flight with no bookings can still be cancelled, and keeps its aircraft and crew.
- **A route can be filed, but not withdrawn.** `POST /api/routes` opens a pair from the
  picker on the flight and schedule forms, both legs of it, and `route:write` now reaches
  operations control as well as network planning — decision 33. Removing, suspending and
  retiring one still belong with the network screens, because all three reach into the
  schedules and flights already filed on the pair. So a mistyped pair persists; the guard
  is the review before it is filed.
- **Diversion sets the status and raises an alert but does not move the destination.**
  Re-routing a flight to another airport touches the rotation, the crew and the
  passengers, which is Phase 7's cross-module work.
- **No overnight repositioning** (carried from Phase 1). Tails still end the day where
  their last sector left them, so unassigned flights accumulate across the window — 141
  of 816 when seeded on 2026-12-28. Those are genuine conflicts and feed Phase 7.

Two more simplifications stood here when the phase closed and no longer hold. The flight
page has had a crew panel since Phase 5, and it works from `policy.complement` (decision 42).
Scenario F's rule can fire: since Phase 6 it has the seats sold to count, and refuses a
change of aircraft that would leave more passengers without a seat than now (decisions 50
and 51).

---

## In progress: Phase 6 — Bookings and inventory

PNR and passenger administration; cabins and fare products; seat inventory and
assignments; capacity propagation after an aircraft change. The phase is eight tasks, and
each one that is done has a **Since Phase 5** section below.

| Task                                                                     | Status                              |
| ------------------------------------------------------------------------ | ----------------------------------- |
| 1. Inventory model and kernel                                            | Done, decision 50, migration `0009` |
| 2. Capacity propagation on an aircraft change, with Scenario F's refusal | Done, decision 51                   |
| 3. Seeded bookings                                                       | Done, decision 52, migration `0010` |
| 4. Inventory on every screen, with a read-only seat map                  | Done, decision 53                   |
| 5. Bookings workspace, with the bookings half of Scenario G              | Next                                |
| 6. Seat operations and re-accommodation                                  | Open, closes the gate               |
| 7. Cabins & Fare Products page, and amenities at fare-product scope      | Open, needs only task 1             |
| 8. Closing the phase: the documents and the full checks                  | Open                                |

The gate is Scenario F, and its refusal is claimed. The gate closes when an authorised action
can move passengers to another cabin or flight and the swap then stands: one `fixme` in
`pending-scenarios.api.spec.ts`, which task 6 claims.

## Open questions

None blocking. Phase 4 settled transport on authenticated polling and bundled
offline land. A real tile source and a real telemetry adapter remain optional.
Whether positioning (deadhead) sectors should be modelled is open; nothing in the
brief asks for it, and the rules already say where it would be needed.

---

## Since Phase 5: a wrong id is refused, and the board's filters fit

Two faults that Phase 6's task 4 found and left open.

- **A wrong id in a path is a 400.** On 27 of the 31 routes that take one it was a 500, as at
  `/api/flights/not-an-id`: the text went on to Postgres, which will not read it as a uuid. The
  flight page, the crew profile and the schedule drawer asked three times, then showed the failed
  query. `pathParam` now checks every id it reads from a path, so all 31 routes refuse a wrong one
  the same way and name the parameter. An address that does not decode, such as
  `/api/flights/%E0%A4%A`, was a 500 on all 31, and a body that is not JSON was one on every route
  that takes a body. Both are a 400 now.
- **The board's filters wrap.** They took one row from a window of 1200 px, but need about 1500 px
  for it beside the open menu. At 1366 px **Delayed** was cut off and **No aircraft** was out of
  reach. They now wrap where they run out of room, as the crew room's do, and the two switches stay
  together: two rows at 1366 px and one at 1600 px. A narrower window stacked them in seven rows;
  at 1024 px they now take two.

Three new acceptance tests: `path-ids.api.spec.ts` sends every route a wrong id, and sends an
address and a body that do not parse; `flights.ui.spec.ts` opens the board at three laptop widths.
`npm run verify` passes with 459 unit tests. The acceptance suite is 166 tests now, and the same five
are skipped as before.

**Still open.** Four small faults met on the way and not fixed:

- `/crew?selected=` with no id after it leaves the whole page blank.
- `/fleet?selected=` with an id that is not on file opens a drawer that shows placeholders for ever.
- `PATCH /api/airports/:id` puts back the default of a field it is not sent, where the field has one:
  renaming Belgrade alone sets its elevation to 0 and takes its hub flag off. The console sends every
  field, but always sends the station as active, so editing a withdrawn one there returns it to
  service, and the review does not say so.
- A body over 1 MB, or in a character set the API does not read, is still a 500.

---

## Since Phase 5: inventory on every screen

Phase 6's task 4. Every screen that shows a flight now shows how full it is, from the inventory
kernel the capacity rules read (decision 53).

- **The flight page.** The passenger panel counts each cabin: capacity, sold, available, blocked,
  checked in, standby and load factor, with a total. **Show seat map** opens a read-only map of the
  aircraft with each seat's state, and names the seats held by passengers the aircraft has no seat
  for. It never names a passenger.
- **The board and the fleet timeline.** The board has a **Load** column, with the seats behind each
  percentage and the passengers past capacity on an oversold flight. A flight with no aircraft says
  that it counts its planned type's seats.
- **The live drawer.** Passenger load, available seats, check-in and standby, with a link to the
  flight's cabins and seat map.
- **The dashboard.** The placeholder is gone. A passengers panel gives the day's expected and
  checked-in passengers, bookings, standby, and load factor overall and by cabin, with links to the
  oversold flights. A chart shows seats sold by service date, from two days back to six ahead.

`flight-inventory.api.spec.ts` holds the screens to each other: the board, the live map and the flight
page flight by flight, and the dashboard to the board's sums. It also blocks seats on one flight and
checks that no other flight of that aircraft loses any, and reads the seat map as a crew scheduler,
who cannot see bookings, to look for the name or address of anybody aboard. Browser tests read the
Load column, the cabins and their map, the drawer and the dashboard. Twelve new unit tests cover the
sums and the layout of the map. `npm run verify` passes with 459 unit tests, and the acceptance run
passes 158 with 5 skipped, the same five as before.

For a day of about 90 flights the board now answers in 71 ms (43 ms before) and the live map in
95 ms (62 ms). The dashboard takes about 200 ms (106 ms), because it counts nine days of coupons.

The seed's repeat-sale unit test takes 3 to 6 s depending on the machine, and had vitest's default
limit of 5 s. It failed on CI on 2026-12-25 for that alone, so it now has a limit of its own.

**Still open.** The seat map cannot change anything yet; blocking, assigning and moving seats are
task 6's. An oversold cabin raises no alert (decision 53).

---

## Since Phase 5: seeded bookings

Phase 6's task 3. `npm run db:seed` now sells seats on every flight it generates, along a booking
curve, so the screens that count seats have passengers to count (decision 52).

- **A curve, not a full house.** Flown days and today sell towards 80% of each cabin, and each day
  further ahead six points less, never past what the inventory kernel would sell. On 2026-12-22
  that was 28,539 bookings, 49,316 passengers, 41,336 segments, 71,273 coupons, 14,234 extras and
  2,450 service requests. Parties travel one way, out and back, or on through Belgrade.
- **The day decides the states.** Flown flights are checked in but for a few no-shows, and check-in
  follows check-in open. Some bookings are held, cancelled or on standby, and those on the
  cancelled flights start disrupted.
- **Cases to look at.** All tomorrow from Belgrade: an oversold economy cabin, Scenario F's figures,
  six passengers holding 27A to 27F on an A320, which has no row 27, an unaccompanied minor and a
  wheelchair. The seed logs a line for each. Seeded on 2026-12-22, they fell on SO326, SO312,
  SO212, SO208 and SO330 the next day.
- **Sold again on every run.** The seed's rows carry the epoch, so each `db:seed` clears them and
  sells again. A booking made through the application stays, and the sale goes round its seats.
- **The replay keeps them.** A recorded flight that is new here and replaces one with its number
  and date takes over its bookings, and seats follow a change of airframe by number. One already
  here that has moved onto another flight's number and date does not merge the two: the other goes
  as a removal takes it. A removal takes the seed's bookings with it and stops at the console's,
  and a recorded cabin keeps its seats.
- **A booked flight is not removed.** A schedule edit or delete that would remove one is refused
  with `FLIGHT_HAS_BOOKINGS`, naming the flights, dates and counts. A series edit made from a
  flight page is not refused, but removes nothing either (see below). With every seeded flight
  sold, decision 50's refusals reach all of them: none can be cancelled by a status change, or
  deleted.
- **The flight page counts them.** Its passenger panel says how many seats are sold.
- **Seed time.** A fresh seed takes 11 to 12 s, against 4.6 s before (5 to 6 s inserting and
  1.5 s building), and a reseed 13 to 14 s, 1.6 to 1.8 s of it clearing. Migration 0010 adds the
  two indexes that the clear needs.

48 unit tests over two reference dates hold every seat to one passenger and every cabin to its
aircraft, and check the other rules above. Two new acceptance tests in
`recorded-bookings.api.spec.ts` replay recorded flights, a cabin and a removal over bookings on the
private fixture, one through a reseed and one in process, the second for a moved flight.
`schedules.api.spec.ts` gains the refusal, `flights.api.spec.ts` now expects a seeded flight to have
sold seats, and Scenario A's swap tests pass with the seeded passengers aboard. `npm run verify`
passes with 447 unit tests, and the acceptance run passes 149 with 5 skipped: Scenario B's two,
Scenario F's resolution, and Scenario G's two stubs. It takes 4.1 minutes, about a minute more
than on main, mostly because each reseed in `recorded-entries.api.spec.ts` now takes 13 to 14 s.

**Still open.** There is no overbooking allowance in `policy.inventory` and no oversold alert yet,
so the seed places its oversold cabin by hand; both belong to a later task. When bookings are
recorded (task 5), the seed will have to carry their seats where a run on another day gives a
flight another tail, as the replay does for a recorded flight. A flight or series edit that makes a
booked flight positioning, cargo or ferry is not refused yet, and leaves its bookings on a flight
that takes none. One that moves a booked flight's times does not mention its passengers:
`BOOKING_AFFECTED_BY_CHANGE` is reserved for that, and nothing raises it.

This task also found two older problems that it did not fix. The first is the seeded patterns'
season, 2026-03-29 to 2026-10-24, which is stale against flights generated around today. To a
series edit of a seeded pattern every upcoming flight it reaches is out of season and so one to
remove, even when only the times change. What happens then depends on the page:

- **Schedules, Edit series.** Refused, because every one is booked, with "N flights with bookings
  would be removed": true, but it reads oddly for a retime. Moving **Valid to** past the flights in
  the same edit lets it through. With **Apply to the dated flights still to operate** switched off,
  the edit reaches no flight and changes the pattern alone.
- **A flight page, Reschedule**, with "This and future occurrences" or "The entire series". Not
  refused, and no flight changes. This path does not count bookings and never carries out a
  removal: the review says that the flights are removed, the save succeeds, and they all keep their
  old times. Only the pattern changes. "The entire series" gives it the new times. "This and future
  occurrences" moves its last day to the day before the flight, and files a new pattern that starts
  on the flight's date and ends on 2026-10-24, before it starts. A reseed leaves that new pattern in
  place.

Rolling the season with the reference date would put both pages right for the seeded patterns. The
flight page would still have to refuse or carry out the removals its review announces.

The second problem is that a recorded twin of a seeded flight makes the second `db:seed` fail on
`flight_instances_number_date_key`, because `seedNetwork` upserts flights on id only; a fix must
cover the crew roster too. No committed recorded entry has such a twin today.

---

## Since Phase 5: an aircraft change carries the seats

Phase 6's task 2. Changing a flight's airframe now takes its passengers' seats with it, and
the capacity rule judges the change against the airframe flying the sector now (decision 51).

- **A shortfall is judged against today.** A change that leaves more passengers without a
  seat than now is refused, cabin by cabin and in total, as before. One that leaves no more
  carries over a shortfall the flight already has, and is a warning under the same codes:
  "Economy: still 2 passengers more than seats". So a flight sold two past its A320 can
  take another A320, and still cannot take an A319. A flight with no airframe has nothing
  to carry over, so releasing a tail is no way round the refusal.
- **Seats move by number.** Each passenger sits in the seat with their seat number on the
  new airframe, in the cabin they booked. Whoever it has no such seat for keeps the number
  and loses the seat, and the review names them first: "27 passengers on SO9800 to
  re-seat", with the seat numbers by reason (4A to 4F are economy on an A319, which has no
  row 23) and never a name. Acknowledged, that warning stays in the alert feed as the
  re-seating alert. Blocks move the same way, or are lifted where there is no seat.
- **Releasing keeps the numbers.** Taking the airframe off clears every seat and keeps each
  passenger's number, and the blocks are lifted. The same airframe back seats everyone in
  the seat they had.
- **Both legs, one lock.** Carried onto the return leg, both legs' seats move and each leg
  names its own passengers. The assignment and the release lock the flights, then their
  passengers, before reading anything, in id order as a crew change does (decision 46).
  Each leg's audit entry records the seats kept, cleared, moved and lifted, by seat number.

Four acceptance tests in `aircraft-change-seats.api.spec.ts` prove it on the private
fixture, which can now sell within the smaller airframe from the back of each cabin, sell
past its own, and copy the return leg. Where each passenger should end up is worked out in
the test from the seat rows, not by the kernel. `npm run verify` passes with 392 unit tests,
and the acceptance run passes 146 with 5 skipped: Scenario B's two, Scenario F's
resolution, and Scenario G's two stubs.

**Still open.** Re-seating a passenger is task 6's, with the seat map's other operations.
Coupons and blocks are not recorded as seed data. Since task 3, the replay carries the seats
through a recorded aircraft change itself (decision 52). An aircraft change made in the console
runs several reads at once on its transaction's one connection, as a crew assignment does. `pg` 8
queues them and warns that 9.0 will not, so they have to run in turn before that upgrade.

---

## Since Phase 5: Scenario F's refusal is claimed

Scenario F is Phase 6's gate: an aircraft change that cuts seats below those sold is
refused, names the cabins it leaves short, and needs an explicit authorised resolution
rather than corrupting inventory. The refusal now passes at the API, in
`scenario-f-capacity-reduction.api.spec.ts`. The resolution waits for task 6.

- **The refusal names each cabin.** Offered an A319 for an A320 with 14 business and 123
  economy seats sold, the review refuses with three blocking findings: 11 passengers more
  than seats in all, business 2 short, economy 9 short. Each cabin's finding now states its
  own shortfall, names the cabin as the screens do, runs front to back, and says the
  passengers need moving to another cabin or flight. Where the new airframe has no such
  cabin at all, it says so. The picker shows the same refusal on the row before the
  airframe is chosen.
- **Nothing gets it through, and nothing changes.** Applying it anyway, with every warning
  acknowledged and the capacity codes named as if they were warnings, is refused with 422
  for the operations controller and the super administrator alike. Afterwards the flight,
  its bookings, passengers, segments, coupons and seat block are byte-identical, the flight
  page reads as before, and no audit entry or alert was written.
- **The seats are the test's own.** No screen sells one yet, so `e2e/support/bookings.ts`
  sells them: a copy of a sector the A320 flies, a month out, with 75 bookings of one to
  three passengers. Some are held and unpaid, some seated, a lap infant and a cancelled
  passenger hold no seat, and one seat is blocked by hand. On a seeded day no airframe is
  clear to take over another's sector, since each is committed or out of position, which
  would bury the capacity finding among overlap and repositioning ones; a month out
  nothing is committed near the copy. The substitute is chosen from the picker's own verdicts on the empty flight, so the
  rules have nothing against it until the seats are sold, and everything the fixture wrote
  is removed afterwards.

**Still open.** Moving passengers is the resolution (decided 14 December), and nothing can
move a passenger yet. Task 6 builds the cabin change and the rebooking and claims the last
Scenario F test. Task 2's seat remap is in (see above), so the swap that follows keeps each
passenger on the seat with their label or names who has none. The browser half of Scenario
F is task 6's as well.

---

## Since Phase 5: the inventory model and kernel

Phase 6's task 1. It settles what a sold seat is and where each booking fact is kept, and gives the
capacity rule real numbers (decision 50). Nothing was booked yet, so no screen changed.

- **Seats are counted from coupons.** A coupon is one passenger on one segment: held, confirmed,
  checked in, on standby or cancelled. Migration `0009` makes it out of the old
  `seat_assignments`. Check-in is kept on the coupon and disruption on the segment, each in that one
  place, and a booking's status is worked out from them instead of stored. Passengers gain a ticket
  number, and `flight_seat_blocks` holds the seats blocked by hand on one flight.
- **One kernel counts them.** `packages/domain/src/inventory.ts` gives each cabin's sold, available,
  blocked, checked-in and standby seats and its load factor, with the seat map and the remap that an
  aircraft change uses. The flight page and the aircraft rule, on both legs, read it through the
  loaders in `apps/api/src/bookings/state.ts`, where flight delete and the status change also count
  their bookings. So Scenario F's rule, which had run on every assignment since Phase 3 with nothing
  to count, can fire.
- **A flight with no aircraft can still have seats to sell.** It counts those of its pattern's
  planned type: in each cabin, the fewest that any active airframe of that type has. The figure is
  marked provisional. An ad-hoc flight has no planned type, so without an aircraft it has none.
- **A booked flight is neither deleted nor cancelled by a status change.** Both are refused with
  `FLIGHT_HAS_BOOKINGS`, because neither would tell the bookings anything. Cancelling one is
  Scenario B, in Phase 7.
- **Fare products.** Seven are seeded as reference data: Business Saver and Flex, Premium Economy
  Standard and Flex, and Economy Light, Standard and Flex.

`npm run verify` passed with 371 unit tests, 49 of them new, and the acceptance run was unchanged:
140 passed, with the six tests of Scenarios B, F and G skipped.

---

## Since Phase 5: the web app is built for production

Every web build since 1 September was a development build. The repository's one `.env` is read
by the API and by Vite. `.env.example` set `NODE_ENV=development` for the API, which runs as
development without it, and Vite took the line as a request for a development build. So the
bundles shipped React's development runtime and, for every component, the absolute path of its
source file on the machine that built it. `.env.example` no longer sets `NODE_ENV`, and the web
build stops, naming the fix, if Vite would build anything but production (decision 49).

**An existing checkout needs one edit: delete the `NODE_ENV=development` line from `.env`.**
Until then `npm run build`, and so `npm run verify`, stop with a message saying so. Nothing else
changes. The API, the seed and recording behave as they did, because the line only restated the
API's default.

Built for production, a first visit downloads 1,044 kB instead of 1,505 kB, and 307 kB gzipped
instead of 412 kB; decision 38 has the sizes by chunk. Every page of the production build was
opened in a browser without an error, and the 44 browser tests pass against it as they do against
the dev server. `npm run verify` passes, and the acceptance run is unchanged: 140 tests pass, with
the six tests of Scenarios B, F and G still skipped.

---

## Since Phase 3: recorded entries

Entries made through the application are seed data now (decision 32). The mutation
pipeline records every committed change as a JSON file under
`apps/api/src/db/seed/recorded/`; the seed and the API's start-up replay the directory;
the acceptance suite declines to be recorded, so its fixtures stay out of the committed
data. Migration `0006` adds the change log and its triggers. Five acceptance tests in
`recorded-entries.api.spec.ts` pin it, two of them by reseeding the database: one reads
the entry, and then its tombstone, back; the other shows a gate and a note the suite
declined to record going back on their pattern, exception marker included, while a
recorded edit keeps both and its exception. The schedule and flight upserts, the two that
own every column of a row the seed generated, read their SET block from the table
(`ownEveryColumn` in `seed/upsert.ts`) rather than from a list kept by hand, so nothing a
hand edit wrote outlives a reseed; a unit test holds that block to every column of both
tables, so a column added to the schema is owned without being listed.

---

## Since Phase 3: a route can be opened

Routes were read-only at the Phase 3 gate, which meant a service could be filed only on a
pair the seed had generated — the schedule form offered the existing pairs and no way in
(decision 33). `POST /api/routes` files one through the same pipeline as every other
write, and the picker on the flight and schedule forms carries a **New route** button
beside the field. The pair is still picked rather than typed: filing one is a second,
deliberate step with its own review.

The distance is derived from the two stations' coordinates rather than asked for, and the
block time is offered from the planned type's cruise speed through `suggestedBlockMinutes`
— which the seed's own route builder now reads too, so the thirty-minute ground allowance
lives in one place instead of three. Both legs are filed together, because a route is
directional and a service is not. `route:write` reaches operations control as well as
network planning, for the reason decision 33 gives; Scenario G's boundary is unchanged.

`evaluateSaveRoute` is 18 more unit tests: a duplicate pair, a pair to itself, a withdrawn
endpoint, a block time no aeroplane could keep, and a sector nothing in the fleet reaches —
that last one a warning, because filing a pair the fleet cannot fly is how a network plan
starts. Ten acceptance tests cover the boundary, the refusals and the write, seven at the
API and three through the browser, and migration `0007` puts routes under the change
trigger so a pair opened in the console is recorded as seed data like everything else.

---

## Since Phase 4: the return leg travels with the airframe

Re-equipping a sector used to touch one flight. An out-and-back is two sectors and one
aeroplane, so that left the ordinary case — BEG-ABZ out, ABZ-BEG home — split between two
tails, with the service flying out on the new airframe and something else expected to bring
it back. The picker now offers the return leg alongside the choice, ticked, and the airframe
is carried onto both legs when the change is applied. Releasing is the mirror image: where
one tail flies both, it comes off both, because a rotation released by halves leaves an
aeroplane booked to bring home a service it no longer takes out. Assigning from the return
leg reaches the outbound in the same way — the pairing is symmetric.

Nothing declares two flights a pair, so `loadReturnLeg` infers it: the counter-direction
sector at the turn station, nearer side first, within `rotation.returnLegWithinMinutes`
(twelve hours, so a night stop counts and tomorrow's service does not). Both legs are then
judged on their own terms by `evaluateRotationAssignment`, each holding the other as a
commitment — otherwise the check that matters most here, whether the aeroplane can turn
around in time to fly its own return, would never run at all. `AIRCRAFT_RETURN_LEG_DISPLACED`
makes taking the leg off another tail a tick rather than a discovery.

Each candidate row carries two verdicts, `preview` and `returnLegPreview`, and shows the one
matching the tick: a row advertising the verdict for a change the operator has just declined
would break decision 34's promise as surely as a stale one would. Seven more unit tests cover
the merged evaluation — the workable turn, the turn that cannot be made, what is said once and
what is said per sector, and the displaced tail — with an acceptance test at the API that
applies the whole turn and puts both legs back, and one through the browser on the offer
itself. Decision 36 records the reasoning.

---

## Since Phase 3: the picker checks every tail

Choosing an airframe used to be the first thing the rules said anything about: the picker
listed the fleet, and an operator learned whether a tail could fly the sector by reviewing
it, one at a time. Now every tail arrives checked. `GET /api/flights/:id/aircraft/candidates`
runs `evaluateAircraftAssignment` over the whole active fleet against the sector and returns
each airframe with the rules' own preview of assigning it. The picker puts the verdict on the
row — clear, the warnings that would need acknowledging, or the conflicts that refuse it, by
name — and ranks the fleet by it, with the tails already standing at the origin first.

The verdicts are read, not decided (decision 34). Review still runs the same rule inside the
transaction that would apply the change, and that evaluation is the one the confirmation
shows. Both paths draw on the same three loaders, so the chip an operator read before
choosing cannot disagree with the review that follows for any reason but time. The endpoint
is gated on `flight:assign_aircraft` rather than on reading the fleet: it returns the
evaluation of a mutation, and Scenario G refuses a booking administrator the read as it
refuses them the preview. An acceptance test pins it at the API — the whole fleet comes back
with a verdict each, the unserviceable tail is refused by name, and a tail's verdict matches
what its review reaches — Scenario G's boundary test now refuses the read alongside the four
mutations, and the browser half asserts the conflict is on the row before Review is pressed.

---

## Phase 2 — complete

**Gate:** an unavailable aircraft is not silently assignable; capacity derives from the
cabin configuration and is never stored twice. **Met.**

| Area                                                         | Status                        |
| ------------------------------------------------------------ | ----------------------------- |
| Serviceability split from operational state                  | Done, migration `0003`        |
| `deriveFleetState` — position, state, rotation, from flights | Done, pure                    |
| `evaluateAircraftAssignment`                                 | Done; reachable since Phase 3 |
| Registering an airframe with its cabins                      | Done, 20 unit tests           |
| Cabin autofill from the tails already flying the type        | Done, decision 26             |
| Retiring an airframe                                         | Done, migration `0004`        |
| Maintenance standing across calendar / hours / cycles        | Done, 96 events seeded        |
| Amenity resolution and assignment across four scopes         | Done, 22 unit tests           |
| Fleet list, aircraft profile drawer, amenities page          | Done                          |

The dashboard, the fleet page, the aircraft profile and now the flight-control page all
read `loadFleet`. There is one implementation of "where is this aircraft and what is it
doing", and one of "what is this flight" beside it in `loadFlights`.

---

## Phase 1 — complete

| Area                                                 | Status                                 |
| ---------------------------------------------------- | -------------------------------------- |
| Airport reference import from OurAirports, ISO-gated | Done, 1,396 stations                   |
| Full operational schema, 29 tables by domain         | Done, migration `0002`                 |
| Fleet: 24 aircraft, 5 types, 47 cabins, 3,559 seats  | Done                                   |
| Network: 76 routes, 106 recurring schedules          | Done                                   |
| Flights: 820 across a 9-day window, with rotations   | Done                                   |
| Dashboard on real queries                            | Done                                   |
| Station autofill from the reference                  | Done                                   |
| Live map spike                                       | Done, findings recorded, spike deleted |

The seed is deterministic given a reference date — same-day reseeds are byte-identical
by checksum. The live map spike's findings are decision 16; the spike itself was
deleted.

Every published time the seed writes sits on the five-minute grid a timetable is
written to: the departure slot is hashed onto it, `suggestedBlockMinutes` rounds the
block to it (so the route form's suggestion lands there too), and a return leg takes the
first slot after the turnaround. Estimates and actuals stay to the minute, because a
delay is as long as it is. `generate.test.ts` holds every route, schedule and dated
flight to the grid.
