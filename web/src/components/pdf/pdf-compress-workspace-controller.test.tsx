import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { analyzePdfForCompression } from "@/lib/pdf/client-compression-analysis";
import { usePdfCompressWorkspaceController } from "./pdf-compress-workspace";
import { pollPdfJob } from "./pdf-job-polling";

const hooks = vi.hoisted(() => ({
  cursor: 0, slots: [] as unknown[], drop: undefined as ((files: File[]) => void) | undefined,
  unmount: undefined as (() => void) | undefined,
}));
vi.mock("react", async (original) => ({
  ...await original<typeof import("react")>(),
  useState<T>(initial: T) {
    const index = hooks.cursor++;
    if (!(index in hooks.slots)) hooks.slots[index] = initial;
    return [hooks.slots[index] as T, (value: T | ((current: T) => T)) => {
      hooks.slots[index] = typeof value === "function" ? (value as (current: T) => T)(hooks.slots[index] as T) : value;
    }] as const;
  },
  useRef<T>(initial: T) {
    const index = hooks.cursor++;
    if (!(index in hooks.slots)) hooks.slots[index] = { current: initial };
    return hooks.slots[index] as { current: T };
  },
  useEffect(effect: import("react").EffectCallback, deps?: readonly unknown[]) {
    if (!deps?.length) hooks.unmount ??= effect() || undefined;
  },
  useMemo<T>(read: () => T) { return read(); },
}));
vi.mock("react-dropzone", () => ({
  useDropzone(properties: { onDrop: (files: File[]) => void }) {
    hooks.drop = properties.onDrop;
    return { fileRejections: [], getInputProps: () => ({}), getRootProps: () => ({}), isDragActive: false };
  },
}));
vi.mock("@/lib/pdf/client-compression-analysis", () => ({
  analyzePdfForCompression: vi.fn(async (_file: File, fileKey: string) => ({
    fileKey, contentKind: "SCANNED", sourceDpi: 220, colorMode: "COLOR", pageCount: 1, sampledPages: 1,
  })),
  deriveCompressionRecommendation: () => ({ method: "AUTO", dpi: 150, colorMode: "KEEP_DETECTED", imageQuality: 72, monochromeThreshold: 160 }),
}));
vi.mock("./pdf-job-polling", async (original) => ({
  ...await original<typeof import("./pdf-job-polling")>(),
  pollPdfJob: vi.fn(),
}));

class TestRequest extends EventTarget {
  static started: TestRequest[] = [];
  upload = new EventTarget();
  status = 0;
  responseText = "";
  aborted = false;
  file?: File;
  open() {}
  setRequestHeader() {}
  send(file: File) {
    this.file = file;
    TestRequest.started.push(this);
  }
  abort() {
    this.aborted = true;
    this.dispatchEvent(new Event("abort"));
    this.dispatchEvent(new Event("loadend"));
  }
  fail() {
    this.dispatchEvent(new Event("error"));
    this.dispatchEvent(new Event("loadend"));
  }
  succeed() {
    this.status = 201;
    this.responseText = JSON.stringify({ artifactId: `artifact-${this.file?.name}` });
    this.dispatchEvent(new Event("load"));
    this.dispatchEvent(new Event("loadend"));
  }
  progress() {
    this.upload.dispatchEvent(Object.assign(new Event("progress"), { lengthComputable: true, loaded: 1, total: 2 }));
  }
}

const fetcher = vi.fn<typeof fetch>();
const output = { id: "output", kind: "OUTPUT", originalName: "documento.pdf", sizeBytes: "1",
  metadata: { compression: { outcome: "UNCHANGED" } } } as const;

function render() {
  hooks.cursor = 0;
  // biome-ignore lint/correctness/useHookAtTopLevel: Hook runtime replaced with deterministic test slots.
  return usePdfCompressWorkspaceController();
}

async function seedFiles(count: number) {
  render();
  hooks.drop?.(Array.from({ length: count }, (_, i) =>
    new File(["x"], `documento-${i + 1}.pdf`, { type: "application/pdf", lastModified: 10 + i })));
  await vi.waitFor(() => expect(render().settings).not.toBeNull());
}

beforeEach(() => {
  hooks.cursor = 0;
  hooks.slots = [];
  hooks.unmount = undefined;
  TestRequest.started = [];
  fetcher.mockReset();
  vi.mocked(analyzePdfForCompression).mockClear();
  vi.mocked(pollPdfJob).mockReset();
  vi.stubGlobal("fetch", fetcher);
  vi.stubGlobal("XMLHttpRequest", TestRequest);
});
afterEach(() => vi.unstubAllGlobals());

