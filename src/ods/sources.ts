import type { OrganizationType, SourceCatalogEntry } from "../types.ts";

/** An organisation we follow through an ODS Open Raadsinformatie event feed,
 * as configured for this deployment.
 *
 * These are not in the ORI catalog (`catalog.data.ts`): that one is the
 * legacy list of organisations whose supplier API we poll. Each deployment
 * declares the feeds it reads in `WOOZI_ODS_SOURCES`, a JSON array:
 *
 *   [{"key":"eemdal","label":"Eemdal","organizationType":"gemeente",
 *     "cbsId":"GM9999","serviceUrl":"https://.../sync-feed/abc"}]
 *
 * `serviceUrl` is the feed's service document (it names `feedUrl` and
 * `snapshotUrl`). A feed is public, so nothing here is secret.
 *
 * Read from `Deno.env` synchronously, because the catalog is built when its
 * module loads. In Docker the variable comes in through `env_file`. */
export interface OdsSourceConfig {
  key: string;
  label: string;
  organizationType: OrganizationType;
  cbsId?: string;
  allmanakId?: number;
  serviceUrl: string;
}

const ORGANIZATION_TYPES = new Set<OrganizationType>(["gemeente", "provincie", "waterschap"]);
const KEY_PATTERN = /^[a-z0-9][a-z0-9_-]*$/;

/** Whether the worker may fetch [value]: https on a public host name. The
 * worker fetches every address a feed names, from inside our network, so an
 * address like `http://quickwit:7280` or `https://10.0.0.2` must never get
 * that far. IP literals and single-label names are refused outright. */
export function isPublicHttpsUrl(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol !== "https:" || url.username || url.password) return false;
  const host = url.hostname.toLowerCase();
  if (!host.includes(".") || host.endsWith(".localhost") || host.endsWith(".internal")) {
    return false;
  }
  // IPv4 literal, or IPv6 (URL keeps the brackets).
  if (/^\d+(\.\d+){3}$/.test(host) || host.startsWith("[")) return false;
  return true;
}

export function parseOdsSources(raw: string | undefined): OdsSourceConfig[] {
  if (!raw?.trim()) {
    return [];
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(
      `WOOZI_ODS_SOURCES is not valid JSON: ${error instanceof Error ? error.message : error}`,
    );
  }
  if (!Array.isArray(parsed)) {
    throw new Error("WOOZI_ODS_SOURCES must be a JSON array");
  }
  return parsed.map((entry, index) => {
    const where = `WOOZI_ODS_SOURCES[${index}]`;
    if (!entry || typeof entry !== "object") {
      throw new Error(`${where} must be an object`);
    }
    const value = entry as Record<string, unknown>;
    const key = typeof value.key === "string" ? value.key.trim() : "";
    if (!KEY_PATTERN.test(key)) {
      throw new Error(`${where}.key must be lowercase letters, digits, _ or -`);
    }
    const organizationType = value.organizationType ?? "gemeente";
    if (!ORGANIZATION_TYPES.has(organizationType as OrganizationType)) {
      throw new Error(`${where}.organizationType must be gemeente, provincie or waterschap`);
    }
    const serviceUrl = typeof value.serviceUrl === "string" ? value.serviceUrl.trim() : "";
    if (!isPublicHttpsUrl(serviceUrl)) {
      throw new Error(`${where}.serviceUrl must be a public https address`);
    }
    return {
      key,
      label: typeof value.label === "string" && value.label.trim() ? value.label.trim() : key,
      organizationType: organizationType as OrganizationType,
      cbsId: typeof value.cbsId === "string" ? value.cbsId : undefined,
      allmanakId: typeof value.allmanakId === "number" ? value.allmanakId : undefined,
      serviceUrl,
    };
  });
}

export function odsSourceRef(config: { key: string; organizationType: string }): string {
  return `ods:${config.organizationType}:${config.key}`;
}

export function toOdsCatalogEntry(config: OdsSourceConfig): SourceCatalogEntry {
  return {
    sourceRef: odsSourceRef(config),
    key: config.key,
    label: config.label,
    sourceName: config.label,
    supplier: "ods",
    organizationType: config.organizationType,
    // 0: no Allmanak lookup. The feed names its own committees.
    allmanakId: config.allmanakId ?? 0,
    cbsId: config.cbsId,
    baseUrl: config.serviceUrl,
    legacyConfigFile: "",
    legacyConfigRoot: "",
    implemented: true,
  };
}

let configured: OdsSourceConfig[] | undefined;

/** The deployment's ODS sources, parsed once. */
export function configuredOdsSources(): OdsSourceConfig[] {
  configured ??= parseOdsSources(Deno.env.get("WOOZI_ODS_SOURCES"));
  return configured;
}

/** The configured source behind a feed address, as a ping names it: its
 * service document, feed or snapshot URL. A ping can only point at a feed we
 * already follow. */
export function odsSourceForUrl(url: string): OdsSourceConfig | undefined {
  const wanted = url.trim().replace(/\/+$/, "");
  return configuredOdsSources().find((source) => {
    const base = source.serviceUrl.replace(/\/+$/, "");
    return wanted === base || wanted === `${base}/feed` || wanted === `${base}/snapshot`;
  });
}
