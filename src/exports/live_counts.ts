import { exportLogPath } from "./log.ts";

export interface CountRequest {
  path: string;
  idPrefix: string;
  /** Count per source instead of over the whole log. */
  sourceKeys?: readonly string[];
}

export type CountResponse = { value: number | Map<string, number> } | { error: string };

function runCount(request: CountRequest): Promise<number | Map<string, number>> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL("./counts_worker.ts", import.meta.url), { type: "module" });
    worker.onmessage = ({ data }: MessageEvent<CountResponse>) => {
      worker.terminate();
      if ("error" in data) {
        reject(new Error(data.error));
      } else {
        resolve(data.value);
      }
    };
    worker.onerror = (event) => {
      // Without this an error in the worker also ends the web server.
      event.preventDefault();
      worker.terminate();
      reject(new Error(event.message));
    };
    worker.postMessage(request);
  });
}

/** `ExportChangesLog.countLiveEntities` without blocking this thread. */
export async function countLiveEntitiesOffThread(idPrefix: string, path?: string): Promise<number> {
  return (await runCount({ path: path ?? (await exportLogPath()), idPrefix })) as number;
}

/** `ExportChangesLog.countLiveEntitiesBySource` without blocking this thread. */
export async function countLiveEntitiesBySourceOffThread(
  sourceKeys: readonly string[],
  idPrefix: string,
  path?: string,
): Promise<Map<string, number>> {
  return (await runCount({
    path: path ?? (await exportLogPath()),
    idPrefix,
    sourceKeys: [...sourceKeys],
  })) as Map<string, number>;
}
