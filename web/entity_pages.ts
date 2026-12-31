import type { DocumentPageChunk } from "../src/types.ts";
import { unwrapBracketedWords } from "./bracketed_words.ts";

export interface PageRange {
  first: number;
  last: number;
}

/** Reads `pages=3` or `pages=3-5`. Null when it is neither. */
export function parsePageRange(value: string): PageRange | null {
  const match = /^([1-9]\d{0,5})(?:-([1-9]\d{0,5}))?$/.exec(value.trim());
  if (!match) {
    return null;
  }
  const first = Number(match[1]);
  const last = Number(match[2] ?? match[1]);
  return last >= first ? { first, last } : null;
}

/** The asked pages, in order. A range past the end stops at the last page, so
 * "this page and its neighbours" works on the last page too. A page without
 * text comes back empty, so the reader knows it exists. */
export function selectPages(
  chunks: readonly DocumentPageChunk[],
  range: PageRange,
): { pageNumber: number; markdown: string }[] {
  const byNumber = new Map(chunks.map((chunk) => [chunk.page_number, chunk.markdown]));
  const end = Math.min(range.last, Math.max(0, ...byNumber.keys()));
  const pages = [];
  for (let pageNumber = range.first; pageNumber <= end; pageNumber += 1) {
    pages.push({ pageNumber, markdown: unwrapBracketedWords(byNumber.get(pageNumber) ?? "") });
  }
  return pages;
}
