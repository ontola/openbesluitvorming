import {
  type CachedStorage,
  materializeDocument,
  materializeInlineText,
} from "../documents/process.ts";
import { canonicalDocumentId, canonicalMeetingId } from "../ids.ts";
import { ObjectStorageClient } from "../storage/s3.ts";
import type {
  DocumentEntity,
  ExtractedEntity,
  ExtractionBundle,
  ExtractionIssue,
  IngestExecutionMode,
  OdsSourceDefinition,
} from "../types.ts";
import { mapLimit } from "../util/map_limit.ts";
import { MAX_PAGES_PER_RUN, OdsClient, type OdsFeedRecord } from "./client.ts";
import { normalizeOdsMeeting, type OdsItem, odsNativeId, refId, refIds } from "./normalize.ts";
import { isPublicHttpsUrl } from "./sources.ts";
import { type OdsCursorRow, type OdsState, sqliteOdsState } from "./state.ts";

const DEFAULT_DOCUMENT_CONCURRENCY = 3;
const MAX_REDIRECTS = 3;

const VERGADERING = "Vergadering";
const AGENDAPUNT = "Agendapunt";
const INFORMATIEOBJECT = "Informatieobject";

/** What an ODS run asks the ingest to do after it has written the entities:
 * take back what the source withdrew, then remember how far it read. */
export interface OdsRunOutcome {
  /** Documents the feed marked `delete` or `redact`. */
  retractDocuments: Array<{ entityId: string; meetingId: string }>;
  /** Meetings the feed marked `delete` or `redact`. */
  retractMeetings: string[];
  /** Stores what was read and the cursor. Call it only once everything above
   * is written: until then the next run reads the same rows again, which is
   * harmless because every step is idempotent. */
  commit(): Promise<void>;
}

export type OdsExtractionBundle = ExtractionBundle & { ods: OdsRunOutcome };

/** Downloads a document a feed names, refusing every hop that is not a public
 * https address: the URL came from the source, and a redirect could
 * otherwise point the worker at something inside our own network. */
export async function downloadOdsDocument(
  url: string,
  fetcher: typeof fetch = fetch,
): Promise<Uint8Array> {
  let current = url;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    if (!isPublicHttpsUrl(current)) {
      throw new Error(`Refusing to download a non-public address (${current})`);
    }
    const response = await fetcher(current, {
      redirect: "manual",
      signal: AbortSignal.timeout(90_000),
      headers: { "user-agent": "woozi/0.1", accept: "*/*" },
    });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      await response.body?.cancel();
      if (!location) {
        throw new Error(`Redirect without a location for ${current}`);
      }
      current = new URL(location, current).toString();
      continue;
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`Request failed ${response.status} for ${current}`);
    }
    return new Uint8Array(await response.arrayBuffer());
  }
  throw new Error(`Too many redirects for ${url}`);
}

/** The feed's items as they will be after this run, without writing them
 * yet: reads see this run's changes on top of what is stored. */
class Overlay {
  private readonly changes = new Map<string, Record<string, unknown> | null>();
  constructor(private readonly state: OdsState) {}

  async get(type: string, id: string): Promise<Record<string, unknown> | null> {
    const key = `${type}|${id}`;
    return this.changes.has(key) ? this.changes.get(key)! : await this.state.get(type, id);
  }

  set(type: string, id: string, data: Record<string, unknown> | null): void {
    this.changes.set(`${type}|${id}`, data);
  }

  async list(type: string): Promise<OdsItem[]> {
    const out = new Map<string, Record<string, unknown>>();
    for (const { bronId, data } of await this.state.list(type)) out.set(bronId, data);
    for (const [key, data] of this.changes) {
      if (!key.startsWith(`${type}|`)) continue;
      const id = key.slice(type.length + 1);
      if (data === null) out.delete(id);
      else out.set(id, data);
    }
    return [...out].map(([bronId, data]) => ({ bronId, data }));
  }

  async write(): Promise<void> {
    for (const [key, data] of this.changes) {
      const split = key.indexOf("|");
      await this.state.put(key.slice(0, split), key.slice(split + 1), data);
    }
  }
}

/** The meetings an item belongs to, by `bronidentificatie`. */
function meetingsOf(type: string, id: string, data: Record<string, unknown> | null): string[] {
  if (!data) return [];
  if (type === VERGADERING) return [id];
  if (type === AGENDAPUNT) return [refId(data.vergadering)].filter((m): m is string => !!m);
  if (type === INFORMATIEOBJECT) return refIds(data.vergaderingen);
  return [];
}

function dayOf(data: Record<string, unknown>): string | undefined {
  const raw = data.geplandeaanvang ?? data.geplandedatum;
  if (typeof raw !== "string") return undefined;
  const parsed = Date.parse(raw);
  if (Number.isNaN(parsed)) return undefined;
  return new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Amsterdam" }).format(parsed);
}

