import { afterEach, describe, expect, it, vi } from "vitest";
import { loadWorkspaceIndex } from "./workspace-index";

const valid = { canCreate: false, workspaces: [] };
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("planning index", () => {
  it.each(["null", "{", '{"workspaces":[null],"canCreate":true}', '{"workspaces":[],"canCreate":"false"}'])("rejects invalid JSON or shape: %s", async raw => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(raw)));
    await expect(loadWorkspaceIndex(new AbortController().signal)).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
  });
  it("does not silently retry a 503 and permits a fresh GET", async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(Response.json({}, { status: 503 }))
      .mockResolvedValueOnce(Response.json(valid));
    vi.stubGlobal("fetch", fetch);
    const { signal } = new AbortController();
    await expect(loadWorkspaceIndex(signal)).rejects.toMatchObject({ status: 503 });
    expect(fetch).toHaveBeenCalledTimes(1);
    await expect(loadWorkspaceIndex(signal)).resolves.toEqual(valid);
    expect(fetch.mock.calls.every(([url, init]) => url === "/api/escalas" && !init.method)).toBe(true);
  });
  it("aborts only the slow index request, not the session", async () => {
    const deadline = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(deadline.signal);
    vi.stubGlobal(
      "fetch",
      vi.fn(
        (_url, { signal }) =>
          new Promise((_resolve, reject) => {
            signal.addEventListener("abort", () => reject(signal.reason), { once: true });
          }),
      ),
    );
    const session = new AbortController();
    const request = loadWorkspaceIndex(session.signal);
    deadline.abort(new DOMException("Timeout", "TimeoutError"));
    await expect(request).rejects.toMatchObject({ name: "TimeoutError" });
    expect(timeout).toHaveBeenCalledWith(15_000);
    expect(session.signal.aborted).toBe(false);
  });
});
