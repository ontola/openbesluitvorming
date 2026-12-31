import type {
  SourceCoverage,
  SourceStatus,
  SourceStatusState,
  StatusResponse,
  Supplier,
  SupplierStatus,
  SupplierStatusState,
} from "../src/types.ts";
import {
  type CoverageCheckRecord,
  getIngestStatus,
  latestCoverageChecks,
  type SourceRunStatus,
  type SupplierRunWindow,
} from "../src/ops/store.ts";
import { listCatalogSources, SUPPLIER_LABELS } from "../src/sources/index.ts";
import { countLiveEntitiesBySourceOffThread } from "../src/exports/live_counts.ts";
import { getSourceIndexActivity, type SourceIndexActivity } from "./search_api.ts";

/** How long a source may go without a successful import before it stops
 * counting as current.
 *
 * Every implemented source is scheduled nightly, so 36 hours is one missed
 * night plus room for a long run -- the same window the production monitor
 * uses to decide a supplier has gone quiet. Individual failures inside it are
 * not interesting: the scheduler re-imports seven days either side, so a
 * source that misses one night is picked up by the next. */
const DEFAULT_WINDOW_HOURS = 36;

/** Below this many attempts a supplier's success rate says nothing -- a
 * supplier with two sources fails "100% of runs" the moment one of them has a
 * bad night. */
const MIN_MEANINGFUL_RUNS = 5;

const CACHE_TTL_MS = 10 * 60 * 1000;

/** Errors are published, so they get the treatment anything published gets.
 *
 * Query strings are dropped whole: Parlaeus carries its session id as `rid` in
 * the query (src/parlaeus/client.ts), and an error that quotes the failing URL
 * would put it in a public response. The path and host stay, because "which
 * host refused us" is the useful half. */
