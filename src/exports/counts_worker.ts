/** Runs the export log counts on a thread of their own.
 *
 * node:sqlite is synchronous and these counts walk millions of index entries.
 * On the web server's only thread that froze every request for a minute, each
 * time the status answer was refreshed (28 December 2026). */
import { DatabaseSync } from "node:sqlite";
import { countLiveEntities, countLiveEntitiesBySource } from "./counts.ts";
import type { CountRequest, CountResponse } from "./live_counts.ts";

const scope = self as unknown as {
  onmessage: ((event: MessageEvent<CountRequest>) => void) | null;
  postMessage(message: CountResponse): void;
};

scope.onmessage = ({ data }) => {
  try {
    const db = new DatabaseSync(data.path, { readOnly: true });
    try {
      db.exec("PRAGMA busy_timeout=30000");
      scope.postMessage({
        value: data.sourceKeys
          ? countLiveEntitiesBySource(db, data.sourceKeys, data.idPrefix)
          : countLiveEntities(db, data.idPrefix),
      });
    } finally {
      db.close();
    }
  } catch (error) {
    scope.postMessage({ error: error instanceof Error ? error.message : String(error) });
  }
};
