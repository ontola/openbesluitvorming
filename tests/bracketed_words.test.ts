import { assertEquals } from "jsr:@std/assert";
import { unwrapBracketedWords } from "../web/bracketed_words.ts";
import { selectPages } from "../web/entity_pages.ts";

Deno.test("brackets around raised words are undone (#307)", () => {
  assertEquals(
    unwrapBracketedWords(
      "gedaan. Op [21 ] [november ] [2025 ] [heeft ] [u ] verzocht\n[Het ] gaat",
    ),
    "gedaan. Op 21 november 2025 heeft u verzocht\nHet gaat",
  );
  assertEquals(selectPages([{ page_number: 1, markdown: "Op [21 ] mei" }], { first: 1, last: 1 }), [
    { pageNumber: 1, markdown: "Op 21 mei" },
  ]);
});

Deno.test("brackets that belong to the text stay", () => {
  for (const text of [
    "zie noot [1] en [2]",
    "[naam raadslid], [in te vullen]",
    "[www.kerkrade.nl](https://www.kerkrade.nl)",
    "[met spatie ](https://example.org)",
    "- [ ] akkoord",
    "- [x] akkoord",
    "| [a | b ] |".replace(" ]", "]"),
  ]) {
    assertEquals(unwrapBracketedWords(text, { isFragment: true }), text);
  }
});

Deno.test("a fragment cut inside a bracketed word loses the half bracket", () => {
  assertEquals(
    unwrapBracketedWords("november ] [2025 ] [heeft ] <b>[Woo-verzoek ]</b> [correct", {
      isFragment: true,
    }),
    "november 2025 heeft <b>Woo-verzoek </b> correct",
  );
});
