// `POST /api/ods/ping`: a source that publishes an ODS event feed tells us it
// has something new, so a new agenda is searchable within minutes instead of
// after the nightly run. The ping carries no data: it names a feed we
// already follow, and we read that feed ourselves. An unknown address is
// refused, so a ping can never make us fetch anything new. A missed ping is
// harmless: the next run reads from the stored cursor.
import { apiError } from "./api_errors.ts";
import { createRun, findActiveRun } from "../src/ops/store.ts";
import { odsSourceForUrl } from "../src/ods/sources.ts";
import { currentDerivationVersion, currentProjectionVersion } from "../src/pipeline/versioning.ts";

export async function handleOdsPing(
  request: Request,
  deps: {
    findSource?: typeof odsSourceForUrl;
    findActive?: typeof findActiveRun;
    create?: typeof createRun;
    now?: () => Date;
  } = {},
): Promise<Response> {
  let feedUrl: unknown;
  try {
    feedUrl = ((await request.json()) as Record<string, unknown>)?.feedUrl;
  } catch {
    feedUrl = undefined;
  }
  if (typeof feedUrl !== "string" || !feedUrl.trim()) {
    return apiError(
      "invalid_ods_ping",
      400,
      'Stuur JSON met het adres van de feed: {"feedUrl": "https://..."}.',
    );
  }
  const source = (deps.findSource ?? odsSourceForUrl)(feedUrl);
  if (!source) {
    return apiError("unknown_ods_feed", 404, "Deze feed volgen we niet.");
  }
  const day = (deps.now?.() ?? new Date()).toISOString().slice(0, 10);
  const active = await (deps.findActive ?? findActiveRun)({
    sourceKey: source.key,
    dateFrom: day,
    dateTo: day,
    executionMode: "full",
  });
  if (!active) {
    await (deps.create ?? createRun)({
      source_key: source.key,
      supplier: "ods",
      date_from: day,
      date_to: day,
      trigger: "api",
      execution_mode: "full",
      parent_run_id: undefined,
      projection_version: currentProjectionVersion(),
      derivation_version: currentDerivationVersion(),
      status: "queued",
    });
  }
  return Response.json({ queued: true, source: source.key }, { status: 202 });
}
