import type { CrewRank, CrewSection, CrewUnavailabilityKind } from "@airsoko/contracts";

/**
 * The Air Soko crew room, as authored fixtures.
 *
 * Nothing here is a real person. Names are drawn from common Serbian given
 * names and surnames by a hash of the employee number, so the same number is
 * always the same person, and the crew room reads like the airline's own.
 *
 * The pool is sized against the roster the seed builds, not guessed: it is
 * enough people to crew the five-day published roster with days off and
 * absences taken, and few enough that the crew page shows a working airline
 * rather than a bench. The roster test asserts the fill.
 */

export interface CrewGroup {
  /** A short tag for the group, folded into every hash drawn for its people. */
  key: string;
  /**
   * The group's first employee number. Each group has its own block, so
   * resizing one never renumbers -- and so never re-identifies -- another.
   */
  firstNumber: number;
  rank: CrewRank;
  baseIata: string;
  count: number;
  /** Ratings every pilot in the group holds. Empty for cabin crew. */
  typeRatings: readonly string[];
  /** Share of the group who are women. */
  womenShare: number;
}

/**
 * Who works where.
 *
 * Belgrade crews the A320 family and the A330s; Niš is the turboprop base, so
 * most ATR crews are based there, with a few in Belgrade for the ATR flying
 * that starts there. A handful of A330 captains keep the A320 rating as well,
 * which is how the long-haul fleet is covered when the wide-bodies are on the
 * ground.
 */
export const CREW_GROUPS: readonly CrewGroup[] = [
  // --- Flight deck ------------------------------------------------------------
  {
    key: "cpt-320",
    firstNumber: 1001,
    rank: "captain",
    baseIata: "BEG",
    count: 42,
    typeRatings: ["A320"],
    womenShare: 0.15,
  },
  {
    key: "cpt-330",
    firstNumber: 1101,
    rank: "captain",
    baseIata: "BEG",
    count: 12,
    typeRatings: ["A330"],
    womenShare: 0.1,
  },
  {
    key: "cpt-dual",
    firstNumber: 1151,
    rank: "captain",
    baseIata: "BEG",
    count: 4,
    typeRatings: ["A320", "A330"],
    womenShare: 0,
  },
  {
    key: "cpt-atr-ini",
    firstNumber: 1201,
    rank: "captain",
    baseIata: "INI",
    count: 7,
    typeRatings: ["ATR72"],
    womenShare: 0.15,
  },
  {
    key: "cpt-atr-beg",
    firstNumber: 1251,
    rank: "captain",
    baseIata: "BEG",
    count: 5,
    typeRatings: ["ATR72"],
    womenShare: 0.2,
  },
  {
    key: "fo-320",
    firstNumber: 2001,
    rank: "first_officer",
    baseIata: "BEG",
    count: 46,
    typeRatings: ["A320"],
    womenShare: 0.25,
  },
  {
    key: "fo-330",
    firstNumber: 2101,
    rank: "first_officer",
    baseIata: "BEG",
    count: 14,
    typeRatings: ["A330"],
    womenShare: 0.2,
  },
  {
    key: "fo-atr-ini",
    firstNumber: 2201,
    rank: "first_officer",
    baseIata: "INI",
    count: 7,
    typeRatings: ["ATR72"],
    womenShare: 0.25,
  },
  {
    key: "fo-atr-beg",
    firstNumber: 2251,
    rank: "first_officer",
    baseIata: "BEG",
    count: 6,
    typeRatings: ["ATR72"],
    womenShare: 0.25,
  },
  {
    key: "rp-330",
    firstNumber: 2501,
    rank: "relief_pilot",
    baseIata: "BEG",
    count: 14,
    typeRatings: ["A330"],
    womenShare: 0.25,
  },
  // --- Cabin ------------------------------------------------------------------
  {
    key: "pur-beg",
    firstNumber: 3001,
    rank: "purser",
    baseIata: "BEG",
    count: 54,
    typeRatings: [],
    womenShare: 0.7,
  },
  {
    key: "scc-beg",
    firstNumber: 4001,
    rank: "senior_cabin_crew",
    baseIata: "BEG",
    count: 30,
    typeRatings: [],
    womenShare: 0.7,
  },
  {
    key: "cc-beg",
    firstNumber: 5001,
    rank: "cabin_crew",
    baseIata: "BEG",
    count: 110,
    typeRatings: [],
    womenShare: 0.7,
  },
  {
    key: "scc-ini",
    firstNumber: 4201,
    rank: "senior_cabin_crew",
    baseIata: "INI",
    count: 4,
    typeRatings: [],
    womenShare: 0.7,
  },
  {
    key: "cc-ini",
    firstNumber: 5201,
    rank: "cabin_crew",
    baseIata: "INI",
    count: 12,
    typeRatings: [],
    womenShare: 0.7,
  },
];