describe("controle de reenvio da compactação", () => {
  it("does not start the remaining browser analyses after leaving the workspace", async () => {
    const analyzing = vi.mocked(analyzePdfForCompression);
    let finish!: (reason: Error) => void;
    const held = new Promise<Awaited<ReturnType<typeof analyzePdfForCompression>>>((_resolve, reject) => { finish = reject; });
    analyzing.mockReturnValueOnce(held).mockReturnValueOnce(held);
    render();
    hooks.drop?.(Array.from({ length: 8 }, (_, i) =>
      new File(["x"], `pendente-${i + 1}.pdf`, { type: "application/pdf" })));
    expect(render().analyzing).toBe(true);
    expect(analyzing).toHaveBeenCalledTimes(2);
    expect(hooks.unmount).toBeTypeOf("function");
    hooks.unmount?.();
    finish(new Error("A análise já iniciada terminou depois da navegação."));
    await new Promise<void>((resolve) => { setImmediate(resolve); });
    expect(analyzing).toHaveBeenCalledTimes(2);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("aborts the failed batch and never reopens upload progress from that batch", async () => {
    await seedFiles(4);
    fetcher.mockResolvedValueOnce(Response.json({ job: { id: "first" } }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    const first = render().processFiles();
    await vi.waitFor(() => expect(TestRequest.started).toHaveLength(3));
    const [failing, sibling, other] = TestRequest.started;
    failing.fail();
    await first;
    expect(render().work.phase).toBe("IDLE");
    expect(sibling.aborted && other.aborted).toBe(true);
    expect(render().error).toContain(failing.file?.name);
    sibling.progress();
    sibling.succeed();
    expect(render().work.phase).toBe("IDLE");
    expect(TestRequest.started).toHaveLength(3);
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(fetcher).toHaveBeenLastCalledWith("/api/pdf/jobs/first", expect.objectContaining({ method: "DELETE" }));
    expect(render().jobId).toBeNull();

    render().updateSettings({ dpi: 96 });
    fetcher.mockResolvedValueOnce(Response.json({ job: { id: "retry" } }))
      .mockResolvedValueOnce(Response.json({ job: { progress: 0, status: "QUEUED", errorMessage: null, artifacts: [] } }));
    vi.mocked(pollPdfJob).mockResolvedValueOnce([output]);
    const retry = render().processFiles();
    await vi.waitFor(() => expect(TestRequest.started).toHaveLength(6));
    expect(JSON.parse(String(fetcher.mock.calls[2][1]?.body))).toMatchObject({
      options: { quality: "AUTOMATIC", dpi: 96, userOverrides: { dpi: true } },
    });
    TestRequest.started[3].succeed();
    await vi.waitFor(() => expect(TestRequest.started).toHaveLength(7));
    for (const request of TestRequest.started.slice(4)) request.succeed();
    await retry;
    expect(render()).toMatchObject({ jobId: "retry", outputs: [output], work: { phase: "UNCHANGED" }, error: null });
  });

  it("starts from the balanced preset when the browser cannot analyze any file", async () => {
    vi.mocked(analyzePdfForCompression).mockRejectedValue(new Error("sem suporte"));
    await seedFiles(2);
    vi.mocked(analyzePdfForCompression).mockReset();
    expect(render().settings?.preset).toBe("BALANCED");
    expect(render().warning).toContain("análise final será feita no servidor");
  });

  it("refuses the drop that passes the file limit instead of hiding the extra files", async () => {
    await seedFiles(19);
    hooks.drop?.(["a", "b"].map((name) => new File(["x"], `${name}.pdf`, { type: "application/pdf" })));
    expect(render().files).toHaveLength(19);
    expect(render().error).toBe("Comprima até 20 PDFs por vez.");
  });

  it("keeps the finished result when a new drop is rejected or would exceed the batch limit", async () => {
    await seedFiles(1);
    fetcher.mockResolvedValueOnce(Response.json({ job: { id: "completed" } }))
      .mockResolvedValueOnce(Response.json({ job: { progress: 0, status: "QUEUED", errorMessage: null, artifacts: [] } }));
    vi.mocked(pollPdfJob).mockResolvedValueOnce([output]);
    const pending = render().processFiles();
    await vi.waitFor(() => expect(TestRequest.started).toHaveLength(1));
    TestRequest.started[0].succeed();
    await pending;
    render();
    hooks.drop?.([]);
    const completed = { jobId: "completed", outputs: [output], work: { phase: "UNCHANGED" } };
    expect(render()).toMatchObject(completed);
    hooks.drop?.(Array.from({ length: 5 }, (_, i) => Object.defineProperty(
      new File([], `anexo-${i + 1}.pdf`, { type: "application/pdf" }), "size", { value: 100 * 1024 * 1024 },
    )));
    expect(render()).toMatchObject({ ...completed, error: "O conjunto de arquivos ultrapassa o limite total de 500 MB." });
  });
});
