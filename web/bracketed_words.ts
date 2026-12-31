/** Undo the brackets our PDF extractor puts around raised text (#307).
 *
 * pymupdf4llm writes a superscript span as `[text ]`, so a footnote mark is
 * told apart from the word before it. In a PDF with a hidden OCR layer, which
 * is what redaction tools leave behind, half the words sit a little above the
 * line and came out as `Op [21 ] [november ] [2025 ]`. The space before the
 * closing bracket gives them away: brackets a writer typed, footnote marks and
 * links do not have it. Done when reading, so stored texts need no new
 * extraction.
 *
 * A search fragment can be cut in the middle of such a word; when it held
 * others, the half bracket at either end goes too. */
export function unwrapBracketedWords(text: string, options: { isFragment?: boolean } = {}): string {
  const unwrapped = text.replaceAll(/\[([^[\]\n]*[^[\]\s]) \](?!\() ?/g, "$1 ");
  if (!options.isFragment || unwrapped === text) {
    return unwrapped;
  }
  return unwrapped.replace(/^([^[\]\n]*) \] ?/, "$1 ").replace(/\[([^[\]\n]*)$/, "$1");
}
