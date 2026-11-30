import { __test__, staleFutureDateClause } from "../web/search_api.ts";

/** The guard needs the mapped datetime field, as the date sort does. */
Deno.env.set("WOOZI_PROJECTION_VERSION", "search-v4");

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(message);
  }
}

/** Schiermonnikoog's 2099 rows predate the projection fix and keep heading
 * date-sorted lists, because their corrected siblings fall outside the scan
 * batch that would supersede them (VNG weekly check, 30 November 2026). */
Deno.test("search leaves out rows dated beyond the plausibility horizon", () => {
  const clause = staleFutureDateClause(new Date("2026-11-30T10:00:00Z"));
  assert(clause === "NOT start_date:[2028-12-01T00:00:00Z TO *]", `unexpected clause: ${clause}`);
  for (const query of [
    __test__.buildQuickwitQuery("", "schiermonnikoog", ""),
    __test__.buildQuickwitQuery("raad", "", "Document", "2026-01-01", "2026-12-31"),
  ]) {
    assert(query.includes(" AND NOT start_date:["), `stale rows must be excluded: ${query}`);
  }
});

Deno.test("a date the projection still accepts stays below the bound", () => {
  // Projected just now, two years ahead to the hour: the latest date a fresh
  // row can carry. It must not be mistaken for a stale one.
  const now = new Date("2026-11-30T23:30:00Z");
  const latestAccepted = new Date("2028-11-30T23:30:00Z");
  const bound = staleFutureDateClause(now)!.match(/\[(\S+) TO/)![1];
  assert(latestAccepted.getTime() < new Date(bound).getTime(), `bound ${bound} too tight`);
});
