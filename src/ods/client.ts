import { isPublicHttpsUrl } from "./sources.ts";

/** One row of an ODS event feed (ODS Open Raadsinformatie, event polling
 * 0.0.3). Only what we read is typed. */
export interface OdsFeedRecord {
  sequenceNumber?: number;
  op: "upsert" | "delete" | "redact";
  resourceType: string;
  resource: { organisatiecode?: string; bronidentificatie: string };
  data?: Record<string, unknown>;
  contentHash?: string;
  verwijderreden?: string;
}

export interface OdsServiceDocument {
  feedUrl: string;
  snapshotUrl: string;
}

export interface OdsFeedPage {
  records: OdsFeedRecord[];
  cursor?: string;
  hasMore: boolean;
}

export interface OdsSnapshotPage {
  records: OdsFeedRecord[];
  feedCursor?: string;
  cursor?: string;
  hasMore: boolean;
}

const TIMEOUT_MS = 60_000;
/** Pages per run, so one runaway feed cannot hold a worker slot forever. A
 * feed with more continues at the next run from the stored cursor. */
export const MAX_PAGES_PER_RUN = 200;

/** Reads a feed. Every address must be public https: the service document
 * names the others, and the worker must not be pointed inside our network. */
export class OdsClient {
  constructor(private readonly fetcher: typeof fetch = fetch) {}

  private async getJson(url: string): Promise<unknown> {
    if (!isPublicHttpsUrl(url)) {
      throw new Error(`Refusing a non-public feed address (${url})`);
    }
    const response = await this.fetcher(url, {
      redirect: "error",
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: { accept: "application/json", "user-agent": "woozi/0.1" },
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`Request failed ${response.status} for ${url}`);
    }
    return await response.json();
  }

  async serviceDocument(serviceUrl: string): Promise<OdsServiceDocument> {
    const doc = (await this.getJson(serviceUrl)) as Record<string, unknown>;
    const feedUrl = typeof doc?.feedUrl === "string" ? doc.feedUrl : undefined;
    const snapshotUrl = typeof doc?.snapshotUrl === "string" ? doc.snapshotUrl : undefined;
    if (!feedUrl || !snapshotUrl) {
      throw new Error(`Service document at ${serviceUrl} names no feedUrl and snapshotUrl`);
    }
    return { feedUrl, snapshotUrl };
  }

  async snapshotPage(snapshotUrl: string, cursor?: string): Promise<OdsSnapshotPage> {
    const page = (await this.getJson(withCursor(snapshotUrl, cursor))) as OdsSnapshotPage;
    return { ...page, records: validRecords(page?.records) };
  }

  async feedPage(feedUrl: string, cursor?: string): Promise<OdsFeedPage> {
    const page = (await this.getJson(withCursor(feedUrl, cursor))) as OdsFeedPage;
    return { ...page, records: validRecords(page?.records) };
  }
}

function withCursor(url: string, cursor: string | undefined): string {
  if (!cursor) return url;
  const out = new URL(url);
  out.searchParams.set("cursor", cursor);
  return out.toString();
}

/** Rows we can act on: a known op and a key. Anything else is skipped; the
 * feed may carry types we do not read yet. */
function validRecords(raw: unknown): OdsFeedRecord[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((record): record is OdsFeedRecord => {
    if (!record || typeof record !== "object") return false;
    const r = record as Record<string, unknown>;
    const resource = r.resource as Record<string, unknown> | undefined;
    return (
      (r.op === "upsert" || r.op === "delete" || r.op === "redact") &&
      typeof r.resourceType === "string" &&
      typeof resource?.bronidentificatie === "string" &&
      resource.bronidentificatie.length > 0
    );
  });
}
