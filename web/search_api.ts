import type {
  AdminCoverageCell,
  AdminCoverageResponse,
  AdminCoverageRow,
  EntityContentResponse,
  MeetingAgendaItem,
  MeetingMotion,
  MeetingRecording,
  SearchResponse,
  SearchResult,
} from "../src/types.ts";
import { getConfigValue } from "../src/config.ts";
import { countLiveEntitiesOffThread } from "../src/exports/live_counts.ts";
import { getExportLog } from "../src/exports/log.ts";
import { resultContradictsTally } from "../src/motions/normalize.ts";
import { NotubizClient } from "../src/notubiz/client.ts";
import { normalizeNotubizAgendaItems } from "../src/notubiz/normalize.ts";
import {
  currentProjectionVersion,
  projectionSupportsDateSort,
  projectionSupportsPhraseSearch,
} from "../src/pipeline/versioning.ts";
import { getSearchTimeoutMs, QuickwitClient, SearchTimeoutError } from "../src/quickwit/client.ts";
import { listCatalogSources } from "../src/sources/catalog.ts";
import { getProjectableSource, getSource, listSources } from "../src/sources/index.ts";
import { ObjectStorageClient } from "../src/storage/s3.ts";
import { readTranscript } from "../src/recordings/storage.ts";
import { pdfPageCacheKey } from "../src/documents/thumbnails.ts";
import { futureDateHorizon } from "../src/util/plausible_date.ts";
import { parseStoredPageChunks } from "../src/pipeline/reindex.ts";
import { agendaItemsOfDocument } from "./agenda_items.ts";
import { unwrapBracketedWords } from "./bracketed_words.ts";
import { type PageRange, selectPages } from "./entity_pages.ts";
import { getTakenDownIds, isTakenDown } from "./taken_down.ts";
import { findTranscriptSegment } from "./transcript_moment.ts";

type SearchHit = {
  time?: string;
  op?: string;
  entity_id?: string;
  entity_type?: string;
  parent_entity_id?: string;
  page_number?: number;
  projection_version?: string;
  name?: string;
  organization?: string;
  committee?: string;
  start_date?: string;
  content?: string;
  file_name?: string;
  content_type?: string;
  source_key?: string;
  payload?: {
    original_url?: string;
    source_url?: string;
    media_urls?: Array<{
      url?: string;
      content_type?: string;
      original_url?: string;
    }>;
    derived_content?: {
      markdown_key?: string;
      page_chunks_key?: string;
      page_count?: number;
      source_page_count?: number;
      transcript_key?: string;
    };
    media_type?: "video" | "audio";
    stream_url?: string;
    media_url?: string;
    player_url?: string;
    duration_seconds?: number;
    transcript_kind?: MeetingRecording["transcript_kind"];
    chapters?: MeetingRecording["chapters"];
    speakers?: MeetingRecording["speakers"];
    is_referenced_by?: string;
    committee?: string;
    date_modified?: string;
    agenda?: MeetingAgendaItem[];
    motion_type?: string;
    status?: string;
    result?: MeetingMotion["result"];
    date?: string;
    proposers?: string[];
    co_proposers?: string[];
    parties?: string[];
    votes?: MeetingMotion["votes"];
    tally?: MeetingMotion["tally"];
    vote_summary?: string;
    meeting?: string;
    agenda_item?: string;
    agenda_item_hint?: string;
    attachment?: string[];
  };
};

type SearchSnippet = {
  content?: string[];
  name?: string[];
};

type IndexedHit = {
  hit: SearchHit;
  snippet?: SearchSnippet;
};

type SearchTimingMetric = {
  name: string;
  durationMs: number;
};

type SearchTimingRecorder = (metric: SearchTimingMetric) => void;

/** Rows pulled per Quickwit request while filling a page, and the ceiling on
 * rows scanned for one search.
 *
 * A result is assembled from several index rows: one per page of a PDF, plus
 * one per commit of the entity. Dedup and grouping collapse those into one
 * result, so the scan has to over-fetch to fill a page. Measured on reindexed
 * data: 6.7 page rows per document, which is where the initial estimate comes
 * from -- it is refined per request from what actually comes back.
 *
 * The ceiling is what keeps a broad query from walking the whole index. When it
 * is hit the response says so through `totalIsApproximate` and `hasMore`
 * rather than quietly presenting a truncated set as complete. */
const INITIAL_ROWS_PER_RESULT = 8;
// Without a query a result is one document row plus any re-commits, not a PDF
// page per row, so the first request does not need to be sized for 8 per result.
const INITIAL_BROWSE_ROWS_PER_RESULT = 2;
const MIN_SCAN_BATCH_ROWS = 32;
const SCAN_BATCH_ROWS = 500;
const MAX_SCAN_ROWS = 6000;

const PREVIEW_HEAD_TIMEOUT_MS = 300;
const PREVIEW_URL_CACHE_TTL_MS = 10 * 60_000;

type PreviewUrlCacheEntry = {
  expiresAt: number;
  promise: Promise<string | undefined>;
};

const previewUrlCache = new Map<string, PreviewUrlCacheEntry>();

type CoverageBucket = {
  key?: string;
  doc_count?: number;
  by_month?: {
    buckets?: Array<{
      key?: string;
      doc_count?: number;
    }>;
  };
};

function looksLikePdf(options: { contentType?: string; fileName?: string; url?: string }): boolean {
  const contentType = options.contentType?.toLowerCase();
  if (contentType?.includes("application/pdf")) {
    return true;
  }

  const fileName = options.fileName?.toLowerCase();
  if (fileName?.endsWith(".pdf")) {
    return true;
  }

  const url = options.url?.toLowerCase();
  if (!url) {
    return false;
  }

  return url.includes(".pdf") || url.includes("content-type=application/pdf");
}

function cachedPublicPreviewUrl(url: string): Promise<string | undefined> {
  const now = Date.now();
  const cached = previewUrlCache.get(url);
  if (cached && cached.expiresAt > now) {
    return cached.promise;
  }

  const promise = fetch(url, {
    method: "HEAD",
    signal: AbortSignal.timeout(PREVIEW_HEAD_TIMEOUT_MS),
  })
    .then((response) => {
      const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
      return response.ok && contentType.includes("image/jpeg") ? url : undefined;
    })
    .catch(() => undefined);

  previewUrlCache.set(url, {
    expiresAt: now + PREVIEW_URL_CACHE_TTL_MS,
    promise,
  });
  return promise;
}

/** Quote an exact value — an entity id, a source key, our own projection
 * version. These are identifiers matched against `raw`-tokenized fields, where
 * the whole string is a single token and quoting means "this exact value".
 *
 * The backslash has to go first: escaping only the double quote left a
 * trailing `\` free to escape the closing quote we add, which turned the whole
 * query into a syntax error (#197).
 *
 * Not for free text. See buildSearchClause. */
