import { useState } from "react";
import { z } from "zod";
import type { EscalaWorkspace } from "@/lib/escalas/types";
import { EscalaRequestError, type EscalaProblem, workforceSyncProblem } from "./workspace-feedback-model";

const count = z.number().int().nonnegative();
const previewResponse = z.object({
  preview: z.object({
    proof: z.string().min(1),
    addedEmployees: count,
    removedEmployees: count,
    updatedEmployees: count,
    addedAbsences: count,
    removedAbsences: count,
    changedDays: count,
    pendingDays: count,
    employmentChanges: z
      .array(
        z.object({
          employeeId: z.string(),
          registration: z.string(),
          left: z.boolean(),
          activeFrom: z.string().optional(),
          activeUntil: z.string().optional(),
          removedDays: count,
          firstDate: z.string().optional(),
          lastDate: z.string().optional(),
        }),
      )
      .max(250)
      .optional(),
    skippedPeople: z
      .array(
        z.object({
          registration: z.string(),
          date: z.string().optional(),
          dates: z.array(z.string()).optional(),
          name: z.string().optional(),
          message: z.string(),
          action: z.string(),
        }),
      )
      .max(40)
      .optional(),
  }),
});
type WorkforceUpdatePreview = z.infer<typeof previewResponse>["preview"];
type WorkspaceTarget = { id: string; revision: number };
/** `ABSENCES` updates only the base's absences; people, clocks and the grid stay as saved. */
export type WorkforceUpdateScope = "ALL" | "ABSENCES";
export type BoundWorkforcePreview = WorkforceUpdatePreview & { target: WorkspaceTarget; scope?: WorkforceUpdateScope };

/** People an applied update left as saved; kept on screen until closed, so they can be adjusted by hand. */
export type WorkforcePendingPeople = { workspaceId: string; people: NonNullable<WorkforceUpdatePreview["skippedPeople"]> };

export function sameWorkforceTarget(current: WorkspaceTarget | null, target: WorkspaceTarget) {
  return current?.id === target.id && current.revision === target.revision;
}

export function useWorkforceSyncActions({
  eligibleTarget,
  preview,
  setPreview,
  post,
  run,
  acceptWorkspace,
  setNotice,
  setProblem,
}: {
  eligibleTarget: (scope: WorkforceUpdateScope) => WorkspaceTarget | null;
  preview: BoundWorkforcePreview | null;
  setPreview: (preview: BoundWorkforcePreview | null) => void;
  post: <T>(body: Record<string, unknown>, signal: AbortSignal) => Promise<T>;
  run: (label: string, operation: (signal: AbortSignal, isCurrent: () => boolean) => Promise<void>) => Promise<void>;
  acceptWorkspace: (workspace: EscalaWorkspace) => void;
  setNotice: (notice: string) => void;
  setProblem: (problem: EscalaProblem) => void;
}) {
  const [workforcePending, setWorkforcePending] = useState<WorkforcePendingPeople | null>(null);

  function startPreview(scope: WorkforceUpdateScope) {
    const target = eligibleTarget(scope);
    if (!target) return;
    setPreview(null);
    void run("Conferindo mudanças da equipe…", async (signal, isCurrent) => {
      try {
        const result = previewResponse.safeParse(
          await post<unknown>(
            {
              action: "PREVIEW_WORKFORCE_SYNC",
              id: target.id,
              expectedRevision: target.revision,
              ...(scope === "ABSENCES" ? { scope } : {}),
            },
            AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
          ),
        );
        if (!isCurrent() || !sameWorkforceTarget(eligibleTarget(scope), target)) return;
        if (!result.success) throw new EscalaRequestError("INVALID_RESPONSE", 200, "O servidor não confirmou a prévia.");
        setPreview({ ...result.data.preview, target, scope });
      } catch (cause) {
        if (isCurrent() && sameWorkforceTarget(eligibleTarget(scope), target)) setProblem(workforceSyncProblem(cause, "preview"));
      }
    });
  }

  function applyWorkforceUpdate() {
    const scope: WorkforceUpdateScope = preview?.scope ?? "ALL";
    if (!preview || !sameWorkforceTarget(eligibleTarget(scope), preview.target)) return;
    const { target, proof } = preview;
    setPreview(null);
    void run("Salvando atualização do rascunho…", async (signal, isCurrent) => {
      try {
        const saved = await post<EscalaWorkspace>(
          {
            action: "SYNC_WORKFORCE",
            id: target.id,
            expectedRevision: target.revision,
            previewProof: proof,
            ...(scope === "ABSENCES" ? { scope } : {}),
          },
          AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
        );
        if (!isCurrent() || !sameWorkforceTarget(eligibleTarget(scope), target)) return;
        if (saved.id !== target.id || saved.revision < target.revision || saved.status !== "DRAFT") {
          throw new EscalaRequestError("INVALID_RESPONSE", 200, "O servidor não confirmou a nova revisão.");
        }
        if (scope === "ALL" && saved.revision === target.revision && saved.workforce?.needsSync !== false) {
          throw new EscalaRequestError("ESCALA_WORKFORCE_PREVIEW_STALE", 409, "A Base Global mudou durante a atualização.");
        }
        acceptWorkspace(saved);
        setWorkforcePending(preview.skippedPeople?.length ? { workspaceId: target.id, people: preview.skippedPeople } : null);
        setNotice(
          scope === "ABSENCES"
            ? saved.revision === target.revision
              ? "Os afastamentos já estavam atualizados."
              : "Afastamentos atualizados. Equipe, horários e demais marcações ficaram como estavam."
            : saved.revision === target.revision
              ? "A equipe já está atualizada nesta revisão."
              : preview.skippedPeople?.length
                ? `Atualização salva. ${preview.skippedPeople.length} pessoa(s) ficaram como estavam e precisam de ajuste manual.`
                : preview.pendingDays
                  ? "Atualização salva. Confira os dias pendentes na escala."
                  : "Atualização salva no rascunho.",
        );
      } catch (cause) {
        if (isCurrent() && sameWorkforceTarget(eligibleTarget(scope), target)) setProblem(workforceSyncProblem(cause, "apply"));
      }
    });
  }

  function keepWorkforceDraft() {
    const target = eligibleTarget("ALL");
    if (!target) return;
    setPreview(null);
    void run("Mantendo a equipe do rascunho…", async (signal, isCurrent) => {
      try {
        const saved = await post<EscalaWorkspace>(
          { action: "KEEP_WORKFORCE_DRAFT", id: target.id, expectedRevision: target.revision },
          AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
        );
        if (!isCurrent() || !sameWorkforceTarget(eligibleTarget("ALL"), target)) return;
        if (saved.id !== target.id || saved.revision !== target.revision || saved.status !== "DRAFT" || saved.workforce?.needsSync !== false) {
          throw new EscalaRequestError("INVALID_RESPONSE", 200, "O servidor não confirmou a escolha.");
        }
        acceptWorkspace(saved);
        setNotice("Equipe mantida como está. Ajuste cadastro, grade e afastamentos manualmente.");
      } catch (cause) {
        if (isCurrent() && sameWorkforceTarget(eligibleTarget("ALL"), target)) setProblem(workforceSyncProblem(cause, "apply"));
      }
    });
  }

  return {
    workforcePending,
    dismissWorkforcePending: () => setWorkforcePending(null),
    keepWorkforceDraft,
    previewWorkforceUpdate: () => startPreview("ALL"),
    previewAbsencesUpdate: () => startPreview("ABSENCES"),
    applyWorkforceUpdate,
    dismissWorkforceUpdate: () => setPreview(null),
  };
}
