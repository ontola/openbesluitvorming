<script lang="ts">
  import { createEventDispatcher, onDestroy, tick } from "svelte";
  import ReaderLoading from "./ReaderLoading.svelte";

  export let url = "";
  export let initialPage: number | null = null;

  const dispatch = createEventDispatcher<{ pagechange: { page: number; pageCount: number } }>();

  type PageEntry = {
    number: number;
    blobUrl: string | null;
    loading: boolean;
    error: boolean;
  };

  const PAGE_FETCH_BEHIND = 1;
  const PAGE_FETCH_AHEAD = 2;
  // Pages kept decoded on either side of the one being read. A 192 dpi page
  // decodes to about 14 MB; two dozen of those on each side is what gets a
  // phone's tab killed, and a reader rarely jumps more than a few pages.
  const PAGE_CACHE_BUFFER = 6;
  // A phone shows the page at two or three device pixels per CSS pixel; the
  // 96 dpi rendering that suits a laptop is mush there once zoomed (#286).
  const PAGE_SCALE = typeof window !== "undefined" && window.devicePixelRatio >= 1.5 ? 2 : 1;
  const DEFAULT_PAGE_ASPECT_RATIO = 1 / 1.414;

  let containerEl: HTMLDivElement | null = null;
  let resizeObserver: ResizeObserver | null = null;
  let scrollCheckTimer: number | undefined;
  let activePage = 0;
  let pageCount = 0;
  let pageEntries = new Map<number, PageEntry>();
  let pages: PageEntry[] = [];
  let loading = true;
  let error = "";
  let loadedUrl = "";
  let abortControllers = new Map<number, AbortController>();
  let lastScrollSignature = "";
  let pendingCenterPage = 0;
  let documentPageAspectRatio = DEFAULT_PAGE_ASPECT_RATIO;

  function targetPageNumber(): number {
    const value = initialPage ?? 1;
    return Math.max(1, Math.min(pageCount || value, value));
  }

  function pageImageUrl(pageNumber: number): string {
    return PAGE_SCALE === 1 ? `${url}/page/${pageNumber}` : `${url}/page/${pageNumber}?scale=${PAGE_SCALE}`;
  }

  function applyDocumentPageAspectRatio(ratio: number): void {
    documentPageAspectRatio = ratio;
    containerEl?.style.setProperty("--pdf-page-aspect-ratio", String(ratio));
  }

  function pageLookahead(centerPage: number): number[] {
    if (pageCount === 0) {
      // The first response tells us how long the document is; asking for
      // pages beyond it before then is a 404 for every page past the end.
      return [Math.max(1, centerPage)];
    }
    const bounded = Math.max(1, pageCount > 0 ? Math.min(pageCount, centerPage) : centerPage);
    const start = Math.max(1, bounded - PAGE_FETCH_BEHIND);
    const end = pageCount > 0 ? Math.min(pageCount, bounded + PAGE_FETCH_AHEAD) : bounded + PAGE_FETCH_AHEAD;
    return Array.from({ length: end - start + 1 }, (_, index) => start + index);
  }

  function pageCacheRange(centerPage: number): number[] {
    const bounded = Math.max(1, pageCount > 0 ? Math.min(pageCount, centerPage) : centerPage);
    const start = Math.max(1, bounded - PAGE_CACHE_BUFFER);
    const end = pageCount > 0 ? Math.min(pageCount, bounded + PAGE_CACHE_BUFFER) : bounded + PAGE_CACHE_BUFFER;
    return Array.from({ length: end - start + 1 }, (_, index) => start + index);
  }

  function desiredPageNumbers(): number[] {
    if (pageCount > 0) {
      return Array.from({ length: pageCount }, (_, index) => index + 1);
    }
    return pendingCenterPage > 0 ? [pendingCenterPage] : [];
  }

  function syncPages(): void {
    pages = desiredPageNumbers().map((pageNumber) =>
      pageEntries.get(pageNumber) ?? {
        number: pageNumber,
        blobUrl: null,
        loading: pageNumber === pendingCenterPage || pageCount === 0,
        error: false,
      }
    );
  }

  function warmPages(pageNumbers: number[]): void {
    for (const pageNum of pageNumbers) {
      const entry = pageEntries.get(pageNum);
      if (abortControllers.has(pageNum) || entry?.blobUrl || entry?.loading) continue;
      void fetchPage(pageNum);
    }
  }

  async function detectBlobAspectRatio(blob: Blob): Promise<number | null> {
    try {
      if ("createImageBitmap" in window) {
        const bitmap = await createImageBitmap(blob);
        const ratio = bitmap.width > 0 && bitmap.height > 0 ? bitmap.width / bitmap.height : null;
        bitmap.close();
        return ratio;
      }
    } catch {
      // Fall back to DOM image probing below.
    }

    return await new Promise<number | null>((resolve) => {
      const probeUrl = URL.createObjectURL(blob);
      const probe = new Image();
      probe.onload = () => {
        const ratio = probe.naturalWidth > 0 && probe.naturalHeight > 0
          ? probe.naturalWidth / probe.naturalHeight
          : null;
        URL.revokeObjectURL(probeUrl);
        resolve(ratio);
      };
      probe.onerror = () => {
        URL.revokeObjectURL(probeUrl);
        resolve(null);
      };
      probe.src = probeUrl;
    });
  }

  async function fetchPage(pageNumber: number): Promise<void> {
    const existingEntry = pageEntries.get(pageNumber);
    pageEntries.set(pageNumber, {
      number: pageNumber,
      blobUrl: existingEntry?.blobUrl ?? null,
      loading: true,
      error: false,
    });
    syncPages();

    const controller = new AbortController();
    abortControllers.set(pageNumber, controller);

    try {
      const response = await fetch(pageImageUrl(pageNumber), { signal: controller.signal });

      if (pageCount === 0 && response.ok) {
        const count = parseInt(response.headers.get("x-pdf-page-count") ?? "", 10);
        if (!isNaN(count) && count > 0) {
          pageCount = count;
          dispatch("pagechange", { page: activePage || targetPageNumber(), pageCount });
          syncPages();
        }
      }

      if (!response.ok) {
        // Nothing of this PDF can be shown, so say why instead of leaving an
        // empty page. A link to the file would only repeat the failure.
        if (pageCount === 0) {
          const body = (await response.json().catch(() => null)) as
            | { code?: string; error?: string }
            | null;
          if (body?.code === "pdf_fetch_failed" && body.error) {
            error = body.error;
          }
        }
        pageEntries.set(pageNumber, { number: pageNumber, blobUrl: null, loading: false, error: true });
        syncPages();
        return;
      }

      const blob = await response.blob();
      const detectedAspectRatio = await detectBlobAspectRatio(blob);
      if (detectedAspectRatio && Number.isFinite(detectedAspectRatio) && detectedAspectRatio > 0) {
        applyDocumentPageAspectRatio(detectedAspectRatio);
      }
      const blobUrl = URL.createObjectURL(blob);
      const previousEntry = pageEntries.get(pageNumber);
      if (previousEntry?.blobUrl) {
        URL.revokeObjectURL(previousEntry.blobUrl);
      }
      pageEntries.set(pageNumber, { number: pageNumber, blobUrl, loading: false, error: false });
      syncPages();
    } catch (errorValue) {
      if (errorValue instanceof Error && errorValue.name === "AbortError") return;
      pageEntries.set(pageNumber, { number: pageNumber, blobUrl: null, loading: false, error: true });
      syncPages();
    } finally {
      abortControllers.delete(pageNumber);
    }
  }

  function trimPageCache(centerPage: number): void {
    const keepPages = new Set(pageCacheRange(centerPage));
    for (const [pageNumber, entry] of pageEntries.entries()) {
      if (keepPages.has(pageNumber) || pageNumber === pendingCenterPage) {
        continue;
      }
      abortControllers.get(pageNumber)?.abort();
      abortControllers.delete(pageNumber);
      if (entry.blobUrl) {
        URL.revokeObjectURL(entry.blobUrl);
      }
      pageEntries.delete(pageNumber);
    }
    syncPages();
  }

  async function ensurePageVisible(pageNumber: number, behavior: ScrollBehavior = "smooth"): Promise<void> {
    activePage = pageNumber;
    dispatch("pagechange", { page: pageNumber, pageCount });
    warmPages(pageLookahead(pageNumber));
    trimPageCache(pageNumber);

    await tick();
    const pageEl = containerEl?.querySelector<HTMLElement>(`.pdf-document__page[data-page-number="${pageNumber}"]`);
    pageEl?.scrollIntoView({ block: "start", behavior });
  }

  async function initialize(): Promise<void> {
    if (!url || !containerEl) return;

    for (const ctrl of abortControllers.values()) ctrl.abort();
    for (const entry of pageEntries.values()) {
      if (entry.blobUrl) URL.revokeObjectURL(entry.blobUrl);
    }

    loading = true;
    error = "";
    loadedUrl = url;
    activePage = 0;
    pageCount = 0;
    pages = [];
    pageEntries = new Map();
    abortControllers = new Map();
    lastScrollSignature = "";
    applyDocumentPageAspectRatio(DEFAULT_PAGE_ASPECT_RATIO);

    const targetPage = targetPageNumber();
    pendingCenterPage = targetPage;
    syncPages();
    warmPages([targetPage]);
    loading = false;

    await tick();
    await ensurePageVisible(targetPage, "auto");
  }

  async function recenterOnLoadedPage(pageNumber: number): Promise<void> {
    if (pageNumber !== pendingCenterPage || !containerEl || loadedUrl !== url) return;
    pendingCenterPage = 0;
    await tick();
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        void ensurePageVisible(pageNumber, "auto");
      });
    });
  }

  function handlePageImageLoad(pageNumber: number): void {
    void recenterOnLoadedPage(pageNumber);
  }

  function mostVisiblePageNumber(): number | null {
    if (!containerEl || pages.length === 0) return null;

    const containerRect = containerEl.getBoundingClientRect();
    const viewportCenter = containerRect.top + containerRect.height / 2;
    let bestPage: number | null = null;
    let bestDistance = Infinity;

    for (const pageNum of desiredPageNumbers()) {
      const pageEl = containerEl.querySelector<HTMLElement>(`.pdf-document__page[data-page-number="${pageNum}"]`);
      if (!pageEl) continue;
      const rect = pageEl.getBoundingClientRect();
      const distance = Math.abs(rect.top + rect.height / 2 - viewportCenter);
      if (distance < bestDistance) {
        bestDistance = distance;
        bestPage = pageNum;
      }
    }

    return bestPage;
  }

  async function checkScrollPrefetch(): Promise<void> {
    if (pendingCenterPage > 0) return;

    const nextVisiblePage = mostVisiblePageNumber();
    if (!nextVisiblePage || nextVisiblePage === activePage) return;

    activePage = nextVisiblePage;
    dispatch("pagechange", { page: nextVisiblePage, pageCount });
    warmPages(pageLookahead(nextVisiblePage));
    trimPageCache(nextVisiblePage);
  }

  function scheduleScrollCheck(): void {
    if (scrollCheckTimer) window.clearTimeout(scrollCheckTimer);
    scrollCheckTimer = window.setTimeout(() => {
      scrollCheckTimer = undefined;
      void checkScrollPrefetch();
    }, 20);
  }

  $: if (containerEl && url && url !== loadedUrl) {
    void initialize();
  }

  $: if (!url) {
    for (const ctrl of abortControllers.values()) ctrl.abort();
    for (const entry of pageEntries.values()) {
      if (entry.blobUrl) URL.revokeObjectURL(entry.blobUrl);
    }
    pages = [];
    pageCount = 0;
    loadedUrl = "";
    loading = false;
    error = "";
    activePage = 0;
    pageEntries = new Map();
    abortControllers = new Map();
    pendingCenterPage = 0;
    applyDocumentPageAspectRatio(DEFAULT_PAGE_ASPECT_RATIO);
  }

  $: {
    const signature = `${url}::${initialPage ?? 1}`;
    if (loadedUrl === url && pageCount > 0 && signature !== lastScrollSignature) {
      lastScrollSignature = signature;
      const targetPage = targetPageNumber();
      warmPages(pageLookahead(targetPage));
      if (targetPage !== activePage) {
        void ensurePageVisible(targetPage);
      }
    }
  }

  $: if (containerEl && !resizeObserver) {
    resizeObserver = new ResizeObserver(() => void checkScrollPrefetch());
    resizeObserver.observe(containerEl);
  }

  $: initialPagePending = !pages.some((page) => page.blobUrl || page.error);

  onDestroy(() => {
    for (const ctrl of abortControllers.values()) ctrl.abort();
    for (const entry of pageEntries.values()) {
      if (entry.blobUrl) URL.revokeObjectURL(entry.blobUrl);
    }
    resizeObserver?.disconnect();
    if (scrollCheckTimer) window.clearTimeout(scrollCheckTimer);
  });
