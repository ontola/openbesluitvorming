import { MeetingIndex } from "../src/motions/normalize.ts";
import { normalizeNotubizMotion } from "../src/notubiz/motions.ts";
import { normalizeNotubizMeeting } from "../src/notubiz/normalize.ts";
import {
  extractNotubizVotings,
  motionKeyOf,
  motionKeyOfItem,
  type NotubizVoting,
  NotubizVotingIndex,
} from "../src/notubiz/votings.ts";
import { canonicalAgendaItemId } from "../src/ids.ts";
import { getNotubizSource } from "../src/sources/index.ts";
import type { NotubizModuleItem } from "../src/types.ts";

function assertEquals<T>(actual: T, expected: T, message: string): void {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(
      `${message}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
    );
  }
}

// Meeting 1394807 of Provinciale Staten Overijssel (9 December 2026), fetched
// with version=1.20.0; trimmed to two agenda items and six votes per voting.
const rawResponse = JSON.parse(
  await Deno.readTextFile(
    new URL("./fixtures/notubiz_overijssel_meeting_votings.json", import.meta.url),
  ),
);
const rawMeeting = rawResponse.meeting;
const source = getNotubizSource("overijssel");
const motionModule = { id: 6, name: "Moties" };

/** A module item in the shape the Overijssel Moties module returns. */
function moduleItem(
  id: number,
  title: string,
  agendaItem: number,
  extra: NotubizModuleItem["attributes"] = [],
): NotubizModuleItem {
  return {
    id,
    permission_group: "public",
    attributes: [
      { id: 15, label: "Datum", values: [{ meta_data: null, content: "2026-12-09 00:00:00" }] },
      { id: 45, label: "Type        ", values: [{ meta_data: null, content: "Motie" }] },
      { id: 1, label: "Titel", values: [{ meta_data: null, content: title }] },
      {
        id: 54,
        label: "Ingediend in",
        values: [
          {
            meta_data: { reference_model: "agenda_item", label: "Statenvoorstel" },
            content: agendaItem,
          },
        ],
      },
      ...extra,
    ],
  } as NotubizModuleItem;
}

function indexedRun() {
  const meeting = normalizeNotubizMeeting(source, { attributes: {} }, rawMeeting);
  const meetings = new MeetingIndex();
  meetings.add(meeting);
  const votings = new NotubizVotingIndex();
  votings.add(extractNotubizVotings(source, rawMeeting));
  return { meeting, meetings, votings };
}

Deno.test("motion keys are read from the three provinces' title formats", () => {
  // Overijssel: same prefix on vote and module item.
  assertEquals(motionKeyOf("PS26-M115 Geen bos tegen wil van gemeenten (FVD e.a.)"), "M:115", "M");
  assertEquals(motionKeyOf("PS26-A83 Iets versie 2"), "A:83", "A");
  assertEquals(motionKeyOf("PS26-MV27 Vreemd"), "MV:27", "MV");
  // Overijssel before April 2026, numbered per meeting.
  assertEquals(motionKeyOf("M3 Realistischer begroten (JA21) | INGETROKKEN"), "M:3", "bare M");
  assertEquals(motionKeyOf("MV2 Vaarsnelheden Kanaal Almelo-De Haandrik (PVV)"), "MV:2", "bare MV");
  assertEquals(motionKeyOf("Mobiliteitsvisie 2030"), undefined, "a word is not a number");
  // Overijssel votes 2023 to 2025 name the code in the title.
  assertEquals(motionKeyOf("Motie (M1): Honeyhighway erin (D66 e.a.)"), "M:1", "Motie (M1):");
  assertEquals(
    motionKeyOf("Motie M12: Concept Gebiedsprogramma's niet bindend"),
    "M:12",
    "Motie M12:",
  );
  assertEquals(
    motionKeyOf("Motie (MV1) De lasten? Dan ook de lusten! (CU e.a.) "),
    "MV:1",
    "Motie (MV1)",
  );
  assertEquals(motionKeyOf("Motie MV5: Openbaar vragenuur (D66)"), "MV:5", "Motie MV5:");
  assertEquals(
    motionKeyOf("Amendement (A1): Leefbaarheid Engbertsdijksvenen (CDA e.a.) "),
    "A:1",
    "Amendement (A1):",
  );
  assertEquals(
    motionKeyOf("Amendement A1: Verlaging maximumsnelheid N760"),
    "A:1",
    "Amendement A1:",
  );
  assertEquals(
    motionKeyOf("PS26-M_ Zuinig op bestaand bos (SP) | AANGEKONDIGD"),
    undefined,
    "placeholder",
  );
  // Zuid-Holland: worded on the vote, number field on the item.
  assertEquals(motionKeyOf("motie 1874 - Witte (CU) - alleen voorstel"), "M:1874", "ZH motie");
  assertEquals(
    motionKeyOf("amendement 950 - Neijenhuis (D66) - ambitie"),
    "A:950",
    "ZH amendement",
  );
  assertEquals(motionKeyOf("7779 Statenvoorstel Vervolguitwerking SANE"), undefined, "proposal");
  assertEquals(
    motionKeyOfItem("heldere ambitie ammoniak emissieplafond", "Amendement", "950"),
    "A:950",
    "ZH item",
  );
  // Fryslân: three spellings of the same number.
  assertEquals(motionKeyOf("Moasje 1 (GrienLinks, D66 en SP): Inzicht"), "M:1", "FY bare");
  assertEquals(motionKeyOf("Moasje (13): Wylp (FNP en GrienLinks)"), "M:13", "FY parenthesised");
  assertEquals(motionKeyOf("Amendemint 2 (PvdD, D66): Takomst"), "A:2", "FY amendemint");
  assertEquals(
    motionKeyOf("06 Moasje 01 - Inzicht in Fries drugsgebruik - GrienLinks"),
    "M:1",
    "FY item",
  );
  assertEquals(motionKeyOf("Moasje frjemd FNP oer 'Frysk Boppe'"), undefined, "unnumbered");
  assertEquals(motionKeyOf("Statenvoorstel Monitor 2026-II"), undefined, "no motion");
});

Deno.test("votings are read from the meeting and kept out of its agenda", () => {
  const votings = extractNotubizVotings(source, rawMeeting);
  assertEquals(votings.length, 5, "every voting item");
  const m116 = votings.find((voting) => voting.key === "M:116")!;
  assertEquals(m116.result, "aangenomen", "adopted");
  assertEquals(m116.votes.length, 6, "one vote per role");
  assertEquals(
    m116.votes[0],
    {
      option: "tegen",
      voter: "person:notubiz:provincie:overijssel:role-107656",
    },
    "against, voter by role id",
  );
  assertEquals(m116.ancestors, [canonicalAgendaItemId(source, 10703404)], "under its agenda point");
  assertEquals(
    votings.find((voting) => voting.votingId === "428213")?.title,
    "Statenvoorstel bij Rekenkamerrapport Uitbreiding, bescherming en revitalisering; bomen en bos in Overijssel",
    "whitespace in the title collapsed",
  );

  const meeting = normalizeNotubizMeeting(source, { attributes: {} }, rawMeeting);
  const point = meeting.agenda?.find((item) => item.id === canonicalAgendaItemId(source, 10703404));
  assertEquals(point?.agenda_items, undefined, "a voting is not an agenda item");
});

Deno.test("a Notubiz motion gets the votes, tally and outcome of its voting", () => {
  const { meetings, votings } = indexedRun();
  const motion = normalizeNotubizMotion(
    source,
    motionModule,
    moduleItem(
      1237207,
      "PS26-M116 Doelstelling uitbreiding bos bijstellen naar een realistisch aantal ha (SGP e.a.) | AANGENOMEN",
      10703404,
    ),
    meetings,
    votings,
  );
  assertEquals(motion.meeting, "meeting:notubiz:provincie:overijssel:1394807", "linked meeting");
  assertEquals(motion.tally, { in_favour: 3, against: 3 }, "tally from the votes");
  assertEquals(motion.votes?.length, 6, "votes attached");
  assertEquals(motion.result, "aangenomen", "outcome");

  // Overijssel leaves the outcome field empty on most voted motions; the
  // vote's own result fills it.
  const noStatus = normalizeNotubizMotion(
    source,
    motionModule,
    moduleItem(1237057, "PS26-M115 Geen bos tegen wil van gemeenten (FVD e.a.)", 10703404),
    meetings,
    votings,
  );
  assertEquals(noStatus.status, undefined, "no status in the registry");
  assertEquals(noStatus.result, "verworpen", "result from the voting");

  // The registry's own outcome stays primary.
  const ownStatus = normalizeNotubizMotion(
    source,
    motionModule,
    moduleItem(1237248, "PS26-M117 Zuinig op bestaand bos (SP)", 10703404, [
      { id: 62, label: "Uitslag", values: [{ meta_data: null, content: "Aangenomen" }] },
    ]),
    meetings,
    votings,
  );
  assertEquals(ownStatus.result, "aangenomen", "status field wins over the vote");
  assertEquals(ownStatus.tally, { in_favour: 3, against: 3 }, "votes still attached");
});

Deno.test("a motion without a matching voting is left as it was", () => {
  const { meetings, votings } = indexedRun();
  const withdrawn = normalizeNotubizMotion(
    source,
    motionModule,
    moduleItem(1, "PS26-M114 Ingetrokken motie | INGETROKKEN", 10703404),
    meetings,
    votings,
  );
  assertEquals(withdrawn.votes, undefined, "no votes");
  assertEquals(withdrawn.tally, undefined, "no tally");
  assertEquals(withdrawn.result, undefined, "no outcome invented");

  // The same number in a meeting this run did not see is not matched.
  const elsewhere = normalizeNotubizMotion(
    source,
    motionModule,
    moduleItem(2, "PS26-M115 Geen bos tegen wil van gemeenten (FVD e.a.)", 999),
    new MeetingIndex(),
    votings,
  );
  assertEquals(elsewhere.votes, undefined, "only votes from the motion's own meeting");
});

Deno.test("duplicate and per-agenda-item numbers resolve to the deciding vote", () => {
  const meeting = "meeting:notubiz:provincie:fryslan:1";
  const vote = (
    votingId: string,
    parent: string,
    order: number,
    votes: number,
    result?: NotubizVoting["result"],
  ): NotubizVoting => ({
    votingId,
    title: "",
    key: "M:1",
    result,
    votes: Array.from({ length: votes }, () => ({ option: "voor" as const })),
    meeting,
    ancestors: [parent],
    order,
  });
  const index = new NotubizVotingIndex();
  index.add([
    vote("a", "agenda:6", 1, 3, "aangenomen"),
    vote("b", "agenda:7", 2, 4, "verworpen"),
    // Zuid-Holland repeats a vote as an empty duplicate.
    vote("c", "agenda:7", 3, 0),
  ]);

  assertEquals(
    index.find({ key: "M:1", meeting, agendaItems: ["agenda:6"] })?.votingId,
    "a",
    "Fryslân numbers per agenda item: the motion's own item decides",
  );
  assertEquals(
    index.find({ key: "M:1", meeting, agendaItems: ["agenda:7"] })?.votingId,
    "b",
    "an empty duplicate never wins",
  );
  assertEquals(
    index.find({ key: "M:1", meeting, agendaItems: ["agenda:9"] }),
    undefined,
    "ambiguous across agenda items: no match",
  );
});

Deno.test("a run reads module items per date chunk and attaches the meeting's votes (#458)", async () => {
  const { NotubizMeetingExtractor } = await import("../src/notubiz/extractor.ts");
  const moduleCalls: Array<[string, string]> = [];
  const extractor = new NotubizMeetingExtractor(
    {
      getOrganizationAttributes: async () => ({ attributes: {} }),
      listEvents: async (_org: number, from: string) => ({
        events:
          from <= "2026-12-09" && from > "2026-09-01"
            ? [{ id: 1394807, type: "meeting", permission_group: "public" }]
            : [],
        pagination: { has_more_pages: false },
      }),
      getMeeting: async () => rawResponse,
      listMedia: async () => [],
      listModules: async () => [motionModule],
      listModuleItems: async (_org: number, _module: number, from: string, to: string) => {
        moduleCalls.push([from, to]);
        return from <= "2026-12-09" && to >= "2026-12-09"
          ? [moduleItem(1237207, "PS26-M116 Doelstelling | AANGENOMEN", 10703404)]
          : [];
      },
      downloadDocument: async () => new TextEncoder().encode("Ingekomen stukken."),
    } as never,
    async () => undefined,
  );

  const extraction = await extractor.extractForDateRange(source, "2026-01-01", "2026-12-24");
  assertEquals(moduleCalls.length, 4, "a year in four quarterly requests, not one");
  const motion = extraction.motions?.find((entity) => entity.id.endsWith(":1237207"));
  assertEquals(motion?.tally, { in_favour: 3, against: 3 }, "the motion carries its vote");
});