function escapeTerm(term: string): string {
  return `"${term.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}

/** A clause that parses and matches nothing.
 *
 * Needed when a query had content but none of it survived sanitising, e.g.
 * `:::`. Pushing no clause at all would silently widen the search to every
 * document the other filters allow, which reads as "your search matched
 * everything" — the opposite of the truth. */
const MATCHES_NOTHING = "entity_type:__geen_resultaat__";

/** Turn user input into bare terms.
 *
 * This used to wrap each token in quotes, which looks like escaping but is not:
 * quotes make it a *phrase* query. As long as the token was a single word that
 * was harmless, but ordinary punctuation splits it — `14:30`, `kosten/baten`,
 * `a+b` — and a multi-term phrase needs position data. `name` is indexed
 * without positions, so Quickwit answered the whole request with a schema error
 * and the API turned that into a 500 on entirely reasonable input (#197).
 *
 * Bare terms are the fix. Stripping everything that is not a letter or a digit
 * matches how the default tokenizer splits text anyway, so `kosten/baten`
 * becomes `kosten AND baten` and finds what the reader meant. Lowercasing
 * doubles as protection against the query keywords: `AND`, `OR`, `NOT` and `TO`
 * only bind in upper case, so a search for the word "not" stays a word. */
/** The default search fields that record positions, and so can answer a
 * phrase. `classification` is the third default field and has none. */
const PHRASE_FIELDS = ["name", "content"] as const;

function tokenizeQueryText(text: string): string[] {
  return (
    text
      .toLowerCase()
      // Unicode-aware: Dutch text is full of ë, ï and é, and those are letters.
      .split(/[^\p{L}\p{N}]+/u)
      .filter(Boolean)
  );
}

/** Pull the double-quoted runs out of the input.
 *
 * An unbalanced trailing quote is left in `rest`, where it is stripped as
 * punctuation like any other — a half-typed query should still search. */
export function splitQuotedPhrases(text: string): { phrases: string[]; rest: string } {
  const phrases: string[] = [];
  const rest = text.replaceAll(/"([^"]*)"/g, (_match, inner: string) => {
    const trimmed = inner.trim();
    if (trimmed) {
      phrases.push(trimmed);
    }
    return " ";
  });
  return { phrases, rest };
}

/** Whether the reader asked for a phrase, and we can answer one. */
export function queryHasPhrase(text: string): boolean {
  return splitQuotedPhrases(text).phrases.some((phrase) => tokenizeQueryText(phrase).length > 1);
}

/** Turn user input into a Quickwit clause.
 *
 * Words between double quotes become a phrase query; everything else becomes
 * bare terms joined with AND. Quotes used to disappear into the tokenisation,
 * so `"sociale huurwoningen"` matched every document containing both words
 * anywhere — the majority of the hits irrelevant, with nothing in the response
 * saying so (#198).
 *
 * Bare terms remain the treatment for unquoted input. Stripping everything
 * that is not a letter or a digit matches how the default tokenizer splits
 * text anyway, so `kosten/baten` becomes `kosten AND baten` and finds what the
 * reader meant. Wrapping each of those in quotes, which looks like escaping
 * but makes a phrase, is what produced a 500 on ordinary punctuation before
 * positions existed (#197).
 *
 * Without positions in the index a phrase is refused outright rather than
 * approximated, so on a v2 projection the quotes are dropped and the words are
 * searched loose — the behaviour this replaces. */
/** Organization names as a reader types them, mapped to source keys.
 *
 * "amersfoort uitnodiging platformbijeenkomst" found nothing while the
 * three other words found the document, because the word Amersfoort is
 * nowhere in it: the organization is metadata, not text (#284). A reader
 * naming a municipality in the search box means "from there", so a run of
 * bare terms that spells a catalog label or key also matches on
 * `source_key`. Keys are per source; a label shared by two sources (Bergen)
 * maps to both. Built once, on first use; the catalog does not change while
 * the server runs. */
let organizationTermIndex: Map<string, string[]> | null = null;
let predecessorIndex: Map<string, string[]> | null = null;

/** The source keys an organization covers: its own, plus those of the
 * organizations merged into it (*herindelingen*, `succeededBySourceKey`) and
 * of the bodies that are part of it (`partOfSourceKey`). Weesp became part of
 * Amsterdam in 2022, so searching Amsterdam includes both the old municipality
 * and Stadsgebied Weesp. Each keeps its own key, so filtering on it alone
 * still works. */
export function organizationSourceKeys(key: string): string[] {
  if (!predecessorIndex) {
    const index = new Map<string, string[]>();
    for (const source of listCatalogSources()) {
      const parent = source.succeededBySourceKey ?? source.partOfSourceKey;
      if (!source.implemented || !parent) {
        continue;
      }
      const keys = index.get(parent) ?? [];
      keys.push(source.key);
      index.set(parent, keys);
    }
    predecessorIndex = index;
  }
  return [key, ...(predecessorIndex.get(key) ?? [])];
}
const ORGANIZATION_TERM_MAX_WORDS = 4;

function organizationTerms(): Map<string, string[]> {
  if (organizationTermIndex) {
    return organizationTermIndex;
  }
  const index = new Map<string, string[]>();
  const add = (spelling: string, key: string) => {
    const tokens = tokenizeQueryText(spelling);
    if (tokens.length === 0 || tokens.length > ORGANIZATION_TERM_MAX_WORDS) {
      return;
    }
    const joined = tokens.join(" ");
    const keys = index.get(joined) ?? [];
    if (!keys.includes(key)) {
      keys.push(key);
    }
    index.set(joined, keys);
  };
  for (const source of listSources()) {
    for (const key of organizationSourceKeys(source.key)) {
      add(source.key, key);
      if (source.label) {
        add(source.label, key);
      }
    }
  }
  organizationTermIndex = index;
  return index;
}

/** Bare terms, with each run that names an organization widened to "the
 * words, or the source". Longest run first, so "west betuwe" is one source
 * and not the word "west" plus a source called Betuwe. */
export function organizationAwareTerms(tokens: string[]): string[] {
  const index = organizationTerms();
  const clauses: string[] = [];
  let position = 0;
  while (position < tokens.length) {
    let matched = false;
    for (
      let length = Math.min(ORGANIZATION_TERM_MAX_WORDS, tokens.length - position);
      length >= 1;
      length -= 1
    ) {
      const run = tokens.slice(position, position + length);
      const keys = index.get(run.join(" "));
      if (!keys) {
        continue;
      }
      const words = run.length === 1 ? run[0] : `(${run.join(" AND ")})`;
      const sources = keys.map((key) => `source_key:${escapeTerm(key)}`).join(" OR ");
      clauses.push(`(${words} OR ${sources})`);
      position += length;
      matched = true;
      break;
    }
    if (!matched) {
      clauses.push(tokens[position]);
      position += 1;
    }
  }
  return clauses;
}

export function buildSearchClause(text: string): string {
  const { phrases, rest } = splitQuotedPhrases(text);
  const clauses: string[] = [];

  for (const phrase of phrases) {
    const tokens = tokenizeQueryText(phrase);
    if (tokens.length === 0) {
      continue;
    }
    if (tokens.length === 1 || !projectionSupportsPhraseSearch()) {
      // One word is a term, not a phrase, and needs no positions.
      clauses.push(...tokens);
      continue;
    }
    // Named explicitly, because an unqualified phrase goes to every default
    // search field and `classification` carries no positions -- which answered
    // every quoted query with a 500 rather than degrading. The bare-term
    // branch above still searches all three.
    const quoted = escapeTerm(tokens.join(" "));
    clauses.push(`(${PHRASE_FIELDS.map((field) => `${field}:${quoted}`).join(" OR ")})`);
  }

  clauses.push(...organizationAwareTerms(tokenizeQueryText(rest)));

  if (clauses.length === 0) {
    return text.trim() ? MATCHES_NOTHING : "";
  }
  if (clauses.length === 1) {
    return clauses[0];
  }
  return `(${clauses.join(" AND ")})`;
}

function expandDutchGovernanceTerms(query: string): string[] {
  const normalized = query.trim().toLowerCase();
  if (!normalized) {
    return [];
  }

  const terms = new Set([normalized]);
  const words = normalized.split(/\s+/);

  for (const word of words) {
    if (word.endsWith("vergadering") && word !== "vergadering") {
      terms.add("vergadering");
    }
    if (word.endsWith("besluitenlijst") && word !== "besluitenlijst") {
      terms.add("besluitenlijst");
    }
    if (word.endsWith("raadsvergadering")) {
      terms.add("raad");
      terms.add("vergadering");
    }
    if (word.endsWith("commissievergadering")) {
      terms.add("commissie");
      terms.add("vergadering");
    }
  }

  return [...terms];
}

function buildQuickwitQuery(
  query: string,
  organization: string,
  entityType: string,
  dateFrom = "",
  dateTo = "",
): string {
  // Every branch has to name its types explicitly: an unknown entityType falls
  // through to the union, so a type that is missing here is not merely
  // unfilterable — it is invisible in ordinary search too.
  const typeQuery =
    entityType === "Meeting"
      ? "entity_type:Meeting"
      : entityType === "Motion"
        ? "entity_type:Motion"
        : // Recordings only carry text worth matching when there is a transcript,
          // so without a query the type is pointless to list: it would return
          // recordings by date and tell the reader nothing.
          entityType === "Recording"
          ? "entity_type:Recording"
          : entityType === "Document"
            ? query
              ? "(entity_type:Document OR entity_type:DocumentPage)"
              : "entity_type:Document"
            : query
              ? "(entity_type:Meeting OR entity_type:Document OR entity_type:DocumentPage OR entity_type:Motion OR entity_type:Recording)"
              : "(entity_type:Meeting OR entity_type:Document OR entity_type:Motion)";
  const parts = [`projection_version:${escapeTerm(currentProjectionVersion())}`, typeQuery];

  if (organization) {
    // Quoted, not interpolated raw. Unescaped this was a query injection:
    // `organization=soest OR entity_type:Meeting` escaped its own clause and
    // returned meetings from other municipalities. Everything in this index is
    // public, so nothing confidential was reachable, but a caller could still
    // shape an arbitrarily expensive query while the rate limiter charged it a
    // single unit.
    const keys = organizationSourceKeys(organization);
    parts.push(
      keys.length === 1
        ? `source_key:${escapeTerm(organization)}`
        : `(${keys.map((key) => `source_key:${escapeTerm(key)}`).join(" OR ")})`,
    );
  }

  if (query) {
    // A quoted phrase is an exact request, so it is not widened with the
    // governance synonyms -- that would OR the loose variants back in and undo
    // exactly what the quotes asked for.
    const expandedTerms = queryHasPhrase(query) ? [query] : expandDutchGovernanceTerms(query);
    if (expandedTerms.length === 1) {
      parts.push(buildSearchClause(expandedTerms[0]));
    } else {
      const clauses = expandedTerms.map(buildSearchClause).filter(Boolean);
      // Every expansion sanitising away would otherwise emit `()`, which is
      // itself a parse error.
      parts.push(clauses.length > 0 ? `(${clauses.join(" OR ")})` : MATCHES_NOTHING);
    }
  }

  // Push the date filter into Quickwit as a real range over start_date, which
  // projection v3 maps as a datetime fast field.
  //
  // This used to enumerate document_month terms instead, because start_date
  // was a dynamic text field and range queries against it were silently
  // ignored (2019 / 2026 / unfiltered all returned the identical 1138409
  // hits). That workaround could only cover Documents: meetings and motions
  // carry no document_month, so they had to be exempted from date filtering
  // altogether and simply never appeared in a date-filtered search.
  //
  // Both restrictions are gone with the mapped field, so the filter applies to
  // every entity type. Entities whose start_date did not parse carry no value
  // and drop out of the range — matching the app-side filter, which also drops
  // rows without a date.
  const rangeClause = startDateRangeClause(dateFrom, dateTo);
  if (rangeClause) {
    parts.push(rangeClause);
  }

  const staleClause = staleFutureDateClause();
  if (staleClause) {
    parts.push(staleClause);
  }

  return parts.join(" AND ");
}

/** Excludes rows dated beyond the plausibility horizon.
 *
 * Since 2026-09-28 the projection never writes such a date (it drops it, see
 * `toIndexDateTime`), so any row that still carries one was projected before
 * that and has a newer row next to it. The index is append-only and search
 * dedupes per scan batch, so in a date-sorted list the stale 2099 row heads the
 * list while its corrected sibling sits far below, out of the batch that could
 * have superseded it. VNG's weekly check kept reporting Schiermonnikoog's 2099
 * documents for exactly that reason (30 November 2026). Leaving the stale rows
 * out lets the corrected row surface where it belongs.
 *
 * The bound is the horizon rounded up to the next day: every row written
 * after the fix is at or below the horizon that applied when it was
 * projected, which is never later than today's. A day-granular bound keeps the
 * query string stable through the day. */
export function staleFutureDateClause(now: Date = new Date()): string | null {
  if (!projectionSupportsDateSort()) {
    return null;
  }
  const bound = futureDateHorizon(now);
  bound.setUTCDate(bound.getUTCDate() + 1);
  return `NOT start_date:[${bound.toISOString().slice(0, 10)}T00:00:00Z TO *]`;
}

/** Quickwit range clause over the mapped `start_date` datetime field, or null
 * when neither bound is usable. `dateTo` is inclusive of the whole day, the
 * same way the app-side filter compares on the date part only. */
export function startDateRangeClause(dateFrom: string, dateTo: string): string | null {
  // Same mapping dependency as the sort. The range was believed to be ignored
  // on an unmapped field, but that belief already cost one outage for sort_by,
  // so it is not trusted for range either. Dropping the pushdown does not drop
  // the filter: filterResultsByDateRange still applies it app-side, which is
  // what happened before v3 anyway.
  if (!projectionSupportsDateSort()) {
    return null;
  }
  const from = dateFrom.trim().slice(0, 10);
  const to = dateTo.trim().slice(0, 10);
  const hasFrom = /^\d{4}-\d{2}-\d{2}$/.test(from);
  const hasTo = /^\d{4}-\d{2}-\d{2}$/.test(to);
  if (!hasFrom && !hasTo) {
    return null;
  }

  const lower = hasFrom ? `${from}T00:00:00Z` : "*";
  const upper = hasTo ? `${to}T23:59:59Z` : "*";
  return `start_date:[${lower} TO ${upper}]`;
}

/** Ordering pushed down to Quickwit, so the scan window holds the newest (or
 * oldest) rows *by meeting date* instead of whatever was ingested last.
 *
 * Note the inverted direction convention: a bare field name sorts descending
 * and a `-` prefix sorts ascending. Verified against 0.8.1, see the client.
 *
 * Title sorting has no fast field to sort on and stays app-side, so it still
 * only orders the fetched window rather than the whole result set. */
export function quickwitSortBy(sort: string): string | undefined {
  // Omitting sort_by is Quickwit's own BM25 ordering, and that *is* the
  // pushdown for relevance: the scan window then holds the best-scoring rows
  // instead of the newest. It sits above the mapping check because a score
  // needs no fast field. Until now `relevance` was documented but unhandled,
  // so it fell through to the date ordering below (#223).
  if (sort === "relevance") {
    return undefined;
  }
  // Only an index that maps start_date can sort on it. Against the v2 mapping
  // the field is a dynamic string and Quickwit fails the whole query rather
  // than ignoring the clause — see projectionSupportsDateSort.
  if (!projectionSupportsDateSort()) {
    return undefined;
  }
  if (sort === "date_asc") {
    return "-start_date";
  }
  if (sort === "title_asc") {
    return undefined;
  }
  return "start_date";
}

function entityTypeLabel(entityType?: string): string {
  if (entityType === "Document") {
    return "Document";
  }
  if (entityType === "Meeting") {
    return "Vergadering";
  }
  if (entityType === "Motion") {
    return "Motie";
  }
  if (entityType === "Recording") {
    return "Opname";
  }
  return "Resultaat";
}

/** Rows whose date did not survive projection sort last whichever way the list
 * is ordered, matching how Quickwit orders documents that are missing the sort
 * field. Comparing on `?? ""` instead would drag them to the top of an
 * ascending sort and undo the pushdown's ordering. */
function compareSortDate(left: SearchResult, right: SearchResult, ascending: boolean): number {
  const leftDate = left.sortDate ?? "";
  const rightDate = right.sortDate ?? "";
  if (!leftDate || !rightDate) {
    return leftDate === rightDate ? 0 : leftDate ? -1 : 1;
  }

  return ascending ? leftDate.localeCompare(rightDate) : rightDate.localeCompare(leftDate);
}

function sortResults(results: SearchResult[], sort: string): SearchResult[] {
  const items = [...results];

  if (sort === "relevance") {
    // The rows arrived in score order and were collected into a Map, which
    // keeps insertion order, so the ranking is already here. Any comparator
    // would discard it.
    return items;
  }

  if (sort === "date_asc") {
    items.sort((a, b) => compareSortDate(a, b, true));
    return items;
  }

  if (sort === "title_asc") {
    items.sort((a, b) => a.title.localeCompare(b.title, "nl"));
    return items;
  }

  items.sort((a, b) => compareSortDate(a, b, false));
  return items;
}

function filterResultsByDateRange(
  results: SearchResult[],
  options: {
    dateFrom?: string;
    dateTo?: string;
  },
): SearchResult[] {
  const dateFrom = options.dateFrom?.trim();
  const dateTo = options.dateTo?.trim();
  if (!dateFrom && !dateTo) {
    return results;
  }

  return results.filter((result) => {
    const value = result.sortDate?.slice(0, 10);
    if (!value) {
      return false;
    }
    if (dateFrom && value < dateFrom) {
      return false;
    }
    if (dateTo && value > dateTo) {
      return false;
    }
    return true;
  });
}

function summarizeContent(content?: string): string {
  if (!content) {
    return "Geen samenvatting beschikbaar.";
  }

  // The same cleaning as a snippet gets. Without a search term there is no
  // snippet, and Notubiz's `<p>` and `&nbsp;` and iBabs's `&#xD;` went into
  // `summary` as they were (#376).
  const compact = decodeNumericReferences(decodeHtmlEntities(unwrapBracketedWords(content)))
    .replaceAll(/<[^>]*>/g, " ")
    .replaceAll(/\s+/g, " ")
    .trim();
  if (compact.length <= 240) {
    return compact;
  }

  return `${compact.slice(0, 237).trimEnd()}...`;
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function stripMarkdownPreviewSyntax(value: string): string {
  return value
    .replaceAll(/!\[([^\]]*)\]\([^)]+\)/g, "$1")
    .replaceAll(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replaceAll(/(^|\s)#{1,6}\s+/g, "$1")
    .replaceAll(/(^|\s)>+\s*/g, "$1")
    .replaceAll(/(^|\s)[*-]\s+/g, "$1")
    .replaceAll(/[*_~`]+/g, "")
    .replaceAll(/\s+/g, " ")
    .trim();
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
};

/** Undo one round of HTML escaping.
 *
 * The extracted text already carries escaped markup -- a source `<br>` reaches
 * the index as the literal six characters `&lt;br&gt;` -- so escaping the
 * snippet for output escaped that ampersand a second time and `&amp;lt;br&amp;gt;`
 * arrived in the API as text. One round, not a loop: text that legitimately
 * mentions `&lt;` should survive being read once (#213). */
function decodeHtmlEntities(value: string): string {
  return value.replaceAll(/&(#x?[0-9a-f]+|[a-z]+);/gi, (match, body: string) => {
    if (body.startsWith("#")) {
      const codePoint =
        body[1] === "x" || body[1] === "X"
          ? Number.parseInt(body.slice(2), 16)
          : Number.parseInt(body.slice(1), 10);
      return Number.isFinite(codePoint) && codePoint > 0 && codePoint <= 0x10ffff
        ? String.fromCodePoint(codePoint)
        : match;
    }
    return NAMED_ENTITIES[body.toLowerCase()] ?? match;
  });
}

/** A second round for numeric references only. Rows indexed before the
 * iBabs parser decoded them carry `&#xD;`, which reaches a snippet escaped as
 * `&amp;#xD;` and survives the one round above (#376). No council text means
 * a literal `&#13;`, unlike `&lt;`, so this round cannot eat real content. */
function decodeNumericReferences(value: string): string {
  return value.replaceAll(/&#(x[0-9a-f]+|[0-9]+);/gi, (match, body: string) => {
    const codePoint =
      body[0] === "x" || body[0] === "X"
        ? Number.parseInt(body.slice(1), 16)
        : Number.parseInt(body, 10);
    return Number.isFinite(codePoint) && codePoint > 0 && codePoint <= 0x10ffff
      ? String.fromCodePoint(codePoint)
      : match;
  });
}

/** Quickwit marks the matched terms with `<b>`; everything around them is text
 * that may itself contain markup from the source document. So the highlight is
 * set aside, the rest is decoded and stripped back to prose, and only then is
 * the whole thing escaped -- which leaves `summaryHtml` carrying nothing but
 * the highlight, and `summary` nothing at all. */
function sanitizeSnippet(snippet?: string): { text: string; html: string } | undefined {
  if (!snippet) {
    return undefined;
  }

  const HIGHLIGHT_OPEN = "\u0000b\u0000";
  const HIGHLIGHT_CLOSE = "\u0000/b\u0000";
  const withPlaceholders = unwrapBracketedWords(snippet, { isFragment: true })
    .replaceAll("<b>", HIGHLIGHT_OPEN)
    .replaceAll("</b>", HIGHLIGHT_CLOSE);

  const asProse = stripMarkdownPreviewSyntax(
    decodeNumericReferences(decodeHtmlEntities(withPlaceholders)),
  )
    // Whatever markup the source carried is not part of a text preview. A
    // `<br>` used to be shown to the reader as those four characters.
    .replaceAll(/<[^>]*>/g, "")
    .replaceAll(/\s+/g, " ")
    .trim();

  return {
    // Plain text, as the field is documented: no markup and no entities. It
    // used to be the escaped HTML with the <b> cut out, which is why the
    // entities were in it.
    text: asProse.replaceAll(HIGHLIGHT_OPEN, "").replaceAll(HIGHLIGHT_CLOSE, ""),
    html: escapeHtml(asProse).replaceAll(HIGHLIGHT_OPEN, "<b>").replaceAll(HIGHLIGHT_CLOSE, "</b>"),
  };
}

function formatDate(dateValue?: string): string {
  if (!dateValue) {
    return "Datum onbekend";
  }

  const parsed = new Date(dateValue);
  if (Number.isNaN(parsed.getTime())) {
    return dateValue;
  }

  // Pinned to the zone the meetings are actually held in. Without it this
  // formats in the container's zone (UTC), and a 21:00 meeting -- 19:00Z now
  // that timestamps are real instants (#203) -- would still read correctly,
  // but anything after midnight local would be dated to the previous day.
  return new Intl.DateTimeFormat("nl-NL", {
    day: "numeric",
    month: "long",
    year: "numeric",
    timeZone: "Europe/Amsterdam",
  }).format(parsed);
}

function displayOrganization(hit: SearchHit): string {
  const labels = Object.fromEntries(
    listSources().map((source) => [source.key, source.label ?? source.key]),
  );

  if (hit.source_key && labels[hit.source_key]) {
    return labels[hit.source_key];
  }

  return hit.organization ?? "Onbekende organisatie";
}

function compareRecency(left?: string, right?: string): number {
  return (right ?? "").localeCompare(left ?? "");
}

function dedupeLatestHits(hits: SearchHit[]): SearchHit[] {
  const byEntityId = new Map<string, SearchHit>();

  for (const hit of hits) {
    const entityId = hit.entity_id;
    if (!entityId) {
      continue;
    }

    const existing = byEntityId.get(entityId);
    if (!existing || compareRecency(existing.time, hit.time) > 0) {
      byEntityId.set(entityId, hit);
    }
  }

  // A takedown ingests a newer op:"delete" marker per entity_id. It wins the
  // recency dedupe (shadowing older copies) and is then dropped here, so the
  // entity disappears immediately — before the Quickwit janitor physically
  // applies the delete task.
  return [...byEntityId.values()].filter((hit) => hit.op !== "delete");
}

/** Give every agenda document a link that works. The stored link points at the
 * supplier, and for part of iBabs that answers 403 for a document we hold and
 * serve through `/api/entities/{id}/pdf` (#313). */
function withDownloadUrls(items: MeetingAgendaItem[] | undefined): MeetingAgendaItem[] | undefined {
  if (!Array.isArray(items)) {
    return items;
  }
  return items.map((item) => {
    if (typeof item !== "object" || item === null) {
      return item;
    }
    return {
      ...item,
      documents: item.documents?.map((document) =>
        document.id &&
        looksLikePdf({
          contentType: document.content_type,
          fileName: document.file_name,
          url: document.original_url,
        })
          ? { ...document, downloadUrl: `/api/entities/${encodeURIComponent(document.id)}/pdf` }
          : document,
      ),
      agenda_items: withDownloadUrls(item.agenda_items),
    };
  });
}

function hasStructuredAgenda(agenda: MeetingAgendaItem[] | undefined): boolean {
  if (!Array.isArray(agenda) || agenda.length === 0) {
    return false;
  }

  return agenda.some(
    (item) =>
      typeof item === "object" && item !== null && Boolean(item.title || item.documents?.length),
  );
}

function dedupeLatestIndexedHits(items: IndexedHit[]): IndexedHit[] {
  const byEntityId = new Map<string, IndexedHit>();

  for (const item of items) {
    const entityId = item.hit.entity_id;
    if (!entityId) {
      continue;
    }

    const existing = byEntityId.get(entityId);
    if (!existing || compareRecency(existing.hit.time, item.hit.time) > 0) {
      byEntityId.set(entityId, item);
    }
  }

  // See dedupeLatestHits: newer op:"delete" markers shadow older copies and
  // are then dropped, hiding taken-down documents immediately.
  return [...byEntityId.values()].filter((item) => item.hit.op !== "delete");
}

/** Rows to sample when the ratio of rows to results has to be measured in an
 * order the user did not choose. */
const RATIO_SAMPLE_ROWS = 2000;

/** Below this much budget the count is not attempted: it would only time out
 * and leave the scan's own figure anyway. */
const MIN_ESTIMATE_BUDGET_MS = 500;

/** Estimate how many results a capped scan would have produced.
 *
 * Two things made this number move (#265): the same query showed 146,881,
 * 189,609 and 339,160 depending on the sort order.
 *
 * The numerator was Quickwit's `num_hits` from a scan page asked with
 * `count_all: false`, which stops counting early: measured on the v4 index,
 * 4,190 for an unsorted scan against 570,855 with a sort. So the numerator is
 * now one dedicated count request, exact and cheap (0.2s on 570k rows).
 *
 * The denominator is how many index rows collapse into one result, and that
 * depends on which rows a sort puts first: the newest documents carry more
 * page rows than the oldest (measured 2.27 against 3.22 rows per result for
 * the same query, newest-first against oldest-first). So the ratio is always
 * taken from the relevance-ordered sample -- the scan itself when that is
 * the order asked for, a separate sample otherwise -- and the same query gets
 * the same estimate whatever the sort. It is still an estimate, rounded to
 * three significant figures so it reads as one; the exact answer needs a
 * distinct count over a fast field the index does not carry yet. */
async function estimateTotal(
  quickwit: QuickwitClient,
  queryString: string,
  sortBy: string | undefined,
  scan: { scannedRows: number; scannedResults: number; fallbackRows: number },
  budget: { deadline: number; phrase: boolean },
): Promise<number> {
  let rows = scan.fallbackRows;
  let ratio = scan.scannedResults > 0 ? scan.scannedRows / scan.scannedResults : 1;

  // The count and the sample are each a full Quickwit query, and each loads
  // every searched word's postings from every split again before it runs
  // (#348). For a phrase that means the positions of words like "de" and
  // "van": one nationwide three-word phrase spent 5.5 s on the scan and 19 s
  // in all (measured 2026-10-16). So both share what is left of the one
  // search budget, a phrase skips the sample, and a count that ran out of
  // time is not followed by a sample that would run out too.
  let remaining = budget.deadline - performance.now();
  if (remaining < MIN_ESTIMATE_BUDGET_MS) {
    return roundEstimate(rows / Math.max(ratio, 1));
  }
  try {
    const counted = await quickwit.searchRequest(
      { query: queryString, max_hits: 0, count_all: true },
      { timeoutMs: remaining },
    );
    rows = counted.num_hits;
  } catch {
    // The scan's own num_hits stays as the fallback; it is at least a number.
    return roundEstimate(rows / Math.max(ratio, 1));
  }

  // The scan's own sample is only usable when it is both relevance-ordered
  // and large enough. A first page stops after a few dozen rows, and 32 rows
  // are not a ratio: measured on production, 447,000 from the scan against
  // 195,000 from a proper sample for the same query.
  //
  // A phrase keeps the scan's ratio whatever it is worth. The estimate then
  // moves a little with the sort again (#265), which is the smaller cost.
  remaining = budget.deadline - performance.now();
  if (
    remaining >= MIN_ESTIMATE_BUDGET_MS &&
    needsRatioSample(sortBy, scan.scannedRows, budget.phrase)
  ) {
    const sampled = await sampledRowsPerResult(quickwit, queryString, remaining);
    if (sampled !== undefined) {
      ratio = sampled;
    }
  }

  return roundEstimate(rows / Math.max(ratio, 1));
}

/** Whether the estimate needs its own sample, see `estimateTotal`. */
function needsRatioSample(
  sortBy: string | undefined,
  scannedRows: number,
  phrase: boolean,
): boolean {
  return !phrase && (sortBy !== undefined || scannedRows < RATIO_SAMPLE_ROWS);
}

/** Rows per result, measured once per query and remembered for a while: the
 * same query is asked again for every page and every sort, and a 2,000-row
 * sample is not free. */
const ratioCache = new Map<string, { ratio: number; expiresAt: number }>();
const RATIO_CACHE_TTL_MS = 10 * 60 * 1000;
const RATIO_CACHE_MAX = 500;
/** Samples under way. A client that opens several pages of one query at once
 * asks for the same sample several times before the first has answered. */
const ratioRequests = new Map<string, Promise<number | undefined>>();

/** All `searchResultEntityId` needs. The rest of a row is mostly text, and
 * downloading that for 2,000 rows took longer than the search itself. */
const RATIO_SAMPLE_FIELDS = ["entity_id", "entity_type", "parent_entity_id"];

function cachedRatio(queryString: string): number | undefined {
  const cached = ratioCache.get(queryString);
  return cached && cached.expiresAt > Date.now() ? cached.ratio : undefined;
}

async function sampledRowsPerResult(
  quickwit: QuickwitClient,
  queryString: string,
  timeoutMs: number,
): Promise<number | undefined> {
  const cached = cachedRatio(queryString);
  if (cached !== undefined) {
    return cached;
  }
  let request = ratioRequests.get(queryString);
  if (!request) {
    request = measureRowsPerResult(quickwit, queryString, timeoutMs).finally(() =>
      ratioRequests.delete(queryString),
    );
    ratioRequests.set(queryString, request);
  }
  return await request;
}

async function measureRowsPerResult(
  quickwit: QuickwitClient,
  queryString: string,
  timeoutMs: number,
): Promise<number | undefined> {
  try {
    const hits = (await quickwit.searchFields(queryString, RATIO_SAMPLE_ROWS, RATIO_SAMPLE_FIELDS, {
      timeoutMs,
    })) as SearchHit[];
    const distinct = new Set(hits.map((hit) => searchResultEntityId(hit)));
    if (distinct.size === 0) {
      return undefined;
    }
    const ratio = hits.length / distinct.size;
    if (ratioCache.size >= RATIO_CACHE_MAX) {
      const oldest = ratioCache.keys().next().value;
      if (oldest !== undefined) {
        ratioCache.delete(oldest);
      }
    }
    ratioCache.set(queryString, { ratio, expiresAt: Date.now() + RATIO_CACHE_TTL_MS });
    return ratio;
  } catch {
    // Keep the scan's own ratio; a rough estimate beats none.
    return undefined;
  }
}

/** Three significant figures above a thousand: 190,285 reads as exact and is
 * not; 190,000 reads as what it is. */
export function roundEstimate(value: number): number {
  if (value < 1000) {
    return Math.round(value);
  }
  const magnitude = 10 ** (Math.floor(Math.log10(value)) - 2);
  return Math.round(value / magnitude) * magnitude;
}

/** A hit is presented as the thing a reader wants to open, which is not always
 * the thing that matched: a page belongs to its document, and a transcript
 * belongs to its meeting — that is where the player and the spoken text are. */
function searchResultEntityId(hit: SearchHit): string {
  if (hit.entity_type === "DocumentPage" || hit.entity_type === "Recording") {
    return hit.parent_entity_id ?? hit.entity_id ?? "";
  }
  return hit.entity_id ?? "";
}

function searchResultEntityType(hit: SearchHit): string {
  if (hit.entity_type === "DocumentPage") {
    return "Document";
  }
  if (hit.entity_type === "Recording") {
    return "Meeting";
  }
  return hit.entity_type ?? "Unknown";
}

/** A transcript hit is presented as its meeting, so it has to say that its
 * summary is spoken word, usually written out by a machine (#358). */
function transcriptOrigin(
  hit: SearchHit,
): Pick<SearchResult, "summarySource" | "transcriptKind" | "recordingId"> | undefined {
  if (hit.entity_type !== "Recording") {
    return undefined;
  }
  return {
    summarySource: "transcript",
    transcriptKind: hit.payload?.transcript_kind,
    recordingId: hit.entity_id,
  };
}

const MOMENT_MAX_RESULTS = 24;
const MOMENT_TIMEOUT_MS = 1500;

/** Says at what time the words of a transcript hit were spoken (#421). Reads
 * the transcripts of the first results of the page only, and gives up after a
 * moment: the time is an extra, and an answer without it is still right. */
async function addTranscriptMoments(
  results: SearchResult[],
  transcriptKeys: ReadonlyMap<string, string>,
  budgetMs: number,
): Promise<void> {
  const spoken = results
    .filter((result) => result.summaryHtml && transcriptKeys.has(result.entityId))
    .slice(0, MOMENT_MAX_RESULTS);
  const timeoutMs = Math.min(MOMENT_TIMEOUT_MS, budgetMs);
  if (spoken.length === 0 || timeoutMs <= 0) {
    return;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), timeoutMs);
  });
  try {
    const storage = await ObjectStorageClient.fromEnvironment();
    await Promise.all(
      spoken.map(async (result) => {
        const stored = await Promise.race([
          readTranscript(storage, transcriptKeys.get(result.entityId)!).catch(() => undefined),
          timeout,
        ]);
        if (!stored || stored === "timeout") {
          return;
        }
        const segment = findTranscriptSegment(result.summaryHtml!, stored.segments ?? []);
        if (segment) {
          result.startSeconds = segment.start_seconds;
          result.endSeconds = segment.end_seconds;
        }
      }),
    );
  } catch {
    // No object storage configured: the results stand without a time.
  } finally {
    clearTimeout(timer);
  }
}

function preferIndexedHit(existing: IndexedHit | undefined, candidate: IndexedHit): boolean {
  if (!existing) {
    return true;
  }

  // A transcript and its meeting collapse onto the same result. Decide that
  // pair on which one actually matched, before the recency rule gets to it:
  // recency exists to pick the newest projection of one entity, and by this
  // point every entity has already been reduced to its latest commit. Between
  // two *different* entities it is just noise, and it would hand the summary to
  // whichever happened to be committed a millisecond later — losing the spoken
  // sentence that made the meeting surface.
  const existingIsRecording = existing.hit.entity_type === "Recording";
  const candidateIsRecording = candidate.hit.entity_type === "Recording";
  if (existingIsRecording !== candidateIsRecording) {
    const existingMatched = Boolean(existing.snippet?.content?.[0]);
    const candidateMatched = Boolean(candidate.snippet?.content?.[0]);
    if (existingMatched !== candidateMatched) {
      return candidateMatched;
    }
    return candidateIsRecording;
  }

  const recency = compareRecency(existing.hit.time, candidate.hit.time);
  if (recency !== 0) {
    return recency > 0;
  }

  // Prefer DocumentPage hits over Document hits — they carry matchedPage
  // which lets the PDF viewer open to the right page.
  const existingIsPage = existing.hit.entity_type === "DocumentPage";
  const candidateIsPage = candidate.hit.entity_type === "DocumentPage";
  if (existingIsPage !== candidateIsPage) {
    return candidateIsPage;
  }

  const existingHasSnippet = Boolean(existing.snippet?.content?.[0] ?? existing.snippet?.name?.[0]);
  const candidateHasSnippet = Boolean(
    candidate.snippet?.content?.[0] ?? candidate.snippet?.name?.[0],
  );
  if (existingHasSnippet !== candidateHasSnippet) {
    return candidateHasSnippet;
  }

  const existingPage = existing.hit.page_number ?? Number.MAX_SAFE_INTEGER;
  const candidatePage = candidate.hit.page_number ?? Number.MAX_SAFE_INTEGER;
  return candidatePage < existingPage;
}

function groupIndexedHits(items: IndexedHit[]): IndexedHit[] {
  const grouped = new Map<string, IndexedHit>();

  for (const item of items) {
    const key = searchResultEntityId(item.hit);
    if (!key) {
      continue;
    }

    if (preferIndexedHit(grouped.get(key), item)) {
      grouped.set(key, item);
    }
  }

  return [...grouped.values()];
}

/** Which fields to ask Quickwit to snippet.
 *
 * Only a query long enough to be meaningful gets snippets; they are the
 * expensive part of the response and a two-letter query highlights noise.
 *
 * This used to also return a `maxHits` cap, which is what truncated the scan
 * window at 96 rows and left pages short (#193). Sizing the scan now belongs
 * to the collection loop, which knows how many results it still needs. */
function searchSamplingOptions(
  query: string,
  _offset: number,
  _limit: number,
): { snippetFields: string[] } {
  return { snippetFields: query.trim().length >= 4 ? ["content", "name"] : [] };
}

async function collectSearchWindow(
  quickwit: QuickwitClient,
  options: {
    query: string;
    organization: string;
    entityType: string;
    sort: string;
    offset: number;
    limit: number;
    dateFrom: string;
    dateTo: string;
    deferTotal?: boolean;
    previewUrlForKey?: (key: string) => Promise<string | undefined>;
    recordTiming?: SearchTimingRecorder;
  },
): Promise<{
  results: SearchResult[];
  totalCount?: number;
  totalIsApproximate: boolean;
  totalPending?: boolean;
  reachableCount: number;
  hasMore: boolean;
}> {
  const queryString = buildQuickwitQuery(
    options.query,
    options.organization,
    options.entityType,
    options.dateFrom,
    options.dateTo,
  );
  const sortBy = quickwitSortBy(options.sort);
  const targetCount = options.offset + options.limit + 1;
  // Scan until the page is full, not until a fixed number of rows is spent.
  //
  // The index holds several rows per result -- one per page of a PDF, plus one
  // per commit -- and those rows collapse into one result by dedup and
  // grouping. That collapse happened *after* the scan window was truncated at
  // 96 rows, so a request for 24 results returned 13, a request for 100
  // returned 31, and paging past that hit an empty list with hasMore still
  // true (#193). Measured on the reindexed data: 6.7 page rows per document.
  //
  // The loop already knew how to keep going; only its budget was wrong.
  //
  // A browse without a query used to skip the first `offset` *rows* instead of
  // the first `offset` *results* and read just one page of rows. That is only
  // right when a row is a result, and it is not: on #312 four consecutive pages
  // of 100 held 399 results of which 108 were distinct. The copies of one
  // document sit rows apart (an import that re-emits a document commits it
  // again), so a window cut from the middle of the rows repeats what an earlier
  // window already returned. Dedup can only count results it has seen, so every
  // window is read from the top, and the row budget bounds how deep that goes.
  const scanBudget = MAX_SCAN_ROWS;
  // One time budget for the whole answer, not one per Quickwit request. A
  // search makes several requests -- the scan in batches, then a count and a
  // sample -- and with 8 s each a single heavy phrase could hold the engine
  // for half a minute and still answer 200 (#348).
  const deadline = performance.now() + getSearchTimeoutMs();
  const phrase = queryHasPhrase(options.query);
  const takenDown = await getTakenDownIds();
  const collected = new Map<string, SearchResult>();
  const previewKeys = new Map<string, string>();
  const transcriptKeys = new Map<string, string>();
  let rawOffset = 0;
  let rawSeen = 0;
  let rawNumHits: number | undefined;
  let exhausted = false;
  let scanLimitReached = false;
  let quickwitMs = 0;
  let shapeMs = 0;
  // Refined from what comes back, so a corpus with few pages per document does
  // not pay for a pessimistic guess and one with many still fills its page.
  let rowsPerResult = options.query.trim()
    ? INITIAL_ROWS_PER_RESULT
    : INITIAL_BROWSE_ROWS_PER_RESULT;

  while (!exhausted && collected.size < targetCount && rawSeen < scanBudget) {
    const { snippetFields } = searchSamplingOptions(options.query, options.offset, options.limit);
    const wanted = Math.ceil((targetCount - collected.size) * rowsPerResult);
    const requestMaxHits = Math.min(
      Math.max(wanted, MIN_SCAN_BATCH_ROWS),
      SCAN_BATCH_ROWS,
      scanBudget - rawSeen,
    );
    const quickwitStart = performance.now();
    const remaining = deadline - quickwitStart;
    if (remaining <= 0) {
      throw new SearchTimeoutError(getSearchTimeoutMs());
    }
    const response = await quickwit.searchRequest(
      {
        query: queryString,
        max_hits: requestMaxHits,
        start_offset: rawOffset,
        // Undocumented in Quickwit 0.8.1's search API, so possibly a no-op --
        // but it was added deliberately, and if it does bind, dropping it turns
        // on full hit counting for every public search. Left alone until someone
        // measures it.
        count_all: false,
        ...(sortBy ? { sort_by: sortBy } : {}),
        ...(snippetFields.length > 0 ? { snippet_fields: snippetFields.join(",") } : {}),
      },
      { timeoutMs: remaining },
    );
    quickwitMs += performance.now() - quickwitStart;

    // num_hits describes the query, not the window, so it is taken once. The
    // running maximum this replaces made the count depend on how many
    // iterations the loop happened to run: ingestion publishes splits
    // continuously, so a later iteration can honestly report a larger number,
    // and two identical requests were then counted differently depending on
    // how quickly each filled its page (#195).
    if (rawNumHits === undefined) {
      rawNumHits = response.num_hits;
    }
    const hits = response.hits as SearchHit[];
    if (hits.length === 0) {
      exhausted = true;
      break;
    }

    const shapeStart = performance.now();
    const indexedHits = hits.map((hit, index) => ({
      hit,
      snippet: response.snippets?.[index] as SearchSnippet | undefined,
    }));
    const dedupedHits = groupIndexedHits(
      dedupeLatestIndexedHits(indexedHits).filter((item) => !isTakenDown(item.hit, takenDown)),
    );

    for (const { hit: document, snippet: snippets } of dedupedHits) {
      const snippet = sanitizeSnippet(snippets?.content?.[0] ?? snippets?.name?.[0]);
      const normalizedEntityType = searchResultEntityType(document);
      const resultEntityId = searchResultEntityId(document);
      const canPreviewPdf =
        normalizedEntityType === "Document" &&
        looksLikePdf({
          contentType: document.content_type ?? document.payload?.media_urls?.[0]?.content_type,
          fileName: document.file_name,
          url: document.payload?.media_urls?.[0]?.url ?? document.payload?.original_url,
        });
      const result: SearchResult = {
        entityId: resultEntityId,
        organization: displayOrganization(document),
        organizationKey: document.source_key,
        entityType: normalizedEntityType,
        entityTypeLabel: entityTypeLabel(normalizedEntityType),
        date: formatDate(document.start_date),
        sortDate: document.start_date,
        title:
          document.name ??
          (normalizedEntityType === "Document"
            ? (document.file_name ?? "Ongetiteld document")
            : "Ongetitelde vergadering"),
        summary: snippet ? snippet.text : summarizeContent(document.content),
        summaryHtml: snippet?.html,
        ...transcriptOrigin(document),
        downloadUrl: document.payload?.media_urls?.[0]?.url ?? document.payload?.original_url,
        matchedPage: document.entity_type === "DocumentPage" ? document.page_number : undefined,
        pageCount: document.payload?.derived_content?.page_count,
        sourcePageCount: document.payload?.derived_content?.source_page_count,
      };
      if (canPreviewPdf) {
        previewKeys.set(resultEntityId, pdfPageCacheKey(resultEntityId, 1));
      }

      const existing = collected.get(result.entityId);
      if (!existing) {
        collected.set(result.entityId, result);
        const transcriptKey = document.payload?.derived_content?.transcript_key;
        if (document.entity_type === "Recording" && snippet && transcriptKey) {
          transcriptKeys.set(result.entityId, transcriptKey);
        }
      }
    }

    rawOffset += hits.length;
    rawSeen += hits.length;
    if (collected.size > 0) {
      rowsPerResult = Math.max(1, rawSeen / collected.size);
    }
    scanLimitReached = rawSeen >= scanBudget && rawOffset < response.num_hits;
    exhausted = scanLimitReached || rawOffset >= response.num_hits || hits.length < requestMaxHits;
    shapeMs += performance.now() - shapeStart;
  }

  const filterSortStart = performance.now();
  const filteredResults = filterResultsByDateRange([...collected.values()], {
    dateFrom: options.dateFrom,
    dateTo: options.dateTo,
  });
  const sortedResults = sortResults(filteredResults, options.sort);
  const filterSortMs = performance.now() - filterSortStart;

  const pageResults = sortedResults.slice(options.offset, options.offset + options.limit);
  const pageHasResults = pageResults.length > 0;
  const previewStart = performance.now();
  if (options.previewUrlForKey) {
    await Promise.all(
      pageResults.map(async (result) => {
        const key = previewKeys.get(result.entityId);
        if (!key) {
          return;
        }
        result.previewImageUrl = await options.previewUrlForKey!(key);
      }),
    );
  }
  const previewMs = performance.now() - previewStart;
  const momentStart = performance.now();
  await addTranscriptMoments(pageResults, transcriptKeys, deadline - momentStart);
  const momentMs = performance.now() - momentStart;

  options.recordTiming?.({ name: "quickwit", durationMs: quickwitMs });
  options.recordTiming?.({ name: "shape", durationMs: shapeMs });
  options.recordTiming?.({ name: "filter_sort", durationMs: filterSortMs });
  options.recordTiming?.({ name: "preview", durationMs: previewMs });
  options.recordTiming?.({ name: "moments", durationMs: momentMs });

  // Count results, not rows.
  //
  // totalCount was Quickwit's raw num_hits, which counts index rows: it read
  // 9,933 where the source holds a few thousand documents, moved between 4,153
  // and 9,933 across identical requests, and could rise when a filter was
  // narrowed (#195). None of that is usable for "about N results", for paging,
  // or for comparing two searches.
  //
  // When the scan reached the end of the matching set the grouped count is
  // simply exact. When it stopped at the budget, scale the row count by the
  // collapse ratio actually observed -- an estimate, and flagged as one.
  //
  // That estimate is still a sample, and on the v2 projection the sample is
  // drawn in an undefined order: quickwitSortBy() returns nothing there, so
  // paginating with start_offset over an unsorted distributed query can show
  // the same row in two windows or in none. The collapse ratio therefore still
  // moves a little between identical requests. Quickwit 0.8.1 has no
  // cardinality aggregation to ask for a distinct count instead, so this
  // settles only when the v3 projection makes the scan order defined -- the
  // same switch #184, #192 and #194 are waiting on.
  const groupedCount = sortedResults.length;
  const scannedEverything = exhausted && !scanLimitReached;
  let totalCount = groupedCount;
  // Measured 2027-01-01 over 16 new queries: the sample behind the estimate took
  // 0.8 s of a median 1.3 s, while the results were ready after 0.4 s. A caller
  // that asked for the total later gets the results now. Only the sample is worth
  // a second request: without it the estimate is one count, 0.05 to 0.12 s.
  const totalPending =
    options.deferTotal === true &&
    !scannedEverything &&
    needsRatioSample(sortBy, rawSeen, phrase) &&
    cachedRatio(queryString) === undefined;
  if (!scannedEverything && !totalPending) {
    const estimateStart = performance.now();
    totalCount = Math.max(
      groupedCount,
      await estimateTotal(
        quickwit,
        queryString,
        sortBy,
        {
          scannedRows: rawSeen,
          scannedResults: collected.size,
          fallbackRows: rawNumHits ?? 0,
        },
        { deadline, phrase },
      ),
    );
    options.recordTiming?.({ name: "estimate", durationMs: performance.now() - estimateStart });
  }

  // Every page is read from the top with the same row budget, so when the
  // budget ran out the results collected here are all that paging can ever
  // reach, whatever the offset. Saying `hasMore` past that point sent clients
  // to an empty page, and `totalCount` alone did not say where reading would
  // stop: soest announced 8,800 and paging ended at 1,072 (#405).
  const reachableCount = scannedEverything ? totalCount : groupedCount;
  return {
    results: pageResults,
    ...(totalPending ? { totalPending } : { totalCount }),
    totalIsApproximate: !scannedEverything,
    reachableCount,
    hasMore:
      pageHasResults && (sortedResults.length > options.offset + options.limit || !exhausted),
  };
}

function monthKey(month: Date): string {
  const year = month.getUTCFullYear();
  const value = String(month.getUTCMonth() + 1).padStart(2, "0");
  return `${year}-${value}`;
}

function coverageMonthLabels(monthCount: number): string[] {
  const now = new Date();
  const currentMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const months: string[] = [];
  for (let offset = monthCount - 1; offset >= 0; offset -= 1) {
    const month = new Date(currentMonth);
    month.setUTCMonth(month.getUTCMonth() - offset);
    months.push(monthKey(month));
  }
  return months;
}

export async function getDocumentCoverage(monthCount = 12): Promise<AdminCoverageResponse> {
  const months = coverageMonthLabels(Math.max(3, Math.min(monthCount, 60)));
  const coverageSources = listSources();
  const quickwit = new QuickwitClient();
  // Restrict the documents considered to the months being shown.
  //
  // Without this the month sub-aggregation is a `terms` over the whole corpus,
  // and a `terms` returns the *most frequent* buckets, not the ones asked for.
  // A source with 195 months of history got its busiest 60 back, whichever
  // years those fell in, and the view then looked up the recent months among
  // them. So months with data read as empty -- Aalsmeer was missing 135 of its
  // months -- and any source whose peak years are old read as nothing at all:
  // Alkmaar showed 0 against 21.858 documents, because its busiest sixty
  // months all end in 2018.
  //
  // Filtered to the window, at most `months.length` distinct values can occur,
  // so the sub-aggregation can no longer drop any of them. Ranges are not an
  // option here: document_month is a `str` field and Quickwit refuses a range
  // query on one.
  const monthClause = months.map((month) => `document_month:${escapeTerm(month)}`).join(" OR ");
  const response = await quickwit.searchRequest({
    query:
      `projection_version:${escapeTerm(currentProjectionVersion())} AND entity_type:Document` +
      ` AND (${monthClause})`,
    max_hits: 0,
    aggs: {
      by_source: {
        terms: {
          field: "source_key",
          size: 400,
        },
        aggs: {
          by_month: {
            terms: {
              field: "document_month",
              size: months.length,
            },
          },
        },
      },
    },
  });

  const sourceBuckets = ((response.aggregations?.by_source as { buckets?: CoverageBucket[] })
    ?.buckets ?? []) as CoverageBucket[];
  const bySource = new Map(sourceBuckets.map((bucket) => [bucket.key ?? "", bucket]));
  let maxDocumentCount = 0;

  const rows: AdminCoverageRow[] = coverageSources
    .map((source) => {
      const sourceBucket = bySource.get(source.key);
      const byMonth = new Map(
        (sourceBucket?.by_month?.buckets ?? []).map((bucket) => [
          String(bucket.key ?? ""),
          Number(bucket.doc_count ?? 0),
        ]),
      );
      const monthCells: AdminCoverageCell[] = months.map((month) => ({
        month,
        documentCount: byMonth.get(month) ?? 0,
        meetingCount: 0,
        issueCount: 0,
      }));
      const totalDocumentCount = monthCells.reduce((sum, cell) => sum + cell.documentCount, 0);
      const coveredMonthCount = monthCells.filter((cell) => cell.documentCount > 0).length;
      maxDocumentCount = Math.max(
        maxDocumentCount,
        ...monthCells.map((cell) => cell.documentCount),
      );

      return {
        sourceKey: source.key,
        label: source.label ?? source.key,
        supplier: source.supplier,
        organizationType: source.organizationType,
        months: monthCells,
        totalDocumentCount,
        coveredMonthCount,
      };
    })
    .sort((left, right) => left.label.localeCompare(right.label, "nl"));

  return {
    months,
    rows,
    maxDocumentCount,
  };
}

export interface SourceIndexActivity {
  /** Newest `start_date` held for the source: the meeting furthest in the
   * future whose agenda we already have. */
  latestContentDate?: string;
  /** Newest `start_date` that is not after the moment of asking: the latest
   * material that already exists, rather than an agenda for next month. */
  latestPastContentDate?: string;
  /** Newest `time`: when we last wrote anything at all for the source. */
  lastIndexedAt?: string;
}

/** Quickwit reports datetime metric aggregations as nanoseconds since the
 * epoch, in a JSON number. At present-day timestamps that is ~19 digits
 * against a float64's ~15-16 significant ones, so the value is only good to
 * roughly the microsecond — three orders of magnitude finer than the second
 * this ends up rendered at. */
function fromAggregationTimestamp(value: unknown): string | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return undefined;
  }
  const date = new Date(value / 1_000_000);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

