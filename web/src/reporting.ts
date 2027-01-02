// Fouten in de browser en feedback. Alles gaat naar onze eigen server
// (`/meldingen/*`, web/reports.ts), die het doorzet: de browser praat dus niet
// met een derde partij. Wat we meesturen is de schermnaam, browser en
// besturingssysteem; nooit de URL, de zoekvraag of het geopende document.
//
// Automatische foutmeldingen volgen hetzelfde bezwaar als de bezoekersmeting:
// wie die uitzet of Do Not Track / Global Privacy Control gebruikt, stuurt niets.

import { analyticsOptedOut, browserSignalsNoTracking } from "./analytics.ts";
import { platformName, screenName } from "./client_context.ts";

const MAX_REPORTS_PER_VISIT = 5;

let lastErrorId: string | null = null;
const reported = new Set<string>();

/** Referentie van de laatste fout in dit bezoek, om feedback aan te koppelen. */
export function lastReportedError(): string | null {
  return lastErrorId;
}

async function reportError(error: unknown): Promise<void> {
  if (!(error instanceof Error) || error.name === "AbortError" || !error.stack) {
    return;
  }
  const key = `${error.name}|${error.stack}`;
  if (
    reported.has(key) ||
    reported.size >= MAX_REPORTS_PER_VISIT ||
    analyticsOptedOut() ||
    browserSignalsNoTracking()
  ) {
    return;
  }
  reported.add(key);
  try {
    const response = await fetch("/meldingen/fout", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        type: error.name,
        message: error.message.slice(0, 1000),
        stack: error.stack.slice(0, 10_000),
        screen: screenName(window.location),
        platform: platformName(window.navigator.userAgent),
      }),
    });
    if (response.status === 200) {
      lastErrorId = ((await response.json()) as { errorId: string | null }).errorId ?? lastErrorId;
    }
  } catch {
    // Een melding die niet aankomt mag zelf geen fout worden.
  }
}

export function startErrorReporting(): void {
  window.addEventListener("error", (event) => void reportError(event.error));
  window.addEventListener("unhandledrejection", (event) => void reportError(event.reason));
}
