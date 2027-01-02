# Open Besluitvorming – API

This page documents the API for Open Besluitvorming (Woozi), which indexes public Dutch government documents — council meetings, agendas, minutes, and attached documents — from municipalities (_gemeenten_), provinces (_provincies_), and water boards (_waterschappen_).

## Base URL

```
https://openbesluitvorming.nl
```

## Endpoints overview

| Endpoint | Method | Description | Try it |
|----------|--------|-------------|--------|
| [`/api/search`](#search) | GET | Search meetings, documents, motions and spoken word (recommended) | [begroting in Soest](https://openbesluitvorming.nl/api/search?query=begroting&organization=soest&limit=5) |
| [`/api/stats`](#index-statistics) | GET | Index statistics (document count, organization counts) | [live](https://openbesluitvorming.nl/api/stats) |
| [`/api/sources`](#sources) | GET | List available data sources | [live](https://openbesluitvorming.nl/api/sources) |
| [`/api/status`](#status) | GET | Import freshness per organization and per source system, in one call | [live](https://openbesluitvorming.nl/api/status) |
| [`/api/entities/{entity_id}`](#entity-detail) | GET | Full entity detail (text, agenda, motions with votes, recordings with transcript, download URL) | |
| [`/api/entities/{entity_id}/pdf`](#stored-pdf) | GET | Our stored copy of a document | |
| [`/api/entities/{entity_id}/pdf/page/{n}`](#pdf-page-rendering) | GET | Rendered PDF page as JPEG image | |
| [`/api/export/snapshot`](#bulk-export) | GET | Bulk export: current state per source (NDJSON) | |
| [`/api/export/changes`](#bulk-export) | GET | Bulk export: change feed per source (NDJSON) | |
| [`/api/dcat`](#catalogue-dcat) | GET | Catalogue of the datasets per organization (DCAT-AP-DONL: JSON-LD, Turtle, RDF/XML) | [live](https://openbesluitvorming.nl/api/dcat) |
| [`/api/ods/ping`](#publishing-through-an-ods-feed) | POST | For a source with an ODS event feed: "there is something new" | |

No authentication is required. All endpoints except the ping are read-only.

Looking for voting behaviour per party? See [Use case: voting data](#use-case-voting-data).
Looking for what was actually said in a debate? See [Use case: spoken word](#use-case-spoken-word).
Planning something that makes a lot of requests? See [Rate limits](#rate-limits) and [Downloading original files](#downloading-original-files).

---

## Rate limits

`/api/*` is rate limited per client at **60 units per minute**, refilling
continuously (a token bucket, not a fixed window — you do not have to wait for a
minute boundary).

Most requests cost **1 unit**. The exceptions:

| Request | Cost |
|---------|------|
| `/api/search` with `limit=24` or lower (the default) | 1 unit |
| `/api/search` with a higher `limit` | 1 unit, plus 1 further unit per 250 results above the first 24 — so `limit=100` costs 1.3 |
| `/api/search` with a quoted phrase of two words or more | 1 further unit per word in the phrase — `query="motie vreemd aan de orde"` costs 6 |
| `/api/entities/{id}/pdf/page/{n}` | 1/8 unit — a long agenda's thumbnails should not drain your budget |

Nearly all of a search's cost is the query itself, evaluated over the index, and
that is charged once whatever the page size; the rows it returns add about 1/250
of it each. So **asking for fewer, larger pages is the cheap way to read in
bulk**: 1000 results at `limit=100` costs 13 units, where paging the same 1000
at the default size costs 42.

A phrase is the exception to "the query is charged once": before the search
engine evaluates it, it loads the word positions of every word in it from the
whole index, and limiting the search to an `organization` or a period does not
avoid that. Words that occur everywhere, such as "de", "van" or "aan", make a
phrase heavy. Only a few phrase searches run at the same time; when they are
all taken, a phrase search is refused at once with 503 `search_busy` and a
`Retry-After` header. The same words without quotes are an ordinary search.

A search has one time budget, about 8 seconds, for all the work behind its
answer. When the estimate of `totalCount` does not fit in what is left of it,
`totalCount` is the cruder estimate from the rows already read, still marked
`totalIsApproximate: true`.

Harvesting the whole corpus is better served by the [bulk export API](#bulk-export) than
by paging through search.

Every response carries the current state, so you can pace yourself without
guessing:

```
RateLimit-Limit: 60
RateLimit-Remaining: 43
RateLimit-Reset: 17
```

`RateLimit-Reset` is the number of seconds until the bucket is back at full
capacity.

Exceeding the limit returns **`429 Too Many Requests`** with a JSON body and a
`Retry-After` header giving the seconds until *your* next request would fit:

```json
{
  "error": "Te veel verzoeken. Probeer het over 3 seconde(n) opnieuw.",
  "limit_per_minute": 60,
  "retry_after_seconds": 3,
  "hint": "Zware verzoeken tellen zwaarder: een zoekopdracht kost 1 eenheid per 24 resultaten, dus limit=100 kost 5. …",
  "documentation": "https://openbesluitvorming.nl/docs/api"
}
```

Treat `429` as "slow down", not as an error: honour `Retry-After` and continue.

For bulk work, prefer the [export endpoints](#bulk-export) over paging through
`/api/search` — they are built to hand over a whole source in one stream and
cost one unit per call.

### Downloading original files

The `downloadUrl` and `previewImageUrl` fields (and `media_urls` in entities and
exports) point straight at our object storage, not at `/api/*`. They do not
count against the budget above, but they share one request ceiling with every
visitor of the site and with our own imports. So we ask every client that
fetches them to keep to these rules, per end user:

- **Fetch on demand only.** Download a file when a user opens or copies it. Do
  not prefetch, mirror or index whole folders or organizations.
- **At most 2 downloads at a time and 2 requests per second.** Do not fetch
  thumbnails you do not show.
- **Back off** on `429`, `503` or `SlowDown`: wait, then retry with growing
  pauses.
- **Cache.** An object key never changes content; keep what you fetched and
  revalidate with `If-None-Match` and the `ETag` instead of downloading again.
- **Use the API for listings and metadata**, not bucket listings.
- **Ask first for bulk.** More than about 1 GB or 500 files per user per day,
  or all files of an organization, needs an arrangement: open an issue.

Clients that ignore these rules may be blocked. If the load becomes a problem,
downloads may move behind this domain and its rate limit; we will announce that
in advance.

---

## Errors

Errors are JSON, and every one carries a machine-readable `code` beside the
human-readable `error`:

```json
{
  "code": "invalid_date",
  "error": "Parameter dateFrom moet een datum in de vorm JJJJ-MM-DD zijn, kreeg \"bogus\".",
  "hint": "Alleen de kale datum wordt geaccepteerd; een tijd of tijdzone erachter niet."
}
```

**Branch on `code`, never on `error`.** The message is Dutch prose: it may be
reworded, given a clearer hint, or one day offered in another language, and a
consumer matching on the text breaks silently when that happens. Codes are
added as needed; an existing one is not renamed or removed without a note here.

| Code | Status | Meaning |
|------|--------|---------|
| `unknown_entity_type` | 400 | `entityType` is not one of the four documented values |
| `unknown_organization` | 400 | `organization` (search) or `source` (status) is not a key from `/api/sources` |
| `unknown_sort` | 400 | `sort` is not one of the four documented orders |
| `invalid_date` | 400 | `dateFrom` or `dateTo` is not a bare `YYYY-MM-DD` calendar date |
| `invalid_limit` | 400 | `limit` is not an integer, or is below 1 |
| `invalid_total` | 400 | `total` has another value than `later` |
| `invalid_offset` | 400 | `offset` is not an integer, or is negative |
| `unsupported_phrase_slop` | 400 | `query` uses the proximity notation `"a b"~10` |
| `missing_query` | 400 | neither `query` nor `organization` was given; the hint names any parameter the API does not know, such as `q` |
| `invalid_page_number` | 400 | the page number in a PDF page URL is not a positive integer, or `pages` on an entity is not a page or range such as `3` or `3-5` |
| `invalid_scale` | 400 | `scale` on a PDF page URL is not `1` or `2` |
| `missing_export_source` | 400 | an export call omitted `source` |
| `unknown_export_source` | 400 | an export call named a source that does not exist |
| `invalid_export_cursor` | 400 | `cursor` was not produced by an earlier export response |
| `invalid_export_filter` | 400 | `since`, `op`, `entity_type` or `payload` on an export call has a value that does not exist, or a filter was given to the snapshot that only the change feed has |
| `unknown_dcat_format` | 400 | `format` on `/api/dcat` is not `jsonld`, `turtle` or `rdfxml` |
| `invalid_ods_ping` | 400 | the body of `/api/ods/ping` is not JSON with a `feedUrl` |
| `entity_not_found` | 404 | no entity with that id |
| `route_not_found` | 404 | the path under `/api/` is not an endpoint of this API, for example a typo or an old Open Raadsinformatie path |
| `pdf_not_found` | 404 | the entity exists but carries no PDF |
| `pdf_page_not_found` | 404 | the PDF exists but has no such page |
| `pages_not_available` | 404 | `pages` was asked of an entity whose text is not stored per page; leave `pages` out for the whole text |
| `unknown_ods_feed` | 404 | `/api/ods/ping` named a feed we do not follow |
| `entity_removed` | 410 | the entity was removed; the body carries `reason` (as on a delete record in the change feed), `removedAt` and, for a document removed at the source, `meetingId` |
| `rate_limited` | 429 | budget spent; see [Rate limits](#rate-limits) |
| `search_failed` | 500 | the search could not be completed |
| `search_busy` | 503 | the slots for phrase searches are all taken; retry after `Retry-After` seconds, or search the same words without quotes |
| `search_timeout` | 504 | the search did not finish within its time budget; for a phrase, use fewer or rarer words rather than retrying it unchanged (an `organization` or period helps a phrase little, see [Rate limits](#rate-limits)) |
| `stats_failed` | 500 | `/api/stats` could not be assembled |
| `status_failed` | 500 | `/api/status` could not be assembled |
| `export_failed` | 500, 503 | an export page could not be read; a 503 means object storage did not answer in time and carries `Retry-After`, so retrying later makes sense |
| `pdf_fetch_failed` | 500, 502, 503 | the source PDF could not be retrieved, for the whole file or for one page image. A 502 means the host of the PDF did not hand it over and carries its answer as `source_status`; a 4xx there usually stays, so retrying soon does not help. That is not proof that the document was removed |
| `pdf_render_failed` | 500, 503 | the page could not be rendered to an image; 503 as for `entity_content_failed` |
| `entity_content_failed` | 500, 503 | the entity's content could not be assembled; a 503 means object storage did not answer in time and carries `Retry-After` |

A failing search adds a `request_id`:

```json
{
  "code": "search_failed",
  "error": "Zoeken mislukt. Probeer het opnieuw of meld deze fout met het request ID.",
  "request_id": "3f9c1a2b",
  "trace_id": "0af7651916cd43dd8448eb211c80319c"
}
```

Quote that id when reporting a problem — the full detail is in the server log
under the same id. The response deliberately does not carry it: an earlier
version returned the search engine's own message, which exposed the generated
query and internal identifiers while telling the caller nothing they could act
on.

### Tracing a request

Every answer under `/api/` carries a `traceresponse` header
([W3C Trace Context Level 2](https://www.w3.org/TR/trace-context-2/#traceresponse-header)),
`00-<trace-id>-<span-id>-<flags>`, naming the request in our own traces. Send
a `traceparent` header and the server adopts its trace id, so the id you log
on your side is the one we find on ours. `baggage` is not propagated. A
failing search also gives the trace id as `trace_id` in the body. Quote either
when reporting a problem with a specific call.

### Punctuation in queries

`query` is free text, not a query language. Punctuation is stripped and the
remaining words are combined with AND, so `kosten/baten` finds documents
containing both words, and `14:30` finds both parts.

Double quotes are the one exception: `"sociale huurwoningen"` is searched as a
phrase, the words adjacent and in that order. Everything outside the quotes is
still combined with AND.

The proximity form `"woord1 woord2"~10` is **not** supported and returns `400`.
It used to be accepted, with the `~10` searched as the word `10` — which
narrowed the result where a slop is supposed to widen it, and quietly answered a
different question than the one asked.

A query consisting only of punctuation returns zero results rather than
everything.

---

## Search

### `GET /api/search`

The recommended search endpoint. Returns grouped, deduplicated results with document-level grouping of page hits.

**Query parameters:**

| Parameter | Type | Description |
|-----------|------|-------------|
| `query` | string | Search query. Required **unless** `organization` is given — a source key on its own browses that source without a search term. |
| `organization` | string | Filter by source key (e.g. `soest`, `amsterdam`). Case-sensitive; an unknown key returns `400`, with a hint when only the case, hyphens or underscores differ. Also returns organizations merged into this one and bodies that are part of it: `amsterdam` includes `weesp` and `amsterdam_weesp`. See `includedSourceKeys` in [`/api/sources`](#sources). |
| `entityType` | string | Filter by type: `Meeting`, `Document`, `Motion` or `Recording` (spoken word; matches resolve to their meeting). Case-sensitive; any other value returns `400`. |
| `sort` | string | Sort order: `date_desc` (default), `date_asc`, `title_asc` or `relevance`. Any other value returns `400`. `title_asc` orders the fetched window rather than the whole result set. |
| `dateFrom` | string | Earliest date, `YYYY-MM-DD` only (e.g. `2024-01-01`), inclusive. Filters on the result's `sortDate`, see [What the date is](#what-the-date-is). A value that is not a calendar date returns `400`; a time or time zone on the end is not accepted. |
| `dateTo` | string | Latest date, same format, **inclusive of the whole day**: `dateFrom=2026-01-01&dateTo=2026-01-01` returns everything dated 1 January 2026, not nothing. It is a "tot en met", not a "tot". |
| `offset` | integer | Pagination offset (default: 0). Must be zero or greater. Pages are cut from the deduplicated results, which are read from the top, so paging reaches a limited depth (a few hundred to about a thousand results); `reachableCount` in the answer says where it ends. To go further, narrow with `dateFrom` and `dateTo`, or harvest through the [export API](#bulk-export). |
| `limit` | integer | Results per page (default: 24, minimum 1, values above 100 are capped at 100). |
| `total` | string | `later` leaves `totalCount` out when estimating it would hold up the results; see below. Any other value returns `400`. |

Parameters that cannot be honoured are refused with `400` rather than ignored:
an unknown `entityType` used to drop the filter and quietly return everything,
which is harder to notice than an error.

**Example:**

```bash
curl "https://openbesluitvorming.nl/api/search?query=begroting&organization=soest&sort=date_desc&limit=10"
```

**Response:**

```json
{
  "results": [
    {
      "entityId": "document:notubiz:gemeente:soest:12345",
      "entityType": "Document",
      "entityTypeLabel": "Document",
      "organization": "Soest",
      "organizationKey": "soest",
      "date": "7 november 2024",
      "sortDate": "2024-11-07T19:00:00Z",
      "title": "Raadsvoorstel begroting 2024",
      "summary": "De begroting voor 2024 bedraagt...",
      "summaryHtml": "De <b>begroting</b> voor 2024 bedraagt...",
      "downloadUrl": "https://...",
      "matchedPage": 3,
      "pageCount": 12,
      "previewImageUrl": "/api/entities/document%3Anotubiz%3Agemeente%3Asoest%3A12345/pdf/page/3"
    }
  ],
  "totalCount": 42,
  "totalIsApproximate": false,
  "reachableCount": 42,
  "hasMore": true
}
```

A search without `entityType` also reads the transcripts of recordings. Such a
match is returned as its `Meeting`, with the spoken fragment as `summary`. It
then carries `"summarySource": "transcript"` and `transcriptKind`: `asr` for
automatic speech recognition, `corrected` for a transcript edited by a person.
Text marked `asr` is not an approved record of the meeting. `recordingId` names
the recording, and `startSeconds` and `endSeconds` the part of it in which the
words were spoken, usually about two minutes. Other results do not have these
fields.

`totalCount` is how many results match; `reachableCount` is how many of them
paging can reach. They differ only when `totalIsApproximate` is `true`: the
search then stopped reading at its budget, and every page is read from the top
with the same budget, so no `offset` gets past `reachableCount`. `hasMore` is
`false` on the last reachable page. A search on one organization can match
8,800 results and reach about 1,000 of them; to read the rest, narrow with
`dateFrom` and `dateTo` until `totalIsApproximate` is `false`, or harvest
through the [export API](#bulk-export).

For a query that was not asked in the last ten minutes, estimating `totalCount`
usually takes longer than finding the results. With `total=later` such an answer
comes without `totalCount` and with `"totalPending": true`; every other field is
as usual. Repeat the request without `total` to get the number. When the total
is exact or quick to estimate, it is simply included. Each request counts
towards the rate limit.

---

### What the date is

Every result carries one date, `sortDate` (also rendered as `date`), and that
is what `dateFrom`, `dateTo` and the date sort orders use. Which date it is
depends on the type of result:

| Type | `sortDate` is |
|------|---------------|
| Meeting | The meeting's start, as scheduled by the organization |
| Document | The start of the meeting at which the document was (last) discussed. A register document (ingekomen stukken, raadsvragen, toezeggingen) gets the date of its register entry, the day the questions were asked; the entity detail also carries `dateModified`, the day the source system last changed the entry, which for questions is the day the answer was added |
| Motion | The meeting at which the motion was last discussed; else the day its agenda field names; else a date field of the motion (submitted, discussed); else, for iBabs, the day the source system last changed the entry |
| Recording | The start of the meeting it records |

It is never the date a document was written or published by its author: the
source systems do not expose that reliably. The value is a UTC timestamp; the
underlying local time is Dutch time (CET/CEST).

A result can lack a date. It then has no `sortDate`, `date` reads "Datum
onbekend", a date sort puts it last in either direction, and `dateFrom` or
`dateTo` never return it, so a window that counts zero does not prove there is
nothing from that period. Until October 2026 this applied to about 3,000 iBabs
motions, whose date sat in a field the import did not read (#378); they get a
date as each one is imported again.

## Index statistics

### `GET /api/stats`

Returns the number of indexed documents and of organizations, with the
organizations split by kind.

**Response:**

```json
{
  "documentCount": 5997585,
  "organizationCount": 326,
  "municipalityCount": 308,
  "waterBoardCount": 13,
  "provinceCount": 8
}
```

Cached for 1 hour.

---

## Sources

### `GET /api/sources`

Lists all configured data sources.

**Query parameters:**

| Parameter | Type | Description |
|-----------|------|-------------|
| `implemented` | string | Set to `true` to only return active sources |

**Response:**

```json
{
  "sources": [
    {
      "key": "soest",
      "label": "Soest",
      "supplier": "notubiz",
      "organizationType": "gemeente",
      "implemented": true
    }
  ]
}
```

A source whose search also returns other sources lists them in
`includedSourceKeys`, for example `["weesp", "amsterdam_weesp"]` on `amsterdam`.

The Amsterdam districts have `organizationType: "gemeente"`, because that is
part of their ids, but they are not municipalities. They carry
`"partOf": "amsterdam"`, here and in `/api/status`. To count municipalities,
leave out the sources with `partOf`.

---

## Status

### `GET /api/status`

How current our data is, for every organization and every source system, in a
single call. Built for status dashboards: there is no need to ask 330 times.

Cached for 10 minutes.

**Parameters:**

| Parameter | Description |
|-----------|-------------|
| `source` | Optional. One `sourceKey` (the same keys as `/api/search?organization=` and `/api/sources`, case sensitive). The answer then holds only that source in `sources` and only its supplier in `suppliers`, with the same fields; about 2 kB instead of 400. An unknown key returns `400 unknown_organization`. |

```
GET /api/status?source=utrecht
```

**Response:**

```json
{
  "generatedAt": "2026-08-16T09:00:00.000Z",
  "windowHours": 36,
  "indexActivityAvailable": true,
  "suppliers": [
    {
      "supplier": "ibabs",
      "label": "iBabs",
      "state": "down",
      "sourceCount": 166,
      "okSourceCount": 0,
      "runCount": 332,
      "succeededCount": 0,
      "failedCount": 332,
      "lastSuccessAt": "2026-08-05T23:14:02.118Z",
      "lastErrorMessage": "iBabs blocks requests from this host (403 \"The request is blocked\")."
    }
  ],
  "sources": [
    {
      "sourceKey": "soest",
      "sourceRef": "ibabs:gemeente:soest",
      "label": "Soest",
      "supplier": "ibabs",
      "organizationType": "gemeente",
      "cbsId": "GM0342",
      "state": "failing",
      "lastSuccessAt": "2026-08-05T22:41:09.883Z",
      "lastRunAt": "2026-08-16T00:00:00.396Z",
      "lastRunStatus": "failed",
      "lastErrorMessage": "iBabs blocks requests from this host (403 \"The request is blocked\").",
      "latestContentDate": "2026-08-20T13:30:00.000Z",
      "latestPastContentDate": "2026-08-14T17:30:00.000Z",
      "lastIndexedAt": "2026-08-05T22:40:51.000Z"
    }
  ]
}
```

Every organization in the catalog is listed, including the handful we no longer
import from — their data is still searchable.

Ten of them no longer exist: municipal reorganizations (*herindelingen*) merged
them into a successor, so no further data is coming and none ever will. Those
are `discontinued` rather than `stale` or `failing`, and they carry the date
they ceased to exist and who took over:

```json
{
  "sourceKey": "weesp",
  "label": "Weesp",
  "state": "discontinued",
  "discontinuedAt": "2022-03-24",
  "succeededBy": { "cbsId": "GM0363", "label": "Amsterdam", "sourceKey": "amsterdam" },
  "latestContentDate": "2022-07-12T00:00:00.000Z"
}
```

The list is verified against CBS *Gebieden in Nederland* — the year each CBS
code last appears in. `succeededBy.sourceKey` is absent when we do not import
the successor, which today is the case for the five organizations Land van
Cuijk took over.

**Source states:**

| `state` | Meaning |
|---------|---------|
| `ok` | An import succeeded within `windowHours` |
| `stale` | No success within `windowHours`, but the last run did not fail (queued, running, or never finished) |
| `failing` | The last run failed *and* nothing has succeeded within `windowHours` |
| `never_imported` | In the catalog, but no import has ever run |
| `not_implemented` | We no longer import from this organization; its existing data still answers searches |
| `discontinued` | The organization was merged away by a herindeling. Nothing will ever be added; its existing data still answers searches |

Only full imports count. Reindexes and other internal replays rebuild from data
we already hold without contacting the source system, so a successful one says
nothing about whether new data is arriving — counting it would report an
organization as current in the middle of an outage.

A single failed run does not make a source `failing`. Each import covers seven
days either side of today, so a source that misses one night is picked up by the
next — `ok` with `lastRunStatus: "failed"` is a normal, self-correcting state.
`failing` is the state that does not fix itself on its own.

**Source system states:**

| `state` | Meaning |
|---------|---------|
| `ok` | Imports are landing |
| `degraded` | More runs failed than succeeded within `windowHours` |
| `down` | At least 5 runs attempted within `windowHours` and **none** succeeded |
| `idle` | Nothing ran within `windowHours` |

For a `down` source system, `lastSuccessAt` is when it last delivered anything
at all — i.e. how long the outage has lasted.

**Fields:**

| Field | Meaning |
|-------|---------|
| `lastSuccessAt` | When a full import last succeeded. A partially successful import counts: it means the source was reached and most of it landed |
| `lastRunAt` / `lastRunStatus` | The most recent full import attempt, whatever its outcome |
| `lastErrorMessage` | Why the last run failed. Present only when it did. Query strings are stripped |
| `latestContentDate` | Newest meeting date held for this organization. Often in the future — an agenda is published before the meeting happens. Dates more than two years ahead are typos at the source and are left out |
| `latestPastContentDate` | Newest meeting date held for this organization that is not after `generatedAt`: the latest material that already exists. Use this one to check whether a feed is still delivering |
| `lastIndexedAt` | When anything was last written to the search index for this organization |
| `indexedDocuments` | Documents we hold for this organization: one per document however often it was re-imported, pages not counted, removed documents left out. The same set `/api/export/snapshot` returns as `Document` records, and the number to reconcile against the source system's own list. Exact as of the status refresh, which is at most ten minutes old. Absent when the count could not be read. Until November 2026 this counted every stored version of a document and could read more than twice the real number after a re-import |
| `coverage` | Present once the weekly coverage check has covered this organization. What the source system's own API listed for a date window, against what the index holds: `supplierDocuments`, `heldDocuments`, `missingDocuments` (the first two partition the third), `ratio` (held over supplier, so the share that is complete; 1 means complete; `null` when the supplier listed no documents in the window, because 0 of 0 says nothing about completeness), `windowFrom`/`windowTo` (calendar dates, both inclusive: the window is `windowFrom` 00:00 through the whole of `windowTo`), `checkedAt`, `missingSample` (up to 25 missing document ids, highest first, which for suppliers that number their documents as they create them means the most recent), `lowerBound` (true when some supplier requests failed, so the gap may be larger), `failedRequests` (how many supplier requests failed, so how much `lowerBound` matters; compare it with `supplierMeetings`), `supplierMeetings` (meetings the supplier listed in the window: when `supplierDocuments` drops between two checks while this drops too and `failedRequests` is high, the check lost part of its listing rather than the supplier its documents), and `error` when the check itself failed. When `error` is set the four numbers `supplierDocuments`, `heldDocuments`, `missingDocuments` and `ratio` are `null`: the check measured nothing, which is not the same as measuring zero. `state: "ok"` says the last import ran; `coverage` says whether it asked for everything |
| `discontinuedAt` | The date the organization ceased to exist. Only on `discontinued` |
| `succeededBy` | `{ cbsId, label, sourceKey }` of the organization that took over. `sourceKey` is absent when we do not import the successor. Only on `discontinued` |

`latestContentDate`, `latestPastContentDate` and `lastIndexedAt` come from the search index. If it cannot
be reached, `indexActivityAvailable` is `false` and both are omitted everywhere;
the import half of the answer is unaffected.

---

## Entity detail

### `GET /api/entities/{entity_id}`

Returns the full content for one entity. A document answers with its text and
download URL, a meeting with its agenda plus the motions decided in it and the
recordings of it, a motion with its outcome and votes.

> **Note:** `entity_id` values contain colons. URL-encode them: `document:notubiz:gemeente:soest:12345` → `document%3Anotubiz%3Agemeente%3Asoest%3A12345`.

An entity that was removed answers `410` with code `entity_removed` instead of `404`, with the same `reason` a delete record in the change feed carries, `removedAt`, and for a document the source took off a meeting, `meetingId`:

```json
{
  "code": "entity_removed",
  "error": "De bron stelt dit document niet meer beschikbaar. Neem voor de inhoud contact op met de griffie.",
  "reason": "removed_at_source",
  "removedAt": "2026-10-10T01:50:40.454Z",
  "meetingId": "meeting:ibabs:gemeente:harderwijk:7566f1e5-d552-4bcb-b2f5-7fc2303b44d6"
}
```

`404` keeps meaning that no entity with that id was ever exported.

**Query parameters:**

| Parameter | Type | Description |
|-----------|------|-------------|
| `pages` | string | Documents only: one page (`3`) or a range (`3-5`). The answer then has `pages`, a list of `{"pageNumber": 3, "markdown": "..."}`, instead of `markdownText`. A range past the end stops at the last page; a page without text has an empty `markdown`. Costs 1 unit, like the whole text. Use it with `matchedPage` from a search result. |

**Example:**

```bash
curl "https://openbesluitvorming.nl/api/entities/document%3Anotubiz%3Agemeente%3Asoest%3A12345"
```

**Response (document):**

```json
{
  "entityId": "document:notubiz:gemeente:soest:12345",
  "entityType": "Document",
  "entityTypeLabel": "Document",
  "title": "Raadsvoorstel begroting 2024",
  "organization": "Soest",
  "date": "7 november 2024",
  "sortDate": "2024-11-07T19:00:00Z",
  "markdownText": "# Raadsvoorstel begroting 2024\n\n...",
  "pageCount": 12,
  "downloadUrl": "https://...",
  "contentType": "application/pdf",
  "pdfUrl": "https://...",
  "meetingId": "meeting:notubiz:gemeente:soest:830424",
  "agendaItems": [
    { "id": "agenda_item:notubiz:gemeente:soest:...", "number": "5", "title": "Begroting 2024" }
  ],
  "sourceUrl": "https://api.notubiz.nl/document/12345/1"
}
```

`pageCount` is how many pages have extracted text, which stops at a maximum per
document; `sourcePageCount` is the document's own length, when known. Either can
be absent.

`meetingId` is always a meeting id, one `/api/entities` can open. It is absent
when the document hangs off no meeting: a register entry (ingekomen stukken,
raadsvoorstellen, toezeggingen) for which the source names no meeting. The
export payload keeps the import's own parent in `is_referenced_by`, which for
such a document is the organization.

`agendaItems` are the items of that meeting's agenda that list the document,
with the same `id` as in the meeting's `agenda`. It is absent when the meeting
does not list it, which happens for register entries that only refer to a
meeting.

**Response (meeting):**

```json
{
  "entityId": "meeting:notubiz:gemeente:soest:830424",
  "entityType": "Meeting",
  "entityTypeLabel": "Vergadering",
  "title": "Raadsvergadering 2024-11-07",
  "organization": "Soest",
  "date": "7 november 2024",
  "sortDate": "2024-11-07T19:00:00Z",
  "sourceUrl": "https://soest.notubiz.nl/vergadering/830424/Raadsvergadering",
  "committee": { "id": "committee:notubiz:gemeente:soest:123", "name": "Gemeenteraad" },
  "agenda": [
    {
      "id": "...",
      "title": "Opening",
      "number": "1",
      "order": 1,
      "is_heading": false,
      "classification": "...",
      "documents": [
        {
          "id": "document:notubiz:gemeente:soest:12345",
          "name": "Raadsvoorstel begroting 2024",
          "file_name": "Raadsvoorstel begroting 2024.pdf",
          "content_type": "application/pdf",
          "original_url": "https://...",
          "downloadUrl": "/api/entities/document%3Anotubiz%3Agemeente%3Asoest%3A12345/pdf"
        }
      ]
    }
  ],
  "motions": [
    {
      "id": "motion:notubiz:gemeente:soest:...",
      "name": "M1 Woningbouw Soesterberg",
      "result": "aangenomen",
      "tally": { "in_favour": 20, "against": 11 },
      "votes": [],
      "agenda_item": "agenda_item:notubiz:gemeente:soest:...",
      "attachment_id": "document:notubiz:gemeente:soest:...",
      "download_url": "https://..."
    }
  ],
  "recordings": [
    {
      "id": "recording:notubiz:gemeente:soest:...",
      "media_type": "video",
      "stream_url": "https://...m3u8",
      "duration_seconds": 12304,
      "transcript_kind": "asr",
      "chapters": [
        {
          "title": "1 Opening",
          "start_seconds": 14,
          "end_seconds": 166,
          "agenda_item": "agenda_item:notubiz:gemeente:soest:..."
        }
      ],
      "segments": [
        { "start_seconds": 0, "end_seconds": 119.2, "text": "Goedenavond allemaal…" }
      ]
    }
  ]
}
```

`sourceUrl` is where the entity is published at the source: for a meeting the supplier's portal page, which has documents published after our last import and, during the meeting, the live stream; for a document the supplier's own file, the same address as `original_url`. Notubiz meetings carry it from their next import on; iBabs meetings link to `https://<site>.bestuurlijkeinformatie.nl/Agenda/Index/<id>`. It is absent when the source gives none.

`original_url` is the supplier's own link and for part of iBabs answers `403` for a document we hold. A document that looks like a PDF also carries `downloadUrl`, a path on this API that serves our stored copy; prefer it over `original_url`.

Agenda items differ per source system. Every item has `id`, `title` and
`order`. Notubiz adds `number`, `is_heading` and `classification`; iBabs has no
`number` and adds `description` on some items. `documents` is present only on
items that have documents; `content_type` on such a document is Notubiz only.
Items are a flat list: there are no nested `agenda_items`. On a document's own
detail, `contentType` is present only when the source system states it, which
iBabs does not.

`motions` and `recordings` are present only on a `Meeting`, and only when the
source publishes them. See [voting data](#use-case-voting-data) and
[spoken word](#use-case-spoken-word) below for what to expect from each.

---

## Stored PDF

### `GET /api/entities/{entity_id}/pdf`

Returns our stored copy of a document, the `downloadUrl` a document and an
agenda document carry. Costs 1 unit; see also
[Downloading original files](#downloading-original-files).

**Response headers:**
- `Content-Type` as stored, normally `application/pdf`
- `Accept-Ranges: bytes`; a `Range` request answers `206`
- `ETag` and `Last-Modified` of the stored copy
- `Cache-Control: private, max-age=60`

Send `If-None-Match` or `If-Modified-Since` to revalidate: an unchanged copy
answers `304` without a body. The copy is kept private to the client rather than
shared caches, because a document taken down on request has to stop being
served at once.

**Errors:** `pdf_not_found` (404, the entity has no stored PDF),
`pdf_fetch_failed` (502 or 500, the stored copy could not be read).

---

## PDF page rendering

### `GET /api/entities/{entity_id}/pdf/page/{page_number}`

Optional `scale=2` renders the page at 192 dpi instead of 96, for screens with two or more device pixels per CSS pixel; any other value is a `400`.

Returns a rendered page of a PDF document as a JPEG image. Pages are rendered at 96 DPI and cached permanently.

**Response headers:**
- `Content-Type: image/jpeg`
- `Cache-Control: public, max-age=31536000, immutable`
- `X-Pdf-Page-Count: 12` (total pages in the document)

**Example:**

```bash
curl -o page1.jpg "https://openbesluitvorming.nl/api/entities/document%3Anotubiz%3Agemeente%3Asoest%3A12345/pdf/page/1"
```

---

## Bulk export

The export endpoints are the supported way to harvest or synchronize data in
bulk. Do not use the search endpoints for harvesting.

Synchronization works in two steps:

1. **Initial sync** — page through `/api/export/snapshot` for the current
   state of a source. Remember the `X-Changes-Cursor` header from the *first*
   page.
2. **Stay in sync** — periodically call `/api/export/changes` with that
   cursor. Each response header `X-Next-Cursor` is the cursor for the next
   call. This feed includes late mutations (e.g. a document attached to an old
   meeting), corrections, and deletions — there is no need to re-harvest.

Both endpoints return NDJSON (`application/x-ndjson`): one record per line.
Lines end in `\n` only; no record contains a raw line break. U+0085, U+2028 and
U+2029 inside strings are escaped as `\u0085`, `\u2028` and `\u2029`, so a
splitter that also breaks on those (such as Python's `str.splitlines()`) still
sees one record per line. Splitting on `\n` is the safest choice.

Send `Accept-Encoding: gzip` (`curl --compressed`): the records are repetitive
and shrink to between a fifth and a tenth of their size.

### `GET /api/export/snapshot`

| Parameter | Type | Description |
|-----------|------|-------------|
| `source` | string | Source key (required, see `/api/sources`) |
| `cursor` | string | `X-Next-Cursor` from the previous page |
| `limit` | integer | Records per page (default 500, max 1000) |
| `entity_type` | string | Only these types, comma separated: `Meeting`, `Document`, `Motion`, `Recording`, `Committee`, `Party`, `Person` |
| `payload` | string | `none` leaves `payload` out of every record |

**Response headers:** `X-Next-Cursor`, `X-Has-More`, `X-Changes-Cursor`
(cursor to start the changes feed from; take it from the first page).

### `GET /api/export/changes`

| Parameter | Type | Description |
|-----------|------|-------------|
| `source` | string | Source key (required, see `/api/sources`) |
| `cursor` | string | Position in the change log: the `seq` of the first record to return (inclusive). Omit to start from the beginning. |
| `limit` | integer | Records per page (default 500, max 1000) |
| `since` | string | Only records with a `time` from this moment on: `2026-12-01` or `2026-12-01T08:00:00Z` |
| `op` | string | Only `upsert` or only `delete` records |
| `entity_type` | string | Only these types, as on the snapshot |
| `payload` | string | `none` leaves `payload` out of every record |

**Response headers:** `X-Next-Cursor`, `X-Has-More`, `X-Head-Cursor` (the end of
the feed). An empty body with `X-Has-More: false` means you are caught up;
store the cursor and poll later.

With `since`, `op` or `entity_type` a page looks at up to 5000 records and
returns the ones that match. It can therefore hold fewer records than `limit`,
**or none at all, while `X-Has-More` is `true`**: follow `X-Next-Cursor` until
`X-Has-More` is `false`. What a source removed since 20 December:

```bash
curl --compressed -i "https://openbesluitvorming.nl/api/export/changes?source=texel&since=2026-12-20&op=delete&payload=none"
```

A `503` with code `export_failed` and a `Retry-After` header means object
storage did not hand over that part of the log in time. Nothing is wrong with
your cursor: retry the same request after the advised number of seconds.

### Record format

```json
{
  "seq": 42,
  "op": "upsert",
  "time": "2026-07-10T12:00:00.000Z",
  "entity_id": "document:notubiz:gemeente:soest:12345",
  "entity_type": "Document",
  "source_key": "soest",
  "supplier": "notubiz",
  "commit_id": "commit:document:notubiz:gemeente:soest:12345:abc123def456",
  "content_hash": "sha256:...",
  "schema_version": "v1alpha1",
  "payload": { "type": "Document", "name": "...", "original_url": "...", "derived_content": { "markdown_key": "..." }, "media_urls": [ ... ] }
}
```

- Records are compact by design: full document text is never inlined. Fetch
  markdown via `GET /api/entities/{entity_id}` or the object key in
  `payload.derived_content.markdown_key`.
- `op` is `"upsert"` or `"delete"`. A delete record (tombstone) has no
  `payload`; remove the entity from your copy. Since October 2026 a delete
  record says why in `reason`: `"takedown"` (removed on request, e.g. a
  privacy report), `"removed_at_source"` (an import found the document taken
  off its meeting and the source confirmed it can no longer be downloaded,
  on two imports at least 12 hours apart; `meeting_id` names that meeting) or `"source_purged"` (a whole source was
  withdrawn). Older delete records have no `reason`. A document removed at
  the source can come back as a new `upsert` if the source publishes it
  again.
- The feed is deduplicated on `content_hash`: re-indexing unchanged data adds
  no records, so polling stays cheap.
- `seq` is monotonic per source and never reused or renumbered, also not when
  data is removed (removals are appended as delete records). Cursors are
  stable: the same cursor always resumes at the same position.
- The changes cursor equals `seq`: `X-Next-Cursor` is the `seq` of the last
  record in the response plus one. To resume after any record you processed
  (for example to cap how many records you ingest per run), pass that
  record's `seq + 1` as `cursor`. Passing its `seq` returns that record again.
  This is part of the API contract; a change will be announced here in
  advance.

> **Note:** the export log is populated from ingests going forward. A source's
> history appears in the feed after its next full import; until then the
> snapshot may be empty or partial for that source.

---

## Publishing through an ODS feed

A source system that offers an event feed following ODS Open Raadsinformatie
(event polling 0.0.3: a service document, `/snapshot` and `/feed` with a
cursor) can be followed without a supplier-specific importer. We read the
snapshot once and from then on the feed from the last cursor, nightly and
whenever the source pings us. `Vergadering`, `Agendapunt` and
`Informatieobject` become meetings with their agenda and documents; a
`delete` or `redact` takes the item back out of search and this export, with
`reason: "removed_at_source"` on its delete record. Which feeds we follow is
configured per deployment; ask us to add one.

### `POST /api/ods/ping`

```json
{ "feedUrl": "https://example.org/sync-feed/abc/feed" }
```

The ping carries no data: it says that the feed has something new, and we
read the feed ourselves. `feedUrl` may be the service document, the feed or
the snapshot of a feed we follow. Answers `202` with the source's key, `404
unknown_ods_feed` for any other address. Send it after a change; a missed ping
costs nothing but time, because the nightly run reads from the same cursor.

---

## Catalogue (DCAT)

### `GET /api/dcat`

A machine-readable catalogue of everything on this site, for open data portals
and harvesters such as [data.overheid.nl](https://data.overheid.nl). It
follows DCAT-AP-DONL, the application profile data.overheid.nl uses, and
already carries what DCAT-AP-NL 3.0 asks for.

The catalogue (`dcat:Catalog`) holds **one dataset per source** in
`/api/sources?implemented=true`. Each dataset has:

| Property | Value |
|----------|-------|
| `dct:identifier` | `https://openbesluitvorming.nl/api/dcat#{source key}`, also the dataset's IRI |
| `dct:title`, `dct:description` | In Dutch |
| `dct:publisher`, `dct:creator` | The organization's [TOOI](https://standaarden.overheid.nl/tooi) URI: `…/tooi/id/gemeente/gm0392` (the CBS code), `…/tooi/id/provincie/pv27`, `…/tooi/id/waterschap/ws0155` (the waterschapscode, which is not the CBS `WSnn` code). Amsterdam's stadsdelen are published by the gemeente Amsterdam |
| `dct:modified` | When the source's change feed last grew; before its first export, when anything was last indexed for it. Absent when neither is known |
| `dct:temporal` | A `dct:PeriodOfTime` from the oldest to the newest meeting or document date that is not in the future |
| `dct:license` | `http://creativecommons.org/publicdomain/zero/1.0/deed.nl`, with `dct:rights` explaining what it covers |
| `dcat:theme` | `Bestuur` (TaxonomieBeleidsagenda) and the EU data theme `GOVE` |
| `dct:language` | Dutch (`…/language/NLD`) |
| `dcat:landingPage` | The search page filtered on the organization |

and three distributions:

| Distribution | `dcat:accessURL` |
|--------------|------------------|
| Bulk export | `/api/export/snapshot?source={key}` (also `dcat:downloadURL`) |
| Change feed | `/api/export/changes?source={key}` (also `dcat:downloadURL`) |
| Search API | `/api/search?organization={key}`, with `dcat:accessService` naming the API |

**Serialisations.** JSON-LD by default. Ask for another with `format`, or with
an `Accept` header when `format` is absent:

| `format` | `Accept` | Content type |
|----------|----------|--------------|
| `jsonld` (default) | `application/ld+json` | `application/ld+json` |
| `turtle` | `text/turtle` | `text/turtle` |
| `rdfxml` | `application/rdf+xml` | `application/rdf+xml` |

An unknown `format` is a 400 `unknown_dcat_format`; an `Accept` header that
names none of these gets JSON-LD.

**Example** (one dataset, abridged):

```json
{
  "@id": "https://openbesluitvorming.nl/api/dcat#haarlem",
  "@type": ["dcat:Dataset"],
  "dct:title": { "@value": "Besluitvorming Gemeente Haarlem", "@language": "nl" },
  "dct:publisher": { "@id": "https://identifier.overheid.nl/tooi/id/gemeente/gm0392" },
  "dct:modified": { "@value": "2026-11-23T02:10:41.000Z", "@type": "xsd:dateTime" },
  "dct:temporal": { "@id": "https://openbesluitvorming.nl/api/dcat#haarlem-period" },
  "dct:license": { "@id": "http://creativecommons.org/publicdomain/zero/1.0/deed.nl" },
  "dcat:distribution": [
    { "@id": "https://openbesluitvorming.nl/api/dcat#haarlem-snapshot" },
    { "@id": "https://openbesluitvorming.nl/api/dcat#haarlem-changes" },
    { "@id": "https://openbesluitvorming.nl/api/dcat#haarlem-search" }
  ]
}
```

Cached for 10 minutes. The dates lag by at most that, and the start of each
period by at most a day.

---

## Typical workflow

1. Search with `/api/search` to find relevant documents
2. Take the `entityId` from a result
3. Call `/api/entities/{entityId}` to retrieve the full text or meeting agenda
4. Use `meetingId` on a document to navigate to the parent meeting
5. Use `/api/entities/{entityId}/pdf/page/{n}` to render PDF pages

---

## Use case: voting data

Moties and amendementen are published as `Motion` entities. Where the council
uses a digital voting module, each one carries the vote of every individual
member, with their party.

### Find motions

```bash
curl "https://openbesluitvorming.nl/api/search?query=woningbouw&entityType=Motion&limit=10"
```

Add `organization=<source key>` to scope to one municipality. Note that a
search **requires a `query` or an `organization`**: without both the API
answers `400` with `missing_query`.

### Fetch one motion

```bash
curl "https://openbesluitvorming.nl/api/entities/motion%3Aibabs%3Agemeente%3Ahouten%3A493049d8-2b51-4a8f-a885-bcd48efc1a2f"
```

The response carries a `motion` object:

```json
{
  "entityId": "motion:ibabs:gemeente:houten:...",
  "entityType": "Motion",
  "entityTypeLabel": "Motie",
  "motion": {
    "name": "045-2022 M Essenkade verhogen duurzaamheid",
    "motion_type": "Moties",
    "status": "Motie aangenomen",
    "result": "aangenomen",
    "tally": { "in_favour": 20, "against": 11 },
    "votes": [
      {
        "option": "tegen",
        "voter": "person:ibabs:gemeente:houten:4fe947d1-...",
        "voter_name": "Kasius, S.",
        "group": "party:ibabs:gemeente:houten:a93295fa-...",
        "group_name": "Partij ITH"
      }
    ]
  },
  "meetingId": "meeting:ibabs:gemeente:houten:..."
}
```

`result` is normalised to `aangenomen`, `verworpen`, `ingetrokken`,
`aangehouden` or `overig`; `status` keeps the supplier's own wording. `overig`
also covers a status that describes the follow-up rather than the vote
("Afgehandeld", "In behandeling") and a tie. A motion with `tally` and no
`result` is usually one whose source left the status field empty: the vote
is there, the outcome was not written down.

`result_contradicts_tally: true` is present when `tally` has a strict majority
opposite to `result`: adopted with more votes against, or rejected with more
votes in favour. `status` and `result` stay exactly as the source has them; we
do not guess which of the two is wrong. In the cases checked against the
council's own besluitenlijst the votes were right and the status was not: some
griffies register each beslispunt of a motion as its own entry with its own
vote, and give every entry the status of the motion as a whole. A tie, and an
outcome other than `aangenomen` or `verworpen`, are never flagged. The flag is
computed when the motion is served, so it is on the entity detail and on the
motions of a meeting, not in the export feed.

### The text of a motion

A motion is a registry entry, not a file: its text lives in an attached
document. Both routes to it are in the response.

- Fetching **one motion** gives you `pdfUrl` and `downloadUrl` directly, and
  `pdfEntityId` — the document id to pass to
  [`/pdf/page/{n}`](#pdf-page-rendering) if you want rendered pages.
- The **`motions[]` array on a meeting** gives each entry an `attachment_id`
  and, where it resolves, a `download_url`.

Around 40% of motions have no attachment at all; those carry the outcome and
the votes but no text.

### Bulk: every motion of a source

For analysis, use the export feed rather than paging search:

```bash
curl "https://openbesluitvorming.nl/api/export/snapshot?source=houten&entity_type=Motion&limit=200"
```

Each line is a record whose `payload` holds the same fields as above. Follow
`x-next-cursor` until `x-has-more` is `false`, then switch to
`/api/export/changes` with `x-changes-cursor` to stay in sync.

### What to expect

Measured across all 153 iBabs sitenames (2026-07-31), and against the first
imported sources:

- **67 of 142 municipalities publish per-member votes.** The rest publish the
  motion and its outcome but no breakdown.
- Within those, roughly **62% of motions in the vote-era carry vote records** —
  a withdrawn motion never reaches a vote, and unanimous ones are not always
  recorded. Of 200 Houten motions sampled from the live feed: 127 had a
  `result`, 116 had `votes`, 130 linked to a meeting.
- Coverage starts when the municipality adopted the module, between 2017 and
  2026 — check the oldest motion with `votes` per source rather than assuming.

### Limitations worth designing around

- **`option` is only `voor` or `tegen`.** Abstentions and absences are
  indistinguishable: a member who did not vote is simply absent from the array.
  Meeting attendee lists are empty in the public supplier API, so turnout
  cannot be reconstructed.
- **Use `votes[].group_name` for party, not `parties`.** The `parties` field is
  derived from the proposer strings and is empty for many sources; the vote
  records always carry the fractie.
- **Identifiers are per-municipality.** `person:` and `party:` ids are stable
  within a source but there is no national register link, and party names vary
  in spelling (`CDA`, `Fractie CDA`, `raadsleden cda`). Roughly 42% of distinct
  party names map to a national party; the remainder are local lists.
- **Notubiz votes carry no name or party yet.** Where a Notubiz organisation
  votes digitally (Provinciale Staten of Overijssel, Zuid-Holland and Fryslân
  since 2023), a motion carries `votes` and `tally` from the vote in its
  meeting, matched on the motion number. Each vote has `option` and a `voter`
  id per council membership (`person:notubiz:...:role-<id>`), stable across
  motions within a term, but no `voter_name`, `group` or `group_name`: Notubiz
  only resolves memberships with an authenticated call. When the registry
  leaves the outcome empty, `result` comes from the vote. Other Notubiz
  sources have only the outcome and the submitting parties; a few publish a
  vote breakdown as free text in `vote_summary`, stored verbatim.
- **Not every motion links to a meeting.** `meetingId` is absent when the
  reference could not be resolved; `motion.agenda_item_hint` then holds the
  supplier's raw text.

## Use case: spoken word

Meetings are also published as `Recording` entities: the video or audio
registration, a chapter per agenda item, and — where the supplier runs speech
recognition — a transcript. This is what makes a debate searchable on what was
actually said rather than only on what was written down afterwards.

### Search what was said

```bash
curl "https://openbesluitvorming.nl/api/search?query=stikstof&entityType=Recording&limit=10"
```

Hits come back as the **meeting**, not the recording, with the spoken fragment
as `summary`:

```json
{
  "entityId": "meeting:notubiz:gemeente:putten:1423776",
  "entityType": "Meeting",
  "organization": "Putten",
  "date": "25 juni 2026",
  "summary": "… voor ons als SGP is daarbij het stikstof plan van de voet",
  "summarySource": "transcript",
  "transcriptKind": "asr",
  "recordingId": "recording:notubiz:gemeente:putten:...",
  "startSeconds": 3602.1,
  "endSeconds": 3721.8
}
```

`summaryHtml` carries the same fragment with the matched term wrapped in
`<b>`, for highlighting.

`startSeconds` and `endSeconds` are the transcript segment that holds the
matched words: seek `stream_url` of that recording to `startSeconds`. They are
given for the first 24 such results of a page, and left out when the match is in
a chapter title or a speaker's name, or when the transcript could not be read in
time. `recordings[].segments` on the meeting then has the same times.

### Fetch a meeting's recordings

```bash
curl "https://openbesluitvorming.nl/api/entities/meeting%3Anotubiz%3Agemeente%3Amidden-groningen%3A1270344"
```

`recordings[]` holds, per registration:

| Field | Meaning |
|-------|---------|
| `media_type` | `video` or `audio` |
| `stream_url` | The seekable stream (HLS). Without it a player can only start at zero. |
| `player_url` | The supplier's own player page |
| `duration_seconds` | Length of the registration |
| `transcript_kind` | `asr` where the transcript is machine-generated |
| `chapters[]` | `title`, `start_seconds`, `end_seconds`, `agenda_item` — the timeline that ties the video to the agenda |
| `segments[]` | `start_seconds`, `end_seconds`, `text` — the transcript itself |

The media bytes are never stored or proxied: a two-day council meeting is
~10 GB. `stream_url` and `player_url` point at the supplier.

### What to expect

Measured against the live index (2026-08-10), sampling 400 of 3,781 recordings:

- **3,781 recordings across 112 sources.** Concentrated: Haarlem alone has 226.
- **~88% carry a transcript** (`transcript_kind: asr`), **~94% carry chapters**.
- **97% is video**, the rest audio-only.
- Transcripts are speech recognition, not minutes: no punctuation you can rely
  on, names are often mangled, and there is **no speaker attribution** —
  `speakers[]` was empty in all 400 sampled. Treat a segment as "this was said
  in this meeting at this moment", not as a quote attributable to a named
  member.
- The transcript is not in the search payload — it is ~30 KB per meeting — so
  only `/api/entities/{id}` returns `segments`, never `/api/search`.

## Schemas

Canonical entity schemas are published as JSON Schema documents:

| Schema | Description |
|--------|-------------|
| [meeting.schema.json](/schemas/meeting.schema.json) | Council or committee meeting |
| [document.schema.json](/schemas/document.schema.json) | Attached document or media object |
| [committee.schema.json](/schemas/committee.schema.json) | Committee or organisation |
| [motion.schema.json](/schemas/motion.schema.json) | Motie/amendement with outcome and vote breakdown |
| [recording.schema.json](/schemas/recording.schema.json) | Video/audio registration with chapters and transcript |
| [vote.schema.json](/schemas/vote.schema.json) | Vote record (shape reused inside `Motion.votes`) |
| [entity-commit.schema.json](/schemas/entity-commit.schema.json) | CloudEvents envelope |

These describe the `payload` of the [bulk export](#bulk-export) records (snake case, such as `start_date` and `last_discussed_at`). The answers of `/api/entities/{id}` are shaped differently (camel case, such as `sortDate` and `downloadUrl`) and are described by the examples under [Entity detail](#entity-detail); there is no JSON Schema for them yet.