/** When each source last received data, for all sources in one query.
 *
 * The point of the status endpoint is that a caller does not have to ask 330
 * times; this must not become 330 questions on our side either. A terms
 * aggregation with `size` above the number of distinct sources returns exact
 * counts and every bucket, so one request covers the fleet.
 *
 * `start_date` is only a datetime fast field on projections that map it (see
 * projectionSupportsDateSort) -- on v2 it is a dynamic string and a metric
 * aggregation over it fails the whole request, which is how sorting took
 * search down in August 2026. So it is only asked for where it exists. */
export async function getSourceIndexActivity(): Promise<Map<string, SourceIndexActivity>> {
  const quickwit = new QuickwitClient();
  const withStartDate = projectionSupportsDateSort();

  let response: Awaited<ReturnType<QuickwitClient["searchRequest"]>>;
  try {
    response = await quickwit.searchRequest({
      query: `projection_version:${escapeTerm(currentProjectionVersion())}`,
      max_hits: 0,
      aggs: {
        by_source: {
          terms: { field: "source_key", size: 500 },
          aggs: {
            last_indexed: { max: { field: "time" } },
          },
        },
      },
    });
  } catch (error) {
    // A fresh local stack has no index yet. Everything else -- Quickwit down,
    // slow, mid-reindex -- is the caller's to handle: the status endpoint
    // still has the import-run half of the answer, and dropping that too
    // because search is unwell is exactly the failure this endpoint exists
    // to make visible.
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes("could not find indexes matching")) {
      return new Map();
    }
    throw error;
  }

  const buckets = ((response.aggregations?.by_source as { buckets?: unknown[] })?.buckets ??
    []) as Array<{
    key?: unknown;
    last_indexed?: { value?: unknown };
  }>;

  // The newest content date in a request of its own, bounded to what can be
  // true: rows already projected with a typo'd year (Oirschot's 2078) would
  // otherwise report that as the organisation's newest content. The bound
  // cannot go on the request above, because a range clause also drops the
  // rows that have no start_date from `last_indexed`.
  const latestStartDates = new Map<string, string>();
  const latestPastStartDates = new Map<string, string>();
  if (withStartDate) {
    const horizon = `${futureDateHorizon().toISOString().slice(0, 19)}Z`;
    const now = `${new Date().toISOString().slice(0, 19)}Z`;
    // Two bounds, two requests: Quickwit has no filter aggregation to split
    // one terms bucket by date. The past-bounded one is what answers "is new
    // material still arriving": the unbounded one is a scheduled meeting at
    // 302 of 321 sources (#397).
    await Promise.all(
      [
        { bound: horizon, into: latestStartDates },
        { bound: now, into: latestPastStartDates },
      ].map(async ({ bound, into }) => {
        try {
          const dated = await quickwit.searchRequest({
            query: `projection_version:${escapeTerm(currentProjectionVersion())} AND start_date:[* TO ${bound}]`,
            max_hits: 0,
            aggs: {
              by_source: {
                terms: { field: "source_key", size: 500 },
                aggs: { latest_start_date: { max: { field: "start_date" } } },
              },
            },
          });
          const datedBuckets = ((dated.aggregations?.by_source as { buckets?: unknown[] })
            ?.buckets ?? []) as Array<{ key?: unknown; latest_start_date?: { value?: unknown } }>;
          for (const bucket of datedBuckets) {
            const latest = fromAggregationTimestamp(bucket.latest_start_date?.value);
            if (typeof bucket.key === "string" && latest) {
              into.set(bucket.key, latest);
            }
          }
        } catch {
          // As with the count: absent, and the rest still answers.
        }
      }),
    );
  }

  const activity = new Map<string, SourceIndexActivity>();
  for (const bucket of buckets) {
    const sourceKey = String(bucket.key ?? "");
    if (!sourceKey) continue;
    activity.set(sourceKey, {
      lastIndexedAt: fromAggregationTimestamp(bucket.last_indexed?.value),
      latestContentDate: latestStartDates.get(sourceKey),
      latestPastContentDate: latestPastStartDates.get(sourceKey),
    });
  }
  return activity;
}

