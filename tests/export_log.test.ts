import { DatabaseSync } from "node:sqlite";
import { buildEntityCommitEvent } from "../src/events/entity_commit.ts";
import { carryStoredExtraction } from "../src/documents/stored_extraction.ts";
import {
  EXPORT_BATCH_LIMIT_MAX,
  EXPORT_SEGMENT_MAX_RECORDS,
  ExportChangesLog,
  type ExportSegmentStorage,
  ExportStorageError,
  parseChangesCursor,
} from "../src/exports/log.ts";
import type { DocumentEntity, ExportChangeRecord } from "../src/types.ts";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(message);
  }
}

function assertEquals(actual: unknown, expected: unknown, message: string): void {
  const actualJson = JSON.stringify(actual);
  const expectedJson = JSON.stringify(expected);
  if (actualJson !== expectedJson) {
    throw new Error(`${message}\n  expected: ${expectedJson}\n  actual:   ${actualJson}`);
  }
}

class FakeStorage implements ExportSegmentStorage {
  readonly objects = new Map<string, string>();
  putCount = 0;
  failNextPut = false;

  putObject(key: string, body: Uint8Array): Promise<unknown> {
    if (this.failNextPut) {
      this.failNextPut = false;
      return Promise.reject(new Error("simulated S3 outage"));
    }
    this.putCount += 1;
    this.objects.set(key, new TextDecoder().decode(body));
    return Promise.resolve({});
  }

  getObjectText(key: string): Promise<string> {
    return Promise.resolve(this.objects.get(key) ?? "");
  }
}

function makeLog(): { log: ExportChangesLog; storage: FakeStorage } {
  const storage = new FakeStorage();
  const log = new ExportChangesLog({ db: new DatabaseSync(":memory:"), storage });
  return { log, storage };
}

function makeDocument(options: {
  sourceKey?: string;
  nativeId: string;
  name?: string;
  markdown?: string[];
}): DocumentEntity {
  const sourceKey = options.sourceKey ?? "soest";
  return {
    id: `document:notubiz:gemeente:${sourceKey}:${options.nativeId}`,
    type: "Document",
    name: options.name ?? `Document ${options.nativeId}`,
    classification: ["Raadsvoorstel"],
    original_url: `https://api.notubiz.nl/document/${options.nativeId}/1`,
    file_name: `document-${options.nativeId}.pdf`,
    content_type: "application/pdf",
    last_discussed_at: "2024-11-07T00:00:00+01:00",
    organization: `organization:nl:gemeente:${sourceKey}`,
    md_text: options.markdown ?? ["# Inhoud\n\nVolledige tekst die niet in de log hoort."],
    source_info: {
      supplier: "notubiz",
      source: sourceKey,
      organization_type: "gemeente",
      canonical_id: options.nativeId,
    },
    raw: { id: options.nativeId },
  };
}

async function commit(
  log: ExportChangesLog,
  document: DocumentEntity,
  time = "2026-07-10T12:00:00.000Z",
): Promise<ExportChangeRecord | null> {
  const event = await buildEntityCommitEvent(document, { time });
  return log.recordCommit(event);
}

Deno.test("recordCommit assigns per-source monotonic sequence numbers", async () => {
  const { log } = makeLog();

  const first = await commit(log, makeDocument({ nativeId: "1" }));
  const second = await commit(log, makeDocument({ nativeId: "2" }));
  const otherSource = await commit(log, makeDocument({ sourceKey: "haarlem", nativeId: "9" }));

  assertEquals(first?.seq, 0, "first record starts at seq 0");
  assertEquals(second?.seq, 1, "second record increments seq");
  assertEquals(otherSource?.seq, 0, "sources have independent sequences");
});

