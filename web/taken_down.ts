// Entity ids that a takedown removed, for filtering search results.
//
// A takedown ingests op:"delete" markers, but a marker only shadows the old
// rows that come back in the same Quickwit response. A free-text search
// matches the old row (it has the title and text) and not the marker (it has
// neither), so the document stayed findable by its title until the Quickwit
// delete task had physically removed it. On 9 December 2026 that took more than
// a day for nine Haarlem documents. The title can itself be what had to go, so
// search drops every hit whose document is on the blocklist.
import { listDocumentBlocklist } from "../src/ops/store.ts";

const REFRESH_MS = 30_000;

let cached: Set<string> = new Set();
let loadedAt = 0;
let loading: Promise<Set<string>> | null = null;

/** Tests: use these ids and skip the database. An empty list goes back to
 * reading the blocklist. */
export function setTakenDownIdsForTest(ids: Iterable<string>): void {
  cached = new Set(ids);
  loadedAt = cached.size > 0 ? Number.POSITIVE_INFINITY : 0;
}

/** The blocklisted document ids, re-read at most every 30 seconds. A failed
 * read keeps the last set rather than failing the search. */
export function getTakenDownIds(): Promise<Set<string>> {
  if (performance.now() - loadedAt < REFRESH_MS) {
    return Promise.resolve(cached);
  }
  loading ??= listDocumentBlocklist()
    .then((entries) => {
      cached = new Set(entries.map((entry) => entry.entity_id));
      loadedAt = performance.now();
      return cached;
    })
    .catch((error) => {
      console.warn(
        `[search] blocklist read failed: ${error instanceof Error ? error.message : error}`,
      );
      return cached;
    })
    .finally(() => {
      loading = null;
    });
  return loading;
}

/** True when the hit is a taken-down document or one of its pages. */
export function isTakenDown(
  hit: { entity_id?: string; parent_entity_id?: string },
  ids: Set<string>,
): boolean {
  if (ids.size === 0) {
    return false;
  }
  return Boolean(
    (hit.entity_id && ids.has(hit.entity_id)) ||
    (hit.parent_entity_id && ids.has(hit.parent_entity_id)),
  );
}
