import { DatabaseSync } from "node:sqlite";
import { getConfigValue } from "../config.ts";
import { isTextLeftInStorage } from "../documents/stored_extraction.ts";
import { stableStringify } from "../events/entity_commit.ts";
import { compactEntityPayload } from "../quickwit/project.ts";
import { ObjectStorageClient } from "../storage/s3.ts";
import { countLiveEntities, countLiveEntitiesBySource } from "./counts.ts";
import type {
  EntityCommitEvent,
  ExportChangeRecord,
  ExportDeleteReason,
  ExportPage,
  WooziEntity,
} from "../types.ts";

export const EXPORT_BATCH_LIMIT_MAX = 1000;
export const EXPORT_BATCH_LIMIT_DEFAULT = 500;
/** Most records one published changes segment holds: one full page. */
export const EXPORT_SEGMENT_MAX_RECORDS = EXPORT_BATCH_LIMIT_MAX;

/** Most records one filtered changes page looks at. A filter that matches
 * almost nothing would otherwise read a source's whole log for one page; now
 * the page comes back short, or empty, with a cursor to go on from. */
export const EXPORT_SCAN_LIMIT = 5000;

export interface ExportFilter {
  /** ISO time: only records from this moment on. */
  since?: string;
  op?: ExportChangeRecord["op"];
  entityTypes?: readonly string[];
}

/** Structural subset of ObjectStorageClient so tests can use an in-memory fake. */
export interface ExportSegmentStorage {
  putObject(key: string, body: Uint8Array, options?: { contentType?: string }): Promise<unknown>;
  getObjectText(key: string): Promise<string>;
  /** Lines of an object as they arrive, so a page can stop reading early
   * (#429). Optional: without it a segment is read whole. */
  streamObjectLines?(key: string): AsyncIterable<string>;
}

/** Object storage did not hand over a changes segment. Retrying later makes
 * sense; the caller is told so with a 503, not the storage key (#429). */
export class ExportStorageError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "ExportStorageError";
  }
}

export interface ExportChangesPage extends ExportPage {
  /** The end of the log: the cursor of a client that has read everything. */
  headCursor: string;
}

export interface ExportSnapshotPage extends ExportPage {
  /** Cursor to start following /changes from after consuming this snapshot.
   * Take the value from the FIRST page: it is captured before the page rows
   * are read, so replaying changes from it cannot miss concurrent writes. */
  changesCursor: string;
}

function clampLimit(value: number | undefined): number {
  if (!Number.isFinite(value ?? NaN)) {
    return EXPORT_BATCH_LIMIT_DEFAULT;
  }
  return Math.max(1, Math.min(Math.floor(value as number), EXPORT_BATCH_LIMIT_MAX));
}

export function parseChangesCursor(value: string | null | undefined): number {
  if (value === null || value === undefined || value === "") {
    return 0;
  }
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new Error(`Invalid changes cursor: ${value}`);
  }
  return parsed;
}

/** Compares as stored: through JSON, so an undefined field equals an absent one. */
function samePayload(stored: unknown, incoming: unknown): boolean {
  return stableStringify(stored) === stableStringify(JSON.parse(JSON.stringify(incoming)));
}

function padSeq(seq: number): string {
  return String(seq).padStart(12, "0");
}

/**
 * Append-only, per-source export changes log.
 *
 * Entity commits are deduplicated on content_hash (a re-ingest of unchanged
 * data appends nothing), assigned a per-source monotonic sequence number, and
 * buffered in SQLite (`export_pending`). `flush()` publishes buffered records
 * as immutable NDJSON segment objects in object storage and registers them in
 * `export_segment`. Unflushed records are still served (pending tail), so a
 * crash before flush loses nothing.
 *
 * `export_entity_state` keeps the latest record per entity, which makes the
 * snapshot endpoint a simple ordered scan.
 */
export class ExportChangesLog {
  private readonly db: DatabaseSync;
  private readonly storage: ExportSegmentStorage;
  private readonly flushLocks = new Map<string, Promise<unknown>>();

