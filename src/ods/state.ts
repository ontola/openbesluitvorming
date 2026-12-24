import {
  getOdsCursor,
  getOdsRecord,
  listOdsRecords,
  type OdsCursorRow,
  putOdsRecord,
  setOdsCursor,
} from "../ops/store.ts";

export type { OdsCursorRow };

/** What we keep of one ODS source between runs: where the feed continues,
 * and the current `data` of every item, keyed by type and
 * `bronidentificatie`. An agenda arrives as separate records (the meeting,
 * each item, each document), so rebuilding a meeting after one item changed
 * needs the others. */
export interface OdsState {
  cursor(): Promise<OdsCursorRow | null>;
  setCursor(cursor: OdsCursorRow | null): Promise<void>;
  get(resourceType: string, bronId: string): Promise<Record<string, unknown> | null>;
  list(resourceType: string): Promise<Array<{ bronId: string; data: Record<string, unknown> }>>;
  put(resourceType: string, bronId: string, data: Record<string, unknown> | null): Promise<void>;
}

/** The ops SQLite. */
export function sqliteOdsState(sourceKey: string): OdsState {
  return {
    cursor: () => getOdsCursor(sourceKey),
    setCursor: (cursor) => setOdsCursor(sourceKey, cursor),
    get: (type, id) => getOdsRecord(sourceKey, type, id),
    list: (type) => listOdsRecords(sourceKey, type),
    put: (type, id, data) => putOdsRecord(sourceKey, type, id, data),
  };
}

/** For tests. */
export function memoryOdsState(): OdsState & { records: Map<string, Record<string, unknown>> } {
  let current: OdsCursorRow | null = null;
  const records = new Map<string, Record<string, unknown>>();
  return {
    records,
    cursor: () => Promise.resolve(current),
    setCursor: (cursor) => {
      current = cursor;
      return Promise.resolve();
    },
    get: (type, id) => Promise.resolve(records.get(`${type}|${id}`) ?? null),
    list: (type) =>
      Promise.resolve(
        [...records.entries()]
          .filter(([key]) => key.startsWith(`${type}|`))
          .map(([key, data]) => ({ bronId: key.slice(type.length + 1), data })),
      ),
    put: (type, id, data) => {
      if (data === null) records.delete(`${type}|${id}`);
      else records.set(`${type}|${id}`, data);
      return Promise.resolve();
    },
  };
}
