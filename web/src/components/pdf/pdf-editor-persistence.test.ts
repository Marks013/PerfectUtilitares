import { afterEach, describe, expect, it, vi } from "vitest";
import { createEditorPersistenceQueue } from "./pdf-editor-persistence";
import { savePdfEditingDraft } from "./pdf-editing-jobs";

afterEach(() => vi.unstubAllGlobals());

describe("editor draft persistence", () => {
  it("serializes snapshots and waits for the final save before queueing export", async () => {
    const enqueue = createEditorPersistenceQueue();
    const events: string[] = [];
    let release!: () => void;
    const first = enqueue(async () => {
      events.push("old");
      await new Promise<void>(resolve => {
        release = resolve;
      });
    });
    const final = enqueue(async () => {
      events.push("latest");
    });
    const exportJob = final.then(() => {
      events.push("export");
    });
    await Promise.resolve();
    expect(events).toEqual(["old"]);
    release();
    await Promise.all([first, exportJob]);
    expect(events).toEqual(["old", "latest", "export"]);
  });

  it("allows retry after a network rejection", async () => {
    const fetch = vi
      .fn()
      .mockRejectedValueOnce(new TypeError("offline"))
      .mockResolvedValueOnce(
        Response.json({
          job: { id: "draft", status: "DRAFT", artifacts: [], progress: 0, options: { title: "latest" } },
        }),
      );
    vi.stubGlobal("fetch", fetch);
    const enqueue = createEditorPersistenceQueue();
    await expect(enqueue(() => savePdfEditingDraft("draft", '{"title":"old"}'))).rejects.toThrow("Tente novamente");
    await expect(enqueue(() => savePdfEditingDraft("draft", '{"title":"latest"}'))).resolves.toBeUndefined();
    expect(fetch.mock.calls[1][1].body).toBe('{"title":"latest"}');
  });

  it("surfaces a 401 failure and does not queue an export", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({ error: { message: "Sessão expirada" } }), { status: 401 })));
    const queueExport = vi.fn();
    await expect(savePdfEditingDraft("draft", "{}").then(queueExport)).rejects.toThrow("Confira sua sessão");
    expect(queueExport).not.toHaveBeenCalled();
  });
});
