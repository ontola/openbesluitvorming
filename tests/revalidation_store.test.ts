// Isolate the ops store singleton in a temp database for this file.
Deno.env.set("WOOZI_KV_PATH", await Deno.makeTempFile({ suffix: ".sqlite3" }));

import {
  forgetRevalidation,
  getRevalidationPosition,
  listConfirmedGoneDocuments,
  listRevalidationSuspects,
  recordRevalidationResult,
  setRevalidationPosition,
} from "../src/ops/store.ts";

function assertEquals(actual: unknown, expected: unknown, message: string): void {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(
      `${message}\n  expected: ${JSON.stringify(expected)}\n  actual:   ${JSON.stringify(actual)}`,
    );
  }
}

Deno.test("the position persists per supplier and clears at the end", async () => {
  assertEquals(await getRevalidationPosition("ibabs"), null, "no position yet");
  const position = { sourceKey: "soest", entityId: "document:ibabs:gemeente:soest:9" };
  await setRevalidationPosition("ibabs", position);
  assertEquals(await getRevalidationPosition("ibabs"), position, "position should persist");
  assertEquals(await getRevalidationPosition("notubiz"), null, "positions are per supplier");
  await setRevalidationPosition("ibabs", null);
  assertEquals(await getRevalidationPosition("ibabs"), null, "the next run starts over");
});

Deno.test("suspects are the documents that were gone, until forgotten", async () => {
  const entityId = "document:parlaeus:gemeente:x:1";
  await recordRevalidationResult(entityId, "parlaeus", "x", "gone", null);
  assertEquals(
    await listRevalidationSuspects("parlaeus"),
    [{ entityId, sourceKey: "x" }],
    "a gone document is a suspect",
  );
  await forgetRevalidation([entityId]);
  assertEquals(await listRevalidationSuspects("parlaeus"), [], "forgotten");
});

Deno.test("a document needs CONFIRM_THRESHOLD consecutive 'gone' runs before it is reported", async () => {
  const entityId = "document:ibabs:gemeente:steenwijkerland:abc-123";
  for (let run = 1; run <= 2; run++) {
    const streak = await recordRevalidationResult(
      entityId,
      "ibabs",
      "steenwijkerland",
      "gone",
      "https://api1.ibabs.eu/publicdownload.aspx?site=Steenwijkerland&id=abc-123",
    );
    assertEquals(streak, run, `streak should be ${run} after run ${run}`);
    const confirmed = await listConfirmedGoneDocuments("ibabs", 3);
    assertEquals(confirmed.length, 0, "must not be confirmed before the 3rd consecutive miss");
  }

  await recordRevalidationResult(
    entityId,
    "ibabs",
    "steenwijkerland",
    "gone",
    "https://api1.ibabs.eu/publicdownload.aspx?site=Steenwijkerland&id=abc-123",
  );
  const confirmed = await listConfirmedGoneDocuments("ibabs", 3);
  assertEquals(confirmed.length, 1, "confirmed after the 3rd consecutive miss");
  assertEquals(confirmed[0].entity_id, entityId, "confirmed entry should be our document");
  assertEquals(confirmed[0].streak, 3, "streak should be 3");
});

Deno.test("a 'live' result resets the streak instead of merely not incrementing it", async () => {
  const entityId = "document:notubiz:gemeente:tilburg:987";
  await recordRevalidationResult(entityId, "notubiz", "tilburg", "gone", "https://api.notubiz.nl/document/987/1");
  await recordRevalidationResult(entityId, "notubiz", "tilburg", "gone", "https://api.notubiz.nl/document/987/1");
  // source republished it (or an earlier miss was a fluke) -- streak must clear, not just pause
  await recordRevalidationResult(entityId, "notubiz", "tilburg", "live", "https://api.notubiz.nl/document/987/1");
  const streakAfterLive = await recordRevalidationResult(
    entityId,
    "notubiz",
    "tilburg",
    "gone",
    "https://api.notubiz.nl/document/987/1",
  );
  assertEquals(streakAfterLive, 1, "streak must restart at 1 after a live result, not resume at 3");
});
