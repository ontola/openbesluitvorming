import type { DatabaseSync } from "node:sqlite";

/** Number of distinct live (non-deleted) entities whose id starts with the
 * prefix, e.g. "document:". Unlike the Quickwit index — which holds one row
 * per commit and re-commits the same entity on every run that touches it
 * (measured 3.5x duplication, July 2026) — this table is keyed per entity,
 * so the count is deduplicated by construction. */
export function countLiveEntities(db: DatabaseSync, idPrefix: string): number {
  // Rewritten from `entity_id LIKE ${idPrefix}%` as an explicit range scan:
  // it's the same set of rows (idPrefix is a plain literal, no wildcards),
  // but a range scan is guaranteed to use idx_export_entity_state_entity_id_op
  // regardless of SQLite version/collation quirks in the LIKE optimizer.
  const upperBound =
    idPrefix.slice(0, -1) + String.fromCharCode(idPrefix.charCodeAt(idPrefix.length - 1) + 1);
  const row = db
    .prepare(
      `SELECT COUNT(*) AS count FROM export_entity_state
       WHERE entity_id >= ? AND entity_id < ? AND op != 'delete'`,
    )
    .get(idPrefix, upperBound) as { count?: number } | undefined;
  return row?.count ?? 0;
}

/** Live entities per source under an id prefix, for the sources asked
 * about. Each source is one range over the primary key (source_key,
 * entity_id), which that index covers on its own, so no row is read: 0.3 s
 * for 5.3 million documents in 330 sources, where a single GROUP BY over the
 * entity_id index read every row and took 50 s (measured November 2026).
 * Deletes are subtracted in one pass over idx_export_entity_state_entity_id_op,
 * which carries `op`. A source without rows answers 0. */
export function countLiveEntitiesBySource(
  db: DatabaseSync,
  sourceKeys: readonly string[],
  idPrefix: string,
): Map<string, number> {
  const upperBound =
    idPrefix.slice(0, -1) + String.fromCharCode(idPrefix.charCodeAt(idPrefix.length - 1) + 1);
  const total = db.prepare(
    `SELECT COUNT(*) AS count FROM export_entity_state
     WHERE source_key = ? AND entity_id >= ? AND entity_id < ?`,
  );
  const counts = new Map<string, number>();
  for (const sourceKey of sourceKeys) {
    const row = total.get(sourceKey, idPrefix, upperBound) as { count?: number } | undefined;
    counts.set(sourceKey, row?.count ?? 0);
  }
  const deleted = db
    .prepare(
      `SELECT source_key, COUNT(*) AS count FROM export_entity_state
       WHERE entity_id >= ? AND entity_id < ? AND op = 'delete'
       GROUP BY source_key`,
    )
    .all(idPrefix, upperBound) as Array<{ source_key: string; count: number }>;
  for (const row of deleted) {
    const count = counts.get(row.source_key);
    if (count !== undefined) {
      counts.set(row.source_key, count - row.count);
    }
  }
  return counts;
}