/** No raadsinformatiesysteem predates this. An earlier `start_date` is a typo
 * at the source (a year of 0201 or 1900), and taken as the start of a dataset's
 * period it would claim decades that hold nothing. */
const EARLIEST_PLAUSIBLE_CONTENT_DATE = "1990-01-01T00:00:00Z";

/** Oldest meeting or document date per source, in one aggregation over the
 * index: the start of each organization's period in the DCAT catalogue
 * (web/dcat_api.ts). That caller caches the answer for a day, so this runs
 * about once a day however often the catalogue is harvested. Empty where the
 * projection has no mapped `start_date` (see getSourceIndexActivity). */
export async function getSourceEarliestContentDates(): Promise<Map<string, string>> {
  const earliest = new Map<string, string>();
  if (!projectionSupportsDateSort()) {
    return earliest;
  }
  const now = `${new Date().toISOString().slice(0, 19)}Z`;
  const response = await new QuickwitClient().searchRequest({
    query: `projection_version:${escapeTerm(currentProjectionVersion())} AND start_date:[${EARLIEST_PLAUSIBLE_CONTENT_DATE} TO ${now}]`,
    max_hits: 0,
    aggs: {
      by_source: {
        terms: { field: "source_key", size: 500 },
        aggs: { earliest_start_date: { min: { field: "start_date" } } },
      },
    },
  });
  const buckets = ((response.aggregations?.by_source as { buckets?: unknown[] })?.buckets ??
    []) as Array<{ key?: unknown; earliest_start_date?: { value?: unknown } }>;
  for (const bucket of buckets) {
    const value = fromAggregationTimestamp(bucket.earliest_start_date?.value);
    if (typeof bucket.key === "string" && value) {
      earliest.set(bucket.key, value);
    }
  }
  return earliest;
}

