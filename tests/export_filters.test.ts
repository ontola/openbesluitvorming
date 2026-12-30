import { DatabaseSync } from "node:sqlite";
import { assert, assertEquals } from "jsr:@std/assert";
import {
  EXPORT_SCAN_LIMIT,
  ExportChangesLog,
  type ExportFilter,
  type ExportSegmentStorage,
} from "../src/exports/log.ts";
import type { ExportChangeRecord } from "../src/types.ts";
import { exportResponse, parseExportOptions } from "../web/export_params.ts";

class FakeStorage implements ExportSegmentStorage {
  readonly objects = new Map<string, string>();
  onRead: (() => Promise<void>) | null = null;
  reads = 0;

  putObject(key: string, body: Uint8Array): Promise<unknown> {
    this.objects.set(key, new TextDecoder().decode(body));
    return Promise.resolve({});
  }

  async getObjectText(key: string): Promise<string> {
    this.reads += 1;
    const hook = this.onRead;
    this.onRead = null;
    await hook?.();
    return this.objects.get(key) ?? "";
  }
}

function makeLog() {
  const storage = new FakeStorage();
  const db = new DatabaseSync(":memory:");
  const log = new ExportChangesLog({ db, storage });
  const add = (type: string, id: string, time: string) =>
    log.recordRepair({
      op: "upsert",
      time,
      entity_id: `${type.toLowerCase()}:notubiz:gemeente:soest:${id}`,
      entity_type: type,
      source_key: "soest",
      supplier: "notubiz",
      content_hash: `${id}@${time}`,
      payload: { name: `${type} ${id}` },
    });
  const remove = (id: string, time: string) =>
    log.recordDelete({
      sourceKey: "soest",
      supplier: "notubiz",
      entityId: `document:notubiz:gemeente:soest:${id}`,
      entityType: "Document",
      time,
    });
  const flushAt = async (time: string) => {
    const known = (
      db.prepare("SELECT COALESCE(MAX(start_seq), -1) AS seq FROM export_segment").get() as {
        seq: number;
      }
    ).seq;
    await log.flush("soest");
    db.prepare("UPDATE export_segment SET created_at = ? WHERE start_seq > ?").run(time, known);
  };
  return { log, storage, db, add, remove, flushAt };
}

/** Follows the feed as API.md tells a client to. */
async function follow(log: ExportChangesLog, filter: ExportFilter, limit = 500) {
  const records: ExportChangeRecord[] = [];
  let cursor = "0";
  for (let pages = 1; pages <= 50; pages++) {
    const page = await log.readChanges("soest", { cursor, limit, filter });
    records.push(...page.records);
    cursor = page.nextCursor;
    if (!page.hasMore) {
      return { records, cursor, pages, head: page.headCursor };
    }
  }
  throw new Error("the feed never ended");
}

const seqs = (records: ExportChangeRecord[]) => records.map((record) => record.seq);

Deno.test("since, op and entity_type narrow the change feed (#379)", async () => {
  const { log, storage, add, remove, flushAt } = makeLog();
  add("Document", "1", "2026-12-01T10:00:00.000Z");
  add("Document", "2", "2026-12-01T10:00:00.000Z");
  await flushAt("2026-12-01T10:05:00.000Z");
  add("Motion", "1", "2026-12-10T10:00:00.000Z");
  remove("1", "2026-12-10T11:00:00.000Z");
  await flushAt("2026-12-10T11:05:00.000Z");
  remove("2", "2026-12-20T10:00:00.000Z");

  assertEquals(seqs((await follow(log, { op: "delete" })).records), [3, 4]);
  assertEquals(seqs((await follow(log, { entityTypes: ["Motion"] })).records), [2]);

  storage.reads = 0;
  const recent = await follow(log, { since: "2026-12-10T10:30:00Z" });
  assertEquals(seqs(recent.records), [3, 4]);
  assertEquals(storage.reads, 1, "the segment from before that moment is not fetched");
  assertEquals([recent.cursor, recent.head], ["5", "5"]);

  assertEquals(seqs((await follow(log, { op: "delete", since: "2026-12-15" }, 1)).records), [4]);
});

Deno.test("a since after the last change ends the feed instead of looping", async () => {
  const { log, add, flushAt } = makeLog();
  add("Document", "1", "2026-12-01T10:00:00.000Z");
  await flushAt("2026-12-01T10:05:00.000Z");
  assertEquals(await follow(log, { since: "2026-12-05" }), {
    records: [],
    cursor: "1",
    pages: 1,
    head: "1",
  });
});

Deno.test("an old segment registered again by a split does not end or loop the feed", async () => {
  const { log, add, flushAt } = makeLog();
  add("Document", "1", "2026-10-01T10:00:00.000Z");
  await flushAt("2026-11-20T10:00:00.000Z");
  add("Document", "2", "2026-10-02T10:00:00.000Z");
  await flushAt("2026-10-02T10:05:00.000Z");
  add("Document", "3", "2026-11-16T10:00:00.000Z");
  await flushAt("2026-11-16T10:05:00.000Z");
  add("Document", "4", "2026-10-03T10:00:00.000Z");
  await flushAt("2026-10-03T10:05:00.000Z");
  const result = await follow(log, { since: "2026-11-15" });
  assertEquals(seqs(result.records), [2]);
  assertEquals(result.cursor, "4");
});

