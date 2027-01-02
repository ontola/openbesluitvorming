import { assert, assertEquals } from "jsr:@std/assert";
import { pdfSourceErrorResponse } from "../web/pdf_source.ts";

Deno.test("a PDF the supplier refuses is a 502 that says so", async () => {
  for (const status of [400, 403, 404]) {
    const response = pdfSourceErrorResponse(status, false);
    assertEquals(response.status, 502);
    const body = await response.json();
    assertEquals(body.code, "pdf_fetch_failed");
    assertEquals(body.source_status, status);
    assert(body.error.includes("niet beschikbaar bij de bron"), body.error);
    assert(!body.error.includes("verwijderd"), "a refusal does not prove a removal");
  }
});

Deno.test("a failure of our own storage or a passing one is not blamed on the source", async () => {
  for (const [status, own] of [
    [404, true],
    [429, false],
    [503, false],
  ] as const) {
    const body = await pdfSourceErrorResponse(status, own).json();
    assert(!body.error.includes("bron"), `${status}: ${body.error}`);
  }
});
