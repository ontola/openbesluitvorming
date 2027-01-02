import { assertEquals } from "jsr:@std/assert";
import { agendaItemsOfDocument } from "../web/agenda_items.ts";
import { findTranscriptSegment } from "../web/transcript_moment.ts";

const segments = [
  { start_seconds: 4, end_seconds: 120, text: "Goedenavond, welkom. We beginnen met de agenda" },
  { start_seconds: 120, end_seconds: 240, text: "en daarna in beperkte mate D'66 & de brief." },
  { start_seconds: 240, end_seconds: 360, text: "Ook hier in beperkte mate, zegt de wethouder." },
];
const startOf = (html: string) => findTranscriptSegment(html, segments)?.start_seconds;

Deno.test("a spoken fragment is placed in its segment (#421)", () => {
  assertEquals(startOf("daarna in <b>beperkte</b> <b>mate</b> D&#39;66 &amp; de"), 120);
  assertEquals(startOf("hier in <b>beperkte</b> <b>mate</b>, zegt"), 240, "the words around it");
});

Deno.test("a fragment across two segments goes by the matched words", () => {
  assertEquals(startOf("met de agenda en daarna in <b>beperkte</b> mate"), 120);
  assertEquals(startOf("met de <b>agenda</b> en daarna"), 4);
});

Deno.test("a match outside the spoken text has no time", () => {
  assertEquals(startOf("4 Beschikbaarstelling <b>krediet</b>"), undefined);
  assertEquals(startOf(""), undefined);
  assertEquals(findTranscriptSegment("<b>agenda</b>", []), undefined);
});

Deno.test("a document finds the agenda items that list it (#424)", () => {
  const document = (id: string) => ({ id, name: id });
  const agenda = [
    { id: "a1", number: "1", title: "Opening" },
    { id: "a2", number: "2", title: "Begroting", documents: [document("d1"), document("d2")] },
    { id: "a3", title: "Moties", agenda_items: [{ id: "a4", documents: [document("d1")] }] },
  ];
  assertEquals(agendaItemsOfDocument(agenda, "d1"), [
    { id: "a2", number: "2", title: "Begroting" },
    { id: "a4", number: undefined, title: undefined },
  ]);
  assertEquals(agendaItemsOfDocument(agenda, "d3"), []);
  assertEquals(agendaItemsOfDocument(undefined, "d1"), []);
});