export async function searchMeetings(
  options: {
    query?: string;
    organization?: string;
    entityType?: string;
    sort?: string;
    dateFrom?: string;
    dateTo?: string;
    offset?: number;
    limit?: number;
    /** Leave the total out when estimating it would hold up the results. */
    deferTotal?: boolean;
    recordTiming?: SearchTimingRecorder;
  } = {},
): Promise<SearchResponse> {
  const query = options.query?.trim() ?? "";
  const organization = options.organization?.trim() ?? "";
  const entityType = options.entityType?.trim() ?? "";
  const sort = options.sort?.trim() ?? "date_desc";
  const dateFrom = options.dateFrom?.trim() ?? "";
  const dateTo = options.dateTo?.trim() ?? "";
  const offset = Math.max(0, options.offset ?? 0);
  const limit = Math.max(1, Math.min(options.limit ?? 24, 100));

  if (!query && !organization) {
    return {
      results: [],
      totalCount: 0,
      totalIsApproximate: false,
      reachableCount: 0,
      hasMore: false,
    };
  }

  const quickwit = new QuickwitClient();
  let previewUrlForKey: ((key: string) => Promise<string | undefined>) | undefined;
  try {
    const sampleUrl = await ObjectStorageClient.publicUrlForKey("__woozi_preview_base__");
    const baseUrl = sampleUrl.slice(0, -"__woozi_preview_base__".length);
    previewUrlForKey = (key) => cachedPublicPreviewUrl(`${baseUrl}${key}`);
  } catch {
    previewUrlForKey = undefined;
  }
  return await collectSearchWindow(quickwit, {
    query,
    organization,
    entityType,
    sort,
    dateFrom,
    dateTo,
    offset,
    limit,
    deferTotal: options.deferTotal,
    previewUrlForKey,
    recordTiming: options.recordTiming,
  });
}

