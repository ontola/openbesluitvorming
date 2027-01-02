/** Errors and feedback to GlitchTip, Ontola's own error tracker, sent by our
 * own server and by nothing else. GlitchTip speaks Sentry's protocol.
 *
 * There is deliberately no Sentry SDK here. In the browser it would make every
 * visitor's browser talk to another server, and record breadcrumbs that hold
 * what somebody searched for. In Deno it brings its own OpenTelemetry setup,
 * next to the built-in one that feeds SigNoz. What we need is one HTTP request
 * in a documented format, so that is what this is:
 * https://develop.sentry.dev/sdk/data-model/envelopes/
 *
 * The rule for everything that passes through: no IP address, no user agent
 * string, no address with parameters, no search query. SigNoz stays the place
 * for traces and logs; an event carries the trace id to find them by.
 *
 * Unset WOOZI_SENTRY_DSN: nothing is sent.
 */

const SEND_TIMEOUT_MS = 5_000;
const MAX_MESSAGE_LENGTH = 300;
const MAX_FRAMES = 40;

export type ReportService = "web" | "worker" | "browser";

export type StackFrame = {
  function?: string;
  filename: string;
  abs_path: string;
  lineno: number;
  colno: number;
  in_app: boolean;
};

export type ErrorReport = {
  service: ReportService;
  /** What failed, e.g. an API error code. Groups together with the type. */
  event: string;
  type: string;
  message: string;
  frames: StackFrame[];
  /** Release of the code that failed, when it is not the running one. */
  tags?: Record<string, string | undefined>;
};

export type FeedbackReport = {
  message: string;
  contactEmail?: string;
  screen: string;
  platform: string;
  version: string;
  errorId?: string;
};

type ReportTarget = { url: string; key: string };

export function parseDsn(dsn: string | undefined): ReportTarget | null {
  if (!dsn?.trim()) {
    return null;
  }
  try {
    const url = new URL(dsn.trim());
    const project = url.pathname.slice(1);
    if (url.protocol !== "https:" || !url.username || !/^\d+$/.test(project)) {
      return null;
    }
    return { url: `https://${url.host}/api/${project}/envelope/`, key: url.username };
  } catch {
    return null;
  }
}

/** The commit a deployed image was built from, out of its `sha-<commit>` tag. */
export function releaseFromImage(image: string | undefined): string {
  return image?.match(/:sha-([0-9a-f]{7,40})$/)?.[1] ?? "onbekend";
}

export function currentVersion(): string {
  return releaseFromImage(Deno.env.get("WOOZI_IMAGE"));
}

/** Takes out what may hold a search query or a person: parameters of an
 * address, anything between double quotes (a JSON body, a query), mail
 * addresses and numbers as long as a phone number or BSN. */