Deno.test("a filter that matches little stops after a bounded number of records", async () => {
  const { log, add, remove } = makeLog();
  for (let index = 0; index < EXPORT_SCAN_LIMIT + 10; index++) {
    add("Document", String(index), "2026-12-01T10:00:00.000Z");
  }
  remove("3", "2026-12-02T10:00:00.000Z");

  const first = await log.readChanges("soest", { filter: { op: "delete" } });
  assertEquals(first.records, []);
  assertEquals([first.nextCursor, first.hasMore], [String(EXPORT_SCAN_LIMIT), true]);
  const all = await follow(log, { op: "delete" });
  assertEquals([all.records.length, all.pages], [1, 2]);
});

Deno.test("records flushed while a page is being read are not skipped", async () => {
  for (const filter of [{}, { since: "2026-12-01" }]) {
    const { log, storage, add, flushAt } = makeLog();
    add("Document", "1", "2026-12-01T10:00:00.000Z");
    await flushAt("2026-12-01T10:05:00.000Z");
    add("Document", "2", "2026-12-01T11:00:00.000Z");
    storage.onRead = async () => {
      await log.flush("soest");
      add("Document", "3", "2026-12-01T12:00:00.000Z");
    };
    assertEquals(seqs((await follow(log, filter)).records), [0, 1, 2]);
  }
});

Deno.test("the snapshot can be narrowed to types, across pages", () => {
  const { log, add } = makeLog();
  const time = "2026-12-01T10:00:00.000Z";
  for (const type of ["Recording", "Motion", "Meeting", "Document"]) {
    add(type, "1", time);
    add(type, "2", time);
  }
  const ids: string[] = [];
  let cursor = "";
  for (let hasMore = true; hasMore;) {
    const page = log.readSnapshot("soest", {
      cursor,
      limit: 1,
      entityTypes: ["Recording", "Document"],
    });
    ids.push(...page.records.map((record) => record.entity_id.replace(/:.*:/, ":")));
    cursor = page.nextCursor;
    hasMore = page.hasMore;
  }
  assertEquals(ids, ["document:1", "document:2", "recording:1", "recording:2"]);
  assertEquals(log.readSnapshot("soest").records.length, 8);
});

Deno.test("export filters are read strictly", async () => {
  const parse = (query: string, feed: "changes" | "snapshot" = "changes") =>
    parseExportOptions(new URL(`https://example.org/api/export/${feed}?${query}`), feed);

  assertEquals(parse("source=soest"), { filter: {}, includePayload: true });
  assertEquals(
    parse("since=2026-12-01T08:00:00%2B01:00&op=delete&entity_type=motion,Document&payload=none"),
    {
      filter: {
        since: "2026-12-01T07:00:00.000Z",
        op: "delete",
        entityTypes: ["Document", "Motion"],
      },
      includePayload: false,
    },
  );
  for (const query of [
    "since=gisteren",
    "since=2026-02-30",
    "since=2026-12-01T08:00:00",
    "op=remove",
    "entity_type=Motie",
    "entity_type=",
    "payload=full",
  ]) {
    const refused = parse(query);
    assert(refused instanceof Response, query);
    assertEquals(refused.status, 400);
    assertEquals((await refused.json()).code, "invalid_export_filter");
  }
  assert(parse("op=delete", "snapshot") instanceof Response, "the snapshot has no op");
});

Deno.test("an export page is gzipped for a client that asks for it", async () => {
  const records: ExportChangeRecord[] = [
    {
      seq: 0,
      op: "upsert",
      time: "2026-12-01T10:00:00.000Z",
      entity_id: "document:1",
      entity_type: "Document",
      source_key: "soest",
      supplier: "notubiz",
      payload: { name: "Raadsvoorstel ’s-Graveland" },
    },
  ];
  const respond = (encoding: string | null, includePayload = true) =>
    exportResponse(
      new Request("https://example.org/", {
        headers: encoding === null ? {} : { "accept-encoding": encoding },
      }),
      records,
      { includePayload, headers: { "x-has-more": "false" } },
    );

  const plain = respond(null);
  assertEquals(plain.headers.get("content-encoding"), null);
  const text = await plain.text();
  assertEquals(JSON.parse(text), records[0]);

  const zipped = respond("br, gzip;q=0.8");
  assertEquals(zipped.headers.get("content-encoding"), "gzip");
  assertEquals(zipped.headers.get("vary"), "Accept-Encoding");
  assertEquals(zipped.headers.get("x-has-more"), "false");
  assertEquals(
    await new Response(zipped.body!.pipeThrough(new DecompressionStream("gzip"))).text(),
    text,
  );
  assertEquals(respond("gzip;q=0, br").headers.get("content-encoding"), null);

  const bare = JSON.parse(await respond(null, false).text());
  assertEquals([bare.entity_id, "payload" in bare], ["document:1", false]);
});
