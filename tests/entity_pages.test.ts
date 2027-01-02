import { assertEquals } from "jsr:@std/assert";
import { parsePageRange, selectPages } from "../web/entity_pages.ts";
import { getEntityContent } from "../web/search_api.ts";

Deno.test("pages takes one page or a range, and nothing else", () => {
  assertEquals(parsePageRange("3"), { first: 3, last: 3 });
  assertEquals(parsePageRange("3-5"), { first: 3, last: 5 });
  for (const value of ["", "0", "5-3", "3-", "-3", "a", "1,2", "1.5"]) {
    assertEquals(parsePageRange(value), null, value);
  }
});

Deno.test("a range stops at the last page and keeps empty pages", () => {
  const chunks = [
    { page_number: 1, markdown: "een" },
    { page_number: 3, markdown: "drie" },
  ];
  assertEquals(selectPages(chunks, { first: 2, last: 999999 }), [
    { pageNumber: 2, markdown: "" },
    { pageNumber: 3, markdown: "drie" },
  ]);
  assertEquals(selectPages(chunks, { first: 4, last: 5 }), []);
});

/** Answers entity lookups from `entities` and object reads from `objects`. */
async function withStubs(
  entities: Record<string, Record<string, unknown>>,
  objects: Record<string, string>,
  run: () => Promise<void>,
): Promise<void> {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const key = Object.keys(objects).find((candidate) => url.includes(candidate));
    if (key) {
      return Promise.resolve(new Response(objects[key]));
    }
    if (!url.includes("/search")) {
      throw new Error(`Unexpected URL ${url}`);
    }
    const query = String(init?.body ?? "");
    const hits = Object.entries(entities)
      .filter(
        ([id]) => query.replaceAll("\\", "").includes(`entity_id:${id}`) || query.includes(id),
      )
      .map(([id, hit]) => ({ time: "2026-12-29T10:00:00Z", entity_id: id, ...hit }));
    return Promise.resolve(Response.json({ num_hits: hits.length, hits }));
  };
  try {
    await run();
  } finally {
    globalThis.fetch = originalFetch;
  }
}

Deno.test("asking for pages returns them instead of the whole text (#384)", async () => {
  const id = "document:notubiz:gemeente:haarlem:42";
  await withStubs(
    {
      [id]: {
        entity_type: "Document",
        payload: {
          derived_content: {
            markdown_key: "haarlem/42.md",
            page_chunks_key: "haarlem/42.pages.json",
          },
        },
      },
    },
    {
      "haarlem/42.md": "alles",
      "haarlem/42.pages.json": JSON.stringify({
        pages: [
          { page_number: 1, markdown: "een" },
          { page_number: 2, markdown: "twee" },
        ],
      }),
    },
    async () => {
      const content = await getEntityContent(id, { pages: { first: 2, last: 3 } });
      assertEquals(content?.pages, [{ pageNumber: 2, markdown: "twee" }]);
      assertEquals(content?.markdownText, undefined);
      assertEquals(content?.pageCount, 2);

      const whole = await getEntityContent(id);
      assertEquals(whole?.markdownText, "alles");
      assertEquals(whole?.pages, undefined);
    },
  );
});

Deno.test("a meeting names the body that meets (#361)", async () => {
  const committee = "committee:gemeenteoplossingen:gemeente:dordrecht:16";
  const meeting = "meeting:gemeenteoplossingen:gemeente:dordrecht:1157";
  await withStubs(
    {
      [meeting]: { entity_type: "Meeting", committee, payload: { agenda: [] } },
      [committee]: { entity_type: "Committee", name: "Gemeenteraad Dordrecht" },
    },
    {},
    async () => {
      const content = await getEntityContent(meeting);
      assertEquals(content?.committee, { id: committee, name: "Gemeenteraad Dordrecht" });
    },
  );
});
