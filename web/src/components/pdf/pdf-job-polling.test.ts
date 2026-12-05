import { afterEach, describe, expect, it, vi } from "vitest";
import {
  PdfJobUnavailableError,
  PdfOutputMissingError,
  pollPdfJob,
} from "@/components/pdf/pdf-job-polling";

type Artifact = { id: string; kind: "INPUT" | "OUTPUT" };

function job(
  status: "DRAFT" | "QUEUED" | "RUNNING" | "SUCCEEDED",
  artifacts: Artifact[] = [],
) {
  return {
    job: { status, artifacts, errorMessage: null, progress: 100 },
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("pollPdfJob", () => {
  it.each([404, 410])("does not reconnect to an unavailable job (HTTP %s)", async status => {
    const fetchJob = vi.fn().mockResolvedValue(new Response(null, { status }));
    vi.stubGlobal("fetch", fetchJob);
    await expect(pollPdfJob<Artifact, Artifact>({
      jobId: "office-expired",
      signal: new AbortController().signal,
      isOutput: (artifact): artifact is Artifact => artifact.kind === "OUTPUT",
      onConnectionIssue: vi.fn(),
      onUpdate: vi.fn(),
    })).rejects.toBeInstanceOf(PdfJobUnavailableError);
    expect(fetchJob).toHaveBeenCalledTimes(1);
  });

  it("never reports success when the job has no valid output", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify(job("SUCCEEDED")), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      ),
    );
    const onUpdate = vi.fn();

    await expect(
      pollPdfJob<Artifact, Artifact>({
        jobId: "job-1",
        signal: new AbortController().signal,
        isOutput: (artifact): artifact is Artifact => artifact.kind === "OUTPUT",
        onConnectionIssue: vi.fn(),
        onUpdate,
      }),
    ).rejects.toBeInstanceOf(PdfOutputMissingError);
    expect(onUpdate).not.toHaveBeenCalled();
  });

  it("reconnects after transient failures instead of declaring the job failed", async () => {
    vi.spyOn(globalThis, "setTimeout").mockImplementation((callback, delay) => {
      if (Number(delay) <= 10_000) queueMicrotask(() => (callback as () => void)());
      return 1 as unknown as ReturnType<typeof setTimeout>;
    });
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockRejectedValueOnce(new TypeError("offline"))
        .mockRejectedValueOnce(new TypeError("offline"))
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify(job("SUCCEEDED", [{ id: "out", kind: "OUTPUT" }])),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
        ),
    );
    const connection = vi.fn();
    const updates = vi.fn();

    const outputs = await pollPdfJob<Artifact, Artifact>({
      jobId: "job-1",
      signal: new AbortController().signal,
      isOutput: (artifact): artifact is Artifact => artifact.kind === "OUTPUT",
      onConnectionIssue: connection,
      onUpdate: updates,
    });

    expect(outputs).toEqual([{ id: "out", kind: "OUTPUT" }]);
    expect(connection).toHaveBeenCalledWith(
      expect.stringContaining("Tentando reconectar"),
    );
    expect(connection).toHaveBeenLastCalledWith(null);
    expect(updates).toHaveBeenCalledTimes(1);
  });

  it("keeps the same job through a long queue, reconnection, and completion", async () => {
    vi.spyOn(globalThis, "setTimeout").mockImplementation((callback, delay) => {
      if (Number(delay) <= 10_000) queueMicrotask(() => (callback as () => void)());
      return 1 as unknown as ReturnType<typeof setTimeout>;
    });
    const onDraft = vi.fn().mockResolvedValue(undefined);
    const fetchJob = vi.fn()
      .mockResolvedValueOnce(Response.json(job("DRAFT")))
      .mockRejectedValueOnce(new TypeError("offline"));
    for (let attempt = 0; attempt <= 600; attempt++) {
      fetchJob.mockResolvedValueOnce(Response.json(job("RUNNING")));
    }
    fetchJob.mockResolvedValueOnce(Response.json(job("SUCCEEDED", [{ id: "out", kind: "OUTPUT" }])));
    vi.stubGlobal("fetch", fetchJob);

    const outputs = await pollPdfJob<Artifact, Artifact>({
      jobId: "office-1",
      signal: new AbortController().signal,
      isOutput: (artifact): artifact is Artifact => artifact.kind === "OUTPUT",
      onConnectionIssue: vi.fn(),
      onDraft,
      onUpdate: vi.fn(),
    });

    expect(outputs).toEqual([{ id: "out", kind: "OUTPUT" }]);
    expect(onDraft).toHaveBeenCalledTimes(1);
    expect(fetchJob.mock.calls).toHaveLength(604);
    expect(fetchJob.mock.calls.every(([url]) => url === "/api/pdf/jobs/office-1")).toBe(true);
  });

  it.each(["headers", "body"])("reconnects when the status request stalls on %s", async (part) => {
    vi.useFakeTimers();
    const stall = (_url: string, { signal }: { signal: AbortSignal }) => {
      const pending = () => new Promise<never>((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
      if (part === "headers") return pending();
      const response = new Response(null);
      vi.spyOn(response, "json").mockImplementation(pending);
      return Promise.resolve(response);
    };
    const fetchJob = vi.fn(stall)
      .mockImplementationOnce(stall)
      .mockImplementationOnce(stall)
      .mockResolvedValueOnce(Response.json(job("SUCCEEDED", [{ id: "output", kind: "OUTPUT" }])));
    vi.stubGlobal("fetch", fetchJob);
    const connection = vi.fn();
    const polling = pollPdfJob<Artifact, Artifact>({
      jobId: "stalled-job",
      signal: new AbortController().signal,
      isOutput: (artifact): artifact is Artifact => artifact.kind === "OUTPUT",
      onConnectionIssue: connection,
      onUpdate: vi.fn(),
    });
    await vi.advanceTimersByTimeAsync(33_000);

    await expect(polling).resolves.toEqual([{ id: "output", kind: "OUTPUT" }]);
    expect(connection).toHaveBeenCalledWith(expect.stringContaining("Tentando reconectar"));
    expect(connection).toHaveBeenLastCalledWith(null);
    expect(fetchJob.mock.calls.map(([url]) => url)).toEqual(Array(3).fill("/api/pdf/jobs/stalled-job"));
    expect(vi.getTimerCount()).toBe(0);
  });

  it("allows aborting while a long-running job is being watched", async () => {
    const controller = new AbortController();
    const fetchJob = vi.fn().mockResolvedValue(Response.json(job("RUNNING")));
    vi.stubGlobal("fetch", fetchJob);
    await expect(pollPdfJob<Artifact, Artifact>({
      jobId: "office-1",
      signal: controller.signal,
      isOutput: (artifact): artifact is Artifact => artifact.kind === "OUTPUT",
      onConnectionIssue: vi.fn(),
      onUpdate: () => controller.abort(),
    })).rejects.toMatchObject({ name: "AbortError" });
    expect(fetchJob).toHaveBeenCalledTimes(1);
  });
});
