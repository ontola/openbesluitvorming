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
