import { getEntityContent, parentMeetingId, searchMeetings } from "../web/search_api.ts";
import { setTakenDownIdsForTest } from "../web/taken_down.ts";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(message);
  }
}

/** Run a test against the v3 projection.
 *
 * The date pushdown is mapping-dependent: v2 stores start_date as a dynamic
 * string, where Quickwit rejects both the sort and the range instead of
 * ignoring them (the 2026-08-08 search outage). These tests describe v3
 * behaviour, so they have to say so.
 */
async function withV3Projection(fn: () => Promise<void> | void): Promise<void> {
  const original = Deno.env.get("WOOZI_PROJECTION_VERSION");
  Deno.env.set("WOOZI_PROJECTION_VERSION", "search-v3-meeting-date");
  try {
    await fn();
  } finally {
    if (original === undefined) {
      Deno.env.delete("WOOZI_PROJECTION_VERSION");
    } else {
      Deno.env.set("WOOZI_PROJECTION_VERSION", original);
    }
  }
}

/** Answers the rows-per-result sample, which goes to Quickwit's
 * Elasticsearch-compatible endpoint, from the rows a stub already serves. */
function sampleResponse(hits: unknown[]): Response {
  return new Response(JSON.stringify({ hits: { hits: hits.map((_source) => ({ _source })) } }), {
    headers: { "content-type": "application/json" },
  });
}

