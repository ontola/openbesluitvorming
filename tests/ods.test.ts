// The ops store opens its database from WOOZI_KV_PATH on first use.
Deno.env.set("WOOZI_KV_PATH", await Deno.makeTempFile({ suffix: ".sqlite3" }));

import { OdsExtractor } from "../src/ods/extractor.ts";
import { normalizeOdsMeeting } from "../src/ods/normalize.ts";
import { isPublicHttpsUrl, parseOdsSources } from "../src/ods/sources.ts";
import { memoryOdsState, sqliteOdsState } from "../src/ods/state.ts";
import type { ExtractedEntity, OdsSourceDefinition } from "../src/types.ts";
import { handleOdsPing } from "../web/ods_ping.ts";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function equal(actual: unknown, expected: unknown, message: string): void {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) throw new Error(`${message}: expected ${e}, got ${a}`);
}

const BASE = "https://raad.example.nl/sync-feed/abc";

const source: OdsSourceDefinition = {
  key: "eemdal",
  label: "Eemdal",
  supplier: "ods",
  organizationType: "gemeente",
  allmanakId: 0,
  cbsId: "GM9999",
  serviceUrl: BASE,
};

const key = (id: string) => ({ organisatiecode: "gm9999", bronidentificatie: id });

const meeting = (id: string, naam: string, aanvang = "2026-12-28T19:30:00Z") => ({
  op: "upsert",
  resourceType: "Vergadering",
  resource: key(id),
  data: {
    naam,
    geplandeaanvang: aanvang,
    vergaderstatus: "gepland",
    georganiseerddoorgremium: { gremiumidentificatie: "raad", gremiumnaam: "Gemeenteraad" },
  },
});
const item = (id: string, meetingId: string, naam: string, volgnummer: number) => ({
  op: "upsert",
  resourceType: "Agendapunt",
  resource: key(id),
  data: {
    agendapuntnaam: naam,
    vergadering: { bronidentificatie: meetingId },
    volgnummer: String(volgnummer),
    geplandvolgnummer: String(volgnummer),
  },
});
const doc = (id: string, meetingId: string, itemId: string, titel: string) => ({
  op: "upsert",
  resourceType: "Informatieobject",
  resource: key(id),
  data: {
    titel,
    webpaginalink: `https://raad.example.nl/stuk/${id}`,
    omschrijving: `Tekst van ${titel}`,
    informatieobjecttype: "raadsvoorstel",
    vergaderingen: [{ bronidentificatie: meetingId }],
    agendapunten: [{ bronidentificatie: itemId }],
  },
});

/** A feed in memory: the snapshot holds `snapshot`, the feed `feed` after it. */
function fakeFeed(snapshot: unknown[], feed: unknown[]) {
  const requests: string[] = [];
  const fetcher = (input: string | URL | Request) => {
    const url = new URL(String(input));
    requests.push(url.pathname + url.search);
    const json = (body: unknown) => Promise.resolve(Response.json(body));
    if (url.pathname.endsWith("/snapshot")) {
      return json({ records: snapshot, feedCursor: "c0", hasMore: false });
    }
    if (url.pathname.endsWith("/feed")) {
      const after = Number((url.searchParams.get("cursor") ?? "c0").slice(1));
      const rows = feed.slice(after, after + 2);
      const next = after + rows.length;
      return json({ records: rows, cursor: `c${next}`, hasMore: next < feed.length });
    }
    return json({ feedUrl: `${BASE}/feed`, snapshotUrl: `${BASE}/snapshot` });
  };
  return { fetcher: fetcher as typeof fetch, requests, feed };
}

async function run(extractor: OdsExtractor) {
  const entities: ExtractedEntity[] = [];
  const bundle = await extractor.extractForDateRange(source, "2027-06-01", "2027-06-01", {
    onEntity: (entity) => {
      entities.push(entity);
    },
  });
  return { bundle, entities };
}