</script>

<div bind:this={containerEl} class="pdf-document" on:scroll={scheduleScrollCheck} tabindex="-1">
  {#if error}
    <p class="detail-sheet__pdf-fallback" role="status">{error}</p>
  {:else if initialPagePending}
    <!-- `loading` only spans a synchronous block, so it never covers the real
         wait: fetching the first page image. Hold the labelled state until a
         page has arrived (or failed, so a broken document still falls through
         to its own placeholder rather than loading forever). -->
    <ReaderLoading label="PDF wordt geladen…" variant="pages" />
  {:else}
    <div class="pdf-document__pages">
      {#each pages as page (page.number)}
        <figure
          class:pdf-document__page--match={page.number === initialPage}
          class="pdf-document__page"
          data-page-number={page.number}
        >
          <div class="pdf-document__page-media">
            {#if page.blobUrl}
              <img
                alt={`PDF pagina ${page.number}`}
                class="pdf-document__image"
                on:load={() => handlePageImageLoad(page.number)}
                src={page.blobUrl}
              />
            {:else if page.error}
              <div class="pdf-document__page-placeholder" aria-hidden="true"></div>
            {:else}
              <div class="skeleton pdf-document__page-placeholder" aria-hidden="true"></div>
            {/if}
          </div>
        </figure>
      {/each}
    </div>
  {/if}
</div>