Deno.test("searchMeetings dedupes to the latest hit and keeps the newest snippet", async () => {
  const originalFetch = globalThis.fetch;

  globalThis.fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (!url.includes("/api/v1/woozi-events/search")) {
      throw new Error(`Unexpected URL ${url}`);
    }

    const body = JSON.parse(String((init as { body?: string } | undefined)?.body ?? "{}"));
    // Over-fetch on purpose: several index rows collapse into one result, so
    // asking for exactly one page's worth returned a third of it (#193).
    assert(body.max_hits >= 25, "search should over-fetch to fill a page after grouping");
    assert(body.count_all === false, "public search should skip full Quickwit hit counting");

    return new Response(
      JSON.stringify({
        num_hits: 3,
        hits: [
          {
            time: "2026-03-31T10:00:00Z",
            entity_id: "document:notubiz:gemeente:haarlem:42",
            entity_type: "Document",
            name: "Grondprijsbrief 2025",
            start_date: "2025-01-14T17:00:00Z",
            source_key: "haarlem",
            content: "Oudere versie zonder voorkeursnippet.",
          },
          {
            time: "2026-03-31T11:00:00Z",
            entity_id: "document:notubiz:gemeente:haarlem:42",
            entity_type: "Document",
            name: "Grondprijsbrief 2025",
            start_date: "2025-01-14T17:00:00Z",
            source_key: "haarlem",
            content: "Nieuwere versie met sterkere inhoud.",
            payload: {
              original_url: "https://example.test/original.pdf",
            },
          },
          {
            time: "2026-03-31T09:00:00Z",
            entity_id: "meeting:notubiz:gemeente:haarlem:7",
            entity_type: "Meeting",
            name: "Raadsvergadering",
            start_date: "2025-01-10T17:00:00Z",
            source_key: "haarlem",
            content: "Agenda en besluiten.",
          },
        ],
        snippets: [
          { content: ["oudere <b>raad</b> snippet"] },
          { content: ["nieuwste <b>raad</b> snippet"] },
          { content: ["meeting <b>raad</b> snippet"] },
        ],
      }),
      {
        headers: { "content-type": "application/json" },
      },
    );
  };

  try {
    const response = await searchMeetings({ query: "raad", organization: "haarlem" });
    const results = response.results;

    assert(results.length === 2, "duplicate entity ids should collapse to one result");
    // Three index rows, two results. totalCount used to forward Quickwit's raw
    // row count, which is why it read 9,933 for a few thousand documents and
    // moved between calls (#195). Having scanned the whole match set, the
    // count is now simply exact -- and says so.
    assert(response.totalCount === 2, "the count should describe results, not index rows");
    assert(
      response.totalIsApproximate === false,
      "a fully scanned result set gives an exact count",
    );
    assert(
      results[0].entityId === "document:notubiz:gemeente:haarlem:42",
      "newest document hit should be kept after dedupe",
    );
    assert(
      results[0].summaryHtml?.includes("nieuwste <b>raad</b> snippet"),
      "deduped result should keep the newest snippet, not the older one",
    );
    assert(
      results[0].downloadUrl === "https://example.test/original.pdf",
      "deduped result should keep the newest payload metadata",
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

Deno.test("searchMeetings groups page hits back to one document result with matched page", async () => {
  const originalFetch = globalThis.fetch;

  globalThis.fetch = async (_input, init) => {
    const body = JSON.parse(String((init as { body?: string } | undefined)?.body ?? "{}"));
    assert(
      String(body.query).includes("DocumentPage"),
      "document queries with text should include page chunk records",
    );

    return new Response(
      JSON.stringify({
        num_hits: 2,
        hits: [
          {
            time: "2026-03-31T11:00:00Z",
            entity_id: "document:notubiz:gemeente:haarlem:42#page=84",
            parent_entity_id: "document:notubiz:gemeente:haarlem:42",
            page_number: 84,
            entity_type: "DocumentPage",
            name: "Grondprijsbrief 2025",
            start_date: "2025-01-14T17:00:00Z",
            source_key: "haarlem",
            content: "Pagina 84 inhoud",
            payload: {
              original_url: "https://example.test/original.pdf",
            },
          },
          {
            time: "2026-03-31T11:00:00Z",
            entity_id: "document:notubiz:gemeente:haarlem:42#page=85",
            parent_entity_id: "document:notubiz:gemeente:haarlem:42",
            page_number: 85,
            entity_type: "DocumentPage",
            name: "Grondprijsbrief 2025",
            start_date: "2025-01-14T17:00:00Z",
            source_key: "haarlem",
            content: "Pagina 85 inhoud",
          },
        ],
        snippets: [
          { content: ["beste <b>raad</b> snippet"] },
          { content: ["zwakkere <b>raad</b> snippet"] },
        ],
      }),
      {
        headers: { "content-type": "application/json" },
      },
    );
  };

  try {
    const response = await searchMeetings({ query: "raad", entityType: "Document" });
    assert(
      response.results.length === 1,
      "page hits for the same document should group to one result",
    );
    assert(
      response.results[0].entityId === "document:notubiz:gemeente:haarlem:42",
      "grouped result should point at the parent document id",
    );
    assert(
      response.results[0].matchedPage === 84,
      "best matching page should be preserved for viewer navigation",
    );
    assert(
      response.results[0].summaryHtml?.includes("beste <b>raad</b> snippet"),
      "grouped result should keep the best snippet from the chosen page hit",
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

Deno.test("searchMeetings strips markdown syntax from result snippets", async () => {
  const originalFetch = globalThis.fetch;

  globalThis.fetch = async () =>
    new Response(
      JSON.stringify({
        num_hits: 1,
        hits: [
          {
            time: "2026-03-31T10:00:00Z",
            entity_id: "document:notubiz:gemeente:westervoort:42",
            entity_type: "Document",
            name: "Bijlage",
            start_date: "2026-06-22T17:00:00Z",
            source_key: "westervoort",
            content: "**Algemene regels** en **anti** worteldoek",
          },
        ],
        snippets: [
          {
            content: ["**Algemene regels** **85** Artikel 12 **<b>anti</b>** worteldoek `code`"],
          },
        ],
      }),
      {
        headers: { "content-type": "application/json" },
      },
    );

  try {
    const response = await searchMeetings({ query: "anti" });
    assert(
      response.results[0].summaryHtml ===
        "Algemene regels 85 Artikel 12 <b>anti</b> worteldoek code",
      "snippet preview should strip markdown markers while preserving highlights",
    );
    assert(
      response.results[0].summary === "Algemene regels 85 Artikel 12 anti worteldoek code",
      "plain summary should also be free of markdown markers",
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

Deno.test("searchMeetings avoids phrase queries for multi-word input", async () => {
  const originalFetch = globalThis.fetch;

  globalThis.fetch = async (_input, init) => {
    const body = JSON.parse(String((init as { body?: string } | undefined)?.body ?? "{}"));
    const query = String(body.query ?? "");
    // The tokens used to be quoted individually. That still split the words,
    // but each quoted token was its own one-term phrase, and the moment
    // punctuation split a token further it became a real phrase query against
    // a field without positions -- a 500 on input as ordinary as `14:30`
    // (#197). Bare terms carry the same meaning without that edge.
    assert(
      query.includes("(test AND query)"),
      "multi-word queries should be split into bare token clauses",
    );
    assert(
      !query.includes('"test query"') && !query.includes('"test"'),
      "no part of user input should reach the query in quotes",
    );

    return new Response(
      JSON.stringify({
        num_hits: 0,
        hits: [],
      }),
      {
        headers: { "content-type": "application/json" },
      },
    );
  };

  try {
    await searchMeetings({ query: "test query" });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

Deno.test("searchMeetings supports offset paging and signals more results approximately", async () => {
  const originalFetch = globalThis.fetch;

  globalThis.fetch = async (_input, init) => {
    const body = JSON.parse(String((init as { body?: string } | undefined)?.body ?? "{}"));
    assert(body.max_hits >= 49, "search should fetch enough hits to cover the requested page");

    const hits = Array.from({ length: 30 }, (_, index) => ({
      time: `2026-03-31T${String(index).padStart(2, "0")}:00:00Z`,
      entity_id: `meeting:notubiz:gemeente:haarlem:${index}`,
      entity_type: "Meeting",
      name: `Vergadering ${index}`,
      start_date: `2025-01-${String((index % 28) + 1).padStart(2, "0")}T17:00:00Z`,
      source_key: "haarlem",
      content: `Agenda ${index}`,
    }));

    return new Response(
      JSON.stringify({
        num_hits: 30,
        hits,
      }),
      {
        headers: { "content-type": "application/json" },
      },
    );
  };

  try {
    const response = await searchMeetings({
      query: "vergadering",
      organization: "haarlem",
      offset: 24,
      limit: 24,
    });

    assert(response.results.length === 6, "second page should contain remaining results");
    assert(response.hasMore === false, "paging should stop when the fetched page is exhausted");
    assert(response.totalCount === 30, "total count should be forwarded");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

Deno.test("searchMeetings does not advertise more pages for empty grouped windows", async () => {
  const originalFetch = globalThis.fetch;

  globalThis.fetch = async (_input, init) => {
    const body = JSON.parse(String((init as { body?: string } | undefined)?.body ?? "{}"));
    const maxHits = Number(body.max_hits ?? 0);

    const hits = Array.from({ length: maxHits }, (_, index) => ({
      time: `2026-03-31T${String(index % 24).padStart(2, "0")}:00:00Z`,
      entity_id: "document:notubiz:gemeente:haarlem:duplicate",
      entity_type: "Document",
      name: `Duplicate document ${index}`,
      start_date: "2025-01-14T17:00:00Z",
      source_key: "haarlem",
      content: `Duplicate content ${index}`,
    }));

    return new Response(
      JSON.stringify({
        num_hits: 10_000,
        hits,
      }),
      {
        headers: { "content-type": "application/json" },
      },
    );
  };

  try {
    const response = await searchMeetings({
      query: "honden",
      offset: 24,
      limit: 24,
    });

    assert(response.results.length === 0, "grouped offset window should be empty");
    assert(response.hasMore === false, "empty grouped windows should stop pagination");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

/** A window that collapses to almost nothing must be followed by another.
 *
 * This test used to assert the opposite -- exactly one request, no follow-ups
 * -- which is precisely the behaviour that made a request for 24 results
 * return 13 and made paging past them impossible (#193). Stopping after one
 * window is cheap and wrong.
 *
 * What still has to hold is that it terminates: once the index runs out, the
 * loop stops rather than asking again forever. The stub serves slices of a
 * fixed pool the way Quickwit does, so "fewer rows than asked for" keeps its
 * real meaning of "there are no more".
 */
Deno.test("a window that groups down to one result is followed by another", async () => {
  const originalFetch = globalThis.fetch;
  const requests: Array<{ maxHits: number; startOffset: number }> = [];
  const POOL_ROWS = 1200;

  globalThis.fetch = async (_input, init) => {
    const body = JSON.parse(String((init as { body?: string } | undefined)?.body ?? "{}"));
    const startOffset = Number(body.start_offset ?? 0);
    const maxHits = Number(body.max_hits);
    requests.push({ maxHits, startOffset });

    // Every row belongs to the same entity, so any window collapses to one
    // result no matter how much of it is read.
    const count = Math.max(0, Math.min(maxHits, POOL_ROWS - startOffset));
    const hits = Array.from({ length: count }, (_, index) => ({
      time: `2026-03-31T${String(index % 24).padStart(2, "0")}:00:00Z`,
      entity_id: "meeting:notubiz:gemeente:haarlem:duplicate",
      entity_type: "Meeting",
      name: "Vergadering duplicate",
      start_date: "2025-01-14T17:00:00Z",
      source_key: "haarlem",
      content: "Agenda duplicate",
    }));

    return new Response(JSON.stringify({ num_hits: POOL_ROWS, hits }), {
      headers: { "content-type": "application/json" },
    });
  };

  try {
    const response = await searchMeetings({
      query: "vergadering",
      organization: "haarlem",
      offset: 0,
      limit: 24,
    });

    assert(requests.length > 1, "a collapsed window should be followed by another request");
    assert(requests.length <= 8, `the scan must terminate, made ${requests.length} requests`);
    assert(requests[1].startOffset === requests[0].maxHits, "the next request continues after it");
    assert(response.results.length === 1, "the duplicate rows are still one result");
    assert(response.hasMore === false, "with the index exhausted there is no next page");
    assert(response.totalCount === 1, "one entity is one result, whatever it costs in rows");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

Deno.test("searchMeetings caps broad document scans after grouping", async () => {
  const originalFetch = globalThis.fetch;
  const startOffsets: number[] = [];

  globalThis.fetch = async (_input, init) => {
    const body = JSON.parse(String((init as { body?: string } | undefined)?.body ?? "{}"));
    const startOffset = Number(body.start_offset ?? 0);
    const maxHits = Number(body.max_hits ?? 0);
    startOffsets.push(startOffset);

    const hits = Array.from({ length: maxHits }, (_, index) => ({
      time: `2026-03-31T${String(index % 24).padStart(2, "0")}:00:00Z`,
      entity_id: "document:notubiz:gemeente:haarlem:duplicate",
      entity_type: "Document",
      name: `Document duplicate ${startOffset + index}`,
      start_date: "2025-01-14T17:00:00Z",
      source_key: "haarlem",
      content: `Document duplicate ${startOffset + index}`,
    }));

    return new Response(
      JSON.stringify({
        num_hits: 10_000,
        hits,
      }),
      {
        headers: { "content-type": "application/json" },
      },
    );
  };

  try {
    const response = await searchMeetings({
      organization: "haarlem",
      entityType: "Document",
      offset: 0,
      limit: 24,
    });

    assert(response.results.length === 1, "duplicate documents should still collapse");
    // The budget ran out, and every page is read from the top with the same
    // budget, so no offset reaches past what this scan collected: advertising
    // a next page here sent clients to an empty one (#405). The answer says
    // how far paging reaches instead.
    assert(response.hasMore === false, "a capped scan has no page beyond its reach");
    assert(response.totalIsApproximate === true, "the total is an estimate past the budget");
    assert(response.reachableCount === 1, "paging reaches exactly what the scan collected");
    // Every window is read from the top (#312), so the scan has to be bounded
    // by a row budget rather than by the page size.
    const rowsRead = startOffsets.length > 0 ? Math.max(...startOffsets) : 0;
    assert(
      startOffsets.length <= 20 && rowsRead < 6000,
      `a scan of nothing but duplicates must stop at the row budget, made ${startOffsets.length} requests`,
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

Deno.test("searchMeetings does not scan Quickwit for type-only filters", async () => {
  const originalFetch = globalThis.fetch;
  let fetched = false;

  globalThis.fetch = async () => {
    fetched = true;
    throw new Error("Quickwit should not be queried for type-only searches");
  };

  try {
    const response = await searchMeetings({
      entityType: "Document",
      offset: 0,
      limit: 24,
    });

    assert(fetched === false, "type-only searches should return without a Quickwit request");
    assert(response.results.length === 0, "type-only searches should return no results");
    assert(response.hasMore === false, "type-only searches should not advertise more results");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

Deno.test("searchMeetings skips snippets for short queries", async () => {
  const originalFetch = globalThis.fetch;

  globalThis.fetch = async (_input, init) => {
    const body = JSON.parse(String((init as { body?: string } | undefined)?.body ?? "{}"));
    assert(
      body.snippet_fields === undefined,
      "short queries should skip snippet generation to reduce search cost",
    );

    return new Response(
      JSON.stringify({
        num_hits: 0,
        hits: [],
      }),
      {
        headers: { "content-type": "application/json" },
      },
    );
  };

  try {
    await searchMeetings({ query: "de" });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

/** Two commits of one document arrive; the detail view must render the newer.
 *
 * This test used to put the markdown inline in the indexed payload as
 * `md_text`. That contract is gone: the search payload is compacted and the
 * text now lives in object storage under `derived_content.markdown_key`, which
 * getEntityContent reads back. The assertion that matters -- newest hit wins,
 * and its metadata is what the detail view uses -- is unchanged; only the way
 * the markdown reaches it is. The S3 read goes through globalThis.fetch, so
 * the same stub covers both hops and the test stays hermetic. */
Deno.test("getEntityContent prefers stored markdown from the newest hit", async () => {
  const originalFetch = globalThis.fetch;
  const newestKey = "documents/notubiz/gemeente/haarlem/42/newest.pdf.pymupdf-v1.md";
  const olderKey = "documents/notubiz/gemeente/haarlem/42/older.pdf.pymupdf-v1.md";

  globalThis.fetch = async (input) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;

    if (url.includes(newestKey)) {
      return new Response("## Nieuwe markdown");
    }
    if (url.includes(olderKey)) {
      return new Response("oude markdown");
    }
    if (!url.includes("/api/v1/woozi-events/search")) {
      throw new Error(`Unexpected URL ${url}`);
    }

    return new Response(
      JSON.stringify({
        num_hits: 2,
        hits: [
          {
            time: "2026-03-31T10:00:00Z",
            entity_id: "document:notubiz:gemeente:haarlem:42",
            entity_type: "Document",
            payload: {
              derived_content: { markdown_key: olderKey },
              original_url: "https://example.test/older.pdf",
            },
          },
          {
            time: "2026-03-31T11:00:00Z",
            entity_id: "document:notubiz:gemeente:haarlem:42",
            entity_type: "Document",
            payload: {
              derived_content: { markdown_key: newestKey },
              original_url: "https://example.test/original.pdf",
            },
          },
        ],
      }),
      {
        headers: { "content-type": "application/json" },
      },
    );
  };

  try {
    const content = await getEntityContent("document:notubiz:gemeente:haarlem:42");

    assert(content?.markdownText === "## Nieuwe markdown", "newest hit should win");
    assert(
      content?.downloadUrl === "https://example.test/original.pdf",
      "detail view should use newest payload metadata",
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

Deno.test("startDateRangeClause bounds the range on whole days", async () => {
  await withV3Projection(async () => {
    const { startDateRangeClause } = await import("../web/search_api.ts");

    assert(
      startDateRangeClause("2024-01-15", "2024-03-02") ===
        "start_date:[2024-01-15T00:00:00Z TO 2024-03-02T23:59:59Z]",
      "both bounds are inclusive, and 'to' covers the whole day",
    );
    assert(
      startDateRangeClause("2026-01-01", "") === "start_date:[2026-01-01T00:00:00Z TO *]",
      "open-ended 'to' still pushes down",
    );
    assert(
      startDateRangeClause("", "2026-01-01") === "start_date:[* TO 2026-01-01T23:59:59Z]",
      "'to' alone still pushes down",
    );
    assert(startDateRangeClause("", "") === null, "no bounds means no clause");
    assert(startDateRangeClause("geen-datum", "") === null, "garbage input is rejected");
  });
});

Deno.test("date-filtered search pushes a start_date range down for every type", async () => {
  await withV3Projection(async () => {
    // Regression guard for #184's sibling bug. The date filter used to enumerate
    // document_month terms, which only Documents carry, so meetings and motions
    // had to be exempted and never showed up in a date-filtered search at all.
    // Measured in production 2026-07-31 on dateFrom=2026-01-01: 40 of the first
    // 40 hits were meetings dated 2018-2019 and zero rows were returned, which
    // reads to a user as "nothing exists after 2020".
    const originalFetch = globalThis.fetch;
    const capturedQueries: string[] = [];

    globalThis.fetch = async (input, init) => {
      const body = JSON.parse(String((init as { body?: string } | undefined)?.body ?? "{}"));
      capturedQueries.push(String(body.query ?? ""));
      return new Response(JSON.stringify({ num_hits: 0, hits: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    try {
      for (const entityType of ["", "Meeting", "Motion", "Document"]) {
        await searchMeetings({
          query: "begroting",
          entityType,
          dateFrom: "2026-01-01",
          dateTo: "2026-03-31",
          offset: 0,
          limit: 24,
        });
      }
    } finally {
      globalThis.fetch = originalFetch;
    }

    assert(
      capturedQueries.length === 4,
      `expected one query per type, got ${capturedQueries.length}`,
    );
    for (const query of capturedQueries) {
      assert(
        query.includes("start_date:[2026-01-01T00:00:00Z TO 2026-03-31T23:59:59Z]"),
        `every type must push the date range down, got: ${query}`,
      );
      assert(!query.includes("document_month"), `month enumeration is gone, got: ${query}`);
    }
  });
});

Deno.test("search asks Quickwit to order by meeting date, not ingest time", async () => {
  await withV3Projection(async () => {
    // #184. The index's timestamp_field is `time` (the ingest time), so an
    // unsorted request returns whatever was written last and the app-side sort
    // could only reorder that already-wrong window. Sorting has to be pushed
    // down for the window itself to hold the newest meetings.
    //
    // Direction is inverted in Quickwit 0.8.1: bare = descending, `-` = ascending.
    const originalFetch = globalThis.fetch;
    const captured: Array<string | undefined> = [];

    globalThis.fetch = async (input, init) => {
      const body = JSON.parse(String((init as { body?: string } | undefined)?.body ?? "{}"));
      captured.push(body.sort_by);
      return new Response(JSON.stringify({ num_hits: 0, hits: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    try {
      for (const sort of ["date_desc", "date_asc", "title_asc", ""]) {
        await searchMeetings({ query: "begroting", sort, offset: 0, limit: 24 });
      }
    } finally {
      globalThis.fetch = originalFetch;
    }

    assert(captured[0] === "start_date", `date_desc should sort newest first, got ${captured[0]}`);
    assert(captured[1] === "-start_date", `date_asc should sort oldest first, got ${captured[1]}`);
    assert(captured[2] === undefined, "title sort has no fast field and stays app-side");
    assert(captured[3] === "start_date", `default sort is newest first, got ${captured[3]}`);
  });
});

Deno.test("a motion detail carries its outcome and inherits its attachment's file", async () => {
  // A motion entity has no content of its own: the words people came to read
  // sit in the PDF hanging off it. Without resolving that, the reader showed
  // "geen documenttekst beschikbaar" while the text was one hop away.
  //
  // markdownText itself comes from object storage, so what is asserted here is
  // the plumbing this change added — that the attachment is fetched and its
  // content fields are spread onto the motion. The markdown rides the very
  // same object.
  const originalFetch = globalThis.fetch;
  const motionId = "motion:ibabs:gemeente:culemborg:m11";
  const attachmentId = "document:ibabs:gemeente:culemborg:pdf1";
  const queried: string[] = [];

  // Quickwit takes the query in the POST body, not the URL.
  globalThis.fetch = (_input, init) => {
    const body = typeof init?.body === "string" ? init.body : "";
    queried.push(body);
    const hit = body.includes(attachmentId)
      ? {
          time: "2026-03-31T10:00:00Z",
          entity_id: attachmentId,
          entity_type: "Document",
          name: "Motie M11",
          payload: { original_url: "https://example.test/motie-m11.pdf" },
        }
      : {
          time: "2026-03-31T10:00:00Z",
          entity_id: motionId,
          entity_type: "Motion",
          name: "7.2 Motie M11 Motie VVD CDA Pavijen Vijf Vrij",
          payload: {
            result: "verworpen",
            status: "Moties verworpen",
            tally: { in_favour: 7, against: 14 },
            votes: [{ option: "tegen", group_name: "GroenLinks", voter_name: "Jansen" }],
            attachment: [attachmentId],
            meeting: "meeting:ibabs:gemeente:culemborg:m1",
          },
        };

    return Promise.resolve(
      new Response(JSON.stringify({ num_hits: 1, hits: [hit] }), {
        headers: { "content-type": "application/json" },
      }),
    );
  };

  try {
    const content = await getEntityContent(motionId);

    assert(content?.entityType === "Motion", "the entity type survives");
    assert(content?.motion?.result === "verworpen", "the outcome is returned");
    assert(content?.motion?.votes?.length === 1, "so is the vote breakdown");
    assert(
      content?.motion?.tally?.against === 14,
      "and the tally, which is what the page leads with",
    );

    // The part that was missing: the attachment is looked up at all, and its
    // file surfaces on the motion.
    assert(
      queried.some((body) => body.includes(attachmentId)),
      "the attachment should be fetched",
    );
    assert(
      content?.downloadUrl === "https://example.test/motie-m11.pdf",
      `the attachment's file should surface, got ${content?.downloadUrl}`,
    );
    assert(content?.pdfUrl !== undefined, "so the PDF view works on a motion too");
    // The viewer renders pages by entity id, and a motion has none of its own:
    // pointing it at the motion returned 404 and showed a blank pane.
    assert(
      content?.pdfEntityId === attachmentId,
      `the PDF viewer must be pointed at the attachment, got ${content?.pdfEntityId}`,
    );
    assert(
      content?.meetingId === "meeting:ibabs:gemeente:culemborg:m1",
      "the crumb back to the meeting still resolves",
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

Deno.test("a motion that points at itself does not hang the request", async () => {
  // Resolving the attachment re-enters getEntityContent. An id that resolves
  // to something advertising an attachment would recurse forever, and the
  // first version of this did exactly that against a stub.
  const originalFetch = globalThis.fetch;
  const motionId = "motion:ibabs:gemeente:culemborg:loop";
  let calls = 0;

  globalThis.fetch = () => {
    calls += 1;
    return Promise.resolve(
      new Response(
        JSON.stringify({
          num_hits: 1,
          hits: [
            {
              time: "2026-03-31T10:00:00Z",
              entity_id: motionId,
              entity_type: "Motion",
              name: "Motie",
              // Points at itself, and at a second motion that would point back.
              payload: { result: "aangenomen", attachment: [motionId] },
            },
          ],
        }),
        { headers: { "content-type": "application/json" } },
      ),
    );
  };

  try {
    const content = await getEntityContent(motionId);
    assert(content?.motion?.result === "aangenomen", "it still returns the motion");
    assert(calls <= 2, `at most one extra lookup, made ${calls}`);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

Deno.test("a meeting's motions get the download link of their own attachment", async () => {
  const originalFetch = globalThis.fetch;
  const meetingId = "meeting:ibabs:gemeente:utrecht:m1";
  const attachmentQueries: string[] = [];

  globalThis.fetch = async (_input, init) => {
    const body = JSON.parse(String((init as { body?: string } | undefined)?.body ?? "{}"));
    const query = String(body.query ?? "");

    if (query.includes("entity_type:Motion")) {
      return new Response(
        JSON.stringify({
          num_hits: 3,
          hits: [
            {
              time: "2026-01-29T10:00:00Z",
              entity_id: "motion:ibabs:gemeente:utrecht:a",
              entity_type: "Motion",
              name: "M1 Eerste",
              payload: { attachment: ["document:ibabs:gemeente:utrecht:doc-a"] },
            },
            {
              time: "2026-01-29T10:00:00Z",
              entity_id: "motion:ibabs:gemeente:utrecht:b",
              entity_type: "Motion",
              name: "M2 Tweede",
              payload: { attachment: ["document:ibabs:gemeente:utrecht:doc-b"] },
            },
            {
              time: "2026-01-29T10:00:00Z",
              entity_id: "motion:ibabs:gemeente:utrecht:c",
              entity_type: "Motion",
              name: "M3 Zonder bijlage",
              payload: {},
            },
          ],
        }),
        { headers: { "content-type": "application/json" } },
      );
    }

    if (query.includes("doc-a") || query.includes("doc-b")) {
      attachmentQueries.push(query);
      return new Response(
        JSON.stringify({
          num_hits: 2,
          hits: [
            // Deliberately returned in the opposite order to the motions, so a
            // by-position mapping would hand each motion the other one's file.
            {
              time: "2026-01-29T10:00:00Z",
              entity_id: "document:ibabs:gemeente:utrecht:doc-b",
              entity_type: "Document",
              file_name: "tweede.docx",
              payload: { original_url: "https://example.org/tweede.docx" },
            },
            {
              time: "2026-01-29T10:00:00Z",
              entity_id: "document:ibabs:gemeente:utrecht:doc-a",
              entity_type: "Document",
              file_name: "eerste.pdf",
              payload: { original_url: "https://example.org/eerste.pdf" },
            },
          ],
        }),
        { headers: { "content-type": "application/json" } },
      );
    }

    return new Response(
      JSON.stringify({
        num_hits: 1,
        hits: [
          {
            time: "2026-01-29T10:00:00Z",
            entity_id: meetingId,
            entity_type: "Meeting",
            name: "Gemeenteraad",
            source_key: "utrecht",
          },
        ],
      }),
      { headers: { "content-type": "application/json" } },
    );
  };

  try {
    const content = await getEntityContent(meetingId);
    const motions = content?.motions ?? [];
    const first = motions.find((motion) => motion.id.endsWith(":a"));
    const second = motions.find((motion) => motion.id.endsWith(":b"));
    const third = motions.find((motion) => motion.id.endsWith(":c"));

    assert(first?.download_url === "https://example.org/eerste.pdf", "first keeps its own file");
    assert(second?.download_url === "https://example.org/tweede.docx", "second keeps its own file");
    assert(first?.attachment_is_pdf === true, "a .pdf attachment can be rendered as a thumbnail");
    assert(second?.attachment_is_pdf === false, "a .docx attachment cannot");
    assert(third?.download_url === undefined, "a motion without an attachment gets no link");
    assert(
      attachmentQueries.length === 1,
      `attachments resolve in one query, made ${attachmentQueries.length}`,
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

/** The reported defect, in the shape it was reported (#193).
 *
 * Soest + "begroting": a request for 24 results returned 13, for 50 returned
 * 17, for 100 returned 31, and offset=20 returned an empty list while
 * totalCount still claimed 9,933. The cause was that page rows collapse into
 * their parent document *after* the scan window had been truncated, so the
 * page was assembled from whatever few documents happened to be in it.
 *
 * The ratio here is the one measured on reindexed production data: 6.7 page
 * rows per document, rounded to 7.
 */
Deno.test("a full page is delivered even when rows collapse seven to one", async () => {
  const originalFetch = globalThis.fetch;
  const DOCUMENTS = 200;
  const PAGES_PER_DOCUMENT = 7;

  globalThis.fetch = async (_input, init) => {
    const body = JSON.parse(String((init as { body?: string } | undefined)?.body ?? "{}"));
    const startOffset = Number(body.start_offset ?? 0);
    const maxHits = Number(body.max_hits);
    const totalRows = DOCUMENTS * PAGES_PER_DOCUMENT;
    const count = Math.max(0, Math.min(maxHits, totalRows - startOffset));

    const hits = Array.from({ length: count }, (_, index) => {
      const row = startOffset + index;
      const documentIndex = Math.floor(row / PAGES_PER_DOCUMENT);
      const pageNumber = (row % PAGES_PER_DOCUMENT) + 1;
      return {
        time: "2026-03-31T11:00:00Z",
        entity_id: `document:ibabs:gemeente:soest:${documentIndex}#page=${pageNumber}`,
        parent_entity_id: `document:ibabs:gemeente:soest:${documentIndex}`,
        page_number: pageNumber,
        entity_type: "DocumentPage",
        name: `Begroting ${documentIndex}`,
        start_date: "2025-01-14T17:00:00Z",
        source_key: "soest",
        content: `Pagina ${pageNumber} van document ${documentIndex}`,
      };
    });

    return new Response(JSON.stringify({ num_hits: totalRows, hits }), {
      headers: { "content-type": "application/json" },
    });
  };

  try {
    const first = await searchMeetings({ query: "begroting", organization: "soest", limit: 24 });
    assert(
      first.results.length === 24,
      `a page of 24 should hold 24 results, got ${first.results.length}`,
    );
    assert(first.hasMore === true, "there are 200 documents, so there is a next page");

    const deep = await searchMeetings({
      query: "begroting",
      organization: "soest",
      limit: 10,
      offset: 100,
    });
    assert(
      deep.results.length === 10,
      `paging deep into the set must still fill a page, got ${deep.results.length}`,
    );
    assert(
      deep.results[0].entityId === "document:ibabs:gemeente:soest:100",
      `offset should land on the 101st document, got ${deep.results[0].entityId}`,
    );

    const wide = await searchMeetings({ query: "begroting", organization: "soest", limit: 100 });
    assert(
      wide.results.length === 100,
      `limit=100 should return 100 results, got ${wide.results.length}`,
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

/** #312: paging a browse without a query repeated documents.
 *
 * A document is committed again by every import that re-emits it, and Quickwit
 * hands back a sort tie split by split, so the copies of one document are a
 * whole page of rows apart: rows 0..39 are the 40 documents once, rows 40..79
 * the same 40 again, and so on. Skipping `offset` rows then lands page two on
 * the second copy of page one. Pages have to be cut from the deduplicated
 * results, so they must be disjoint and together cover every document once.
 */
Deno.test("paging a browse without a query neither repeats nor skips documents", async () => {
  const originalFetch = globalThis.fetch;
  const DOCUMENTS = 40;
  const COPIES = 5;

  globalThis.fetch = async (_input, init) => {
    const body = JSON.parse(String((init as { body?: string } | undefined)?.body ?? "{}"));
    const startOffset = Number(body.start_offset ?? 0);
    const maxHits = Number(body.max_hits);
    const totalRows = DOCUMENTS * COPIES;
    const count = Math.max(0, Math.min(maxHits, totalRows - startOffset));

    const hits = Array.from({ length: count }, (_, index) => {
      const row = startOffset + index;
      const copy = Math.floor(row / DOCUMENTS);
      return {
        time: `2026-03-31T0${copy}:00:00Z`,
        entity_id: `document:notubiz:gemeente:amsterdam:${row % DOCUMENTS}`,
        entity_type: "Document",
        name: `Document ${row % DOCUMENTS}`,
        start_date: "2025-03-27T00:00:00Z",
        source_key: "amsterdam",
        content: `Document ${row % DOCUMENTS}`,
      };
    });

    return new Response(JSON.stringify({ num_hits: totalRows, hits }), {
      headers: { "content-type": "application/json" },
    });
  };

  try {
    const seen: string[] = [];
    for (const offset of [0, 10, 20, 30]) {
      const page = await searchMeetings({
        organization: "amsterdam",
        entityType: "Document",
        sort: "date_desc",
        limit: 10,
        offset,
      });
      assert(page.results.length === 10, `offset ${offset} should hold 10 results`);
      seen.push(...page.results.map((result) => result.entityId));
    }

    assert(new Set(seen).size === seen.length, "no document may appear on two pages");
    assert(seen.length === DOCUMENTS, `every document appears once, saw ${seen.length}`);

    const last = await searchMeetings({
      organization: "amsterdam",
      entityType: "Document",
      sort: "date_desc",
      limit: 10,
      offset: 30,
    });
    assert(last.hasMore === false, "the fourth page is the last one");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

/** #195: identical URLs answered with wildly different totals.
 *
 * The reported swing (4,153 / 8,358 / 9,933) came from forwarding Quickwit's
 * raw row count, and that is gone. What remained was subtler: num_hits was
 * accumulated as a running maximum across the scan's rounds. Ingestion
 * publishes splits while a search runs, so a later round can honestly report a
 * larger index than the round before it -- and the total then depended on how
 * many rounds that particular request happened to take.
 *
 * The same search is run twice here against the same rows, differing only in
 * whether the index grows underneath it. The answer has to be the same.
 */
Deno.test("a total is not inflated by rows that arrive mid-scan", async () => {
  const originalFetch = globalThis.fetch;
  const DOCUMENTS = 400;
  const PAGES_PER_DOCUMENT = 20;
  const TOTAL_ROWS = DOCUMENTS * PAGES_PER_DOCUMENT;

  const serve = (growPerRound: number) => {
    let round = 0;
    return async (_input: unknown, init?: unknown) => {
      const body = JSON.parse(String((init as { body?: string } | undefined)?.body ?? "{}"));
      const startOffset = Number(body.start_offset ?? 0);
      const maxHits = Number(body.max_hits);
      const count = Math.max(0, Math.min(maxHits, TOTAL_ROWS - startOffset));
      // The dedicated count request (max_hits 0, count_all) sees the index as
      // it is; the growth simulates rows arriving between scan pages.
      const numHits = body.count_all ? TOTAL_ROWS : TOTAL_ROWS + round * growPerRound;
      round += 1;

      const hits = Array.from({ length: count }, (_, index) => {
        const row = startOffset + index;
        const documentIndex = Math.floor(row / PAGES_PER_DOCUMENT);
        const pageNumber = (row % PAGES_PER_DOCUMENT) + 1;
        return {
          time: "2026-03-31T11:00:00Z",
          entity_id: `document:ibabs:gemeente:soest:${documentIndex}#page=${pageNumber}`,
          parent_entity_id: `document:ibabs:gemeente:soest:${documentIndex}`,
          page_number: pageNumber,
          entity_type: "DocumentPage",
          name: `Begroting ${documentIndex}`,
          start_date: "2025-01-14T17:00:00Z",
          source_key: "soest",
          content: `Pagina ${pageNumber} van document ${documentIndex}`,
        };
      });

      return new Response(JSON.stringify({ num_hits: numHits, hits }), {
        headers: { "content-type": "application/json" },
      });
    };
  };

  const request = { query: "begroting", organization: "soest", limit: 10, offset: 60 };

  try {
    globalThis.fetch = serve(0) as typeof globalThis.fetch;
    const staticIndex = await searchMeetings({ ...request });

    globalThis.fetch = serve(5_000) as typeof globalThis.fetch;
    const growingIndex = await searchMeetings({ ...request });

    assert(
      staticIndex.totalIsApproximate && growingIndex.totalIsApproximate,
      "this scan stops at the budget, so both totals are estimates",
    );
    assert(
      staticIndex.totalCount === growingIndex.totalCount,
      `rows arriving mid-scan must not change the total, got ${staticIndex.totalCount} against ${growingIndex.totalCount}`,
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

/** A meeting from a withdrawn source must still open.
 *
 * Dongen is withdrawn from importing — Notubiz reports the organisation as
 * non-active — while its 9,197 entities sit in the export log and answer
 * searches. The detail view resolved the source through the *import* gate to
 * decide whether to fetch a live agenda, so it threw "Unknown or unsupported
 * source" and answered 500 for every one of those meetings: findable in
 * search, unreadable when opened. Measured on production 2026-08-16.
 *
 * The agenda is the only part of this response that comes from the supplier
 * rather than our own storage, so it is also the only part a supplier may
 * cost. The stub answers the live agenda call with a failure to pin that.
 */
Deno.test("a meeting from a withdrawn source opens without its live agenda", async () => {
  const originalFetch = globalThis.fetch;
  const entityId = "meeting:notubiz:gemeente:dongen:1441836";

  globalThis.fetch = async (input) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;

    // The supplier is unreachable for this source; the page must survive it.
    if (url.includes("notubiz")) {
      throw new Error("Notubiz is not reachable for a withdrawn organisation");
    }

    return new Response(
      JSON.stringify({
        num_hits: 1,
        hits: [
          {
            time: "2026-03-31T11:00:00Z",
            entity_id: entityId,
            entity_type: "Meeting",
            name: "Raadsvergadering",
            source_key: "dongen",
            start_date: "2025-06-10T17:30:00Z",
            payload: {},
          },
        ],
      }),
      { headers: { "content-type": "application/json" } },
    );
  };

  try {
    const content = await getEntityContent(entityId);
    assert(content !== undefined, "a withdrawn source's meeting must still resolve");
    assert(
      content?.title === "Raadsvergadering",
      `the stored payload should still be served, got ${content?.title}`,
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

/** #213: HTML entities arriving in the API as visible text.
 *
 * The extracted text already carries escaped markup — a source `<br>` reaches
 * the index as the six literal characters `&lt;br&gt;` — and the response
 * escaped that ampersand a second time, so `&amp;lt;br&amp;gt;` appeared on
 * screen and in `summary`, which is documented as plain text. Measured on
 * production 2026-08-16: five such places in one result page.
 */
Deno.test("a snippet carries the highlight and nothing else", async () => {
  const originalFetch = globalThis.fetch;

  globalThis.fetch = async () =>
    new Response(
      JSON.stringify({
        num_hits: 1,
        hits: [
          {
            time: "2026-03-31T10:00:00Z",
            entity_id: "document:notubiz:gemeente:haarlem:42",
            entity_type: "Document",
            name: "Waddenbuurt",
            source_key: "haarlem",
            content: "x",
          },
        ],
        snippets: [
          {
            content: [
              "<b>Waddenbuurt</b> vast te stellen&lt;br&gt;2. Archeologie 2&#x27; dient de aanvrager",
            ],
          },
        ],
      }),
      { headers: { "content-type": "application/json" } },
    );

  try {
    const response = await searchMeetings({ query: "waddenbuurt" });
    const [result] = response.results;

    assert(
      !result.summary.includes("&"),
      `summary is documented as plain text, got ${JSON.stringify(result.summary)}`,
    );
    assert(
      result.summary.includes("Archeologie 2' dient"),
      `the apostrophe should be a character, got ${JSON.stringify(result.summary)}`,
    );
    assert(
      !result.summary.includes("br"),
      `source markup does not belong in a text preview, got ${JSON.stringify(result.summary)}`,
    );
    assert(
      result.summaryHtml?.includes("<b>Waddenbuurt</b>"),
      `the highlight must survive, got ${JSON.stringify(result.summaryHtml)}`,
    );
    assert(
      !/&amp;(lt|gt);/.test(result.summaryHtml ?? ""),
      `nothing should be escaped twice, got ${JSON.stringify(result.summaryHtml)}`,
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

Deno.test("the total does not move with the sort order", async () => {
  // #265: the same query showed 146,881, 189,609 and 339,160 results under
  // three sort orders. The numerator was a partial count and the denominator
  // a collapse ratio sampled in whatever order the sort put first.
  const originalFetch = globalThis.fetch;
  const TOTAL_ROWS = 570_855;
  const serve = async (_input: unknown, init?: unknown) => {
    const body = JSON.parse(String((init as { body?: string } | undefined)?.body ?? "{}"));
    if (body.count_all) {
      return new Response(JSON.stringify({ num_hits: TOTAL_ROWS, hits: [] }), {
        headers: { "content-type": "application/json" },
      });
    }
    // A sorted scan sees documents with many pages first (5 rows per result);
    // relevance order collapses 2 to 1. Same index, different sample.
    const perResult = body.sort_by ? 5 : 2;
    const maxHits = Number(body.max_hits ?? body.size);
    const startOffset = Number(body.start_offset ?? 0);
    const hits = Array.from({ length: maxHits }, (_, index) => {
      const row = startOffset + index;
      const documentIndex = Math.floor(row / perResult);
      return {
        time: "2026-03-31T11:00:00Z",
        entity_id: `document:notubiz:gemeente:ermelo:${documentIndex}#page=${(row % perResult) + 1}`,
        parent_entity_id: `document:notubiz:gemeente:ermelo:${documentIndex}`,
        page_number: (row % perResult) + 1,
        entity_type: "DocumentPage",
        name: `Schriftelijke vragen ${documentIndex}`,
        start_date: "2025-01-14T17:00:00Z",
        source_key: "ermelo",
        content: "schriftelijke vragen over van alles",
      };
    });
    if (body.size) {
      return sampleResponse(hits);
    }
    // num_hits from a scan page is deliberately partial, as Quickwit's is
    // without count_all.
    return new Response(JSON.stringify({ num_hits: 4190, hits }), {
      headers: { "content-type": "application/json" },
    });
  };

  try {
    globalThis.fetch = serve as typeof globalThis.fetch;
    await withV3Projection(async () => {
      const totals: Record<string, number> = {};
      for (const sort of ["relevance", "date_desc", "date_asc", "title_asc"]) {
        const response = await searchMeetings({ query: "schriftelijke vragen", sort, limit: 24 });
        assert(response.totalIsApproximate, `${sort}: a capped scan is an estimate`);
        totals[sort] = response.totalCount ?? 0;
      }
      const distinct = new Set(Object.values(totals));
      assert(distinct.size === 1, `one estimate for every sort, got ${JSON.stringify(totals)}`);
      // 570,855 rows at 2 rows per result, rounded to three figures.
      assert(
        totals.relevance === 285_000,
        `estimate from the exact count, got ${totals.relevance}`,
      );
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

Deno.test("an estimate is rounded to three significant figures", async () => {
  const { roundEstimate } = await import("../web/search_api.ts");
  assert(roundEstimate(190_285) === 190_000, "190,285 -> 190,000");
  assert(roundEstimate(146_881) === 147_000, "146,881 -> 147,000");
  assert(roundEstimate(1_234) === 1_230, "1,234 -> 1,230");
  assert(roundEstimate(999) === 999, "under a thousand stays exact");
});

Deno.test("naming an organization in the query also matches on its source", async () => {
  // #284: "amersfoort uitnodiging platformbijeenkomst water verbindt" found
  // nothing while the other four words found the document; Amersfoort is
  // metadata, not text.
  const { buildSearchClause } = await import("../web/search_api.ts");
  const single = buildSearchClause("amersfoort uitnodiging platformbijeenkomst");
  assert(
    single === '((amersfoort OR source_key:"amersfoort") AND uitnodiging AND platformbijeenkomst)',
    `a single-word municipality widens to its source, got ${single}`,
  );
  const double = buildSearchClause("west betuwe begroting");
  assert(
    double === '(((west AND betuwe) OR source_key:"west_betuwe") AND begroting)',
    `a two-word label is one source, longest run first, got ${double}`,
  );
  assert(
    buildSearchClause("bergen begroting").includes('source_key:"bergen"'),
    "a label shared by two sources maps to both",
  );
  assert(
    buildSearchClause("woningbouw") === "woningbouw",
    "a word that names no organization is left alone",
  );
});

Deno.test("an organization covers the organizations merged into it", async () => {
  // Weesp became part of Amsterdam on 24 March 2022; searching Amsterdam
  // should include Weesp's records from before the merger.
  const { buildSearchClause, organizationSourceKeys } = await import("../web/search_api.ts");
  const amsterdam = organizationSourceKeys("amsterdam");
  assert(amsterdam[0] === "amsterdam", `own key first, got ${amsterdam}`);
  assert(amsterdam.includes("weesp"), `Amsterdam includes Weesp, got ${amsterdam}`);
  assert(
    amsterdam.includes("amsterdam_weesp"),
    `Amsterdam includes Stadsgebied Weesp, got ${amsterdam}`,
  );
  // Landgraaf publishes meetings and video in Notubiz and documents in iBabs;
  // one filter on Landgraaf should cover both systems.
  assert(
    organizationSourceKeys("landgraaf").join() === "landgraaf,landgraaf_ibabs",
    `Landgraaf includes its iBabs source, got ${organizationSourceKeys("landgraaf")}`,
  );
  assert(
    organizationSourceKeys("weesp").join() === "weesp",
    "a predecessor still filters on its own",
  );
  assert(
    organizationSourceKeys("amersfoort").join() === "amersfoort",
    "an organization without predecessors is only itself",
  );
  const clause = buildSearchClause("amsterdam begroting");
  assert(
    clause.includes('source_key:"amsterdam"') && clause.includes('source_key:"weesp"'),
    `naming Amsterdam in the query also matches Weesp, got ${clause}`,
  );
});

Deno.test("a phrase search makes no sample request, and none after a failed count (#348)", async () => {
  // Every Quickwit request loads the postings of every searched word again,
  // with positions for a phrase. The count and the 2,000-row sample were each
  // a full request on top of the scan, and for a nationwide phrase they took
  // most of the time.
  const originalFetch = globalThis.fetch;
  const requests: Array<Record<string, unknown>> = [];
  let countFails = false;
  const serve = async (_input: unknown, init?: unknown) => {
    const body = JSON.parse(String((init as { body?: string } | undefined)?.body ?? "{}"));
    requests.push(body);
    if (body.count_all) {
      if (countFails) {
        return new Response("boom", { status: 400 });
      }
      return new Response(JSON.stringify({ num_hits: 500_000, hits: [] }));
    }
    const maxHits = Number(body.max_hits ?? body.size);
    const startOffset = Number(body.start_offset ?? 0);
    const hits = Array.from({ length: maxHits }, (_, index) => {
      const row = startOffset + index;
      const documentIndex = Math.floor(row / 2);
      return {
        time: "2026-03-31T11:00:00Z",
        entity_id: `document:notubiz:gemeente:ermelo:${documentIndex}#page=${(row % 2) + 1}`,
        parent_entity_id: `document:notubiz:gemeente:ermelo:${documentIndex}`,
        page_number: (row % 2) + 1,
        entity_type: "DocumentPage",
        name: `Motie ${documentIndex}`,
        start_date: "2025-01-14T17:00:00Z",
        source_key: "ermelo",
        content: "motie vreemd aan de orde van de dag",
      };
    });
    return body.size
      ? sampleResponse(hits)
      : new Response(JSON.stringify({ num_hits: 4190, hits }));
  };
  const isSample = (body: Record<string, unknown>) => body.size !== undefined;

  try {
    globalThis.fetch = serve as typeof globalThis.fetch;
    await withV3Projection(async () => {
      const phrase = await searchMeetings({
        query: '"motie vreemd aan de orde"',
        sort: "date_desc",
        limit: 24,
      });
      assert(phrase.totalIsApproximate, "a capped scan is still an estimate");
      assert(
        requests.some((body) => body.count_all),
        "the count still runs",
      );
      assert(!requests.some(isSample), "but no sample for a phrase");

      requests.length = 0;
      await searchMeetings({ query: "motie vreemd", sort: "date_desc", limit: 24 });
      assert(requests.some(isSample), "loose words under a sort are still sampled");

      requests.length = 0;
      countFails = true;
      await searchMeetings({ query: "motie orde", sort: "date_desc", limit: 24 });
      assert(!requests.some(isSample), "no sample once the count has failed");
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

Deno.test("the sample behind the total asks for ids only, once per query", async () => {
  // The sample used to download 2,000 whole rows, 53 to 182 MB of text per
  // query, to count distinct ids. Pages of one query opened at the same time
  // each downloaded it again.
  const originalFetch = globalThis.fetch;
  const samples: Array<{ url: URL; body: Record<string, unknown> }> = [];
  const timings: string[] = [];
  const serve = async (input: unknown, init?: unknown) => {
    const body = JSON.parse(String((init as { body?: string } | undefined)?.body ?? "{}"));
    if (body.count_all) {
      return new Response(JSON.stringify({ num_hits: 500_000, hits: [] }));
    }
    const startOffset = Number(body.start_offset ?? 0);
    const hits = Array.from({ length: Number(body.max_hits ?? body.size) }, (_, index) => ({
      time: "2026-03-31T11:00:00Z",
      entity_id: `document:notubiz:gemeente:ermelo:${Math.floor((startOffset + index) / 4)}#page=${index}`,
      parent_entity_id: `document:notubiz:gemeente:ermelo:${Math.floor((startOffset + index) / 4)}`,
      entity_type: "DocumentPage",
      name: "Kermisterrein",
      start_date: "2025-01-14T17:00:00Z",
      source_key: "ermelo",
    }));
    if (body.size) {
      samples.push({ url: new URL(String(input)), body });
      await new Promise((resolve) => setTimeout(resolve, 20));
      return sampleResponse(hits);
    }
    return new Response(JSON.stringify({ num_hits: 4190, hits }));
  };

  try {
    globalThis.fetch = serve as typeof globalThis.fetch;
    await withV3Projection(async () => {
      const pages = await Promise.all(
        [0, 24, 48].map((offset) =>
          searchMeetings({
            query: "kermisterrein",
            sort: "date_desc",
            limit: 24,
            offset,
            recordTiming: (metric) => timings.push(metric.name),
          }),
        ),
      );
      assert(samples.length === 1, `one sample for three pages, got ${samples.length}`);
      const { url, body } = samples[0];
      assert(url.pathname === "/api/v1/_elastic/woozi-events/_search", url.pathname);
      assert(
        url.searchParams.get("_source_includes") === "entity_id,entity_type,parent_entity_id",
        "no text in the sample",
      );
      const queryString = (body.query as { query_string: Record<string, unknown> }).query_string;
      assert(queryString.default_operator === "AND", "same meaning as the native query");
      assert(
        pages.every((page) => page.totalCount === 125_000),
        `500,000 rows at 4 per result, got ${pages.map((page) => page.totalCount)}`,
      );
      assert(timings.includes("estimate"), "the estimate shows up in the timings");
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

Deno.test("total=later returns the results without waiting for the sample", async () => {
  const originalFetch = globalThis.fetch;
  let numHits = 500_000;
  let estimateRequests = 0;
  const serve = async (_input: unknown, init?: unknown) => {
    const body = JSON.parse(String((init as { body?: string } | undefined)?.body ?? "{}"));
    if (body.count_all) {
      estimateRequests += 1;
      return new Response(JSON.stringify({ num_hits: numHits, hits: [] }));
    }
    const startOffset = Number(body.start_offset ?? 0);
    const size = Math.min(Number(body.max_hits ?? body.size), numHits - startOffset);
    const hits = Array.from({ length: size }, (_, index) => ({
      time: "2026-03-31T11:00:00Z",
      entity_id: `document:notubiz:gemeente:ermelo:${startOffset + index}`,
      entity_type: "Document",
      name: "Uitgesteld totaal",
      start_date: "2025-01-14T17:00:00Z",
      source_key: "ermelo",
    }));
    if (body.size) {
      estimateRequests += 1;
      return sampleResponse(hits);
    }
    return new Response(JSON.stringify({ num_hits: numHits, hits }));
  };

  try {
    globalThis.fetch = serve as typeof globalThis.fetch;
    await withV3Projection(async () => {
      const ask = (query: string, deferTotal: boolean) =>
        searchMeetings({ query, sort: "date_desc", limit: 24, deferTotal });

      const first = await ask("uitgesteld totaal", true);
      assert(first.results.length === 24 && first.hasMore === true, "the page is complete");
      assert(first.totalPending === true, "the caller is told the total is missing");
      assert(!("totalCount" in first), "no number rather than a wrong one");
      assert(first.totalIsApproximate === true, "the total will be an estimate");
      assert(estimateRequests === 0, "nothing is counted or sampled");

      const full = await ask("uitgesteld totaal", false);
      assert(full.totalCount === 500_000 && !full.totalPending, "without it the total is there");

      const again = await ask("uitgesteld totaal", true);
      assert(again.totalCount === 500_000, "a remembered ratio makes the total quick enough");

      const phrase = await ask('"uitgesteld totaal"', true);
      assert(phrase.totalCount !== undefined, "a phrase takes no sample, so nothing to put off");

      numHits = 5;
      const small = await ask("klein totaal", true);
      assert(small.totalCount === 5 && !small.totalPending, "an exact total is never put off");
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

Deno.test("summary is plain text with or without a search term (#376)", async () => {
  const originalFetch = globalThis.fetch;
  const serve = async (_input: unknown, init?: unknown) => {
    const body = JSON.parse(String((init as { body?: string } | undefined)?.body ?? "{}"));
    const hit = {
      time: "2026-03-31T11:00:00Z",
      entity_id: "motion:ibabs:gemeente:oss:1",
      entity_type: "Motion",
      name: "Motie",
      start_date: "2025-12-11T00:00:00Z",
      source_key: "oss",
      content: "Voor: PVV&#xD; Tegen: VVD&#xD; <p>Raad</p>&nbsp;Oss",
    };
    return new Response(
      JSON.stringify({
        num_hits: 1,
        hits: body.max_hits === 0 ? [] : [hit],
        snippets: body.snippet_fields
          ? [{ content: ["Voor: PVV&amp;#xD; <b>Tegen</b>: VVD&amp;#xD;"] }]
          : undefined,
      }),
    );
  };
  try {
    globalThis.fetch = serve as typeof globalThis.fetch;
    await withV3Projection(async () => {
      const browse = await searchMeetings({ organization: "oss", entityType: "Motion" });
      assert(
        browse.results[0].summary === "Voor: PVV Tegen: VVD Raad Oss",
        `without a term, got ${JSON.stringify(browse.results[0].summary)}`,
      );
      const searched = await searchMeetings({ query: "tegen", organization: "oss" });
      assert(
        !searched.results[0].summary.includes("&#"),
        `with a term, got ${JSON.stringify(searched.results[0].summary)}`,
      );
      assert(
        !(searched.results[0].summaryHtml ?? "").includes("&amp;#"),
        `summaryHtml, got ${JSON.stringify(searched.results[0].summaryHtml)}`,
      );
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

Deno.test("meetingId is only ever a meeting (#424)", () => {
  // A register document without a meeting had the organization as parent,
  // and older Parlaeus documents their agenda item; neither can be opened.
  const meeting = "meeting:ibabs:gemeente:houten:abc";
  assert(
    parentMeetingId({ payload: { is_referenced_by: meeting } } as never) === meeting,
    "a meeting stays",
  );
  assert(
    parentMeetingId({
      payload: { is_referenced_by: "organization:nl:gemeente:ermelo" },
    } as never) === undefined,
    "an organization is not a meeting",
  );
  assert(
    parentMeetingId({
      payload: { is_referenced_by: "agenda_item:parlaeus:gemeente:apeldoorn:1" },
    } as never) === undefined,
    "an agenda item is not a meeting",
  );
  assert(
    parentMeetingId({
      payload: { is_referenced_by: "organization:nl:gemeente:oss", meeting },
    } as never) === meeting,
    "falls back to the meeting field",
  );
});

Deno.test("searchMeetings drops taken-down documents and their pages even without a delete marker in the window", async () => {
  const originalFetch = globalThis.fetch;
  setTakenDownIdsForTest(["document:notubiz:gemeente:haarlem:99"]);

  globalThis.fetch = async (input) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (!url.includes("/api/v1/woozi-events/search")) {
      throw new Error(`Unexpected URL ${url}`);
    }
    // A free-text query matches the old rows (title and text), not the
    // op:"delete" marker, so the marker never arrives to shadow them.
    return new Response(
      JSON.stringify({
        num_hits: 3,
        hits: [
          {
            time: "2026-03-31T10:00:00Z",
            entity_id: "document:notubiz:gemeente:haarlem:99",
            entity_type: "Document",
            name: "Geheime brief",
            start_date: "2025-01-14T17:00:00Z",
            source_key: "haarlem",
            content: "brief",
          },
          {
            time: "2026-03-31T10:00:00Z",
            entity_id: "document:notubiz:gemeente:haarlem:99:page:1",
            parent_entity_id: "document:notubiz:gemeente:haarlem:99",
            entity_type: "DocumentPage",
            name: "Geheime brief",
            start_date: "2025-01-14T17:00:00Z",
            source_key: "haarlem",
            content: "brief",
          },
          {
            time: "2026-03-31T10:00:00Z",
            entity_id: "document:notubiz:gemeente:haarlem:100",
            entity_type: "Document",
            name: "Openbare brief",
            start_date: "2025-01-14T17:00:00Z",
            source_key: "haarlem",
            content: "brief",
          },
        ],
      }),
      { headers: { "content-type": "application/json" } },
    );
  };

  try {
    const response = await searchMeetings({ query: "brief", organization: "haarlem" });
    const ids = response.results.map((result) => result.entityId);
    assert(
      ids.length === 1 && ids[0] === "document:notubiz:gemeente:haarlem:100",
      `only the public document should remain, got ${ids.join(", ")}`,
    );
  } finally {
    globalThis.fetch = originalFetch;
    setTakenDownIdsForTest([]);
  }
});
