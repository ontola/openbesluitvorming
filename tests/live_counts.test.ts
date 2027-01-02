import { DatabaseSync } from "node:sqlite";
import {
  countLiveEntitiesBySourceOffThread,
  countLiveEntitiesOffThread,
} from "../src/exports/live_counts.ts";
import { ExportChangesLog } from "../src/exports/log.ts";

function assertEquals(actual: unknown, expected: unknown, message: string): void {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(
      `${message}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
    );
  }
}

Deno.test("the export log is counted on another thread, next to an open writer", async () => {
  const directory = await Deno.makeTempDir();
  const path = `${directory}/log.sqlite3`;
  const db = new DatabaseSync(path);
  try {
    db.exec("PRAGMA journal_mode=WAL");
    new ExportChangesLog({ db, storage: {} as never }); // creates the tables
    const insert = db.prepare(
      `INSERT INTO export_entity_state (source_key, entity_id, content_hash, op, seq, record)
       VALUES ('soest', ?, '', ?, ?, '{}')`,
    );
    insert.run("document:notubiz:gemeente:soest:1", "upsert", 1);
    insert.run("document:notubiz:gemeente:soest:2", "delete", 2);

    assertEquals(await countLiveEntitiesOffThread("document:", path), 1, "deletes do not count");
    const counts = await countLiveEntitiesBySourceOffThread(
      ["soest", "haarlem"],
      "document:",
      path,
    );
    assertEquals(
      [...counts],
      [
        ["soest", 1],
        ["haarlem", 0],
      ],
      "per source",
    );
  } finally {
    db.close();
    await Deno.remove(directory, { recursive: true });
  }
});

Deno.test("a count that fails rejects instead of ending the process", async () => {
  let message = "";
  await countLiveEntitiesOffThread("document:", "/nonexistent/log.sqlite3").catch((error) => {
    message = error.message;
  });
  assertEquals(message.length > 0, true, "the caller gets the error");
});
