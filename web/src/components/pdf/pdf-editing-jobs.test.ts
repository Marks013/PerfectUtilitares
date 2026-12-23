import { afterEach, describe, expect, it, vi } from "vitest";
import { finishPdfEditingJob, savePdfEditingDraft } from "./pdf-editing-jobs";

type Artifact = { id: string; kind: "INPUT" | "OUTPUT" };
type Output = Artifact & { kind: "OUTPUT" };
const result: Output = { id: "result-1", kind: "OUTPUT" };
const response = (status: string, artifacts: Artifact[] = [], options?: unknown) =>
  Response.json({
    job: {
      id: "draft",
      status,
      artifacts,
      progress: status === "SUCCEEDED" ? 100 : 0,
      options,
    },
  });

function setup() {
  const fetch = vi.fn<typeof globalThis.fetch>();
  vi.stubGlobal("fetch", fetch);
  const prepareDraft = vi.fn(async () => undefined);
  const onCanWriteDraft = vi.fn();
  const onUpdate = vi.fn();
  const execute = (signal = new AbortController().signal) =>
    finishPdfEditingJob<Artifact, Output>({
      jobId: "draft",
      signal,
      prepareDraft,
      onCanWriteDraft,
      onUpdate,
      onConnectionIssue: vi.fn(),
      isOutput: (artifact): artifact is Output => artifact.kind === "OUTPUT",
    });
  const methods = () => fetch.mock.calls.map(([url, options]) => `${options?.method ?? "GET"} ${url}`);
  return { fetch, prepareDraft, onCanWriteDraft, onUpdate, execute, methods };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("resume PDF editing export", () => {
  it.each(["QUEUED", "RUNNING", "SUCCEEDED"])("recovers %s after losing the POST response", async status => {
    const { fetch, execute, methods, prepareDraft, onUpdate } = setup();
    fetch
      .mockResolvedValueOnce(response("DRAFT"))
      .mockRejectedValueOnce(new TypeError("connection reset"))
      .mockResolvedValueOnce(response(status, status === "SUCCEEDED" ? [result] : []));
    if (status !== "SUCCEEDED") fetch.mockResolvedValueOnce(response("SUCCEEDED", [result]));

    await expect(execute()).resolves.toEqual([result]);
    expect(prepareDraft).toHaveBeenCalledOnce();
    expect(onUpdate).toHaveBeenLastCalledWith(expect.objectContaining({ status: "SUCCEEDED" }), [result]);
    expect(methods()).toEqual([
      "GET /api/pdf/jobs/draft",
      "POST /api/pdf/jobs/draft/queue",
      "GET /api/pdf/jobs/draft",
      ...(status === "SUCCEEDED" ? [] : ["GET /api/pdf/jobs/draft"]),
    ]);
  });

  it("retrieves the same finished job on retry without saving or resubmitting", async () => {
    const { fetch, execute, methods, prepareDraft, onCanWriteDraft } = setup();
    fetch
      .mockResolvedValueOnce(response("DRAFT"))
      .mockResolvedValueOnce(new Response("<html>proxy error</html>"))
      .mockResolvedValueOnce(new Response(null, { status: 503 }));
    await expect(execute()).rejects.toThrow("mesmo trabalho");
    expect(onCanWriteDraft).toHaveBeenLastCalledWith(false);

    prepareDraft.mockClear();
    fetch.mockResolvedValueOnce(response("SUCCEEDED", [result]));
    await expect(execute()).resolves.toEqual([result]);
    expect(prepareDraft).not.toHaveBeenCalled();
    expect(methods().filter(request => request.startsWith("POST"))).toHaveLength(1);
  });

  it("leaves a confirmed draft editable after failed admission, without retrying the POST", async () => {
    const { fetch, execute, methods, onCanWriteDraft } = setup();
    fetch
      .mockResolvedValueOnce(response("DRAFT"))
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(response("DRAFT"));
    await expect(execute()).rejects.toThrow("mesmo trabalho");
    expect(onCanWriteDraft).toHaveBeenLastCalledWith(true);
    expect(methods().filter(request => request.startsWith("POST"))).toHaveLength(1);
  });

  it.each([
    [() => response("SUCCEEDED"), /não conseguimos concluir/i],
    [() => new Response(null, { status: 403 }), /sessão e seu acesso/i],
    [() => new Response(null, { status: 410 }), /expirou/i],
    [() => response("FAILED"), /terminou sem um arquivo/i],
  ] as const)("does not mutate an unavailable or finished job", async (getResponse, message) => {
    const { fetch, execute, methods, prepareDraft } = setup();
    fetch.mockResolvedValueOnce(getResponse());
    await expect(execute()).rejects.toThrow(message);
    expect(prepareDraft).not.toHaveBeenCalled();
    expect(methods()).toEqual(["GET /api/pdf/jobs/draft"]);
  });
});

describe("draft writes around the export", () => {
  it("does not block them when the first read fails, only once the job left the draft", async () => {
    const { fetch, execute, onCanWriteDraft } = setup();
    fetch.mockRejectedValueOnce(new TypeError("offline"));
    await expect(execute()).rejects.toThrow("mesmo trabalho");
    expect(onCanWriteDraft).not.toHaveBeenCalled();

    fetch.mockResolvedValueOnce(response("SUCCEEDED", [result]));
    await execute();
    expect(onCanWriteDraft).toHaveBeenLastCalledWith(false);
  });
});

describe("manifest autosave acknowledgement", () => {
  const latest = { manifest: { version: 1, pages: [{ id: "page-b" }, { id: "page-a" }] } };

  it.each([
    () => new Response("<html>proxy response</html>"),
    () => response("DRAFT", [], { manifest: { version: 1, pages: [...latest.manifest.pages].reverse() } }),
    () => response("DRAFT"),
  ])("does not confirm HTML, an older snapshot, or a response without options", async getResponse => {
    const { fetch } = setup();
    fetch.mockResolvedValueOnce(getResponse()).mockResolvedValueOnce(response("DRAFT", [], { ...latest, annotations: [] }));
    const snapshot = JSON.stringify(latest);
    await expect(savePdfEditingDraft("draft", snapshot)).rejects.toThrow("continuam nesta página");
    await expect(savePdfEditingDraft("draft", snapshot)).resolves.toBeUndefined();
    expect(fetch.mock.calls.map(call => call[1]?.body)).toEqual([snapshot, snapshot]);
  });

  it("times out rather than leaving the save pending and allows retry", async () => {
    vi.useFakeTimers();
    const { fetch } = setup();
    fetch
      .mockImplementationOnce(
        async (_url, init) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
          }),
      )
      .mockResolvedValueOnce(response("DRAFT", [], latest));
    const snapshot = JSON.stringify(latest);
    const settled = savePdfEditingDraft("draft", snapshot).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(await settled).toEqual(expect.objectContaining({ message: expect.stringContaining("continuam nesta página") }));
    await expect(savePdfEditingDraft("draft", snapshot)).resolves.toBeUndefined();
  });
});
