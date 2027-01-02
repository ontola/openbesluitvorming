import { assertEquals, assertNotEquals, assertStringIncludes } from "jsr:@std/assert";
import {
  buildErrorEvent,
  buildFeedbackEvent,
  type ErrorReport,
  type FeedbackReport,
  parseDsn,
  parseStack,
  releaseFromImage,
  ReportThrottle,
  reportError,
  scrubMessage,
} from "../src/error_reporting.ts";
import { createReportsHandler } from "../web/reports.ts";
import { platformName, screenName } from "../web/src/client_context.ts";

const FAKE_DSN = "https://abc123@o1.ingest.example.org/42";

Deno.test("a DSN gives the envelope address; anything else turns reporting off", () => {
  assertEquals(parseDsn(FAKE_DSN), {
    url: "https://o1.ingest.example.org/api/42/envelope/",
    key: "abc123",
  });
  for (const dsn of [undefined, "", "nonsense", "https://o1.example.org/42"]) {
    assertEquals(parseDsn(dsn), null);
  }
});

Deno.test("the version comes from the image tag", () => {
  assertEquals(releaseFromImage("ghcr.io/ontola/openbesluitvorming:sha-77ac1e7"), "77ac1e7");
  assertEquals(releaseFromImage("ghcr.io/ontola/openbesluitvorming:main"), "onbekend");
  assertEquals(releaseFromImage(undefined), "onbekend");
});

Deno.test("a message loses queries, mail addresses and long numbers", () => {
  const scrubbed = scrubMessage(
    'GET /api/search?query=jan+jansen failed for jan@example.org 06-12345678 {"query":"jan jansen"}\nmore',
  );
  assertEquals(/jan|1234|more/.test(scrubbed), false);
  assertStringIncludes(scrubbed, "/api/search?…");
  // A body cut off halfway a string must not leave its tail behind.
  assertEquals(scrubMessage('failed 400: {"query":"jan jans').includes("jans"), false);
  assertEquals(
    scrubMessage("Cannot read properties of undefined (reading 'length')"),
    "Cannot read properties of undefined (reading 'length')",
  );
});

Deno.test("stacks of Chrome, Firefox and Deno become frames, innermost last", () => {
  const chrome = parseStack(
    "TypeError: geheim\n    at inner (https://openbesluitvorming.nl/assets/main-a.js?query=x:1:20)\n    at https://openbesluitvorming.nl/assets/main-a.js:3:4",
  );
  assertEquals(
    chrome.map((frame) => [frame.function, frame.filename, frame.lineno, frame.colno]),
    [
      [undefined, "/assets/main-a.js", 3, 4],
      ["inner", "/assets/main-a.js", 1, 20],
    ],
  );
  assertEquals(JSON.stringify(chrome).includes("geheim"), false);
  assertEquals(parseStack("inner@https://x.nl/a.js:1:2\n@https://x.nl/a.js:3:4").length, 2);
  const deno = parseStack("Error: x\n    at async run (file:///app/web/server.ts:10:5)");
  assertEquals(deno[0].filename, "web/server.ts");
  assertEquals(deno[0].in_app, true);
});

Deno.test("events carry no user and ask not to add an address", () => {
  const error = buildErrorEvent("a".repeat(32), {
    service: "web",
    event: "search_failed",
    type: "Error",
    message: "x",
    frames: [],
  });
  const feedback = buildFeedbackEvent("b".repeat(32), {
    message: "Hallo",
    screen: "Document",
    platform: "Firefox 147 op Linux",
    version: "77ac1e7",
  });
  for (const event of [error, feedback]) {
    assertEquals("user" in event || "request" in event || "breadcrumbs" in event, false);
    assertEquals(event.sdk.settings.infer_ip, "never");
  }
  assertEquals("contact_email" in feedback.contexts.feedback, false);
});

Deno.test("the title of an error holds no free text", () => {
  const event = buildErrorEvent("a".repeat(32), {
    service: "browser",
    event: "browser_error",
    type: "TypeError",
    message: "jansen is not a function",
    frames: parseStack("    at f (https://x.nl/assets/main-a.js:3:4)"),
  });
  const [exception] = event.exception.values;
  assertEquals(exception.type, "TypeError");
  assertEquals(exception.value, "browser_error (/assets/main-a.js:3)");
  assertEquals(event.contexts.error.message, "jansen is not a function");
  assertEquals(event.fingerprint.join().includes("jansen"), false);
});

Deno.test("feedback is an issue of its own, with the text outside the title", () => {
  const build = (id: string) =>
    buildFeedbackEvent(id, {
      message: "Bel mij op",
      contactEmail: "jan@example.org",
      screen: "Document",
      platform: "Firefox 147 op Linux",
      version: "77ac1e7",
    });
  const event = build("b".repeat(32));
  // GlitchTip accepts the type "feedback" but shows nothing for it.
  assertEquals("type" in event, false);
  assertEquals(event.message.formatted, "Feedback (Document)");
  assertEquals(event.contexts.feedback.message, "Bel mij op");
  assertEquals(event.contexts.feedback.contact_email, "jan@example.org");
  assertNotEquals(event.fingerprint, build("c".repeat(32)).fingerprint);
});

Deno.test("a repeating failure is reported once a minute, and all together are capped", () => {
  const throttle = new ReportThrottle(60_000, 2);
  const start = 1_000_000;
  assertEquals(throttle.allow("a", start), true);
  assertEquals(throttle.allow("a", start + 59_999), false);
  assertEquals(throttle.allow("b", start), true);
  assertEquals(throttle.allow("c", start), false);
  assertEquals(throttle.allow("a", start + 60_000), true);
});

