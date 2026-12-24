import { carryStoredExtraction, isTextLeftInStorage } from "./documents/stored_extraction.ts";
import { buildEntityCommitEvent } from "./events/entity_commit.ts";
import { getExportLog } from "./exports/log.ts";
import { GemeenteOplossingenExtractor } from "./gemeenteoplossingen/extractor.ts";
import { IbabsMeetingExtractor } from "./ibabs/extractor.ts";
import { NotubizMeetingExtractor } from "./notubiz/extractor.ts";
import { ParlaeusExtractor } from "./parlaeus/extractor.ts";
import { type OdsExtractionBundle, OdsExtractor, type OdsRunOutcome } from "./ods/extractor.ts";
import type { QuickwitSearchDocument } from "./quickwit/project.ts";
import { projectEntityCommitToQuickwitDocuments } from "./quickwit/project.ts";
import {
  appendRunIssue,
  clearSourceRemovalSuspects,
  createRun,
  findActiveRun,
  getRunIssueCount,
  isDocumentBlocklisted,
  listQueuedRuns,
  listSourceRemovalSuspects,
  recordSourceRemovalSuspect,
  updateRun,
} from "./ops/store.ts";
import { QuickwitClient } from "./quickwit/client.ts";
import { reindexSource } from "./pipeline/reindex.ts";
import {
  confirmRemovalsAtSource,
  maxSourceRemovalsPerRun,
  SourceRemovalTracker,
  sourceRemovalsEnabled,
} from "./pipeline/source_removals.ts";
import { canProbeSupplier, probeDocumentAtSource } from "./documents/source_presence.ts";
import {
  retractDocumentsGoneAtSource,
  retractMeetingsGoneAtSource,
} from "./ops/delete_document.ts";
import { ObjectStorageClient } from "./storage/s3.ts";
import { currentDerivationVersion, currentProjectionVersion } from "./pipeline/versioning.ts";
import { getProjectableSource, getSource } from "./sources/index.ts";
import { computeAllowedIngestConcurrency } from "./ingest_scheduler.ts";
import type {
  EntityCommitEvent,
  IngestExecutionMode,
  IngestRunRecord,
  IngestRunTrigger,
  SourceDefinition,
  WooziEntity,
} from "./types.ts";

const ingestConcurrencyCap = Math.max(1, Number(Deno.env.get("INGEST_CONCURRENCY") ?? "4"));
const ingestMemoryPerJobMb = Math.max(
  256,
  Number(Deno.env.get("INGEST_MEMORY_PER_JOB_MB") ?? "1400"),
);
const ingestMinFreeMemoryMb = Math.max(
  256,
  Number(Deno.env.get("INGEST_MIN_FREE_MEMORY_MB") ?? "1024"),
);
const quickwitBatchSize = Math.max(1, Number(Deno.env.get("QUICKWIT_BATCH_SIZE") ?? "64"));

type QueuedIngestJob = {
  run: IngestRunRecord;
  sourceKey: string;
  dateFrom: string;
  dateTo: string;
  options: {
    ingestToQuickwit?: boolean;
    trigger?: IngestRunTrigger;
    executionMode?: IngestExecutionMode;
    parentRunId?: string;
  };
};

const pendingJobs: QueuedIngestJob[] = [];
let activeIngestCount = 0;

function getAllowedIngestConcurrency(): number {
  try {
    const memory = Deno.systemMemoryInfo();
    return computeAllowedIngestConcurrency({
      configuredConcurrency: ingestConcurrencyCap,
      availableMemoryBytes: memory.available,
      memoryPerJobMb: ingestMemoryPerJobMb,
      minFreeMemoryMb: ingestMinFreeMemoryMb,
    });
  } catch {
    return ingestConcurrencyCap;
  }
}

function enqueueJob(job: QueuedIngestJob): void {
  if (pendingJobs.some((candidate) => candidate.run.id === job.run.id)) {
    return;
  }
  pendingJobs.push(job);
}

// Use the widest extractor's option type. GemeenteOplossingen and Parlaeus emit
// Committee/Party/Person on top of Meeting/Document, so their onEntity signature
// is a superset of the legacy Notubiz/iBabs ones — TS is happy passing the
// narrower handler into a place expecting the wider one because of param
// contravariance.
type ExtractorOptions = Parameters<GemeenteOplossingenExtractor["extractForDateRange"]>[3];