export function sanitizeErrorMessage(message: string): string | undefined {
  const stripped = message
    .replaceAll(/(https?:\/\/[^\s"'<>]*?)\?[^\s"'<>]*/g, "$1?…")
    .replaceAll(/\s+/g, " ")
    .trim();
  if (!stripped) return undefined;
  return stripped.length > 300 ? `${stripped.slice(0, 299)}…` : stripped;
}

function isFresh(timestamp: string | undefined, now: number, windowHours: number): boolean {
  if (!timestamp) return false;
  const value = Date.parse(timestamp);
  return Number.isFinite(value) && now - value <= windowHours * 3_600_000;
}

/** See SourceStatusState: `failing` is reserved for the case that does not fix
 * itself, so a source with a recent success is `ok` even if last night failed.
 *
 * `discontinued` wins over everything, including `failing`. An organization
 * merged away by a herindeling is not behind and cannot be caught up; putting
 * it in the same bucket as a broken import sends someone looking for a problem
 * that has no fix, and hides the ones that do. */
function sourceState(
  source: { implemented: boolean; discontinuedAt?: string },
  run: SourceRunStatus | undefined,
  now: number,
  windowHours: number,
): SourceStatusState {
  if (source.discontinuedAt) return "discontinued";
  if (!source.implemented) return "not_implemented";
  if (!run?.lastRunAt) return "never_imported";
  if (isFresh(run.lastSuccessAt, now, windowHours)) return "ok";
  if (run.lastRunStatus === "failed") return "failing";
  return "stale";
}

function supplierState(
  window: SupplierRunWindow | undefined,
  sourceCount: number,
): SupplierStatusState {
  if (sourceCount === 0) return "idle";
  if (!window || window.runCount === 0) return "idle";
  if (window.runCount >= MIN_MEANINGFUL_RUNS && window.succeededCount === 0) return "down";
  if (window.failedCount > window.succeededCount) return "degraded";
  return "ok";
}

function latestTimestamp(values: Array<string | undefined>): string | undefined {
  let best: string | undefined;
  for (const value of values) {
    if (!value) continue;
    if (!best || value > best) best = value;
  }
  return best;
}

export function buildStatusResponse(options: {
  runStatus: { sources: SourceRunStatus[]; supplierWindows: SupplierRunWindow[] };
  indexActivity: Map<string, SourceIndexActivity> | null;
  /** Live documents per source from the export log, or null when it could not
   * be read. */
  documentCounts?: Map<string, number> | null;
  coverageChecks?: CoverageCheckRecord[];
  now: number;
  windowHours: number;
}): StatusResponse {
  const { runStatus, indexActivity, documentCounts, coverageChecks, now, windowHours } = options;
  const runBySource = new Map(runStatus.sources.map((row) => [row.sourceKey, row]));
  const windowBySupplier = new Map(runStatus.supplierWindows.map((row) => [row.supplier, row]));

  const coverageBySource = new Map(
    (coverageChecks ?? []).map((check) => [check.source_key, toSourceCoverage(check)]),
  );
  const sources: SourceStatus[] = listCatalogSources()
    .map((source) => {
      const run = runBySource.get(source.key);
      const activity = indexActivity?.get(source.key);
      const state = sourceState(source, run, now, windowHours);
      const lastErrorMessage =
        run?.lastRunStatus === "failed" && run.lastErrorMessage
          ? sanitizeErrorMessage(run.lastErrorMessage)
          : undefined;

      return {
        sourceKey: source.key,
        sourceRef: source.sourceRef,
        label: source.label ?? source.key.replaceAll("_", " "),
        supplier: source.supplier,
        organizationType: source.organizationType,
        partOf: source.municipalityPartOf,
        cbsId: source.cbsId,
        state,
        lastSuccessAt: run?.lastSuccessAt,
        lastRunAt: run?.lastRunAt,
        lastRunStatus: run?.lastRunStatus,
        lastErrorMessage,
        latestContentDate: activity?.latestContentDate,
        latestPastContentDate: activity?.latestPastContentDate,
        lastIndexedAt: activity?.lastIndexedAt,
        indexedDocuments: documentCounts?.get(source.key),
        discontinuedAt: source.discontinuedAt,
        succeededBy:
          source.succeededByCbsId && source.succeededByLabel
            ? {
                cbsId: source.succeededByCbsId,
                label: source.succeededByLabel,
                // Absent when we do not import the successor at all, which is
                // the case for the five sources Land van Cuijk took over.
                sourceKey: source.succeededBySourceKey,
              }
            : undefined,
        coverage: coverageBySource.get(source.key),
      } satisfies SourceStatus;
    })
    .sort((left, right) => left.label.localeCompare(right.label, "nl"));

  const suppliers: SupplierStatus[] = [...new Set(sources.map((source) => source.supplier))]
    .sort((left, right) => left.localeCompare(right, "nl"))
    .map((supplier) => {
      const own = sources.filter(
        (source) =>
          source.supplier === supplier &&
          source.state !== "not_implemented" &&
          source.state !== "discontinued",
      );
      const window = windowBySupplier.get(supplier);
      const state = supplierState(window, own.length);

      return {
        supplier: supplier as Supplier,
        label: SUPPLIER_LABELS[supplier as Supplier] ?? supplier,
        state,
        sourceCount: own.length,
        okSourceCount: own.filter((source) => source.state === "ok").length,
        runCount: window?.runCount ?? 0,
        succeededCount: window?.succeededCount ?? 0,
        failedCount: window?.failedCount ?? 0,
        // Across every source of the supplier, not only the window: for a
        // supplier that is down this is how long it has been down, which is
        // the number nobody had in front of them for the ten days of #205.
        lastSuccessAt: latestTimestamp(own.map((source) => source.lastSuccessAt)),
        lastErrorMessage:
          state === "ok" || !window?.lastErrorMessage
            ? undefined
            : sanitizeErrorMessage(window.lastErrorMessage),
      } satisfies SupplierStatus;
    });

  return {
    generatedAt: new Date(now).toISOString(),
    windowHours,
    indexActivityAvailable: indexActivity !== null,
    suppliers,
    sources,
  };
}

let cached: { value: StatusResponse; expiresAt: number } | null = null;
let inFlight: Promise<StatusResponse> | null = null;

function toSourceCoverage(check: CoverageCheckRecord): SourceCoverage {
  // A check that failed measured nothing. The stored zeros are the absence of an
  // answer, and published as numbers they read as "the supplier lists nothing"
  // with a ratio of 1, which is how Texel came to be reported as complete while
  // its supplier timed out (#309). `null` is what "unknown" looks like.
  if (check.error) {
    return {
      checkedAt: check.checked_at,
      windowFrom: check.window_from,
      windowTo: check.window_to,
      supplierDocuments: null,
      heldDocuments: null,
      missingDocuments: null,
      ratio: null,
      lowerBound: true,
      missingSample: [],
      error: check.error,
    };
  }
  return {
    checkedAt: check.checked_at,
    windowFrom: check.window_from,
    windowTo: check.window_to,
    supplierDocuments: check.supplier_documents,
    heldDocuments: check.held_documents,
    missingDocuments: check.missing_documents,
    ratio:
      check.supplier_documents > 0
        ? Math.round((check.held_documents / check.supplier_documents) * 1000) / 1000
        : // 0 of 0 is not "complete": the supplier listed nothing, which is also what
          // a source looks like when it publishes through a module we do not read, or
          // elsewhere altogether (Leiden, Zaanstad, Purmerend, all "1" with content
          // ending in 2022 or 2025).
          null,
    lowerBound: check.warnings > 0,
    failedRequests: check.warnings,
    supplierMeetings: check.supplier_meetings,
    missingSample: check.missing_sample,
  };
}

/** The counts move slowly and cost about a minute of disk reads, so they are
 * refreshed less often than the rest, and a status answer never waits on a
 * refresh once there is a first value. */
const DOCUMENT_COUNTS_TTL_MS = 60 * 60 * 1000;
let documentCountsValue: { counts: Map<string, number>; expiresAt: number } | null = null;
let documentCountsInFlight: Promise<Map<string, number>> | null = null;

function refreshDocumentCounts(): Promise<Map<string, number>> {
  documentCountsInFlight ??= countLiveEntitiesBySourceOffThread(
    listCatalogSources().map((source) => source.key),
    "document:",
  )
    .then((counts) => {
      documentCountsValue = { counts, expiresAt: Date.now() + DOCUMENT_COUNTS_TTL_MS };
      return counts;
    })
    .finally(() => {
      documentCountsInFlight = null;
    });
  return documentCountsInFlight;
}

async function getDocumentCounts(): Promise<Map<string, number>> {
  if (!documentCountsValue) {
    return await refreshDocumentCounts();
  }
  if (Date.now() >= documentCountsValue.expiresAt) {
    refreshDocumentCounts().catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`[status] document count refresh failed, keeping previous: ${message}`);
    });
  }
  return documentCountsValue.counts;
}

