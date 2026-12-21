// Bezoekersmeting met Swetrix en met Umami, dat Ontola zelf host op
// stats.ontola.io. Beide draaien naast elkaar; Swetrix blijft voor de
// bestaande cijfers en rapportages.
//
// De meting draait op grondslag "gerechtvaardigd belang" en niet op toestemming:
// er worden geen cookies geplaatst en er wordt niets uit de browseropslag gelezen,
// dus de cookiebepaling (art. 11.7a Telecommunicatiewet) is niet van toepassing.
// Wat daar wel bij hoort is een echte bezwaarmogelijkheid (art. 21 AVG), en die
// staat hier. Umami heeft een eigen opt-out (`umami.disabled` in localStorage),
// maar die leest de client zelf; de opt-out hieronder is van ons.
//
// Wie bezwaar heeft gemaakt of Do Not Track / Global Privacy Control aan heeft
// staan, laadt de client helemaal niet: dan gaat er geen enkel verzoek naar
// stats.ontola.io of Swetrix.
//
// De Swetrix-client komt uit de npm-dependency en niet van `swetrix.org` (die URL
// is een 302 naar jsDelivr, dus twee derde partijen per bezoek). Hij zit achter
// een dynamische import zodat hij pas over de lijn komt als er gemeten wordt.
//
// Het Umami-script wordt pas ingevoegd als er ook werkelijk gemeten wordt. Zoekparameters
// (de zoekvraag) en het fragment gaan niet mee (`data-exclude-search`,
// `data-exclude-hash`). Umami heeft geen stopknop; wie tijdens het bezoek bezwaar
// maakt, wordt tegengehouden door `beforeSend`, die dan elk verzoek afbreekt.

const UMAMI_SCRIPT = "https://stats.ontola.io/script.js";
const UMAMI_WEBSITE_ID = "6a705e71-42a0-4aac-bab9-f4e99883106b";
const BEFORE_SEND = "wooziUmamiBeforeSend";
const SWETRIX_PROJECT_ID = "n4xyH2Fb2m2z";
const OPT_OUT_STORAGE_KEY = "woozi.analyticsOptOut";

type SwetrixTracker = { stop: () => void };

type SwetrixClient = {
  init: (projectId: string, options?: Record<string, unknown>) => unknown;
  trackViews: () => Promise<SwetrixTracker>;
};

let loaded = false;
let running = false;
let tracker: SwetrixTracker | null = null;
let clientLoad: Promise<SwetrixClient | null> | null = null;

/** Do Not Track en zijn opvolger Global Privacy Control tellen als bezwaar. */
export function browserSignalsNoTracking(): boolean {
  const nav = window.navigator as Navigator & {
    doNotTrack?: string | null;
    msDoNotTrack?: string | null;
    globalPrivacyControl?: boolean;
  };
  const legacy = (window as unknown as { doNotTrack?: string | null }).doNotTrack;
  return (
    nav.doNotTrack === "1" ||
    nav.msDoNotTrack === "1" ||
    legacy === "1" ||
    nav.globalPrivacyControl === true
  );
}

export function analyticsOptedOut(): boolean {
  try {
    return window.localStorage.getItem(OPT_OUT_STORAGE_KEY) === "1";
  } catch {
    // Zonder werkende opslag valt niet vast te stellen dát er bezwaar is gemaakt.
    // De meting blijft dan aan, maar de knop werkt nog wel voor deze sessie.
    return false;
  }
}

function loadUmami(): void {
  if (loaded) {
    return;
  }
  loaded = true;
  // Umami roept deze functie aan vóór elk verzoek; `false` breekt het af.
  (window as unknown as Record<string, unknown>)[BEFORE_SEND] = (_type: string, payload: unknown) =>
    running ? payload : false;
  const script = document.createElement("script");
  script.defer = true;
  script.src = UMAMI_SCRIPT;
  script.dataset.websiteId = UMAMI_WEBSITE_ID;
  script.dataset.domains = "openbesluitvorming.nl";
  script.dataset.excludeSearch = "true";
  script.dataset.excludeHash = "true";
  script.dataset.beforeSend = BEFORE_SEND;
  // Een script dat niet laadt mag de app niet raken: dan meten we gewoon niets.
  script.onerror = () => script.remove();
  document.head.appendChild(script);
}

function loadSwetrix(): Promise<SwetrixClient | null> {
  // Een mislukte chunk mag de app niet raken: dan meten we gewoon niets.
  clientLoad ??= import("swetrix").then(
    (module) => module as SwetrixClient,
    () => null,
  );
  return clientLoad;
}

function startSwetrix(): void {
  void loadSwetrix().then((swetrix) => {
    if (!running || !swetrix || tracker) {
      return;
    }
    swetrix.init(SWETRIX_PROJECT_ID, { respectDNT: true });
    return swetrix.trackViews().then((handle) => {
      if (!running) {
        // Er is bezwaar gemaakt terwijl de client nog laadde.
        handle.stop();
        return;
      }
      tracker = handle;
    });
  });
}

export function startAnalytics(): void {
  if (running || analyticsOptedOut() || browserSignalsNoTracking()) {
    return;
  }
  running = true;
  loadUmami();
  startSwetrix();
}

export function stopAnalytics(): void {
  running = false;
  tracker?.stop();
  tracker = null;
}

/** Wat er in de app gebeurt, zonder de inhoud: welke zoekvraag of welk
 * document blijft hier, alleen het soort handeling gaat naar Umami. */
export type AnalyticsNavigation = {
  /** Ondoorzichtige sleutel van zoekvraag en filters, alleen om dubbelen te herkennen. */
  searchKey: string;
  /** Id van het geopende document, of leeg. */
  view: string;
};

let lastNavigation: AnalyticsNavigation = { searchKey: "", view: "" };

/**
 * Alle zoekstatus staat in de querystring, en die gaat bewust niet naar Umami
 * (`data-exclude-search`). Voor Umami blijft de URL dus "/", en telt een
 * bezoek als één paginaweergave: een bounce, ook als iemand tien keer zoekt.
 * Daarom sturen we bij een nieuwe zoekopdracht of een geopend document een
 * event zonder inhoud. Bladeren binnen een document telt niet.
 */
export function trackNavigation(next: AnalyticsNavigation): void {
  const previous = lastNavigation;
  lastNavigation = next;
  if (!running) {
    return;
  }
  let event: string | null = null;
  if (next.view && next.view !== previous.view) {
    event = "open-document";
  } else if (!next.view && next.searchKey && next.searchKey !== previous.searchKey) {
    event = "search";
  }
  if (!event) {
    return;
  }
  const umami = (window as unknown as { umami?: { track: (name: string) => unknown } }).umami;
  umami?.track(event);
}

export function setAnalyticsOptOut(optOut: boolean): void {
  try {
    if (optOut) {
      window.localStorage.setItem(OPT_OUT_STORAGE_KEY, "1");
    } else {
      window.localStorage.removeItem(OPT_OUT_STORAGE_KEY);
    }
  } catch {
    // Opslag geblokkeerd: de keuze geldt dan alleen voor deze sessie.
  }
  if (optOut) {
    stopAnalytics();
  } else {
    startAnalytics();
  }
}
