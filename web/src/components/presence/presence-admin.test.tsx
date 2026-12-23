import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { eventDetailOptions, eventKey, eventListOptions } from "./presence-queries";

const endpoint = "/api/admin/presencas";
const read = vi.fn<typeof fetch>();
const summary = (id: string) => ({ id, title: `Evento ${id}` });
const many = (count: number) => Response.json(Array.from({ length: count }, (_, index) => summary(`E${index}`)));
const client = () => new QueryClient();

vi.stubGlobal("fetch", read);
afterEach(() => read.mockReset());

describe("presence admin loading", () => {
  it("asks for one extra event to know whether older ones exist, up to the route limit", async () => {
    let limit = 50;
    read.mockImplementation(async () => many(limit + 1));
    const queries = client();
    const first = await queries.fetchQuery(eventListOptions(() => limit));
    expect(read).toHaveBeenLastCalledWith(`${endpoint}?limit=51`, expect.anything());
    expect(first).toMatchObject({ more: true });
    expect(first.events).toHaveLength(50);
    queries.clear();
    limit = 999;
    expect(await queries.fetchQuery(eventListOptions(() => limit))).toMatchObject({ more: false });
    expect(read).toHaveBeenLastCalledWith(`${endpoint}?limit=1000`, expect.anything());
  });

  it("refuses an answer that belongs to another event", async () => {
    read.mockResolvedValue(Response.json(summary("B")));
    await expect(client().fetchQuery({ ...eventDetailOptions("A"), retry: false })).rejects.toThrow("Não foi possível carregar o evento selecionado.");
  });

  it("cancels a slow background read when a change asks for fresh data", async () => {
    const signals: AbortSignal[] = [];
    const answers: ((response: Response) => void)[] = [];
    read.mockImplementation(
      (_input, init) =>
        new Promise(resolve => {
          signals.push(init?.signal as AbortSignal);
          answers.push(resolve);
        }),
    );
    const queries = client();
    const observer = new QueryObserver(queries, eventDetailOptions("A"));
    const stop = observer.subscribe(() => undefined);
    answers[0](Response.json({ ...summary("A"), title: "Primeira" }));
    await vi.waitFor(() => expect(observer.getCurrentResult().data?.title).toBe("Primeira"));
    void observer.refetch();
    await vi.waitFor(() => expect(signals).toHaveLength(2));
    const fresh = queries.invalidateQueries({ queryKey: eventKey("A") });
    await vi.waitFor(() => expect(signals).toHaveLength(3));
    expect(signals[1].aborted).toBe(true);
    answers[2](Response.json({ ...summary("A"), title: "Depois de salvar" }));
    await fresh;
    answers[1](Response.json({ ...summary("A"), title: "Antes de salvar" }));
    expect(observer.getCurrentResult().data?.title).toBe("Depois de salvar");
    stop();
  });
});
