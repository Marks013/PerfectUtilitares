import { beforeEach, describe, expect, it, vi } from "vitest";
import { analyzePdfForCompression, type PdfCompressionAnalysis } from "@/lib/pdf/client-compression-analysis";
import { analyzeCompressionFiles } from "./pdf-compress-analysis";

vi.mock("@/lib/pdf/client-compression-analysis", () => ({ analyzePdfForCompression: vi.fn() }));

const analyzer = vi.mocked(analyzePdfForCompression);
const files = (count: number) => Array.from({ length: count }, (_, index) => new File(["x"], `documento-${index + 1}.pdf`));
const read = (fileKey: string) => ({ fileKey }) as PdfCompressionAnalysis;

beforeEach(() => {
  analyzer.mockReset();
});

describe("browser analysis before compression", () => {
  it("counts the files it could not read and reuses the ones already read", async () => {
    const cache = new WeakMap<File, PdfCompressionAnalysis>();
    const batch = files(3);
    analyzer.mockImplementation(async (file, fileKey) => {
      if (file === batch[1]) throw new Error("sem suporte");
      return read(fileKey);
    });
    const progress: number[] = [];
    const options = { signal: new AbortController().signal, cache, onProgress: (completed: number) => progress.push(completed) };
    const first = await analyzeCompressionFiles(batch, options);
    expect(first.failed).toBe(1);
    expect(first.analyses).toHaveLength(2);
    expect(progress).toEqual([1, 2, 3]);

    analyzer.mockClear();
    await analyzeCompressionFiles(batch, options);
    expect(analyzer).toHaveBeenCalledTimes(1);
  });

  it("starts no other file after leaving the screen", async () => {
    let finish!: (reason: Error) => void;
    analyzer.mockReturnValue(
      new Promise((_resolve, reject) => {
        finish = reject;
      }),
    );
    const controller = new AbortController();
    const onProgress = vi.fn();
    const pending = analyzeCompressionFiles(files(8), { signal: controller.signal, cache: new WeakMap(), onProgress });
    expect(analyzer).toHaveBeenCalledTimes(2);
    controller.abort();
    finish(new Error("A análise já iniciada terminou depois da navegação."));
    await pending;
    expect(analyzer).toHaveBeenCalledTimes(2);
    expect(onProgress).not.toHaveBeenCalled();
  });
});
