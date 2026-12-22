import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { disposePdfPreviewDocument, loadPdfPreviewDocument } from "@/lib/pdf/pdfjs-client";
import { usePdfOrganizerWorkspaceController } from "./pdf-organizer-workspace";

const runtime = vi.hoisted(() => ({
  cursor: 0, slots: [] as unknown[], effects: [] as Array<() => void>,
}));
vi.mock("react", async (original) => ({
  ...await original<typeof import("react")>(),
  useState<T>(initial: T) {
    const index = runtime.cursor++;
    if (!(index in runtime.slots)) runtime.slots[index] = initial;
    return [runtime.slots[index] as T, (value: T | ((previous: T) => T)) => {
      runtime.slots[index] = typeof value === "function"
        ? (value as (previous: T) => T)(runtime.slots[index] as T)
        : value;
    }] as const;
  },
  useRef<T>(initial: T) {
    const index = runtime.cursor++;
    if (!(index in runtime.slots)) runtime.slots[index] = { current: initial };
    return runtime.slots[index] as { current: T };
  },
  useMemo<T>(read: () => T, dependencies: readonly unknown[]) {
    const index = runtime.cursor++;
    const prior = runtime.slots[index] as { dependencies: readonly unknown[]; value: T } | undefined;
    if (prior && sameDependencies(prior.dependencies, dependencies)) return prior.value;
    const value = read();
    runtime.slots[index] = { dependencies, value };
    return value;
  },
  useCallback<T>(callback: T, dependencies: readonly unknown[]) {
    const index = runtime.cursor++;
    const prior = runtime.slots[index] as { dependencies: readonly unknown[]; callback: T } | undefined;
    if (prior && sameDependencies(prior.dependencies, dependencies)) return prior.callback;
    runtime.slots[index] = { dependencies, callback };
    return callback;
  },
  useEffect(effect: import("react").EffectCallback, dependencies: readonly unknown[]) {
    const index = runtime.cursor++;
    const prior = runtime.slots[index] as { dependencies: readonly unknown[]; cleanup?: () => void } | undefined;
    if (prior && sameDependencies(prior.dependencies, dependencies)) return;
    runtime.effects.push(() => {
      prior?.cleanup?.();
      const cleanup = effect() || undefined;
      runtime.slots[index] = { cleanup, dependencies };
    });
  },
}));
function sameDependencies(a: readonly unknown[], b: readonly unknown[]) {
  return a.length === b.length && a.every((value, index) => Object.is(value, b[index]));
}
vi.mock("@dnd-kit/core", async (original) => ({
  ...await original<typeof import("@dnd-kit/core")>(),
  useSensor: vi.fn(), useSensors: vi.fn(),
}));
const drop = vi.hoisted(() => ({ select: async (_files: File[]) => {} }));
vi.mock("react-dropzone", () => ({
  useDropzone: ({ onDrop }: { onDrop: typeof drop.select }) => {
    drop.select = onDrop;
    return { fileRejections: [], getInputProps: vi.fn(), getRootProps: vi.fn() };
  },
}));
vi.mock("@/lib/pdf/pdfjs-client", () => ({
  disposePdfPreviewDocument: vi.fn(),
  loadPdfPreviewDocument: vi.fn(async () => ({ numPages: 1_000 })),
}));

const fetcher = vi.fn<typeof fetch>();
const input = { id: "input", kind: "INPUT", originalName: "original.pdf" };
const manifest = { version: 1, pages: [{ id: "page", artifactId: "input", sourcePage: 1, rotation: 0 }] };
const draftResponse = (options: unknown) => Response.json({
  job: { id: "draft", status: "DRAFT", operation: "ORGANIZE", progress: 0, artifacts: [input], options },
});
const echoSave: typeof fetch = async (_input, init) => draftResponse(JSON.parse(String(init?.body)));