export interface QualificationDefinition {
  code: string;
  name: string;
  /** How long a renewal lasts, in months. Null for one that does not lapse. */
  validityMonths: number | null;
}

/**
 * The recurrent checks each section holds. The required ones match the
 * operational policy; dangerous goods awareness is held but not required to
 * operate, so the profile has something that is not a blocker.
 */
export const QUALIFICATIONS: Readonly<Record<CrewSection, readonly QualificationDefinition[]>> =
  {
    cockpit: [
      { code: "MED", name: "Class 1 medical certificate", validityMonths: 12 },
      { code: "LPC", name: "Licence proficiency check", validityMonths: 12 },
      { code: "SEP", name: "Safety and emergency procedures", validityMonths: 12 },
      { code: "DG", name: "Dangerous goods awareness", validityMonths: 24 },
    ],
    cabin: [
      { code: "MED", name: "Cabin crew medical report", validityMonths: 24 },
      { code: "SEP", name: "Safety and emergency procedures", validityMonths: 12 },
      { code: "FA", name: "First aid", validityMonths: 36 },
      { code: "DG", name: "Dangerous goods awareness", validityMonths: 24 },
    ],
  };

/** How long a type rating's recurrent check lasts before it must be renewed. */
export const TYPE_RATING_VALIDITY_MONTHS = 12;

/**
 * People the seed places deliberately, by employee number, because the
 * workflow has to have something to show. Everything else is hashed.
 *
 * Offsets are days from the reference date, so the cases stay current as the
 * seed's window follows the calendar.
 */
export const CREW_CASES = {
  /** A captain whose A320 rating has lapsed: grounded on the fleet's mainstay. */
  lapsedRating: { employeeId: "SO-1004", typeRating: "A320", expiredDaysAgo: 3 },
  /** A first officer whose proficiency check ran out last week. */
  lapsedCheck: { employeeId: "SO-2012", code: "LPC", expiredDaysAgo: 6 },
  /** A purser whose safety training has a few days left. */
  expiringCheck: { employeeId: "SO-3005", code: "SEP", daysLeft: 4 },
  /** A cabin crew member whose first aid lapsed. */
  lapsedCabinCheck: { employeeId: "SO-5010", code: "FA", expiredDaysAgo: 12 },
} as const;

/** Absences that are always on the books, around the reference date. */
export const CREW_ABSENCES: readonly {
  employeeId: string;
  kind: CrewUnavailabilityKind;
  /** First day away, in days from the reference date. */
  from: number;
  /** Last day away, in days from the reference date. */
  to: number;
  note: string | null;
}[] = [
  { employeeId: "SO-1002", kind: "leave", from: -3, to: 4, note: "Annual leave" },
  { employeeId: "SO-1152", kind: "training", from: 0, to: 1, note: "A330 recurrent simulator" },
  { employeeId: "SO-2103", kind: "sick", from: -1, to: 1, note: null },
  { employeeId: "SO-3020", kind: "leave", from: 3, to: 12, note: "Annual leave" },
  { employeeId: "SO-4008", kind: "training", from: 1, to: 2, note: "SEP recurrent" },
  { employeeId: "SO-5015", kind: "unavailable", from: 0, to: 0, note: "Union meeting" },
];

