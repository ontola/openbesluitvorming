/**
 * One run of the source revalidation sweep: which documents to ask the
 * supplier about, and which answers to believe. See
 * scripts/revalidate_documents.ts for the design and its history. Nothing here
 * deletes anything.
 */
import type { ExportChangeRecord } from "../types.ts";
import type { SourcePresence } from "./source_presence.ts";

const ORG_DOWN_MIN_SAMPLE = 10;
const ORG_DOWN_RATIO = 0.95;
/** Documents of the same source asked about before a suspect's second or third
 * "gone" is believed. One live answer is enough. */
const CONTROL_DOCUMENTS = 3;

export interface SweepDocument {
  entityId: string;
  sourceKey: string;
  url?: string;
}

/** Where the previous run stopped, in the order of source key and entity id. */
export interface SweepPosition {
  sourceKey: string;
  entityId: string;
}

export interface SweepDependencies {
  /** The supplier's sources, sorted by key. */
  sourceKeys: readonly string[];
  readDocuments(
    sourceKey: string,
    afterEntityId: string,
    limit: number,
  ): readonly ExportChangeRecord[];
  /** The live record, or null when we no longer serve the document. */
  readDocument(sourceKey: string, entityId: string): ExportChangeRecord | null;
  probe(url: string | undefined): Promise<SourcePresence>;
}

export interface SweepOutcome {
  checked: number;
  live: number;
  gone: number;
  /** Only our version is old; see source_presence.ts. */
  superseded: number;
  unknown: number;
  results: Array<{ document: SweepDocument; status: "live" | "gone" }>;
  /** Sources where (almost) everything was gone: an outage, nothing recorded. */
  downSourceKeys: string[];
  /** Suspects we no longer serve, or that turned out to be an old version of a
   * document: nothing left to report. */
  forgotten: string[];
  /** Where the next run starts; null when this one reached the end. */
  position: SweepPosition | null;
}

function toSweepDocument(record: ExportChangeRecord): SweepDocument {
  return {
    entityId: record.entity_id,
    sourceKey: record.source_key,
    url: (record.payload as { original_url?: string } | undefined)?.original_url,
  };
}

/** The next documents after `position`, across sources. */
export function nextDocuments(
  deps: Pick<SweepDependencies, "sourceKeys" | "readDocuments">,
  position: SweepPosition | null,
  limit: number,
): { documents: SweepDocument[]; position: SweepPosition | null } {
  const documents: SweepDocument[] = [];
  for (const sourceKey of deps.sourceKeys) {
    if (position && sourceKey < position.sourceKey) {
      continue;
    }
    const after = position?.sourceKey === sourceKey ? position.entityId : "";
    documents.push(
      ...deps.readDocuments(sourceKey, after, limit - documents.length).map(toSweepDocument),
    );
    if (documents.length >= limit) {
      const last = documents[documents.length - 1];
      return { documents, position: { sourceKey: last.sourceKey, entityId: last.entityId } };
    }
  }
  return { documents, position: null };
}

export async function runRevalidationSweep(
  deps: SweepDependencies,
  options: {
    position: SweepPosition | null;
    /** Documents that were gone before. They get up to half the budget: a
     * sweep of millions never comes past them again in time by itself. */
    suspects: ReadonlyArray<{ entityId: string; sourceKey: string }>;
    limit: number;
  },
): Promise<SweepOutcome> {
  const outcome: SweepOutcome = {
    checked: 0,
    live: 0,
    gone: 0,
    superseded: 0,
    unknown: 0,
    results: [],
    downSourceKeys: [],
    forgotten: [],
    position: null,
  };
  const probe = async (document: SweepDocument): Promise<SourcePresence> => {
    outcome.checked += 1;
    const status = await deps.probe(document.url);
    outcome[status] += 1;
    return status;
  };

  const suspects = options.suspects.slice(0, Math.floor(options.limit / 2));
  const suspectIds = new Set(options.suspects.map((suspect) => suspect.entityId));
  const sourceAnswers = new Map<string, boolean>();
  for (const suspect of suspects) {
    const record = deps.readDocument(suspect.sourceKey, suspect.entityId);
    if (!record) {
      outcome.forgotten.push(suspect.entityId);
      continue;
    }
    const document = toSweepDocument(record);
    const status = await probe(document);
    if (status === "superseded") {
      outcome.forgotten.push(suspect.entityId);
      continue;
    }
    if (status === "unknown") {
      continue;
    }
    if (status === "gone") {
      let answers = sourceAnswers.get(suspect.sourceKey);
      if (answers === undefined) {
        answers = false;
        const controls = deps
          .readDocuments(suspect.sourceKey, suspect.entityId, suspectIds.size + CONTROL_DOCUMENTS)
          .filter((control) => !suspectIds.has(control.entity_id))
          .slice(0, CONTROL_DOCUMENTS);
        for (const control of controls) {
          if ((await probe(toSweepDocument(control))) === "live") {
            answers = true;
            break;
          }
        }
        sourceAnswers.set(suspect.sourceKey, answers);
      }
      if (!answers) {
        continue; // no proof that the source itself still answers
      }
    }
    outcome.results.push({ document, status });
  }

  const next = nextDocuments(deps, options.position, options.limit - suspects.length);
  outcome.position = next.position;
  const bySource = new Map<string, SweepOutcome["results"]>();
  for (const document of next.documents) {
    if (suspectIds.has(document.entityId)) {
      continue; // asked above; twice in one run is not two days
    }
    const status = await probe(document);
    if (status === "unknown" || status === "superseded") {
      continue;
    }
    const results = bySource.get(document.sourceKey) ?? [];
    results.push({ document, status });
    bySource.set(document.sourceKey, results);
  }
  for (const [sourceKey, results] of bySource) {
    const gone = results.filter((result) => result.status === "gone").length;
    if (results.length >= ORG_DOWN_MIN_SAMPLE && gone / results.length >= ORG_DOWN_RATIO) {
      outcome.downSourceKeys.push(sourceKey);
    } else {
      outcome.results.push(...results);
    }
  }
  return outcome;
}