Deno.test("parseOdsSources needs a public https service document", () => {
  equal(parseOdsSources(undefined), [], "no sources");
  const [parsed] = parseOdsSources(JSON.stringify([{ key: "eemdal", serviceUrl: BASE }]));
  equal(parsed.serviceUrl, BASE, "service url");
  equal(parsed.organizationType, "gemeente", "default type");
  for (const serviceUrl of ["http://raad.example.nl/x", "https://10.0.0.2/x", "https://quickwit"]) {
    let threw = false;
    try {
      parseOdsSources(JSON.stringify([{ key: "eemdal", serviceUrl }]));
    } catch {
      threw = true;
    }
    assert(threw, `refuses ${serviceUrl}`);
  }
  assert(!isPublicHttpsUrl("https://user:pw@raad.example.nl/"), "no credentials in a url");
});

Deno.test("normalizeOdsMeeting builds the agenda from separate records", async () => {
  const m = meeting("m1", "Raadsvergadering");
  const result = await normalizeOdsMeeting(
    source,
    { bronId: "m1", data: m.data },
    [
      { bronId: "i2", data: item("i2", "m1", "Tweede", 2).data },
      { bronId: "i1", data: item("i1", "m1", "Eerste", 1).data },
    ],
    [
      {
        bronId: "d1",
        data: {
          ...doc("d1", "m1", "i2", "Voorstel").data,
          bestandsurl: "https://raad.example.nl/f/voorstel.pdf",
        },
      },
    ],
  );
  assert(result, "a meeting");
  const { meeting: entity, documents, committee } = result;
  equal(
    entity.agenda?.map((i) => i.title),
    ["Eerste", "Tweede"],
    "agenda order",
  );
  equal(
    entity.agenda?.[1].documents?.map((d) => d.name),
    ["Voorstel"],
    "document on its item",
  );
  equal(entity.attachment, [documents[0].id], "attachment");
  equal(documents[0].original_url, "https://raad.example.nl/f/voorstel.pdf", "file");
  equal(documents[0].file_name, "voorstel.pdf", "file name");
  equal(documents[0].md_text, undefined, "the file's text wins");
  equal(committee?.classification, ["Council"], "the raad is the council");
  assert(entity.id.startsWith("meeting:ods:gemeente:eemdal:"), `scoped id ${entity.id}`);

  const withoutStart = await normalizeOdsMeeting(
    source,
    { bronId: "m2", data: { naam: "x" } },
    [],
    [],
  );
  equal(withoutStart, null, "no meeting without a start");
});

Deno.test("OdsExtractor reads the snapshot, then the feed from its cursor", async () => {
  const state = memoryOdsState();
  const feed = fakeFeed(
    [meeting("m1", "Raad"), item("i1", "m1", "Opening", 1), doc("d1", "m1", "i1", "Voorstel")],
    [],
  );
  const extractor = new OdsExtractor({
    state: () => state,
    storage: () => Promise.resolve(undefined),
    fetcher: feed.fetcher,
  });

  const first = await run(extractor);
  equal(first.bundle.stats.issue_count, 0, "no issues");
  equal(
    first.entities.map((e) => e.type),
    ["Committee", "Meeting", "Document"],
    "entities",
  );
  await first.bundle.ods.commit();
  equal(await state.cursor(), { feedCursor: "c0" }, "cursor after the snapshot");
  assert(
    feed.requests.some((r) => r.endsWith("/snapshot")),
    "read the snapshot",
  );

  // A changed item rebuilds its meeting; nothing else is emitted.
  feed.feed.push(item("i1", "m1", "Opening en mededelingen", 1));
  feed.requests.length = 0;
  const second = await run(extractor);
  assert(!feed.requests.some((r) => r.endsWith("/snapshot")), "no second snapshot");
  const rebuilt = second.entities.find((e) => e.type === "Meeting");
  assert(rebuilt && rebuilt.type === "Meeting", "the meeting again");
  equal(rebuilt.agenda?.[0].title, "Opening en mededelingen", "new title");
  await second.bundle.ods.commit();
  equal(await state.cursor(), { feedCursor: "c1" }, "cursor moved");

  // Nothing new: nothing emitted.
  const third = await run(extractor);
  equal(third.entities.length, 0, "nothing new");
});