export async function getEntityContent(
  entityId: string,
  options: {
    /** Internal: stops a motion's attachment lookup from recursing. An
     * attachment that itself advertises one would otherwise loop forever, and a
     * self-referential id is enough to hang the request. */
    resolveAttachment?: boolean;
    /** Answer with these pages instead of the whole text (#384). */
    pages?: PageRange;
    /** `performance.now()` after which stored text is no longer waited for. */
    deadline?: number;
  } = {},
): Promise<EntityContentResponse | null> {
  const { resolveAttachment = true, pages: pageRange, deadline } = options;
  const quickwit = new QuickwitClient();
  const response = await quickwit.search(
    `projection_version:${escapeTerm(currentProjectionVersion())} AND entity_id:${escapeTerm(entityId)}`,
    8,
  );
  const hit = dedupeLatestHits(response.hits as SearchHit[])[0];

  if (!hit) {
    return null;
  }

  const mediaUrl = hit.payload?.media_urls?.[0];
  const downloadUrl = mediaUrl?.url ?? hit.payload?.original_url;
  const contentType = mediaUrl?.content_type ?? hit.content_type;
  const pdfUrl = looksLikePdf({
    contentType,
    fileName: hit.file_name,
    url: downloadUrl,
  })
    ? downloadUrl
    : undefined;

  let markdownText: string | undefined;
  let pages: EntityContentResponse["pages"];
  let pageCount = hit.payload?.derived_content?.page_count;
  const markdownKey = hit.payload?.derived_content?.markdown_key;
  const pageChunksKey = hit.payload?.derived_content?.page_chunks_key;

  if (pageRange) {
    if (pageChunksKey) {
      const storage = await ObjectStorageClient.fromEnvironment();
      const raw = await storage.getObjectText(pageChunksKey, { deadline });
      const chunks = raw ? parseStoredPageChunks(raw) : null;
      if (chunks) {
        pages = selectPages(chunks, pageRange);
        pageCount ??= chunks.length;
      }
    }
  } else if (markdownKey) {
    const storage = await ObjectStorageClient.fromEnvironment();
    markdownText = unwrapBracketedWords(await storage.getObjectText(markdownKey, { deadline }));
  }

  let agenda = hit.payload?.agenda;
  if (hit.entity_type === "Meeting" && !hasStructuredAgenda(agenda) && hit.source_key) {
    // Best effort, and isolated on purpose. Everything else in this response
    // comes from our own storage; only the agenda is fetched from the supplier
    // when the stored payload has none, so a supplier that is slow, down, or
    // withdrawn must cost the agenda and not the page.
    //
    // It cost the page. Reading an entity we already hold is not importing it,
    // but this resolved the source through the *import* gate, so Dongen --
    // withdrawn from importing, 9,197 entities still in the export log and
    // answering searches -- threw "Unknown or unsupported source" and returned
    // 500 for every meeting. Findable in search, unreadable when opened. That
    // is the same wrong assumption 7e4d51d fixed for the reindex and 4f16b57
    // for search validation; this was the third call site.
    try {
      const source = getProjectableSource(hit.source_key);
      if (source.supplier === "notubiz") {
        const meetingId = entityId.split(":").at(-1);
        if (meetingId) {
          const client = new NotubizClient();
          const meetingResponse = await client.getMeeting(Number(meetingId));
          const rawMeeting =
            meetingResponse && typeof meetingResponse === "object"
              ? (meetingResponse as { meeting?: unknown }).meeting
              : undefined;
          if (rawMeeting && typeof rawMeeting === "object") {
            const record = rawMeeting as Record<string, unknown>;
            agenda = normalizeNotubizAgendaItems(
              source,
              Array.isArray(record.agenda_items) ? record.agenda_items : [],
            );
          }
        }
      }
    } catch (error) {
      console.warn(
        `[detail] agenda enrichment failed for ${entityId}, serving the stored payload:`,
        error instanceof Error ? error.message : error,
      );
    }
  }

  const motions = hit.entity_type === "Meeting" ? await getMeetingMotions(entityId) : undefined;
  const committee = hit.entity_type === "Meeting" ? await getMeetingCommittee(hit) : undefined;
  const agendaItems = await getDocumentAgendaItems(hit, hit.entity_id ?? entityId);
  const recordings =
    hit.entity_type === "Meeting" ? await getMeetingRecordings(entityId) : undefined;
  const motion = hit.entity_type === "Motion" ? motionFromHit(hit) : undefined;

  // A motion carries its outcome and its votes, but the text people came to
  // read lives in the PDF hanging off it — the motion entity itself has no
  // derived content, so the reader fell through to "geen documenttekst
  // beschikbaar" while the very same text sat one hop away on the attachment.
  let motionAttachment: EntityContentResponse | null = null;
  const attachmentId = hit.payload?.attachment?.[0];
  if (motion && resolveAttachment && attachmentId && attachmentId !== entityId) {
    motionAttachment = await getEntityContent(attachmentId, {
      resolveAttachment: false,
      deadline,
    });
  }

  return {
    entityId: hit.entity_id ?? entityId,
    entityType: hit.entity_type ?? "Unknown",
    entityTypeLabel: entityTypeLabel(hit.entity_type),
    title:
      hit.name ??
      (hit.entity_type === "Document"
        ? (hit.file_name ?? "Ongetiteld document")
        : "Ongetitelde vergadering"),
    organization: displayOrganization(hit),
    date: formatDate(hit.start_date),
    sortDate: hit.start_date,
    // When the source system last changed the entity, where it says so. For a
    // register entry that is the day the answer was added (#294); the date
    // above stays the day the entry was made, which is what people search by.
    dateModified: hit.payload?.date_modified ? formatDate(hit.payload.date_modified) : undefined,
    dateModifiedIso: hit.payload?.date_modified,
    // Fall back to the attachment's text and file for a motion; its own
    // fields are always empty.
    markdownText: markdownText ?? motionAttachment?.markdownText,
    pages,
    pageCount,
    sourcePageCount: hit.payload?.derived_content?.source_page_count,
    downloadUrl: downloadUrl ?? motionAttachment?.downloadUrl,
    contentType: contentType ?? motionAttachment?.contentType,
    pdfUrl: pdfUrl ?? motionAttachment?.pdfUrl,
    pdfEntityId: pdfUrl ? undefined : motionAttachment?.entityId,
    meetingId: parentMeetingId(hit),
    agendaItems: agendaItems.length > 0 ? agendaItems : undefined,
    committee,
    sourceUrl: entitySourceUrl(hit, hit.entity_id ?? entityId),
    agenda: withDownloadUrls(agenda),
    motions: motions && motions.length > 0 ? motions : undefined,
    recordings: recordings && recordings.length > 0 ? recordings : undefined,
    motion,
  };
}