function render() {
  runtime.cursor = 0;
  // biome-ignore lint/correctness/useHookAtTopLevel: Test uses deterministic mocked React slots.
  const model = usePdfOrganizerWorkspaceController({});
  for (const effect of runtime.effects.splice(0)) effect();
  return model;
}

async function reopenPages(count: number) {
  const pages = Array.from({ length: count }, (_, i) => ({
    ...manifest.pages[0], id: `p${i + 1}`, sourcePage: i + 1,
  }));
  fetcher.mockReset().mockResolvedValueOnce(draftResponse({ manifest: { version: 1, pages } }));
  render();
  await vi.advanceTimersByTimeAsync(0);
  return render();
}

beforeEach(() => {
  vi.useFakeTimers();
  runtime.slots = [];
  runtime.effects = [];
  fetcher.mockReset();
  vi.stubGlobal("fetch", fetcher);
  vi.stubGlobal("window", {
    location: { search: "?job=draft" },
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
  });
  fetcher.mockResolvedValueOnce(draftResponse({ manifest }));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("organizer page order", () => {
  it("disposes an oversized preview and avoids a job or an upload when the input cannot be edited", async () => {
    window.location.search = "";
    const large = { numPages: 1_001 } as Awaited<ReturnType<typeof loadPdfPreviewDocument>>;
    vi.mocked(loadPdfPreviewDocument).mockResolvedValueOnce(large)
      .mockRejectedValueOnce(Object.assign(new Error("locked"), { name: "PasswordException" }));
    const pdf = new File(["pdf"], "synthetic.pdf");
    render();
    await drop.select([pdf]);
    expect(render().error).toContain("1.000");
    expect(disposePdfPreviewDocument).toHaveBeenCalledWith(large);
    await drop.select([pdf]);
    expect(render().error).toContain("exige senha");
    expect(render().upload).toBeNull();
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("discards the empty draft when the first upload fails so it stops counting as open", async () => {
    window.location.search = "";
    vi.mocked(loadPdfPreviewDocument).mockResolvedValueOnce({ numPages: 2 } as Awaited<ReturnType<typeof loadPdfPreviewDocument>>);
    class RejectedUpload extends EventTarget {
      upload = new EventTarget();
      status = 400;
      responseText = JSON.stringify({ error: { message: "PDF recusado" } });
      open() {}
      setRequestHeader() {}
      send() {
        queueMicrotask(() => this.dispatchEvent(new Event("load")));
      }
    }
    vi.stubGlobal("XMLHttpRequest", RejectedUpload);
    fetcher.mockReset()
      .mockResolvedValueOnce(Response.json({ job: { id: "novo" } }, { status: 201 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    render();
    await drop.select([new File(["%PDF"], "novo.pdf")]);

    expect(render().error).toBe("PDF recusado");
    expect(fetcher).toHaveBeenLastCalledWith("/api/pdf/jobs/novo", { keepalive: true, method: "DELETE" });
    expect(render().jobId).toBeNull();
  });

  it("reverses the current order as a single undoable edit and saves the visible sequence", async () => {
    const initial = await reopenPages(4);
    initial.movePage("p2", 4);
    render().rotate(new Set(["p3"]));
    const before = render();
    before.reversePages();
    const reversed = render();
    expect(reversed.pages.map(p => p.sourcePage)).toEqual([2, 4, 3, 1]);
    expect(reversed.pages[2].rotation).toBe(90);
    expect(before.pages.map(p => p.sourcePage)).toEqual([1, 3, 4, 2]);
    reversed.undo();
    expect(render().pages).toEqual(before.pages);
    render().redo();
    expect(render().pages).toEqual(reversed.pages);
    fetcher.mockImplementationOnce(echoSave);
    await vi.advanceTimersByTimeAsync(700);
    const sent = JSON.parse(String(fetcher.mock.calls[1][1]?.body));
    expect(sent.manifest.pages.map((p: { id: string }) => p.id)).toEqual(["p2", "p4", "p3", "p1"]);
    expect(render().saveState).toBe("saved");
    render().reversePages();
    expect(render().pages).toEqual(before.pages);
  });

  it("keeps the selection anchored to the page, not its old position", async () => {
    const model = await reopenPages(5);
    model.handleSelect({} as React.MouseEvent, "p1");
    render().reversePages();
    expect([...render().selectedIds]).toEqual(["p1"]);
    render().handleSelect({ shiftKey: true } as React.MouseEvent, "p2");
    expect([...render().selectedIds]).toEqual(["p2", "p1"]);
    render().clearSelection();
    render().handleSelect({ shiftKey: true } as React.MouseEvent, "p5");
    expect([...render().selectedIds]).toEqual(["p5"]);
  });

  it("does not create a history entry for a single page or during recovery", async () => {
    render();
    const loading = render();
    expect(loading.canReverse).toBe(false);
    loading.reversePages();
    await vi.advanceTimersByTimeAsync(0);
    const single = render();
    expect(single.canReverse).toBe(false);
    single.reversePages();
    expect(render().canUndo).toBe(false);
    expect(render().pages).toBe(single.pages);
  });

  it("reopens an unchanged draft without rewriting it or allowing an unsavable duplicate", async () => {
    const model = await reopenPages(1_000);
    model.duplicate(new Set(["p1"]));
    const next = render();
    expect(next.error).toContain("1.000");
    expect(next.pages).toBe(model.pages);
    expect(next.canUndo).toBe(false);
    expect(next.saveState).toBe("saved");
    await vi.advanceTimersByTimeAsync(800);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("does not restore a partial draft if one source is missing", async () => {
    fetcher.mockReset().mockResolvedValueOnce(draftResponse({ manifest: {
      version: 1, pages: [...manifest.pages, { ...manifest.pages[0], id: "p2", artifactId: "missing" }],
    } }));
    render();
    await vi.advanceTimersByTimeAsync(0);
    expect(render().error).toContain("arquivo");
    expect(render().pages).toHaveLength(0);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});

describe("organizer autosave feedback", () => {
  it("keeps the new rotation after a failed write and confirms its retry", async () => {
    render();
    await vi.advanceTimersByTimeAsync(0);
    render().rotate(new Set(["page"]));
    expect(render().saveState).toBe("pending");

    fetcher.mockRejectedValueOnce(new TypeError("offline"));
    await vi.advanceTimersByTimeAsync(700);
    expect(render().saveState).toBe("error");
    expect(render().pages[0]?.rotation).toBe(90);

    fetcher.mockImplementationOnce(echoSave);
    render().retrySave();
    await vi.advanceTimersByTimeAsync(0);
    expect(render().saveState).toBe("saved");
    expect(fetcher.mock.calls[2]?.[1]?.body).toBe(fetcher.mock.calls[1]?.[1]?.body);
  });

  it("does not show saved for newer local edits after an older write completes", async () => {
    let respond: (response: Response) => void = () => undefined;
    fetcher.mockImplementationOnce(async () => new Promise<Response>((resolve) => { respond = resolve; }));
    render();
    await vi.advanceTimersByTimeAsync(0);
    render().rotate(new Set(["page"]));
    render();
    await vi.advanceTimersByTimeAsync(700);
    expect(render().saveState).toBe("saving");
    render().rotate(new Set(["page"]));
    expect(render().saveState).toBe("pending");

    const older = fetcher.mock.calls[1]?.[1]?.body;
    respond(draftResponse(JSON.parse(String(older))));
    await vi.advanceTimersByTimeAsync(0);
    expect(render().saveState).toBe("pending");
    expect(render().pages[0]?.rotation).toBe(180);

    fetcher.mockImplementationOnce(echoSave);
    await vi.advanceTimersByTimeAsync(700);
    expect(render().saveState).toBe("saved");
  });
});
