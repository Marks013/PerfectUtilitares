"use client";

import { useMutation } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { z } from "zod";
import type { EscalaWorkspace } from "@/lib/escalas/types";
import { buttonClass, primaryClass } from "../controls";
import { parseSavedWorkspace } from "../plan/draft-persistence";
import disclosureStyles from "../styles/disclosure.module.css";
import layoutStyles from "../styles/layout.module.css";
import textStyles from "../styles/text.module.css";
import { requestWorkspaceJson } from "../workspace/workspace-client";
import { EscalaRequestError } from "../workspace/workspace-feedback-model";
import { displayDate } from "../workspace/workspace-model";

const endpoint = "/api/escalas/feriados/rascunho";
const holidayState = z.enum(["NONE", "OPEN", "CLOSED"]);
const previewSchema = z.object({
  municipality: z.enum(["ICARAIMA", "UMUARAMA"]),
  dates: z.array(z.object({ date: z.iso.date(), before: holidayState, after: holidayState })),
  changedAssignments: z.number().int().nonnegative(),
  conflicts: z.array(z.object({ date: z.iso.date(), reason: z.string().min(1) })),
  calendar: z.array(z.object({ date: z.iso.date(), name: z.string().min(1), state: z.enum(["OPEN", "CLOSED"]) })).optional(),
  impactToken: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
});
const stateLabel: Record<z.infer<typeof holidayState>, string> = {
  NONE: "Sem feriado",
  OPEN: "Feriado · loja aberta",
  CLOSED: "Feriado · loja fechada",
};
const municipalityLabel = { ICARAIMA: "Icaraíma-PR", UMUARAMA: "Umuarama-PR" };

type Props = {
  workspace: EscalaWorkspace;
  applyDisabledReason?: string;
  onApplied: (before: EscalaWorkspace, saved: EscalaWorkspace) => boolean;
};

export function DraftHolidayUpdate(props: Props) {
  const { workspace } = props;
  if (workspace.status !== "DRAFT") return null;
  return (
    <DraftHolidayPanel
      key={JSON.stringify([workspace.id, workspace.revision])}
      {...props}
      applyDisabledReason={props.applyDisabledReason ?? (workspace.canEdit ? undefined : "Rascunho disponível apenas para consulta.")}
    />
  );
}

async function requestHolidayUpdate(
  workspace: EscalaWorkspace,
  command: { action: "PREVIEW" } | { action: "APPLY"; impactToken: string },
  signal: AbortSignal,
) {
  const result = await requestWorkspaceJson<unknown>(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
    body: JSON.stringify({
      action: command.action,
      workspaceId: workspace.id,
      expectedRevision: workspace.revision,
      ...(command.action === "APPLY" ? { impactToken: command.impactToken } : {}),
    }),
  });
  signal.throwIfAborted();
  return result;
}

const serverReason = (cause: unknown) => (cause instanceof EscalaRequestError && cause.code !== "INVALID_RESPONSE" ? cause.message : undefined);

