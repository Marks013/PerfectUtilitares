import { afterEach, describe, expect, it, vi } from "vitest";
import { CATALOG_REQUEST_TIMEOUT_MS, catalogBytes, catalogPost, catalogRequest, requiresNewExportReview } from "./client";

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });
describe("catalog request lifetime", () => {
  it("bounds a hung transport and ignores its late unauthorized response", async () => {
    vi.useFakeTimers(); const target = new EventTarget(), locked = vi.fn(); target.addEventListener("escalas:unlock-required", locked); vi.stubGlobal("window", target);
    let release: (response: Response) => void = () => undefined;
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(resolve => { release = resolve; })));
    const result = expect(catalogRequest("/mock")).rejects.toThrow(/demorou/);
    await vi.advanceTimersByTimeAsync(CATALOG_REQUEST_TIMEOUT_MS); await result;
    release(new Response(JSON.stringify({ error: { message: "old" } }), { status: 401 }));
    await vi.runAllTimersAsync(); expect(locked).not.toHaveBeenCalled();
  });
  it("waits for the dedicated maintenance deadline without extending the ordinary catalog deadline", async () => {
    vi.useFakeTimers();
    const maintenance = new AbortController();
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(() => undefined)));
    const standard = expect(catalogRequest("/catalog")).rejects.toThrow(/demorou/);
    const request = expect(catalogPost("/maintenance", {}, maintenance.signal, 40_000)).rejects.toThrow(/demorou/);
    await vi.advanceTimersByTimeAsync(CATALOG_REQUEST_TIMEOUT_MS);
    await standard;
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(40_000 - CATALOG_REQUEST_TIMEOUT_MS);
    await request;
  });
  it("checks cancellation after body parsing before dispatching an unauthorized event", async () => {
    const target = new EventTarget(), locked = vi.fn(), controller = new AbortController(); target.addEventListener("escalas:unlock-required", locked); vi.stubGlobal("window", target);
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false, status: 401, json: async () => { controller.abort(); return { error: { message: "old" } }; } })));
    await expect(catalogRequest("/mock", { signal: controller.signal })).rejects.toThrow(); expect(locked).not.toHaveBeenCalled();
  });
  it("returns a fresh valid result after an explicitly cancelled request", async () => {
    const controller = new AbortController(); vi.stubGlobal("fetch", vi.fn().mockImplementationOnce(() => new Promise(() => undefined)).mockResolvedValueOnce(new Response('{"entries":[]}')));
    const result = expect(catalogRequest("/old", { signal: controller.signal })).rejects.toThrow(); controller.abort(); await result;
    await expect(catalogRequest("/new")).resolves.toEqual({ entries: [] });
  });
  it("rejects an empty or incorrectly typed successful download and keeps genuine bytes intact", async () => {
    const signal = new AbortController().signal;
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(new Response("<html>error</html>", { headers: { "Content-Type": "text/html" } })).mockResolvedValueOnce(new Response("", { headers: { "Content-Type": "text/plain" } })).mockResolvedValueOnce(new Response("0007,08:00\r\n", { headers: { "Content-Type": "text/plain;charset=utf-8" } })));
    await expect(catalogBytes("/file", signal)).rejects.toThrow(/TXT válido/); await expect(catalogBytes("/file", signal)).rejects.toThrow(/TXT válido/);
    expect(new TextDecoder().decode(await catalogBytes("/file", signal))).toBe("0007,08:00\r\n");
  });
  it.each([
    [404, "TURNO_MANIFEST_NOT_FOUND", true],
    [409, "TURNO_MANIFEST_STALE", true],
    [409, "TURNO_REVISION_CONFLICT", true],
    [403, "ESCALA_ACTION_FORBIDDEN", true],
    [409, "TURNO_EXPORT_EMPTY", false],
    [429, "RATE_LIMITED", false],
    [503, "HOST_RESOURCE_PRESSURE", false],
  ])("classifies %d %s without treating temporary problems as stale selections", async (status, code, requiresReview) => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ error: { code, message: "Detalhe do servidor" } }, { status })));
    const error = await catalogBytes("/file", new AbortController().signal).then(() => undefined, (cause: unknown) => cause);
    expect(error).toBeInstanceOf(Error);
    expect(requiresNewExportReview(error)).toBe(requiresReview);
  });
});