Deno.test("recordCommit dedupes unchanged content and records real changes", async () => {
  const { log } = makeLog();
  const document = makeDocument({ nativeId: "1" });

  const first = await commit(log, document);
  const reingest = await commit(log, document, "2026-07-11T09:00:00.000Z");
  const changed = await commit(log, { ...document, name: "Gewijzigde titel" });

  assert(first, "first commit is recorded");
  assertEquals(reingest, null, "re-ingesting identical content appends nothing");
  assert(changed, "changed content is recorded");
  assertEquals(changed.seq, 1, "changed content gets the next seq");
  assert(changed.content_hash !== first.content_hash, "content hash reflects the change");

  const page = await log.readChanges("soest");
  assertEquals(page.records.length, 2, "log contains exactly the two real changes");
});

Deno.test("recorded payload is compact: no md_text, raw, or page_chunks", async () => {
  const { log } = makeLog();
  const record = await commit(log, makeDocument({ nativeId: "1" }));

  assert(record, "commit is recorded");
  const payload = record.payload as Record<string, unknown>;
  assert(payload, "record carries a payload");
  assertEquals(payload.name, "Document 1", "payload keeps compact fields");
  assert(!("md_text" in payload), "payload must not inline full markdown");
  assert(!("page_chunks" in payload), "payload must not inline page chunks");
  assert(!("raw" in payload), "payload must not inline raw source data");
});

Deno.test("recordDelete writes a tombstone once and revives on re-upsert", async () => {
  const { log } = makeLog();
  const document = makeDocument({ nativeId: "1" });
  await commit(log, document);

  const unknownDelete = log.recordDelete({
    sourceKey: "soest",
    supplier: "notubiz",
    entityId: "document:notubiz:gemeente:soest:404",
    entityType: "Document",
    time: "2026-07-10T13:00:00.000Z",
  });
  assertEquals(unknownDelete, null, "deleting a never-seen entity appends nothing");

  const tombstone = log.recordDelete({
    sourceKey: "soest",
    supplier: "notubiz",
    entityId: document.id,
    entityType: "Document",
    time: "2026-07-10T13:00:00.000Z",
  });
  assert(tombstone, "delete of a known entity is recorded");
  assertEquals(tombstone.op, "delete", "tombstone has op delete");
  assertEquals(tombstone.payload, undefined, "tombstone carries no payload");

  const repeated = log.recordDelete({
    sourceKey: "soest",
    supplier: "notubiz",
    entityId: document.id,
    entityType: "Document",
  });
  assertEquals(repeated, null, "repeated delete appends nothing");

  const revived = await commit(log, document, "2026-07-12T09:00:00.000Z");
  assert(revived, "re-upsert after delete is recorded even with identical content");

  const snapshot = log.readSnapshot("soest");
  assertEquals(snapshot.records.length, 1, "revived entity is back in the snapshot");
});

Deno.test("flush publishes pending records as one NDJSON segment", async () => {
  const { log, storage } = makeLog();
  await commit(log, makeDocument({ nativeId: "1" }));
  await commit(log, makeDocument({ nativeId: "2" }));

  const flushed = await log.flush("soest");
  assertEquals(flushed.recordCount, 2, "flush reports the published record count");
  assertEquals(
    flushed.objectKey,
    "exports/soest/changes/000000000000-000000000001.ndjson",
    "segment key encodes the seq range",
  );

  const body = storage.objects.get(flushed.objectKey ?? "");
  assert(body, "segment object exists in storage");
  const lines = body
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as ExportChangeRecord);
  assertEquals(
    lines.map((line) => line.seq),
    [0, 1],
    "segment lines are ordered by seq",
  );

  const emptyFlush = await log.flush("soest");
  assertEquals(emptyFlush.recordCount, 0, "flushing with nothing pending is a no-op");
  assertEquals(storage.putCount, 1, "no-op flush writes no object");
});

