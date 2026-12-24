import type { RefObject } from "react";
import type { ImportSyncPreview } from "@/lib/escalas/imports/import-sync-contracts";
import disclosureStyles from "../styles/disclosure.module.css";
import formStyles from "@/components/ui/field.module.css";
import layoutStyles from "../styles/layout.module.css";
import textStyles from "../styles/text.module.css";
import { Fpre136MissingJourneys } from "../roster/fpre136-missing-journeys";
import { ImportDiagnostics } from "./import-diagnostics";
import { dateLabel, fieldLabels, kindLabels, layouts, quantity } from "./import-replacement-model";
import local from "./import-replacement.module.css";
import { Button } from "@/components/ui/button";

/** Conferência da substituição. É chamada como função para continuar na árvore da própria sessão de importação. */
export function renderReplacementPreview({
  previewRef,
  preview,
  employees,
  title,
  previewBlockers,
  reviewPeople,
  labelPerson,
  missingJourneys,
  canConfirm,
  confirmed,
  disabled,
  pendingSave,
  busy,
  reviewButton,
  cancelFile,
  onConfirmedChange,
  onApply,
}: {
  previewRef: RefObject<HTMLElement | null>;
  preview: ImportSyncPreview;
  employees: boolean;
  title: string;
  previewBlockers: ImportSyncPreview["blockers"] | undefined;
  reviewPeople: ReadonlyMap<string, string>;
  labelPerson: (id: string, registration: string) => string;
  missingJourneys: NonNullable<ImportSyncPreview["missingJourneyCodes"]>;
  canConfirm: boolean;
  confirmed: boolean;
  disabled: boolean;
  pendingSave: boolean;
  busy: string;
  reviewButton: RefObject<HTMLButtonElement | null>;
  cancelFile: () => void;
  onConfirmedChange: (confirmed: boolean) => void;
  onApply: () => void;
}) {
  return (
    <section ref={previewRef} tabIndex={-1} aria-label="Conferência da substituição" className={`${layoutStyles.stackSmall} ${local.review}`}>
      <h3 className={textStyles.sectionTitle}>Confira o que será substituído</h3>
      <p>
        {layouts[preview.layout]} · filial {preview.context.branchCode} · revisão {preview.context.revision} · {dateLabel(preview.scope.startDate)} a{" "}
        {dateLabel(preview.scope.endDate)}.
      </p>
      <p>
        {preview.coverage.sourcePeriod
          ? `Período identificado no relatório: ${dateLabel(preview.coverage.sourcePeriod.startDate)} a ${dateLabel(preview.coverage.sourcePeriod.endDate)}.`
          : employees
            ? "Confira se o arquivo contém toda a equipe da filial no intervalo. A prévia usa a declaração administrativa."
            : "Não foi possível confirmar o período completo no relatório de afastamentos."}
      </p>
      <ImportDiagnostics diagnostics={previewBlockers ?? []} blocking personLabel={id => reviewPeople.get(id) ?? "Colaborador não identificado na prévia"} />
      {missingJourneys.length > 0 && (
        <Fpre136MissingJourneys
          missing={missingJourneys}
          creatable={preview.creatableJourneyCodes ?? []}
          disabled={disabled || Boolean(busy) || pendingSave}
          onCancel={cancelFile}
          reviewButton={reviewButton}
        />
      )}
      <p>
        {employees
          ? `${quantity(preview.counts.addedPeople, "pessoa incluída", "pessoas incluídas")} · ${quantity(preview.counts.updatedPeople, "pessoa atualizada", "pessoas atualizadas")} · ${quantity(preview.counts.removedPeople, "pessoa retirada", "pessoas retiradas")} · ${quantity(preview.counts.unchangedPeople, "pessoa mantida", "pessoas mantidas")}.`
          : `${quantity(preview.counts.addedAbsenceDays, "dia de afastamento incluído", "dias de afastamento incluídos")} · ${quantity(preview.counts.removedAbsenceDays, "dia retirado", "dias retirados")} · ${quantity(preview.counts.unchangedAbsenceDays, "dia mantido", "dias mantidos")}.`}{" "}
        {quantity(preview.counts.assignmentChanges, "atribuição alterada", "atribuições alteradas")}.
      </p>
      {employees &&
        (
          [
            ["removed", "Pessoas retiradas"],
            ["added", "Pessoas incluídas"],
            ["updated", "Pessoas atualizadas"],
            ["unchanged", "Pessoas mantidas"],
          ] as const
        )
          .filter(([key]) => preview.impact.people[key].length > 0)
          .map(([key, label]) => (
            <details key={key} open={key === "removed"} className={key === "removed" ? local.departures : undefined}>
              <summary className={disclosureStyles.disclosureTrigger}>
                {label} ({preview.impact.people[key].length})
              </summary>
              {key === "removed" && (
                <p>
                  Estas pessoas não constam no arquivo. Se você salvar a substituição, elas sairão da equipe deste rascunho. Isso não registra uma demissão nem
                  define uma data de desligamento.
                </p>
              )}
              <ul>
                {preview.impact.people[key].map(p => (
                  <li key={p.id}>
                    {p.registration} · {p.name}
                    {p.fields.length > 0 ? ` · Campos: ${p.fields.map(field => fieldLabels[field] ?? "outro dado informado no arquivo").join(", ")}` : ""}
                  </li>
                ))}
              </ul>
            </details>
          ))}
      {(!employees || preview.counts.addedAbsenceDays + preview.counts.removedAbsenceDays + preview.counts.unchangedAbsenceDays > 0) &&
        (
          [
            ["added", "Dias de afastamento incluídos"],
            ["removed", "Dias de afastamento retirados"],
            ["unchanged", "Dias de afastamento mantidos"],
          ] as const
        ).map(([key, label]) => (
          <details key={key} open={key === "removed" && preview.impact.absences[key].length > 0}>
            <summary className={disclosureStyles.disclosureTrigger}>
              {label} ({preview.impact.absences[key].length})
            </summary>
            <ul>
              {preview.impact.absences[key].map(d => (
                <li key={`${d.employeeId}:${d.date}`}>
                  {labelPerson(d.employeeId, d.registration)} · {dateLabel(d.date)}
                </li>
              ))}
            </ul>
          </details>
        ))}
      <details>
        <summary className={disclosureStyles.disclosureTrigger}>
          Atribuições e referências alteradas ({preview.impact.assignments.length + preview.impact.references.length})
        </summary>
        <ul>
          {preview.impact.assignments.map(d => (
            <li key={`${d.employeeId}:${d.date}`}>
              {labelPerson(d.employeeId, d.registration)} · {dateLabel(d.date)} · {d.previousKind ? kindLabels[d.previousKind] : "Sem atribuição"} →{" "}
              {d.nextKind ? kindLabels[d.nextKind] : "Sem atribuição"}
            </li>
          ))}
          {preview.impact.references.map(r => (
            <li key={JSON.stringify(r)}>
              {labelPerson(r.employeeId, r.registration)} · {r.before} → {r.after}
            </li>
          ))}
        </ul>
      </details>
      <ImportDiagnostics diagnostics={preview.warnings} personLabel={id => reviewPeople.get(id) ?? "Colaborador não identificado na prévia"} />
      {preview.effect.noChanges ? (
        <p role="status">Nenhuma alteração na equipe. O planejamento e a revisão atual foram mantidos.</p>
      ) : (
        <>
          {canConfirm && (
            <p>
              Será salva uma nova revisão de rascunho. {preview.context.status === "PUBLISHED" ? "A publicação anterior permanece no histórico. " : ""}
              {preview.effect.approvalInvalidated ? "A aprovação incompatível será desvinculada; será necessário conferir a configuração administrativa. " : ""}
              {preview.effect.needsRegeneration ? "A escala precisará ser gerada novamente após a conferência. " : ""}Nada será publicado ou gerado
              automaticamente.
            </p>
          )}
          <label className={formStyles.check}>
            <input
              className={formStyles.checkInput}
              type="checkbox"
              checked={confirmed}
              disabled={disabled || Boolean(busy) || !canConfirm}
              onChange={event => onConfirmedChange(event.target.checked)}
            />
            Confirmo substituir {title} da filial {preview.context.branchCode} de {dateLabel(preview.scope.startDate)} a {dateLabel(preview.scope.endDate)},
            incluindo as remoções listadas, em uma nova revisão de rascunho.
          </label>
          <Button type="button" variant="primary" disabled={disabled || pendingSave || Boolean(busy) || !canConfirm || !confirmed} onClick={onApply}>
            Confirmar e salvar substituição de {title}
          </Button>
        </>
      )}
    </section>
  );
}
