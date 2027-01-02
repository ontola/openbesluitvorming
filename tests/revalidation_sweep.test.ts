import { assertEquals } from "jsr:@std/assert";
import { runRevalidationSweep, type SweepDependencies } from "../src/documents/revalidation.ts";
import { probeDocumentAtSource, type SourcePresence } from "../src/documents/source_presence.ts";
import type { ExportChangeRecord } from "../src/types.ts";

const id = (source: string, number: number) => `document:ibabs:gemeente:${source}:${number}`;

/** Sources with documents 1..count; `answers` holds what is not live. */
function makeDeps(counts: Record<string, number>, answers: Record<string, SourcePresence> = {}) {
  const asked: string[] = [];
  const record = (source: string, number: number): ExportChangeRecord => ({
    seq: number,
    op: "upsert",
    time: "2026-12-01T00:00:00.000Z",
    entity_id: id(source, number),
    entity_type: "Document",
    source_key: source,
    supplier: "ibabs",
    payload: { original_url: id(source, number) },
  });
  const all = (source: string) =>
    Array.from({ length: counts[source] ?? 0 }, (_, index) => record(source, index + 1)).sort(
      (left, right) => (left.entity_id < right.entity_id ? -1 : 1),
    );
  const deps: SweepDependencies = {
    sourceKeys: Object.keys(counts).sort(),
    readDocuments: (source, after, limit) =>
      all(source)
        .filter((entry) => entry.entity_id > after)
        .slice(0, limit),
    readDocument: (source, entityId) =>
      all(source).find((entry) => entry.entity_id === entityId) ?? null,
    probe: (url) => {
      asked.push(url!);
      return Promise.resolve(answers[url!] ?? answers[url!.split(":")[3]] ?? "live");
    },
  };
  return { deps, asked };
}

Deno.test("the sweep walks on across sources and starts over at the end", async () => {
  const { deps, asked } = makeDeps({ alphen: 3, baarn: 2 });
  let position = null;
  const steps = [];
  for (let run = 0; run < 3; run++) {
    const outcome = await runRevalidationSweep(deps, { position, suspects: [], limit: 2 });
    position = outcome.position;
    steps.push(position?.entityId ?? null);
  }
  assertEquals(steps, [id("alphen", 2), id("baarn", 1), null]);
  assertEquals(asked, [
    id("alphen", 1),
    id("alphen", 2),
    id("alphen", 3),
    id("baarn", 1),
    id("baarn", 2),
  ]);
});

Deno.test("a mix of live and gone is recorded, a silent source is not", async () => {
  const { deps } = makeDeps({ alphen: 9, baarn: 9 }, { [id("alphen", 2)]: "gone", baarn: "gone" });
  const small = await runRevalidationSweep(deps, { position: null, suspects: [], limit: 9 });
  assertEquals(
    small.results.filter((result) => result.status === "gone").map((r) => r.document.entityId),
    [id("alphen", 2)],
  );

  const { deps: down } = makeDeps({ baarn: 12 }, { baarn: "gone" });
  const outcome = await runRevalidationSweep(down, { position: null, suspects: [], limit: 50 });
  assertEquals([outcome.results, outcome.downSourceKeys], [[], ["baarn"]]);
});

Deno.test("a suspect is asked again first, once per run", async () => {
  const { deps, asked } = makeDeps({ alphen: 6 }, { [id("alphen", 1)]: "gone" });
  const outcome = await runRevalidationSweep(deps, {
    position: null,
    suspects: [{ entityId: id("alphen", 1), sourceKey: "alphen" }],
    limit: 4,
  });
  assertEquals(asked[0], id("alphen", 1));
  assertEquals(asked.filter((url) => url === id("alphen", 1)).length, 1);
  assertEquals(outcome.results[0], {
    document: { entityId: id("alphen", 1), sourceKey: "alphen", url: id("alphen", 1) },
    status: "gone",
  });
});

Deno.test("a suspect does not count while its whole source is silent", async () => {
  const { deps } = makeDeps({ alphen: 6 }, { alphen: "gone" });
  const outcome = await runRevalidationSweep(deps, {
    position: { sourceKey: "zeist", entityId: id("zeist", 1) },
    suspects: [{ entityId: id("alphen", 1), sourceKey: "alphen" }],
    limit: 10,
  });
  assertEquals(outcome.results, []);
});

Deno.test("a suspect we no longer serve is forgotten", async () => {
  const { deps, asked } = makeDeps({ alphen: 1 });
  const outcome = await runRevalidationSweep(deps, {
    position: { sourceKey: "zeist", entityId: "" },
    suspects: [{ entityId: id("alphen", 99), sourceKey: "alphen" }],
    limit: 10,
  });
  assertEquals([outcome.forgotten, asked], [[id("alphen", 99)], []]);
});

Deno.test("an old version is not a removed document", async () => {
  const { deps } = makeDeps({ alphen: 3 }, { alphen: "superseded" });
  const outcome = await runRevalidationSweep(deps, {
    position: null,
    suspects: [{ entityId: id("alphen", 1), sourceKey: "alphen" }],
    limit: 10,
  });
  assertEquals([outcome.superseded, outcome.results], [3, []]);
  assertEquals(outcome.forgotten, [id("alphen", 1)]);
});

Deno.test("Notubiz asking for a token means a newer version, not a removal", async () => {
  const originalFetch = globalThis.fetch;
  const answer = async (message: string) => {
    globalThis.fetch = () =>
      Promise.resolve(
        new Response(
          `<error><error_code>1</error_code><message><![CDATA[${message}]]></message></error>`,
          { status: 400 },
        ),
      );
    return (await probeDocumentAtSource("notubiz", "https://api.notubiz.nl/document/1/1")).presence;
  };
  try {
    assertEquals(await answer("U moet een token doorgeven."), "superseded");
    assertEquals(await answer("Document kan niet gedownload worden"), "gone");
    assertEquals(await answer("Onbekende fout"), "unknown");
  } finally {
    globalThis.fetch = originalFetch;
  }
});
