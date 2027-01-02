// Periodic revalidation sweep: checks whether documents OpenBesluitvorming
// still serves have actually been removed at the source (iBabs / Notubiz),
// WITHOUT re-downloading anything -- just a cheap existence check against
// the source API/CDN.
//
// Usage:
//   deno run -A scripts/revalidate_documents.ts --supplier ibabs --limit 500
//   deno run -A scripts/revalidate_documents.ts --supplier notubiz --limit 500
//   deno run -A scripts/revalidate_documents.ts --supplier ibabs --report-only
//
// Design (mirrors local_scripts/revalidate_source.py, built for ori3, see
// that file's history for the calibration story -- Steenwijkerland 2026-07):
//   - Never trust a single miss. Only whitelisted, calibrated "definitely
//     gone" responses count; anything else (timeout, 5xx, unexpected status)
//     is "unknown" and is neither a hit nor a miss.
//   - Distinguish an org-wide outage from real per-document deletions by
//     SHAPE, not a global percentage: if (almost) 100% of one source_key's
//     documents come back "gone" in a run, that's a technical problem, not a
//     privacy decision -- skip recording misses for that source_key this run
//     and warn instead. A mix of live and gone within one source_key is
//     trusted and processed normally, however high the gone ratio.
//   - Require several consecutive gone-runs (CONFIRM_THRESHOLD) before a
//     document is reported as confirmed-gone. Documents that were gone before
//     are asked again first, next to a live document of the same source.
//   - Walk the export log by source and entity id. The sweep used to page
//     through Quickwit with an offset, which stops at 10,000 (every night
//     failed there from December 2026 on) and shifts under new rows.
//   - This script NEVER deletes anything. It only reports entity ids that
//     reached the confirmation threshold, for manual review and (if
//     legitimate) manual deletion via scripts/delete_document.ts.
//
// The calibration below lives in src/documents/source_presence.ts, shared
// with the import's own retraction of documents taken off a meeting.
//
// Calibrated "definitely gone" signals (tested 2026-07-23 against known live
// and known-gone documents, using OpenBesluitvorming's own original_url
// shapes -- these differ from ori3's, so ori3's calibration does NOT
// transfer as-is):
//   - iBabs (PublicDownloadURL, same publicdownload.aspx endpoint as ori3):
//     HTTP 403 or 404 = gone. HTTP 200 = live. Anything else = unknown.
//   - Notubiz (canonicalDocumentDownloadUrl, api.notubiz.nl/document/{id}/{version}):
//     HTTP 400 with an XML body containing "<error_code>" = gone (observed
//     message: "Document kan niet gedownload worden"). HTTP 200 = live.
//     Error code 2495234254 ("U moet een token doorgeven") = superseded: a
//     newer version exists, so never a miss.
//     Anything else (including a bare 404, which this endpoint does not use)
//     = unknown.
//   - Parlaeus / Gemeenteoplossingen: not yet calibrated. Always "unknown" --
//     do not guess a gone-signal without testing it against real documents
//     first, exactly as this file's own history warns against.
//
// Must run where the export log and the ops SQLite database are reachable (e.g.
// inside the running openbesluitvorming container).

import {
  forgetRevalidation,
  getRevalidationPosition,
  listConfirmedGoneDocuments,
  listRevalidationSuspects,
  recordRevalidationResult,
  setRevalidationPosition,
} from "../src/ops/store.ts";
import { runRevalidationSweep } from "../src/documents/revalidation.ts";
import { probeDocumentAtSource } from "../src/documents/source_presence.ts";
import { getExportLog } from "../src/exports/log.ts";
import { listCatalogSources } from "../src/sources/index.ts";

const SLEEP_BETWEEN_REQUESTS_MS = 250;
const CONFIRM_THRESHOLD = 3;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function report(supplier: string): Promise<void> {
  const confirmed = await listConfirmedGoneDocuments(supplier, CONFIRM_THRESHOLD);
  if (confirmed.length === 0) {
    console.log(
      `no confirmed-gone ${supplier} documents yet (threshold=${CONFIRM_THRESHOLD} consecutive gone-runs)`,
    );
    return;
  }
  console.log(
    `\n=== confirmed gone at source (${supplier}), review and delete manually if legitimate ===`,
  );
  for (const entry of confirmed) {
    console.log(
      `  entity_id=${entry.entity_id}  source_key=${entry.source_key}  streak=${entry.streak}  last_checked=${entry.last_checked_at}  url=${entry.url}`,
    );
  }
}

async function runSweep(supplier: string, limit: number): Promise<void> {
  const log = await getExportLog();
  const outcome = await runRevalidationSweep(
    {
      sourceKeys: listCatalogSources()
        .filter((source) => source.supplier === supplier)
        .map((source) => source.key)
        .sort(),
      readDocuments: (sourceKey, afterEntityId, count) =>
        log.readSnapshot(sourceKey, {
          cursor: afterEntityId,
          limit: count,
          entityTypes: ["Document"],
        }).records,
      readDocument: (sourceKey, entityId) => {
        const record = log.getEntityRecord(sourceKey, entityId);
        return record?.op === "upsert" ? record : null;
      },
      probe: async (url) => {
        const { presence } = await probeDocumentAtSource(supplier, url);
        await sleep(SLEEP_BETWEEN_REQUESTS_MS);
        return presence;
      },
    },
    {
      position: await getRevalidationPosition(supplier),
      suspects: await listRevalidationSuspects(supplier),
      limit,
    },
  );

  console.log(
    `supplier=${supplier} checked=${outcome.checked} live=${outcome.live} gone=${outcome.gone} superseded=${outcome.superseded} unknown=${outcome.unknown}`,
  );
  for (const sourceKey of outcome.downSourceKeys) {
    console.log(
      `  source_key '${sourceKey}' looks fully unreachable -- treating as an outage/API problem, NOT recording these as deletions`,
    );
  }

  for (const { document, status } of outcome.results) {
    await recordRevalidationResult(
      document.entityId,
      supplier,
      document.sourceKey,
      status,
      document.url ?? null,
    );
  }
  await forgetRevalidation(outcome.forgotten);
  await setRevalidationPosition(supplier, outcome.position);
  console.log(
    outcome.position
      ? `  next run starts after ${outcome.position.entityId}`
      : `  reached the last ${supplier} document; the next run starts over`,
  );
  await report(supplier);
}

function argValue(name: string): string | null {
  const index = Deno.args.indexOf(`--${name}`);
  if (index >= 0 && index + 1 < Deno.args.length) {
    return Deno.args[index + 1];
  }
  return null;
}

async function main(): Promise<void> {
  const supplier = argValue("supplier");
  if (!supplier) {
    console.error(
      "Usage: revalidate_documents.ts --supplier <ibabs|notubiz> [--limit N] [--report-only]",
    );
    Deno.exit(1);
  }

  if (Deno.args.includes("--report-only")) {
    await report(supplier);
    return;
  }

  const limit = Number(argValue("limit") ?? "500");
  await runSweep(supplier, limit);
}

await main();
