interface Entry {
  promise: Promise<Uint8Array>;
  bytes: number;
  timer?: ReturnType<typeof setTimeout>;
}

/** Shares one download of a PDF between the page images rendered from it.
 *
 * Opening a document asks for its first pages at once, so each PDF is kept for
 * a moment after its download. The bytes live outside the V8 heap, where
 * --max-old-space-size does not count them, so without a bound a crawler that
 * walks through documents can fill the host's memory. */
export class PdfFetchCache {
  private readonly entries = new Map<string, Entry>();
  private readonly waiting: Array<() => void> = [];
  private active = 0;
  private total = 0;

  constructor(
    private readonly download: (url: string) => Promise<Uint8Array>,
    private readonly options: { maxBytes: number; maxDownloads: number; ttlMs: number },
  ) {}

  /** Bytes of the finished downloads the cache holds. */
  get cachedBytes(): number {
    return this.total;
  }

  get(url: string): Promise<Uint8Array> {
    const cached = this.entries.get(url);
    if (cached) {
      return cached.promise;
    }
    const entry: Entry = { promise: this.load(url), bytes: 0 };
    this.entries.set(url, entry);
    entry.promise = entry.promise.then(
      (bytes) => {
        entry.bytes = bytes.byteLength;
        this.total += entry.bytes;
        const timer = setTimeout(() => this.remove(url, entry), this.options.ttlMs);
        Deno.unrefTimer(timer);
        entry.timer = timer;
        this.evictOver(this.options.maxBytes);
        return bytes;
      },
      (error) => {
        this.remove(url, entry);
        throw error;
      },
    );
    return entry.promise;
  }

  private async load(url: string): Promise<Uint8Array> {
    if (this.active >= this.options.maxDownloads) {
      // The finishing download hands its slot over, so `active` stays as is.
      await new Promise<void>((resolve) => this.waiting.push(resolve));
    } else {
      this.active += 1;
    }
    try {
      return await this.download(url);
    } finally {
      const next = this.waiting.shift();
      if (next) {
        next();
      } else {
        this.active -= 1;
      }
    }
  }

  private evictOver(limit: number): void {
    for (const [url, entry] of this.entries) {
      if (this.total <= limit) {
        return;
      }
      if (entry.bytes > 0) {
        this.remove(url, entry);
      }
    }
  }

  private remove(url: string, entry: Entry): void {
    if (this.entries.get(url) === entry) {
      this.entries.delete(url);
      this.total -= entry.bytes;
      // A pending timer would keep the evicted bytes alive until it fires.
      clearTimeout(entry.timer);
    }
  }
}