  constructor(options: { db: DatabaseSync; storage: ExportSegmentStorage }) {
    this.db = options.db;
    this.storage = options.storage;
    // Same contention as the ops database (see src/ops/store.ts): every
    // worker writes here on each entity commit, and 5s was not enough to
    // outlast the write lock when the whole backfill fleet ran at once.
    this.db.exec("PRAGMA busy_timeout=30000");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS export_head (
        source_key TEXT PRIMARY KEY,
        next_seq INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS export_entity_state (
        source_key TEXT NOT NULL,
        entity_id TEXT NOT NULL,
        content_hash TEXT,
        seq INTEGER NOT NULL,
        op TEXT NOT NULL,
        record TEXT NOT NULL,
        PRIMARY KEY (source_key, entity_id)
      );
      CREATE TABLE IF NOT EXISTS export_pending (
        source_key TEXT NOT NULL,
        seq INTEGER NOT NULL,
        record TEXT NOT NULL,
        PRIMARY KEY (source_key, seq)
      );
      CREATE TABLE IF NOT EXISTS export_segment (
        source_key TEXT NOT NULL,
        start_seq INTEGER NOT NULL,
        end_seq INTEGER NOT NULL,
        object_key TEXT NOT NULL,
        record_count INTEGER NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (source_key, start_seq)
      );
      -- Covers countLiveEntities' prefix range scan (see below): without it,
      -- the query fell back to a full table scan, which at production scale
      -- (3.9M rows, July 2026) took 100+ seconds and -- because node:sqlite's
      -- DatabaseSync calls are synchronous -- stalled every other request on
      -- the single request-handling thread for the same duration.
      CREATE INDEX IF NOT EXISTS idx_export_entity_state_entity_id_op
        ON export_entity_state (entity_id, op);
    `);
  }

  /** See `countLiveEntities` in counts.ts. Blocks the thread while it runs. */
  countLiveEntities(idPrefix: string): number {
    return countLiveEntities(this.db, idPrefix);
  }

  /** See `countLiveEntitiesBySource` in counts.ts. Blocks the thread while it runs. */
  countLiveEntitiesBySource(sourceKeys: readonly string[], idPrefix: string): Map<string, number> {
    return countLiveEntitiesBySource(this.db, sourceKeys, idPrefix);
  }

  /** Record an entity commit. Returns the appended record, or null when the
   * commit is a no-op: content_hash unchanged since the previous record, or a
   * document whose text stayed in storage and whose exported fields are all
   * the same. The hash covers the text, so it differs between the import that
   * extracted a document and the next one, which does not read the text back;
   * that difference says nothing about the document (#455). */
  recordCommit(event: EntityCommitEvent<WooziEntity>): ExportChangeRecord | null {
    if (event.data.payload && isTextLeftInStorage(event.data.payload)) {
      const previous = this.getEntityRecord(event.data.source.source, event.data.entity_id);
      if (
        previous?.op === "upsert" &&
        samePayload(previous.payload, compactEntityPayload(event.data.payload))
      ) {
        return null;
      }
    }
    const record: ExportChangeRecord = {
      seq: 0,
      op: event.data.op,
      time: event.time,
      entity_id: event.data.entity_id,
      entity_type: event.data.entity_type,
      source_key: event.data.source.source,
      supplier: event.data.source.supplier,
      commit_id: event.data.commit_id,
      content_hash: event.data.content_hash,
      schema_version: event.data.schema_version,
      payload: event.data.op === "delete" ? undefined : compactEntityPayload(event.data.payload),
    };
    return this.append(record);
  }

  /** Record a tombstone for an entity that disappeared at the source or was
   * taken down. Deduplicated: deleting an already-deleted (or never-seen)
   * entity appends nothing. */
  recordDelete(options: {
    sourceKey: string;
    supplier: string;
    entityId: string;
    entityType: string;
    time?: string;
    reason?: ExportDeleteReason;
    meetingId?: string;
  }): ExportChangeRecord | null {
    return this.append({
      seq: 0,
      op: "delete",
      time: options.time ?? new Date().toISOString(),
      entity_id: options.entityId,
      entity_type: options.entityType,
      source_key: options.sourceKey,
      supplier: options.supplier,
      ...(options.reason ? { reason: options.reason } : {}),
      ...(options.meetingId ? { meeting_id: options.meetingId } : {}),
    });
  }

  /** Append a corrected version of a stored record, for repairs that fix
   * data in the log without a new import. The caller supplies the new payload
   * and its content hash; the usual deduplication applies, so a repair that
   * changes nothing appends nothing. */
  recordRepair(record: Omit<ExportChangeRecord, "seq">): ExportChangeRecord | null {
    return this.append({ ...record, seq: 0 });
  }

  private append(record: ExportChangeRecord): ExportChangeRecord | null {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const existing = this.db
        .prepare(
          "SELECT content_hash, op FROM export_entity_state WHERE source_key = ? AND entity_id = ?",
        )
        .get(record.source_key, record.entity_id) as
        | { content_hash: string | null; op: string }
        | undefined;

      if (record.op === "delete") {
        if (!existing || existing.op === "delete") {
          this.db.exec("ROLLBACK");
          return null;
        }
      } else if (
        existing &&
        existing.op === "upsert" &&
        existing.content_hash === record.content_hash
      ) {
        this.db.exec("ROLLBACK");
        return null;
      }

      const head = this.db
        .prepare("SELECT next_seq FROM export_head WHERE source_key = ?")
        .get(record.source_key) as { next_seq: number } | undefined;
      const seq = head?.next_seq ?? 0;
      const appended: ExportChangeRecord = { ...record, seq };
      const serialized = JSON.stringify(appended);

      this.db
        .prepare(
          `INSERT INTO export_head (source_key, next_seq) VALUES (?, ?)
           ON CONFLICT(source_key) DO UPDATE SET next_seq = excluded.next_seq`,
        )
        .run(record.source_key, seq + 1);
      this.db
        .prepare("INSERT INTO export_pending (source_key, seq, record) VALUES (?, ?, ?)")
        .run(record.source_key, seq, serialized);
      this.db
        .prepare(
          `INSERT INTO export_entity_state (source_key, entity_id, content_hash, seq, op, record)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(source_key, entity_id) DO UPDATE SET
             content_hash = excluded.content_hash,
             seq = excluded.seq,
             op = excluded.op,
             record = excluded.record`,
        )
        .run(
          record.source_key,
          record.entity_id,
          record.content_hash ?? null,
          seq,
          record.op,
          serialized,
        );

      this.db.exec("COMMIT");
      return appended;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /** Publish all pending records for a source as one immutable NDJSON segment
   * object. Safe to call when nothing is pending. Serialized per source so
   * concurrent runs cannot publish overlapping segments. */
  async flush(sourceKey: string): Promise<{ recordCount: number; objectKey?: string }> {
    const previous = this.flushLocks.get(sourceKey) ?? Promise.resolve();
    const task = previous.catch(() => undefined).then(() => this.flushNow(sourceKey));
    this.flushLocks.set(sourceKey, task);
    try {
      return await task;
    } finally {
      if (this.flushLocks.get(sourceKey) === task) {
        this.flushLocks.delete(sourceKey);
      }
    }
  }

  private async flushNow(sourceKey: string): Promise<{ recordCount: number; objectKey?: string }> {
    const rows = this.db
      .prepare("SELECT seq, record FROM export_pending WHERE source_key = ? ORDER BY seq")
      .all(sourceKey) as Array<{ seq: number; record: string }>;
    if (rows.length === 0) {
      return { recordCount: 0 };
    }

    // A backfill run can buffer tens of thousands of records before its one
    // flush. Published as a single object, every changes page that touched it
    // downloaded and scanned the whole thing (10 to 20 s a page, #414). Cut
    // the run into segments no larger than a page, so a page reads at most
    // two small objects.
    const segments: Array<{ startSeq: number; endSeq: number; objectKey: string; count: number }> =
      [];
    for (let offset = 0; offset < rows.length; offset += EXPORT_SEGMENT_MAX_RECORDS) {
      const chunk = rows.slice(offset, offset + EXPORT_SEGMENT_MAX_RECORDS);
      segments.push(await this.putSegment(sourceKey, chunk));
    }

    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const segment of segments) {
        this.registerSegment(sourceKey, segment);
      }
      this.db
        .prepare("DELETE FROM export_pending WHERE source_key = ? AND seq <= ?")
        .run(sourceKey, rows[rows.length - 1].seq);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }

    return { recordCount: rows.length, objectKey: segments[0].objectKey };
  }

  private async putSegment(
    sourceKey: string,
    rows: Array<{ seq: number; record: string }>,
  ): Promise<{ startSeq: number; endSeq: number; objectKey: string; count: number }> {
    const startSeq = rows[0].seq;
    const endSeq = rows[rows.length - 1].seq;
    const objectKey = `exports/${sourceKey}/changes/${padSeq(startSeq)}-${padSeq(endSeq)}.ndjson`;
    const body = rows.map((row) => row.record).join("\n") + "\n";
    await this.storage.putObject(objectKey, new TextEncoder().encode(body), {
      contentType: "application/x-ndjson",
    });
    return { startSeq, endSeq, objectKey, count: rows.length };
  }

  private registerSegment(
    sourceKey: string,
    segment: { startSeq: number; endSeq: number; objectKey: string; count: number },
  ): void {
    this.db
      .prepare(
        `INSERT INTO export_segment (source_key, start_seq, end_seq, object_key, record_count, created_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(source_key, start_seq) DO UPDATE SET
           end_seq = excluded.end_seq,
           object_key = excluded.object_key,
           record_count = excluded.record_count,
           created_at = excluded.created_at`,
      )
      .run(
        sourceKey,
        segment.startSeq,
        segment.endSeq,
        segment.objectKey,
        segment.count,
        new Date().toISOString(),
      );
  }

  /** Segments published before flush cut runs into pages, larger than
   * EXPORT_SEGMENT_MAX_RECORDS. */
  listOversizedSegments(sourceKey?: string): Array<{
    sourceKey: string;
    startSeq: number;
    endSeq: number;
    objectKey: string;
    recordCount: number;
  }> {
    const rows = this.db
      .prepare(
        `SELECT source_key, start_seq, end_seq, object_key, record_count FROM export_segment
         WHERE record_count > ? AND (? IS NULL OR source_key = ?)
         ORDER BY source_key, start_seq`,
      )
      .all(EXPORT_SEGMENT_MAX_RECORDS, sourceKey ?? null, sourceKey ?? null) as Array<{
      source_key: string;
      start_seq: number;
      end_seq: number;
      object_key: string;
      record_count: number;
    }>;
    return rows.map((row) => ({
      sourceKey: row.source_key,
      startSeq: row.start_seq,
      endSeq: row.end_seq,
      objectKey: row.object_key,
      recordCount: row.record_count,
    }));
  }

  /** Rewrite one oversized segment as page-sized segments covering the same
   * seq range. The records and their order do not change, so a client in the
   * middle of the feed keeps reading the same lines. The old object is left in
   * storage; nothing references it once the new rows are committed. */
  async splitSegment(sourceKey: string, startSeq: number): Promise<number> {
    const row = this.db
      .prepare(
        "SELECT end_seq, object_key, record_count FROM export_segment WHERE source_key = ? AND start_seq = ?",
      )
      .get(sourceKey, startSeq) as
      | { end_seq: number; object_key: string; record_count: number }
      | undefined;
    if (!row || row.record_count <= EXPORT_SEGMENT_MAX_RECORDS) {
      return 0;
    }

    const text = await this.storage.getObjectText(row.object_key);
    const lines: Array<{ seq: number; record: string }> = [];
    for (const line of text.split("\n")) {
      const trimmed = line.trim();
      if (trimmed) {
        lines.push({ seq: (JSON.parse(trimmed) as ExportChangeRecord).seq, record: trimmed });
      }
    }
    if (
      lines.length !== row.record_count ||
      lines[0].seq !== startSeq ||
      lines[lines.length - 1].seq !== row.end_seq
    ) {
      throw new Error(
        `Segment ${row.object_key} does not match its registration ` +
          `(${lines.length} lines, expected ${row.record_count} for ${startSeq}-${row.end_seq})`,
      );
    }

    const segments: Array<{ startSeq: number; endSeq: number; objectKey: string; count: number }> =
      [];
    for (let offset = 0; offset < lines.length; offset += EXPORT_SEGMENT_MAX_RECORDS) {
      segments.push(
        await this.putSegment(sourceKey, lines.slice(offset, offset + EXPORT_SEGMENT_MAX_RECORDS)),
      );
    }

    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const segment of segments) {
        this.registerSegment(sourceKey, segment);
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    return segments.length;
  }

  private headNextSeq(sourceKey: string): number {
    const head = this.db
      .prepare("SELECT next_seq FROM export_head WHERE source_key = ?")
      .get(sourceKey) as { next_seq: number } | undefined;
    return head?.next_seq ?? 0;
  }

  /** A segment's lines, streamed where the storage can: a page stops reading
   * as soon as it is full, instead of downloading every record of a legacy
   * segment first (#429). */
  private async *segmentLines(objectKey: string): AsyncGenerator<string> {
    if (this.storage.streamObjectLines) {
      yield* this.storage.streamObjectLines(objectKey);
      return;
    }
    const text = await this.storage.getObjectText(objectKey);
    yield* text.split("\n");
  }

  /** Read change records with seq >= cursor, oldest first, from published
   * segments plus the unflushed pending tail. With a filter the cursor still
   * moves past every record that was looked at, so a page can hold fewer
   * records than `limit`, or none, while `hasMore` is true. */
  async readChanges(
    sourceKey: string,
    options: { cursor?: string | null; limit?: number; filter?: ExportFilter } = {},
  ): Promise<ExportChangesPage> {
    const { since, op, entityTypes } = options.filter ?? {};
    const sinceMs = since ? Date.parse(since) : null;
    const sinceIso = since ? new Date(since).toISOString() : "";
    const limit = clampLimit(options.limit);
    const records: ExportChangeRecord[] = [];
    let nextCursor = parseChangesCursor(options.cursor);
    let scanned = 0;
    const isFull = () => records.length >= limit || scanned >= EXPORT_SCAN_LIMIT;
    const take = (record: ExportChangeRecord): void => {
      scanned += 1;
      nextCursor = record.seq + 1;
      if (
        (sinceMs === null || Date.parse(record.time) >= sinceMs) &&
        (!op || record.op === op) &&
        (!entityTypes || entityTypes.includes(record.entity_type))
      ) {
        records.push(record);
      }
    };

    // Head and tail are read before the segments: a flush in between then
    // shows its records twice instead of not at all.
    const firstPending = this.db
      .prepare(
        `SELECT COALESCE(
           (SELECT MIN(seq) FROM export_pending WHERE source_key = ?),
           (SELECT next_seq FROM export_head WHERE source_key = ?), 0) AS seq`,
      )
      .get(sourceKey, sourceKey) as { seq: number };
    // A segment is registered after its records were written, so one
    // registered before `since` holds nothing the caller asked for. Splitting
    // an old segment registers it again: then it is read and filtered.
    const segments = this.db
      .prepare(
        `SELECT start_seq, object_key FROM export_segment
         WHERE source_key = ? AND end_seq >= ? AND created_at >= ? ORDER BY start_seq`,
      )
      .all(sourceKey, nextCursor, sinceIso) as Array<{ start_seq: number; object_key: string }>;
    if (since) {
      // Step over the segments left out, or a client with an empty page would
      // get its own cursor back and ask the same thing for ever.
      nextCursor = Math.max(
        nextCursor,
        Math.min(firstPending.seq, segments[0]?.start_seq ?? firstPending.seq),
      );
    }

    for (const segment of segments) {
      if (isFull()) {
        break;
      }
      try {
        for await (const line of this.segmentLines(segment.object_key)) {
          const trimmed = line.trim();
          if (!trimmed) {
            continue;
          }
          const record = JSON.parse(trimmed) as ExportChangeRecord;
          if (record.seq < nextCursor) {
            continue;
          }
          take(record);
          if (isFull()) {
            break;
          }
        }
      } catch (error) {
        if (error instanceof SyntaxError) {
          throw error;
        }
        throw new ExportStorageError(
          `Reading changes segment ${segment.object_key} failed: ${
            error instanceof Error ? error.message : String(error)
          }`,
          { cause: error },
        );
      }
    }

    if (!isFull()) {
      const pendingRows = this.db
        .prepare(
          `SELECT record FROM export_pending
           WHERE source_key = ? AND seq >= ? ORDER BY seq LIMIT ?`,
        )
        .all(
          sourceKey,
          nextCursor,
          options.filter ? EXPORT_SCAN_LIMIT - scanned : limit - records.length,
        ) as Array<{ record: string }>;
      // An import can flush while the segments above were being read. Its
      // records are then in a segment this page did not see: stop before them.
      const flushedMeanwhile =
        pendingRows.length > 0 &&
        this.db
          .prepare(
            `SELECT 1 FROM export_segment
             WHERE source_key = ? AND start_seq >= ? AND created_at >= ? LIMIT 1`,
          )
          .get(sourceKey, nextCursor, sinceIso) !== undefined;
      for (const row of pendingRows) {
        if (flushedMeanwhile || isFull()) {
          break;
        }
        take(JSON.parse(row.record) as ExportChangeRecord);
      }
    }

    const head = this.headNextSeq(sourceKey);
    return {
      records,
      nextCursor: String(nextCursor),
      hasMore: nextCursor < head,
      headCursor: String(head),
    };
  }

  /** Every live entity id of a source under an id prefix, without parsing a
   * single record. Ids are `<type>:<supplier>:<orgType>:<key>:<native>`, so
   * `document:` selects a source's documents as one primary-key range. The
   * coverage check compares this against what the supplier lists. */
  listEntityIds(sourceKey: string, prefix: string): string[] {
    const rows = this.db
      .prepare(
        `SELECT entity_id FROM export_entity_state
         WHERE source_key = ? AND op = 'upsert' AND entity_id >= ? AND entity_id < ?
         ORDER BY entity_id`,
      )
      .all(sourceKey, prefix, `${prefix}\uffff`) as Array<{ entity_id: string }>;
    return rows.map((row) => row.entity_id);
  }

  /** Live records of a source under an id prefix, one at a time so a source of
   * millions of rows is never held in memory. Parses every record in the range,
   * so it is for a job that runs in the worker or a script, not a request. */
  *iterateLiveRecords(sourceKey: string, prefix: string): Generator<ExportChangeRecord> {
    const statement = this.db.prepare(
      `SELECT record FROM export_entity_state
       WHERE source_key = ? AND op = 'upsert' AND entity_id >= ? AND entity_id < ?`,
    );
    for (const row of statement.iterate(sourceKey, prefix, `${prefix}\uffff`) as Iterable<{
      record: string;
    }>) {
      yield JSON.parse(row.record) as ExportChangeRecord;
    }
  }

  /** The latest record for one entity, tombstone included, or null when the
   * entity was never exported. */
  getEntityRecord(sourceKey: string, entityId: string): ExportChangeRecord | null {
    const row = this.db
      .prepare("SELECT record FROM export_entity_state WHERE source_key = ? AND entity_id = ?")
      .get(sourceKey, entityId) as { record: string } | undefined;
    return row ? (JSON.parse(row.record) as ExportChangeRecord) : null;
  }

  /** Which of `entityIds` a live entity of the source under one of `prefixes`
   * still mentions in its record, e.g. a meeting that lists a document among
   * its attachments. One pass over those rows, whatever the number of ids. */
  findReferencedEntityIds(sourceKey: string, entityIds: string[], prefixes: string[]): Set<string> {
    const pending = new Set(entityIds);
    const referenced = new Set<string>();
    for (const prefix of prefixes) {
      if (pending.size === 0) {
        break;
      }
      const statement = this.db.prepare(
        `SELECT record FROM export_entity_state
         WHERE source_key = ? AND op = 'upsert' AND entity_id >= ? AND entity_id < ?`,
      );
      for (const row of statement.iterate(sourceKey, prefix, `${prefix}￿`) as Iterable<{
        record: string;
      }>) {
        for (const entityId of pending) {
          if (row.record.includes(JSON.stringify(entityId))) {
            referenced.add(entityId);
            pending.delete(entityId);
          }
        }
        if (pending.size === 0) {
          break;
        }
      }
    }
    return referenced;
  }

  /** When each source's change feed last grew, for every source at once: the
   * newest segment's flush time, or the newest unflushed record's commit time
   * when that is later. "Last modified" in the DCAT catalogue. The feed is
   * deduplicated on content, so a run or a reindex that changed nothing does
   * not move it. Splitting an oversized segment re-registers it and does move
   * it; that is maintenance and rare. Both tables are small next to
   * export_entity_state, so this stays a cheap scan. */
  lastChangeTimes(): Map<string, string> {
    const rows = this.db
      .prepare(
        `SELECT source_key, MAX(changed_at) AS changed_at FROM (
           SELECT source_key, MAX(created_at) AS changed_at FROM export_segment GROUP BY source_key
           UNION ALL
           SELECT source_key, MAX(json_extract(record, '$.time')) AS changed_at
             FROM export_pending GROUP BY source_key
         ) GROUP BY source_key`,
      )
      .all() as Array<{ source_key: string; changed_at: string | null }>;
    const times = new Map<string, string>();
    for (const row of rows) {
      if (row.changed_at) {
        times.set(row.source_key, row.changed_at);
      }
    }
    return times;
  }

  /** Read the current state per entity (latest upsert record, tombstones
   * excluded), ordered by entity_id. Cursor is the last entity_id of the
   * previous page. */
  readSnapshot(
    sourceKey: string,
    options: { cursor?: string | null; limit?: number; entityTypes?: readonly string[] } = {},
  ): ExportSnapshotPage {
    const limit = clampLimit(options.limit);
    const afterEntityId = options.cursor ?? "";
    const changesCursor = String(this.headNextSeq(sourceKey));

    // An entity id starts with its type, so a type is one primary-key range.
    // One query per range: a single query with a filter would walk past every
    // document of a source to reach its motions.
    const prefixes = options.entityTypes?.map((type) => `${type.toLowerCase()}:`).sort() ?? [""];
    const rows: Array<{ entity_id: string; record: string }> = [];
    for (const prefix of prefixes) {
      if (rows.length > limit) {
        break;
      }
      rows.push(
        ...(this.db
          .prepare(
            `SELECT entity_id, record FROM export_entity_state
             WHERE source_key = ? AND op = 'upsert'
               AND entity_id > ? AND entity_id < ?
             ORDER BY entity_id LIMIT ?`,
          )
          .all(
            sourceKey,
            afterEntityId > prefix ? afterEntityId : prefix,
            `${prefix}\uffff`,
            limit + 1 - rows.length,
          ) as Array<{ entity_id: string; record: string }>),
      );
    }

    const hasMore = rows.length > limit;
    const page = rows.slice(0, limit);
    const records = page.map((row) => JSON.parse(row.record) as ExportChangeRecord);
    const nextCursor = page.length > 0 ? page[page.length - 1].entity_id : afterEntityId;

    return { records, nextCursor, hasMore, changesCursor };
  }
}

export function exportLogPath(): Promise<string> {
  return getConfigValue("WOOZI_EXPORT_LOG_PATH", "./woozi-export-log.sqlite3");
}

let exportLogPromise: Promise<ExportChangesLog> | null = null;

/** Shared export log wired to the configured SQLite path and object storage.
 * Used by both the ingest worker (writes) and the web server (reads). */
export function getExportLog(): Promise<ExportChangesLog> {
  if (!exportLogPromise) {
    exportLogPromise = (async () => {
      const path = await exportLogPath();
      const directory = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
      if (directory) {
        await Deno.mkdir(directory, { recursive: true }).catch(() => undefined);
      }
      const db = new DatabaseSync(path);
      db.exec("PRAGMA journal_mode=WAL");
      // See src/ops/store.ts for the reasoning; this file sees the heavier
      // write rate of the two (one commit per entity, not per run).
      db.exec("PRAGMA synchronous=NORMAL");
      db.exec("PRAGMA wal_autocheckpoint=4000");
      const storage = await ObjectStorageClient.fromEnvironment();
      return new ExportChangesLog({ db, storage });
    })();
  }
  return exportLogPromise;
}