Deno.test("readChanges pages across segments and the pending tail", async () => {
  const { log } = makeLog();
  await commit(log, makeDocument({ nativeId: "1" }));
  await commit(log, makeDocument({ nativeId: "2" }));
  await log.flush("soest");
  await commit(log, makeDocument({ nativeId: "3" }));
  await commit(log, makeDocument({ nativeId: "4" }));
  await log.flush("soest");
  await commit(log, makeDocument({ nativeId: "5" }));

  const all = await log.readChanges("soest");
  assertEquals(
    all.records.map((record) => record.seq),
    [0, 1, 2, 3, 4],
    "reads across both segments plus the unflushed pending tail",
  );
  assertEquals(all.nextCursor, "5", "nextCursor points past the last record");
  assertEquals(all.hasMore, false, "log is exhausted");

  const firstPage = await log.readChanges("soest", { limit: 2 });
  assertEquals(
    firstPage.records.map((record) => record.seq),
    [0, 1],
    "limit bounds the page",
  );
  assertEquals(firstPage.hasMore, true, "more records remain");

  const secondPage = await log.readChanges("soest", { cursor: firstPage.nextCursor, limit: 2 });
  assertEquals(
    secondPage.records.map((record) => record.seq),
    [2, 3],
    "cursor resumes mid-log, spanning a segment boundary",
  );

  const lastPage = await log.readChanges("soest", { cursor: secondPage.nextCursor, limit: 2 });
  assertEquals(
    lastPage.records.map((record) => record.seq),
    [4],
    "final page serves the pending tail",
  );
  assertEquals(lastPage.hasMore, false, "pagination terminates");

  const beyond = await log.readChanges("soest", { cursor: lastPage.nextCursor });
  assertEquals(beyond.records.length, 0, "cursor at head returns an empty page");
  assertEquals(beyond.nextCursor, lastPage.nextCursor, "cursor at head is stable");
  assertEquals(beyond.hasMore, false, "cursor at head reports no more records");
});

Deno.test("records survive a failed flush and are served from the pending tail", async () => {
  const { log, storage } = makeLog();
  await commit(log, makeDocument({ nativeId: "1" }));

  storage.failNextPut = true;
  let flushError: unknown;
  try {
    await log.flush("soest");
  } catch (error) {
    flushError = error;
  }
  assert(flushError, "flush propagates the storage failure");

  const page = await log.readChanges("soest");
  assertEquals(page.records.length, 1, "unflushed record is still readable");

  const retried = await log.flush("soest");
  assertEquals(retried.recordCount, 1, "next flush publishes the surviving record");
});

Deno.test("readSnapshot returns the latest state per entity with cursor paging", async () => {
  const { log } = makeLog();
  const first = makeDocument({ nativeId: "1" });
  await commit(log, first);
  await commit(log, makeDocument({ nativeId: "2" }));
  await commit(log, makeDocument({ nativeId: "3" }));
  await commit(log, { ...first, name: "Nieuwere versie" });
  log.recordDelete({
    sourceKey: "soest",
    supplier: "notubiz",
    entityId: "document:notubiz:gemeente:soest:2",
    entityType: "Document",
  });

  const firstPage = log.readSnapshot("soest", { limit: 1 });
  assertEquals(firstPage.records.length, 1, "limit bounds the snapshot page");
  assertEquals(firstPage.hasMore, true, "more snapshot entries remain");
  assertEquals(firstPage.changesCursor, "5", "changesCursor equals the log head");

  const secondPage = log.readSnapshot("soest", { cursor: firstPage.nextCursor, limit: 10 });
  assertEquals(secondPage.hasMore, false, "snapshot is exhausted");

  const entities = [...firstPage.records, ...secondPage.records];
  assertEquals(entities.length, 2, "tombstoned entity is excluded from the snapshot");
  const updated = entities.find(
    (record) => record.entity_id === "document:notubiz:gemeente:soest:1",
  );
  assertEquals(
    (updated?.payload as { name?: string } | undefined)?.name,
    "Nieuwere versie",
    "snapshot serves the latest version of an updated entity",
  );
});

