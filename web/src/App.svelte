<script lang="ts">
  import { renderDocumentMarkdown } from "./markdown.ts";
  import { onDestroy, onMount, tick } from "svelte";
  import { fade, scale } from "svelte/transition";
  import type {
    AdminSourceOption,
    AdminSourcesResponse,
    EntityContentResponse,
    MeetingAgendaItem,
    MeetingMotion,
    SearchResponse,
    SearchResult,
  } from "../../src/types.ts";
  import vngLogo from "../vng-logo.svg";
  import PdfDocumentView from "./PdfDocumentView.svelte";
  import MeetingAgendaTree from "./MeetingAgendaTree.svelte";
  import MeetingRecordingPlayer from "./MeetingRecordingPlayer.svelte";
  import MotionCard from "./MotionCard.svelte";
  import ReaderLoading from "./ReaderLoading.svelte";
  import SourcePicker from "./SourcePicker.svelte";
  import {
    analyticsOptedOut,
    browserSignalsNoTracking,
    setAnalyticsOptOut,
    trackNavigation,
  } from "./analytics.ts";

  type SearchRouteState = {
    query: string;
    organization: string;
    entityType: string;
    sort: string;
    dateFrom: string;
    dateTo: string;
    view: string;
    page: string;
  };

  function routeHasSearchIntent(state: SearchRouteState): boolean {
    return Boolean(
      state.query.trim() ||
        state.organization.trim() ||
        state.entityType.trim() ||
        state.dateFrom.trim() ||
        state.dateTo.trim() ||
        state.view.trim(),
    );
  }

  const PAGE_SIZE = 24;
  const DETAIL_MODE_STORAGE_KEY = "woozi.detailMode";
  const DETAIL_SHEET_WIDTH_STORAGE_KEY = "woozi.detailSheetWidth";
  const DETAIL_SHEET_MIN_WIDTH = 420;
  const INITIAL_LOADING_CARD_MIN = 6;
  const INITIAL_LOADING_CARD_MAX = 12;
  const INITIAL_LOADING_CARD_HEIGHT = 210;

  const initialRouteState = typeof window === "undefined"
    ? null
    : routeStateFromUrl(new URL(window.location.href));

  let analyticsOptOut = false;
  let analyticsBlockedBySignal = false;
  let query = "";
  let organization = "";
  let entityType = "";
  let sort = "date_desc";
  let dateFrom = "";
  let dateTo = "";
  let view = "";

  let homeOrgPickerOpen = false;
  let homeOrgPickerValue = "";
  /** Hero org picker instance while mounted; used to focus its input after opening. */
  let homeOrgPickerRef: SourcePicker | undefined;

  let sources: AdminSourceOption[] = [];
  let results: SearchResult[] = [];
  const fallbackDocumentCount = 7_058_862;
  const fallbackOrganizationCount = 321;
  let indexDocumentCount: number | null = null;
  let indexOrganizationCount: number | null = null;
  // Defaults used as pre-load fallback so the descriptive paragraph below
  // reads sensibly before /api/stats returns. Overwritten with live numbers.
  let indexMunicipalityCount = 300;
  let indexWaterBoardCount = 5;
  let indexProvinceCount = 7;
  let totalCount: number | null = null;
  let totalIsApproximate = false;
  /** The results are in and the number of them is still being estimated. */
  let totalPending = false;
  /** What the API said when it refused, so the reason reaches the reader.
   *
   * A failed search emptied the list and left the ordinary "geen resultaten"
   * behind it, which is the one thing a rejected search does not mean. The API
   * refuses a query it cannot honour rather than answering a different one
   * (#223, #224); swallowing that message here put the silence straight back. */
  let searchError: string | null = null;
  let hasMore = false;
  let loading = false;
  let loadingMore = false;
  let searched = initialRouteState ? routeHasSearchIntent(initialRouteState) : false;
  let filtersOpen = false;
  /** Home page: the hero folds into the sticky search bar as it scrolls away,
   * the same collapse the first query triggers. It folds at the moment the
   * search field would leave the screen, so the field is where the eye
   * already is when it flies up into the bar.
   *
   * The fold empties the hero's screen-tall box, which would drag the whole
   * page up behind it. A spacer holds that height open instead, kept at
   * exactly what the shrinking hero gives up, so the text below never moves
   * and the scroll offset stays trustworthy — the fold range is measured in
   * scroll offsets, and they have to mean the same thing folded as unfolded. */
  let heroPinned = false;
  let heroSnapped = false;
  let heroSurfaceHeight: number | null = null;
  let heroEl: HTMLElement | null = null;
  let heroSpacerEl: HTMLElement | null = null;
  let heroFullHeight = 0;
  let heroSettleAt = 0;
  /** Comfortably past the CSS transition the fold runs on. */
  const HERO_FOLD_SETTLE_MS = 700;

  /** The scroll fold is scrubbed, not played.
   *
   * It used to be a 500ms animation fired by a threshold, and the threshold
   * was `scrollY - slack` recorded at the moment of folding: a boundary that
   * moved with the reader instead of standing at a place on the page. Scroll
   * up from deep in the page and it unfolds, which puts the field back below
   * the fold line, which refolds it a pixel later, which moves the boundary up
   * again — 12 fold/unfold pairs on one smooth scroll to the top.
   *
   * Progress is now a function of the scroll offset alone, so there is no
   * boundary to chase and nothing to fire twice. The range comes from the
   * geometry rather than a constant: it opens where the wordmark arrives at
   * the height it occupies in the bar, and closes where the search field
   * arrives at its own. Between those the field has exactly as far to travel
   * as the reader scrolls, so it simply keeps moving up the screen at the
   * speed of the page and comes to rest in the bar. */
  let heroFoldProgress = 0;
  let heroFoldStart = 0;
  let heroFoldEnd = 0;
  let heroScrubbed: Animation[] = [];
  let heroFoldFrame = 0;
  /** Where the wordmark and the field sit inside the folded bar. Measured on
   * the first fold and exact from then on; these are only the opening guess,
   * taken from the bar's padding. */
  let heroBarBrandTop = 34;
  let heroBarFieldTop = 14;
  /** The logo, the alias and the counts have no place in the bar, and dropping
   * them the instant the fold opens is a blink in the middle of a movement the
   * reader is watching. They fade over the last stretch of scrolling before it,
   * so that by the time the layout swaps there is nothing left to see go. */
  let heroFadeProgress = 0;
  const HERO_FADE_LEAD = 190;
  let searchRequestId = 0;
  let searchAbortController: AbortController | null = null;
  let totalAbortController: AbortController | null = null;

  const highPriorityPreviewCount = 3;

  /** The API documentation used to be an overlay on the search, addressed by a
   * #api hash. It is a document to read, so it is now a page of its own at
   * /docs/api: the browser handles its anchors, its scrolling and the back
   * button without any of the interception an overlay needed, and a search
   * engine can index it.
   *
   * Links shared while it was an overlay still arrive here, so they are
   * forwarded rather than quietly landing on the homepage. */
  const API_DOCS_PATH = "/docs/api";

  /** zoek.openraadsinformatie.nl keeps its own name in front of the masthead
   * for now. Open Raadsinformatie is being folded into this site, but the name
   * is what its visitors know and what the subsidy paperwork still says, so
   * telling them on arrival that they are somewhere else costs recognition we
   * would rather keep for a few more months. Same application, same index --
   * only the two lines of the masthead differ, mirrored: the name you came for
   * on top, the name it is becoming underneath. */
  const oriBranding = window.location.hostname.includes("openraadsinformatie");

  /** The product name for this host. Every page title ends in it, and the tab
   * is the first place an Open Raadsinformatie visitor would otherwise be told
   * they are somewhere else. */
  const siteName = oriBranding ? "OpenRaadsinformatie" : "OpenBesluitvorming";

  function redirectLegacyApiDocsHash(): boolean {
    const hash = window.location.hash;
    if (hash !== "#api" && !hash.startsWith("#api/")) {
      return false;
    }
    const section = hash.startsWith("#api/") ? hash.slice("#api/".length) : "";
    window.location.replace(section ? `${API_DOCS_PATH}#${section}` : API_DOCS_PATH);
    return true;
  }


  let detailOpen = false;
  let detailLoading = false;
  let detailItem: SearchResult | null = null;
  let detailContent: EntityContentResponse | null = null;
  let detailMode: "text" | "pdf" = "text";
  let preferredDetailMode: "text" | "pdf" = "pdf";
  let detailPage = "";
  let detailPdfPageCount = 0;
  let detailPdfCurrentPage = 1;
  let detailPdfJumpOpen = false;
  let detailPdfJumpValue = "";
  let detailSheetWidth: number | null = null;
  let detailSheetResizing = false;
  /** The term this detail view was opened on. A snapshot, not `query` itself:
   * the search bar stays live behind the overlay, and letting the transcript
   * find bar follow it would re-cue the video on every keystroke of a search
   * the reader has not run yet. */
  let detailQuery = "";
  /** Set when a recording panel reports that the term occurs in its spoken
   * word, so the text highlighter leaves the scroll position to the player. */
  let detailTranscriptHit = false;

  const detailCache = new Map<string, EntityContentResponse | null>();
  const detailRequests = new Map<string, Promise<EntityContentResponse | null>>();

  let queryInputEl: HTMLInputElement | null = null;
  let primarySearchFieldEl: HTMLLabelElement | null = null;
  let brandBlockEl: HTMLDivElement | null = null;
  /** The wordmark itself. The block around it also holds the alias and the
   * counts, which the fold drops — so the block's height collapses while its
   * width barely moves, and flying *that* scales the wordmark by two different
   * factors and visibly stretches it. The wordmark's own box only ever changes
   * font size, so it scales evenly. */
  let brandEl: HTMLHeadingElement | null = null;
  let detailDialogEl: HTMLDivElement | null = null;
  let detailTextEl: HTMLElement | null = null;
  let detailMeetingEl: HTMLElement | null = null;
  let detailPdfEl: HTMLDivElement | null = null;
  let detailPdfJumpInputEl: HTMLInputElement | null = null;
  let loadMoreSentinelEl: HTMLDivElement | null = null;
  let debounceTimer: number | undefined;
  let loadMoreObserver: IntersectionObserver | null = null;
  let activeSearchSignature = "";
  let nextSearchOffset = PAGE_SIZE;
  let initialLoadingCardCount = 6;
  let loadedPreviewImages = new Set<string>();

  function routeStateFromUrl(url: URL): SearchRouteState {
    return {
      query: url.searchParams.get("query") ?? "",
      organization: url.searchParams.get("organization") ?? "",
      entityType: url.searchParams.get("entityType") ?? "",
      sort: url.searchParams.get("sort") ?? "date_desc",
      dateFrom: url.searchParams.get("dateFrom") ?? "",
      dateTo: url.searchParams.get("dateTo") ?? "",
      view: url.searchParams.get("view") ?? "",
      page: url.searchParams.get("page") ?? "",
    };
  }

  function routeStateToSearchParams(state: SearchRouteState): URLSearchParams {
    const params = new URLSearchParams();
    if (state.query) params.set("query", state.query);
    if (state.organization) params.set("organization", state.organization);
    if (state.entityType) params.set("entityType", state.entityType);
    if (state.sort) params.set("sort", state.sort);
    if (state.dateFrom) params.set("dateFrom", state.dateFrom);
    if (state.dateTo) params.set("dateTo", state.dateTo);
    if (state.view) params.set("view", state.view);
    if (state.view && state.page) params.set("page", state.page);
    return params;
  }

  /** The address a result already has, made reachable.
   *
   * Every result was a <button>, so there was nothing to middle-click, nothing
   * to copy, and nothing for a crawler to follow — 5,1 million public
   * documents with no link pointing at any of them. The state was in the URL
   * all along; only the anchor was missing (#212). */
  function detailHref(item: SearchResult): string {
    const params = routeStateToSearchParams({ ...currentRouteState(), view: item.entityId, page: "" });
    return `/?${params.toString()}`;
  }

  /** Let the browser handle the clicks it has its own meaning for: a new tab,
   * a new window, a download. Only a plain left click is ours to intercept. */
  function shouldOpenInApp(event: MouseEvent): boolean {
    return (
      event.button === 0 &&
      !event.metaKey &&
      !event.ctrlKey &&
      !event.shiftKey &&
      !event.altKey
    );
  }

  function currentRouteState(): SearchRouteState {
    return {
      query: query.trim(),
      organization: organization.trim(),
      entityType: entityType.trim(),
      sort: sort.trim() || "date_desc",
      dateFrom: dateFrom.trim(),
      dateTo: dateTo.trim(),
      view,
      page: view ? detailPage.trim() : "",
    };
  }

  function writeRouteState(mode: "push" | "replace" = "push"): void {
    const url = new URL(window.location.href);
    url.search = routeStateToSearchParams(currentRouteState()).toString();
    if (mode === "push") {
      window.history.pushState(null, "", url);
    } else {
      window.history.replaceState(null, "", url);
    }
    const state = currentRouteState();
    trackNavigation({
      searchKey: hasActiveSearchFilters()
        ? routeStateToSearchParams({ ...state, sort: "", view: "", page: "" }).toString()
        : "",
      view: state.view,
    });
  }

  function hasActiveSearchFilters(): boolean {
    return (
      query.trim().length > 0 ||
      organization.trim().length > 0 ||
      entityType.trim().length > 0 ||
      dateFrom.trim().length > 0 ||
      dateTo.trim().length > 0
    );
  }

  function hasAdvancedSearchFilters(): boolean {
    return (
      organization.trim().length > 0 ||
      entityType.trim().length > 0 ||
      dateFrom.trim().length > 0 ||
      dateTo.trim().length > 0
    );
  }

  function focusQuery(): void {
    window.setTimeout(() => {
      queryInputEl?.focus();
      queryInputEl?.select();
    }, 0);
  }

  function updateInitialLoadingCardCount(): void {
    const availableHeight = Math.max(window.innerHeight - 220, INITIAL_LOADING_CARD_HEIGHT * INITIAL_LOADING_CARD_MIN);
    const estimatedCount = Math.ceil(availableHeight / INITIAL_LOADING_CARD_HEIGHT);
    initialLoadingCardCount = Math.min(
      INITIAL_LOADING_CARD_MAX,
      Math.max(INITIAL_LOADING_CARD_MIN, estimatedCount),
    );
  }

  /** Swap layouts and carry the wordmark and the field across on their own
   * transforms — measure, apply, invert, play.
   *
   * With `scrub`, the animations come back paused instead of running, for a
   * caller that means to drive them from something other than the clock. */
  async function flipModeChange(
    apply: () => void,
    options: { scrub?: boolean } = {},
  ): Promise<{ animations: Animation[]; last: Map<Element, DOMRect> }> {
    // The wordmark is text: it scales by font size, so both axes have to move
    // together or the letterforms distort. The field is a box and can take the
    // two factors its own geometry asks for.
    const flying = [
      { element: brandEl, uniform: true },
      { element: primarySearchFieldEl, uniform: false },
    ].filter((entry): entry is { element: HTMLElement; uniform: boolean } => entry.element !== null);
    const animatedElements = flying.map((entry) => entry.element);
    const firstRects = animatedElements.map((element) => element.getBoundingClientRect());

    apply();
    await tick();

    const animations: Animation[] = [];
    // The settled geometry, before any transform is put on these elements —
    // getBoundingClientRect reports what the transform does, so once the
    // inverse is applied this is no longer readable from the DOM.
    const last = new Map<Element, DOMRect>();
    animatedElements.forEach((element, index) => {
      const first = firstRects[index];
      const lastRect = element.getBoundingClientRect();
      last.set(element, lastRect);
      const deltaX = first.left - lastRect.left;
      const deltaY = first.top - lastRect.top;
      let scaleX = first.width > 0 && lastRect.width > 0 ? first.width / lastRect.width : 1;
      let scaleY = first.height > 0 && lastRect.height > 0 ? first.height / lastRect.height : 1;
      if (flying[index].uniform) {
        scaleX = scaleY = Math.min(scaleX, scaleY);
      }

      if (
        Math.abs(deltaX) < 0.5 &&
        Math.abs(deltaY) < 0.5 &&
        Math.abs(scaleX - 1) < 0.01 &&
        Math.abs(scaleY - 1) < 0.01
      ) {
        return;
      }

      const animation = element.animate(
        [
          {
            transformOrigin: "top left",
            transform: `translate(${deltaX}px, ${deltaY}px) scale(${scaleX}, ${scaleY})`,
          },
          {
            transformOrigin: "top left",
            transform: "translate(0, 0) scale(1, 1)",
          },
        ],
        {
          /** Should be the same as the motion-slow value in the CSS custom properties */
          duration: 500,
          // Scrubbed, the easing would be applied to the reader's own scrolling,
          // which already has its own. Linear keeps the field moving at the
          // speed of the page.
          easing: options.scrub ? "linear" : "cubic-bezier(0.22, 1, 0.36, 1)",
        },
      );
      if (options.scrub) {
        animation.pause();
        animation.currentTime = 0;
      }
      animations.push(animation);
    });

    return { animations, last };
  }

  function onWindowScroll(): void {
    if (searched) {
      return;
    }
    // One update per frame: a scroll fires far more often than it paints, and
    // every one of these reads layout.
    if (heroFoldFrame) {
      return;
    }
    heroFoldFrame = requestAnimationFrame(() => {
      heroFoldFrame = 0;
      updateHeroFold();
    });
  }

  function updateHeroFold(): void {
    if (searched) {
      return;
    }

    if (!heroPinned) {
      // Still unfolded, so the geometry is readable: the fold opens when the
      // wordmark reaches the height it will occupy in the bar.
      const brandTop = brandEl?.getBoundingClientRect().top ?? Number.POSITIVE_INFINITY;
      if (brandTop > heroBarBrandTop) {
        // How much of the run-up to the bar is behind us.
        heroFadeProgress = Math.min(
          1,
          Math.max(0, (HERO_FADE_LEAD - (brandTop - heroBarBrandTop)) / HERO_FADE_LEAD),
        );
        setHeroFoldProgress(0);
        return;
      }
      heroFadeProgress = 1;
      void beginHeroFold();
      return;
    }

    if (window.scrollY < heroFoldStart) {
      endHeroFold();
      return;
    }

    const span = Math.max(1, heroFoldEnd - heroFoldStart);
    setHeroFoldProgress((window.scrollY - heroFoldStart) / span);
  }

  /** Hold the fold at `progress`, scrubbing the flight rather than playing it.
   *
   * The animations are paused the moment they are created, so their time is
   * ours to set: the reader's scroll is the clock. */
  function setHeroFoldProgress(progress: number): void {
    const clamped = Math.min(1, Math.max(0, progress));
    heroFoldProgress = clamped;
    for (const animation of heroScrubbed) {
      const duration = Number(animation.effect?.getTiming().duration ?? 0);
      animation.currentTime = duration * clamped;
    }
  }

  /** Take the folded shape and pin the flight to the scroll offset.
   *
   * The bar's own measurements are only known once it exists, so the first
   * fold opens on an estimate and corrects the range from what it finds. Every
   * fold after that starts in the right place. */
  async function beginHeroFold(): Promise<void> {
    const brandRect = brandBlockEl?.getBoundingClientRect();
    const fieldRect = primarySearchFieldEl?.getBoundingClientRect();
    if (!brandRect || !fieldRect) {
      return;
    }
    const brandDocTop = brandRect.top + window.scrollY;
    const fieldDocTop = fieldRect.top + window.scrollY;

    heroSettleAt = performance.now() + HERO_FOLD_SETTLE_MS;
    heroSnapped = true;
    const folded = await flipModeChange(
      () => {
        // The folded hero hides the org picker, so leaving it open would
        // strand it — and any focus inside it — behind a display:none.
        homeOrgPickerOpen = false;
        heroPinned = true;
      },
      { scrub: true },
    );
    heroScrubbed = folded.animations;

    const barBrand = brandBlockEl ? folded.last.get(brandBlockEl) : undefined;
    const barField = primarySearchFieldEl ? folded.last.get(primarySearchFieldEl) : undefined;
    if (barBrand && barField) {
      heroBarBrandTop = barBrand.top;
      heroBarFieldTop = barField.top;
    }
    heroFoldStart = Math.max(0, brandDocTop - heroBarBrandTop);
    heroFoldEnd = Math.max(heroFoldStart + 1, fieldDocTop - heroBarFieldTop);
    heroSurfaceHeight = heroEl?.getBoundingClientRect().height ?? null;

    requestAnimationFrame(() => {
      heroSnapped = false;
    });
    updateHeroFold();
  }

  function endHeroFold(): void {
    for (const animation of heroScrubbed) {
      animation.cancel();
    }
    heroScrubbed = [];
    heroFoldProgress = 0;
    heroFadeProgress = 0;
    heroSettleAt = performance.now() + HERO_FOLD_SETTLE_MS;
    heroSurfaceHeight = null;
    heroSnapped = true;
    heroPinned = false;
    void tick().then(() => {
      requestAnimationFrame(() => {
        heroSnapped = false;
      });
    });
  }

  /** Keeps the spacer at exactly what the hero is currently not using, for
   * every frame of the fold rather than only its end state.
   *
   * The height goes straight onto the node: routed through the reactive
   * system it would land a frame late, and a frame in which hero and spacer
   * disagree is a frame in which the page below jumps. */
  function watchHeroHeight(element: HTMLElement): { destroy: () => void } {
    heroEl = element;
    const observer = new ResizeObserver(() => {
      // Mid-fold heights say nothing about how tall the hero stands unfolded,
      // so only measure once it has come to rest.
      if (!heroPinned && !searched && performance.now() > heroSettleAt) {
        heroFullHeight = element.getBoundingClientRect().height;
      }
      syncHeroFoldSpacer();
    });
    observer.observe(element);
    return {
      destroy() {
        observer.disconnect();
        heroEl = null;
      },
    };
  }

  function syncHeroFoldSpacer(): void {
    if (!heroSpacerEl) {
      return;
    }
    // Results stand under the bar on their own; there is no home page left
    // below the hero for the spacer to hold in place.
    const height = heroEl?.getBoundingClientRect().height ?? heroFullHeight;
    heroSpacerEl.style.height = searched ? "0px" : `${Math.max(0, heroFullHeight - height)}px`;
  }

  async function clearToHome(mode: "push" | "replace" = "push"): Promise<void> {
    // The hero unfolds at the top of the page, so go there first — otherwise
    // the scroll offset left behind by the results immediately refolds it.
    window.scrollTo({ top: 0 });
    heroSettleAt = performance.now() + HERO_FOLD_SETTLE_MS;
    await flipModeChange(() => {
      heroPinned = false;
      query = "";
      organization = "";
      entityType = "";
      sort = "date_desc";
      dateFrom = "";
      dateTo = "";
      view = "";
      filtersOpen = false;
      searched = false;
      results = [];
      nextSearchOffset = PAGE_SIZE;
      closeDetail(false);
      writeRouteState(mode);
    });
    focusQuery();
  }

  function entityPdfProxyUrl(entityId: string): string {
    return `/api/entities/${encodeURIComponent(entityId)}/pdf`;
  }

  /** Public UI: dropdown line under org name (no supplier — internal detail). */
  function publicSourcePickerSubtitle(source: AdminSourceOption): string {
    return source.organizationType;
  }

  function previewLoadKey(item: SearchResult): string {
    return `${item.entityId}:${item.previewImageUrl ?? ""}`;
  }

  function previewImageLoading(index: number): "eager" | "lazy" {
    return index < highPriorityPreviewCount ? "eager" : "lazy";
  }

  function previewImageFetchPriority(index: number): "high" | "low" {
    return index < highPriorityPreviewCount ? "high" : "low";
  }

  function markPreviewLoaded(item: SearchResult): void {
    loadedPreviewImages = new Set([...loadedPreviewImages, previewLoadKey(item)]);
  }


  function collectAgendaItemIds(items?: MeetingAgendaItem[]): Set<string> {
    const ids = new Set<string>();
    const walk = (nodes?: MeetingAgendaItem[]) => {
      for (const node of nodes ?? []) {
        ids.add(node.id);
        walk(node.agenda_items);
      }
    };
    walk(items);
    return ids;
  }

  function groupMotionsByAgendaItem(
    motions: MeetingMotion[] | undefined,
    agendaItemIds: Set<string>,
  ): Record<string, MeetingMotion[]> {
    const grouped: Record<string, MeetingMotion[]> = {};
    for (const motion of motions ?? []) {
      if (!motion.agenda_item || !agendaItemIds.has(motion.agenda_item)) {
        continue;
      }
      (grouped[motion.agenda_item] ??= []).push(motion);
    }
    return grouped;
  }

  function toggleAnalyticsOptOut(): void {
    analyticsOptOut = !analyticsOptOut;
    setAnalyticsOptOut(analyticsOptOut);
  }

  function loadPreferredDetailMode(): "text" | "pdf" {
    try {
      const stored = window.localStorage.getItem(DETAIL_MODE_STORAGE_KEY);
      return stored === "text" ? "text" : "pdf";
    } catch {
      return "pdf";
    }
  }

  function persistPreferredDetailMode(mode: "text" | "pdf"): void {
    preferredDetailMode = mode;
    try {
      window.localStorage.setItem(DETAIL_MODE_STORAGE_KEY, mode);
    } catch {
      // Ignore storage failures; the in-memory preference still works for this session.
    }
  }

  function loadDetailSheetWidth(): number | null {
    try {
      const stored = Number(window.localStorage.getItem(DETAIL_SHEET_WIDTH_STORAGE_KEY));
      return Number.isFinite(stored) && stored >= DETAIL_SHEET_MIN_WIDTH ? stored : null;
    } catch {
      return null;
    }
  }

  function persistDetailSheetWidth(width: number | null): void {
    detailSheetWidth = width;
    try {
      if (width === null) {
        window.localStorage.removeItem(DETAIL_SHEET_WIDTH_STORAGE_KEY);
      } else {
        window.localStorage.setItem(DETAIL_SHEET_WIDTH_STORAGE_KEY, String(Math.round(width)));
      }
    } catch {
      // Ignore storage failures; the in-memory width still works for this session.
    }
  }

  // The sheet stays centered, so dragging one gutter moves both edges:
  // every pixel of drag changes the width by two.
  function startDetailSheetResize(event: PointerEvent, edge: -1 | 1): void {
    if (!detailDialogEl || event.button !== 0) return;
    event.preventDefault();
    const gutter = event.currentTarget as HTMLElement;
    const startX = event.clientX;
    const startWidth = detailDialogEl.getBoundingClientRect().width;
    const maxWidth = detailDialogEl.closest(".detail-overlay")?.getBoundingClientRect().width ??
      window.innerWidth;
    detailSheetResizing = true;
    gutter.setPointerCapture(event.pointerId);

    const onMove = (move: PointerEvent) => {
      const width = startWidth + 2 * edge * (move.clientX - startX);
      detailSheetWidth = Math.min(Math.max(width, DETAIL_SHEET_MIN_WIDTH), maxWidth);
    };
    const onUp = () => {
      detailSheetResizing = false;
      gutter.removeEventListener("pointermove", onMove);
      gutter.removeEventListener("pointerup", onUp);
      gutter.removeEventListener("pointercancel", onUp);
      persistDetailSheetWidth(detailSheetWidth);
    };
    gutter.addEventListener("pointermove", onMove);
    gutter.addEventListener("pointerup", onUp);
    gutter.addEventListener("pointercancel", onUp);
  }

  function escapeRegex(value: string): string {
    return value.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }

  function getHighlightTerms(value: string): string[] {
    const normalized = value.trim();
    if (!normalized) return [];
    return [...new Set(
      normalized
        .split(/\s+/)
        .map((term) => term.trim())
        .filter((term) => term.length >= 2),
    )].sort((left, right) => right.length - left.length);
  }

  /** The transcript owns its own marks.
   *
   * This highlighter rewrites the DOM in place, and the recording panel is
   * rendered by Svelte with its own find bar and its own <mark> elements.
   * Stripping and re-inserting nodes underneath Svelte detaches the ones it is
   * tracking: the observed result was a transcript that reported "2 / 3" while
   * only one highlight survived in the DOM. */
  const OWN_HIGHLIGHTS_SELECTOR = ".recording";

  function clearHighlightedText(root: HTMLElement): void {
    for (const mark of root.querySelectorAll("mark")) {
      if (mark.closest(OWN_HIGHLIGHTS_SELECTOR)) continue;
      const parent = mark.parentNode;
      if (!parent) continue;
      parent.replaceChild(document.createTextNode(mark.textContent ?? ""), mark);
      parent.normalize();
    }
  }

  function highlightElementText(root: HTMLElement, value: string): void {
    clearHighlightedText(root);
    const terms = getHighlightTerms(value);
    if (terms.length === 0) return;

    const pattern = new RegExp(`(${terms.map(escapeRegex).join("|")})`, "gi");
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const nodes: Text[] = [];

    while (walker.nextNode()) {
      const node = walker.currentNode as Text;
      const parent = node.parentElement;
      if (!parent || parent.closest("mark, script, style")) continue;
      if (parent.closest(OWN_HIGHLIGHTS_SELECTOR)) continue;
      if (!node.nodeValue?.trim()) continue;
      nodes.push(node);
    }

    for (const node of nodes) {
      const text = node.nodeValue ?? "";
      pattern.lastIndex = 0;
      if (!pattern.test(text)) continue;

      pattern.lastIndex = 0;
      const fragment = document.createDocumentFragment();
      let lastIndex = 0;

      for (const match of text.matchAll(pattern)) {
        const index = match.index ?? 0;
        if (index > lastIndex) fragment.append(text.slice(lastIndex, index));
        const mark = document.createElement("mark");
        mark.textContent = match[0];
        fragment.appendChild(mark);
        lastIndex = index + match[0].length;
      }

      if (lastIndex < text.length) fragment.append(text.slice(lastIndex));
      node.parentNode?.replaceChild(fragment, node);
    }
  }

  async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
    const response = await fetch(url, init);
    const body = await response.text();
    let payload: (T & { error?: string }) | null = null;

    if (body) {
      try {
        payload = JSON.parse(body) as T & { error?: string };
      } catch {
        if (!response.ok) {
          throw new Error(body.trim() || `Verzoek mislukt (${response.status})`);
        }
        throw new Error("Ongeldige API-respons ontvangen.");
      }
    }

    if (!response.ok) {
      throw new Error(
        payload && typeof payload === "object" && "error" in payload && payload.error
          ? String(payload.error)
          : `Verzoek mislukt (${response.status})`,
      );
    }

    if (payload === null) {
      throw new Error("Lege API-respons ontvangen.");
    }

    return payload;
  }

  async function loadSources(): Promise<void> {
    const payload = await fetchJson<AdminSourcesResponse>("/api/sources?implemented=true");
    sources = (payload.sources ?? []).filter((source) => source.implemented && !source.isAggregate);
  }

  function closeDetail(updateUrl = true): void {
    const closingEntityId = detailItem?.entityId ?? "";
    detailOpen = false;
    detailLoading = false;
    detailItem = null;
    detailContent = null;
    detailMode = "text";
    detailPage = "";
    detailPdfPageCount = 0;
    detailPdfCurrentPage = 1;
    detailPdfJumpOpen = false;
    detailPdfJumpValue = "";
    if (updateUrl && view) {
      view = "";
      writeRouteState();
    }

    if (closingEntityId) {
      window.setTimeout(() => {
        restoreResultCardFocus(closingEntityId);
      }, 40);
    }
  }

  function resultCardForEntity(entityId: string): HTMLElement | null {
    return document.querySelector<HTMLElement>(
      `.result-card[data-result-id="${CSS.escape(entityId)}"]`,
    );
  }

  function restoreResultCardFocus(entityId: string): void {
    const card = resultCardForEntity(entityId);
    if (!card) {
      return;
    }

    scrollResultCardIntoView(entityId);
    card.focus({ preventScroll: true });
    card.classList.remove("result-card--returning");
    void card.offsetWidth;
    card.classList.add("result-card--returning");
    window.setTimeout(() => {
      card.classList.remove("result-card--returning");
    }, 1200);
  }

  function scrollResultCardIntoView(entityId: string): void {
    const card = resultCardForEntity(entityId);
    if (!card) {
      return;
    }

    card.scrollIntoView({
      block: "center",
      behavior: "smooth",
    });
  }

  function activeDetailScrollContainer(): HTMLElement | null {
    if (!detailOpen) {
      return null;
    }

    if (detailMode === "pdf") {
      return detailPdfEl?.querySelector<HTMLElement>(".pdf-document") ?? detailPdfEl;
    }

    return activeDetailTextSurface() ?? detailDialogEl;
  }

  /**
   * The reader pane that holds searchable text in the current mode: the rendered
   * markdown for a document, the agenda for a meeting. Both get the query
   * highlighted and both are the element that actually scrolls.
   */
  function activeDetailTextSurface(): HTMLElement | null {
    if (detailMode !== "text") {
      return null;
    }

    return detailItem?.entityType === "Meeting" ? detailMeetingEl : detailTextEl;
  }

  async function focusActiveDetailSurface(): Promise<void> {
    await tick();
    activeDetailScrollContainer()?.focus({ preventScroll: true });
  }

  function scrollActiveDetailContent(event: KeyboardEvent): boolean {
    const container = activeDetailScrollContainer();
    if (!container) {
      return false;
    }

    const pageStep = Math.max(120, Math.round(container.clientHeight * 0.85));
    const lineStep = 72;

    switch (event.key) {
      case "ArrowDown":
        container.scrollBy({ top: lineStep, behavior: "smooth" });
        return true;
      case "ArrowUp":
        container.scrollBy({ top: -lineStep, behavior: "smooth" });
        return true;
      case "PageDown":
      case " ":
        container.scrollBy({ top: pageStep, behavior: "smooth" });
        return true;
      case "PageUp":
        container.scrollBy({ top: -pageStep, behavior: "smooth" });
        return true;
      case "Home":
        container.scrollTo({ top: 0, behavior: "smooth" });
        return true;
      case "End":
        container.scrollTo({ top: container.scrollHeight, behavior: "smooth" });
        return true;
      default:
        return false;
    }
  }

  function isEditableKeyboardTarget(target: EventTarget | null): boolean {
    if (!(target instanceof HTMLElement)) {
      return false;
    }

    return Boolean(target.closest("input, textarea, select, [contenteditable='true']"));
  }

  function parsePageNumber(value: string): number | null {
    const parsed = Number.parseInt(value, 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  }

  function currentDetailPdfPage(): number {
    return detailPdfCurrentPage;
  }

  async function loadDetailContent(entityId: string): Promise<EntityContentResponse | null> {
    if (detailCache.has(entityId)) {
      return detailCache.get(entityId) ?? null;
    }

    const inFlight = detailRequests.get(entityId);
    if (inFlight) {
      return await inFlight;
    }

    const request = (async () => {
      const response = await fetch(`/api/entities/${encodeURIComponent(entityId)}`);
      if (response.status === 404) {
        detailCache.set(entityId, null);
        return null;
      }

      // Removed, and the body says why: say that rather than a load failure.
      if (response.status === 410) {
        const gone = (await response.json().catch(() => null)) as { error?: string } | null;
        throw new Error(gone?.error ?? "Dit resultaat is verwijderd.");
      }

      if (!response.ok) {
        throw new Error("Documentdetail kon niet worden geladen.");
      }

      const payload = (await response.json()) as EntityContentResponse;
      detailCache.set(entityId, payload);
      return payload;
    })();

    detailRequests.set(entityId, request);

    try {
      return await request;
    } finally {
      detailRequests.delete(entityId);
    }
  }

  async function prefetchDetailContent(entityId: string): Promise<void> {
    if (detailCache.has(entityId) || detailRequests.has(entityId)) {
      return;
    }

    try {
      await loadDetailContent(entityId);
    } catch {
      // Ignore prefetch failures; explicit opens should surface real errors.
    }
  }

  function prefetchAdjacentDetails(entityId: string): void {
    const currentIndex = results.findIndex((item) => item.entityId === entityId);
    if (currentIndex < 0) {
      return;
    }

    const previousItem = results[currentIndex - 1];
    const nextItem = results[currentIndex + 1];

    if (previousItem) {
      void prefetchDetailContent(previousItem.entityId);
    }

    if (nextItem) {
      void prefetchDetailContent(nextItem.entityId);
      return;
    }

    if (hasMore && !loadingMore) {
      const currentLength = results.length;
      void (async () => {
        await loadMoreResults();
        const appendedNextItem = results[currentLength];
        if (appendedNextItem) {
          await prefetchDetailContent(appendedNextItem.entityId);
        }
      })();
    }
  }

  async function syncDetailText(): Promise<void> {
    if (detailMode !== "text") return;
    // Don't resolve the surface yet: when switching from the PDF view the text
    // container only mounts after the next render, so the binding is still
    // null here. Wait for the re-render (and one frame for layout) first.
    await tick();
    await new Promise<void>((resolve) => {
      requestAnimationFrame(() => resolve());
    });
    const surface = activeDetailTextSurface();
    if (!surface) return;
    highlightElementText(surface, query);
    // The recording panel mounts (and reports its hit) during the tick this
    // function already waited for, so the flag is settled by now. When the term
    // was spoken, that is the match the reader came for — scrolling the agenda
    // to an incidental mention of the same word below the video would take the
    // player off screen.
    const firstMatch = detailTranscriptHit ? null : surface.querySelector<HTMLElement>("mark");
    if (firstMatch) {
      surface.classList.remove("detail-sheet__surface--highlighting");
      void surface.offsetWidth;
      surface.classList.add("detail-sheet__surface--highlighting");
      const containerRect = surface.getBoundingClientRect();
      const matchRect = firstMatch.getBoundingClientRect();
      const targetTop = surface.scrollTop + (matchRect.top - containerRect.top)
        - (surface.clientHeight / 2) + (matchRect.height / 2);
      surface.scrollTo({
        top: Math.max(0, targetTop),
        behavior: "smooth",
      });
    } else {
      surface.classList.remove("detail-sheet__surface--highlighting");
      surface.scrollTop = 0;
    }
  }

  /**
   * Re-mark newly rendered content without touching the scroll position — an
   * agenda document expanded in place shouldn't yank the reader back.
   */
  async function refreshDetailHighlights(): Promise<void> {
    await tick();
    const surface = activeDetailTextSurface();
    if (!surface) return;
    highlightElementText(surface, query);
  }

  async function openDetail(item: SearchResult, updateUrl = true, pageOverride: number | null = null): Promise<void> {
    detailItem = item;
    detailLoading = true;
    detailOpen = true;
    detailContent = null;
    detailQuery = query;
    detailTranscriptHit = false;
    detailMode = "text";
    detailPage = `${pageOverride ?? item.matchedPage ?? 1}`;
    detailPdfPageCount = 0;
    detailPdfCurrentPage = parsePageNumber(detailPage) ?? 1;
    detailPdfJumpOpen = false;
    detailPdfJumpValue = "";
    scrollResultCardIntoView(item.entityId);

    if (updateUrl && view !== item.entityId) {
      view = item.entityId;
      writeRouteState();
    }

    const content = await loadDetailContent(item.entityId);
    if (view && view !== item.entityId) return;

    detailContent = content;
    detailLoading = false;
    const hasPdf = Boolean(content?.pdfUrl);
    // A motion opens on its text, whatever the stored preference says: the
    // outcome and the vote breakdown only render there, and they are the
    // reason to open a motion at all. The PDF stays one click away.
    detailMode = content?.motion
      ? "text"
      : !content?.markdownText?.trim() && hasPdf
        ? "pdf"
        : preferredDetailMode === "pdf" && hasPdf
          ? "pdf"
          : "text";

    prefetchAdjacentDetails(item.entityId);

    if (detailMode === "text") {
      await syncDetailText();
    }
  }

  function jumpToFirstPdfPage(): void {
    if (!detailOpen || detailMode !== "pdf") {
      return;
    }

    detailPdfJumpOpen = false;
    detailPdfJumpValue = "1";
    detailPage = "1";
    detailPdfCurrentPage = 1;
    writeRouteState("replace");
  }

  async function openPdfPageJump(): Promise<void> {
    if (!detailOpen || detailMode !== "pdf") {
      return;
    }

    detailPdfJumpOpen = true;
    detailPdfJumpValue = `${currentDetailPdfPage()}`;
    await tick();
    detailPdfJumpInputEl?.focus();
    detailPdfJumpInputEl?.select();
  }

  function closePdfPageJump(): void {
    detailPdfJumpOpen = false;
    detailPdfJumpValue = "";
  }

  function submitPdfPageJump(): void {
    if (!detailOpen || detailMode !== "pdf") {
      closePdfPageJump();
      return;
    }

    const parsed = parsePageNumber(detailPdfJumpValue);
    if (!parsed) {
      closePdfPageJump();
      return;
    }

    const bounded = detailPdfPageCount > 0 ? Math.min(detailPdfPageCount, parsed) : parsed;
    detailPage = `${Math.max(1, bounded)}`;
    detailPdfCurrentPage = Math.max(1, bounded);
    writeRouteState("replace");
    closePdfPageJump();
  }

  async function openDetailById(
    entityId: string,
    updateUrl = true,
    pageOverride: number | null = null,
  ): Promise<void> {
    const existing = results.find((item) => item.entityId === entityId);
    if (existing) {
      await openDetail(existing, updateUrl, pageOverride);
      return;
    }

    const content = await loadDetailContent(entityId);
    if (!content) {
      closeDetail(false);
      return;
    }

    await openDetail({
      entityId: content.entityId,
      entityType: content.entityType,
      entityTypeLabel: content.entityTypeLabel ?? (content.entityType === "Meeting" ? "Vergadering" : "Document"),
      organization: content.organization ?? "Onbekende organisatie",
      date: content.date ?? "Datum onbekend",
      title: content.title ?? "Ongetiteld",
      summary: "",
      sortDate: content.sortDate,
      downloadUrl: content.downloadUrl,
    }, updateUrl, pageOverride);
  }

  function handleAgendaDocumentOpen(event: CustomEvent<{ entityId: string }>): void {
    void openDetailById(event.detail.entityId);
  }

  async function navigateDetail(direction: -1 | 1): Promise<void> {
    if (!detailItem) {
      return;
    }

    const currentIndex = results.findIndex((item) => item.entityId === detailItem?.entityId);
    if (currentIndex < 0) {
      return;
    }

    const targetIndex = currentIndex + direction;
    if (targetIndex >= 0 && targetIndex < results.length) {
      await openDetail(results[targetIndex]);
      return;
    }

    if (direction > 0 && hasMore && !loadingMore) {
      const previousLength = results.length;
      await loadMoreResults();
      if (results.length > previousLength) {
        const nextItem = results[previousLength];
        if (nextItem) {
          await openDetail(nextItem);
        }
      }
    }
  }

  function currentSearchSignature(): string {
    const { query, organization, entityType, sort, dateFrom, dateTo } = currentRouteState();
    return JSON.stringify({ query, organization, entityType, sort, dateFrom, dateTo });
  }

  async function fetchSearchPage(
    offset: number,
    signal?: AbortSignal,
    withTotal = false,
  ): Promise<SearchResponse> {
    const params = routeStateToSearchParams({ ...currentRouteState(), view: "" });
    params.set("offset", `${offset}`);
    params.set("limit", `${PAGE_SIZE}`);
    if (!withTotal) params.set("total", "later");
    return await fetchJson<SearchResponse>(`/api/search?${params.toString()}`, { signal });
  }

  function cancelPendingTotal(): void {
    totalAbortController?.abort();
    totalAbortController = null;
    totalPending = false;
  }

  /** Estimating the number of results of a new query takes longer than finding
   * the results, so the list is shown first and the number filled in here. A
   * failure costs the reader only the number. */
  async function loadPendingTotal(): Promise<void> {
    const controller = new AbortController();
    totalAbortController = controller;
    totalPending = true;
    try {
      const payload = await fetchSearchPage(0, controller.signal, true);
      if (totalAbortController !== controller || !totalPending) return;
      totalCount = payload.totalCount ?? null;
      totalIsApproximate = payload.totalIsApproximate ?? false;
      totalPending = false;
    } catch {
      // The title stays without a number.
    } finally {
      if (totalAbortController === controller) totalAbortController = null;
    }
  }

  async function runSearch(mode: "push" | "replace" = "push"): Promise<void> {
    cancelPendingTotal();
    const hasFilters = hasActiveSearchFilters();

    if (!hasFilters) {
      searchAbortController?.abort();
      searchAbortController = null;
      searched = false;
      results = [];
      totalCount = 0;
      totalIsApproximate = false;
      hasMore = false;
      activeSearchSignature = "";
      nextSearchOffset = PAGE_SIZE;
      closeDetail(false);
      if (mode) writeRouteState(mode);
      return;
    }

    // A type or a period alone gives the API nothing to search or browse, and
    // it refuses that (#349). The answer was always empty; say so without the
    // round trip.
    if (!query.trim() && !organization.trim()) {
      searchAbortController?.abort();
      searchAbortController = null;
      searched = true;
      searchError = null;
      results = [];
      totalCount = 0;
      totalIsApproximate = false;
      hasMore = false;
      activeSearchSignature = currentSearchSignature();
      if (mode) writeRouteState(mode);
      return;
    }

    loading = true;
    loadingMore = false;
    searchError = null;
    if (mode) writeRouteState(mode);
    const requestId = ++searchRequestId;
    const signature = currentSearchSignature();
    activeSearchSignature = signature;
    searchAbortController?.abort();
    searchAbortController = new AbortController();
    const { signal } = searchAbortController;

    try {
      const payload = await fetchSearchPage(0, signal);
      if (requestId !== searchRequestId) return;
      results = payload.results ?? [];
      totalCount = payload.totalCount ?? null;
      totalIsApproximate = payload.totalIsApproximate ?? false;
      hasMore = payload.hasMore ?? false;
      nextSearchOffset = PAGE_SIZE;
      if (payload.totalPending) void loadPendingTotal();

      if (view) {
        const selected = results.find((item) => item.entityId === view);
        if (selected) {
          await openDetail(selected, false, parsePageNumber(detailPage));
        } else {
          // A shared link points at one thing; whether that thing happens to
          // sit in the first page of results for the query it was shared with
          // is an accident. Motions made this obvious — they are rarely their
          // own top hit — but it silently broke every deep link.
          await openDetailById(view, false, parsePageNumber(detailPage));
        }
      } else {
        closeDetail(false);
      }
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError") {
        return;
      }
      if (requestId === searchRequestId) {
        results = [];
        totalCount = null;
        totalIsApproximate = false;
        hasMore = false;
        nextSearchOffset = PAGE_SIZE;
        searchError = error instanceof Error && error.message
          ? error.message
          : "Zoeken mislukt. Probeer het opnieuw.";
      }
    } finally {
      if (requestId === searchRequestId) {
        if (searchAbortController?.signal === signal) {
          searchAbortController = null;
        }
        loading = false;
      }
    }
  }

  async function loadMoreResults(): Promise<void> {
    if (!searched || loading || loadingMore || !hasMore) {
      return;
    }

    const signature = currentSearchSignature();
    if (signature !== activeSearchSignature) {
      return;
    }

    loadingMore = true;
    const requestId = searchRequestId;

    try {
      const requestedOffset = nextSearchOffset;
      const payload = await fetchSearchPage(requestedOffset);
      if (requestId !== searchRequestId || signature !== activeSearchSignature) {
        return;
      }

      const nextResults = payload.results ?? [];
      const seen = new Set(results.map((item) => item.entityId));
      const newResults = nextResults.filter((item) => !seen.has(item.entityId));
      results = [...results, ...newResults];
      nextSearchOffset = requestedOffset + PAGE_SIZE;
      if (payload.totalCount !== undefined) {
        cancelPendingTotal();
        totalCount = payload.totalCount;
        totalIsApproximate = payload.totalIsApproximate ?? totalIsApproximate;
      }
      hasMore = newResults.length > 0 && (payload.hasMore ?? false);
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError") {
        return;
      }
      throw error;
    } finally {
      if (requestId === searchRequestId) {
        loadingMore = false;
      }
    }
  }

  function scheduleSearch(delayMs = 300): void {
    if (debounceTimer) window.clearTimeout(debounceTimer);
    debounceTimer = window.setTimeout(() => {
      debounceTimer = undefined;
      void runSearch();
    }, delayMs);
  }

  function onQueryInput(): void {
    if (!searched) {
      return;
    }

    if (!query.trim()) {
      void runSearch("replace");
      return;
    }

    if (query.trim().length < 2 && !hasAdvancedSearchFilters()) {
      cancelPendingTotal();
      searchAbortController?.abort();
      searchAbortController = null;
      results = [];
      totalCount = null;
      totalIsApproximate = false;
      hasMore = false;
      loading = false;
      loadingMore = false;
      activeSearchSignature = "";
      nextSearchOffset = PAGE_SIZE;
      return;
    }

    scheduleSearch();
  }

  /** Empty the field the way the native control would.
   *
   * `type="search"` gives WebKit its own clear button, which fires a `search`
   * event; that is the path this mirrors, so clearing behaves the same however
   * the reader does it. Focus goes back to the field, because the reason to
   * clear a search is to type another one. */
  async function clearQuery(): Promise<void> {
    query = "";
    queryInputEl?.focus();
    onQueryInput();
    await onQuerySearch();
  }

  async function onQuerySearch(): Promise<void> {
    if (!searched && !hasActiveSearchFilters()) {
      return;
    }

    if (!searched) {
      // Searching from a folded hero starts at the results, not at whatever
      // paragraph of the home page the reader had scrolled to.
      window.scrollTo({ top: 0 });
      await flipModeChange(() => {
        searched = true;
      });
    }
    void runSearch("replace");
  }

  function onFilterChange(): void {
    if (debounceTimer) {
      window.clearTimeout(debounceTimer);
      debounceTimer = undefined;
    }

    if (!searched) {
      return;
    }

    void runSearch();
  }

  function onSourceChange(event: CustomEvent<{ value: string }>): void {
    organization = event.detail.value;
    onFilterChange();
  }

  function applyState(state: SearchRouteState): void {
    query = state.query;
    organization = state.organization;
    entityType = state.entityType;
    sort = state.sort || "date_desc";
    dateFrom = state.dateFrom;
    dateTo = state.dateTo;
    view = state.view;
    detailPage = state.page;
    detailPdfCurrentPage = parsePageNumber(state.page) ?? 1;
    filtersOpen = hasAdvancedSearchFilters();
  }

  function handlePdfPageChange(event: CustomEvent<{ page: number; pageCount: number }>): void {
    if (!detailOpen || !detailItem || detailMode !== "pdf") {
      return;
    }

    detailPdfPageCount = event.detail.pageCount;
    detailPdfCurrentPage = event.detail.page;
    if (!detailPdfJumpOpen) {
      detailPdfJumpValue = `${event.detail.page}`;
    }
    const nextPage = `${event.detail.page}`;
    if (detailPage === nextPage) {
      return;
    }

    detailPage = nextPage;
    writeRouteState("replace");
  }

  async function syncFromUrl(replace = false): Promise<void> {
    const nextState = routeStateFromUrl(new URL(window.location.href));
    applyState(nextState);

    if (redirectLegacyApiDocsHash()) {
      return;
    }

    // A link with only `view` (the sitemaps' entityUrl()) has no search to run:
    // the API refuses one without query or organization, so open the item directly (#444).
    const viewOnly = view && !query.trim() && !organization.trim();
    if (viewOnly || (!hasActiveSearchFilters() && !view)) {
      cancelPendingTotal();
      searched = false;
      results = [];
      totalCount = null;
      totalIsApproximate = false;
      hasMore = false;
      activeSearchSignature = "";
      nextSearchOffset = PAGE_SIZE;
      if (viewOnly) {
        await openDetailById(view, false, parsePageNumber(detailPage));
      } else {
        closeDetail(false);
        focusQuery();
      }
      return;
    }

    searched = true;
    await runSearch(replace ? "replace" : "push");
  }

  function handlePopstate(): void {
    void syncFromUrl(true);
  }

  /** Digits typed within this window build one number, so a meeting with more
   * than nine agenda items is still reachable from the keyboard: "1" then "2"
   * is chapter 12, while a lone "1" that is not followed by anything is
   * chapter 1. */
  const CHAPTER_KEY_WINDOW_MS = 700;
  let chapterKeyBuffer = "";
  let chapterKeyTimer: number | undefined;

  function jumpToChapterNumber(number: number): void {
    const chapter = orderedChapters[number - 1];
    if (chapter) {
      seekPrimaryRecording(chapter.start_seconds);
    }
  }

  /** Number keys jump the video to that agenda item, numbered as the transcript
   * shows them: play order, from the primary recording's chapters. */
  function handleChapterKey(event: KeyboardEvent): boolean {
    if (orderedChapters.length === 0 || !/^[0-9]$/.test(event.key)) {
      return false;
    }
    if (event.ctrlKey || event.metaKey || event.altKey) {
      return false;
    }

    chapterKeyBuffer += event.key;
    window.clearTimeout(chapterKeyTimer);

    const number = Number.parseInt(chapterKeyBuffer, 10);
    // Nothing can extend this into a chapter that exists, so act now rather
    // than make the reader wait out the window for a jump that is already
    // decided.
    if (number * 10 > orderedChapters.length) {
      chapterKeyBuffer = "";
      jumpToChapterNumber(number);
      return true;
    }

    chapterKeyTimer = window.setTimeout(() => {
      const pending = Number.parseInt(chapterKeyBuffer, 10);
      chapterKeyBuffer = "";
      jumpToChapterNumber(pending);
    }, CHAPTER_KEY_WINDOW_MS);
    return true;
  }

  function handleDetailKeydown(event: KeyboardEvent): void {
    if (!detailOpen) {
      return;
    }

    if (event.key === "Escape") {
      closeDetail();
      return;
    }

    if (event.key === "ArrowLeft") {
      event.preventDefault();
      void navigateDetail(-1);
      return;
    }

    if (event.key === "ArrowRight") {
      event.preventDefault();
      void navigateDetail(1);
      return;
    }

    if (isEditableKeyboardTarget(event.target)) {
      return;
    }

    if (handleChapterKey(event)) {
      event.preventDefault();
      return;
    }

    if (scrollActiveDetailContent(event)) {
      event.preventDefault();
    }
  }

  onMount(async () => {
    analyticsOptOut = analyticsOptedOut();
    analyticsBlockedBySignal = browserSignalsNoTracking();
    preferredDetailMode = loadPreferredDetailMode();
    detailSheetWidth = loadDetailSheetWidth();
    updateInitialLoadingCardCount();
    fetch("/api/stats")
      .then((r) => r.json())
      .then(
        (stats: {
          documentCount?: number;
          organizationCount?: number;
          municipalityCount?: number;
          waterBoardCount?: number;
          provinceCount?: number;
        }) => {
          indexDocumentCount = stats.documentCount ?? null;
          indexOrganizationCount = stats.organizationCount ?? null;
          indexMunicipalityCount = stats.municipalityCount ?? indexMunicipalityCount;
          indexWaterBoardCount = stats.waterBoardCount ?? indexWaterBoardCount;
          indexProvinceCount = stats.provinceCount ?? indexProvinceCount;
        },
      )
      .catch(() => {});
    await loadSources();
    await syncFromUrl(true);
    document.addEventListener("keydown", handleDetailKeydown);
    window.addEventListener("resize", updateInitialLoadingCardCount);
    loadMoreObserver = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) {
        void loadMoreResults();
      }
    }, { rootMargin: "960px 0px" });
    if (!hasActiveSearchFilters() && !view) {
      focusQuery();
    }
  });

  onDestroy(() => {
    if (debounceTimer) {
      window.clearTimeout(debounceTimer);
      debounceTimer = undefined;
    }
    searchAbortController?.abort();
    window.clearTimeout(chapterKeyTimer);
    document.removeEventListener("keydown", handleDetailKeydown);
    window.removeEventListener("resize", updateInitialLoadingCardCount);
    loadMoreObserver?.disconnect();
    loadMoreObserver = null;
    document.body.classList.remove("body--locked");
  });

  $: {
    loadMoreObserver?.disconnect();
    if (loadMoreObserver && loadMoreSentinelEl && searched && hasMore) {
      loadMoreObserver.observe(loadMoreSentinelEl);
    }
  }

  $: {
    const shouldLockBody = detailOpen;
    document.body.classList.toggle("body--locked", shouldLockBody);
  }

  $: if (detailOpen && detailMode === "text" && detailContent) {
    void syncDetailText();
  }

  $: initialResultsLoading = searched && loading && results.length === 0;
  /** The corpus counter a few centimetres above this one is formatted, so an
   * unseparated six-digit number beside it read as a slip rather than a
   * choice. And `~` is jargon: a screen reader either says "tilde" or skips
   * it, and skipping it turns an estimate into an exact number. */
  const formatCount = (value: number): string => value.toLocaleString("nl-NL");
  $: resultsTitle = !searched
    ? "Zoek op organisatie of onderwerp"
    : loading
      ? "Zoeken..."
      : searchError
        ? "Zoekopdracht geweigerd"
        : totalPending
          ? "Resultaten"
        : totalIsApproximate && totalCount !== null
          ? `Resultaten (ongeveer ${formatCount(totalCount)})`
          : `Resultaten (${formatCount(totalCount ?? results.length)})`;
  /** The title follows the state, because the URL already does.
   *
   * Researching this means putting several searches in tabs side by side, and
   * every one of them read "OpenBesluitvorming" — a row of identical tabs with
   * nothing to tell them apart, and a history and bookmark list that recorded
   * the same name for every page. The document open in the reader wins over
   * the query behind it, which is what the reader is actually looking at. */
  $: pageTitle = detailItem?.title
    ? `${detailItem.title} — ${siteName}`
    : query.trim()
      ? `${query.trim()} — zoeken — ${siteName}`
      : siteName;

  $: selectedSource = sources.find((source) => source.key === organization) ?? null;
  $: detailIndex = detailItem ? results.findIndex((item) => item.entityId === detailItem.entityId) : -1;
  $: hasPreviousDetail = detailIndex > 0;
  $: hasNextDetail = detailIndex >= 0 && (detailIndex < results.length - 1 || hasMore);
  // Once there are results the collapse is `searched`'s business, whichever
  // way the search started. The home fold hands back the space it was holding
  // open rather than leaving it above the results.
  $: if (searched && heroPinned) {
    heroPinned = false;
    syncHeroFoldSpacer();
  }

  $: detailMarkdownHtml = renderDocumentMarkdown(detailContent?.markdownText);
  $: agendaItemIds = collectAgendaItemIds(detailContent?.agenda);
  // A motion only renders inside the agenda when we resolved it to an item
  // that is actually on this agenda; the rest go in a section below, so a
  // motion is never silently dropped from the page.
  $: motionsByAgendaItem = groupMotionsByAgendaItem(detailContent?.motions, agendaItemIds);
  $: unplacedMotions = (detailContent?.motions ?? []).filter(
    (motion) => !motion.agenda_item || !agendaItemIds.has(motion.agenda_item),
  );

  let recordingPlayers: Array<{ seek: (seconds: number) => void } | undefined> = [];

  /** Jumping from an agenda item scrolls the player into view first: the
   * agenda sits below the video, so seeking without scrolling would start
   * playback somewhere off screen. */
  function seekPrimaryRecording(seconds: number): void {
    const player = recordingPlayers[0];
    if (!player) {
      return;
    }
    player.seek(seconds);
    detailMeetingEl?.querySelector(".recording")?.scrollIntoView({
      block: "start",
      behavior: "smooth",
    });
  }

  /** The first recording drives the agenda's play buttons. Meetings with more
   * than one media file are rare (none in a 66-meeting sample, though
   * Amsterdam's two-day sittings have them), and pointing the agenda at two
   * different timelines at once would be worse than pointing it at the first. */
  $: primaryRecording = detailContent?.recordings?.[0];
  /** Play order, matching the numbers the transcript prints on its chapter
   * headings — that is what a number key addresses. */
  $: orderedChapters = [...(primaryRecording?.chapters ?? [])].sort(
    (left, right) => left.start_seconds - right.start_seconds,
  );
  $: playheadByAgendaItem = Object.fromEntries(
    (primaryRecording?.chapters ?? [])
      .filter((chapter) => chapter.agenda_item)
      .map((chapter) => [chapter.agenda_item as string, chapter.start_seconds]),
  );
  $: loadMoreSkeletonCount = totalCount !== null
    ? Math.max(1, Math.min(PAGE_SIZE, totalCount - results.length))
    : PAGE_SIZE;
  $: if (detailOpen && detailMode === "text" && detailContent && detailMarkdownHtml) {
    void syncDetailText();
  }

  $: if (detailOpen) {
    detailMode;
    detailLoading;
    detailItem?.entityType;
    detailTextEl;
    detailMeetingEl;
    detailPdfEl;
    void focusActiveDetailSurface();
  }
