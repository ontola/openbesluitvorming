import { assertEquals } from "jsr:@std/assert";
import { listPublicSources } from "../web/sources_api.ts";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(message);
  }
}

Deno.test("/api/sources names the sources a search also returns", () => {
  const sources = listPublicSources({ implementedOnly: true });
  const included = (key: string) =>
    sources.find((source) => source.key === key)?.includedSourceKeys;

  assert(included("amsterdam")?.includes("weesp"), "the merged municipality");
  assert(included("amsterdam")?.includes("amsterdam_weesp"), "the body inside Amsterdam");
  assert(included("haarlem") === undefined, "absent when a search returns only the source itself");
});

Deno.test("/api/sources leaves out the import-only collections", () => {
  assert(
    listPublicSources({ implementedOnly: false }).every((source) => !source.isAggregate),
    "all_* keys cannot be searched",
  );
});

Deno.test("the districts of Amsterdam say what they are part of (#370)", () => {
  const districts = listPublicSources({ implementedOnly: true }).filter((source) => source.partOf);
  assertEquals(districts.map((source) => source.key).sort(), [
    "amsterdam_centrum",
    "amsterdam_nieuw-west",
    "amsterdam_noord",
    "amsterdam_oost",
    "amsterdam_weesp",
    "amsterdam_west",
    "amsterdam_zuid",
    "amsterdam_zuidoost",
  ]);
  assertEquals([...new Set(districts.map((source) => source.partOf))], ["amsterdam"]);
});
