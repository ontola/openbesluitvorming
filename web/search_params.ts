/** Validation for the /api/search query string.
 *
 * Kept out of server.ts for the same reason rate_limit.ts is: importing
 * server.ts starts a listener and a scheduler, so anything that lives there is
 * only testable in production. This is pure input inspection.
 *
 * The rule these share: refuse what the API cannot honour. Every case below
 * used to be a silent HTTP 200 that did something other than what was asked
 * (#196, #199), which is harder to notice than an error and, for a consumer
 * building a report, worse than one.
 */
import { type ApiErrorCode, apiError } from "./api_errors.ts";
import { listAdminSourceOptions } from "../src/sources/index.ts";

/** The entity types /api/search accepts, exactly as documented. */
export const SEARCH_ENTITY_TYPES = ["Meeting", "Document", "Motion", "Recording"];

/** The sort orders /api/search accepts, exactly as documented.
 *
 * `relevance` was documented long before it worked: every unrecognised value,
 * that one included, fell through to the date ordering. It is implemented now
 * (`quickwitSortBy`), so this list and the API reference finally agree with
 * what the service does. */
export const SEARCH_SORTS = ["date_desc", "date_asc", "title_asc", "relevance"];

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/** `2026-02-31` parses as a shape and is still not a day. Round-tripping is the
 * cheap way to tell the two apart without a calendar table. */
function isCalendarDate(value: string): boolean {
  if (!ISO_DATE.test(value)) {
    return false;
  }
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

/** `"woord1 woord2"~10` is the proximity notation that sits next to the phrase
 * syntax in nearly every search engine. This one does not implement it, and the
 * `~10` fell straight through the phrase splitter into the loose terms, where
 * `10` was ANDed onto the query as an ordinary word.
 *
 * What makes it worth a 400 rather than a footnote is the direction of the
 * error. A slop can only *widen* a phrase, so whoever writes one expects at
 * least the bare phrase's hits. Measured on 2026-08-18: the bare phrase
 * returned 79.791 and the slop 34.107, less than half -- and the same words
 * with a loose `10` returned 35.118, which is what gave the cause away. A
 * reader concluding from that number that little has been decided on a subject
 * concludes the opposite of the truth (#224). */
const PHRASE_SLOP = /"[^"]*"~\d/;

/** Every refusal carries a code as well as a sentence. The sentence is what a
 * person reads and is free to change; the code is what a program matches on
 * and is not (#224). */
/** Parameters /api/search reads. Anything else is ignored, which is only worth
 * mentioning when it explains a request that cannot be answered. */
const KNOWN_SEARCH_PARAMS = [
  "query",
  "organization",
  "entityType",
  "sort",
  "dateFrom",
  "dateTo",
  "limit",
  "offset",
  "total",
];

function badRequest(code: ApiErrorCode, error: string, hint?: string): Response {
  return apiError(code, 400, error, hint ? { hint } : undefined);
}

/** Keys mix hyphens, underscores and neither, so a caller cannot guess which
 * one an organization uses (#372). */
function looseKey(key: string): string {
  return key.toLowerCase().replace(/[^a-z0-9]/g, "");
}