async function computeStatus(windowHours: number): Promise<StatusResponse> {
  const runStatus = await getIngestStatus(windowHours);

  // Deliberately not Promise.all with the run query: the search index is the
  // optional half. A status endpoint that goes down when a dependency does is
  // reporting on the wrong thing.
  let indexActivity: Map<string, SourceIndexActivity> | null = null;
  try {
    indexActivity = await getSourceIndexActivity();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.warn(`[status] index activity unavailable, reporting imports only: ${message}`);
  }

  // The document count comes from the export log, not the search index. The
  // index is append-only and keeps a row for every commit of a document, so
  // after a re-import it counted Provincie Limburg's 56,687 documents as
  // 141,933 (#431). The export log keeps one row per entity: the same set the
  // export hands out, and what the coverage check compares with.
  let documentCounts: Map<string, number> | null = null;
  try {
    documentCounts = await getDocumentCounts();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.warn(`[status] document counts unavailable: ${message}`);
  }

  // The coverage check is optional in the same way: absent until the weekly
  // job has run, and never a reason for the endpoint to fail.
  let coverageChecks: CoverageCheckRecord[] | undefined;
  try {
    coverageChecks = await latestCoverageChecks();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.warn(`[status] coverage checks unavailable: ${message}`);
  }

  return buildStatusResponse({
    runStatus,
    indexActivity,
    documentCounts,
    coverageChecks,
    now: Date.now(),
    windowHours,
  });
}

export async function getStatus(windowHours = DEFAULT_WINDOW_HOURS): Promise<StatusResponse> {
  if (cached && Date.now() < cached.expiresAt) {
    return cached.value;
  }
  if (inFlight) {
    return inFlight;
  }

  inFlight = computeStatus(windowHours)
    .then((value) => {
      cached = { value, expiresAt: Date.now() + CACHE_TTL_MS };
      return value;
    })
    .catch((error: unknown) => {
      // Serving a known-stale answer beats serving none: the callers of this
      // endpoint are watching for trouble, and that is exactly when the ops
      // database is most likely to be busy.
      if (cached) {
        const message = error instanceof Error ? error.message : String(error);
        console.warn(`[status] refresh failed, serving previous value: ${message}`);
        return cached.value;
      }
      throw error;
    })
    .finally(() => {
      inFlight = null;
    });

  return inFlight;
}

/**
 * The status of one source, for a caller that follows a single organization
 * (#449): the full answer is over 400 kB to read one row. Narrows the cached
 * response rather than computing a separate one, so there is still one
 * aggregation per cache period however many keys are asked for. The supplier
 * of that source stays in, since a supplier that is down explains a failing
 * source. `null` when the key is not in the catalog.
 */
export function filterStatusBySource(
  status: StatusResponse,
  sourceKey: string,
): StatusResponse | null {
  const source = status.sources.find((row) => row.sourceKey === sourceKey);
  if (!source) {
    return null;
  }
  return {
    ...status,
    suppliers: status.suppliers.filter((row) => row.supplier === source.supplier),
    sources: [source],
  };
}

export const __test__ = {
  buildStatusResponse,
  filterStatusBySource,
  sanitizeErrorMessage,
  DEFAULT_WINDOW_HOURS,
};
