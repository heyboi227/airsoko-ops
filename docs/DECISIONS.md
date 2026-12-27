# Decisions

Short records of choices that would otherwise have to be re-derived. Each says what was
decided, why, and — where it matters — what would justify revisiting it.

---

## 1. A new repository, not an extension of the thesis project

**Decided.** Air Soko's operations console lives in its own repository, reusing the
airline's identity but none of `airline-ticket-management-app`'s code.

The reference project is a passenger booking site with a small admin area. The domain
gap is structural rather than cosmetic: 12 booking-side tables against roughly 26
operational entities, airports with no coordinates at all, aircraft modelled as
`Narrow-body | Wide-body` rather than type-versus-airframe, two datetimes where six are
needed, and no crew, maintenance, audit, alerts or PNR container.

Its dependency state also argues against building on it. No file under `backend/src` or
`frontend/src` has changed since 12 March 2024, while 1,679 auto-merged Dependabot pull
requests dragged it to React 19.2, TypeScript 7, MUI 9 and `@types/node` 26 — still
building through `react-scripts` 5.0.1, unmaintained since 2022. Nothing ever compiled
the result; the only CI check was CodeQL.

**What did carry over:** the Air Soko brand, and the shape of its patterns —
per-domain module folders, validation at the boundary, transaction-owning services.

**What did not, despite an early assumption that it would:** the reference data. Its
`time_zone` table is 351 IANA names, a stale subset of the 418 Node's own ICU provides
and keeps current. Its `country` table is 194 names with **no ISO codes**, which cannot
key a foreign key or drive a flag. Both were re-authored from scratch.

---

## 2. PostgreSQL over MySQL or SQLite

**Decided.** Postgres 18 in Docker, accessed through Drizzle.

Instants and airport-local times are the single most reliable source of subtle bugs in
this domain, and `timestamptz` keeps them honestly separate in a way MySQL `datetime`
does not. Drizzle Kit provides migrations and a repeatable seed, which the brief asks
for. SQLite would have removed all infrastructure and was a reasonable alternative for
a portfolio piece; it lost on interval arithmetic and zone handling.

Port 5433, not 5432, so the container cannot collide with a local Postgres.

---

## 3. TypeScript 6.0, not 7.0

**Decided**, and worth revisiting.

TypeScript 7.0.2 is current, and the reference project is already pinned to it. But
`typescript-eslint@8.68.0` — the latest release, with no v9 in sight — declares
`typescript >=4.8.4 <6.1.0`. Installing TS 7 fails to resolve, and forcing it past the
peer range would leave type-aware linting either broken or unverified.

TypeScript **6.0.3** is stable, current, and inside that range. In a foundation
repository where CI runs lint as a gate, a working linter is worth more than the native
compiler's speed.

**Revisit when** typescript-eslint widens its peer range. The change is one line in the
root `package.json`.

---

## 4. Status and phase are separate axes; `delayed` is neither

**Decided.** `FlightStatus` is the operational state the airline manages
(`boarding`, `taxi_out`, `airborne`). `FlightPhase` is where the airframe physically is
(`climb`, `cruise`, `descent`). Telemetry moves phase; controllers move status.

The brief lists `delayed` among the statuses. Taken literally that is a worse model: a
flight can be boarding _and_ delayed, and one field cannot hold both without erasing
one. Delay is derived — an estimated time later than scheduled by more than
`policy.delay.thresholdMinutes`. The map legend still gives it its own visual
treatment; it just reads a computed flag.

---

## 5. Every write goes through one transactional pipeline

**Decided.** `runIntent` in `apps/api/src/pipeline/runIntent.ts`.

The brief's cross-module consistency rule and all seven acceptance scenarios are really
one requirement: a mutation must be impossible to apply without its consequences. That
cannot be enforced by discipline across twelve feature modules, so it is enforced
structurally. `apply` is the only function handed a transaction, and it is unreachable
unless the rules have already been evaluated and the decision came back "apply". Its
return type demands an audit draft, so audit cannot be forgotten.

Airports go through it too, even though a bare `UPDATE` would have been quicker. That
is the point — there is no precedent for a later, more dangerous endpoint to skip it.

---

## 6. Warnings are acknowledged by code, not by clicking through

**Decided.** A warning does not silently pass. The operator must send back the exact
rule codes they were shown, those codes are recorded on the audit entry, and each one
becomes an open alert.

A single "I understand" button would record that somebody clicked. This records what
they accepted, and leaves it visible in the alert feed after the dialog is gone.

---

## 7. The domain kernel is pure, and lint enforces it

**Decided.** `packages/domain` may not import a database driver, a framework, React, or
Node's I/O modules, and may not read the wall clock — the evaluation instant arrives as
an argument. Both rules are `no-restricted-imports` / `no-restricted-syntax` entries in
`eslint.config.js`.

The promise is that any operational rule can be tested in a millisecond with no
fixtures. A promise that is only a convention decays; this one fails the build.

---

## 8. scrypt for passwords, from the standard library

**Decided.** Not bcrypt, not argon2 — both need a native build, and on Windows that
turns clone-and-run into a toolchain hunt. scrypt is memory-hard, built into Node, and
needs nothing installed. The stored format carries its own parameters, so the cost can
be raised later without invalidating existing hashes.

---

## 9. Deterministic identifiers in the seed

**Decided.** Seeded rows derive their UUIDs from a fixed namespace plus their natural
key (RFC 4122 v5). `airportId("BEG")` is the same UUID on every machine, forever.

The brief asks for reproducible data. Random UUIDs would invalidate every bookmarked
URL and every hard-coded id in an end-to-end test on each reseed.

---

## 10. Acceptance scenarios are committed from Phase 0, marked `fixme`

**Decided.** All seven scenarios exist as Playwright specs now, each carrying the
assertion it will eventually make. Ones whose feature is unbuilt use `test.fixme`, so
they appear in every report as outstanding without painting CI red.

Removing a `fixme` is a deliberate act and is how a phase gate gets claimed. A screen
that looks finished cannot make a red spec green.

---

## 11. Dependabot stays; blind automerge does not

**Decided.** Updates are grouped, majors are never automatic, and automerge uses
`gh pr merge --auto`, which queues behind the full CI matrix — types, lint, format,
domain tests, production build, acceptance scenarios.

This is the direct lesson of decision 1. Keeping dependencies current is a good habit;
merging them without ever compiling the result is how a repository ends up two years
out of sync with its own dependency tree.