Deno.test("readChanges and readSnapshot scope records to the requested source", async () => {
  const { log } = makeLog();
  await commit(log, makeDocument({ nativeId: "1" }));
  await commit(log, makeDocument({ sourceKey: "haarlem", nativeId: "1" }));
  await log.flush("soest");

  const soest = await log.readChanges("soest");
  assertEquals(soest.records.length, 1, "changes only include the requested source");
  assertEquals(soest.records[0].source_key, "soest", "record carries its source key");

  const haarlem = log.readSnapshot("haarlem");
  assertEquals(haarlem.records.length, 1, "snapshot only includes the requested source");

  const unknown = await log.readChanges("nergenshuizen");
  assertEquals(unknown.records.length, 0, "unknown source yields an empty page");
  assertEquals(unknown.hasMore, false, "unknown source reports no more records");
});

Deno.test("parseChangesCursor accepts prior nextCursor values and rejects garbage", () => {
  assertEquals(parseChangesCursor(null), 0, "missing cursor starts at the beginning");
  assertEquals(parseChangesCursor(""), 0, "empty cursor starts at the beginning");
  assertEquals(parseChangesCursor("42"), 42, "numeric cursor round-trips");

  for (const invalid of ["-1", "1.5", "abc", "1e3x"]) {
    let thrown = false;
    try {
      parseChangesCursor(invalid);
    } catch {
      thrown = true;
    }
    assert(thrown, `cursor "${invalid}" must be rejected`);
  }
});

Deno.test("limit is clamped to the documented maximum", async () => {
  const { log } = makeLog();
  for (let index = 0; index < 3; index += 1) {
    await commit(log, makeDocument({ nativeId: String(index) }));
  }

  const zeroLimit = await log.readChanges("soest", { limit: 0 });
  assertEquals(zeroLimit.records.length, 1, "limit below 1 is raised to 1");

  const hugeLimit = await log.readChanges("soest", { limit: EXPORT_BATCH_LIMIT_MAX * 10 });
  assertEquals(hugeLimit.records.length, 3, "oversized limit still returns everything available");
});

Deno.test("countLiveEntities dedupes commits and excludes deletes", async () => {
  const { log } = makeLog();

  const doc = makeDocument({ nativeId: "1" });
  await commit(log, doc);
  await commit(log, makeDocument({ nativeId: "1", markdown: ["# Nieuwe inhoud"] })); // re-commit, zelfde entiteit
  await commit(log, makeDocument({ nativeId: "2" }));
  const deleted = makeDocument({ nativeId: "3" });
  await commit(log, deleted);
  log.recordDelete({
    entityId: deleted.id,
    sourceKey: "soest",
    supplier: "notubiz",
    entityType: "Document",
    time: "2026-07-11T12:00:00.000Z",
  });

  assertEquals(log.countLiveEntities("document:"), 2, "unique live documents");
  assertEquals(log.countLiveEntities("meeting:"), 0, "prefix scopes the count");
});

Deno.test("countLiveEntitiesBySource counts one per entity per source, without deletes (#431)", async () => {
  const { log } = makeLog();

  await commit(log, makeDocument({ nativeId: "1" }));
  await commit(log, makeDocument({ nativeId: "1", markdown: ["# Nieuwe inhoud"] })); // re-commit
  await commit(log, makeDocument({ nativeId: "2" }));
  await commit(log, makeDocument({ sourceKey: "haarlem", nativeId: "1" }));
  const deleted = makeDocument({ nativeId: "3" });
  await commit(log, deleted);
  log.recordDelete({
    entityId: deleted.id,
    sourceKey: "soest",
    supplier: "notubiz",
    entityType: "Document",
    time: "2026-07-11T12:00:00.000Z",
  });

  const counts = log.countLiveEntitiesBySource(["soest", "haarlem", "elders"], "document:");
  assertEquals(counts.get("soest"), 2, "a re-commit and a delete do not add to the count");
  assertEquals(counts.get("haarlem"), 1, "each source is counted on its own");
  assertEquals(counts.get("elders"), 0, "a source without rows answers 0");
  assertEquals(
    log.countLiveEntitiesBySource(["soest"], "meeting:").get("soest"),
    0,
    "the prefix scopes the count",
  );
});