function runExtractor(
  source: SourceDefinition,
  dateFrom: string,
  dateTo: string,
  options: ExtractorOptions,
) {
  if (source.supplier === "notubiz") {
    return new NotubizMeetingExtractor().extractForDateRange(source, dateFrom, dateTo, options);
  }

  if (source.supplier === "gemeenteoplossingen") {
    return new GemeenteOplossingenExtractor().extractForDateRange(
      source,
      dateFrom,
      dateTo,
      options,
    );
  }

  if (source.supplier === "parlaeus") {
    return new ParlaeusExtractor().extractForDateRange(source, dateFrom, dateTo, options);
  }

  if (source.supplier === "ods") {
    return new OdsExtractor().extractForDateRange(source, dateFrom, dateTo, options);
  }

  return new IbabsMeetingExtractor().extractForDateRange(source, dateFrom, dateTo, options);
}

export async function executeIngest(
  run: IngestRunRecord,
  sourceKey: string,
  dateFrom: string,
  dateTo: string,
  options: {
    ingestToQuickwit?: boolean;
    trigger?: IngestRunTrigger;
    executionMode?: IngestExecutionMode;
    parentRunId?: string;
    /** Called on every sign of extraction progress, so a watchdog can tell a
     * live-but-slow run apart from a wedged one. */
    onHeartbeat?: () => void;
  } = {},
): Promise<{
  run: IngestRunRecord;
  quickwit_index_id?: string;
}> {
  if (options.executionMode === "retry_failed_documents") {
    throw new Error(`Execution mode "${options.executionMode}" is not implemented yet.`);
  }

  if (options.executionMode === "reindex_only") {
    return await executeReindexOnly(run, sourceKey, options);
  }

  try {
    const source = getSource(sourceKey);
    let currentRun = run;
    let quickwit: QuickwitClient | null = null;
    let quickwitIndexId: string | undefined;
    const pendingDocuments: QuickwitSearchDocument[] = [];

    const flushQuickwitBatch = async (): Promise<void> => {
      if (!quickwit || pendingDocuments.length === 0) {
        return;
      }
      const batch = pendingDocuments.splice(0, pendingDocuments.length);
      await quickwit.ingestDocuments(batch);
    };

    if (options.ingestToQuickwit) {
      quickwit = new QuickwitClient();
      const configPath = new URL("../quickwit/index-config.json", import.meta.url);
      await quickwit.waitUntilReady();
      await quickwit.ensureIndex(configPath.pathname);
      quickwitIndexId = Deno.env.get("QUICKWIT_INDEX_ID") ?? "woozi-events";
    }

    const exportLog = options.ingestToQuickwit ? await getExportLog() : null;
    const removals =
      exportLog && sourceRemovalsEnabled() && canProbeSupplier(source.supplier)
        ? new SourceRemovalTracker(source.key, exportLog)
        : null;

    const extraction = await runExtractor(source, dateFrom, dateTo, {
      executionMode: options.executionMode,
      retainEntities: false,
      retainIssues: false,
      onProgress: async (stats) => {
        options.onHeartbeat?.();
        currentRun = await updateRun(run.id, {
          meeting_count: stats.meeting_count,
          document_count: stats.document_count,
          motion_count: stats.motion_count ?? 0,
          recording_count: stats.recording_count ?? 0,
          cache_hits: stats.cache_hits,
          downloaded_count: stats.downloaded_count,
          issue_count: stats.issue_count,
        });
      },
      onIssue: async (issue, stats) => {
        options.onHeartbeat?.();
        await appendRunIssue(run.id, issue);
        currentRun = await updateRun(run.id, {
          meeting_count: stats.meeting_count,
          document_count: stats.document_count,
          motion_count: stats.motion_count ?? 0,
          recording_count: stats.recording_count ?? 0,
          cache_hits: stats.cache_hits,
          downloaded_count: stats.downloaded_count,
          issue_count: stats.issue_count,
        });
      },
      onEntity: async (entity) => {
        options.onHeartbeat?.();
        removals?.observeEmitted(entity.id);
        // Blocklisted entities (taken down, e.g. BSN) are neither indexed nor
        // exported. materializeDocument also refuses to re-materialize
        // documents, but this guard covers every extractor path centrally.
        // Recordings are checked too: a transcript is free text like document
        // markdown, so it is the same takedown surface.
        if (
          (entity.type === "Document" || entity.type === "Recording") &&
          (await isDocumentBlocklisted(entity.id))
        ) {
          console.log(`[blocklist] ${sourceKey} skipped ${entity.id}`);
          return;
        }
        const mem = Deno.memoryUsage();
        const rss = Math.round(mem.rss / 1024 / 1024);
        const heap = Math.round(mem.heapUsed / 1024 / 1024);
        const mdSize =
          entity.type === "Document" && entity.md_text
            ? entity.md_text.reduce((a, b) => a + b.length, 0)
            : 0;
        const chunksSize =
          entity.type === "Document" && entity.page_chunks
            ? JSON.stringify(entity.page_chunks).length
            : 0;
        console.log(
          `[mem] ${sourceKey} entity=${entity.type} rss=${rss}MB heap=${heap}MB pending=${pendingDocuments.length} md=${Math.round(mdSize / 1024)}KB chunks=${Math.round(chunksSize / 1024)}KB`,
        );
        if (!quickwit) {
          return;
        }
        // Project immediately to compact Quickwit documents and discard the
        // large entity (md_text, page_chunks, raw) right away. Only the small
        // projected documents are buffered until the next flush.
        if (entity.type === "Meeting") {
          // Before the commit below overwrites the meeting's previous
          // document list.
          removals?.observeMeeting(entity);
        }
        const event = await buildEntityCommitEvent(
          exportLog && isTextLeftInStorage(entity)
            ? carryStoredExtraction(
                entity,
                exportLog.getEntityRecord(entity.source_info.source, entity.id),
              )
            : entity,
        );
        exportLog?.recordCommit(event);
        const projected = projectEntityCommitToQuickwitDocuments(event);
        pendingDocuments.push(...projected);
        if (pendingDocuments.length >= quickwitBatchSize) {
          await flushQuickwitBatch();
        }
      },
    });
    await flushQuickwitBatch();

    if (removals && quickwit && exportLog) {
      await retractRemovedDocuments(run.id, source, removals, quickwit, exportLog);
    }

    // Only a run that writes to search and the export log may move the
    // feed's cursor on; a dry run reads the same rows again next time.
    if ("ods" in extraction && quickwit && exportLog) {
      const { ods } = extraction as OdsExtractionBundle;
      await retractOdsWithdrawals(run.id, source, ods, quickwit, exportLog);
    }

    if (exportLog) {
      try {
        await exportLog.flush(source.key);
      } catch (error) {
        // Segment publishing is retried implicitly: unflushed records stay in
        // the pending table, remain readable via the changes endpoint, and are
        // included in the next successful flush.
        await appendRunIssue(run.id, {
          severity: "warning",
          step: "export_log_flush",
          message: error instanceof Error ? error.message : "Export log flush failed",
        });
      }
    }

    const status = extraction.stats.issue_count > 0 ? "partial" : "succeeded";
    const updated = await updateRun(run.id, {
      ...currentRun,
      status,
      finished_at: new Date().toISOString(),
      meeting_count: extraction.stats.meeting_count,
      document_count: extraction.stats.document_count,
      motion_count: extraction.stats.motion_count ?? 0,
      recording_count: extraction.stats.recording_count ?? 0,
      cache_hits: extraction.stats.cache_hits,
      downloaded_count: extraction.stats.downloaded_count,
      issue_count: extraction.stats.issue_count,
      quickwit_index_id: quickwitIndexId,
    });

    return {
      run: updated,
      quickwit_index_id: quickwitIndexId,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : "Extraction failed";
    await appendRunIssue(run.id, {
      severity: "error",
      step: "ingest_quickwit",
      message,
    });
    const issueCount = await getRunIssueCount(run.id);
    const updated = await updateRun(run.id, {
      status: "failed",
      finished_at: new Date().toISOString(),
      error_message: message,
      issue_count: issueCount || 1,
    });
    throw new Error(`Run ${updated.id} failed: ${message}`);
  }
}

/**
 * Retract what an ODS feed withdrew (`delete` or `redact`), then store how
 * far the feed was read. The source says so itself, so unlike
 * `retractRemovedDocuments` there is no second sighting or probe. The cursor
 * only moves when every retraction got all the way: otherwise the next run
 * reads the same rows and tries again.
 */
async function retractOdsWithdrawals(
  runId: string,
  source: SourceDefinition,
  ods: OdsRunOutcome,
  quickwit: QuickwitClient,
  exportLog: Awaited<ReturnType<typeof getExportLog>>,
): Promise<void> {
  const step = "source_removals" as const;
  try {
    const outcomes = [
      ...(ods.retractDocuments.length > 0
        ? await retractDocumentsGoneAtSource(ods.retractDocuments, {
            quickwit,
            storage: await ObjectStorageClient.fromEnvironment(),
            exportLog,
          })
        : []),
      ...(await retractMeetingsGoneAtSource(ods.retractMeetings, {
        sourceKey: source.key,
        supplier: source.supplier,
        quickwit,
        exportLog,
      })),
    ];
    let complete = true;
    for (const outcome of outcomes) {
      const done = outcome.reached === "deleted" && !outcome.error;
      complete &&= done;
      await appendRunIssue(runId, {
        severity: done ? "info" : "warning",
        step,
        entity_id: outcome.entityId,
        message: done
          ? "Ingetrokken: de bron trok het in."
          : `Intrekking onvolledig (stap bereikt: ${outcome.reached}): ${
              outcome.error ?? "onbekend"
            }`,
      });
    }
    if (complete) {
      await ods.commit();
    }
  } catch (error) {
    await appendRunIssue(runId, {
      severity: "warning",
      step,
      message: `Verwerken van de ODS-feed mislukt: ${
        error instanceof Error ? error.message : String(error)
      }`,
    });
  }
}

/**
 * Retract the documents this run found taken off their meeting at the source.
 * Runs after extraction so a document that only moved has been seen by then.
 *
 * Every decision lands in the run's issues with the supplier's answer as
 * evidence: retracted and kept documents as "info", anything left half done
 * as "warning" naming the step it reached, so it can be finished by hand
 * with scripts/delete_document.ts. A failure here never fails the import:
 * everything the run imported is already written.
 */
async function retractRemovedDocuments(
  runId: string,
  source: SourceDefinition,
  removals: SourceRemovalTracker,
  quickwit: QuickwitClient,
  exportLog: Awaited<ReturnType<typeof getExportLog>>,
): Promise<void> {
  const step = "source_removals" as const;
  const note = (
    severity: "info" | "warning",
    message: string,
    entityId?: string,
    details?: unknown,
  ) =>
    appendRunIssue(runId, {
      severity,
      step,
      message,
      ...(entityId ? { entity_id: entityId } : {}),
      ...(details === undefined ? {} : { details: JSON.stringify(details) }),
    });

  try {
    const plan = removals.plan(maxSourceRemovalsPerRun(), {
      suspects: await listSourceRemovalSuspects(source.key),
    });
    await clearSourceRemovalSuspects(plan.clearSuspects ?? []);
    for (const meetingId of plan.skippedMeetings) {
      await note(
        "info",
        "Vergadering verloor al haar documenten tegelijk; niets ingetrokken.",
        meetingId,
      );
    }
    if (plan.capExceeded) {
      await note(
        "warning",
        `${plan.capExceeded.candidates} documenten lijken bij de bron verwijderd, meer dan ` +
          `${plan.capExceeded.max} per run; niets ingetrokken, controleer handmatig.`,
      );
      return;
    }
    const confirmed = await confirmRemovalsAtSource(plan, {
      sourceKey: source.key,
      supplier: source.supplier,
      log: exportLog,
      probe: probeDocumentAtSource,
    });
    // The supplier serves it again: whatever the first sighting was, it is over.
    await clearSourceRemovalSuspects(
      confirmed.kept
        .filter((entry) => entry.firstSeenAt && entry.probe?.presence === "live")
        .map((entry) => entry.entityId),
    );
    for (const entry of confirmed.kept) {
      await note(
        "info",
        confirmed.controlFailed
          ? "Van de agenda gehaald; niet ingetrokken omdat het controledocument niet als beschikbaar antwoordde."
          : "Van de agenda gehaald maar nog beschikbaar bij de bron; niet ingetrokken.",
        entry.entityId,
        { meeting_id: entry.meetingId, probe: entry.probe, control: confirmed.control },
      );
    }
    const firstSightings = confirmed.remove.filter((entry) => !entry.firstSeenAt);
    for (const entry of firstSightings) {
      await recordSourceRemovalSuspect(source.key, entry);
      await note(
        "info",
        "Van de agenda gehaald en weg bij de bron; wordt ingetrokken als een volgende run hetzelfde ziet.",
        entry.entityId,
        { meeting_id: entry.meetingId, probe: entry.probe, control: confirmed.control },
      );
    }
    const retract = confirmed.remove.filter((entry) => entry.firstSeenAt);
    if (retract.length === 0) {
      return;
    }
    const outcomes = await retractDocumentsGoneAtSource(retract, {
      quickwit,
      storage: await ObjectStorageClient.fromEnvironment(),
      exportLog,
    });
    for (const outcome of outcomes) {
      const entry = retract.find((candidate) => candidate.entityId === outcome.entityId)!;
      const details = {
        meeting_id: entry.meetingId,
        first_seen_at: entry.firstSeenAt,
        probe: entry.probe,
        control: confirmed.control,
        reached: outcome.reached,
        ...(outcome.error ? { error: outcome.error } : {}),
      };
      if (outcome.reached === "deleted" && !outcome.error) {
        await clearSourceRemovalSuspects([outcome.entityId]);
        await note("info", "Ingetrokken: verwijderd bij de bron.", outcome.entityId, details);
      } else {
        await note(
          "warning",
          `Intrekking onvolledig (stap bereikt: ${outcome.reached}): ${outcome.error ?? "onbekend"}`,
          outcome.entityId,
          details,
        );
      }
    }
  } catch (error) {
    await note(
      "warning",
      `Intrekken van bij de bron verwijderde documenten mislukt: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}

/**
 * Re-project a source's stored entities into Quickwit.
 *
 * Deliberately never calls a supplier API: this exists for projection changes
 * (a new field, a bumped `WOOZI_PROJECTION_VERSION`, a freshly created index)
 * where a full re-import would mean re-downloading documents we already have.
 * It cannot conjure data that was never imported — a new entity type still
 * needs a real import first.
 */
async function executeReindexOnly(
  run: IngestRunRecord,
  sourceKey: string,
  options: { ingestToQuickwit?: boolean; onHeartbeat?: () => void },
): Promise<{ run: IngestRunRecord; quickwit_index_id?: string }> {
  try {
    // Same reasoning as in startIngest: replaying the export log does not need
    // the source to still be importable.
    const source = getProjectableSource(sourceKey);

    if (!options.ingestToQuickwit) {
      throw new Error("Reindex needs Quickwit ingestion enabled; there is nothing else to write.");
    }

    const quickwit = new QuickwitClient();
    const configPath = new URL("../quickwit/index-config.json", import.meta.url);
    await quickwit.waitUntilReady();
    await quickwit.ensureIndex(configPath.pathname);
    const quickwitIndexId = Deno.env.get("QUICKWIT_INDEX_ID") ?? "woozi-events";

    const exportLog = await getExportLog();
    const storage = await ObjectStorageClient.fromEnvironment();
    let currentRun = run;
    const oversizedRows: string[] = [];

    const stats = await reindexSource(source.key, {
      exportLog,
      storage,
      batchSize: quickwitBatchSize,
      ingest: (documents) =>
        quickwit.ingestDocuments(documents, ({ entityId, bytes }) => {
          // Surfaced as a run issue rather than swallowed: a row too large for
          // the index to accept is a real gap in what is searchable, and the
          // only place anyone would ever see it is here.
          oversizedRows.push(
            `${entityId ?? "(onbekende rij)"} overgeslagen: ${Math.round(bytes / 1_000_000)} MB, ` +
              `boven de limiet van de zoekindex`,
          );
        }),
      onProgress: async (progress) => {
        options.onHeartbeat?.();
        currentRun = await updateRun(run.id, {
          // Reindex has no notion of meetings versus documents beyond what it
          // reads back, so report entities under the document counter and keep
          // meeting_count at zero rather than inventing a number.
          document_count: progress.entity_count,
          cache_hits: progress.rehydrated_count,
          issue_count: progress.issue_count,
        });
      },
      onIssue: async (issue) => {
        options.onHeartbeat?.();
        await appendRunIssue(run.id, issue);
      },
    });

    for (const message of oversizedRows) {
      await appendRunIssue(run.id, { severity: "warning", step: "ingest_quickwit", message });
      stats.issue_count += 1;
    }

    console.log(
      `[reindex] ${sourceKey} entities=${stats.entity_count} documents=${stats.document_count} ` +
        `rehydrated=${stats.rehydrated_count} issues=${stats.issue_count} ` +
        `oversized=${oversizedRows.length}`,
    );

    const updated = await updateRun(run.id, {
      ...currentRun,
      status: stats.issue_count > 0 ? "partial" : "succeeded",
      finished_at: new Date().toISOString(),
      document_count: stats.entity_count,
      cache_hits: stats.rehydrated_count,
      issue_count: stats.issue_count,
      quickwit_index_id: quickwitIndexId,
    });

    return { run: updated, quickwit_index_id: quickwitIndexId };
  } catch (error) {
    const message = error instanceof Error ? error.message : "Reindex failed";
    await appendRunIssue(run.id, { severity: "error", step: "ingest_quickwit", message });
    const issueCount = await getRunIssueCount(run.id);
    const updated = await updateRun(run.id, {
      status: "failed",
      finished_at: new Date().toISOString(),
      error_message: message,
      issue_count: issueCount || 1,
    });
    throw new Error(`Run ${updated.id} failed: ${message}`);
  }
}

async function drainIngestQueue(): Promise<void> {
  while (pendingJobs.length > 0) {
    const allowedConcurrency = getAllowedIngestConcurrency();
    if (activeIngestCount >= allowedConcurrency) {
      return;
    }

    const job = pendingJobs.shift();
    if (!job) {
      return;
    }

    activeIngestCount += 1;
    void (async () => {
      try {
        const runningRun = await updateRun(job.run.id, {
          status: "running",
          error_message: undefined,
        });
        await executeIngest(runningRun, job.sourceKey, job.dateFrom, job.dateTo, job.options);
      } catch (error) {
        console.error("Background ingest failed", error);
      } finally {
        activeIngestCount -= 1;
        void drainIngestQueue();
      }
    })();
  }
}

export async function runIngest(
  sourceKey: string,
  dateFrom: string,
  dateTo: string,
  options: {
    ingestToQuickwit?: boolean;
    trigger?: IngestRunTrigger;
    executionMode?: IngestExecutionMode;
    parentRunId?: string;
  } = {},
): Promise<{
  run: IngestRunRecord;
  quickwit_index_id?: string;
}> {
  const source = getSource(sourceKey);
  const executionMode = options.executionMode ?? "full";
  const activeRun = await findActiveRun({
    sourceKey: source.key,
    dateFrom,
    dateTo,
    executionMode,
  });
  if (activeRun) {
    throw new Error(
      `Er draait al een import voor ${source.key} (${dateFrom} t/m ${dateTo}) met run ${activeRun.id}.`,
    );
  }

  const run = await createRun({
    source_key: source.key,
    supplier: source.supplier,
    date_from: dateFrom,
    date_to: dateTo,
    trigger: options.trigger ?? "user",
    execution_mode: executionMode,
    parent_run_id: options.parentRunId,
    projection_version: currentProjectionVersion(),
    derivation_version: currentDerivationVersion(),
  });

  return await executeIngest(run, sourceKey, dateFrom, dateTo, options);
}

export async function startIngest(
  sourceKey: string,
  dateFrom: string,
  dateTo: string,
  options: {
    ingestToQuickwit?: boolean;
    trigger?: IngestRunTrigger;
    executionMode?: IngestExecutionMode;
    parentRunId?: string;
  } = {},
): Promise<IngestRunRecord> {
  const executionMode = options.executionMode ?? "full";
  // A reindex replays the export log and never calls a supplier, so a source
  // that is no longer imported can still be reprojected. See
  // getProjectableSource.
  const source =
    executionMode === "reindex_only" ? getProjectableSource(sourceKey) : getSource(sourceKey);
  const activeRun = await findActiveRun({
    sourceKey: source.key,
    dateFrom,
    dateTo,
    executionMode,
  });
  if (activeRun) {
    throw new Error(
      `Er draait al een import voor ${source.key} (${dateFrom} t/m ${dateTo}) met run ${activeRun.id}.`,
    );
  }

  const run = await createRun({
    source_key: source.key,
    supplier: source.supplier,
    date_from: dateFrom,
    date_to: dateTo,
    trigger: options.trigger ?? "user",
    execution_mode: executionMode,
    parent_run_id: options.parentRunId,
    status: "queued",
    projection_version: currentProjectionVersion(),
    derivation_version: currentDerivationVersion(),
  });

  return run;
}

export async function resumeQueuedIngests(): Promise<IngestRunRecord[]> {
  const runs = await listQueuedRuns();
  for (const run of runs) {
    enqueueJob({
      run,
      sourceKey: run.source_key,
      dateFrom: run.date_from,
      dateTo: run.date_to,
      options: {
        ingestToQuickwit: true,
        trigger: run.trigger,
        executionMode: run.execution_mode,
        parentRunId: run.parent_run_id,
      },
    });
  }
  void drainIngestQueue();
  return runs;
}