/** Where on the agenda of its meeting a document is listed (#424). The link is
 * stored on the meeting, so it is looked up there, in the export log: one row
 * by primary key. Failing costs this field and not the document. */
async function getDocumentAgendaItems(hit: SearchHit, entityId: string) {
  const meetingId = hit.entity_type === "Document" ? parentMeetingId(hit) : undefined;
  if (!meetingId || !hit.source_key) {
    return [];
  }
  try {
    const meeting = (await getExportLog()).getEntityRecord(hit.source_key, meetingId);
    const agenda = (meeting?.payload as { agenda?: MeetingAgendaItem[] } | undefined)?.agenda;
    return agendaItemsOfDocument(agenda, entityId);
  } catch (error) {
    console.warn(
      `[detail] agenda item lookup failed for ${entityId}:`,
      error instanceof Error ? error.message : error,
    );
    return [];
  }
}

/** The body that meets, with its name (#361). A meeting only stores the id. The
 * name is an extra: a failing lookup leaves it out and keeps the meeting. */
async function getMeetingCommittee(hit: SearchHit): Promise<EntityContentResponse["committee"]> {
  const id = hit.committee ?? hit.payload?.committee;
  if (!id) {
    return undefined;
  }
  try {
    const response = await new QuickwitClient().search(
      `projection_version:${escapeTerm(currentProjectionVersion())} AND entity_id:${escapeTerm(id)}`,
      8,
    );
    return { id, name: dedupeLatestHits(response.hits as SearchHit[])[0]?.name };
  } catch (error) {
    console.warn(
      `[detail] committee lookup failed for ${id}:`,
      error instanceof Error ? error.message : error,
    );
    return { id };
  }
}

/** The meeting an entity hangs off, and only a meeting (#424).
 *
 * `is_referenced_by` is whatever the import found as parent. For a register
 * document without a meeting that is the organization, and Parlaeus
 * documents imported before 2026-11-19 name their agenda item. Neither is
 * something /api/entities can open, and a client that follows `meetingId`
 * as API.md says got a 404 or counted an organization as a meeting. */
export function parentMeetingId(hit: SearchHit): string | undefined {
  const candidates = [hit.payload?.is_referenced_by, hit.payload?.meeting];
  return candidates.find(
    (value): value is string => typeof value === "string" && value.startsWith("meeting:"),
  );
}

/** Where an entity is published at the source (#340).
 *
 * A document's own file at the supplier. A meeting's portal page: Notubiz
 * names it, and for iBabs it follows from the site and the meeting id, the
 * same address the iBabs portal links to
 * (https://<site>.bestuurlijkeinformatie.nl/Agenda/Index/<id>). Derived at
 * read time so the meetings imported before the field existed have it too. */
function entitySourceUrl(hit: SearchHit, entityId: string): string | undefined {
  if (hit.entity_type === "Document") {
    return hit.payload?.original_url;
  }
  if (hit.entity_type !== "Meeting") {
    return undefined;
  }
  if (hit.payload?.source_url) {
    return hit.payload.source_url;
  }
  if (!hit.source_key) {
    return undefined;
  }
  try {
    const source = getProjectableSource(hit.source_key);
    const meetingId = entityId.split(":").at(-1);
    if (source.supplier === "ibabs" && meetingId) {
      return `https://${encodeURIComponent(source.ibabsSitename)}.bestuurlijkeinformatie.nl/Agenda/Index/${encodeURIComponent(meetingId)}`;
    }
  } catch {
    // A source no longer in the catalog has no portal to point at.
  }
  return undefined;
}

/** Shape a Motion search hit into the payload the detail endpoint returns. */
function motionFromHit(hit: SearchHit): MeetingMotion {
  return {
    id: hit.entity_id ?? "",
    name: hit.name ?? "Ongetitelde motie",
    motion_type: hit.payload?.motion_type,
    status: hit.payload?.status,
    result: hit.payload?.result,
    date: hit.payload?.date,
    proposers: hit.payload?.proposers,
    co_proposers: hit.payload?.co_proposers,
    parties: hit.payload?.parties,
    votes: hit.payload?.votes,
    tally: hit.payload?.tally,
    // Computed at read time, so motions already in the index carry it too.
    result_contradicts_tally: resultContradictsTally(hit.payload?.result, hit.payload?.tally)
      ? true
      : undefined,
    vote_summary: hit.payload?.vote_summary,
    agenda_item: hit.payload?.agenda_item,
    agenda_item_hint: hit.payload?.agenda_item_hint,
    attachment_id: hit.payload?.attachment?.[0],
  };
}

/** Recordings of a meeting, with their transcript read back from storage.
 *
 * The transcript is deliberately absent from the search payload — it is ~30 KB
 * and would be repeated in every stored hit — so the detail endpoint is the one
 * place that pays for reading it. A recording whose transcript cannot be read
 * is still returned: the player and its agenda timeline work without it. */