Deno.test("a search failure is reported without the search query", async () => {
  const realFetch = globalThis.fetch;
  let sent = "";
  globalThis.fetch = ((_url: string, init: RequestInit) => {
    sent = String(init.body);
    return Promise.resolve(new Response("{}"));
  }) as typeof fetch;
  Deno.env.set("WOOZI_SENTRY_DSN", FAKE_DSN);
  try {
    const id = await reportError(new Error("Quickwit request failed 400: text:jansen"), {
      service: "web",
      event: "search_failed",
      traceId: "t1",
      withMessage: false,
    });
    assertEquals(id?.length, 32);
    assertEquals(sent.includes("jansen"), false);
    assertStringIncludes(sent, '"trace_id":"t1"');
    assertEquals(sent.split("\n").length, 3);
    assertEquals(JSON.parse(sent.split("\n")[1]).type, "event");
  } finally {
    globalThis.fetch = realFetch;
    Deno.env.delete("WOOZI_SENTRY_DSN");
  }
});

function post(path: string, body: unknown, contentType = "application/json"): Request {
  return new Request(`http://openbesluitvorming.nl/meldingen/${path}`, {
    method: "POST",
    headers: { "content-type": contentType, "user-agent": "secret-agent" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

function handler(options: { enabled?: boolean; delivered?: boolean } = {}) {
  const feedback: FeedbackReport[] = [];
  const errors: ErrorReport[] = [];
  const handle = createReportsHandler({
    enabled: () => options.enabled ?? true,
    version: () => "77ac1e7",
    sendFeedback: (report) => {
      feedback.push(report);
      return Promise.resolve(options.delivered ?? true);
    },
    sendError: (report) => {
      errors.push(report);
      return Promise.resolve("e".repeat(32));
    },
  });
  return { handle, feedback, errors };
}

Deno.test("feedback passes on what the form shows and nothing else", async () => {
  const { handle, feedback } = handler();
  const response = await handle(
    post("feedback", {
      message: " De knop doet niets. ",
      contactEmail: "",
      screen: "Document",
      platform: "Firefox 147 op Windows",
      url: "https://openbesluitvorming.nl/?query=geheim",
    }),
    "203.0.113.9",
  );
  assertEquals(response.status, 201);
  assertEquals(feedback, [
    {
      message: "De knop doet niets.",
      contactEmail: undefined,
      screen: "Document",
      platform: "Firefox 147 op Windows",
      version: "77ac1e7",
      errorId: undefined,
    },
  ]);
});

Deno.test("feedback is refused when empty, too large, not JSON, or too frequent", async () => {
  const { handle, feedback } = handler();
  const status = async (request: Request, client: string) => (await handle(request, client)).status;
  assertEquals(await status(post("feedback", { message: "  " }), "a"), 400);
  assertEquals(await status(post("feedback", { message: "x", contactEmail: "jan" }), "a"), 400);
  assertEquals(await status(post("feedback", { message: "x".repeat(20_000) }), "a"), 400);
  assertEquals(await status(post("feedback", '{"message":"x"}', "text/plain"), "a"), 400);
  assertEquals(await status(post("feedback", { message: "x" }), "a"), 201);
  assertEquals(await status(post("feedback", { message: "x" }), "a"), 429);
  assertEquals(await status(post("feedback", { message: "x" }), "b"), 201);
  assertEquals(feedback.length, 2);
});

Deno.test("feedback that did not arrive is not called sent", async () => {
  const lost = handler({ delivered: false });
  assertEquals((await lost.handle(post("feedback", { message: "x" }), "a")).status, 502);
  const off = handler({ enabled: false });
  assertEquals((await off.handle(post("feedback", { message: "x" }), "a")).status, 503);
  const state = await off.handle(new Request("http://openbesluitvorming.nl/meldingen/status"), "a");
  assertEquals(await state.json(), { feedback: false, version: "77ac1e7" });
});

Deno.test("a browser error needs a frame of our own site", async () => {
  const { handle, errors } = handler();
  const extension = { type: "TypeError", message: "x", stack: "f@https://elsewhere.org/a.js:1:2" };
  assertEquals((await handle(post("fout", extension), "a")).status, 204);
  const ours = {
    type: "TypeError",
    message: 'bad "jan jansen"',
    stack:
      "    at f (https://openbesluitvorming.nl/assets/main.js:1:2)\n    at g (https://elsewhere.org/a.js:1:2)",
    screen: "<script>",
    platform: "x".repeat(500),
  };
  const response = await handle(post("fout", ours), "a");
  assertEquals(await response.json(), { errorId: "e".repeat(32) });
  assertEquals(errors.length, 1);
  assertEquals(errors[0].frames.length, 1);
  assertEquals(errors[0].message, 'bad "…"');
  assertEquals(errors[0].tags?.screen, "Onbekend");
});

Deno.test("screen names say where, not what", () => {
  const at = (pathname: string, search = "") => screenName({ pathname, search });
  assertEquals(at("/"), "Startpagina");
  assertEquals(at("/", "?query=jansen"), "Zoekresultaten");
  assertEquals(at("/", "?query=jansen&view=doc-1"), "Document");
  assertEquals(at("/docs/api"), "Documentatie");
});

Deno.test("the platform is a browser with major version and a system", () => {
  const chrome =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36";
  assertEquals(platformName(chrome), "Chrome 143 op Windows");
  assertEquals(platformName(`${chrome} Edg/143.0.0.0`), "Edge 143 op Windows");
  const iphone =
    "Mozilla/5.0 (iPhone; CPU iPhone OS 19_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/19.1 Mobile/15E148 Safari/604.1";
  assertEquals(platformName(iphone), "Safari 19 op iOS");
  assertEquals(platformName("curl/8"), "Onbekende browser op onbekend systeem");
});
