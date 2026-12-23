import { analyzePdfForCompression, type PdfCompressionAnalysis } from "@/lib/pdf/client-compression-analysis";
import { getFileKey } from "./pdf-compress-workspace-model";

export async function mapClientWithConcurrency<T, R>(items: readonly T[], concurrency: number, mapper: (item: T, index: number) => Promise<R>) {
  const results = new Array<R>(items.length);
  let cursor = 0;
  await Promise.all(
    Array.from({ length: Math.min(concurrency, Math.max(1, items.length)) }, async () => {
      while (true) {
        const index = cursor++;
        if (index >= items.length) return;
        const item = items[index];
        if (item === undefined) return;
        results[index] = await mapper(item, index);
      }
    }),
  );
  return results;
}

/**
 * Reads each PDF in the browser, two at a time. A file that cannot be read is
 * only counted: the server analyzes it again. Aborting starts no new file.
 */
export async function analyzeCompressionFiles(
  files: readonly File[],
  {
    signal,
    cache,
    onProgress,
  }: {
    signal: AbortSignal;
    cache: WeakMap<File, PdfCompressionAnalysis>;
    onProgress: (completed: number) => void;
  },
) {
  let completed = 0;
  let failed = 0;
  const results = await mapClientWithConcurrency(files, 2, async file => {
    if (signal.aborted) return null;
    try {
      const analysis = cache.get(file) ?? (await analyzePdfForCompression(file, getFileKey(file)));
      cache.set(file, analysis);
      return analysis;
    } catch {
      failed += 1;
      return null;
    } finally {
      completed += 1;
      if (!signal.aborted) onProgress(completed);
    }
  });
  return { analyses: results.filter((analysis): analysis is PdfCompressionAnalysis => analysis !== null), failed };
}
