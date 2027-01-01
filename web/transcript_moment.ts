import type { RecordingSegment } from "../src/types.ts";

function words(text: string): string[] {
  return text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
}

/** The transcript segment a search fragment was taken from (#421).
 *
 * The index holds a transcript as one text, so the search engine knows that
 * the words were said, not when. `summaryHtml` is the fragment with the match
 * in `<b>`; where a fragment runs on into the next segment, the match decides.
 * Undefined when the fragment is not spoken text, such as a chapter title. */
export function findTranscriptSegment(
  summaryHtml: string,
  segments: readonly RecordingSegment[],
): RecordingSegment | undefined {
  const plain = (html: string) => html.replaceAll(/<\/?b>/g, "").replaceAll(/&[#\w]+;/g, " ");
  const fragment = words(plain(summaryHtml));
  if (fragment.length === 0) {
    return undefined;
  }
  const beforeMatch = words(plain(summaryHtml.split("<b>")[0]));
  const matchAt = Math.min(
    summaryHtml.includes("<b>") ? beforeMatch.length : 0,
    fragment.length - 1,
  );

  const spoken: string[] = [];
  const segmentEnds: number[] = [];
  for (const segment of segments) {
    for (const word of words(segment.text)) {
      spoken.push(word);
    }
    segmentEnds.push(spoken.length);
  }
  for (let start = 0; start + fragment.length <= spoken.length; start += 1) {
    if (fragment.every((word, offset) => spoken[start + offset] === word)) {
      return segments[segmentEnds.findIndex((end) => start + matchAt < end)];
    }
  }
  return undefined;
}
