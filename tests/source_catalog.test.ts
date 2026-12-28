import {
  getCatalogSourceByKey,
  getCatalogSourceByRef,
  listCatalogSources,
  listImplementedCatalogSources,
} from "../src/sources/catalog.ts";
import {
  getProjectableSource,
  getSource,
  listAggregateAdminSourceOptions,
  listAggregateRunnableSourceRefs,
} from "../src/sources/index.ts";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(message);
  }
}

Deno.test("source catalog includes the full ORI inventory with unique source refs and keys", () => {
  const sources = listCatalogSources();
  const refs = new Set(sources.map((source) => source.sourceRef));
  const keys = new Set(sources.map((source) => source.key));

  // The ORI inventory (329) plus what was added since: Uitgeest (#256), the
  // 61 organizations of #277, Stadsgebied Weesp and Landgraaf's iBabs.
  assert(sources.length === 394, "expected the full ORI source inventory plus later additions");
  assert(refs.size === sources.length, "sourceRef must be unique across all imported ORI sources");
  assert(keys.size === sources.length, "key must be globally unique across the source catalog");
  assert(
    getCatalogSourceByRef("notubiz:gemeente:haarlem").allmanakId === 38688,
    "expected Haarlem Notubiz source in the catalog",
  );
  assert(
    getCatalogSourceByKey("haarlem").sourceRef === "notubiz:gemeente:haarlem",
    "expected bare source key lookup to resolve uniquely",
  );
  assert(
    getCatalogSourceByRef("ibabs:provincie:noord-holland").ibabsSitename === "noord-holland",
    "expected Noord-Holland iBabs source in the catalog",
  );
  assert(
    getCatalogSourceByRef("gemeenteoplossingen:gemeente:goirle").baseUrl?.length,
    "expected gemeenteoplossingen source metadata in the catalog",
  );
  assert(
    getCatalogSourceByRef("parlaeus:gemeente:bodegravenreeuwijk").sessionId?.length,
    "expected parlaeus source metadata in the catalog",
  );
});

Deno.test("implemented catalog sources only use Woozi-supported suppliers", () => {
  const sources = listImplementedCatalogSources();
  const supported = new Set(["notubiz", "ibabs", "gemeenteoplossingen", "parlaeus"]);

  // Every source is implemented except the ones deliberately switched off, and
  // that list is spelled out here so disabling one stays a conscious act rather
  // than something a run quietly stops covering. Each entry carries its reason
  // in catalog.data.ts.
  const disabled = listCatalogSources()
    .filter((source) => !source.implemented)
    .map((source) => source.key)
    .sort();
  assert(
    // Dongen is withdrawn; Zoeterwoude waits for a Parlaeus session id; the
    // 60 organizations of #277 wait for their own agreement to publication.
    disabled.length === 62 && disabled.includes("dongen") && disabled.includes("zoeterwoude"),
    `unexpected set of disabled sources: ${JSON.stringify(disabled)}`,
  );
  for (const source of sources) {
    assert(
      supported.has(source.supplier),
      `unexpected supplier ${source.supplier} in the implemented set`,
    );
  }
});

Deno.test("aggregate runnable sources include all implemented sources for a supplier", () => {
  const refs = listAggregateRunnableSourceRefs("notubiz");
  const implementedNotubizRefs = listImplementedCatalogSources()
    .filter((source) => source.supplier === "notubiz")
    .map((source) => source.sourceRef);

  assert(refs.length > 0, "aggregate import should still have runnable sources");
  assert(
    refs.every((ref) => ref.startsWith("notubiz:")),
    "aggregate import should currently exclude ibabs sources",
  );
  assert(
    JSON.stringify(refs) === JSON.stringify(implementedNotubizRefs),
    "aggregate import should not silently drop implemented notubiz sources",
  );
});

Deno.test("admin source options expose supplier aggregate choices", () => {
  const options = listAggregateAdminSourceOptions();
  const refs = options.map((option) => option.sourceRef);

  assert(refs.includes("__supplier__:notubiz"), "expected aggregate notubiz option");
  assert(refs.includes("__supplier__:ibabs"), "expected aggregate ibabs option");
  assert(
    options.every((option) => option.isAggregate),
    "aggregate source options should be marked as aggregate",
  );
});

/** A withdrawn source keeps its indexed data, so it must stay reprojectable.
 *
 * Dongen is withdrawn from importing because Notubiz reports the organisation
 * as non-active, but its entities are in the export log and answer searches
 * today. Enqueuing the v3 reindex rejected it outright, which would have
 * dropped a municipality out of search the moment the new index started
 * serving -- silently, with nothing failing. */
Deno.test("a source that is no longer imported can still be reprojected", () => {
  let importThrew = false;
  try {
    getSource("dongen");
  } catch {
    importThrew = true;
  }
  assert(importThrew, "dongen is not runnable for imports");

  const projectable = getProjectableSource("dongen");
  assert(projectable.key === "dongen", "but a reindex can still resolve it");
});

Deno.test("an unknown source is unknown to both lookups", () => {
  for (const [name, lookup] of [
    ["getSource", getSource],
    ["getProjectableSource", getProjectableSource],
  ] as const) {
    let threw = false;
    try {
      lookup("bestaatniet999");
    } catch {
      threw = true;
    }
    assert(threw, `${name} should reject an unknown key`);
  }
});

Deno.test("every municipality carries its own well-formed CBS code", () => {
  // VNG's weekly check normalises municipalities by CBS code, so a gemeente
  // without one drops out of the coverage count (Dordrecht did until
  // September 2026). The Amsterdam stadsdelen are a deliberate share: they
  // are parts of GM0363, not municipalities of their own. A second source
  // system of the same municipality (Landgraaf: Notubiz and iBabs) is the
  // other, and says so with `partOfSourceKey`.
  const byCode = new Map<string, string[]>();
  for (const source of listCatalogSources()) {
    if (source.organizationType !== "gemeente") continue;
    if (source.partOfSourceKey) {
      const parent = getCatalogSourceByKey(source.partOfSourceKey);
      if (parent.cbsId === source.cbsId) continue;
    }
    assert(source.cbsId, `${source.key} has no CBS code`);
    assert(/^GM\d{4}$/.test(source.cbsId), `${source.key} has malformed CBS code ${source.cbsId}`);
    byCode.set(source.cbsId, [...(byCode.get(source.cbsId) ?? []), source.key]);
  }
  for (const [code, keys] of byCode) {
    const shared = keys.filter((key) => key !== "amsterdam" && !key.startsWith("amsterdam_"));
    assert(
      keys.length === 1 || shared.length === 0,
      `CBS code ${code} is shared by ${keys.join(", ")}`,
    );
  }
  assert(getCatalogSourceByKey("dordrecht").cbsId === "GM0505", "expected Dordrecht's CBS code");
});

Deno.test("hyphenated municipalities are labelled with their official name", () => {
  // The label is what a reader or a program looks an organization up by (#372).
  assert(getCatalogSourceByKey("neder-betuwe").label === "Neder-Betuwe", "hyphen kept");
  assert(
    getCatalogSourceByKey("kaag_en_brasssem").label === "Kaag en Braassem",
    "typo only in key",
  );
});