async function getMeetingRecordings(meetingId: string): Promise<MeetingRecording[]> {
  const quickwit = new QuickwitClient();
  const response = await quickwit.search(
    `projection_version:${escapeTerm(currentProjectionVersion())}` +
      ` AND entity_type:Recording AND parent_entity_id:${escapeTerm(meetingId)}`,
    20,
  );

  const hits = dedupeLatestHits(response.hits as SearchHit[]).filter((hit) => hit.entity_id);
  if (hits.length === 0) {
    return [];
  }

  let storage: ObjectStorageClient | undefined;
  const transcriptKeys = hits.map((hit) => hit.payload?.derived_content?.transcript_key);
  if (transcriptKeys.some(Boolean)) {
    try {
      storage = await ObjectStorageClient.fromEnvironment();
    } catch {
      storage = undefined;
    }
  }

  return await Promise.all(
    hits.map(async (hit, index) => {
      const payload = hit.payload ?? {};
      const key = transcriptKeys[index];
      const stored = storage && key ? await readTranscript(storage, key) : undefined;

      return {
        id: hit.entity_id ?? "",
        name: hit.name ?? "Opname",
        media_type: payload.media_type === "audio" ? "audio" : "video",
        stream_url: payload.stream_url,
        // A recording carries a single `media_url`; `media_urls` is the
        // Document shape and is always empty here.
        media_url: payload.media_url,
        player_url: payload.player_url,
        duration_seconds: payload.duration_seconds,
        transcript_kind: payload.transcript_kind,
        chapters: stored?.chapters ?? payload.chapters,
        speakers: stored?.speakers ?? payload.speakers,
        segments: stored?.segments,
      } satisfies MeetingRecording;
    }),
  );
}

/** Motions decided in a meeting.
 *
 * Motions are projected with `parent_entity_id` set to their meeting, the same
 * way document pages hang off their document, so one term query finds them. */
async function getMeetingMotions(meetingId: string): Promise<MeetingMotion[]> {
  const quickwit = new QuickwitClient();
  const response = await quickwit.search(
    `projection_version:${escapeTerm(currentProjectionVersion())}` +
      ` AND entity_type:Motion AND parent_entity_id:${escapeTerm(meetingId)}`,
    100,
  );

  const motions = dedupeLatestHits(response.hits as SearchHit[])
    .filter((hit) => hit.entity_id)
    .map(motionFromHit);

  return await withAttachmentDownloads(motions);
}

/** Resolve every motion's download link in one query instead of one per motion.
 *
 * A budget debate carries dozens of motions and the detail sheet already waits
 * on several round trips before it can paint, so this stays a single search
 * however long the agenda is. Motions whose attachment cannot be resolved keep
 * their other fields — the pill simply shows no download. */
async function withAttachmentDownloads(motions: MeetingMotion[]): Promise<MeetingMotion[]> {
  const ids = [
    ...new Set(
      motions.map((motion) => motion.attachment_id).filter((id): id is string => Boolean(id)),
    ),
  ];
  if (ids.length === 0) {
    return motions;
  }

  const quickwit = new QuickwitClient();
  const clause = ids.map((id) => `entity_id:${escapeTerm(id)}`).join(" OR ");
  let hits: SearchHit[] = [];
  try {
    const response = await quickwit.search(
      `projection_version:${escapeTerm(currentProjectionVersion())} AND (${clause})`,
      Math.min(ids.length * 3, 300),
    );
    hits = dedupeLatestHits(response.hits as SearchHit[]);
  } catch (error) {
    console.warn("kon bijlagen van moties niet ophalen", error);
    return motions;
  }

  const byId = new Map<string, { url?: string; isPdf: boolean }>();
  for (const hit of hits) {
    if (!hit.entity_id) {
      continue;
    }
    const mediaUrl = hit.payload?.media_urls?.[0];
    const url = mediaUrl?.url ?? hit.payload?.original_url;
    byId.set(hit.entity_id, {
      url,
      isPdf: looksLikePdf({
        contentType: mediaUrl?.content_type ?? hit.content_type,
        fileName: hit.file_name,
        url,
      }),
    });
  }

  return motions.map((motion) => {
    const attachment = motion.attachment_id ? byId.get(motion.attachment_id) : undefined;
    if (!attachment) {
      return motion;
    }
    return {
      ...motion,
      download_url: attachment.url,
      attachment_is_pdf: attachment.isPdf,
    };
  });
}

export async function getEntityPdfInfo(entityId: string): Promise<{
  pdfUrl?: string;
  contentType?: string;
} | null> {
  const quickwit = new QuickwitClient();
  const response = await quickwit.search(
    `projection_version:${escapeTerm(currentProjectionVersion())} AND entity_id:${escapeTerm(entityId)}`,
    8,
  );
  const hit = dedupeLatestHits(response.hits as SearchHit[])[0];

  if (!hit) {
    return null;
  }

  const mediaUrl = hit.payload?.media_urls?.[0];
  const downloadUrl = mediaUrl?.url ?? hit.payload?.original_url;
  const contentType = mediaUrl?.content_type ?? hit.content_type;
  const pdfUrl = looksLikePdf({
    contentType,
    fileName: hit.file_name,
    url: downloadUrl,
  })
    ? downloadUrl
    : undefined;

  return {
    pdfUrl,
    contentType,
  };
}

export interface IndexStats {
  documentCount: number;
  organizationCount: number;
  municipalityCount: number;
  waterBoardCount: number;
  provinceCount: number;
}

const EMPTY_INDEX_STATS: IndexStats = {
  documentCount: 0,
  organizationCount: 0,
  municipalityCount: 0,
  waterBoardCount: 0,
  provinceCount: 0,
};

// Process-local memo so the Quickwit aggregation doesn't run per-request.
// Failures and the "empty index" fallback are not cached so they don't pin
// a bad result; a fresh local stack will pick up real data on the next call
// after its index appears.
//
// startStatsRefreshLoop() keeps this warm in the background (see server.ts),
// so in steady state a request never waits on computeIndexStats() at all;
// STATS_CACHE_TTL_MS is only the fallback if that loop ever stalls. The
// on-disk copy exists purely to survive a restart (this app redeploys ~7x/day
// -- an in-memory-only cache would force a full recompute, Quickwit
// aggregation included, on the very first request after every deploy).
const STATS_CACHE_TTL_MS = 30 * 60 * 1000;
const STATS_REFRESH_INTERVAL_MS = 15 * 60 * 1000;
let cachedStats: { value: IndexStats; expiresAt: number } | null = null;
let statsInFlight: Promise<IndexStats> | null = null;

async function statsCachePath(): Promise<string> {
  return await getConfigValue("WOOZI_STATS_CACHE_PATH", "./woozi-stats-cache.json");
}

async function loadPersistedStats(): Promise<void> {
  try {
    const raw = await Deno.readTextFile(await statsCachePath());
    const value = JSON.parse(raw) as IndexStats;
    if (value.documentCount > 0) {
      cachedStats = { value, expiresAt: Date.now() + STATS_CACHE_TTL_MS };
    }
  } catch {
    // No persisted cache yet (fresh environment, or first deploy after this
    // change) -- the next computeIndexStats() call seeds it as usual.
  }
}

async function persistStats(value: IndexStats): Promise<void> {
  try {
    await Deno.writeTextFile(await statsCachePath(), JSON.stringify(value));
  } catch {
    // Best-effort: an unwritable cache file must not fail the request or the
    // refresh loop, it just means the next restart recomputes cold again.
  }
}

async function refreshStats(): Promise<IndexStats> {
  if (statsInFlight) {
    return statsInFlight;
  }
  statsInFlight = computeIndexStats()
    .then((result) => {
      if (result.documentCount > 0) {
        cachedStats = { value: result, expiresAt: Date.now() + STATS_CACHE_TTL_MS };
        void persistStats(result);
      }
      return result;
    })
    .finally(() => {
      statsInFlight = null;
    });
  return statsInFlight;
}

export async function getIndexStats(): Promise<IndexStats> {
  if (cachedStats && Date.now() < cachedStats.expiresAt) {
    return cachedStats.value;
  }
  return refreshStats();
}

/** Fire-and-forget refresh that can never take the process down.
 *
 * computeIndexStats() rejects on a Quickwit search timeout (AbortSignal, 8s x
 * the retry budget), and Deno terminates the process on an unhandled promise
 * rejection -- so an un-caught background refresh turns a *transient* Quickwit
 * slowdown into a web-server crash loop: start -> refresh -> reject ~16s later
 * -> exit -> restart -> repeat. Observed in production 2026-07-25. Request-path
 * callers go through getIndexStats() and handle their own errors; this wrapper
 * is only for the callers that discard the promise. */
function refreshStatsInBackground(): void {
  refreshStats().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    console.warn(`[stats] background refresh failed, keeping previous value: ${message}`);
  });
}

/** Proactively keeps the stats cache warm so requests never pay for
 * computeIndexStats() (a Quickwit aggregation plus an export-log scan).
 * Seeds from the on-disk copy first so a freshly deployed container serves a
 * real (if briefly stale) number instead of an empty/default one. */
export async function startStatsRefreshLoop(): Promise<void> {
  await loadPersistedStats();
  refreshStatsInBackground();
  setInterval(refreshStatsInBackground, STATS_REFRESH_INTERVAL_MS);
}

async function computeIndexStats(): Promise<IndexStats> {
  const quickwit = new QuickwitClient();
  let response: Awaited<ReturnType<QuickwitClient["searchRequest"]>>;
  try {
    response = await quickwit.searchRequest({
      // The count is documents only: meetings and per-page rows are not
      // "vergaderstukken". Quickwit's number is still per-commit (one row per
      // re-commit); the deduplicated count from the export log below wins
      // when available.
      query: `projection_version:${escapeTerm(currentProjectionVersion())} AND entity_type:Document`,
      max_hits: 0,
      aggs: {
        organizations: {
          terms: { field: "organization", size: 1000 },
        },
        source_keys: {
          terms: { field: "source_key", size: 1000 },
        },
      },
    });
  } catch (error) {
    // On a fresh local stack Quickwit may not have the index yet.
    // Treat missing index as empty stats instead of failing the landing page.
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes("could not find indexes matching")) {
      return { ...EMPTY_INDEX_STATS };
    }
    throw error;
  }

  const orgBuckets =
    (response.aggregations?.organizations as { buckets?: unknown[] })?.buckets ?? [];
  const sourceKeyBuckets =
    (response.aggregations?.source_keys as { buckets?: { key?: unknown }[] })?.buckets ?? [];

  const typeBySourceKey = new Map(
    listSources().map((source) => [source.key, source.organizationType]),
  );
  let municipalityCount = 0;
  let waterBoardCount = 0;
  let provinceCount = 0;
  for (const bucket of sourceKeyBuckets) {
    switch (typeBySourceKey.get(String(bucket.key ?? ""))) {
      case "gemeente":
        municipalityCount += 1;
        break;
      case "waterschap":
        waterBoardCount += 1;
        break;
      case "provincie":
        provinceCount += 1;
        break;
    }
  }

  // Deduplicated document count from the export log (one row per entity);
  // the Quickwit hit count is per-commit and overstates roughly 3.5x. Falls
  // back to the Quickwit count while the export log is still catching up
  // (fresh environments, and until the full-history backfill has touched
  // every entity at least once).
  let uniqueDocumentCount = 0;
  try {
    uniqueDocumentCount = await countLiveEntitiesOffThread("document:");
  } catch {
    // No export log (e.g. read-only local setup): keep the Quickwit count.
  }

  return {
    documentCount: uniqueDocumentCount > 0 ? uniqueDocumentCount : response.num_hits,
    organizationCount: orgBuckets.length,
    municipalityCount,
    waterBoardCount,
    provinceCount,
  };
}

export const __test__ = {
  quickwitSortBy,
  sortResults,
  startDateRangeClause,
  buildQuickwitQuery,
  entityTypeLabel,
  searchResultEntityId,
  searchResultEntityType,
  transcriptOrigin,
  preferIndexedHit,
  withDownloadUrls,
  entitySourceUrl,
  motionFromHit,
};