export function validateSearchParams(url: URL): Response | null {
  const entityType = url.searchParams.get("entityType")?.trim() ?? "";
  if (entityType && !SEARCH_ENTITY_TYPES.includes(entityType)) {
    // `entityType=MEETINGS` used to drop the filter and return everything, so a
    // caller asking for meetings received documents -- the opposite of the
    // request -- and could only find out by inspecting every result.
    return badRequest(
      "unknown_entity_type",
      `Onbekend entityType "${entityType}".`,
      `Geldige waarden zijn ${SEARCH_ENTITY_TYPES.join(", ")}; let op hoofdletters.`,
    );
  }

  const organization = url.searchParams.get("organization")?.trim() ?? "";
  if (organization) {
    // Checked against the list /api/sources publishes, not against getSource: a
    // source can be withdrawn from importing and still hold years of indexed
    // data that searches perfectly well. Dongen is exactly that, and getSource
    // rejects it.
    // The `all_*` collections only exist for the admin import screen. No document
    // carries such a key, so accepting one answered an exact zero (#349).
    const keys = listAdminSourceOptions()
      .filter((source) => !source.isAggregate)
      .map((source) => source.key);
    if (!keys.includes(organization)) {
      const alike = keys.filter((key) => looseKey(key) === looseKey(organization));
      return badRequest(
        "unknown_organization",
        `Onbekende organization "${organization}".`,
        alike.length > 0
          ? `Bedoel je ${alike.map((key) => `"${key}"`).join(" of ")}? Zie /api/sources voor alle keys.`
          : "Zie /api/sources voor geldige keys; deze zijn hoofdlettergevoelig.",
      );
    }
  }

  const query = url.searchParams.get("query") ?? "";
  if (PHRASE_SLOP.test(query)) {
    return badRequest(
      "unsupported_phrase_slop",
      'Nabijheidszoeken met een slop, zoals "woord1 woord2"~10, wordt niet ondersteund.',
      'Laat de `~10` weg voor een exacte frase ("woord1 woord2"), of zoek de woorden los zonder aanhalingstekens.',
    );
  }

  const sort = url.searchParams.get("sort")?.trim() ?? "";
  if (sort && !SEARCH_SORTS.includes(sort)) {
    // An unknown sort used to fall through to `date_desc`, so a caller who
    // asked for one order was answered in another with nothing saying so.
    return badRequest(
      "unknown_sort",
      `Onbekende sort "${sort}".`,
      `Geldige waarden zijn ${SEARCH_SORTS.join(", ")}.`,
    );
  }

  const total = url.searchParams.get("total")?.trim() ?? "";
  if (total && total !== "later") {
    return badRequest(
      "invalid_total",
      `Onbekende total "${total}".`,
      "De enige geldige waarde is later; laat de parameter weg om het totaal meteen te krijgen.",
    );
  }

  for (const name of ["dateFrom", "dateTo"]) {
    const raw = url.searchParams.get(name)?.trim() ?? "";
    if (!raw) {
      continue;
    }
    // The dangerous one of the three. An unreadable date was compared against
    // dates that are readable, which filtered every result away: a typo, or an
    // ISO value with a time on the end, answered HTTP 200 with zero results --
    // indistinguishable from a period in which nothing was decided.
    if (!isCalendarDate(raw)) {
      return badRequest(
        "invalid_date",
        `Parameter ${name} moet een datum in de vorm JJJJ-MM-DD zijn, kreeg "${raw}".`,
        "Alleen de kale datum wordt geaccepteerd; een tijd of tijdzone erachter niet.",
      );
    }
  }

  for (const name of ["limit", "offset"]) {
    const raw = url.searchParams.get(name);
    if (raw === null || raw.trim() === "") {
      continue;
    }
    const value = Number(raw);
    if (!Number.isInteger(value)) {
      return badRequest(
        name === "limit" ? "invalid_limit" : "invalid_offset",
        `Parameter ${name} moet een geheel getal zijn, kreeg "${raw}".`,
      );
    }
    // limit=0 and limit=-5 were clamped up to 1 and answered with a single
    // result, so a caller whose variable was accidentally zero got data back
    // instead of a signal.
    if (name === "limit" && value < 1) {
      return badRequest("invalid_limit", `Parameter limit moet minstens 1 zijn, kreeg ${value}.`);
    }
    if (name === "offset" && value < 0) {
      return badRequest(
        "invalid_offset",
        `Parameter offset kan niet negatief zijn, kreeg ${value}.`,
      );
    }
  }

  // Checked last, so a more specific refusal wins. Without either there is
  // nothing to search or browse, and the answer used to be HTTP 200 with an
  // exact zero: "there is nothing", stated with certainty, for a question that
  // was never asked. `q=` instead of `query=`
  // looked exactly like a term that matches nothing (#349).
  if (!query.trim() && !organization) {
    const unknown = [...new Set(url.searchParams.keys())].filter(
      (name) => !KNOWN_SEARCH_PARAMS.includes(name),
    );
    return badRequest(
      "missing_query",
      "Geef een query, een organization of allebei.",
      unknown.length > 0
        ? `Onbekende parameter ${unknown.map((name) => `"${name}"`).join(", ")}; de zoekterm heet \`query\`.`
        : "Een organization zonder query bladert door die bron.",
    );
  }

  return null;
}