/** Reads an ODS event feed (ODS Open Raadsinformatie, event polling 0.0.3)
 * and turns it into entities, like the extractors of the polled suppliers do
 * with their APIs.
 *
 * The first run reads the snapshot, every later run the feed from the stored
 * cursor until `hasMore` is false. A row for an agenda item or a document
 * rebuilds the meetings it belongs to; the meetings of the run's window are
 * rebuilt too, so the nightly run repairs anything a missed row left behind.
 * `delete` and `redact` become retractions (see `OdsRunOutcome`). The
 * documents go through the same materialization as everywhere else, so
 * caching, text extraction, BSN detection and the blocklist apply. */
export class OdsExtractor {
  constructor(
    private readonly options: {
      state?: (sourceKey: string) => OdsState;
      storage?: () => Promise<CachedStorage | undefined>;
      fetcher?: typeof fetch;
    } = {},
  ) {}

  async extractForDateRange(
    source: OdsSourceDefinition,
    dateFrom: string,
    dateTo: string,
    options: {
      onProgress?: (stats: ExtractionBundle["stats"]) => Promise<void> | void;
      onIssue?: (issue: ExtractionIssue, stats: ExtractionBundle["stats"]) => Promise<void> | void;
      onEntity?: (entity: ExtractedEntity) => Promise<void> | void;
      executionMode?: IngestExecutionMode;
      retainEntities?: boolean;
      retainIssues?: boolean;
    } = {},
  ): Promise<OdsExtractionBundle> {
    if (options.executionMode === "media_only") {
      throw new Error('Execution mode "media_only" is Notubiz-only for now.');
    }
    const fetcher = this.options.fetcher ?? fetch;
    const client = new OdsClient(fetcher);
    const state = (this.options.state ?? sqliteOdsState)(source.key);
    const overlay = new Overlay(state);
    const retainEntities = options.retainEntities ?? true;
    const retainIssues = options.retainIssues ?? true;
    const bundle: OdsExtractionBundle = {
      meetings: [],
      documents: [],
      committees: [],
      issues: [],
      stats: {
        meeting_count: 0,
        document_count: 0,
        cache_hits: 0,
        downloaded_count: 0,
        issue_count: 0,
      },
      ods: { retractDocuments: [], retractMeetings: [], commit: () => Promise.resolve() },
    };
    const registerIssue = async (issue: ExtractionIssue): Promise<void> => {
      bundle.stats.issue_count += 1;
      if (retainIssues) bundle.issues.push(issue);
      await options.onIssue?.(issue, bundle.stats);
    };

    const touched = new Set<string>();
    const withdrawnDocuments = new Map<string, string | undefined>();
    const withdrawnMeetings = new Set<string>();
    const apply = async (record: OdsFeedRecord): Promise<void> => {
      const type = record.resourceType;
      if (type !== VERGADERING && type !== AGENDAPUNT && type !== INFORMATIEOBJECT) return;
      const id = record.resource.bronidentificatie;
      const before = await overlay.get(type, id);
      for (const meeting of meetingsOf(type, id, before)) touched.add(meeting);
      if (record.op === "upsert") {
        const data = record.data ?? {};
        overlay.set(type, id, data);
        for (const meeting of meetingsOf(type, id, data)) touched.add(meeting);
        withdrawnDocuments.delete(id);
        if (type === VERGADERING) withdrawnMeetings.delete(id);
        return;
      }
      overlay.set(type, id, null);
      if (type === INFORMATIEOBJECT) {
        withdrawnDocuments.set(id, meetingsOf(type, id, before)[0]);
      } else if (type === VERGADERING) {
        withdrawnMeetings.add(id);
        touched.delete(id);
      }
    };

    let next: OdsCursorRow | null;
    try {
      const service = await client.serviceDocument(source.serviceUrl);
      next = await this.read(client, service, await state.cursor(), apply);
    } catch (error) {
      await registerIssue({
        severity: "error",
        step: "list_events",
        message: error instanceof Error ? error.message : "Reading the ODS feed failed",
      });
      return bundle;
    }

    for (const meeting of await overlay.list(VERGADERING)) {
      const day = dayOf(meeting.data);
      if (day && day >= dateFrom && day <= dateTo) touched.add(meeting.bronId);
    }

    const items = await overlay.list(AGENDAPUNT);
    const docs = await overlay.list(INFORMATIEOBJECT);
    const seenCommittees = new Set<string>();
    const pendingDocuments = new Map<string, DocumentEntity>();
    for (const meetingBronId of touched) {
      if (withdrawnMeetings.has(meetingBronId)) continue;
      const data = await overlay.get(VERGADERING, meetingBronId);
      if (!data) continue;
      try {
        const normalized = await normalizeOdsMeeting(
          source,
          { bronId: meetingBronId, data },
          items.filter((item) => refId(item.data.vergadering) === meetingBronId),
          docs.filter((doc) => refIds(doc.data.vergaderingen).includes(meetingBronId)),
        );
        if (!normalized) {
          await registerIssue({
            severity: "warning",
            step: "get_meeting",
            entity_id: meetingBronId,
            message: "Vergadering zonder geplande aanvang of datum overgeslagen",
          });
          continue;
        }
        const { meeting, documents, committee } = normalized;
        if (committee && !seenCommittees.has(committee.id)) {
          seenCommittees.add(committee.id);
          if (retainEntities) bundle.committees!.push(committee);
          await options.onEntity?.(committee);
        }
        bundle.stats.meeting_count += 1;
        if (retainEntities) bundle.meetings.push(meeting);
        await options.onProgress?.(bundle.stats);
        await options.onEntity?.(meeting);
        for (const doc of documents) pendingDocuments.set(doc.id, doc);
      } catch (error) {
        await registerIssue({
          severity: "error",
          step: "get_meeting",
          entity_id: meetingBronId,
          message: error instanceof Error ? error.message : "Vergadering kon niet worden gelezen",
        });
      }
    }

    const storage = await (this.options.storage ?? (() => ObjectStorageClient.fromEnvironment()))();
    const documentConcurrency = Number(
      Deno.env.get("WOOZI_DOCUMENT_CONCURRENCY") ?? `${DEFAULT_DOCUMENT_CONCURRENCY}`,
    );
    await mapLimit([...pendingDocuments.values()], documentConcurrency, async (document) => {
      try {
        const inline = !document.original_url ? document.md_text?.join("\n\n") : undefined;
        const materialized = inline
          ? await materializeInlineText(document, inline, storage)
          : document.original_url
            ? await materializeDocument(document, {
                download: (doc) => downloadOdsDocument(doc.original_url!, fetcher),
                storage,
                executionMode: options.executionMode,
              })
            : { document, issues: [], cacheHit: false };
        for (const issue of materialized.issues) await registerIssue(issue);
        bundle.stats.document_count += 1;
        if (retainEntities) bundle.documents.push(materialized.document);
        if (materialized.cacheHit) bundle.stats.cache_hits += 1;
        else if (document.original_url) bundle.stats.downloaded_count += 1;
        await options.onProgress?.(bundle.stats);
        await options.onEntity?.(materialized.document);
      } catch (error) {
        await registerIssue({
          severity: "error",
          step: "download_document",
          entity_id: document.id,
          message: error instanceof Error ? error.message : "Document processing failed",
        });
      }
    });

    for (const [bronId, meetingBronId] of withdrawnDocuments) {
      bundle.ods.retractDocuments.push({
        entityId: canonicalDocumentId(source, await odsNativeId(bronId)),
        meetingId: meetingBronId
          ? canonicalMeetingId(source, await odsNativeId(meetingBronId))
          : "",
      });
    }
    for (const bronId of withdrawnMeetings) {
      bundle.ods.retractMeetings.push(canonicalMeetingId(source, await odsNativeId(bronId)));
    }
    bundle.ods.commit = async () => {
      await overlay.write();
      await state.setCursor(next);
    };
    return bundle;
  }

