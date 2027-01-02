import { apiError } from "./api_errors.ts";

/** The host a PDF is fetched from answered, but not with the PDF. */
export class PdfSourceError extends Error {
  constructor(readonly status: number) {
    super(`PDF ophalen mislukt: ${status}`);
    this.name = "PdfSourceError";
  }
}

/** Answers that are about this file. The rest, such as 408, 416 or 429, are
 * about the request or the moment. */
const REFUSED = new Set([400, 401, 403, 404, 410]);

/** 502 for a PDF its host did not hand over.
 *
 * About one document in twenty has no copy in our storage and is read from the
 * supplier every time. Suppliers answer 400, 403 or 404 for some of those. The
 * page images reported that as our own failure, a 500 (2 January 2027).
 *
 * The text does not say the document was removed: a refusal does not tell, and
 * the nightly revalidation is what decides that. */
export function pdfSourceErrorResponse(status: number, fromOwnStorage: boolean): Response {
  const message =
    REFUSED.has(status) && !fromOwnStorage
      ? "Deze PDF is op dit moment niet beschikbaar bij de bron."
      : "De PDF kon niet worden opgehaald. Probeer het later opnieuw.";
  return apiError("pdf_fetch_failed", 502, message, { source_status: status });
}