**Only the root directory is named.** `dependabot.yml` listed `/apps/*`, `/packages/*`
and `/e2e` beside `/`, on the belief that the root entry would never propose an update
to a workspace package. It does: Dependabot reads the workspaces from the root lockfile
and bumps each manifest together with it (#27, #28, #36). The extra entries opened a
second pull request per update from inside the workspace, where there is no lockfile,
so it raised the manifest's range alone and `npm ci` refused the result (#30–#33, #38,
#39). Dependabot closes those itself once the root pull request merges, which made them
look like noise rather than a fault; naming the root alone stops them at the source, and
since grouping is per directory it also folds one update across workspaces into a single
pull request.

---

## 12. Deferred dependencies

**Decided.** `maplibre-gl` and the MUI X packages are not installed yet. They arrive
with the phase that uses them — the map in Phase 1's spike, the charts with the
dashboard. A foundation repository with unused dependencies teaches the wrong habit.

---

## 13. Airport facts are sourced, not authored

**Decided.** Station names, ICAO codes, coordinates, elevations and time zones come
from a curated extract of [OurAirports](https://ourairports.com/) (public domain),
committed as `apps/api/src/db/seed/reference/airports.reference.json`. Rebuild it with
`npx tsx scripts/build-airport-reference.ts`.

The first version of the seed carried coordinates written from memory. Checked against
the source they were a median 261 m out, and Madrid was wrong by 2.5 km — which would
have propagated into every route distance, range check and map position downstream.

**Not fetched at runtime.** An airport's coordinates are stable for decades, so calling
a remote API per keystroke would buy a network dependency, a key and a rate limit in
exchange for nothing. A committed file is instant, works offline, and makes the tests
deterministic. If a live source is ever wanted it replaces `airportReference()` behind
the same shape — the same pattern the telemetry provider uses.

**Time zones are derived, then validated.** OurAirports has no zone column, so
`tz-lookup` (148 KB, offline) derives one from the coordinates. It agreed with all 36
hand-authored zones across UTC+14 to UTC−5, including a half-hour offset and the
southern hemisphere, which is why the 71 MB `geo-tz` alternative was not needed.

**Selection is curated, not exhaustive:** everywhere in Europe with scheduled service,
plus major airports worldwide — 1,396 stations out of 85,986. An airline's station
reference covers where it flies and where it might plausibly fly.

---

## 14. Country codes must be ones ISO actually assigns

**Decided.** Both the importer and the API reject any country code outside the 249
officially assigned by ISO 3166-1 alpha-2, generated into `iso3166.ts` with the count
asserted so an ICU update cannot silently move the gate.

The reason is a plain data-modelling one: the source's `iso_country` column is **not**
ISO 3166-1. It carries user-assigned codes from the `XA`–`XZ` range that ISO
deliberately leaves unstandardised, plus `ZZ` for unknown. Our schema documents that
column as ISO 3166-1, so admitting those values would make the schema's own contract
false. One general rule, applied uniformly, with everything it drops reported in the
run output for a person to see.

**The countries table is not a world list.** It holds the countries the network
touches. Serving a new one is exactly the deliberate act that adds it, so the row is
created alongside the station inside the same transaction — and the operator is told it
is coming, as a consequence on the preview.

An earlier version of this document claimed the import "forces the country table to
become complete". That was wrong, and it was the claim that manufactured the problem.
Reaching for a bulk world import is a lazy default, not a requirement.

---

## 15. No alpha-3 country column, for now

**Decided.** The `countries` table has `code` and `name` and nothing else. Migration
`0001` drops the `alpha3` column added in Phase 0.

Nothing reads it, and the 249 alpha-3 codes could not be derived from any source
available here — `Intl` does not expose them. Shipping 249 codes typed from memory
would have been unverifiable data in a column documented as authoritative. It returns
in Phase 6 if travel documents need it, sourced properly then.

---

## 16. Live map: findings from the Phase 1 spike

**Decided.** MapLibre GL is confirmed for Phase 4. The spike that proved it has been
deleted; these are its findings.

**No basemap is needed.** A style with `sources: {}` and a single background layer
renders fine. Stations, route arcs and aircraft all come from our own data, so the map
has no tile provider, no API key and no network dependency. A real basemap remains
optional, not structural.

**Great-circle arcs render correctly**, visibly bowed against a straight line, with the
antimeridian split working — `greatCirclePath` output drops straight into a GeoJSON
line source.

**Rotation must not use text.** `icon-rotate` on a symbol layer takes a compass heading
directly, but the icon has to be an _image_. Any `text-field` — a unicode aircraft
glyph, a station label, a callsign — requires font PBFs from a `glyphs` URL, which is
exactly the network dependency the offline style avoids. The spike generated its marker
to an `ImageData` at runtime instead. Phase 4 needs the same approach, plus either
bundled fonts or an HTML overlay for labels.

**Marker count is not the bottleneck.** Updating the aircraft source and rendering a
frame measured ~33 ms flat from 8 markers to 500 — that figure is the frame interval,
not the data cost, which stayed below measurement noise throughout. The live map will
be frame-bound rather than data-bound at any fleet size this airline will have.

### Two Vite configuration requirements, found the hard way

Both are in `apps/web/vite.config.ts` and both are load-bearing:

1. **`optimizeDeps.exclude` must list `maplibre-gl`.** Its renderer runs in a Web
   Worker, and Vite's dependency pre-bundler rewrites the import so the worker fails to
   load (`ERR_FAILED` on `maplibre-gl-worker.mjs`). Every GeoJSON source then sits at
   `loaded: false` for ever while the background layer paints normally — the map looks
   alive with nothing on it, and no error is raised.
2. **An anchored alias to `maplibre-gl/dist/maplibre-gl.mjs`.** With pre-bundling
   excluded, Vite resolves the bare specifier to the CJS `maplibre-gl.js`, which has no
   named exports. The alias must be a `/^maplibre-gl$/` regex, not a plain string:
   string aliases are prefix matches and would rewrite
   `maplibre-gl/dist/maplibre-gl.css` into a path inside the `.mjs` file.

Both were found under the dev server, which is how a third went unnoticed until Phase 5: a
production build has to ship the worker itself and tell MapLibre where it is (decision 48).

### A diagnostic note worth keeping

Most of the spike was spent chasing a map that rendered nothing, and two of the three
hypotheses along the way were wrong. The one that cost most: **the in-app browser pane
was hidden**, and `requestAnimationFrame` does not fire in a hidden pane. MapLibre
renders entirely through rAF, so the map never painted a frame and looked identically
broken whatever the real cause. It briefly led to blaming maplibre-gl v6 and
downgrading to v5 — a false diagnosis, since v5 failed the same way. v6 is what shipped.

The lesson for later phases: **verify anything canvas- or animation-based in Playwright,
not the preview pane.** `scripts` are cheap; a wrong diagnosis is not.

---

## 17. Serviceability and operational state are two different columns

**Decided.** `aircraft.status` is gone. What replaced it is one stored column and one
derived value that are never the same kind of fact:

- **`serviceability`** — `in_service`, `maintenance`, `stored`, `out_of_service`. What
  the airline has decided about the airframe. Stored, because nothing else implies it.
- **`operationalState`** — `airborne`, `turnaround`, `on_ground`, `unavailable`.
  What the airframe is doing. Computed from its flights on every read, never written.

The old single column mixed the two, and the seed proved why that fails: it wrote
`airborne` on aircraft with no flight assigned, so the fleet list and the flight list
disagreed and neither could be called wrong. Migration `0003` maps
`active | airborne | on_ground | turnaround` onto `in_service` and drops the rest.

Serviceability wins where they conflict: an airframe in the hangar reports
`unavailable` regardless of what any stale flight row says.

Written by hand rather than generated: drizzle-kit cannot know that `active` means
`in_service`, and needs a TTY to disambiguate an enum rename.

---

## 18. An airborne aircraft reports no airport

**Decided.** `locationIata` is `null` while an aircraft is in the air, rather than
holding its origin or its destination.

Either choice would be a small lie that a map renders as a large one — a marker parked
at Heathrow for an aircraft over the Atlantic. Null is the honest answer to "which
airport is it at", and the current flight is right there for anything that needs to know
where it is going. The fleet table shows "in flight" with a tooltip saying why.

---

## 19. Capacity is summed from the cabins and stored nowhere

**Decided.** There is no `seat_capacity` column. Every seat total in the product —
fleet list, aircraft profile, dashboard, and eventually the booking inventory — is
`SUM(aircraft_cabins.seat_count)`.

A stored total is a second copy of the layout, and the two drift the first time someone
reconfigures a cabin without touching the aircraft row. Phase 6 will need capacity to
change when an aircraft is swapped; that has to move the layout, not a number beside it.

Pinned by an acceptance test that walks the whole fleet and fails if any reported
capacity disagrees with the cabins it is made of.

---

## 20. Maintenance limits normalise before they compare

**Decided.** Checks fall due against calendar time, flight hours or cycles, whichever
arrives first. `maintenanceStanding` converts each to "fraction of its warning window
still remaining", takes the tightest, and reports which one it was as
`limitingFactor`.

Comparing raw numbers is meaningless — 40 days, 300 hours and 200 cycles are not
comparable quantities. Normalising against each limit's own warning window is, and
naming the binding limit is the part a fleet manager acts on: "hours" and "calendar"
call for different responses.

The seed deliberately places four tails near or past a limit, because a uniform hash
across the fleet left exactly one airframe with anything to show.

---

## 21. Amenity resolution: narrowest wins, and at a tie the withdrawal wins

**Decided.** Amenities attach at four levels and usually several apply at once. The
effective set is resolved by `resolveAmenities` in `packages/domain`, on two rules:

1. **Narrowest scope wins** — flight, then fare product, then cabin, then aircraft. A
   broader level states the norm; a narrower one states this case.
2. **At equal specificity, the withdrawal wins.** Two assignments at the same level are
   a data problem, but it still has to resolve to something, and the two answers are not
   equally harmful. Promising a passenger power that is not there is worse than staying
   quiet about power that is.

Because `included` can be false, a narrower level can remove what a broader one grants.
That is the mechanism, not a workaround: an aircraft fitted with Wi-Fi that is
unserviceable today is a flight-level exclusion, not an edit to the airframe record.

Silence is not exclusion. An amenity nothing mentions is absent from the resolved set
rather than present-and-false, so "we do not offer this" and "nobody has said" stay
distinguishable.

The resolved result carries `overridden` — every assignment that applied and lost. An
operator asking why a cabin shows no Wi-Fi reads the answer instead of inferring it.

---

## 22. Registering an aircraft asks for the layout, never the seat count

**Decided.** The registration form has no capacity field. Each cabin is described
by its rows and its seat letters, and the total is computed and shown live as they
are typed.

Asking for a total would be asking the operator to state something the form can
already work out, and to be wrong about it — a form that can disagree with itself
before the record reaches the database. This is decision 19 applied one level
earlier: capacity is summed from the layout everywhere, including at the moment
the layout is first written.

The layout is one field per cabin, written the way an airline writes it:
`ABC-DEF`, `AC-DF`, `A-CD-F`, with the dashes marking aisles. That single input
gives three facts — which letters exist, which seats are windows (first and last),
and which are on an aisle (either side of a dash). Only the letters are stored on
the cabin row; aisle positions land on the individual seats, which is the only
place anything reads them.

Cabins and their seats are written in the same transaction as the airframe. A tail
that existed for even a moment with no cabins would be an aircraft with no seats.

---

## 23. Retiring an aircraft, and why its marks come back

**Decided.** `POST /api/aircraft/:id/retire` sets `active = false`. The `active`
column has existed since the schema was written and `loadFleet` has always
respected it; nothing set it until registration existed.

It is not the same as `out_of_service`. That is still the airline's aircraft, on
the books, temporarily unusable. Retired means it has left the fleet — sold,
returned to the lessor, scrapped — and it stops appearing anywhere. Blocking
rather than warning where flights are concerned: withdrawing a tail into
maintenance leaves sectors an operator can then solve, but retiring removes the
airframe from the very pickers they would solve them with.

The record is kept rather than deleted. Flights it flew still reference it, and an
audit trail pointing at a row that no longer exists is not a trail.

**Migration 0004 makes the registration index partial** — unique only `WHERE
active`. Registrations are recycled: an airframe leaves the fleet and its marks go
back to the register, sometimes onto a different aircraft within months. A unique
index across all rows made a retired tail's number permanently unusable, which is
not how the register works.

Identity is unaffected, and that is what makes this safe: audit entries and every
foreign key reference the aircraft's id. The registration is a label on the row,
not the row's name. Reusing marks raises a warning naming the retired airframe,
because a search on the registration will return both.

Serial numbers work the other way and are checked across retired airframes too.
Manufacturer serials are never reused.

---

## 24. Amenity assignments are editable at aircraft and cabin scope only

**Decided.** Assignments can be created and removed at aircraft and cabin level
now. Fare-product scope waits for Phase 6, when fare products exist to attach to,
and flight scope for Phase 3.

**Flight scope arrived in Phase 3, as promised.** It is made on the flight's own
page rather than from the amenities catalogue: an exclusion for one dated sector
is a decision an operator takes while looking at that sector, and offering "pick
a flight" from the catalogue would be a picker over eight hundred rows to reach a
screen they came from. Fare-product scope is still deferred, and the UI still
says so.

An earlier note in `docs/STATE.md` deferred all four to Phase 6 on the grounds
that assignments "need fare products". That was true of one scope out of four and
wrong about the rest — the correction is recorded here rather than quietly fixed,
because the reasoning is the part worth not repeating.

Both remaining scopes are modelled and both resolve correctly today. What is
missing is the thing to point at, and the UI says so instead of offering controls
that would open empty lists.

Two warnings carry the interesting half of the model, and both exist because the
tie-break in decision 21 is not symmetric:

- **Adding a withdrawal beside a grant** wins, silently, and changes what a
  passenger is told. Stated before it happens, with the cabins counted.
- **Adding a grant beside a withdrawal** does _not_ win, and changes nothing. The
  warning says so and points at removing the withdrawal instead. This is the one
  an operator is most likely to get wrong.

A third warning fires when a withdrawal has nothing to withhold. The effect is
computed by resolving before and after rather than described again in prose —
cheaper to be exact than to keep two descriptions of one rule in step.

One subtlety the tests caught: "absent" and "withheld" are different facts, which
`resolveAmenities` keeps apart deliberately, but they are the same _offer_. The
change count compares offers, so adding a withdrawal over silence correctly counts
as changing nothing.

---

## 25. Niš is the second base; Tivat is an ordinary station

**Decided.** The Serbian airports carry the network's own links. `YU-ALC`
_Jasenica_ is based at INI rather than TIV, the seasonal programme originates
from Niš instead of the coast, and Tivat keeps only the service flown to it.

What the old arrangement was for is worth keeping. TIV was the single place in
the seed where an aircraft did not start its day at the hub, which is the case
`assignRotations` exists to handle: it seeds each tail at its base and will not
move one that is standing somewhere else — nothing teleports. Deleting the
coastal base would have left that path in the code with nothing exercising it.
Moving the base keeps the case and puts it on a Serbian airport, which was the
point of the change.

INI is marked `isHub` rather than `isFocusCity`, because the flag means what it
says: a focus city is served heavily _without_ basing aircraft there, and
Jasenica lives at Niš. Belgrade is still the hub in the sense that matters —
23 of the 24 tails, and every sector but three. The analytics dashboard orders
bases by traffic and reports on the first, so BEG remains the operating day it
narrates, and both airports are Europe/Belgrade in any case. TIV had been
carrying `isFocusCity` while basing an aircraft, which is the same contradiction
from the other side; it now carries neither flag.

The three Niš sectors are VIE, ZAG and TIV — 362, 287 and 149 nm against the
742 nm planning limit for an ATR 72-600 (825 nm published, 90% usable). Tivat
therefore stays on the network, reached from Niš rather than basing anything.

No BEG–INI sector exists, and that is deliberate: 206 km is a drive. Belgrade–
Kraljevo is 170 km, which is why KVO stays a station with no scheduled service
rather than being given a domestic hop to justify its presence. The Serbian
links point outward, not at each other.

---

## 26. The registration form fills its cabins from the fleet, not from a reference

**Decided.** Choosing an aircraft type on the registration form asks
`GET /api/aircraft/types/:id/configurations` how the airframes of that type already
on file are fitted, and puts the answer in the cabin fields. A base comes with it.

This is the station autofill (decision 13) applied to the fleet, and the difference
between the two is the whole point. An airport's coordinates are a fact about the
world that someone else has already recorded, so they come from a committed
reference file. A cabin is not a fact about the world: it is the airline's own
decision, and the fleet on file is the only place it is written down. There is no
reference to consult, and authoring one would be inventing data — the mistake
decision 13 exists to name. So the fleet is asked about itself.

It is worth doing because a new tail of an existing type is fitted like its
siblings almost every time. Typing out the rows, letters and pitch of two or three
cabins that are already recorded on nine other airframes is not careful work; it is
the transcription step where a digit goes missing.

**Retired airframes are excluded**, matching `AIRCRAFT_CAPACITY_DIFFERS_FROM_FLEET`:
a layout that has left the fleet is not the one to copy.

**The layout string is reconstructed, not stored.** Decision 22 keeps the seat
letters on the cabin and the aisle positions on the individual seats, so offering a
cabin back means putting `ABC-DEF` together again from both. `parseCabinLayout` and
`formatCabinLayout` are inverses and live in the kernel beside each other, tested
together. Every configuration the fleet flies round-trips exactly. One shape does
not: a cabin where every seat touches an aisle — 1-2-1 business, `A-CD-F` — returns
as `A-C-D-F`, because the stored facts cannot tell the two apart. Same letters, same
windows, same seats on an aisle; only the notation differs, and it re-parses to what
it came from. That is stated in the kernel and pinned by a test rather than left to
be discovered.

**Seat counts in the suggestion are computed from the layout being offered**, not
read from `aircraft_cabins.seat_count`. Decision 19 one level further out: the
number shown must be summed from the cabins printed beside it, or the form could
display a total that disagrees with the layout it is displaying.

**Nothing is imposed, and a hand edit ends the arrangement.** The consent model is
the station form's, unchanged: an untouched field is a suggestion and a later lookup
may replace it; a field the operator has typed in is theirs and nothing overwrites
it. Editing any cabin drops the fleet claim, and correcting the type afterwards does
not take the edit back — the offer moves to a button instead. Sub-fleets that fly
more than one layout offer each of them, labelled with the tails that carry it.

Where the suggestion is weaker, it says so rather than implying unanimity. The base
is reported with how many of the sub-fleet share it: three of the four ATRs sit at
Belgrade and one at Niš, and the form says exactly that.

None of this is a write path. The same Zod schema and the same kernel rules run on
save, `AIRCRAFT_CAPACITY_DIFFERS_FROM_FLEET` still fires on a genuine one-off, and
the audit entry records what the operator submitted — never what the fleet suggested.

---

## 27. An occurrence's exception is recorded by field, and "this and future" splits the season

**Decided.** `flight_instances.overridden_fields` is a `text[]` of the fields a dated
flight now carries independently of the pattern that produced it. Migration `0005`.

Scenario C asks for an edit to reach "this occurrence, this and future occurrences, or
the entire series", and for the narrow edit not to be undone by a later broad one. That
needs the flight to remember _what_ diverged, not merely that something did. A single
`is_exception` flag would freeze a flight the first time anyone touched anything about
it: a series retiming would then skip an occurrence whose only difference was a gate.
Storing the field names lets a time change reach a gate exception and leave a time
exception alone, which is what an operator means by both.

**"This and future" splits the pattern rather than rewriting it.** The occurrences
already produced came from a schedule that really did say 07:45; editing that row in
place would leave the record disagreeing with the flights it generated. So the old
pattern's season is shortened to the day before the split, a new pattern carries the new
times from that date, and the occurrences in scope are re-pointed at it. Two rows is
also what a real timetable looks like after a mid-season change.

**One planner, two callers.** `planSeriesEdit` decides what an edit reaches, and both
the flight-level "this and future" and the pattern-level edit go through it. The rule
that history is never rewritten, that exceptions survive, and that anything out of scope
is untouched is therefore written once.

---

## 28. Instants leave the database as ISO 8601, and the conversion belongs to the column

**Decided.** `instant` in `apps/api/src/db/schema/common.ts` is a drizzle `customType`
whose `fromDriver` normalises Postgres's wire format to ISO 8601 in UTC.

`primitives.ts` has said since Phase 0 that "instants are ISO 8601 with an explicit
offset, always serialised in UTC". They were not. Postgres sends
`2026-09-01 03:30:00+00` -- a space where ISO has a `T`, and a two-digit offset -- and
every response since Phase 0 carried that string through untouched. V8 parses it by
leniency, which is why nothing caught it; `instantSchema` does not, and neither do other
engines. Phase 3 made it unmissable, because a flight is six timestamps and one of them
computed in the API came back ISO while the same field read from a row did not.

**It cannot be fixed with `pg.types.setTypeParser`.** Drizzle overrides the driver's
parsers per query to guarantee its own string mode, so a parser registered on the pool
never runs. Two such calls sat in `db/client.ts` from Phase 0 and did nothing at all.
The conversion has to be on the column, which is also the right place: every table gets
it, and a value that has been through the database is now byte-identical to one just
computed by the kernel.

One aggregate escapes it -- `min(scheduled_departure)` in the schedule list is an
expression rather than a column -- and is formatted in SQL instead, with a note saying
why.

---

## 29. Two Phase 2 rules were wrong in ways only Phase 3 could show

**Recorded, because the pattern is worth not repeating.** Both were unit-tested, both
were correct against every fixture they had, and both failed the moment real data ran
through them.

**Repositioning was checked against every commitment, not the adjacent ones.**
`evaluateAircraftAssignment` compared the sector to each of the airframe's other flights
pairwise, so a tail flying an ordinary day raised "cannot be in two places" against its
own sectors eighteen hours away. The consequence was total: no aircraft in a rotation
could be assigned to anything, which is to say Scenario A was impossible. Only the last
flight before and the first flight after decide where the aeroplane is; everything else
is downstream of those two. Overlap detection still runs across all of them, because an
overlap anywhere is an overlap.

Phase 2 could not have caught it. Its tests pass one or two commitments, which is what a
hand-written fixture looks like; the failure needs a tail with five sectors, which is
what a seeded operating day looks like.

**A retimed flight kept a delay measured against the old timetable.** Moving a
schedule left `estimated_departure` where it was, so a flight retimed from 05:30 to
07:00 reported an estimate of 06:26 -- earlier than its own scheduled time, which is not
"early", it is a stale number. `shiftEstimates` carries the delay onto the new times
instead: same minutes late, against the new schedule. The delay is a fact about the
operation and survives a plan change; the instant it was expressed against does not.

---

## 30. Which dates exist is a decision, not a side effect

**Decided.** Filing the dated occurrences of a pattern is its own endpoint,
`POST /api/schedules/:id/generate`, with an explicit window.

A season runs from March to October while an operations board holds a week of it. An
edit that also materialised every unfilled date would answer a question nobody asked --
with two hundred flights. So `planSeriesEdit` takes `createMissing`, a retiming passes
`false`, and a pattern edit that widens the operating days fills only inside the span of
occurrences already on file: adding Saturday puts Saturdays beside the days that are
already there.

The same reasoning gives schedules a delete. Filing a pattern with no way to remove one
is the trap decision 23 names for aircraft registrations -- a mistyped flight number
would otherwise be permanent. It is refused once anything the pattern produced has
operated, because the timetable a flown sector came from is a fact about that sector.

---

## 31. A curfew is a policy threshold, not airport data

**Decided.** `policy.curfew` holds one demonstration quiet period, applied to
outstations, and `SCHEDULE_AIRPORT_RESTRICTION` warns when a movement falls inside it.

The code had existed since Phase 0 with nothing behind it. Real curfews are per-airport
and legally defined, and none of them is in the OurAirports extract -- authoring a column
of them would be inventing data that ought to be sourced, which decision 13 exists to
prevent. A single threshold in the policy, disclaimed like every other number there, is
the honest version: it makes the rule fire, it is configurable for demonstration, and it
claims no authority the system does not have. That is also why it warns rather than
blocks.

---

## 32. Entries made through the application are seed data too

**Decided.** Every entry that goes through the mutation pipeline is also written to
`apps/api/src/db/seed/recorded/`, one JSON file per entity, and the seed replays that
directory after its own fixtures. The API replays it as it starts, too. Commit the files
and a second machine ends up with the same rows.

The seed owns its fixtures and nothing else (decision 9), which is the right contract for
a fixture and no help to somebody working on two machines: a flight filed on one is
simply absent on the other. Recording is the missing half -- the seed replays what an
operator made, on top of what it generated.

**State, not intent.** A file holds the row as it stands after the change, with the
children that only make sense beside it: a cabin's seats, a flight's timeline. Replaying
the intent would run the rules again on another day and refuse a retiming that was fine
when it was made; replaying the row is an upsert, and it takes over its natural key -- a
recorded flight number on a date replaces one the other machine's seed generated under
its own id. A removal is a tombstone, because the seed would otherwise put a seeded row
straight back.

**By construction, not by convention.** A trigger (migration `0006`) logs which rows a
transaction touched, and the recorder reads the current state of each back through the
schema after the commit. A route that changes five tables records five tables without
knowing the recorder exists, the same way `apply` cannot forget the audit entry. The
trigger writes nothing unless the transaction set `airsoko.record_changes`, which only
`runIntent` does: the seed, a migration, a psql session and an end-to-end test leave no
trace. Change rows are cleared only once their files are written, and the API drains
whatever is left when it starts, so a process that dies between commit and file loses
nothing.

**What does not sync.** The audit trail and the alert feed are records of what happened
on the machine it happened on, and the seed produces its own; they stay local. Recording
is on in development only, off with `SEED_RECORDING=off`, and a request can decline with
`x-airsoko-recording: off`, which the acceptance suite sends on everything so its
fixtures never reach the committed data. Two machines editing the same entry meet as a
merge conflict on one file, which is the right place to meet.

---

## 33. A route can be opened, and the pair is filed both ways

**Decided.** `POST /api/routes` files a pair through the mutation pipeline, and the route
picker on the flight and schedule forms has a **New route** button beside it. Routes were
read-only through Phase 3 on the grounds that a pair is a network-planning decision rather
than something a controller edits between flights (see the Phase 3 simplifications). That
reasoning was right about _who_ and wrong about _whether_: with no way to file one, a
service could be filed only on a pair the seed had generated, so the console could not
open a destination at all.

**A route is still picked, never typed.** The pair, its distance and its planned block are
facts a flight form has no business inventing, so filing one is a second, deliberate step
with its own review and its own permission -- not two free-text codes on the schedule form.

**The distance is derived; the block time is asked for.** The great-circle distance between
two stations already on file is a fact about the world, so the endpoint computes it with
the kernel's own `distanceNm` and the form only says what it will be. Decision 13, applied
to the one number a route adds. How long the airline allows for the sector is its own
decision, so the block _is_ an input -- offered from the planned type's cruise speed
(`suggestedBlockMinutes`, now shared with the seed's route builder, which had its own copy
of the thirty-minute ground allowance) and the operator's the moment they touch it.

**Both legs, one act.** A route is directional -- BEG-VIE and VIE-BEG are two rows, because
the block, the equipment and the season belong to a leg. A service is not: an airline that
starts flying BEG-TGD starts flying TGD-BEG, which is why the seed's own builder makes both.
So the return leg is filed alongside by default, inherits the same figures, is named as a
consequence on the review, and is skipped when it is already on file. The alternative was a
warning on every first leg ever filed, which is noise rather than a rule.

**`route:write` now reaches operations control**, alongside network planning. A role trusted
to publish the timetable on a pair cannot coherently be refused the pair, and the charters
and positioning legs this console files go to stations the network plan never planned for.
Scenario G's boundary is untouched: a booking administrator is refused, in preview mode as
much as on apply.

**What is not built.** Removing, suspending or retiring a route -- all three reach into the
schedules and flights already filed on the pair, which is the network screens' work. So a
mistyped pair persists, and the guard against one is the review before it is filed: the
stations, the distance, the block and the return leg, with the rules' own findings under
them. Two of those rules exist for exactly this: `ROUTE_PAIR_IN_USE` refuses a duplicate by
name, and `ROUTE_BLOCK_IMPLAUSIBLE` refuses a block time no aeroplane could keep. The reach
check warns rather than refuses, because filing a pair the current fleet cannot fly is how a
network plan starts.

---

## 34. A read may run a rule; only the pipeline may act on one

**Decided.** `GET /api/flights/:id/aircraft/candidates` evaluates every active airframe
against a sector with `evaluateAircraftAssignment` and returns each one's findings, outside
`runIntent`. It is the first endpoint to run a kernel rule without the mutation pipeline,
and the line it draws is worth writing down.

The pipeline's guarantee is about writes: nothing lands unless the rules were evaluated
against the state inside the same transaction, and the audit, the alerts and the change
commit together or not at all. Evaluation itself is pure — decision 7 — and asking what the
rules would find is a read like any other. Routing it through the pipeline would have meant
twenty-five preview transactions to open one picker, each arming the seed recorder for
nothing.

**What the read is not.** It decides nothing. The verdicts are a snapshot of the operation
when the picker opened; choosing a tail runs the same rule again inside the transaction that
would apply the change, and that evaluation is the one the confirmation shows and the write
agrees with. A picker that let a "clear" chip stand in for the review would be exactly the
client-side guess the dialog was written not to make.

**Same rule, same rows.** The facts both paths read — the airframe in the shape the rule
takes, its commitments either side of the sector, the hangar time that touches it — come from
three loaders that take a list of airframes, and the review passes a list of one. Two queries
whether one tail is asked about or the fleet, and no second implementation of "what is this
aircraft already doing" to drift from the first.

**Gated on the mutation's permission.** What comes back is the evaluation of an assignment,
so the endpoint requires `flight:assign_aircraft` rather than `aircraft:read`. Scenario G
holds that a role refused a change is refused its preview; a read that returned the same
preview for every tail at once would have been a way round that.

---

## 35. Telemetry observes flights; it does not operate them

**Decided.** Phase 4 returns a `LiveSnapshot`: each item contains the shared
`FlightSummary` and a separate `TelemetryFix`, keyed by the same flight id.
`loadLiveFlights` reuses the board's joins, seat derivation and summary mapper.
The provider receives those records and supplies observations. The browser
validates the contract and only interpolates between received positions.

**Managed polling fits the existing authentication.** Every frame uses the API
client's bearer header and rechecks permissions. Polls are cancellable, bounded
by a request timeout, paused in hidden tabs, and refreshed on focus or reconnect.
Failures retry at five-second intervals; the last frame remains visible with its
age and a stale banner. `TELEMETRY_TICK_MS` controls the normal cadence. This
replaces the provisional SSE plan without adding a second authentication path.

**The simulation never writes.** Effective departure and arrival drive a
great-circle position, heading, speed, altitude profile and physical phase.
Normal sectors use the timeline's twelve-minute taxi out and eight-minute taxi
in, scaled for exceptionally short blocks. A controller's stored status stays
unchanged. On-stand statuses stay at the origin. Overdue or premature departed
records have a stale position, and unassigned, cancelled or diverted flights
have no simulated position. A diversion needs a confirmed destination or a real
observation; no track to its old destination is presented as live telemetry.

**A selected date is a roster window, not historical playback.** The default
window covers the last hour through the next two hours; an explicit date covers
that UTC day. The API uses effective-time interval overlap, so overnight sectors
are included. It returns at most 1,000 records and reports truncation. Filters
and selection are URL-backed; ended flights are hidden by default. A flight
whose status changes can leave the map while its updated record remains open.

**Offline geography is bundled.** The map includes Natural Earth's public-domain
1:110m land layer, documented under `apps/web/public/map/`. Airport labels and
aircraft are HTML overlays, so no font service is required. An optional raster
template can be placed above the land. Explicit inline positioning keeps the
MapLibre container out of normal flow: its unlayered CSS otherwise overrides
MUI's layered positioning and collapses the map to zero height.

**What is drawn in GL and what is HTML follows one rule.** Anything that has to sit
on a coordinate — a route arc, a station dot — is a GL layer, projected by the same
renderer at every zoom. Anything that only has to sit _beside_ a coordinate — an
airport code, an aircraft marker's caption — is HTML, because text needs glyphs the
offline style does not have (decision 16). The first cut broke the rule: the station
dot was a pseudo-element on the HTML label, so it inherited the label's offset and sat a
fixed ten screen pixels south-east of the coordinate its arcs ended at. Zoomed in that
is a hair; at zoom 1 it is a few hundred kilometres, and every route visibly missed its
airport. The dot is now a `circle` layer above the routes, and the label is anchored
clear of it. HTML markers also keep their pixel size while the map scales, so the
aircraft marker shrinks from 34px to 22px as the view widens, and below zoom 2.5 the
labels step back to the selected flight and its two airports — hubs included, because
the two bases are 130 km apart, which at zoom 1 is one label's width.

**External mode is explicit about absence.** `TELEMETRY_PROVIDER=external`
returns unavailable telemetry until an adapter is installed. It never silently
substitutes simulation. Crew and booking details remain in their delivery phases.

---

## 36. An out-and-back is one aeroplane, so the return leg travels with it

**Decided.** Assigning an airframe to a sector offers the return leg alongside it, ticked,
and carries the same tail onto both legs when it is applied. `includeReturnLeg` on
`POST /api/flights/:id/aircraft` is the operator's word on it, defaulting to true; the
release path is the mirror image and takes the return leg off with it when the same tail
flies both. This is decision 33's reasoning one level down: a route is directional and a
service is not, and an _aeroplane_ is not either. Re-equipping the outbound alone is how a
rotation ends up split between two tails, with one aeroplane flying the service out and
something else expected to bring it home.

**The pair is inferred, not declared.** Nothing in the timetable says two flights are a
pair, and adding a column that said so would be a fact to maintain and a fact that could be
wrong. What makes BEG-ABZ and ABZ-BEG one turn is that the second departs the station the
first arrives at, back where the first started, with a gap an aeroplane could spend on the
ground -- so `loadReturnLeg` looks for exactly that. Both directions in time, because the
pairing is symmetric: the outbound's return leg follows it, and a return's own counterpart
precedes it, which is what makes the offer work from either half. Where a tail flies the
pair twice in a day the nearer turn wins, and `rotation.returnLegWithinMinutes` is the outer
bound -- twelve hours, wide enough for a night stop, short enough that tomorrow's service on
the same pair is a different rotation rather than this one's return leg.

**Both legs are judged, and each leg has the other as a commitment.** The return leg is not
assumed to inherit the outbound's verdict: it has its own timing, its own turnaround either
side and its own hangar time to miss. `evaluateRotationAssignment` evaluates each sector and
merges the two, and the API hands each leg the _other_ as an existing commitment -- neither
is a commitment of this airframe in any table yet, that being what is under decision, so
without it the check that matters most here, whether the aeroplane can turn around in time
to fly its own return, would never run. A finding the two legs word identically, such as a
check coming due, is said once. A finding that names its sector is said about each: those are
two statements about two flights, and an operator reading that the outbound is refused should
not have to assume the return leg was refused too. The picker's rows show one line per
distinct title, because a row has room for a line and not for a detail.

**Two verdicts per tail, because the operator has two choices.** `GET
/api/flights/:id/aircraft/candidates` returns `preview` for the sector alone and
`returnLegPreview` for both legs, and the picker shows whichever matches the tick. A row
advertising the verdict for a change the operator has just declined would break the promise
decision 34 makes -- that what the row says and what the review says cannot disagree.
`returnLegPreview` is null where the offer carries nothing: no return leg, or a tail that
already flies it.

**Taking the return leg off another airframe is acknowledged, not discovered.**
`AIRCRAFT_RETURN_LEG_DISPLACED` is a warning naming the tail that comes off, so a second
aeroplane's day changing is a tick rather than a surprise. It is a warning and not a block
because it is an ordinary thing to want. No alert is raised: the return leg _gains_ an
airframe, and the tail that came off it simply has a free slot. The picker leaves the offer
ticked in that case rather than guessing, since the warning already forces the decision into
the open.

**The tail already on the sector is still reviewable.** "Already operates this flight" used
to be a flat conflict. It is now only a conflict when there is nothing left to do -- with the
return leg short of the same airframe, assigning it again is a real change, and refusing it
would leave the operator's most likely correction unreachable. Only the legs that actually
change are written and audited.

**What is not built.** The offer reaches one return leg, not a whole day's rotation: a tail
flying four sectors out and four back is re-equipped one turn at a time. Chaining the lot
would need a rotation the operator could see and confirm as a unit, which is a screen rather
than a checkbox, and every leg of it is a sector the rules must judge separately anyway.
Crew stay where they are: an airframe swap that should move a rated crew with it is Phase 5's
question, and answering half of it here would be worse than leaving it whole.

---

## 37. The web app draws its own sixteen icons

**Decided.** The Material icons the web app uses are drawn in
`apps/web/src/components/icons.tsx` with MUI's `createSvgIcon`, and `@mui/icons-material` is
no longer a dependency.

That package ships every Material icon in all five styles: 43,010 files, 62% of
`node_modules`, to supply sixteen. On Linux the whole install took eight seconds, so the cost
never showed. On a Windows machine with real-time antivirus scanning every file is scanned as
`npm ci` writes it, and a clean install there took twenty minutes -- most of what it had to
write was this one package.

**Same names, same markup.** Each icon keeps the name the package gives it, so it renders the
same `<svg>` with the same `data-testid` (`AddIcon`, `CloseIcon` and so on), and nothing that
selects on them can tell the difference. The path data is copied unchanged from
`@mui/icons-material` 9.5.0, which redistributes Google's Material Icons under the Apache
License 2.0.

**Adding an icon is a copy, not an install.** Take the `d` attribute from the icon's module in
`@mui/icons-material` -- unpkg serves it without installing anything -- and give it its own
`createSvgIcon` call under the same name. Installing the package again for a seventeenth icon
would bring all 43,010 files back.

---

## 38. The web bundle is split by weight, and MapLibre is the one exception

**Decided.** Pages that bring a heavy library of their own load on demand: the live map
(MapLibre) and the dashboard (MUI X charts). The vendor code every page needs ships in chunks
of its own -- React, MUI's styling layer and MUI's components -- and every chunk the build
writes is held to 500 kB, except MapLibre's.

The web app used to build one 1,775 kB `index` chunk beside the lazily loaded live page, and
Vite warned about both on every build, so the warning had stopped meaning anything. Now React
(431 kB), MUI's components (413 kB) and its styling layer (147 kB) sit beside a 444 kB
`index`, and the dashboard's charts (338 kB) arrive when the dashboard opens. The sign-in page
and every other page load 1,437 kB instead of 1,775 kB, 398 kB gzipped instead of 500 kB.
Opening the dashboard brings the total back to what it was, in pieces the browser fetches in
parallel and caches separately.

**MapLibre is the exception, and the only one.** It is a single module of about 1,070 kB that
cannot be divided, and it is fetched only when `/live` opens. Vite's chunk-size advisory takes
one limit for the whole build, so that limit is set above MapLibre, and a small plugin in
`apps/web/vite.config.ts` warns when any other chunk passes 500 kB. A chunk over the budget is
a question to answer -- split it, load it later or drop the dependency -- not a limit to
raise.

**The other pages stay where they are.** They share MUI and the app's own components; loading
each on demand would put a wait in front of every first visit to save about 100 kB of page
code.

**Phase 5 added a fourth vendor group.** By the end of Phase 5 `index` had grown from 444 kB
to 510 kB, past the budget; about 45 kB of the growth was the crew screens. The largest single
thing in the chunk was zod, at 90 kB. The answer taken was the one this decision already gives for vendor
code: zod, TanStack Query and React Router -- the data layer every page reads through, and code
that changes far less often than the pages -- now ship as a `data` chunk of 167 kB, and `index`
is 343 kB. The total a first visit downloads is unchanged at 1,505 kB; what changed is that a
release of the app no longer invalidates the data layer in the browser's cache. Loading the crew
page on demand was the other way under the budget, and it was not taken: the page brings no
library of its own, which is this decision's test for a page that waits.

**Every size above was measured on a development build** (decision 49): until December the shared
`.env` made every web build one. Built for production, React is 218 kB, MUI's components 328 kB,
its styling layer 102 kB, `data` 166 kB and `index` 230 kB, and the dashboard's chunk 311 kB. A
first visit downloads 1,044 kB, 307 kB gzipped, and every chunk but MapLibre's is inside the
budget with room. `index` and `data` together would now come to 396 kB, so the budget no longer
needs them apart; the split stays for the caching reason given above.

---

## 39. A type rating is a licence endorsement, not an aircraft type

**Decided.** Each aircraft type names the rating that flies it (`aircraft_types.type_rating`),
and a pilot's ratings are held against that code (`crew_type_ratings.type_rating`), not
against an aircraft type. The A319, A320, A320neo, A321 and A321neo are flown on the A320
rating; the ATR 72-500 and -600 on the ATR72; the A330-200 and -300 on the A330. A type an
operator adds is its own rating until someone says otherwise.

The Phase 0 tables keyed a rating to an aircraft type, which would have made a pilot rated on
the A320 a stranger to the A319 parked beside it -- and every assignment across the family a
false refusal, or a rating row per type that someone would forget to add. A rating is what a
licence says, and the licence says "A320".

**The rule reads the airframe, on the day.** `CREW_MISSING_TYPE_RATING` compares the rating of
the aircraft on the sector with the ratings the pilot holds on the service date, so a rating
that lapses after the roster is published refuses every sector flown after it lapses, and says
when it lapsed. Only the flight deck is type-rated here. Cabin crew are qualified by their recurrent
checks, and the checks the policy requires on the day (`qualifications.required` in
`policy.ts`: medical, proficiency check and safety procedures for pilots; medical, safety
procedures and first aid for the cabin) block when lapsed or missing. Crew resource management
and dangerous goods are held and shown, and keep nobody off a flight.

**A swap is judged the same way** (decision 44), which is how a pilot on the A320 rating keeps
flying when an A319 replaces an A320 and is refused when an A330 does.

---

## 40. What the flights already decide is derived, not stored

**Decided.** Three things a crew system usually stores are computed every time they are read:
a person's duty status, the duty period an assignment asks of them, and the complement a
flight needs. Migration `0008` drops `crew_members.duty_status` and
`crew_assignments.report_at` / `release_at`, which the Phase 0 schema had drawn before anything
read them.

Each was a second copy of a fact the flights already state, and each would have been wrong by
the first delay of the day. The stored report and release times were the dangerous one: the
overlap rule reading them would have let a delayed crew be rostered onto a second sector the
delay had run into.

**A sector's duty** runs from report to release. Report is measured from the timetable --
crew report to the published time, and a delay keeps them on duty longer rather than letting
them come in later -- or from the expected departure if that is earlier; release follows the
expected arrival. Both offsets are policy (sixty minutes before, thirty after).

**A duty period** is the sectors between one rest and the next. A break shorter than the
minimum rest (eleven hours) does not end it: the sectors either side are one duty, measured as
one against the limit -- thirteen hours, or sixteen when a sector in it carries a relief pilot
so the flight deck can rest in turn. Within an hour of the limit a duty is shown as near it.

**Status** -- available, on duty, resting, on leave, sick, in training, unavailable -- is read
off the same facts at a moment: an absence that covers it wins over the roster, then a duty in
progress, then the rest after one. The crew room shows it now; the candidate picker shows it
at the sector's report time, which is the moment it is choosing for.

**The complement** follows the airframe (decision 42).

These are demonstration thresholds, like every other number in `policy.ts`: not EASA flight
time limitations or any other scheme, and nothing here checks legal compliance.

---

## 41. An absence is a period, and recording one takes the person off what it covers

**Decided.** Leave, sickness, training and other unavailability are rows of
`crew_unavailability`: a kind, a first and last day inclusive in the person's base calendar,
and an optional note. "On leave" is a fact about some days, not about the person, so it was
never a column on `crew_members`.

**Recording one releases every sector it covers that has not yet flown.** An assignment the
rules would now refuse is not left standing to be noticed later: the preview names the sectors
(`CREW_UNAVAILABLE`, a warning to acknowledge), and applying it takes the person off each, with
an audit entry per release and a critical alert per seat it leaves open. The scheduler sees what
the absence costs before agreeing to it, which makes the release a decision they made rather
than one made for them. Sectors already flown are not touched: who operated them is the record.

**Withdrawing one frees the days and puts nobody back.** The seats may have been filled since,
and rebuilding a roster is a scheduler's decision, not a side effect.

**One wording for an open seat.** A seat left open by a release and one left open by an absence
raise the same alert (`openPositionAlert`), titled by the seat rather than the cause, so the feed
reads the same either way and the cause is in the detail. The alert stays open until someone
closes it; filling the seat does not resolve it by itself, because alert handling is Phase 7's.

**Who may.** Recording and withdrawing absences needs `crew:write`, which only the crew
scheduler holds. The operations controller can move people between flights on the day
(`flight:assign_crew`) but does not keep the crew office's record of who is away.

---

## 42. A position is a rank, and the airframe decides the positions

**Decided.** Positions use the rank vocabulary: captain, first officer and relief pilot on the
flight deck; purser, senior cabin crew and cabin crew in the cabin. Someone may fly down a rank
within their section -- a captain in the right-hand seat, a purser working the cabin -- and
never across sections or up a rank (`canFillPosition`; `CREW_RANK_INELIGIBLE` otherwise). The
picker offers those who hold the rank first and those flying down after them.

**The complement is a property of the airframe on the sector.** Two pilots on a regional or
narrow-body aircraft, plus a relief pilot on a wide-body; one cabin crew member per fifty
installed seats, never fewer than two; and from three cabin crew upward one of them is a purser.
An A320 with 180 seats needs two pilots and four in the cabin, one of them a purser, because of
its seats -- nobody types it. A position beyond the complement is refused
(`CREW_POSITION_NOT_OPEN`), and a seat held beyond it after a swap to a smaller airframe is
listed rather than hidden.

**So a flight is crewed only once it has an aircraft.** Both who may fly it (the rating) and
how many must (the complement) come from the airframe, and a flight without one has neither.
`FLIGHT_NO_AIRCRAFT_ASSIGNED` refuses the assignment, and the screens say "no complement yet"
rather than drawing seats that may not exist. A departed flight's crew is the record and is
refused any change; a cancelled flight takes no one new, and anyone still on it can be released
without a warning about the seat they leave.

---

## 43. Rules that refuse and rules that warn

**Decided.** A crew finding blocks when the assignment cannot be flown as stated, and warns
when it can be flown but someone should know why it might not be.

Blocking: the flight has departed, is cancelled or has no aircraft; the rank cannot fill the
position, or the position is not open; the person is away on the day; the type rating is
missing or lapsed; a required check is missing or lapsed; the person is already on a sector
whose block overlaps this one.

Warning: the duty would run past its limit; the sector before ends somewhere other than where
this one starts, or the sector after starts somewhere other than where this one ends
(`CREW_POSITIONING_REQUIRED`); with nothing before it, the person is based elsewhere
(`CREW_BASE_MISMATCH`); a release leaves a required seat empty (`CREW_POSITION_UNFILLED`).

**The duty limit warns** because the threshold is a demonstration value (decision 40), and the
schemes it stands in for have discretion -- an extension the commander may accept on the day --
that a console cannot judge. The warning gives the arithmetic: report, release, the hours
against the limit and, where a short break joined two days into one duty, the break.
**Overlap blocks** because nobody flies two aeroplanes at once. It compares blocks, departure to
arrival, not duty windows: consecutive sectors in one duty overlap in their report and release
by design, and refusing them would refuse every multi-sector day.

**Where a person is** is decided by the last sector before this one, else their base. The roster
for that is read from a week before the sector (`ROSTER_LOOKBACK_DAYS`), not two days: with two,
someone who night-stopped in Frankfurt three days earlier read as being at home, and the rule
said `CREW_BASE_MISMATCH` about a pilot who was where the roster had left them.

**Everyone on board is judged again on every read.** The flight's crew panel runs the rule that
admitted each person against today's facts, so a rating that lapsed or a delay that overran a
duty since the roster was published shows against their name without anyone looking.

**Positioning is not modelled.** There is no deadhead sector to put a crew on, so a warning about
being in the wrong place is answered by choosing someone else or accepting it.

---

## 44. Changing the aircraft is a crew change too

**Decided.** Assigning an airframe to a sector that already has crew runs `evaluateCrewFit`
alongside the aircraft rules, in the review and in the aircraft picker. A pilot on the sector
who is not rated on the new airframe's type rating on the day is a blocking
`CREW_MISSING_TYPE_RATING`, naming the pilot; positions the new airframe needs that the old one
did not -- the relief pilot and extra cabin crew of an A330 -- are a `CREW_COMPLEMENT_INSUFFICIENT`
warning, because a swap is often how the gap is found and the crew follows.

Only what the swap changes is said. A sector already short of a purser does not become a finding
about the new airframe; a shortfall the swap creates does. The return leg that travels with the
airframe (decision 36) is judged with its own crew.

Without this, Scenario A would have let an operator swap an A330 onto a sector crewed for an
A320 and leave the roster to discover it.

---

## 45. The seed publishes five days of roster, built the way a planner builds one

**Decided.** The seed generates 367 people -- 70 captains, 73 first officers, 14 relief pilots,
54 pursers, 34 senior cabin crew and 122 cabin crew, based at Belgrade (337) and Niš (30) -- and
rosters two flown days, today and two days ahead. The days beyond are left open: they are the
scheduler's to fill, and they are where the acceptance suite finds empty seats without
disturbing anyone.

**Pairings follow the airframe.** Each aircraft's day is cut into duties at the bases, short
enough to stay inside the duty limit with a margin, and a crew stays with its aeroplane through
a duty -- so nobody changes aircraft mid-duty, and the seed never needs the positioning the
system does not model (decision 43). The people for each duty are drawn from those who are
where it starts, rested, rated, current, not away and not on a day off. A test runs every
assignment the seed makes back through the crew rules: nothing may be refused, and the only
warnings allowed are about where a crew starts. Duties start at a base, so the few sectors that
start away from one -- the homeward half of a long-haul night-stop whose outbound fell before the
published window, or a Paris night-stop -- are crewed from base, and the rules say, correctly,
that nothing on the roster gets those people there (seven sectors over the five days at the time
of writing: SO501 from New York, SO505 from Toronto, SO509 from Mumbai, SO513 from São Paulo,
SO503 from Chicago, and SO321 from Paris twice). Positioning would; it is not modelled.

**The cases the screens exist to show are placed on purpose**: a captain whose A320 rating lapsed
three days ago, a first officer whose proficiency check lapsed, a purser with four days of safety
training left, cabin crew whose first aid lapsed, seven absences placed by hand and one in twenty
people with one drawn by hash, and seven open
positions tomorrow -- cabin crew on SO214, SO215, SO308 and SO309, first officers on SO204 and
SO205, a purser on SO320 -- for the scheduler to fill. Like the rest of the seed, it is
deterministic: two machines get the same crew room and the same roster.

---

## 46. Two schedulers, one seat: a crew change locks the flight, then the people

**Decided.** Assigning and releasing lock the flight row, and the person being assigned, with
`SELECT ... FOR UPDATE` inside the pipeline's transaction before the rule is evaluated
(`lockForCrewChange`). Recording or withdrawing an absence locks the person.

Two schedulers filling the same captain's seat would each have seen it open and each succeeded;
two rostering one pilot onto overlapping sectors would each have seen the pilot free. With the
rows the evaluation reads locked, the second waits for the first and then judges the roster the
first one left -- which is the evaluation the pipeline promises, against the state inside the
same transaction (decision 34). Flights before people, and each in id order, so two changes
never wait on each other.

Migration `0008` is written by hand, like `0003` to `0007`: drizzle-kit does not manage
triggers, and its snapshots have not tracked the hand-written migrations since.

---

## 47. The board, the picker and the dashboard read the same kernel as the review

**Decided.** The assignment board (`GET /api/crew/board`), the candidate picker
(`GET /api/flights/:id/crew/candidates`) and the dashboard's crew figures are reads that run the
same kernel functions the review runs -- `requiredComplement`, `complementStanding`,
`evaluateCrewStanding`, `evaluateCrewAssignment` -- over facts from the same loaders. None keeps
a count of its own, so the board's "short" and the dashboard's "short" cannot disagree, and an
acceptance test holds them to each other and to a sample of flights' own crew.

The picker follows decision 34: it shows every person who could hold the rank, each with the
verdict the review would give, ordered clear first, then needing acknowledgement, then refused --
refused ones shown greyed with the reason rather than hidden, because "why can't I use her?" is
the scheduler's question. It is gated on `flight:assign_crew`, the mutation's own permission, and
choosing someone runs the rule again inside the transaction that would write the assignment.

---

## 48. The production build ships MapLibre's worker, as MapLibre published it

**Decided.** `LiveMap.tsx` imports `maplibre-gl/dist/maplibre-gl-worker.mjs` with Vite's `?url`
suffix and passes the address to MapLibre's `setWorkerUrl()` when the live page's code loads,
before any map exists. The build emits the file byte for byte, under a hashed name
(`assets/maplibre-gl-worker-<hash>.mjs`), and compiles its address into the `maplibre` chunk.
Under the dev server the same import resolves to the file in `node_modules` that was always
loaded there.

**Why the build was broken.** MapLibre parses every source, the land, the routes and the
station dots, in a Web Worker, and it finds the worker's file beside its own module:
`new URL("./maplibre-gl-worker.mjs", import.meta.url)`. The dev server serves `node_modules`
as they are, so the file was always there, and the dev server is what every acceptance test
drove. A build makes MapLibre's module a chunk in `dist/assets/`; the bundler cannot follow an
address computed at run time, so nothing put the worker beside it. Served from the build, the
request for `assets/maplibre-gl-worker.mjs` fell through to `index.html`, the browser refused
HTML as a worker script, and MapLibre logged "Worker failed to load". The map's `load` event
never fired, so `/live` showed the water background under "A map layer could not load": no
land, no routes, no stations, and no aircraft, since the markers wait for the map. It had been
so since the live map arrived in Phase 4; it was found in Phase 5.

**The file is shipped, not rebuilt.** It is self-contained, with no imports of its own, so it
works from any address. `?worker` would have sent half a megabyte that MapLibre has already
built through our bundler a second time, to come out as something MapLibre never tested. A
plugin copying the file to a fixed name would work, but a fixed name cannot be cached for long,
and the hash is what lets a MapLibre upgrade reach a browser holding the last one. The worker
is an asset rather than a chunk, so the chunk budget (decision 38) does not count it; like
MapLibre's chunk, it is fetched only when `/live` opens.

**Two checks hold it, since the dev server cannot see the fault.** A plugin in
`apps/web/vite.config.ts` fails the build when the worker is not in it, or is in it with no
chunk referring to it, which is what removing the `setWorkerUrl()` call leaves.
`e2e/specs/production-build.ui.spec.ts` opens `/live` from `apps/web/dist`, as
`production-build.api.spec.ts` boots the API bundle: the page is answered from the build at the
address the API trusts, and the test fails unless the map loads and everything the page asked
for was in the build. CI's acceptance job builds both workspaces before the suite.

**What a host must do.** Send `.mjs` files as JavaScript: browsers refuse a module worker that
arrives as anything else. Vite's preview server does; a host the app is deployed to should be
checked. The worker's last line names a source map the build does not ship, so browser
developer tools say they cannot load it. Nothing else notices.

Revisit if MapLibre ships its worker inline or stops looking for it beside its module. Either
would make the import and both checks redundant.

---

## 49. NODE_ENV is the process's to set, not the shared .env's

**Decided.** `.env.example` no longer sets `NODE_ENV`, and a plugin in `apps/web/vite.config.ts`
stops any web build that Vite would not make for production.

**What went wrong.** One `.env` at the repository root serves every workspace: the API reads it
through dotenv, the web app through Vite's `envDir`. `.env.example` has set `NODE_ENV=development`
since Phase 0, for the API. Vite reads the same line as a request for a development build, which
is how its documentation says to ask for one. So from 1 September, when the web app began reading
the root `.env`, every build of it was a development build, Phases 3 to 5 included: React's
development runtime, the development paths through MUI and React Router, and for every component
the absolute path of its source file on the machine that built it, shipped to every browser.
Nothing in the app reads `import.meta.env.DEV`, so nothing behaved differently and nothing
noticed. It was found from one of those paths, in a production chunk, while fixing MapLibre's
worker (decision 48).

**Why the line goes, rather than the build working round it.** The API was the line's only
intended reader, and it runs as development without one: `NODE_ENV` defaults to development in
`apps/api/src/env.ts`, which keeps the debug log, a seed that will run and recorded entries
(decision 32) as they were. Vite offers no public way to ignore the line. It settles whether a
build is for production after the config has run, from `NODE_ENV` as the shell gave it or, failing
that, as the `.env` gives it, and the switch it keys on, `VITE_USER_NODE_ENV`, is internal.
Defining `process.env.NODE_ENV` in the config would put the libraries on their production paths
and leave Vite and the React plugin building for development. A second env file for the web app
would undo the single file the workspaces share on purpose. A deployed API should be given
`NODE_ENV=production` by its environment, which dotenv never overrides.

**Why the build stops rather than warns.** Every `.env` copied before this change still has the
line, and a warning in a build log is the kind decision 38 found people had stopped reading. The
plugin asks Vite whether the build is for production (`config.isProduction`) and, if not, stops
with the fix in the message. `NODE_ENV=development` in the shell is refused the same way.
`vite build --mode development` changes the mode, not `NODE_ENV`, and still builds.

**What it saves.** A first visit downloads 1,044 kB instead of 1,505 kB, 307 kB gzipped instead of
412 kB. Decision 38 has the sizes by chunk. MapLibre's chunk and its worker are the same in either
mode.

---

## 50. Seats are counted from coupons, and each booking fact is kept once

**Decided.** The coupon -- one passenger on one segment -- is what the inventory counts, and it
has a status of its own: held, confirmed, checked in, standby or cancelled (`COUPON_STATUSES`).
Migration 0009 renames `seat_assignments` to `coupons`, because a standby or cancelled passenger
has a row and no seat, and replaces its status, which was the seat map's vocabulary. Every seat
figure -- sold, available, blocked, checked in, standby and load factor, per cabin and per flight
-- comes from `packages/domain/src/inventory.ts`, over coupons that the loaders in
`apps/api/src/bookings/state.ts` count by cabin, status and passenger type in one query for any
number of flights. Nothing stores a count. The flight page, the aircraft-assignment rule on both
legs of an out-and-back, flight delete and the status change all read these functions, as
decision 47 has the crew screens do.

**Each fact is kept once.** Before 0009, check-in was stored three times: in the booking's status,
the segment's status, and the seat assignment's status with its `checked_in_at`. Disruption was
also stored three times: in the booking's status, the segment's status and `bookings.disrupted_at`.
Now:

- Check-in lives on the coupon. Its status is `checked_in` exactly when `checked_in_at` is set, and
  a constraint holds the two together.
- Disruption lives on the segment (`disrupted_at`, `disruption_note`), because it is a flight that
  changes.
- A booking stores no status. `bookingStatus` works one out from its coupons, its segments and
  their flights, taking the first that applies: cancelled, disrupted, held, flown, checked in,
  confirmed. Because nothing stores it, it cannot disagree with the passengers it describes. The
  `booking_status` type is dropped; `BOOKING_STATUSES` stays as the list of values it can take.
- What a seat on the map is doing (available, occupied, blocked or unserviceable) is worked out from
  the seat, the flight's blocks and the coupons each time it is read. It is not a database type
  either. `seat_status` mixed seat states with passenger states, so a seat could be "standby".

**What "sold" means.** A coupon that is held, confirmed or checked in, for a passenger who takes a
seat. A lap infant takes none. `passenger_type` is now an enum, since the count depends on it, not
free text. A standby passenger holds nothing until cleared. Positioning, cargo and ferry flights
sell nothing, whatever their airframe has installed. The database enforces three rules the kernel
relies on:

- Standby and cancelled coupons hold no seat.
- A seat label is held by one passenger per flight.
- A coupon's flight is always its segment's flight. Its foreign key to the segment includes the
  flight, so moving a segment moves its coupons too.

**Capacity without a tail.** A flight with no airframe sells against its planned type: the fewest
seats any active airframe of that type has, cabin by cabin. Whichever tail is assigned later, no
cabin will have been sold beyond its seats. The figure is marked provisional
(`capacitySource: "planned_type"`). The flight page's `seatCapacity` and `seatsByCabin` still mean
what the assigned airframe has installed, zero without one, so the page reads as it did before.
The new cabin and total figures show what the flight sells against.

**Blocked and available.** Physical seats come off sale first: seats unserviceable on the airframe,
and seats blocked by hand in `flight_seat_blocks`. A block records the flight, seat label, reason,
who and when, with one block per seat per flight. A seat that is both is counted once. The policy's
hold-back (`inventory.blockedSeatsPerCabin`) is a number of seats, not particular seats.
Physically unavailable seats count towards it, and it takes more seats off sale only while unsold
seats remain. So available never goes below zero. Blocked, sold and available add up to the
capacity, unless passengers already sit in seats that have since been taken off sale. A cabin sold
beyond its seats reports `oversold`, cabin by cabin, because a spare business seat does not seat an
economy passenger.

**Seats follow their label, within the booked cabin.** The seat map, and the remap an aircraft
change will use, keep a passenger in the seat with the same label on the new airframe, but only if
that seat is in the cabin they booked. Row 4 is business on an A320 and economy on an A319. The
remap also requires the seat to be usable. Anyone else keeps their old label but has no seat
assigned. Choosing a new seat for them is a separate decision, so the remap does not pick one. If
two passengers hold the same label, the seat goes first to the one who has checked in, then to a
ticketed passenger, then to a held one. Blocks are placed after passengers and never take a seat
from one.

**A status change does not cancel a booked flight.** `POST /api/flights/:id/status` refuses
`cancelled` while any booking still has a passenger travelling on the flight (`FLIGHT_HAS_BOOKINGS`).
This holds until Phase 7's cancellation flags those bookings and tells the passengers. Deleting a
flight is refused while any booking has a segment on it, including bookings whose passengers have
all cancelled, so a booking never loses the flight its segment points to.

Revisit if a booking needs a status that no coupon, segment or flight can express, such as a hold
for fraud review. That would be a new fact needing its own column, not a copy of one already kept.

---

## 51. An aircraft change carries the seats, and is judged against the airframe flying now

**Decided.** The capacity rule compares the new airframe with the one on the sector now, in
total and cabin by cabin. A change that leaves more passengers without a seat than now -- one
that makes a shortfall, or makes one deeper -- is refused, as Scenario F asks. A change that
leaves no more than now carries over a shortfall the flight already has, and is a warning: an
oversold flight can still take a tail its own size, or a larger one that still falls short. The
warning and the refusal share `AIRCRAFT_CAPACITY_BELOW_SOLD` and
`AIRCRAFT_CABIN_CAPACITY_BELOW_SOLD`, as the turnaround and range rules share their codes between
a refusal and a warning. A blocking finding is never acknowledged away, so one tick cannot accept
both. An airframe already flying the sector changes nothing about its seats, so carrying it onto
its return leg says nothing about the outbound's.

**A flight with no airframe has nothing to carry over.** Every shortfall on the tail assigned to
it is that assignment's own. Otherwise releasing a tail and then assigning a smaller one would be
a way round the refusal.

**Seats move by label.** Each passenger holding a seat number sits in the seat with that number
on the new airframe, if it is in the cabin they booked and can be sat in (decision 50, through
`seatChange` in `inventory.ts`). Anyone else keeps the number and loses the seat. Nobody is moved
to a seat they did not choose; re-seating is a decision of its own. Before anyone confirms, the
review names them with `SEAT_ASSIGNMENTS_ORPHANED`: one warning about the flight, with the count,
the seat numbers grouped by reason and how many have checked in, and never a name. Acknowledged,
the pipeline carries it into the alert feed (decision 6), and that open alert is the re-seating
alert. A passenger an earlier change already left without a seat loses nothing new and is not
named again. On a flight with no airframe the number is the seat still owed, so one the new
airframe cannot honour is named.

**Blocks move by label too, or are lifted.** A block moves to the seat with its number, in the
same cabin, on the new airframe. One with no such seat, or one a passenger now holds, is deleted,
and the review lists it as `seat_blocks_lifted`. A block left on no seat would lose its cabin,
and the next airframe could put it on a seat in another one. Releasing the airframe clears every
seat on the flight, keeps every passenger's number for the next airframe, and lifts the blocks.
The release review lists both.

**Both legs, one lock.** Carried onto the return leg, the change does all of this on each leg
whose airframe changes, and each leg names its own passengers. The assignment and the release
lock the flight and the return leg they may reach, then every coupon on them, `FOR UPDATE` in id
order (`lockForSeatChange`), before anything is read. They lock in the review and the write
alike, and re-read the flight under the lock rather than trust the read made before the
transaction, as decision 46 has a crew change do. Each leg's audit entry records how many kept
their seat, the seat numbers cleared, and the blocks moved and lifted -- seat numbers, never
names -- and only when a seat moved.

Revisit if overbooking arrives as an allowance to sell past capacity. A flight sold past its
planned type before any tail is assigned would then be refused every tail of that type, and its
planned type's shortfall would have to count as the one carried over. Coupons and blocks are not
recorded (decision 32), so a recorded aircraft change brings no seats with it. Since task 3 the
replay carries them itself, as it moves bookings to the recorded flights (decision 52).

---

## 52. The seed sells seats along a booking curve, and a replay carries the bookings with their flights

**Decided.** `npm run db:seed` sells seats on every flight of the generated network: bookings,
passengers, segments, coupons, extras and special service requests. `seed/booking-sale.ts` builds
them and imports no database, as `crew-roster.ts` builds what `crew.ts` writes, and
`seed/bookings.ts` loads what it needs and writes the rows. Like the flights' statuses, the sale is
deterministic given the reference date and the moment the seed runs. Each flight's demand, each
booking and each cabin's seats are drawn from a pseudo-random stream of their own (mulberry32,
seeded from a SHA-256 of what it is for), flights are taken in departure and flight-number order,
and ids come from `seededId`. So the order the rows come back from the database never matters, and
the unit test builds the whole sale without one, holding every seat to one passenger and every
cabin to its aircraft.

**Seeded rows are marked, cleared and sold again.** Every booking row the seed writes carries
`created_at = updated_at = SEED_EPOCH`, as a seeded flight does. Each run deletes the marked rows
before it writes the network, because a booking segment holds its flight (its reference has no
`ON DELETE`), and sells again after the recorded replay, on the flights as they then stand. Only
flights whose number and date the generated network produced are sold. The operator's own flights
take no bookings, and nor does a positioning, cargo or ferry flight. A flight with no airframe
sells against its planned type (decision 50), with no seat numbers and nobody checked in.

**A booking the application made stays.** It has no marker, so the clear leaves it, and the sale
counts its coupons as sold and their seats as taken. The sale also skips a booking id that is there
already, so that a seeded booking changed in the console can stand as changed once it is replayed.
Nothing records bookings yet. Task 5 will replay recorded ones ahead of the sale, and has to keep to
both rules. Until then, a change made to a seeded booking is lost at the next run.

**Demand follows a curve, capped by the kernel.** A cabin is sold to 80% of what it can sell on
flown days and today, six points less for each day ahead, times noise between 0.85 and 1.12 and a
factor for the cabin: business 0.55, premium economy 0.70, economy 1. What it can sell is the
kernel's `available` on an empty flight (decision 50), so the seed and the screens cannot disagree
about whether a cabin is full, and no routine sale passes it. On 22 December that is about 28,500
bookings, 49,000 passengers and 71,000 coupons. The plan had guessed some 95,000
passenger-segments by selling 80% on every day; the curve gives about 71,000.

**Journeys, parties and fares.** Parties run from one to five, mostly one or two, with children in
the larger ones and a lap infant in one party in twenty. A journey is drawn as a return 40% of the
time (the reverse route, up to five days later, at least three hours after arrival) and as a
connection through Belgrade 18% of the time (only where the first flight lands there, 45 minutes to
six hours on). The rest are one way, as is any whose other flight has no room. The fare product
follows the cabin and the route's length (under 600 nm, under 1,100 nm, longer). Fare products
carry no price, so a fare is a demonstration figure in EUR: 35 plus 0.12 a nautical mile, times a
factor for the product (Economy Light 1, Business Flex 4.2), three quarters of that for a child
and a tenth for an infant. A checked bag is 35.00 and extra legroom 18.00. A held booking is
unpaid, one whose passengers have all cancelled is refunded, and the rest are paid.

**The states follow the day.** A flown flight's passengers are checked in but for 3% no-shows,
left confirmed. Check-in follows check-in open: each passenger checks in 25 to 150 minutes before
departure, only once that time has passed, and never on a flight still scheduled or cancelled. Of
the bookings whose first flight leaves a day or more from now, 4% are held: unpaid, unticketed and
unseated. 1% of bookings are cancelled in full, and 1.5% of coupons on their own. A flight still to
go today with 85% or more of economy sold has one to three on standby (the plan said 90%, which
the curve never reaches). The seed cancels about one flight in forty, and those keep their
bookings, which start disrupted with the note `Flight cancelled: <reason>`.

**Seats and requests.** Everybody checked in, bar lap infants, has a seat, and so do about 60% of
confirmed passengers on fares that include seat selection. Parties sit together where a row allows.
Only serviceable, unblocked seats in the booked cabin of the flight's airframe are given, one
passenger to a seat and to a seat number on a flight. There is an `infant` request for each lap
infant, a special meal (an IATA meal code) for a few on long sectors, and wheelchair assistance
(`WCHR`) for 0.4% of adults.

**The cases the screens exist to show are placed on purpose**, as the roster's are (decision 45).
All are tomorrow, from Belgrade at 12:00 local or later, and never the day after, where the Scenario
A tests move aircraft about. An A320 is oversold (135 of its 132 economy seats, three passengers with
no seat). A second sells Scenario F's 14 business and 123 economy seats, so an A319 is 11 short. On
a third, six passengers hold 27A to 27F, a row the A320 lacks, with no seat. A child of eight
travels alone on an A319 or A20N, with a confirmed `unaccompanied_minor` request, and a passenger
on another has a `WCHR` one. Each takes the first flight that can show it, one case to a flight,
and the seed logs a line for each.

**Everything about the people is invented.** Names come from a reference list (55% of parties use
the Serbian names the crew are drawn from, the rest an international mix), and a party shares a
surname. Emails end in `.example`, and six bookings in ten have a phone number from +44 7700 900000
to +44 7700 900999, Ofcom's drama range, which no subscriber holds. There are no travel documents
and no loyalty numbers, and a ticket is `0009` and a nine-digit serial. Notes never carry a name,
a date of birth or a contact, and the seed's log gives flight numbers, dates, seat numbers and
counts, never a person.

**Written in bulk.** Each table is written with `INSERT ... SELECT * FROM unnest(...)`, one array
per column and up to 20,000 rows a statement, all in one transaction, then analysed. Migration 0010
indexes `coupons.passenger_id` and `ancillary_services.passenger_id`: without them, clearing the
seed's bookings scanned both tables once for every passenger it deleted. A fresh seed takes 11 to
12 s where it took 4.6 s, 5 to 6 s of it inserting and 1.5 s building, and a reseed 13 to 14 s,
1.6 to 1.8 s of it clearing. The plan allowed about 20 s more before falling back to selling the
five rostered days only, which was not needed.

**The replay keeps the bookings.** Bookings and seat blocks are not recorded (decision 32), but they
stand on flights and seats that are, and the replay also runs as the API starts, with the seeded
bookings in place. So:

- A recorded flight that is new here, and replaces one with the same number and date under another
  id, takes over its bookings: they are the same service. The old flight gives up its number, which
  frees the unique key, and its segments move; the coupons follow through the composite key's
  `ON UPDATE CASCADE`, the blocks move with them, and the old flight is deleted.
- A recorded flight that is here already, under its own id, and now holds another's number and date
  has been moved: the console put it on a day its machine's window did not reach, and this
  machine's window has generated that day's flight since. That flight is another service with
  passengers of its own, and merging the two would sell one airframe twice. It goes as a recorded
  removal takes a flight, below.
- Where a recorded flight brings another airframe, seats are carried by number as for an aircraft
  change (`seatChange`, decision 51), with no audit entry and no alert: the replay is syncing data,
  not operating.
- A recorded removal deletes the seeded bookings on the flight before the flight. A booking made
  through the application still makes the replay fail, loudly, naming the flight, its date and how
  many bookings hold it: it is somebody's work.
- A recorded cabin keeps its seats. The replay deletes only the seats the entry no longer has and
  updates the rest in place. Before, it deleted them all, which emptied every coupon's seat on that
  airframe each time the API started.

**A schedule change does not delete a booked flight.** A series edit or a schedule delete that
would remove flights with bookings is refused with the blocking finding `FLIGHT_HAS_BOOKINGS`,
naming the flight numbers, dates and booking counts, as a flight delete is (decision 50). Without
it, the change would fail on the foreign key, as a server error that names nothing.

Revisit if overbooking becomes an allowance in `policy.inventory`: the sale should then fill past
capacity by that allowance, with an oversold alert, instead of placing one oversold cabin by hand.
Revisit too when task 5 records bookings, which have to come through the seed and the replay as
above. The seed will then have to carry their seats when a run on another day gives a flight
another tail, as the replay does for a recorded flight: today nothing it keeps holds a seat on a
generated flight, so nothing is carried. And revisit if the volume or the seed's time grows past
what a developer will wait for, when the sale can be cut to the five rostered days.

---

## 53. Every screen reads a flight's load from the kernel, and the seat map names no one

**Decided.** Every flight the API lists carries its load: the total of its seat figures, and
where its capacity comes from (`FlightSummary.load`). The flight board, the fleet timeline and the
live drawer show it, the flight page shows the same figures cabin by cabin, and the dashboard adds
the day's flights together with `combineInventories`. All of them are `flightInventory` over coupons
counted by one loader (decision 50), as decision 47 has every crew figure come from one kernel. So a
flight cannot read 83% full on the board and 81% on its own page, and the dashboard's total is the
sum of the board's rows. An acceptance test holds them to each other.

**Lists carry the total, not the cabins.** A board can hold a thousand flights and the live map asks
for its flights every two seconds, so a list carries the figures its row shows, and the flight page
carries the cabins. `loadFlightInventories` answers for any number of flights in a fixed number of
queries: the coupons counted, the planned types of flights with no airframe, the seats blocked by
hand, and of the airframes' seats only those that could be off sale.

**What the dashboard counts.** The day's flights that operate and carry passengers. A cancelled
flight's passengers are not expected on it, and a positioning, cargo or ferry flight sells no seats.
A booking on two of the day's flights is one booking. The load factor is all the seats sold over all
the seats there are, never an average of flights, so a full turboprop does not weigh as much as a
half-empty A330. A flight with no airframe counts its planned type's seats, and the panel says how
many do. Flights oversold in any cabin are named and linked, the most oversold first; past five, the
rest are only counted.

**The trend is by the day of departure, not the day of booking.** The brief asks for a booking or
passenger trend. Every booking the seed sells carries its epoch as the time it was made (decision
52), so bookings by the day they were made would be one spike and nothing else. Seats sold by service
date, from two days back to six ahead, is also the question an operation asks: how full the last days
flew, and how the next ones are filling. Revisit it once the console makes bookings (task 5).

**The seat map is read under `flight:read`, and names no one.** Seat counts are an operational fact,
as the live map must show how full a flight is, so every role that reads flights reads the map. Names
and contacts are `booking:read`. So the map names a coupon and its status, never a passenger, and
`GET /api/flights/:id/seat-map` serves it without either. It is read only: blocking, assigning and
moving a seat are task 6's. It draws the assigned airframe's seats, so a flight without one has no
map; its passengers keep the seat numbers they hold for the airframe that comes, and the response
says how many. Passengers whose seat number the airframe cannot honour are listed beside the map by
reason, as the re-seating warning lists them (decision 51). A seat nobody holds reads "empty", not
"available": available is what the flight can still sell, which is fewer, because sold passengers
without a seat number and the policy's hold-back will take some of the empty seats.

Oversold cabins are shown, not alerted. The plan wants a critical alert for any cabin sold past its
seats, as section 13 of the brief lists. Today an alert is only ever raised by a change that goes
through the pipeline, and no change made the seed's oversold flight, so that alert belongs with
Phase 7's, or with the first sale made in the console.
