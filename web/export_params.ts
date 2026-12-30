import type { ExportFilter } from "../src/exports/log.ts";
import type { ExportChangeRecord } from "../src/types.ts";
import { toNdjson } from "../src/exports/ndjson.ts";
import { apiError } from "./api_errors.ts";

const ENTITY_TYPES = [
  "Meeting",
  "Document",
  "Motion",
  "Recording",
  "Committee",
  "Party",
  "Person",
] as const;

/** A bare date (midnight UTC) or a date with a time and a zone. A time without
 * a zone is refused: the caller and the server would read it differently. */
const SINCE_PATTERN = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2}))?$/;

export interface ExportOptions {
  filter: ExportFilter;
  includePayload: boolean;
}

function invalidFilter(message: string, hint: string): Response {
  return apiError("invalid_export_filter", 400, message, { hint });
}

function parseSince(raw: string): string | null {
  if (!SINCE_PATTERN.test(raw)) {
    return null;
  }
  const time = new Date(raw);
  // Date rolls 30 February over into March; that is not the date asked for.
  const day = new Date(`${raw.slice(0, 10)}T00:00:00Z`);
  if (Number.isNaN(time.getTime()) || Number.isNaN(day.getTime())) {
    return null;
  }
  return day.toISOString().startsWith(raw.slice(0, 10)) ? time.toISOString() : null;
}

/** The filters of an export call, or the 400 that says which one is wrong. A
 * filter that is quietly ignored returns the whole feed and looks like it
 * worked (#379). */
export function parseExportOptions(
  url: URL,
  feed: "changes" | "snapshot",
): ExportOptions | Response {
  const filter: ExportFilter = {};
  const params = url.searchParams;

  const types = params.get("entity_type");
  if (types !== null) {
    const wanted = types.split(",").map((type) => type.trim().toLowerCase());
    const known = ENTITY_TYPES.filter((type) => wanted.includes(type.toLowerCase()));
    if (known.length !== new Set(wanted).size) {
      return invalidFilter(
        `Onbekend entity_type "${types}".`,
        `Kies uit ${ENTITY_TYPES.join(", ")}; meer dan één mag, gescheiden door een komma.`,
      );
    }
    filter.entityTypes = known;
  }

  const payload = params.get("payload");
  if (payload !== null && payload !== "none") {
    return invalidFilter(
      `Onbekende waarde "${payload}" voor payload.`,
      "Alleen payload=none bestaat; laat de parameter weg voor volledige records.",
    );
  }

  for (const name of ["since", "op"]) {
    if (feed === "snapshot" && params.has(name)) {
      return invalidFilter(
        `Parameter ${name} bestaat niet op /api/export/snapshot.`,
        "Gebruik hem op /api/export/changes; de snapshot is de huidige stand.",
      );
    }
  }

  const op = params.get("op");
  if (op !== null) {
    if (op !== "upsert" && op !== "delete") {
      return invalidFilter(`Onbekende op "${op}".`, "Kies upsert of delete.");
    }
    filter.op = op;
  }

  const since = params.get("since");
  if (since !== null) {
    const parsed = parseSince(since);
    if (!parsed) {
      return invalidFilter(
        `Ongeldige since "${since}".`,
        "Gebruik een datum of een tijdstip met zone, zoals 2026-12-01 of 2026-12-01T08:00:00Z.",
      );
    }
    filter.since = parsed;
  }

  return { filter, includePayload: payload === null };
}

function acceptsGzip(request: Request): boolean {
  return (request.headers.get("accept-encoding") ?? "").split(",").some((part) => {
    const [coding, ...params] = part.trim().toLowerCase().split(";");
    const refused = params.some((param) => /^\s*q=0(\.0*)?\s*$/.test(param));
    return coding.trim() === "gzip" && !refused;
  });
}

/** One page of the export as NDJSON. Compressed here, because the proxy's
 * `encode` does not know this content type and passed it through at five to
 * fourteen times the size (#379). */
export function exportResponse(
  request: Request,
  records: ExportChangeRecord[],
  options: { includePayload: boolean; headers: Record<string, string> },
): Response {
  const body = toNdjson(
    options.includePayload
      ? records
      : records.map(({ payload: _payload, ...envelope }) => envelope),
  );
  const headers: Record<string, string> = {
    "content-type": "application/x-ndjson; charset=utf-8",
    vary: "Accept-Encoding",
    ...options.headers,
  };
  if (!body || !acceptsGzip(request)) {
    return new Response(body, { headers });
  }
  return new Response(new Blob([body]).stream().pipeThrough(new CompressionStream("gzip")), {
    headers: { ...headers, "content-encoding": "gzip" },
  });
}