Deno.test("iterateLiveRecords yields a source's live records under a prefix", async () => {
  const { log } = makeLog();
  await commit(log, makeDocument({ nativeId: "1" }));
  await commit(log, makeDocument({ nativeId: "2" }));
  await commit(log, makeDocument({ sourceKey: "haarlem", nativeId: "9" }));

  const ids = [...log.iterateLiveRecords("soest", "document:")].map((record) => record.entity_id);
  assertEquals(
    ids,
    ["document:notubiz:gemeente:soest:1", "document:notubiz:gemeente:soest:2"],
    "only this source's documents",
  );
  assertEquals([...log.iterateLiveRecords("soest", "meeting:")], [], "no meetings, none returned");
});

Deno.test("flush cuts a large run into page-sized segments (#414)", async () => {
  const { log, storage } = makeLog();
  const total = EXPORT_SEGMENT_MAX_RECORDS * 2 + 5;
  for (let index = 0; index < total; index += 1) {
    await commit(log, makeDocument({ nativeId: String(index) }));
  }

  const flushed = await log.flush("soest");
  assertEquals(flushed.recordCount, total, "flush reports every record");
  assertEquals(storage.putCount, 3, "one object per page-sized chunk");
  for (const body of storage.objects.values()) {
    const lines = body.trim().split("\n").length;
    assert(lines <= EXPORT_SEGMENT_MAX_RECORDS, `segment holds ${lines} lines`);
  }
  assertEquals(log.listOversizedSegments().length, 0, "no oversized segment is registered");

  const seqs: number[] = [];
  let cursor: string | null = null;
  let hasMore = true;
  while (hasMore) {
    const page = await log.readChanges("soest", { cursor, limit: 700 });
    seqs.push(...page.records.map((record) => record.seq));
    cursor = page.nextCursor;
    hasMore = page.hasMore;
  }
  assertEquals(seqs.length, total, "paging reads every record once");
  assert(
    seqs.every((seq, index) => seq === index),
    "records come back in seq order across segment boundaries",
  );
});

Deno.test("splitSegment rewrites a legacy oversized segment without changing the feed", async () => {
  const storage = new FakeStorage();
  const db = new DatabaseSync(":memory:");
  const log = new ExportChangesLog({ db, storage });
  const total = EXPORT_SEGMENT_MAX_RECORDS + 300;
  for (let index = 0; index < total; index += 1) {
    await commit(log, makeDocument({ nativeId: String(index) }));
  }
  await log.flush("soest");

  // Recreate what an older flush published: the whole run as one object.
  const segments = db
    .prepare("SELECT object_key FROM export_segment WHERE source_key = 'soest' ORDER BY start_seq")
    .all() as Array<{ object_key: string }>;
  const legacyBody = segments.map((row) => storage.objects.get(row.object_key) ?? "").join("");
  const legacyKey = "exports/soest/changes/legacy.ndjson";
  storage.objects.set(legacyKey, legacyBody);
  db.exec("DELETE FROM export_segment");
  db.prepare(
    `INSERT INTO export_segment (source_key, start_seq, end_seq, object_key, record_count, created_at)
     VALUES ('soest', 0, ?, ?, ?, '2026-07-10T12:00:00.000Z')`,
  ).run(total - 1, legacyKey, total);

  const before = await log.readChanges("soest", { cursor: "950", limit: 100 });
  assertEquals(log.listOversizedSegments("soest").length, 1, "legacy segment is oversized");

  const parts = await log.splitSegment("soest", 0);
  assertEquals(parts, 2, "split into two page-sized segments");
  assertEquals(log.listOversizedSegments().length, 0, "nothing oversized remains");

  const after = await log.readChanges("soest", { cursor: "950", limit: 100 });
  assertEquals(after, before, "the same page reads the same records after the split");
  assertEquals(await log.splitSegment("soest", 0), 0, "splitting again is a no-op");
});

class StreamingStorage extends FakeStorage {
  linesRead = 0;
  failStreamFor: string | null = null;