/** Share of people, beyond the fixed absences above, with one drawn by hash. */
export const DRAWN_ABSENCE_SHARE = 0.05;

/**
 * Share of days a person is not rostered on while at home base. Not an
 * absence -- nothing is recorded -- just the days off any roster has.
 */
export const DAY_OFF_SHARE = 0.28;

export const GIVEN_NAMES = {
  men: [
    "Marko",
    "Nikola",
    "Stefan",
    "Luka",
    "Miloš",
    "Aleksandar",
    "Nemanja",
    "Dušan",
    "Vladimir",
    "Ivan",
    "Petar",
    "Milan",
    "Đorđe",
    "Filip",
    "Lazar",
    "Vuk",
    "Bojan",
    "Dejan",
    "Goran",
    "Zoran",
    "Dragan",
    "Srđan",
    "Uroš",
    "Branko",
    "Mihajlo",
    "Ognjen",
    "Igor",
    "Andrija",
    "Jovan",
    "Predrag",
    "Nenad",
    "Danilo",
    "Veljko",
    "Strahinja",
    "Aleksa",
    "Vukašin",
    "Relja",
    "Pavle",
    "Radoš",
    "Momčilo",
  ],
  women: [
    "Jelena",
    "Milica",
    "Ana",
    "Marija",
    "Jovana",
    "Ivana",
    "Tijana",
    "Teodora",
    "Katarina",
    "Sanja",
    "Dragana",
    "Snežana",
    "Gordana",
    "Vesna",
    "Mina",
    "Sara",
    "Anđela",
    "Kristina",
    "Nevena",
    "Tamara",
    "Ljiljana",
    "Maja",
    "Nataša",
    "Danijela",
    "Aleksandra",
    "Biljana",
    "Dunja",
    "Isidora",
    "Nina",
    "Jasmina",
    "Milena",
    "Bojana",
    "Sofija",
    "Olivera",
    "Zorica",
    "Vanja",
    "Emilija",
    "Hana",
    "Lena",
    "Mila",
  ],
} as const;

export const SURNAMES: readonly string[] = [
  "Petrović",
  "Jovanović",
  "Nikolić",
  "Marković",
  "Đorđević",
  "Stojanović",
  "Ilić",
  "Stanković",
  "Pavlović",
  "Milošević",
  "Popović",
  "Đukić",
  "Kostić",
  "Tomić",
  "Živković",
  "Savić",
  "Ristić",
  "Lazić",
  "Mitrović",
  "Obradović",
  "Kovačević",
  "Simić",
  "Radovanović",
  "Vasić",
  "Todorović",
  "Lukić",
  "Milovanović",
  "Janković",
  "Stevanović",
  "Filipović",
  "Bogdanović",
  "Pešić",
  "Antić",
  "Đurić",
  "Zdravković",
  "Nedeljković",
  "Marjanović",
  "Krstić",
  "Babić",
  "Jovičić",
  "Vuković",
  "Gajić",
  "Radosavljević",
  "Milić",
  "Spasić",
  "Mladenović",
  "Aleksić",
  "Ćirić",
  "Šarić",
  "Božović",
  "Knežević",
  "Despotović",
  "Veličković",
  "Mihajlović",
  "Cvetković",
  "Ranković",
  "Dimitrijević",
  "Petković",
  "Bošković",
  "Ivanović",
  "Arsić",
  "Jeremić",
  "Lalić",
  "Matić",
  "Rakić",
];

/** Languages cabin crew add to Serbian and English, by how often they turn up. */
export const EXTRA_LANGUAGES: readonly string[] = [
  "de",
  "de",
  "fr",
  "it",
  "it",
  "ru",
  "es",
  "el",
  "tr",
  "zh",
  "ar",
];
