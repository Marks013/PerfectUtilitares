import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
vi.mock("react-dropzone", () => ({
  useDropzone: () => ({ fileRejections: [], getInputProps: vi.fn(), getRootProps: vi.fn() }),
}));
vi.mock("@/lib/pdf/pdfjs-client", () => ({
  disposePdfPreviewDocument: vi.fn(),
  loadPdfPreviewDocument: vi.fn(async () => ({ numPages: 1 })),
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
