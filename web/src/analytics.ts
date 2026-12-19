// Bezoekersmeting met Umami, zelf gehost door Ontola op stats.ontola.io.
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
// stats.ontola.io.
//
// Het script wordt pas ingevoegd als er ook werkelijk gemeten wordt. Zoekparameters
// (de zoekvraag) en het fragment gaan niet mee (`data-exclude-search`,
// `data-exclude-hash`). Umami heeft geen stopknop; wie tijdens het bezoek bezwaar
// maakt, wordt tegengehouden door `beforeSend`, die dan elk verzoek afbreekt.

const UMAMI_SCRIPT = "https://stats.ontola.io/script.js";
const UMAMI_WEBSITE_ID = "6a705e71-42a0-4aac-bab9-f4e99883106b";
const BEFORE_SEND = "wooziUmamiBeforeSend";
const OPT_OUT_STORAGE_KEY = "woozi.analyticsOptOut";

let loaded = false;
let running = false;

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

export function startAnalytics(): void {
  if (running || analyticsOptedOut() || browserSignalsNoTracking()) {
    return;
  }
  running = true;
  loadUmami();
}

export function stopAnalytics(): void {
  running = false;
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
