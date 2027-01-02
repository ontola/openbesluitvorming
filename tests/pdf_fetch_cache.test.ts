import assert from "node:assert/strict";
import { PdfFetchCache } from "../web/pdf_fetch_cache.ts";

const options = { maxBytes: 100, maxDownloads: 2, ttlMs: 60_000 };

Deno.test("pages of one PDF share a download", async () => {
  let downloads = 0;
  const cache = new PdfFetchCache(async () => {
    downloads += 1;
    return new Uint8Array(10);
  }, options);
  await Promise.all([cache.get("a"), cache.get("a"), cache.get("a")]);
  await cache.get("a");
  assert.equal(downloads, 1);
});

Deno.test("the cache drops the oldest PDFs over its byte limit", async () => {
  const downloaded: string[] = [];
  const cache = new PdfFetchCache(async (url) => {
    downloaded.push(url);
    return new Uint8Array(40);
  }, options);
  for (const url of ["a", "b", "c"]) {
    await cache.get(url);
  }
  assert.equal(cache.cachedBytes, 80);
  await cache.get("c");
  await cache.get("a");
  assert.deepEqual(downloaded, ["a", "b", "c", "a"]);
});

Deno.test("a PDF over the limit is served but not kept", async () => {
  const cache = new PdfFetchCache(async () => new Uint8Array(500), options);
  assert.equal((await cache.get("big")).byteLength, 500);
  assert.equal(cache.cachedBytes, 0);
});

Deno.test("downloads wait for a free slot, also after a failure", async () => {
  let active = 0;
  let peak = 0;
  const cache = new PdfFetchCache(async (url) => {
    active += 1;
    peak = Math.max(peak, active);
    await new Promise((resolve) => setTimeout(resolve, 5));
    active -= 1;
    if (url === "0") {
      throw new Error("download failed");
    }
    return new Uint8Array(1);
  }, options);
  const results = await Promise.allSettled(["0", "1", "2", "3", "4"].map((url) => cache.get(url)));
  assert.equal(peak, 2);
  assert.deepEqual(
    results.map((result) => result.status),
    ["rejected", "fulfilled", "fulfilled", "fulfilled", "fulfilled"],
  );
  await assert.rejects(cache.get("0"));
});