function DraftHolidayPanel({ workspace, applyDisabledReason, onApplied }: Props) {
  const request = useRef<AbortController | null>(null);
  const previewHeading = useRef<HTMLHeadingElement>(null);
  const errorMessage = useRef<HTMLParagraphElement>(null);
  const consulting = useMutation({
    gcTime: 0,
    mutationFn: async (signal: AbortSignal) => {
      const checked = previewSchema.safeParse(await requestHolidayUpdate(workspace, { action: "PREVIEW" }, signal));
      if (!checked.success) throw new EscalaRequestError("INCOMPLETE_PREVIEW", 200, "A prévia dos feriados veio incompleta. Confira novamente.");
      return checked.data;
    },
  });
  /** Devolve se a tela adotou a revisão gravada. */
  const applying = useMutation({
    gcTime: 0,
    mutationFn: async ({ impactToken, signal }: { impactToken: string; signal: AbortSignal }) => {
      const result = await requestHolidayUpdate(workspace, { action: "APPLY", impactToken }, signal);
      return onApplied(workspace, parseSavedWorkspace((result as { workspace?: unknown } | null)?.workspace));
    },
  });
  // Uma gravação encerrada (aceita ou recusada) consome a prévia: o token não é reaproveitado.
  const preview = applying.isIdle || applying.isPending ? consulting.data : undefined;
  const pending = consulting.isPending ? "PREVIEW" : applying.isPending ? "APPLY" : null;
  const error = consulting.error
    ? (serverReason(consulting.error) ?? "Não foi possível conferir os feriados agora. Tente novamente.")
    : applying.error
      ? (serverReason(applying.error) ?? "Não foi possível confirmar o salvamento. Confira a última revisão antes de tentar novamente.")
      : applying.data === false
        ? "A revisão em tela mudou durante a gravação. Reabra o rascunho após resolver as edições locais para conferir o resultado."
        : "";
  const calendarNames = new Map(preview?.calendar?.map(day => [day.date, day.name]));
  useEffect(() => () => request.current?.abort(), []);
  useEffect(() => {
    if (preview) previewHeading.current?.focus();
  }, [preview]);
  useEffect(() => {
    if (error) errorMessage.current?.focus();
  }, [error]);

  /** Uma consulta ou gravação por vez, cancelada se o painel sair da tela. */
  async function run(operation: (signal: AbortSignal) => Promise<unknown>) {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    try {
      await operation(controller.signal);
    } catch {
      /* A falha fica na própria mutação e é mostrada no painel. */
    } finally {
      if (request.current === controller) request.current = null;
    }
  }

  function consult() {
    void run(signal => {
      applying.reset();
      return consulting.mutateAsync(signal);
    });
  }

  function apply() {
    const impactToken = preview?.impactToken;
    if (!impactToken || !preview.dates.length || preview.conflicts.length || applyDisabledReason) return;
    void run(signal => applying.mutateAsync({ impactToken, signal }));
  }

  return (
    <section className={disclosureStyles.secondaryPanel} aria-label="Feriados do rascunho" aria-busy={Boolean(pending)}>
      <div className={layoutStyles.stackSmall}>
        <div>
          <h3 className={textStyles.sectionTitle}>Feriados do rascunho</h3>
          <p className={textStyles.muted}>Compare o calendário da filial com a revisão salva. Conferir não muda a escala.</p>
        </div>
        <div className={layoutStyles.actions}>
          <button type="button" className={buttonClass} disabled={Boolean(pending)} onClick={consult}>
            {pending === "PREVIEW" ? "Conferindo feriados…" : "Conferir feriados"}
          </button>
        </div>
        {error && (
          <p className={textStyles.errorText} ref={errorMessage} tabIndex={-1} role="alert">
            {error}
          </p>
        )}
        {preview && (
          <div className={layoutStyles.stackSmall}>
            <h4 className={textStyles.sectionTitle} ref={previewHeading} tabIndex={-1}>
              Prévia dos feriados · {municipalityLabel[preview.municipality]}
            </h4>
            {preview.dates.length > 0 ? (
              <>
                <p className={textStyles.muted}>
                  {preview.conflicts.length
                    ? "A grade fica como está até os conflitos serem resolvidos."
                    : preview.changedAssignments === 0
                      ? "Só o calendário muda. As marcações da grade ficam como estão."
                      : `${preview.changedAssignments === 1 ? "1 marcação vazia pode ser preenchida" : `${preview.changedAssignments} marcações vazias podem ser preenchidas`}. As demais ficam como estão.`}
                </p>
                <ul className={layoutStyles.stackSmall}>
                  {preview.dates.map(day => {
                    const name = calendarNames.get(day.date);
                    return (
                      <li key={day.date}>
                        <strong>
                          {displayDate(day.date)}
                          {name && ` · ${name}`}
                        </strong>{" "}
                        · {stateLabel[day.before]} → {stateLabel[day.after]}
                      </li>
                    );
                  })}
                </ul>
              </>
            ) : (
              <p role="status">O rascunho já segue o calendário deste período.</p>
            )}
            {preview.conflicts.length > 0 && (
              <div className={layoutStyles.stackSmall}>
                <p>
                  <strong>Resolva estes pontos antes de aplicar:</strong>
                </p>
                <ul>
                  {preview.conflicts.map(item => (
                    <li key={JSON.stringify([item.date, item.reason])}>
                      {displayDate(item.date)} · {item.reason}
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {preview.calendar && (
              <details>
                <summary className={disclosureStyles.disclosureTrigger}>Ver feriados do período</summary>
                {preview.calendar.length ? (
                  <ul>
                    {preview.calendar.map(day => (
                      <li key={day.date}>
                        {displayDate(day.date)} · {day.name} · {day.state === "CLOSED" ? "Loja fechada" : "Loja aberta"}
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className={textStyles.muted}>Nenhum feriado no calendário deste período.</p>
                )}
              </details>
            )}
            {preview.dates.length > 0 &&
              !preview.conflicts.length &&
              (applyDisabledReason ? (
                <p className={textStyles.muted}>{applyDisabledReason}</p>
              ) : (
                preview.impactToken && (
                  <div className={layoutStyles.actions}>
                    <button type="button" className={primaryClass} disabled={Boolean(pending)} onClick={apply}>
                      {pending === "APPLY" ? "Atualizando feriados…" : "Atualizar só os feriados"}
                    </button>
                  </div>
                )
              ))}
          </div>
        )}
      </div>
    </section>
  );
}
