import type { EscalaWorkspace } from "@/lib/escalas/types";
import type { TurnoClockMarks, TurnoSwapPreviewDto } from "@/lib/escalas/shift-catalog/contracts";
import { markingKey } from "@/lib/escalas/shift-catalog/domain";
import type { TurnoCatalogOptionsDto } from "@/lib/escalas/shift-catalog/flow-contracts";

export type TypedClockOutcome = { kind: "ask" } | { kind: "review"; preview: TurnoSwapPreviewDto } | { kind: "saved"; saved: EscalaWorkspace };

export type TypedClockTransport = {
  get: <T>(url: string, signal: AbortSignal) => Promise<T>;
  post: <T>(url: string, body: unknown, signal: AbortSignal) => Promise<T>;
};

/**
 * Typed clock → catalog code → saved as the person's clock from `from` on. A code is registered only after the person
 * confirmed it (codes are permanent) and the server found it inside the rules; a preview that cannot be applied is returned for review and nothing is written.
 */
export async function saveTypedClock({
  workspace,
  employeeId,
  markings,
  from,
  confirmedRegistration,
  signal,
  get,
  post,
}: TypedClockTransport & {
  workspace: Pick<EscalaWorkspace, "id" | "revision">;
  employeeId: string;
  markings: TurnoClockMarks;
  from: string;
  confirmedRegistration: boolean;
  signal: AbortSignal;
}): Promise<TypedClockOutcome> {
  const context = { workspaceId: workspace.id, employeeId };
  const query = new URLSearchParams({
    ...context,
    expectedRevision: String(workspace.revision),
    effectiveFrom: from,
    search: markings.join(" "),
    cursor: "0",
    limit: "30",
  });
  const options = await get<TurnoCatalogOptionsDto>(`/api/escalas/turnos/opcoes?${query}`, signal);
  const key = markingKey(markings);
  const found = [...(options.validatorEntries ?? []), ...options.entries].find(entry => markingKey(entry.markings) === key);
  if (found?.unavailableReason) throw new Error(found.unavailableReason);
  let code = found?.code;
  if (code === undefined) {
    if (!confirmedRegistration) return { kind: "ask" };
    // The server registers it only when it already fits this person's journey, meal and closing rules.
    code = (
      await post<{ code: number }>(
        "/api/escalas/turnos",
        { action: "CREATE_CLOCK", ...context, expectedRevision: workspace.revision, effectiveFrom: from, markings },
        signal,
      )
    ).code;
  }
  const request = { ...context, expectedRevision: workspace.revision, catalogCode: code, effectiveFrom: from };
  const preview = await post<TurnoSwapPreviewDto>("/api/escalas/turnos", { action: "PREVIEW_SWAP", ...request }, signal);
  if (!preview.canApply) return { kind: "review", preview };
  const saved = await post<EscalaWorkspace>("/api/escalas/turnos", { action: "APPLY_SWAP", ...request, previewId: preview.previewId, confirm: true }, signal);
  if (saved.id !== workspace.id || saved.revision !== workspace.revision + 1)
    throw new Error("A gravação não foi confirmada. Atualize o planejamento antes de repetir.");
  return { kind: "saved", saved };
}
