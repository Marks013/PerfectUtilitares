"use client";

import { useEffect, useRef, useState } from "react";
import { z } from "zod";
import type { EscalaWorkspace } from "@/lib/escalas/types";
import { buttonClass, primaryClass } from "./controls";
import { parseSavedWorkspace } from "./draft-persistence";
import styles from "./escalas.module.css";
import { requestWorkspaceJson } from "./workspace-client";
import { EscalaRequestError } from "./workspace-feedback-model";
import { displayDate } from "./workspace-model";

const endpoint = "/api/escalas/feriados/rascunho";
const holidayState = z.enum(["NONE", "OPEN", "CLOSED"]);
const previewSchema = z.object({
  municipality: z.enum(["ICARAIMA", "UMUARAMA"]),
  dates: z.array(z.object({ date: z.iso.date(), before: holidayState, after: holidayState })),
  changedAssignments: z.number().int().nonnegative(),
  conflicts: z.array(z.object({ date: z.iso.date(), reason: z.string().min(1) })),
  calendar: z.array(z.object({ date: z.iso.date(), name: z.string().min(1), state: z.enum(["OPEN", "CLOSED"]) })).optional(),
  impactToken: z.string().regex(/^[a-f0-9]{64}$/).optional(),
});
type Preview = z.infer<typeof previewSchema>;
const stateLabel: Record<z.infer<typeof holidayState>, string> = {
  NONE: "Sem feriado", OPEN: "Feriado · loja aberta", CLOSED: "Feriado · loja fechada",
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
  return <DraftHolidayPanel key={JSON.stringify([workspace.id, workspace.revision])} {...props}
    applyDisabledReason={props.applyDisabledReason ?? (workspace.canEdit ? undefined : "Rascunho disponível apenas para consulta.")} />;
}

function DraftHolidayPanel({ workspace, applyDisabledReason, onApplied }: Props) {
  const [preview, setPreview] = useState<Preview | null>(null);
  const [pending, setPending] = useState<"PREVIEW" | "APPLY" | null>(null);
  const [error, setError] = useState("");
  const request = useRef<AbortController | null>(null);
  const previewHeading = useRef<HTMLHeadingElement>(null);
  const errorMessage = useRef<HTMLParagraphElement>(null);
  const calendarNames = new Map(preview?.calendar?.map(day => [day.date, day.name]));
  useEffect(() => () => request.current?.abort(), []);
  useEffect(() => { if (preview) previewHeading.current?.focus(); }, [preview]);
  useEffect(() => { if (error) errorMessage.current?.focus(); }, [error]);

  async function review(action: "PREVIEW" | "APPLY") {
    const token = preview?.impactToken;
    if (request.current || (action === "APPLY" && (!token || !preview?.dates.length || preview.conflicts.length || applyDisabledReason))) return;
    const controller = new AbortController();
    request.current = controller;
    setPending(action);
    setError("");
    if (action === "PREVIEW") setPreview(null);
    try {
      const result = await requestWorkspaceJson<unknown>(endpoint, {
        method: "POST", headers: { "Content-Type": "application/json" },
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)]),
        body: JSON.stringify({ action, workspaceId: workspace.id, expectedRevision: workspace.revision,
          ...(action === "APPLY" ? { impactToken: token } : {}) }),
      });
      if (controller.signal.aborted || request.current !== controller) return;
      if (action === "PREVIEW") {
        const checked = previewSchema.safeParse(result);
        if (checked.success) setPreview(checked.data);
        else setError("A prévia dos feriados veio incompleta. Confira novamente.");
      } else {
        const saved = parseSavedWorkspace((result as { workspace?: unknown } | null)?.workspace);
        setPreview(null);
        if (!onApplied(workspace, saved)) {
          setError("A revisão em tela mudou durante a gravação. Reabra o rascunho após resolver as edições locais para conferir o resultado.");
        }
      }
    } catch (cause) {
      if (controller.signal.aborted || request.current !== controller) return;
      if (action === "APPLY") setPreview(null);
      const serverReason = cause instanceof EscalaRequestError && cause.code !== "INVALID_RESPONSE" ? cause.message : undefined;
      setError(serverReason ?? (action === "APPLY"
        ? "Não foi possível confirmar o salvamento. Confira a última revisão antes de tentar novamente."
        : "Não foi possível conferir os feriados agora. Tente novamente."));
    } finally {
      if (request.current === controller) {
        request.current = null;
        if (!controller.signal.aborted) setPending(null);
      }
    }
  }

  return <section className={styles.secondaryPanel} aria-label="Feriados do rascunho" aria-busy={Boolean(pending)}>
    <div className={styles.stackSmall}>
      <div>
        <h3 className={styles.sectionTitle}>Feriados do rascunho</h3>
        <p className={styles.muted}>Compare o calendário da filial com a revisão salva. Conferir não muda a escala.</p>
      </div>
      <div className={styles.actions}>
        <button type="button" className={buttonClass} disabled={Boolean(pending)} onClick={() => void review("PREVIEW")}>
          {pending === "PREVIEW" ? "Conferindo feriados…" : "Conferir feriados"}
        </button>
      </div>
      {error && <p className={styles.errorText} ref={errorMessage} tabIndex={-1} role="alert">{error}</p>}
      {preview && <div className={styles.stackSmall}>
        <h4 className={styles.sectionTitle} ref={previewHeading} tabIndex={-1}>Prévia dos feriados · {municipalityLabel[preview.municipality]}</h4>
        {preview.dates.length > 0 ? <>
          <p className={styles.muted}>
            {preview.conflicts.length ? "A grade fica como está até os conflitos serem resolvidos."
              : preview.changedAssignments === 0 ? "Só o calendário muda. As marcações da grade ficam como estão."
              : `${preview.changedAssignments === 1 ? "1 marcação vazia pode ser preenchida" : `${preview.changedAssignments} marcações vazias podem ser preenchidas`}. As demais ficam como estão.`}
          </p>
          <ul className={styles.stackSmall}>
            {preview.dates.map(day => {
              const name = calendarNames.get(day.date);
              return <li key={day.date}><strong>{displayDate(day.date)}{name && ` · ${name}`}</strong> · {stateLabel[day.before]} → {stateLabel[day.after]}</li>;
            })}
          </ul>
        </> : <p role="status">O rascunho já segue o calendário deste período.</p>}
        {preview.conflicts.length > 0 && <div className={styles.stackSmall}>
          <p><strong>Resolva estes pontos antes de aplicar:</strong></p>
          <ul>{preview.conflicts.map(item => <li key={JSON.stringify([item.date, item.reason])}>{displayDate(item.date)} · {item.reason}</li>)}</ul>
        </div>}
        {preview.calendar && <details>
          <summary className={styles.disclosureTrigger}>Ver feriados do período</summary>
          {preview.calendar.length ? <ul>{preview.calendar.map(day => <li key={day.date}>{displayDate(day.date)} · {day.name} · {day.state === "CLOSED" ? "Loja fechada" : "Loja aberta"}</li>)}</ul>
            : <p className={styles.muted}>Nenhum feriado no calendário deste período.</p>}
        </details>}
        {preview.dates.length > 0 && !preview.conflicts.length && (applyDisabledReason
          ? <p className={styles.muted}>{applyDisabledReason}</p>
          : preview.impactToken && <div className={styles.actions}><button type="button" className={primaryClass}
            disabled={Boolean(pending)} onClick={() => void review("APPLY")}>{pending === "APPLY" ? "Atualizando feriados…" : "Atualizar só os feriados"}</button></div>)}
      </div>}
    </div>
  </section>;
}