  /** Reads the snapshot (first run) or the feed from the cursor, and returns
   * where the next run continues. A snapshot larger than a run's pages is
   * continued by the next run before the feed is read. */
  private async read(
    client: OdsClient,
    service: { feedUrl: string; snapshotUrl: string },
    cursor: OdsCursorRow | null,
    apply: (record: OdsFeedRecord) => Promise<void>,
  ): Promise<OdsCursorRow | null> {
    let pages = 0;
    let feedCursor = cursor?.feedCursor;
    if (!feedCursor) {
      let snapshotCursor = cursor?.snapshotCursor;
      let snapshotFeedCursor = cursor?.snapshotFeedCursor;
      while (true) {
        const page = await client.snapshotPage(service.snapshotUrl, snapshotCursor);
        pages += 1;
        snapshotFeedCursor ??= page.feedCursor;
        for (const record of page.records) await apply(record);
        if (!page.hasMore || !page.cursor) break;
        snapshotCursor = page.cursor;
        if (pages >= MAX_PAGES_PER_RUN) {
          return { snapshotCursor, snapshotFeedCursor };
        }
      }
      if (!snapshotFeedCursor) {
        throw new Error("Snapshot names no feedCursor");
      }
      feedCursor = snapshotFeedCursor;
    }
    while (pages < MAX_PAGES_PER_RUN) {
      const page = await client.feedPage(service.feedUrl, feedCursor);
      pages += 1;
      for (const record of page.records) await apply(record);
      if (page.cursor) feedCursor = page.cursor;
      if (!page.hasMore) break;
    }
    return { feedCursor };
  }
}