Deno.test("OdsExtractor turns delete and redact into retractions", async () => {
  const state = memoryOdsState();
  const feed = fakeFeed(
    [
      meeting("m1", "Raad"),
      item("i1", "m1", "Opening", 1),
      doc("d1", "m1", "i1", "Voorstel"),
      doc("d2", "m1", "i1", "Bijlage"),
      meeting("m2", "Commissie"),
    ],
    [
      {
        op: "delete",
        resourceType: "Informatieobject",
        resource: key("d1"),
        verwijderreden: "niet_langer_openbaar",
      },
      { op: "redact", resourceType: "Vergadering", resource: key("m2") },
    ],
  );
  const extractor = new OdsExtractor({
    state: () => state,
    storage: () => Promise.resolve(undefined),
    fetcher: feed.fetcher,
  });
  const { bundle, entities } = await run(extractor);
  equal(bundle.ods.retractDocuments.length, 1, "one document");
  assert(bundle.ods.retractDocuments[0].entityId.startsWith("document:ods:"), "document id");
  assert(bundle.ods.retractDocuments[0].meetingId.startsWith("meeting:ods:"), "with its meeting");
  equal(bundle.ods.retractMeetings.length, 1, "one meeting");
  const m1 = entities.find((e) => e.type === "Meeting");
  assert(m1 && m1.type === "Meeting", "m1 rebuilt");
  equal(m1.attachment?.length, 1, "without the withdrawn document");
  equal(entities.filter((e) => e.type === "Meeting").length, 1, "m2 is not emitted");

  // Nothing is stored before commit, so a failed run reads it all again.
  equal(state.records.size, 0, "nothing stored yet");
  await bundle.ods.commit();
  equal(state.records.size, 3, "m1, i1 and d2 kept");
});

Deno.test("the ODS state survives in the ops SQLite", async () => {
  const state = sqliteOdsState("eemdal");
  equal(await state.cursor(), null, "no cursor yet");
  await state.setCursor({ feedCursor: "abc" });
  await state.put("Vergadering", "m1", { naam: "Raad" });
  equal(await state.cursor(), { feedCursor: "abc" }, "cursor");
  equal(await state.list("Vergadering"), [{ bronId: "m1", data: { naam: "Raad" } }], "list");
  await state.put("Vergadering", "m1", null);
  equal(await state.get("Vergadering", "m1"), null, "deleted");
});

Deno.test("a ping queues a run for a feed we follow, and only that", async () => {
  const created: unknown[] = [];
  const deps = {
    findSource: (url: string) =>
      url.startsWith(BASE)
        ? {
            key: "eemdal",
            label: "Eemdal",
            organizationType: "gemeente" as const,
            serviceUrl: BASE,
          }
        : undefined,
    findActive: () => Promise.resolve(null),
    create: (run: unknown) => {
      created.push(run);
      return Promise.resolve(run as never);
    },
  };
  const ping = (body: string) =>
    handleOdsPing(new Request("https://x/api/ods/ping", { method: "POST", body }), deps);

  equal((await ping(JSON.stringify({ feedUrl: `${BASE}/feed` }))).status, 202, "queued");
  equal(created.length, 1, "one run");
  equal((created[0] as { supplier: string }).supplier, "ods", "an ods run");
  equal(
    (await ping(JSON.stringify({ feedUrl: "https://elders.example.nl/feed" }))).status,
    404,
    "unknown",
  );
  equal((await ping("nope")).status, 400, "not json");
  equal(created.length, 1, "nothing else queued");
});