</script>

<svelte:head>
  <title>{pageTitle}</title>
</svelte:head>

<svelte:window on:popstate={handlePopstate} on:scroll|passive={onWindowScroll} />

<div class:page-shell--search={searched} class="page-shell">
  <header
    use:watchHeroHeight
    class:hero--search={searched || heroPinned}
    class:hero--scrubbed={heroPinned && !searched}
    class:hero--fold-snap={heroSnapped}
    class="hero"
    style={`--hero-fold: ${searched ? 1 : heroFoldProgress}; --hero-fade: ${
      searched ? 1 : heroFadeProgress
    }${heroSurfaceHeight === null ? "" : `; --hero-surface-height: ${heroSurfaceHeight}px`}`}
  >
    <div class="hero__glow hero__glow--left"></div>
    <div class="hero__glow hero__glow--right"></div>
    <div class="hero__frame">
      <div class="hero__masthead">
        <!-- Admin link removed — double-click "vergaderstukken" to access admin -->
        <a
          class="hero__vng"
          href="https://www.vngrealisatie.nl/"
          rel="noopener noreferrer"
          target="_blank"
        >
          <img src={vngLogo} alt="VNG Realisatie" width="96" height="50" />
        </a>
        <div bind:this={brandBlockEl} class="hero__brand-block">
          <h1 bind:this={brandEl} class="brand">
            <a
              class="brand__link"
              href="/"
              on:click|preventDefault={() => {
                void clearToHome();
              }}
            >
              {#if oriBranding}
                <span class="brand__dark">Open</span><span class="brand__light">Raadsinformatie</span>
              {:else}
                <span class="brand__dark">Open</span><span class="brand__light">Besluitvorming</span>
              {/if}
            </a>
          </h1>

          <p class="brand__alias">
            {#if oriBranding}
              heet binnenkort <strong>OpenBesluitvorming</strong>
            {:else}
              voorheen <strong>OpenRaadsinformatie</strong>
            {/if}
          </p>

          <ul class="hero__meta">
            <li on:dblclick={() => { window.location.href = "/admin.html"; }}><strong>{(indexDocumentCount ?? fallbackDocumentCount).toLocaleString("nl-NL")}</strong> vergaderstukken</li>
            <li>
              <button
                type="button"
                class="hero__meta-trigger"
                aria-expanded={homeOrgPickerOpen}
                aria-haspopup="listbox"
                aria-controls={homeOrgPickerOpen ? "home-org-picker" : undefined}
                on:click={async () => {
                  const opening = !homeOrgPickerOpen;
                  homeOrgPickerOpen = opening;
                  if (opening) {
                    await tick();
                    homeOrgPickerRef?.focusInput();
                  }
                }}
              >
                <span class="hero__meta-trigger__label">
                  <strong>{indexOrganizationCount ?? fallbackOrganizationCount}</strong>
                  organisaties
                </span>
                <span class="hero__meta-trigger__chevron" aria-hidden="true"></span>
              </button>
            </li>
          </ul>
          {#if homeOrgPickerOpen && !searched}
            <div id="home-org-picker" class="hero__org-picker" transition:fade={{ duration: 140 }}>
              <SourcePicker
                bind:this={homeOrgPickerRef}
                options={sources}
                bind:value={homeOrgPickerValue}
                placeholder="Zoek een organisatie..."
                subtitle={publicSourcePickerSubtitle}
                valueSelector={(source) => source.key}
                on:change={(event) => {
                  const next = event.detail.value;
                  if (!next) return;
                  organization = next;
                  homeOrgPickerOpen = false;
                  homeOrgPickerValue = "";
                  // From the home page `searched` is still false, so
                  // onFilterChange() would short-circuit. onQuerySearch
                  // runs the home→results transition then searches.
                  void onQuerySearch();
                }}
              />
            </div>
          {/if}
        </div>
      </div>

      <form
        class="search-panel"
        on:submit|preventDefault={() => {
          // Route form submit through onQuerySearch so the home→results
          // transition (flipModeChange + searched=true) runs before the
          // fetch. Calling runSearch() directly here left searched=false,
          // so {#if searched} gated the results panel away until the input's
          // separate on:search event happened to fire a second runSearch.
          void onQuerySearch();
        }}
      >
        <div class="search-panel__query-row">
          <label bind:this={primarySearchFieldEl} class="search-field search-field--primary">
            <!-- The one field every visitor uses was the one without a name:
                 every other control here already carries an sr-only label, and
                 a placeholder is not one — it disappears the moment you type,
                 and voice control cannot address a field it cannot name. -->
            <span class="sr-only">Zoeken in vergaderstukken</span>
            <svg class="search-field__icon" viewBox="0 0 24 24" aria-hidden="true">
              <circle cx="11" cy="11" r="7" />
              <path d="M16.5 16.5 21 21" />
            </svg>
            <input
              bind:this={queryInputEl}
              bind:value={query}
              name="query"
              type="search"
              placeholder="Zoeken in documenten, vergaderingen, agenda's, besluiten..."
              autocomplete="off"
              on:input={onQueryInput}
              on:search={() => {
                void onQuerySearch();
              }}
            />
            {#if query}
              <button
                type="button"
                class="search-field__clear"
                aria-label="Zoekopdracht wissen"
                on:click={clearQuery}
              >
                <svg viewBox="0 0 24 24" aria-hidden="true">
                  <path d="M6 6l12 12" />
                  <path d="M18 6 6 18" />
                </svg>
              </button>
            {/if}
          </label>
        </div>
      </form>
    </div>
  </header>

  <div bind:this={heroSpacerEl} class="hero-fold-spacer" aria-hidden="true"></div>

  {#if searched}
    <main class="content content--search" transition:fade={{ duration: 180 }}>
      <section class="search-results" aria-live="polite">
        <div class="search-results__heading">
          <div class="search-results__title-group">
            <h2 class="search-results__title">{resultsTitle}</h2>
          </div>
          <button
            type="button"
            class="ghost-button ghost-button--subtle search-results__toggle"
            aria-expanded={filtersOpen}
            on:click={() => {
              filtersOpen = !filtersOpen;
            }}
          >
            <span class="search-panel__toggle-icon" aria-hidden="true">⚙</span>
            <span class="search-panel__toggle-label">Filters</span>
          </button>
        </div>

        {#if filtersOpen}
          <div class="search-results__filters">
            <div class="search-panel__options">
              <SourcePicker
                options={sources}
                bind:value={organization}
                placeholder="Zoek organisatie"
                subtitle={publicSourcePickerSubtitle}
                valueSelector={(source) => source.key}
                on:change={onSourceChange}
              />

              <label class="select-field select-field--subtle select-field--compact">
                <span class="sr-only">Type resultaat</span>
                <select bind:value={entityType} name="entityType" on:change={onFilterChange}>
                  <option value="">Type</option>
                  <option value="Document">Documenten</option>
                  <option value="Meeting">Vergaderingen</option>
                  <option value="Motion">Moties</option>
                  <option value="Recording">Videotulen</option>
                </select>
              </label>

              <label class="search-field search-field--subtle search-field--compact">
                <span class="sr-only">Vanaf vergaderdatum</span>
                <input
                  bind:value={dateFrom}
                  name="dateFrom"
                  type="date"
                  title="Vanaf deze vergaderdatum"
                  on:change={onFilterChange}
                />
              </label>

              <label class="search-field search-field--subtle search-field--compact">
                <span class="sr-only">Tot en met vergaderdatum</span>
                <input
                  bind:value={dateTo}
                  name="dateTo"
                  type="date"
                  title="Tot en met deze vergaderdatum"
                  on:change={onFilterChange}
                />
              </label>

              <label class="select-field select-field--subtle select-field--compact">
                <span class="sr-only">Sorteren</span>
                <select bind:value={sort} name="sort" on:change={() => void runSearch("replace")}>
                  <option value="date_desc">Nieuwste eerst</option>
                  <option value="date_asc">Oudste eerst</option>
                  <option value="title_asc">Titel A-Z</option>
                </select>
              </label>
            </div>
          </div>
        {/if}

        <div class:result-list--loading={loading} class="result-list" aria-busy={loading}>
          {#if initialResultsLoading}
            {#each Array.from({ length: initialLoadingCardCount }) as _, index}
              <article
                class="surface-card result-card result-card--skeleton"
                aria-hidden="true"
                style={`animation-delay:${index * 70}ms`}
              >
                <div class="result-card__meta">
                  <div class="result-card__tags">
                    <span class="skeleton pill pill--skeleton"></span>
                    <span class="skeleton pill pill--soft pill--skeleton"></span>
                  </div>
                  <span class="skeleton result-card__date result-card__line result-card__line--date"></span>
                </div>
                <span class="skeleton result-card__line result-card__line--title"></span>
                <span class="skeleton result-card__line result-card__line--body"></span>
                <span class="skeleton result-card__line result-card__line--body result-card__line--short"></span>
              </article>
            {/each}
          {:else if searchError && !loading}
            <div class="result-state result-state--error" role="alert">{searchError}</div>
          {:else if results.length === 0 && !loading}
            <div class="result-state">Geen resultaten gevonden voor deze zoekopdracht.</div>
          {:else}
            {#each results as item, index (item.entityId)}
              <article
                class="surface-card surface-card--lift result-card"
                class:result-card--with-preview={Boolean(item.previewImageUrl)}
                data-result-id={item.entityId}
              >
                <div class:result-card__layout--with-preview={Boolean(item.previewImageUrl)} class="result-card__layout">
                  <!-- The meta row is a sibling of the content column, not a child, so that on
                       narrow viewports the preview can sit beside it as a corner thumbnail while
                       title and snippet keep the full card width. -->
                  <div class="result-card__meta">
                    <div class="result-card__tags">
                      <span class="pill">{item.organization}</span>
                      <span class="pill pill--soft">{item.entityTypeLabel}</span>
                      {#if item.pageCount && item.entityType === "Document"}
                        <!-- The number here used to be how many pages were
                             extracted, shown as if it were the document's
                             length: a 908-page report read "40 pagina's", and
                             nothing said that search had only seen the first
                             forty (#221). Where the two differ, say both. -->
                        {#if item.sourcePageCount && item.sourcePageCount > item.pageCount}
                          <span
                            class="pill pill--soft"
                            title="Alleen de eerste {item.pageCount} pagina's zijn doorzocht"
                          >{item.sourcePageCount} pagina's, {item.pageCount} doorzocht</span>
                        {:else}
                          <span class="pill pill--soft">{item.pageCount} pagina's</span>
                        {/if}
                      {/if}
                    </div>
                    <span class="result-card__date">{item.date}</span>
                  </div>

                  {#if item.previewImageUrl}
                    <div
                      class="result-card__preview"
                      class:result-card__preview--loaded={loadedPreviewImages.has(previewLoadKey(item))}
                      aria-hidden="true"
                    >
                      <img
                        alt=""
                        class="result-card__preview-image"
                        decoding="async"
                        fetchpriority={previewImageFetchPriority(index)}
                        loading={previewImageLoading(index)}
                        on:load={() => markPreviewLoaded(item)}
                        src={item.previewImageUrl}
                      />
                    </div>
                  {/if}

                  <div class="result-card__content">
                    <!-- The link is on the title alone, and covers the card
                         through ::after. As a button the accessible name was
                         the entire card — municipality, type, page count,
                         date, title and snippet, some forty words announced
                         per result, which made a list of 24 unusable to
                         navigate by. -->
                    <h3>
                      <a
                        class="result-card__link"
                        href={detailHref(item)}
                        on:click={(event) => {
                          if (!shouldOpenInApp(event)) {
                            return;
                          }
                          event.preventDefault();
                          void openDetail(item);
                        }}
                      >{item.title}</a>
                    </h3>
                    {#if item.summaryHtml}
                      <p>{@html item.summaryHtml}</p>
                    {:else}
                      <p>{item.summary}</p>
                    {/if}
                  </div>
                </div>
              </article>
            {/each}

            {#if loadingMore}
              {#each Array.from({ length: loadMoreSkeletonCount }) as _, index}
                <article
                  class="surface-card result-card result-card--skeleton"
                  aria-hidden="true"
                  style={`animation-delay:${index * 70}ms`}
                >
                  <div class="result-card__meta">
                    <div class="result-card__tags">
                      <span class="skeleton pill pill--skeleton"></span>
                      <span class="skeleton pill pill--soft pill--skeleton"></span>
                    </div>
                    <span class="skeleton result-card__date result-card__line result-card__line--date"></span>
                  </div>
                  <span class="skeleton result-card__line result-card__line--title"></span>
                  <span class="skeleton result-card__line result-card__line--body"></span>
                  <span class="skeleton result-card__line result-card__line--body result-card__line--short"></span>
                </article>
              {/each}
            {/if}

            {#if hasMore}
              <div bind:this={loadMoreSentinelEl} class="result-list__sentinel" aria-hidden="true">
              </div>
            {:else if searched && results.length > 0 && !loading && !loadingMore}
              <div class="result-list__end">Geen verdere resultaten.</div>
            {/if}
          {/if}
        </div>
      </section>
    </main>
  {:else}
    <main class="content content--home" transition:fade={{ duration: 220 }}>
      <div class="home-about">
        <h1 class="home-about__title">
          Doorzoek vergaderstukken
          van gemeenten, provincies en waterschappen
        </h1>

        <div class="home-about__prose prose-detail">
          <p>
            OpenBesluitvorming is een initiatief dat de besluitvorming van decentrale overheden toegankelijker en
            transparanter maakt. Via één centrale zoekomgeving kunnen gebruikers openbare vergaderingen, agenda&apos;s,
            moties, amendementen, documenten en andere besluitvormingsinformatie van gemeenten, provincies en
            waterschappen doorzoeken.
          </p>
          <p>
            De gegevens worden automatisch verzameld uit de openbare raads- en bestuursinformatiesystemen van
            deelnemende overheden en vervolgens als open data beschikbaar gesteld via een zoekmachine en
            <a class="inline-link" href={API_DOCS_PATH}>API</a>.
          </p>
          <p>
            Met OpenBesluitvorming kun je momenteel zoeken in meer dan
            {(indexDocumentCount ?? fallbackDocumentCount).toLocaleString("nl-NL")} vergaderstukken van
            {indexMunicipalityCount} gemeenten, {indexProvinceCount} provincies en {indexWaterBoardCount} waterschappen.
            Naast documenten zijn ook rijkere data beschikbaar over onder andere stemgedrag.
          </p>

          <h2>Belangrijke update – hergebruik API</h2>
          <p>
            De zoek API is vernieuwd en per heden beschikbaar. Toevoegingen zijn onder andere bulkexport en
            incrementele synchronisatie. Bent u gebruiker van de oude API, houd er dan rekening mee dat deze per
            1 november 2026 niet meer beschikbaar is.
          </p>
          <p>
            Om de overgang naar de nieuwe API te faciliteren is een
            <a href="/docs/migration-guide">migration guide</a>
            beschikbaar gesteld. Mocht blijken dat iets in de API niet functioneert of beter kan, dan kunt u dit melden
            op de
            <a href="https://github.com/ontola/openbesluitvorming/issues" rel="noopener noreferrer" target="_blank"
              >issue tracker</a>.
          </p>

          <h2>Door wie</h2>
          <p>
            Vanuit het
            <a href="https://www.open-overheid.nl/over-open-overheid/actieplan-open-overheid" rel="noopener noreferrer"
              target="_blank">actieplan open overheid</a>
            werkte
            <a href="https://www.vngrealisatie.nl/" rel="noopener noreferrer" target="_blank">VNG Realisatie</a>
            in samenwerking met de
            <a href="https://openstate.eu/nl/" rel="noopener noreferrer" target="_blank">Open State Foundation</a>
            aan het openstellen van besluitvorming van gemeenten als open data. Ten behoeve van de Wet Open Overheid
            heeft VNG het informatiemodel in samenwerking met IPO en UvW uitgebreid en verrijkt en daarmee ook
            toepasbaar gemaakt voor provincies en waterschappen.
          </p>
          <p>
            De technische infrastructuur is
            <a href="https://github.com/ontola/openbesluitvorming" rel="noopener noreferrer" target="_blank"
              >open source</a>
            ontwikkeld door
            <a href="https://ontola.io/nl" rel="noopener noreferrer" target="_blank">Ontola</a>
            en wordt gebruikt door een breed netwerk van overheden en maatschappelijke organisaties. Via de beschikbare
            <a class="inline-link" href={API_DOCS_PATH}>API-documentatie</a>
            en
            <a href="/docs/migration-guide">migration guide</a>
            kunnen ontwikkelaars, onderzoekers en andere hergebruikers de gegevens eenvoudig integreren in eigen
            toepassingen.
          </p>

          <h2>Toekomst</h2>
          <p>
            Momenteel wordt in samenwerking met onder andere IPO, UvW, BZK, Logius KOOP en leveranciers gewerkt aan de
            ORI API. Deze ORI API zorgt voor verbinding tussen de bestuursorganen en onder andere de Generieke
            Woo-voorziening. Door het gebruik van deze ORI API zullen de bestuursorganen dan ook in staat zijn deze
            rijke informatiestroom geautomatiseerd actief openbaar te maken in het kader van de Wet Open Overheid. Heel
            concreet betreft het de informatiecategorieën 3.3 2a (ingekomen stukken) en 3.3 2c (vergaderstukken en
            verslagen) die de Generieke Woo-voorziening dan kan ophalen bij de bron.
          </p>
          <p>
            Daarbovenop kan elke partij, net als de Generieke Woo-voorziening, zich door deze ORI API gedragen als
            hergebruiker en gebruik maken van deze rijke collectie.
          </p>
          <p>
            Het uiteindelijke doel is dat de Generieke Woo-voorziening conform de Common Ground principes de data bij de
            bron zal ophalen. Dit stelt de Generieke Woo-voorziening in staat de raadpleegfunctie over te nemen van deze
            huidige raadpleegomgeving die als overbrugging geldt tot dat moment.
          </p>
          <p>
            Documentatie over deze ontwikkeling is op
            <a href="https://vng-realisatie.github.io/ODS-Open-Raadsinformatie/" rel="noopener noreferrer" target="_blank">GitHub</a>
            na te lezen.
          </p>

          <h2>Voor wie is deze app?</h2>
          <ul>
            <li><strong>Ambtenaren</strong> zoeken naar hoe andere overheden bepaalde problemen oplossen.</li>
            <li><strong>Ontwikkelaars</strong> gaan aan de slag met deze data om eigen apps te maken.</li>
            <li><strong>Betrokken burgers</strong> zoeken wat overheden hebben gezegd over een bepaald onderwerp.</li>
            <li><strong>Belangenbehartigers</strong> kunnen volgen waar beslissingen over (gaan) worden gemaakt.</li>
            <li><strong>Journalisten</strong> zien hoe besluitvorming zich heeft ontwikkeld over tijd.</li>
          </ul>

          <h2>Jouw gemeente, provincie of waterschap toevoegen</h2>
          <p>
            Als je wilt dat ook jouw organisatie aangesloten wordt op OpenBesluitvorming, vraag dan de griffie van je
            (gemeente)raad om
            <a href="https://formulieren.vngrealisatie.nl/deelname_openraadsinformatie" rel="noopener noreferrer"
              target="_blank">dit formulier</a>
            in te vullen.
          </p>

          <h2>Andere apps gemaakt met deze data</h2>
          <p>
            Alle data (moties, vergaderingen, documenten, agendapunten, stukken…) zijn gratis te gebruiken. Deze
            zoekmachine is dan ook maar één van de apps die is gemaakt met de data:
          </p>
          <ul>
            <li>
              <a href="https://1848.nl" rel="noopener noreferrer" target="_blank">1848.nl</a>: volg thema&apos;s die
              worden besproken en ontvang meldingen
            </li>
            <li>
              <a href="https://www.debatrijk.nl/" rel="noopener noreferrer" target="_blank">debatrijk</a>: maakt alle
              informatie over de gemeenteraad helder en toegankelijk
            </li>
            <li>
              <a href="https://www.tno.nl/nl/digitaal/artificiele-intelligentie/gpt-nl/" rel="noopener noreferrer"
                target="_blank">GPT-NL</a>: een soeverein taalmodel voor Nederland
            </li>
            <li>
              <a href="https://opub.nl/" rel="noopener noreferrer" target="_blank">O Pub</a>: raadpleegomgeving van
              Woo-informatie
            </li>
            <li>
              Jouw app hier? Mail
              <a href="mailto:sander.bakker@vng.nl">Sander Bakker</a>.
            </li>
          </ul>

          <h2>Contact</h2>
          <p>
            Technische vragen, klachten of suggesties over deze zoekmachine en de zoek API kunnen op de
            <a href="https://github.com/ontola/openbesluitvorming/issues" rel="noopener noreferrer" target="_blank"
              >issue tracker van het project</a>
            geplaatst worden.
          </p>
          <p>
            Voor informatie over de ORI-API standaard voor leveranciers kun je kijken op
            <a href="https://github.com/VNG-Realisatie/ODS-Open-Raadsinformatie" rel="noopener noreferrer" target="_blank"
              >deze repository</a>.
          </p>
          <p>
            Voor algemene vragen kunt u mailen naar
            <a href="mailto:sander.bakker@vng.nl">Sander Bakker</a>.
          </p>

          <h2>Analyse en privacy</h2>
          <p>
            We meten hoe vaak deze zoekmachine gebruikt wordt met twee privacyvriendelijke alternatieven voor
            Google Analytics: Umami, dat Ontola zelf host op een eigen server bij Hetzner in Duitsland, en Swetrix.
            Per paginabezoek gaat er naar elk van beide één verzoek met de opgevraagde pagina, de verwijzende
            pagina, je browser- en apparaattype, je taalinstelling en het land waar je vandaan komt. Er worden geen
            cookies geplaatst en er wordt niets in je browser opgeslagen. Je IP-adres wordt niet bewaard: het wordt
            bij binnenkomst omgerekend tot een code die na een dag (Swetrix) of een maand (Umami) niets meer zegt,
            en we volgen je niet over andere websites. Umami telt ook dát je zoekt of een document opent, maar niet
            wat je zoekt of welk document. We gebruiken deze gegevens alleen om geaggregeerde
            bezoekersrapportages te maken en
            verkopen ze aan niemand door. Wil je niet meegeteld worden, zet de meting dan hieronder uit.
          </p>
          <p class="analytics-optout">
            {#if analyticsBlockedBySignal}
              <!-- De knop zou hier niets toevoegen: het browsersignaal houdt de meting al tegen. -->
              <span class="analytics-optout__status">
                De meting staat uit: je browser stuurt een Do Not Track- of Global Privacy
                Control-signaal.
              </span>
            {:else}
              <button type="button" class="ghost-button ghost-button--subtle" on:click={toggleAnalyticsOptOut}>
                {analyticsOptOut ? "Meting weer aanzetten" : "Meting uitzetten"}
              </button>
              <span class="analytics-optout__status">
                {analyticsOptOut
                  ? "De meting staat uit in deze browser."
                  : "De meting staat aan in deze browser."}
              </span>
            {/if}
          </p>
          <p>
            Bij verzoeken aan de API leggen we de user agent vast en een code die uit je IP-adres is berekend met een
            sleutel die elke dag wordt vervangen. Zo zien we hoeveel verschillende programma's de API gebruiken en
            wie we moeten waarschuwen bij wijzigingen. Na die dag is de code niet meer terug te leiden tot een
            IP-adres. Deze gegevens bewaren we 15 dagen bij onze monitoringdienst SigNoz, in de EU.
          </p>
          <p>
            Gaat er in de site iets mis, dan stuurt je browser een foutmelding naar onze server: de technische
            omschrijving, het soort scherm, je browser en je besturingssysteem. Heb je de meting hierboven uitgezet,
            dan gebeurt dat niet. Met de feedbackknop stuur je je bericht en, als je dat invult, je e-mailadres; het
            formulier laat zien wat er verder meegaat. Je IP-adres, je zoekvraag en het document dat je open hebt
            sturen we niet mee.
          </p>
          <p>
            Foutmeldingen en feedback komen terecht op een eigen server van Ontola, bij Hetzner in Duitsland. We
            bewaren ze daar 90 dagen. In back-ups kunnen ze daarna nog ongeveer drie weken staan. Ontola krijgt van
            een nieuwe melding een mail via Postmark, een dienst in de VS. Daarin staat om wat voor melding het gaat,
            niet wat je schreef of wat je e-mailadres is.
          </p>

          <h2>Disclaimer</h2>
          <p>
            De data in deze zoekmachine komt uit vergadersystemen gekoppeld aan OpenBesluitvorming. Deze data is met
            toestemming van de deelnemende gemeenten, provincies en waterschappen geïmporteerd uit diverse
            vergadersystemen. De data kan door het importeren incompleet, onjuist of niet up-to-date zijn. Het
            eigenaarschap van de data ligt bij de organisaties die de data hebben aangemaakt, of de respectievelijke
            auteurs van de documenten.
          </p>
          <p>
            Mocht u als gemeente onverhoopt, bijvoorbeeld om privacyredenen, raadsinformatie lokaal verwijderen, dan
            zijn deze data niet direct verwijderd in andere raadpleegomgevingen. Indien stukken ontoegankelijk gemaakt
            moeten worden op OpenBesluitvorming dan ontvangen we graag een bericht met de URL van het bestand. Dit
            kunt u mailen naar <a href="mailto:sander.bakker@vng.nl">Sander Bakker</a>.
          </p>
        </div>
      </div>
    </main>
  {/if}
</div>

{#if detailOpen && detailItem}
  <section class="detail-overlay" transition:fade={{ duration: 160 }}>
    <button
      type="button"
      class="detail-overlay__backdrop"
      aria-label="Sluiten"
      on:click={() => closeDetail()}
    ></button>
    <div
      class="detail-sheet-gutter"
      class:detail-sheet-gutter--active={detailSheetResizing}
      role="separator"
      aria-orientation="vertical"
      aria-label="Breedte aanpassen (dubbelklik voor standaardbreedte)"
      title="Sleep om de breedte aan te passen; dubbelklik voor standaardbreedte"
      on:pointerdown={(event) => startDetailSheetResize(event, -1)}
      on:dblclick={() => persistDetailSheetWidth(null)}
    ></div>
    <div
      bind:this={detailDialogEl}
      class="detail-sheet detail-sheet--reader"
      style={detailSheetWidth === null ? "" : `width: min(${Math.round(detailSheetWidth)}px, 100%);`}
      aria-modal="true"
      aria-labelledby="detail-title"
      tabindex="-1"
      role="dialog"
      in:scale={{ duration: 200, start: 0.97 }}
      out:scale={{ duration: 160, start: 0.985 }}
    >
      <div class="detail-sheet__header">
        <div class="detail-sheet__header-bar">
          <div class="detail-sheet__meta">
            <span class="pill">{detailItem.organization}</span>
            <span class="pill pill--soft">{detailItem.entityTypeLabel}</span>
            <span class="detail-sheet__date">{detailItem.date}</span>
            {#if detailContent?.dateModified && detailContent.dateModifiedIso?.slice(0, 10) !== detailContent.sortDate?.slice(0, 10)}
              <span class="detail-sheet__date detail-sheet__date--modified" title="Datum waarop het bronsysteem dit stuk voor het laatst heeft gewijzigd">
                bijgewerkt {detailContent.dateModified}
              </span>
            {/if}
          </div>

          <div class="detail-sheet__header-actions">
              {#if detailContent?.pdfUrl}
                <div class="detail-sheet__view-switch">
                  <button
                    type="button"
                    class="detail-sheet__view-toggle"
                    aria-pressed={detailMode === "text"}
                    on:click={async () => {
                      persistPreferredDetailMode("text");
                      detailMode = "text";
                      await syncDetailText();
                    }}
                  >
                    Tekst
                  </button>
                  <button
                    type="button"
                    class="detail-sheet__view-toggle"
                    aria-pressed={detailMode === "pdf"}
                    on:click={() => {
                      persistPreferredDetailMode("pdf");
                      detailMode = "pdf";
                    }}
                  >
                    PDF
                  </button>
                </div>
              {/if}
            <!-- The supplier's own page (#340): for a meeting the portal, with
                 late documents and the live stream. A document's source is
                 usually the very file Download already links to, so it only
                 gets its own button when it is somewhere else. -->
            {#if detailContent?.sourceUrl && detailContent.sourceUrl !== (detailContent.downloadUrl ?? detailItem.downloadUrl)}
              <a
                class="ghost-button button-with-icon"
                href={detailContent.sourceUrl}
                target="_blank"
                rel="noopener noreferrer"
                title="Bekijk bij de bron"
              >
                <span class="button-icon" aria-hidden="true">↗</span>
                <span class="button-label">Bron</span>
              </a>
            {/if}
            {#if detailContent?.downloadUrl || detailItem.downloadUrl}
              <a
                class="primary-button button-with-icon"
                href={detailContent?.downloadUrl ?? detailItem.downloadUrl}
                aria-label="Download"
                download
              >
                <span class="button-icon" aria-hidden="true">↓</span>
                <span class="button-label">Download</span>
              </a>
            {/if}
            <!-- Nav sits after everything optional, next to the always-present close
                 button: the row is right-aligned, so anything to the left of these can
                 appear or vanish (download, the Tekst/PDF switch) without shifting them.
                 Stepping through results with repeated clicks depends on that. -->
            <div class="detail-sheet__nav">
              <button
                type="button"
                class="ghost-button detail-sheet__nav-button"
                aria-label="Vorige resultaat"
                disabled={!hasPreviousDetail}
                on:click={() => {
                  void navigateDetail(-1);
                }}
              >
                ←
              </button>
              <button
                type="button"
                class="ghost-button detail-sheet__nav-button"
                aria-label="Volgende resultaat"
                disabled={!hasNextDetail}
                on:click={() => {
                  void navigateDetail(1);
                }}
              >
                →
              </button>
            </div>
            <button
              class="ghost-button button-with-icon"
              type="button"
              aria-label="Sluiten"
              on:click={() => closeDetail()}
            >
              <span class="button-icon" aria-hidden="true">×</span>
              <span class="button-label">Sluiten</span>
            </button>
          </div>
        </div>

        <div class="detail-sheet__header-top">
          <!-- meetingId is whatever the document is referenced by. For a register
               entry or an attachment without a meeting that is the organization,
               and a link to it only led back to the search page (#334). -->
          {#if detailContent?.meetingId?.startsWith("meeting:") || detailContent?.meetingId?.startsWith("motion:")}
            <button
              type="button"
              class="detail-sheet__meeting-crumb"
              on:click={() => void openDetailById(detailContent.meetingId)}
            >
              ← {detailContent.meetingId.startsWith("motion:")
                ? "Bekijk motie"
                : "Bekijk vergadering"}
            </button>
          {/if}
          <h2 id="detail-title">{detailItem.title}</h2>
        </div>
      </div>

      <div class="detail-sheet__body">
        <!-- Above the mode switch on purpose: the outcome and the vote
             breakdown are why someone opens a motion, and they should not
             disappear the moment the reader switches to the PDF. -->
        {#if detailContent?.motion && !detailLoading}
          <div class="detail-sheet__motion-summary">
            <MotionCard motion={detailContent.motion} variant="row" />
          </div>
        {/if}
        {#if detailMode === "text"}
          {#if detailItem.entityType === "Meeting"}
            <div
              bind:this={detailMeetingEl}
              class="detail-sheet__surface detail-sheet__meeting"
              tabindex="-1"
            >
              {#if !detailLoading && detailContent?.recordings?.length}
                <div class="detail-sheet__recordings">
                  <p class="detail-sheet__meeting-label">
                    {detailContent.recordings[0].media_type === "audio" ? "Audio" : "Video"}
                  </p>
                  {#each detailContent.recordings as recording, index (recording.id)}
                    <MeetingRecordingPlayer
                      {recording}
                      initialQuery={detailQuery}
                      bind:this={recordingPlayers[index]}
                      on:transcriptmatch={() => (detailTranscriptHit = true)}
                    />
                  {/each}
                </div>
              {/if}

              <div class="detail-sheet__meeting-intro">
                <p class="detail-sheet__meeting-label">Agenda</p>
                {#if !detailLoading && detailContent?.agenda?.length}
                  <p class="detail-sheet__meeting-copy">
                    Bekijk agendapunten en gekoppelde documenten van deze vergadering.
                  </p>
                {/if}
              </div>
              {#if detailLoading}
                <ReaderLoading label="Agenda wordt geladen…" variant="agenda" />
              {:else if detailContent?.agenda?.length}
                <MeetingAgendaTree
                  items={detailContent.agenda}
                  {motionsByAgendaItem}
                  {playheadByAgendaItem}
                  on:opendocument={handleAgendaDocumentOpen}
                  on:documentpreview={() => void refreshDetailHighlights()}
                  on:seek={(event) => seekPrimaryRecording(event.detail.seconds)}
                />
              {:else}
                <p class="detail-sheet__meeting-empty">Geen agenda beschikbaar.</p>
              {/if}

              {#if !detailLoading && unplacedMotions.length > 0}
                <div class="detail-sheet__motions">
                  <p class="detail-sheet__meeting-label">
                    {detailContent?.agenda?.length
                      ? "Overige moties en amendementen"
                      : "Moties en amendementen"}
                  </p>
                  {#each unplacedMotions as motion (motion.id)}
                    <MotionCard {motion} on:open={handleAgendaDocumentOpen} />
                  {/each}
                </div>
              {/if}
            </div>
          {:else}
            <div
              bind:this={detailTextEl}
              class="detail-sheet__surface detail-sheet__text prose-detail"
              tabindex="-1"
            >
              {#if detailLoading}
                <ReaderLoading label="Tekst wordt geladen…" lines={7} />
              {:else}
                {@html detailMarkdownHtml}
              {/if}
            </div>
          {/if}
        {:else}
          <div
            bind:this={detailPdfEl}
            class="detail-sheet__surface detail-sheet__surface--flush detail-sheet__pdf"
            tabindex="-1"
          >
            <div class="detail-sheet__pdf-overlay">
              {#if detailPdfJumpOpen}
                <form class="detail-sheet__pdf-page-form" on:submit|preventDefault={submitPdfPageJump}>
                  <input
                    bind:this={detailPdfJumpInputEl}
                    bind:value={detailPdfJumpValue}
                    class="detail-sheet__pdf-page-input"
                    inputmode="numeric"
                    min="1"
                    max={detailPdfPageCount > 0 ? `${detailPdfPageCount}` : undefined}
                    on:blur={closePdfPageJump}
                    on:keydown={(event) => {
                      if (event.key === "Escape") {
                        event.preventDefault();
                        closePdfPageJump();
                      }
                    }}
                    pattern="[0-9]*"
                    type="number"
                  />
                  {#if detailPdfPageCount > 0}
                    <span class="detail-sheet__pdf-counter">/ {detailPdfPageCount}</span>
                  {/if}
                </form>
              {:else}
                <button
                  type="button"
                  class="detail-sheet__pdf-page-button"
                  aria-label="Ga naar pagina"
                  on:click={() => void openPdfPageJump()}
                >
                  <span class="detail-sheet__pdf-counter">
                    {detailPdfCurrentPage}{#if detailPdfPageCount > 0} / {detailPdfPageCount}{/if}
                  </span>
                </button>
              {/if}
              <button
                type="button"
                class="detail-sheet__pdf-jump"
                aria-label="Ga naar eerste pagina"
                disabled={detailPdfCurrentPage <= 1}
                on:click={jumpToFirstPdfPage}
              >
                ↑
              </button>
            </div>
            {#key detailItem.entityId}
              <PdfDocumentView
                initialPage={parsePageNumber(detailPage) ?? detailItem.matchedPage ?? null}
                on:pagechange={handlePdfPageChange}
                url={entityPdfProxyUrl(detailContent?.pdfEntityId ?? detailItem.entityId)}
              />
            {/key}
          </div>
        {/if}
      </div>
    </div>
    <div
      class="detail-sheet-gutter"
      class:detail-sheet-gutter--active={detailSheetResizing}
      role="separator"
      aria-orientation="vertical"
      aria-label="Breedte aanpassen (dubbelklik voor standaardbreedte)"
      title="Sleep om de breedte aan te passen; dubbelklik voor standaardbreedte"
      on:pointerdown={(event) => startDetailSheetResize(event, 1)}
      on:dblclick={() => persistDetailSheetWidth(null)}
    ></div>
  </section>
{/if}
