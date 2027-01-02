import type {
  AdminCoverageResponse,
  AdminRerunRequest,
  AdminRunSummaryResponse,
  AdminSourcesResponse,
  EntityContentResponse,
  SearchResponse,
} from "../src/types.ts";
import { startIngest } from "../src/ingest.ts";
import {
  getRunDetails,
  getRunSummary,
  listRuns,
  reconcileInterruptedRuns,
} from "../src/ops/store.ts";
import { startScheduler } from "../src/scheduler.ts";
import { ExportStorageError, getExportLog, parseChangesCursor } from "../src/exports/log.ts";
import {
  getSource,
  listAdminSourceOptions,
  listAggregateRunnableSourceRefs,
} from "../src/sources/index.ts";
import type { Supplier } from "../src/types.ts";
import {
  getDocumentCoverage,
  getEntityContent,
  getEntityPdfInfo,
  getIndexStats,
  queryHasPhrase,
  searchMeetings,
  startStatsRefreshLoop,
} from "./search_api.ts";
import { ObjectStorageClient, ObjectStorageError } from "../src/storage/s3.ts";
import {
  parsePdfPageScale,
  pdfPageCacheKey,
  pdfPageMetaKey,
  renderPdfPageJpeg,
} from "../src/documents/thumbnails.ts";
import { activeTraceId, annotateApiSpan, applyTraceResponse } from "./client_telemetry.ts";
import { filterStatusBySource, getStatus } from "./status_api.ts";
import { DCAT_CONTENT_TYPES, getDcatCatalog, negotiateDcatFormat } from "./dcat_api.ts";
import { RATE_LIMIT_PAGE_UNIT, RateLimiter, type RateVerdict, requestCost } from "./rate_limit.ts";
import { apiError } from "./api_errors.ts";
import { parsePageRange } from "./entity_pages.ts";
import { listPublicSources } from "./sources_api.ts";
import { handleOdsPing } from "./ods_ping.ts";
import { validateSearchParams } from "./search_params.ts";
import { entityGoneResponse, sourceKeyOfEntityId } from "./entity_gone.ts";
import { SearchTimeoutError } from "../src/quickwit/client.ts";
import { PdfFetchCache } from "./pdf_fetch_cache.ts";
import { PdfSourceError, pdfSourceErrorResponse } from "./pdf_source.ts";
import { phraseSearchSlots, SearchGate } from "./search_gate.ts";
import { reportCrashes, reportError } from "../src/error_reporting.ts";
import { createReportsHandler, REPORTS_PATH_PREFIX } from "./reports.ts";
import { createOpsHandler, OPS_PATH_PREFIX } from "./ops_api.ts";
import { fetchExtractorStats } from "./extractors.ts";
import { SITEMAP_FILE_PATTERN, SITEMAP_INDEX_KEY, SITEMAP_PREFIX } from "../src/exports/sitemap.ts";
import { exportResponse, parseExportOptions } from "./export_params.ts";

const root = new URL("./", import.meta.url);
const distRoot = new URL("./dist/", import.meta.url);
const projectRoot = new URL("../", import.meta.url);
reportCrashes("web");

/** Reports a 5xx we answer ourselves. Not awaited: the caller gets the answer
 * first. */
function reportFailure(error: unknown, event: string, withMessage = true): void {
  void reportError(error, { service: "web", event, traceId: activeTraceId(), withMessage });
}

const port = Number(Deno.env.get("PORT") ?? "8787");

const storage = await ObjectStorageClient.fromEnvironment();

// Short-lived cache to deduplicate concurrent PDF downloads for the same document.
const pdfFetchCache = new PdfFetchCache(downloadPdf, {
  maxBytes: 256 * 1024 * 1024,
  maxDownloads: 8,
  ttlMs: 30_000,
});

function toResponseBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

type ServerTimingMetric = {
  name: string;
  durationMs: number;
};

type ParsedServerTiming = Record<string, number>;

const perfLogSlowMs = Number(Deno.env.get("WOOZI_PERF_LOG_SLOW_MS") ?? "1000");
const perfLogAll = Deno.env.get("WOOZI_PERF_LOG_ALL") === "1";

function formatDurationMs(durationMs: number): string {
  return Math.max(0, durationMs).toFixed(1);
}