  async *streamObjectLines(key: string): AsyncGenerator<string> {
    if (this.failStreamFor === key) {
      throw new Error(`S3 read failed for ${key}: TimeoutError: Signal timed out.`);
    }
    for (const line of (this.objects.get(key) ?? "").split("\n")) {
      this.linesRead += 1;
      yield line;
    }
  }
}

Deno.test("readChanges stops reading a legacy segment once the page is full (#429)", async () => {
  const storage = new StreamingStorage();
  const log = new ExportChangesLog({ db: new DatabaseSync(":memory:"), storage });
  // One legacy segment far larger than a page, as before #414.
  const lines = Array.from({ length: 5000 }, (_, seq) =>
    JSON.stringify({ seq, op: "upsert", id: `document:x:${seq}` }),
  );
  const key = "exports/soest/changes/000000000000-000000004999.ndjson";
  storage.objects.set(key, lines.join("\n") + "\n");
  // deno-lint-ignore no-explicit-any
  const db = (log as any).db as DatabaseSync;
  db.prepare(
    `INSERT INTO export_segment (source_key, start_seq, end_seq, object_key, record_count, created_at)
     VALUES ('soest', 0, 4999, ?, 5000, '2026-01-01T00:00:00Z')`,
  ).run(key);
  db.prepare("INSERT INTO export_head (source_key, next_seq) VALUES ('soest', 5000)").run();

  const page = await log.readChanges("soest", { cursor: "0", limit: 1 });
  assertEquals(
    page.records.map((record) => record.seq),
    [0],
    "first record from the start",
  );
  assertEquals(page.hasMore, true, "more to come");
  assert(storage.linesRead <= 2, `read ${storage.linesRead} lines for a page of one`);
});

Deno.test("readChanges reports a storage failure as ExportStorageError (#429)", async () => {
  const storage = new StreamingStorage();
  const log = new ExportChangesLog({ db: new DatabaseSync(":memory:"), storage });
  await commit(log, makeDocument({ nativeId: "1" }));
  await log.flush("soest");
  storage.failStreamFor = [...storage.objects.keys()][0];
  let caught: unknown;
  try {
    await log.readChanges("soest");
  } catch (error) {
    caught = error;
  }
  assert(caught instanceof ExportStorageError, "a storage failure is retryable");
});

Deno.test("a second import of an unchanged document appends no record (#455)", async () => {
  const { log } = makeLog();
  const keys = { markdown_key: "documents/1/v1.md", page_chunks_key: "documents/1/v1.pages.json" };
  const base = makeDocument({ nativeId: "1" });
  // The import that extracts the document has the text and what it measured.
  const extracted: DocumentEntity = {
    ...base,
    page_chunks: [{ page_number: 1, markdown: "# Inhoud" }],
    derived_content: {
      ...keys,
      page_count: 3,
      source_page_count: 3,
      extraction_quality_score: 1,
      extraction_quality_status: "good",
    },
  };
  // The next one finds the text in storage and only knows the keys.
  const cached: DocumentEntity = { ...base, md_text: undefined, derived_content: { ...keys } };
  const reimport = (document: DocumentEntity) =>
    commit(log, carryStoredExtraction(document, log.getEntityRecord("soest", document.id)));

  assert(await reimport(extracted), "the first import is recorded");
  assertEquals(await reimport(cached), null, "the second import changes nothing");
  assertEquals(await reimport(cached), null, "nor does the third");

  const renamed = await reimport({ ...cached, name: "Nieuwe titel" });
  assertEquals(renamed?.seq, 1, "a real change is still recorded");
  assertEquals(
    (renamed?.payload as DocumentEntity | undefined)?.derived_content?.page_count,
    3,
    "and keeps the page count",
  );

  const newVersion = await reimport({
    ...cached,
    name: "Nieuwe titel",
    derived_content: { markdown_key: "documents/1/v2.md" },
  });
  assertEquals(
    (newVersion?.payload as DocumentEntity | undefined)?.derived_content,
    { markdown_key: "documents/1/v2.md" },
    "facts about another version of the file are not carried over",
  );
});
