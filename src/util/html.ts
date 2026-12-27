/** Turn a supplier's HTML fragment into plain text.
 *
 * A vote breakdown is stored as published rather than parsed into counts — the phrasing differs
 * per municipality ("Stemmen voor: 23 CDA, AL, SGP…", "Stemmen voor: 27 -
 * overige fracties") and a misread vote count is worse than an unparsed
 * sentence. Tags are stripped because this ends up in the web UI, where
 * rendering supplier HTML would be an injection risk. */
export function htmlToText(value: string): string {
  return value
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/p>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .join("\n");
}