function hashForLog(value: string): string {
  let hash = 2166136261;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

function parseServerTiming(value: string | null): ParsedServerTiming {
  if (!value) {
    return {};
  }

  const parsed: ParsedServerTiming = {};
  for (const entry of value.split(",")) {
    const [namePart, ...params] = entry.trim().split(";");
    const name = namePart.trim();
    if (!name) {
      continue;
    }
    const durationParam = params.find((param) => param.trim().startsWith("dur="));
    if (!durationParam) {
      continue;
    }
    const durationMs = Number(durationParam.trim().slice("dur=".length));
    if (Number.isFinite(durationMs)) {
      parsed[name] = durationMs;
    }
  }
  return parsed;
}

function validateExportSource(sourceKey: string): Response | null {
  if (!sourceKey) {
    return apiError(
      "missing_export_source",
      400,
      "Parameter source is verplicht; zie /api/sources voor geldige keys.",
    );
  }
  try {
    getSource(sourceKey);
    return null;
  } catch {
    return apiError(
      "unknown_export_source",
      400,
      `Onbekende source "${sourceKey}"; zie /api/sources voor geldige keys.`,
    );
  }
}

function exportLimitParam(url: URL): number | undefined {
  const raw = url.searchParams.get("limit");
  return raw === null ? undefined : Number(raw);
}

function searchRequestMetadata(url: URL): Record<string, unknown> {
  const query = url.searchParams.get("query") ?? "";
  return {
    query_len: query.length,
    query_hash: query ? hashForLog(query.trim().toLowerCase()) : undefined,
    has_organization: Boolean(url.searchParams.get("organization")?.trim()),
    entity_type: url.searchParams.get("entityType") || undefined,
    sort: url.searchParams.get("sort") || "date_desc",
    offset: Number(url.searchParams.get("offset") ?? "0"),
    limit: Number(url.searchParams.get("limit") ?? "24"),
  };
}

function logRequestPerformance(request: Request, response: Response): void {
  const url = new URL(request.url);
  if (!url.pathname.startsWith("/api/")) {
    return;
  }

  const timings = parseServerTiming(response.headers.get("server-timing"));
  const totalMs = timings.total ?? 0;
  const slowThresholdMs =
    Number.isFinite(perfLogSlowMs) && perfLogSlowMs > 0 ? perfLogSlowMs : 1000;
  const isError = response.status >= 500;
  const isSlow = totalMs >= slowThresholdMs;
  if (!perfLogAll && !isError && !isSlow) {
    return;
  }

  const metadata = url.pathname === "/api/search" ? searchRequestMetadata(url) : {};
  console.log(
    JSON.stringify({
      level: isError ? "error" : isSlow ? "warn" : "info",
      event: "http_request_perf",
      method: request.method,
      path: url.pathname,
      status: response.status,
      total_ms: totalMs,
      timings,
      ...metadata,
    }),
  );
}

function withServerTiming(
  response: Response,
  requestStart: number,
  metrics: ServerTimingMetric[] = [],
): Response {
  const headers = new Headers(response.headers);
  const entries = [...metrics, { name: "total", durationMs: performance.now() - requestStart }].map(
    (metric) => `${metric.name};dur=${formatDurationMs(metric.durationMs)}`,
  );
  headers.set("server-timing", entries.join(", "));

  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

async function measureTiming<T>(
  metrics: ServerTimingMetric[],
  name: string,
  operation: () => Promise<T>,
): Promise<T> {
  const startedAt = performance.now();
  try {
    return await operation();
  } finally {
    metrics.push({ name, durationMs: performance.now() - startedAt });
  }
}

/** How long a visitor waits for object storage. The unbounded read took two
 * minutes to fail while storage did not answer (2 January 2027). */
const VISITOR_STORAGE_BUDGET_MS = 10_000;

/** Answers a failed entity request and logs the reason, which the answer leaves
 * out: storage errors name internal keys. */
function entityFailure(
  error: unknown,
  entityId: string,
  code: "pdf_fetch_failed" | "pdf_render_failed" | "entity_content_failed",
  message: string,
): Response {
  const traceId = activeTraceId();
  const storageFailed = error instanceof ObjectStorageError;
  const response = storageFailed
    ? apiError(
        code,
        503,
        "De opslag gaf dit document niet op tijd. Probeer het over een minuut opnieuw.",
        { retry_after_seconds: 60 },
      )
    : apiError(code, 500, message);
  if (storageFailed) {
    response.headers.set("Retry-After", "60");
  }
  console.error(
    JSON.stringify({
      level: "error",
      event: "entity_request_failed",
      code,
      status: response.status,
      entity_id: entityId,
      ...(traceId ? { trace_id: traceId } : {}),
      message: error instanceof Error ? error.message : String(error),
    }),
  );
  return response;
}

async function downloadPdf(pdfUrl: string): Promise<Uint8Array> {
  // Covers the body too: a stalled download would otherwise hold its slot.
  const response = await fetch(pdfUrl, {
    redirect: "follow",
    signal: AbortSignal.timeout(60_000),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new PdfSourceError(response.status);
  }
  return new Uint8Array(await response.arrayBuffer());
}

const reconciledRuns = await reconcileInterruptedRuns();
if (reconciledRuns.length > 0) {
  console.warn(
    `Reconciled ${reconciledRuns.length} interrupted import${reconciledRuns.length === 1 ? "" : "s"} on startup.`,
  );
}
// Queued imports are handled by the worker process (src/worker.ts).

// Start the daily rolling-window scheduler. Gated behind WOOZI_SCHEDULER_ENABLED
// so only one container (the web one) enqueues scheduled runs.
startScheduler();

// Keeps the homepage stats cache warm in the background so /api/stats never
// makes a request wait on it (see search_api.ts for the full reasoning).
await startStatsRefreshLoop();

function contentType(pathname: string): string {
  if (pathname.endsWith(".css")) return "text/css; charset=utf-8";
  if (pathname.endsWith(".js")) return "application/javascript; charset=utf-8";
  if (pathname.endsWith(".mjs")) return "application/javascript; charset=utf-8";
  if (pathname.endsWith(".json")) return "application/json; charset=utf-8";
  if (pathname.endsWith(".map")) return "application/json; charset=utf-8";
  if (pathname.endsWith(".svg")) return "image/svg+xml";
  if (pathname.endsWith(".png")) return "image/png";
  if (pathname.endsWith(".ico")) return "image/x-icon";
  if (pathname.endsWith(".woff2")) return "font/woff2";
  // robots.txt and llms.txt are read by machines that check the type. The
  // fallthrough below is text/html, which makes a crawler treat a directive
  // file as a document and ignore it.
  if (pathname.endsWith(".txt")) return "text/plain; charset=utf-8";
  if (pathname.endsWith(".svg")) return "image/svg+xml";
  return "text/html; charset=utf-8";
}

async function readStaticFile(pathname: string): Promise<Uint8Array | null> {
  const candidates = [new URL(`.${pathname}`, distRoot), new URL(`.${pathname}`, root)];

  for (const candidate of candidates) {
    try {
      return await Deno.readFile(candidate);
    } catch {
      continue;
    }
  }

  return null;
}

async function handleRequest(request: Request): Promise<Response> {
  const requestStart = performance.now();
  const url = new URL(request.url);

  /** Markdown we publish as-is. A file that is not in the image is a 404, not
   * a 500: /docs/migration-guide answered 500 for as long as it existed
   * because `docs/` was never copied in, and a server error is the wrong way
   * to say "that document is not here". */
  async function serveMarkdown(relativePath: string): Promise<Response> {
    try {
      const file = await Deno.readFile(new URL(relativePath, projectRoot));
      return new Response(file, { headers: { "content-type": "text/plain; charset=utf-8" } });
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) {
        return new Response("Niet gevonden", { status: 404 });
      }
      throw error;
    }
  }

  if (url.pathname === "/API.md") {
    return await serveMarkdown("./API.md");
  }

  // The rendered page fetches this; it also stays the plain-text address the
  // route has always had, now with the extension it always was.
  if (url.pathname === "/docs/migration-guide.md" || url.pathname === "/docs/migration-guide.txt") {
    return await serveMarkdown("./docs/migration-guide.md");
  }

  // Sitemaps are generated by scripts/generate_sitemaps.ts and kept in object
  // storage; the server only hands them on. A crawler asks for them rarely, and
  // an hour of caching keeps it from reaching storage each time.
  const sitemapMatch =
    url.pathname === "/sitemap.xml"
      ? SITEMAP_INDEX_KEY
      : url.pathname.startsWith(`/${SITEMAP_PREFIX}`) &&
          SITEMAP_FILE_PATTERN.test(url.pathname.slice(`/${SITEMAP_PREFIX}`.length))
        ? url.pathname.slice(1)
        : undefined;
  if (sitemapMatch && request.method === "GET") {
    const xml = await storage.getObjectText(sitemapMatch).catch(() => "");
    if (!xml) {
      return new Response("Niet gevonden", { status: 404 });
    }
    return new Response(xml, {
      headers: {
        "content-type": "application/xml; charset=utf-8",
        "cache-control": "public, max-age=3600",
      },
    });
  }

  const schemaMatch = url.pathname.match(/^\/schemas\/([\w.-]+\.schema\.json)$/);
  if (schemaMatch) {
    const file = await Deno.readFile(new URL(`./schemas/${schemaMatch[1]}`, projectRoot));
    return new Response(file, {
      headers: { "content-type": "application/schema+json; charset=utf-8" },
    });
  }

  if (url.pathname === "/api/admin/sources") {
    return Response.json({
      sources: [...listAdminSourceOptions()],
    } satisfies AdminSourcesResponse);
  }

  if (url.pathname === "/api/sources") {
    const implementedOnly = url.searchParams.get("implemented") === "true";
    const sources = listPublicSources({ implementedOnly });
    return Response.json({ sources } satisfies AdminSourcesResponse);
  }

  if (url.pathname === "/api/status" && request.method === "GET") {
    const sourceKey = url.searchParams.get("source")?.trim() ?? "";
    try {
      let status = await getStatus();
      if (sourceKey) {
        const narrowed = filterStatusBySource(status, sourceKey);
        if (!narrowed) {
          return apiError(
            "unknown_organization",
            400,
            `Onbekende source "${sourceKey}". Zie /api/sources voor geldige keys; deze zijn hoofdlettergevoelig.`,
          );
        }
        status = narrowed;
      }
      return Response.json(status, {
        // Matches CACHE_TTL_MS in status_api.ts. Callers poll this on a timer
        // -- besluitbron.nl every four hours -- so there is nothing to gain
        // from a shorter one, and the underlying aggregation spans the whole
        // index.
        headers: { "cache-control": "public, max-age=600" },
      });
    } catch (error) {
      reportFailure(error, "status_failed");
      return apiError(
        "status_failed",
        500,
        error instanceof Error ? error.message : "Status ophalen mislukt",
      );
    }
  }

  if (url.pathname === "/api/dcat" && request.method === "GET") {
    const format = negotiateDcatFormat(
      url.searchParams.get("format"),
      request.headers.get("accept"),
    );
    if (!format) {
      return apiError(
        "unknown_dcat_format",
        400,
        `Onbekend formaat "${url.searchParams.get("format")}"; kies jsonld, turtle of rdfxml.`,
      );
    }
    return new Response(await getDcatCatalog(format), {
      headers: {
        "content-type": DCAT_CONTENT_TYPES[format],
        // Matches the catalogue's own cache in dcat_api.ts. Without `format`
        // the answer depends on Accept, and a shared cache must know that.
        "cache-control": "public, max-age=600",
        vary: "Accept",
      },
    });
  }

  if (url.pathname === "/api/ods/ping" && request.method === "POST") {
    return await handleOdsPing(request);
  }

  if (url.pathname === "/api/export/changes" && request.method === "GET") {
    const sourceKey = url.searchParams.get("source")?.trim() ?? "";
    const invalidSource = validateExportSource(sourceKey);
    if (invalidSource) {
      return invalidSource;
    }
    const options = parseExportOptions(url, "changes");
    if (options instanceof Response) {
      return options;
    }
    let cursor: string | null;
    try {
      cursor = url.searchParams.get("cursor");
      parseChangesCursor(cursor);
    } catch {
      return apiError(
        "invalid_export_cursor",
        400,
        "Ongeldige cursor; gebruik de nextCursor uit een eerdere response.",
      );
    }
    try {
      const log = await getExportLog();
      const page = await log.readChanges(sourceKey, {
        cursor,
        limit: exportLimitParam(url),
        filter: options.filter,
      });
      return exportResponse(request, page.records, {
        includePayload: options.includePayload,
        headers: {
          "x-next-cursor": page.nextCursor,
          "x-has-more": String(page.hasMore),
          "x-head-cursor": page.headCursor,
        },
      });
    } catch (error) {
      return exportFailure(error, "changes", sourceKey);
    }
  }

  if (url.pathname === "/api/export/snapshot" && request.method === "GET") {
    const sourceKey = url.searchParams.get("source")?.trim() ?? "";
    const invalidSource = validateExportSource(sourceKey);
    if (invalidSource) {
      return invalidSource;
    }
    const options = parseExportOptions(url, "snapshot");
    if (options instanceof Response) {
      return options;
    }
    try {
      const log = await getExportLog();
      const page = log.readSnapshot(sourceKey, {
        cursor: url.searchParams.get("cursor"),
        limit: exportLimitParam(url),
        entityTypes: options.filter.entityTypes,
      });
      return exportResponse(request, page.records, {
        includePayload: options.includePayload,
        headers: {
          "x-next-cursor": page.nextCursor,
          "x-has-more": String(page.hasMore),
          "x-changes-cursor": page.changesCursor,
        },
      });
    } catch (error) {
      return exportFailure(error, "snapshot", sourceKey);
    }
  }

  if (url.pathname === "/api/admin/runs" && request.method === "GET") {
    try {
      const limit = Number(url.searchParams.get("limit") ?? "50");
      const offset = Number(url.searchParams.get("offset") ?? "0");
      const runs = await listRuns({
        sourceKey: url.searchParams.get("source") ?? undefined,
        status: url.searchParams.get("status") ?? undefined,
        limit: limit + 1,
        offset,
      });
      return Response.json({
        runs: runs.slice(0, limit),
        hasMore: runs.length > limit,
      });
    } catch (error) {
      return Response.json(
        { error: error instanceof Error ? error.message : "Runs ophalen mislukt" },
        { status: 500 },
      );
    }
  }

  if (url.pathname === "/api/admin/summary" && request.method === "GET") {
    try {
      const summary = await getRunSummary();
      return Response.json({ summary } satisfies AdminRunSummaryResponse);
    } catch (error) {
      return Response.json(
        { error: error instanceof Error ? error.message : "Importsamenvatting ophalen mislukt" },
        { status: 500 },
      );
    }
  }

  if (url.pathname === "/api/admin/extractors" && request.method === "GET") {
    return Response.json({ workers: await fetchExtractorStats() });
  }

  if (url.pathname === "/api/admin/coverage" && request.method === "GET") {
    try {
      const monthCount = Number(url.searchParams.get("months") ?? "12");
      const coverage = await getDocumentCoverage(monthCount);
      return Response.json(coverage satisfies AdminCoverageResponse);
    } catch (error) {
      return Response.json(
        { error: error instanceof Error ? error.message : "Importdekking ophalen mislukt" },
        { status: 500 },
      );
    }
  }

  if (url.pathname.startsWith("/api/admin/runs/") && request.method === "GET") {
    const runId = url.pathname.split("/").at(-1) ?? "";
    const details = await getRunDetails(runId);
    if (!details) {
      return Response.json({ error: "Run niet gevonden" }, { status: 404 });
    }
    return Response.json(details);
  }

  if (url.pathname === "/api/admin/rerun" && request.method === "POST") {
    try {
      const payload = (await request.json()) as AdminRerunRequest;
      const sourceSelector = payload.sourceRef?.trim() || payload.sourceKey?.trim();
      if (!sourceSelector) {
        return Response.json({ error: "Kies eerst een bron." }, { status: 400 });
      }
      const executionMode = payload.executionMode ?? "full";
      // A reindex re-projects everything the source has, so a date range would
      // be accepted and then silently ignored — which reads as "only this
      // period gets reindexed". Reject it instead of quietly misleading.
      if (executionMode === "reindex_only") {
        if (payload.dateFrom?.trim() || payload.dateTo?.trim()) {
          return Response.json(
            {
              error: "Een herindexatie verwerkt altijd de volledige bron; laat de datums leeg.",
            },
            { status: 400 },
          );
        }
      } else {
        if (!payload.dateFrom?.trim() || !payload.dateTo?.trim()) {
          return Response.json(
            { error: "Vul zowel een start- als einddatum in." },
            { status: 400 },
          );
        }
        if (payload.dateFrom > payload.dateTo) {
          return Response.json(
            { error: "De startdatum moet op of voor de einddatum liggen." },
            { status: 400 },
          );
        }
      }
      if (sourceSelector.startsWith("__supplier__:") && executionMode !== "full") {
        return Response.json(
          {
            error:
              "Deze uitvoermodus is nog niet beschikbaar voor alle bronnen van een leverancier tegelijk.",
          },
          { status: 400 },
        );
      }
      const sourceRefs = sourceSelector.startsWith("__supplier__:")
        ? listAggregateRunnableSourceRefs(sourceSelector.replace("__supplier__:", "") as Supplier)
        : [sourceSelector];
      const runs = await Promise.all(
        sourceRefs.map((sourceRef) =>
          // Empty strings, not undefined. A reindex is rejected above if it
          // carries dates, so the only valid way to ask for one is to leave
          // them out -- and leaving them out reached SQLite as undefined and
          // failed the insert with "Provided value cannot be bound to SQLite
          // parameter 2". The endpoint's one correct input was the one that
          // could not work (2026-08-12).
          startIngest(sourceRef, payload.dateFrom ?? "", payload.dateTo ?? "", {
            ingestToQuickwit: true,
            trigger: "user",
            executionMode,
            parentRunId: payload.parentRunId,
          }),
        ),
      );
      return Response.json({ runs });
    } catch (error) {
      return Response.json(
        { error: error instanceof Error ? error.message : "Import mislukt" },
        { status: 500 },
      );
    }
  }

  if (url.pathname === "/api/stats") {
    const metrics: ServerTimingMetric[] = [];
    try {
      const stats = await measureTiming(metrics, "stats", () => getIndexStats());
      return withServerTiming(
        // Matches STATS_CACHE_TTL_MS in search_api.ts: the server-side value
        // itself is never more than one refresh cycle stale, so a browser
        // cache longer than that would just serve numbers the server has
        // already moved past.
        Response.json(stats, {
          headers: { "cache-control": "public, max-age=1800" },
        }),
        requestStart,
        metrics,
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (
        message.includes("could not find indexes matching") ||
        message.includes("Quickwit request failed 404")
      ) {
        return withServerTiming(
          Response.json(
            {
              documentCount: 0,
              organizationCount: 0,
              municipalityCount: 0,
              waterBoardCount: 0,
              provinceCount: 0,
            },
            { headers: { "cache-control": "public, max-age=60" } },
          ),
          requestStart,
          metrics,
        );
      }
      reportFailure(error, "stats_failed");
      return withServerTiming(
        apiError("stats_failed", 500, message || "Statistieken ophalen mislukt"),
        requestStart,
        metrics,
      );
    }
  }

  if (url.pathname === "/api/search") {
    const metrics: ServerTimingMetric[] = [];
    const invalidParam = validateSearchParams(url);
    if (invalidParam) {
      return withServerTiming(invalidParam, requestStart, metrics);
    }
    let releasePhraseSlot: (() => void) | undefined;
    if (queryHasPhrase(url.searchParams.get("query") ?? "")) {
      releasePhraseSlot = phraseSearchGate.tryAcquire();
      if (!releasePhraseSlot) {
        const response = apiError(
          "search_busy",
          503,
          "Er lopen al andere zoekvragen met een frase. Probeer het over enkele seconden opnieuw.",
          {
            hint: "Zoekvragen met een frase tussen aanhalingstekens zijn zwaar en lopen beperkt tegelijk. Zonder aanhalingstekens zoek je op dezelfde woorden los, en dat kan altijd.",
          },
        );
        response.headers.set("retry-after", String(PHRASE_BUSY_RETRY_AFTER_SECONDS));
        return withServerTiming(response, requestStart, metrics);
      }
    }
    try {
      const results = await measureTiming(metrics, "search", () =>
        searchMeetings({
          query: url.searchParams.get("query") ?? "",
          organization: url.searchParams.get("organization") ?? "",
          entityType: url.searchParams.get("entityType") ?? "",
          sort: url.searchParams.get("sort") ?? "date_desc",
          dateFrom: url.searchParams.get("dateFrom") ?? "",
          dateTo: url.searchParams.get("dateTo") ?? "",
          offset: Number(url.searchParams.get("offset") ?? "0"),
          limit: Number(url.searchParams.get("limit") ?? "24"),
          deferTotal: url.searchParams.get("total")?.trim() === "later",
          recordTiming: (metric) => metrics.push(metric),
        }),
      );

      return withServerTiming(Response.json(results), requestStart, metrics);
    } catch (error) {
      // Too heavy is not broken. A 500 invites the same request again, which
      // only adds load; this says what to change instead (#348).
      if (error instanceof SearchTimeoutError) {
        return withServerTiming(
          apiError("search_timeout", 504, "Deze zoekvraag duurde te lang.", {
            hint: "Een frase tussen aanhalingstekens kost tijd per woord, en veel meer bij veelvoorkomende woorden zoals 'de', 'van' of 'aan'. Een organization of periode maakt zo'n frase nauwelijks lichter; minder of zeldzamere woorden in de frase wel. Probeer dezelfde vraag niet ongewijzigd opnieuw.",
          }),
          requestStart,
          metrics,
        );
      }
      // Never hand the caller what went wrong verbatim. This used to return the
      // search engine's own message, which carried the generated query with its
      // field names and projection_version, and on the schema-error path an
      // internal split_id (#197). None of that is a caller's business, and it
      // made a bug in our query construction look like their mistake. The
      // detail goes to the log under an id the reporter can quote.
      const requestId = crypto.randomUUID().slice(0, 8);
      const traceId = activeTraceId();
      console.error(
        JSON.stringify({
          level: "error",
          event: "search_failed",
          request_id: requestId,
          ...(traceId ? { trace_id: traceId } : {}),
          // Same shape the performance log uses, which hashes the query rather
          // than storing what people searched for. A failure is not a reason to
          // start keeping that.
          ...searchRequestMetadata(url),
          message: error instanceof Error ? error.message : String(error),
        }),
      );
      reportFailure(error, "search_failed", false);
      return withServerTiming(
        apiError(
          "search_failed",
          500,
          "Zoeken mislukt. Probeer het opnieuw of meld deze fout met het request ID.",
          { request_id: requestId, ...(traceId ? { trace_id: traceId } : {}) },
        ),
        requestStart,
        metrics,
      );
    } finally {
      releasePhraseSlot?.();
    }
  }

  // Any last segment, so a page number that is not one answers
  // invalid_page_number instead of falling through to the entity route, which
  // would read the whole remainder as an id (#408).
  const pageRenderMatch = url.pathname.match(/^\/api\/entities\/([^/]+)\/pdf\/page\/([^/]+)$/);
  if (pageRenderMatch && request.method === "GET") {
    const metrics: ServerTimingMetric[] = [];
    const entityId = decodeURIComponent(pageRenderMatch[1]);
    const pageNumber = /^\d+$/.test(pageRenderMatch[2]) ? parseInt(pageRenderMatch[2], 10) : NaN;

    if (isNaN(pageNumber) || pageNumber < 1) {
      return withServerTiming(
        apiError("invalid_page_number", 400, "Ongeldig paginanummer"),
        requestStart,
        metrics,
      );
    }

    // `scale=2` renders at 192 dpi for screens with two or more device
    // pixels per CSS pixel; the default is the 96 dpi page a laptop shows
    // at its natural size (#286).
    const scale = parsePdfPageScale(url.searchParams.get("scale"));
    if (scale === null) {
      return withServerTiming(
        apiError("invalid_scale", 400, "Ongeldige schaal; kies 1 of 2"),
        requestStart,
        metrics,
      );
    }

    const cacheKey = pdfPageCacheKey(entityId, pageNumber, scale);
    const deadline = performance.now() + VISITOR_STORAGE_BUDGET_MS;
    let cached: Uint8Array | null;
    try {
      cached = await measureTiming(metrics, "cache", () =>
        storage.getObjectBytes(cacheKey, { deadline }),
      );
    } catch (error) {
      return withServerTiming(
        entityFailure(
          error,
          entityId,
          "pdf_render_failed",
          "PDF-pagina kon niet worden weergegeven",
        ),
        requestStart,
        metrics,
      );
    }
    if (cached) {
      const headers = new Headers({
        "content-type": "image/jpeg",
        "cache-control": "public, max-age=31536000, immutable",
      });
      const metadataText = await measureTiming(metrics, "meta", () =>
        storage.getObjectText(pdfPageMetaKey(entityId), { deadline }).catch(() => ""),
      );
      if (metadataText) {
        try {
          const metadata = JSON.parse(metadataText) as { page_count?: number };
          if (typeof metadata.page_count === "number" && metadata.page_count > 0) {
            headers.set("x-pdf-page-count", String(metadata.page_count));
          }
        } catch {
          // Ignore malformed cache metadata and serve the image bytes anyway.
        }
      }
      return withServerTiming(
        new Response(toResponseBuffer(cached), {
          headers,
        }),
        requestStart,
        metrics,
      );
    }

    try {
      const pdfInfo = await measureTiming(metrics, "pdf_lookup", () => getEntityPdfInfo(entityId));
      if (!pdfInfo?.pdfUrl) {
        return withServerTiming(
          apiError("pdf_not_found", 404, "PDF niet gevonden"),
          requestStart,
          metrics,
        );
      }

      let pdfBytes: Uint8Array;
      try {
        pdfBytes = await measureTiming(metrics, "pdf_fetch", () =>
          pdfFetchCache.get(pdfInfo.pdfUrl!),
        );
      } catch (error) {
        if (error instanceof PdfSourceError) {
          return withServerTiming(
            pdfSourceErrorResponse(error.status, storage.holdsUrl(pdfInfo.pdfUrl)),
            requestStart,
            metrics,
          );
        }
        throw error;
      }

      let renderedPage: Awaited<ReturnType<typeof renderPdfPageJpeg>>;
      try {
        renderedPage = await measureTiming(metrics, "render", () =>
          renderPdfPageJpeg(pdfBytes, pageNumber, scale),
        );
      } catch (error) {
        const notFound = error instanceof Error && error.message === "PDF page not found";
        if (!notFound) {
          reportFailure(error, "pdf_render_failed");
        }
        const response = notFound
          ? apiError("pdf_page_not_found", 404, "Pagina niet gevonden")
          : apiError("pdf_render_failed", 500, "PDF-pagina kon niet worden weergegeven");
        return withServerTiming(response, requestStart, metrics);
      }

      const pageCount = renderedPage.pageCount;
      const imageBytes = renderedPage.imageBytes;

      await measureTiming(metrics, "cache_put", () =>
        storage.putObject(cacheKey, imageBytes, { contentType: "image/jpeg" }),
      );
      if (pageCount !== null && pageCount > 0) {
        await measureTiming(metrics, "meta_put", () =>
          storage.putObject(
            pdfPageMetaKey(entityId),
            new TextEncoder().encode(JSON.stringify({ page_count: pageCount })),
            { contentType: "application/json; charset=utf-8" },
          ),
        );
      }

      const headers = new Headers({
        "content-type": "image/jpeg",
        "cache-control": "public, max-age=31536000, immutable",
      });
      if (pageCount !== null) {
        headers.set("x-pdf-page-count", String(pageCount));
      }
      return withServerTiming(
        new Response(toResponseBuffer(imageBytes), { headers }),
        requestStart,
        metrics,
      );
    } catch (error) {
      reportFailure(error, "pdf_render_failed");
      return withServerTiming(
        entityFailure(
          error,
          entityId,
          "pdf_render_failed",
          "PDF-pagina kon niet worden weergegeven",
        ),
        requestStart,
        metrics,
      );
    }
  }

  if (
    url.pathname.startsWith("/api/entities/") &&
    url.pathname.endsWith("/pdf") &&
    request.method === "GET"
  ) {
    const metrics: ServerTimingMetric[] = [];
    const entityId = decodeURIComponent(
      url.pathname.slice("/api/entities/".length, -"/pdf".length),
    );

    try {
      const content = await measureTiming(metrics, "content", () =>
        getEntityContent(entityId, { deadline: performance.now() + VISITOR_STORAGE_BUDGET_MS }),
      );
      if (!content?.pdfUrl) {
        return withServerTiming(
          apiError("pdf_not_found", 404, "PDF niet gevonden"),
          requestStart,
          metrics,
        );
      }

      const upstreamHeaders = new Headers();
      // Range and the conditional headers go to object storage as they came:
      // it holds the ETag and Last-Modified of the stored copy, and answering
      // 304 there spares both the transfer and the client's re-download (#404).
      for (const name of ["range", "if-none-match", "if-modified-since"]) {
        const value = request.headers.get(name);
        if (value) {
          upstreamHeaders.set(name, value);
        }
      }

      const upstream = await measureTiming(metrics, "pdf_fetch", () =>
        fetch(content.pdfUrl!, {
          headers: upstreamHeaders,
          redirect: "follow",
        }),
      );

      if (upstream.status === 304) {
        await upstream.body?.cancel();
        const notModified = new Headers({ "cache-control": "private, max-age=60" });
        for (const name of ["etag", "last-modified"]) {
          const value = upstream.headers.get(name);
          if (value) {
            notModified.set(name, value);
          }
        }
        return withServerTiming(
          new Response(null, { status: 304, headers: notModified }),
          requestStart,
          metrics,
        );
      }

      if (!upstream.ok && upstream.status !== 206) {
        await upstream.body?.cancel();
        return withServerTiming(
          pdfSourceErrorResponse(upstream.status, storage.holdsUrl(content.pdfUrl)),
          requestStart,
          metrics,
        );
      }

      const headers = new Headers();
      const contentType = upstream.headers.get("content-type") ?? "application/pdf";
      headers.set("content-type", contentType);

      const contentLength = upstream.headers.get("content-length");
      if (contentLength) {
        headers.set("content-length", contentLength);
      }

      const contentRange = upstream.headers.get("content-range");
      if (contentRange) {
        headers.set("content-range", contentRange);
      }

      const acceptRanges = upstream.headers.get("accept-ranges");
      headers.set("accept-ranges", acceptRanges ?? "bytes");
      for (const name of ["etag", "last-modified"]) {
        const value = upstream.headers.get(name);
        if (value) {
          headers.set(name, value);
        }
      }
      // Private on purpose: a document taken down on request has to stop being
      // served at once, which a shared cache would not know.
      headers.set("cache-control", "private, max-age=60");

      return withServerTiming(
        new Response(upstream.body, {
          status: upstream.status,
          headers,
        }),
        requestStart,
        metrics,
      );
    } catch (error) {
      reportFailure(error, "pdf_fetch_failed");
      return withServerTiming(
        entityFailure(error, entityId, "pdf_fetch_failed", "PDF ophalen mislukt"),
        requestStart,
        metrics,
      );
    }
  }

  // An entity id never holds a raw slash (one inside an id arrives as %2F), so
  // a path with more segments is a sub-route that does not exist, not an id.
  if (
    url.pathname.startsWith("/api/entities/") &&
    !url.pathname.slice("/api/entities/".length).includes("/") &&
    request.method === "GET"
  ) {
    const metrics: ServerTimingMetric[] = [];
    const entityId = decodeURIComponent(url.pathname.replace("/api/entities/", ""));
    const pagesParam = url.searchParams.get("pages");
    const pages = pagesParam === null ? undefined : parsePageRange(pagesParam);
    if (pages === null) {
      return withServerTiming(
        apiError(
          "invalid_page_number",
          400,
          `Parameter pages moet een pagina of bereik zijn, zoals 3 of 3-5, kreeg "${pagesParam}".`,
        ),
        requestStart,
      );
    }

    try {
      const content = await measureTiming(metrics, "content", () =>
        getEntityContent(entityId, {
          pages,
          deadline: performance.now() + VISITOR_STORAGE_BUDGET_MS,
        }),
      );
      if (!content) {
        const sourceKey = sourceKeyOfEntityId(entityId);
        const gone = sourceKey
          ? entityGoneResponse((await getExportLog()).getEntityRecord(sourceKey, entityId))
          : null;
        if (gone) {
          return withServerTiming(gone, requestStart, metrics);
        }
        return withServerTiming(
          apiError("entity_not_found", 404, "Resultaat niet gevonden"),
          requestStart,
          metrics,
        );
      }
      if (pages && !content.pages) {
        return withServerTiming(
          apiError(
            "pages_not_available",
            404,
            "Van dit item is geen tekst per pagina beschikbaar.",
            {
              hint: "Laat `pages` weg voor de hele tekst.",
            },
          ),
          requestStart,
          metrics,
        );
      }
      if (content.pages?.length === 0) {
        return withServerTiming(
          apiError("pdf_page_not_found", 404, "Pagina niet gevonden", {
            pageCount: content.pageCount,
          }),
          requestStart,
          metrics,
        );
      }
      return withServerTiming(Response.json(content), requestStart, metrics);
    } catch (error) {
      reportFailure(error, "entity_content_failed");
      return withServerTiming(
        entityFailure(error, entityId, "entity_content_failed", "Documentinhoud ophalen mislukt"),
        requestStart,
        metrics,
      );
    }
  }

  /** Addresses that are their own page rather than a file on disk. The docs
   * ones share a single bundle that picks its document from the path — they
   * are documents to read, so they get a real URL a search engine can index
   * and a browser can anchor into, not an overlay on someone's search. */
  const PAGES: Record<string, string> = {
    "/": "/index.html",
    "/admin": "/admin.html",
    "/docs/api": "/docs.html",
    "/docs/migration-guide": "/docs.html",
  };

  // Nothing under /api/ is a file. Answering there with the static handler's
  // plain-text 404 broke the promise that every API error is JSON with a
  // `code`, on exactly the requests where a client needs it: a typo or an old
  // Open Raadsinformatie path (#408).
  if (url.pathname === "/api" || url.pathname.startsWith("/api/")) {
    return withServerTiming(
      apiError("route_not_found", 404, "Onbekend API-adres; zie /docs/api voor de endpoints."),
      requestStart,
    );
  }

  const pathname = PAGES[url.pathname] ?? url.pathname;
  const file = await readStaticFile(pathname);

  if (file) {
    return withServerTiming(
      new Response(toResponseBuffer(file), {
        headers: {
          "content-type": contentType(pathname),
        },
      }),
      requestStart,
    );
  }

  return withServerTiming(new Response("Niet gevonden", { status: 404 }), requestStart);
}

// --- Rate limiting for the public API ---------------------------------------
//
// /api/* is a public reuse API with no throttling at any layer (the Caddyfile
// proxies it straight through, and standard caddy:2 has no rate_limit module).
// On 2026-07-26 a single consumer fanned out concurrent `limit=100` searches:
// 219 of that window's 580 slow requests landed in ~5 minutes, saturating the
// 4-vCPU host and evicting live splits from Quickwit's cache for everybody.
//
// Token bucket per client IP. A search costs one unit per page of 24 results
// (the UI's PAGE_SIZE), so ordinary browsing and paging are unaffected while
// bulk scraping at the 100-result cap is charged 5x. Budget is reported on
// *every* API response, not just rejections, so reusers can self-regulate
// instead of discovering the limit by hitting it.
const RATE_LIMIT_PER_MINUTE = Number(Deno.env.get("WOOZI_RATE_LIMIT_PER_MIN") ?? "60");
const rateLimitEnabled = Number.isFinite(RATE_LIMIT_PER_MINUTE) && RATE_LIMIT_PER_MINUTE > 0;
const rateLimiter = new RateLimiter(RATE_LIMIT_PER_MINUTE);
const phraseSearchGate = new SearchGate(phraseSearchSlots());
const PHRASE_BUSY_RETRY_AFTER_SECONDS = 5;

/** Caddy appends the peer it actually observed to X-Forwarded-For, so the
 * rightmost entry is the trustworthy one -- a client-supplied prefix cannot
 * spoof past it. The container publishes no host port, so requests cannot
 * reach this server except through Caddy. */
function clientKey(request: Request, remoteAddr?: Deno.Addr): string {
  const forwarded = request.headers.get("x-forwarded-for");
  if (forwarded) {
    const parts = forwarded
      .split(",")
      .map((part) => part.trim())
      .filter(Boolean);
    if (parts.length > 0) {
      return parts[parts.length - 1];
    }
  }
  if (remoteAddr && "hostname" in remoteAddr) {
    return (remoteAddr as Deno.NetAddr).hostname;
  }
  return "unknown";
}

/** An export page that could not be read. Object storage that does not hand
 * over a segment is a 503 with Retry-After: trying again later makes sense,
 * and a client should know that (#429). Anything else is our bug, a 500. The
 * detail, with storage keys, goes to the log, not to the caller. */
function exportFailure(error: unknown, feed: "changes" | "snapshot", sourceKey: string): Response {
  const unavailable = error instanceof ExportStorageError;
  const traceId = activeTraceId();
  console.error(
    JSON.stringify({
      level: "error",
      event: "export_failed",
      feed,
      source: sourceKey,
      ...(traceId ? { trace_id: traceId } : {}),
      message: error instanceof Error ? error.message : String(error),
    }),
  );
  if (unavailable) {
    const response = apiError(
      "export_failed",
      503,
      "De opslag gaf dit deel van de export niet op tijd. Probeer het over een minuut opnieuw.",
      { retry_after_seconds: EXPORT_RETRY_AFTER_SECONDS },
    );
    response.headers.set("Retry-After", String(EXPORT_RETRY_AFTER_SECONDS));
    return response;
  }
  reportFailure(error, "export_failed");
  return apiError(
    "export_failed",
    500,
    feed === "changes" ? "Export changes ophalen mislukt." : "Export snapshot ophalen mislukt.",
  );
}

const EXPORT_RETRY_AFTER_SECONDS = 60;

function applyRateLimitHeaders(response: Response, verdict: RateVerdict): void {
  response.headers.set("RateLimit-Limit", String(verdict.limit));
  response.headers.set("RateLimit-Remaining", String(verdict.remaining));
  response.headers.set("RateLimit-Reset", String(verdict.resetSeconds));
}

function rateLimitedResponse(verdict: RateVerdict): Response {
  const response = apiError(
    "rate_limited",
    429,
    `Te veel verzoeken. Probeer het over ${verdict.retryAfterSeconds} seconde(n) opnieuw.`,
    {
      limit_per_minute: verdict.limit,
      retry_after_seconds: verdict.retryAfterSeconds,
      hint: `Een zoekopdracht kost 1 eenheid, plus 1 eenheid per 250 resultaten boven de eerste ${RATE_LIMIT_PAGE_UNIT}: limit=100 kost 1,3. Grotere pagina's zijn dus goedkoper dan meer verzoeken. Spreid je verzoeken, of gebruik /api/export voor bulk. Elke API-response bevat RateLimit-Limit, RateLimit-Remaining en RateLimit-Reset.`,
      documentation: "https://openbesluitvorming.nl/docs/api",
    },
  );
  applyRateLimitHeaders(response, verdict);
  response.headers.set("Retry-After", String(verdict.retryAfterSeconds));
  return response;
}

// /api/ops/* authenticates itself with a bearer token and has its own, much
// smaller budget (see ops_api.ts). Unset token: the route answers 404.
const handleOpsRequest = createOpsHandler({ token: Deno.env.get("WOOZI_OPS_TOKEN") });

const handleReportsRequest = createReportsHandler();

Deno.serve({ port }, async (request, info) => {
  const url = new URL(request.url);
  // Before the rate limiter, so a refused request still says who was refused.
  await annotateApiSpan(request, url.pathname, clientKey(request, info?.remoteAddr));
  if (url.pathname.startsWith(OPS_PATH_PREFIX) || url.pathname === "/api/ops") {
    return await handleOpsRequest(request, clientKey(request, info?.remoteAddr));
  }
  if (url.pathname.startsWith(REPORTS_PATH_PREFIX)) {
    return await handleReportsRequest(request, clientKey(request, info?.remoteAddr));
  }
  // /api/admin/* sits behind Caddy basic auth and is used by ops tooling.
  const rateLimited =
    rateLimitEnabled && url.pathname.startsWith("/api/") && !url.pathname.startsWith("/api/admin/");

  let verdict: RateVerdict | null = null;
  if (rateLimited) {
    const key = clientKey(request, info?.remoteAddr);
    verdict = rateLimiter.consume(key, requestCost(url));
    if (!verdict.allowed) {
      if (verdict.shouldLog) {
        console.warn(
          JSON.stringify({
            level: "warn",
            event: "rate_limited",
            client: key,
            path: url.pathname,
            limit_per_minute: verdict.limit,
            retry_after_seconds: verdict.retryAfterSeconds,
          }),
        );
      }
      const refused = rateLimitedResponse(verdict);
      applyTraceResponse(refused, url.pathname);
      return refused;
    }
  }

  let response: Response;
  try {
    response = await handleRequest(request);
  } catch (error) {
    // Deno answers the plain 500 it always did; this only makes it known.
    reportFailure(error, "unhandled_request");
    throw error;
  }
  if (verdict) {
    applyRateLimitHeaders(response, verdict);
  }
  applyTraceResponse(response, url.pathname);
  logRequestPerformance(request, response);
  return response;
});

console.log(`OpenBesluitvorming draait op http://127.0.0.1:${port}`);
