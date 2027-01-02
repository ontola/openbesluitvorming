/** `/meldingen/*`: what the site itself sends us, feedback and browser errors.
 *
 * Not under /api/: it is no part of the public API, and requests there get a
 * daily client id on their trace (client_telemetry.ts) that feedback must not
 * be tied to. JSON only, so another site cannot post here from a visitor's
 * browser without a CORS preflight that we never answer.
 */

import {
  currentVersion,
  type ErrorReport,
  type FeedbackReport,
  parseStack,
  reportingEnabled,
  scrubMessage,
  sendErrorReport,
  sendFeedback,
} from "../src/error_reporting.ts";
import { RateLimiter } from "./rate_limit.ts";

export const REPORTS_PATH_PREFIX = "/meldingen/";

const MAX_BODY_BYTES = 16_384;
const MAX_FEEDBACK_LENGTH = 4_000;
const SCREENS = ["Startpagina", "Zoekresultaten", "Document", "Documentatie"];

type Deps = {
  enabled: () => boolean;
  version: () => string;
  sendError: (report: ErrorReport) => Promise<string | undefined>;
  sendFeedback: (report: FeedbackReport) => Promise<boolean>;
};

function refuse(status: number, error: string): Response {
  return Response.json({ error }, { status });
}

/** Reads at most MAX_BODY_BYTES; a declared length is not taken at its word. */
async function readJson(request: Request): Promise<Record<string, unknown> | null> {
  if (!request.headers.get("content-type")?.startsWith("application/json") || !request.body) {
    return null;
  }
  const decoder = new TextDecoder();
  let text = "";
  let size = 0;
  for await (const chunk of request.body) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) {
      return null;
    }
    text += decoder.decode(chunk, { stream: true });
  }
  try {
    const value = JSON.parse(text);
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

function text(value: unknown, maxLength: number): string {
  return typeof value === "string" ? value.trim().slice(0, maxLength) : "";
}

/** Only the names our own page uses, so nothing else ends up as a label. */
function screenName(value: unknown): string {
  return SCREENS.find((screen) => screen === value) ?? "Onbekend";
}

/** "Firefox 147 op Windows": letters, digits and spaces, nothing longer. */
function platformName(value: unknown): string {
  const name = text(value, 60);
  return /^[\p{L}\d .]+$/u.test(name) ? name : "Onbekend";
}

export function createReportsHandler(overrides: Partial<Deps> = {}) {
  const deps: Deps = {
    enabled: reportingEnabled,
    version: currentVersion,
    sendError: sendErrorReport,
    sendFeedback,
    ...overrides,
  };
  const feedbackLimiter = new RateLimiter(5);
  const errorLimiter = new RateLimiter(10);

  async function feedback(request: Request, client: string): Promise<Response> {
    if (!deps.enabled()) {
      return refuse(503, "Feedback versturen kan nu niet.");
    }
    if (!feedbackLimiter.consume(client, 1).allowed) {
      return refuse(
        429,
        "Je hebt net al een paar berichten gestuurd. Probeer het over een minuut.",
      );
    }
    const body = await readJson(request);
    const message = text(body?.message, MAX_FEEDBACK_LENGTH);
    if (!body || !message) {
      return refuse(400, "Schrijf eerst een bericht.");
    }
    const contactEmail = text(body.contactEmail, 200);
    if (contactEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(contactEmail)) {
      return refuse(400, "Dit e-mailadres klopt niet.");
    }
    const errorId = text(body.errorId, 32);
    const delivered = await deps.sendFeedback({
      message,
      contactEmail: contactEmail || undefined,
      screen: screenName(body.screen),
      platform: platformName(body.platform),
      version: deps.version(),
      errorId: /^[0-9a-f]{32}$/.test(errorId) ? errorId : undefined,
    });
    return delivered
      ? Response.json({ sent: true }, { status: 201 })
      : refuse(502, "Je bericht is niet aangekomen. Probeer het later opnieuw.");
  }

  async function browserError(request: Request, client: string): Promise<Response> {
    if (!deps.enabled() || !errorLimiter.consume(client, 1).allowed) {
      return new Response(null, { status: 204 });
    }
    const body = await readJson(request);
    const origin = new URL(request.url).host;
    // Only our scripts: the path of a page can say which document was open.
    // The host is enough: TLS ends at Caddy, so the scheme differs here.
    const frames = parseStack(text(body?.stack, MAX_BODY_BYTES)).filter(
      (frame) =>
        URL.canParse(frame.abs_path) &&
        new URL(frame.abs_path).host === origin &&
        frame.filename.startsWith("/assets/"),
    );
    // Without a frame of ours it is a browser extension or a made-up report.
    if (!body || frames.length === 0) {
      return new Response(null, { status: 204 });
    }
    const id = await deps.sendError({
      service: "browser",
      event: "browser_error",
      type: text(body.type, 100).replace(/[^\w.]/g, "") || "Error",
      message: scrubMessage(text(body.message, 1_000)),
      frames,
      tags: { screen: screenName(body.screen), client_platform: platformName(body.platform) },
    });
    return Response.json({ errorId: id ?? null });
  }

  return async (request: Request, client: string): Promise<Response> => {
    const { pathname } = new URL(request.url);
    if (pathname === "/meldingen/status" && request.method === "GET") {
      return Response.json(
        { feedback: deps.enabled(), version: deps.version() },
        { headers: { "cache-control": "no-store" } },
      );
    }
    if (pathname === "/meldingen/feedback" && request.method === "POST") {
      return await feedback(request, client);
    }
    if (pathname === "/meldingen/fout" && request.method === "POST") {
      return await browserError(request, client);
    }
    return refuse(404, "Niet gevonden");
  };
}