export function scrubMessage(message: string): string {
  return message
    .split("\n")[0]
    .replace(/"[^"]*("|$)/g, '"…"')
    .replace(/[?#][^\s)]*=[^\s)]*/g, "?…")
    .replace(/[^\s@<>()]+@[^\s@<>()]+/g, "[e-mail]")
    .replace(/\d(?:[ .-]?\d){7,}/g, "[nummer]")
    .slice(0, MAX_MESSAGE_LENGTH);
}

/** Frames out of a V8 (`at fn (file:1:2)`) or Firefox/Safari (`fn@file:1:2`)
 * stack, in Sentry's order: the innermost call last. The first line of a V8
 * stack repeats the message and is not a frame, so it never gets through. */
export function parseStack(stack: string | undefined): StackFrame[] {
  const frames: StackFrame[] = [];
  for (const line of (stack ?? "").split("\n")) {
    const match =
      line.match(
        /^\s*at (?:(.+?) \()?((?:https?|file|ext|jsr|npm|node):[^\s()]+?):(\d+):(\d+)\)?$/,
      ) ?? line.match(/^([^@\s]*)@((?:https?):[^\s()]+?):(\d+):(\d+)$/);
    if (!match) {
      continue;
    }
    const path = match[2].replace(/[?#].*$/, "");
    frames.push({
      function: match[1]?.slice(0, 120) || undefined,
      filename: path.replace(/^file:\/\/\/app\//, "").replace(/^https?:\/\/[^/]+/, ""),
      abs_path: path,
      lineno: Number(match[3]),
      colno: Number(match[4]),
      in_app: !path.includes("/node_modules/") && /^(https?|file):/.test(path),
    });
    if (frames.length >= MAX_FRAMES) {
      break;
    }
  }
  return frames.reverse();
}

function eventId(): string {
  return crypto.randomUUID().replaceAll("-", "");
}

function baseEvent(id: string, service: ReportService) {
  return {
    event_id: id,
    timestamp: new Date().toISOString(),
    platform: service === "browser" ? "javascript" : "node",
    environment: Deno.env.get("WOOZI_SENTRY_ENVIRONMENT") || "development",
    release: `openbesluitvorming@${currentVersion()}`,
    // Sentry honours this; GlitchTip ignores it and keeps the address the event
    // came from, cut short. That is our own server, never a visitor.
    sdk: { name: "openbesluitvorming.reporter", version: "1.0.0", settings: { infer_ip: "never" } },
  };
}

/** What tells one failure from another: kind, place, never the text. */
function failureKey(report: ErrorReport): string[] {
  const top = report.frames.at(-1);
  return [
    report.service,
    report.event,
    report.type,
    top ? `${top.filename}:${top.lineno}:${top.colno}` : "",
  ];
}

/** The title of an issue (type and value) is mailed by a third party, and no
 * scrubbing catches every name or search term. So it says what failed and
 * where; the scrubbed message is in the contexts, which stay on the server. */
export function buildErrorEvent(id: string, report: ErrorReport) {
  const top = report.frames.at(-1);
  return {
    ...baseEvent(id, report.service),
    level: "error",
    fingerprint: failureKey(report),
    contexts: { error: { message: report.message } },
    tags: { service: report.service, event: report.event, ...report.tags },
    exception: {
      values: [
        {
          type: report.type.slice(0, 100),
          value: top ? `${report.event} (${top.filename}:${top.lineno})` : report.event,
          ...(report.frames.length > 0 ? { stacktrace: { frames: report.frames } } : {}),
        },
      ],
    },
  };
}

/** An ordinary event, not Sentry's `feedback` type: GlitchTip answers 200 to
 * that one, but makes no issue of it, so nobody would be told. The text and the
 * address are not in the title, which ends up in alert mails. The fingerprint
 * keeps every message an issue of its own. */
export function buildFeedbackEvent(id: string, report: FeedbackReport) {
  return {
    ...baseEvent(id, "browser"),
    level: "info",
    message: { formatted: `Feedback (${report.screen})` },
    fingerprint: ["feedback", id],
    tags: {
      service: "browser",
      screen: report.screen,
      client_platform: report.platform,
      client_version: report.version,
      ...(report.errorId ? { error_id: report.errorId } : {}),
    },
    contexts: {
      feedback: {
        message: report.message,
        source: "feedbackknop",
        ...(report.contactEmail ? { contact_email: report.contactEmail } : {}),
      },
    },
  };
}

export function reportingEnabled(): boolean {
  return parseDsn(Deno.env.get("WOOZI_SENTRY_DSN")) !== null;
}

/** True when it was accepted. Never throws: a report that cannot be delivered
 * must not break the request it is about. */
async function send(type: "error" | "feedback", id: string, event: unknown): Promise<boolean> {
  const target = parseDsn(Deno.env.get("WOOZI_SENTRY_DSN"));
  if (!target) {
    return false;
  }
  const body = [
    JSON.stringify({ event_id: id, sent_at: new Date().toISOString() }),
    JSON.stringify({ type: "event", content_type: "application/json" }),
    JSON.stringify(event),
  ].join("\n");
  try {
    const response = await fetch(target.url, {
      method: "POST",
      headers: {
        "content-type": "application/x-sentry-envelope",
        "x-sentry-auth": `Sentry sentry_version=7, sentry_client=openbesluitvorming.reporter/1.0.0, sentry_key=${target.key}`,
      },
      body,
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    });
    await response.body?.cancel();
    if (!response.ok) {
      console.warn(`GlitchTip did not accept a ${type}: ${response.status}`);
    }
    return response.ok;
  } catch (error) {
    console.warn(`GlitchTip is unreachable: ${error instanceof Error ? error.name : "error"}`);
    return false;
  }
}

/** One failing dependency fails every request. The first report says it; the
 * thousands after it only use up the quota. */
export class ReportThrottle {
  #lastByKey = new Map<string, number>();
  #windowStart = 0;
  #inWindow = 0;

  constructor(
    private readonly perKeyMs = 60_000,
    private readonly perMinute = 20,
  ) {}

  allow(key: string, now = Date.now()): boolean {
    const last = this.#lastByKey.get(key);
    if (last !== undefined && now - last < this.perKeyMs) {
      return false;
    }
    if (now - this.#windowStart >= 60_000) {
      this.#windowStart = now;
      this.#inWindow = 0;
      for (const [seen, at] of this.#lastByKey) {
        if (now - at >= this.perKeyMs) {
          this.#lastByKey.delete(seen);
        }
      }
    }
    if (this.#inWindow >= this.perMinute) {
      return false;
    }
    this.#inWindow += 1;
    this.#lastByKey.set(key, now);
    return true;
  }
}

const throttle = new ReportThrottle();

/** Sends one error. Returns its id, or undefined when it was not sent. */
export async function sendErrorReport(report: ErrorReport): Promise<string | undefined> {
  if (!reportingEnabled() || !throttle.allow(failureKey(report).join("|"))) {
    return undefined;
  }
  const id = eventId();
  return (await send("error", id, buildErrorEvent(id, report))) ? id : undefined;
}

export async function sendFeedback(report: FeedbackReport): Promise<boolean> {
  const id = eventId();
  return await send("feedback", id, buildFeedbackEvent(id, report));
}

/** Reports a failure in our own code without waiting for it.
 *
 * `withMessage: false` for errors whose text may repeat the search query: the
 * search engine's message quotes the whole request (#197). The log has the
 * detail, under the trace id. */
export function reportError(
  error: unknown,
  options: {
    service: ReportService;
    event: string;
    traceId?: string;
    withMessage?: boolean;
  },
): Promise<string | undefined> {
  const known = error instanceof Error;
  return sendErrorReport({
    service: options.service,
    event: options.event,
    type: known ? error.name : "Error",
    message:
      options.withMessage === false
        ? `${options.event} (details in de serverlog)`
        : scrubMessage(known ? error.message : String(error)),
    frames: parseStack(known ? error.stack : undefined),
    tags: { trace_id: options.traceId },
  });
}

/** An error nobody caught ends the process, as it did before; now it is
 * reported first. */
export function reportCrashes(service: ReportService): void {
  const crash = (error: unknown) => {
    console.error(`[${service}] uncaught error`, error);
    void reportError(error, { service, event: "uncaught" }).finally(() => Deno.exit(1));
  };
  globalThis.addEventListener("unhandledrejection", (event) => {
    event.preventDefault();
    crash(event.reason);
  });
  globalThis.addEventListener("error", (event) => {
    event.preventDefault();
    crash(event.error);
  });
}
