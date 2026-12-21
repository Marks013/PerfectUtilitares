import { describe, expect, it, vi } from "vitest";
import type { EscalaWorkspace } from "@/lib/escalas/types";
import type { TurnoClockMarks, TurnoSwapPreviewDto } from "@/lib/escalas/shift-catalog/contracts";
import { saveTypedClock } from "./missing-clock-flow";

const markings: TurnoClockMarks = ["08:00", "12:00", "13:00", "17:24"];
const workspace = { id: "plan", revision: 4 };
const signal = new AbortController().signal;
const preview = (canApply: boolean) => ({ previewId: "a".repeat(64), canApply, validationIssues: canApply ? [] : [{ code: "X", message: "Fecha depois do horário da loja." }] }) as unknown as TurnoSwapPreviewDto;
const saved = { id: "plan", revision: 5 } as EscalaWorkspace;

function transport(entries: unknown[], answers: Record<string, unknown>) {
  const get = vi.fn(async (_url: string) => ({ entries, nextCursor: null }));
  const post = vi.fn(async (_url: string, body: unknown) => answers[(body as { action: string }).action]);
  return { get: get as never, post: post as never, spies: { get, post } };
}
const base = { workspace, employeeId: "ana", markings, from: "2026-12-01", signal };

describe("saving a typed clock", () => {
  it("uses the catalog code that already has these marks and saves it from the first day", async () => {
    const t = transport([{ code: 1520, markings, name: "x" }], { PREVIEW_SWAP: preview(true), APPLY_SWAP: saved });
    await expect(saveTypedClock({ ...base, canRegister: false, confirmedRegistration: false, ...t })).resolves.toEqual({ kind: "saved", saved });
    const calls = t.spies.post.mock.calls.map(([, body]) => body);
    expect(calls).toEqual([
      expect.objectContaining({ action: "PREVIEW_SWAP", catalogCode: 1520, effectiveFrom: "2026-12-01", expectedRevision: 4, employeeId: "ana" }),
      expect.objectContaining({ action: "APPLY_SWAP", catalogCode: 1520, previewId: "a".repeat(64), confirm: true }),
    ]);
    expect(String(t.spies.get.mock.calls[0][0])).toContain("search=08%3A00+12%3A00+13%3A00+17%3A24");
  });

  it("asks before registering a new code and registers it only after the confirmation", async () => {
    const asked = transport([], { CREATE_CATALOG: { code: 1589 }, PREVIEW_SWAP: preview(true), APPLY_SWAP: saved });
    await expect(saveTypedClock({ ...base, canRegister: true, confirmedRegistration: false, ...asked })).resolves.toEqual({ kind: "ask" });
    expect(asked.spies.post).not.toHaveBeenCalled();
    const confirmed = transport([], { CREATE_CATALOG: { code: 1589 }, PREVIEW_SWAP: preview(true), APPLY_SWAP: saved });
    await expect(saveTypedClock({ ...base, canRegister: true, confirmedRegistration: true, ...confirmed })).resolves.toEqual({ kind: "saved", saved });
    expect(confirmed.spies.post.mock.calls.map(([, body]) => (body as { action: string }).action)).toEqual(["CREATE_CATALOG", "PREVIEW_SWAP", "APPLY_SWAP"]);
    expect(confirmed.spies.post.mock.calls[1][1]).toMatchObject({ catalogCode: 1589 });
  });

  it("does not register a code for someone who cannot, and reports an unavailable clock", async () => {
    await expect(saveTypedClock({ ...base, canRegister: false, confirmedRegistration: true, ...transport([], {}) })).rejects.toThrow(/administrador/);
    await expect(saveTypedClock({ ...base, canRegister: true, confirmedRegistration: true,
      ...transport([{ code: 1520, markings, unavailableReason: "A saída passa do fechamento." }], {}) })).rejects.toThrow(/fechamento/);
  });

  it("returns the review and writes nothing when the preview cannot be applied", async () => {
    const t = transport([{ code: 1520, markings }], { PREVIEW_SWAP: preview(false) });
    const result = await saveTypedClock({ ...base, canRegister: false, confirmedRegistration: false, ...t });
    expect(result).toMatchObject({ kind: "review" });
    expect(t.spies.post).toHaveBeenCalledTimes(1);
  });

  it("refuses a save the server did not confirm on the next revision", async () => {
    const t = transport([{ code: 1520, markings }], { PREVIEW_SWAP: preview(true), APPLY_SWAP: { id: "plan", revision: 4 } });
    await expect(saveTypedClock({ ...base, canRegister: false, confirmedRegistration: false, ...t })).rejects.toThrow(/não foi confirmada/);
  });
});
