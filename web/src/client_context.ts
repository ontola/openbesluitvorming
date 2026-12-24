// Wat er bij een foutmelding of feedback over de bezoeker meegaat. Los van
// reporting.ts, zodat de tests het zonder browser kunnen laden.

export function screenName(location: Pick<Location, "pathname" | "search">): string {
  if (location.pathname.startsWith("/docs")) {
    return "Documentatie";
  }
  const params = new URLSearchParams(location.search);
  if (params.get("view")) {
    return "Document";
  }
  return ["query", "organization", "entityType", "dateFrom", "dateTo"].some((name) =>
    params.get(name),
  )
    ? "Zoekresultaten"
    : "Startpagina";
}

/** "Firefox 147 op Windows": genoeg om een fout na te spelen. */
export function platformName(userAgent: string): string {
  const browsers: Array<[string, RegExp]> = [
    ["Edge", /Edg(?:e|A|iOS)?\/(\d+)/],
    ["Opera", /OPR\/(\d+)/],
    ["Samsung Internet", /SamsungBrowser\/(\d+)/],
    ["Firefox", /(?:Firefox|FxiOS)\/(\d+)/],
    ["Chrome", /(?:Chrome|CriOS)\/(\d+)/],
    ["Safari", /Version\/(\d+).*Safari/],
  ];
  const systems: Array<[string, RegExp]> = [
    ["iOS", /iPhone|iPad|iPod/],
    ["Android", /Android/],
    ["Windows", /Windows/],
    ["macOS", /Macintosh/],
    ["ChromeOS", /CrOS/],
    ["Linux", /Linux/],
  ];
  const browser = browsers
    .map(([name, pattern]) => ({ name, version: userAgent.match(pattern)?.[1] }))
    .find((candidate) => candidate.version);
  const system = systems.find(([, pattern]) => pattern.test(userAgent))?.[0];
  return `${browser ? `${browser.name} ${browser.version}` : "Onbekende browser"} op ${
    system ?? "onbekend systeem"
  }`;
}
