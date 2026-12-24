import type { RefObject } from "react";
import type { UseFormReturn } from "react-hook-form";
import { isDate } from "@/lib/escalas/dates";
import type { ScheduleWorkbookPreview } from "@/lib/escalas/workbook/schedule-workbook-contracts";
import { Check, controlClass, Field } from "../controls";
import workbookStyles from "./workbook-import.module.css";
import disclosureStyles from "../styles/disclosure.module.css";
import feedbackStyles from "../styles/feedback.module.css";
import formStyles from "@/components/ui/field.module.css";
import layoutStyles from "../styles/layout.module.css";
import textStyles from "../styles/text.module.css";
import { FixedRestNotice } from "../holidays/fixed-rest-notice";
import { CopyWorkbookErrors, markingLabel } from "./schedule-workbook-copy";
import { WorkbookDiagnosticsDetails } from "./schedule-workbook-diagnostics";
import { WorkbookIdentityReview } from "./schedule-workbook-identity-notice";
import type { WorkbookFields } from "./schedule-workbook-model";
import { WorkbookMarkingNotice, WorkbookPreviewPeriod, WorkbookPublicationNotice, WorkbookRosterNotices } from "./schedule-workbook-notices";
import { WorkbookHiddenRowsNotice, WorkbookIgnoredRows } from "./schedule-workbook-partial";
import { Button } from "@/components/ui/button";

/** Seção "Prévia da importação". É chamada como função para continuar na árvore do próprio importador. */
export function renderWorkbookPreview({
  preview,
  previewTitleId,
  previewHeading,
  reviewPending,
  removeSavedClocks,
  clockChangeFrom,
  replaceManualClockLines,
  confirmed,
  identityFor,
  disabled,
  applying,
  busy,
  waitingForRetry,
  incompleteAbsences,
  invalidatePreview,
  setValue,
  getValues,
  run,
}: Pick<WorkbookFields, "removeSavedClocks" | "clockChangeFrom" | "replaceManualClockLines" | "confirmed" | "identityFor"> &
  Pick<UseFormReturn<WorkbookFields>, "setValue" | "getValues"> & {
    preview: ScheduleWorkbookPreview;
    previewTitleId: string;
    previewHeading: RefObject<HTMLHeadingElement | null>;
    reviewPending: boolean;
    disabled: boolean;
    applying: boolean;
    busy: boolean;
    waitingForRetry: boolean;
    incompleteAbsences: boolean;
    invalidatePreview: () => void;
    run: (action: "PREVIEW" | "APPLY") => Promise<void>;
  }) {
  return (
    <section className={workbookStyles.workbookPreview} aria-labelledby={previewTitleId}>
      <div>
        <h3 id={previewTitleId} ref={previewHeading} tabIndex={-1} className={`${textStyles.sectionTitle} ${feedbackStyles.feedbackFocus}`}>
          Prévia da importação
        </h3>
        <WorkbookPreviewPeriod dateRanges={preview.dateRanges} legacyPrefix={preview.legacyPrefix} />
      </div>
      {Boolean(preview.ignoredHiddenRows) && <WorkbookHiddenRowsNotice rows={preview.ignoredHiddenRows ?? 0} sectors={preview.ignoredHiddenSectors} />}
      <dl className={workbookStyles.workbookCounts}>
        <div>
          <dt>Colaboradores na planilha</dt>
          <dd>{preview.people}</dd>
        </div>
        <div>
          <dt>Mudanças de folga</dt>
          <dd>{preview.restChanges}</dd>
        </div>
        <div>
          <dt>Dias com horário alterado</dt>
          <dd>{preview.clockChanges}</dd>
        </div>
      </dl>
      {Boolean(preview.holidayRestRemovals) && (
        <p className={textStyles.muted}>
          {preview.holidayRestRemovals === 1
            ? "1 exceção de folga no feriado será retirada"
            : `${preview.holidayRestRemovals} exceções de folga no feriado serão retiradas`}
          . As datas marcadas FE voltarão a aparecer como feriado fechado.
        </p>
      )}
      {!reviewPending && preview.clockChanges === 0 && !preview.manualClockChoices?.length && (
        <p className={textStyles.muted}>Nenhum horário será alterado. Se esperava uma mudança, confira a coluna “Horário proposto” na planilha.</p>
      )}
      {(preview.clockChanges > 0 || removeSavedClocks || isDate(clockChangeFrom)) && (
        <div className={layoutStyles.stackSmall}>
          <h4 className={textStyles.sectionTitle}>Mudança de horário</h4>
          <Field
            label="Data da mudança de horário"
            hint="O novo horário vale a partir desta data, mesmo em folga ou feriado. Em branco, cada horário começa no primeiro dia em que muda."
          >
            {fieldId => (
              <input
                id={fieldId}
                name="clock-change-from"
                type="date"
                className={controlClass}
                value={clockChangeFrom}
                disabled={disabled || applying}
                min={preview.dateRanges[0]?.from}
                max={preview.dateRanges.at(-1)?.to}
                onChange={event => {
                  invalidatePreview();
                  setValue("clockChangeFrom", event.target.value);
                }}
              />
            )}
          </Field>
          <Check
            label="Remover os horários já salvos na grade nos dias da planilha antes de importar, para não duplicar horários da mesma pessoa no mês"
            checked={removeSavedClocks}
            disabled={disabled || applying}
            onChange={enabled => {
              invalidatePreview();
              setValue("removeSavedClocks", enabled);
            }}
          />
        </div>
      )}
      {Boolean(preview.manualClockChoices?.length) && (
        <div className={layoutStyles.stackSmall}>
          <h4 className={textStyles.sectionTitle}>Horários diferentes das escolhas do rascunho</h4>
          <p className={textStyles.muted}>
            Na planilha antiga, escolha as linhas em que deseja usar o “Horário proposto” no lugar do horário salvo. Isso só vale para dias já trabalhados e que
            podem ser editados.
          </p>
          {preview.manualClockChoices?.map(({ line, days }) => (
            <Check
              key={line}
              label={`Usar o horário da linha ${line} (${days} ${days === 1 ? "dia" : "dias"} de trabalho)`}
              checked={replaceManualClockLines.includes(line)}
              disabled={disabled || applying}
              onChange={enabled => {
                invalidatePreview();
                const lines = getValues("replaceManualClockLines");
                setValue("replaceManualClockLines", enabled ? [...lines, line] : lines.filter(value => value !== line));
              }}
            />
          ))}
        </div>
      )}
      {preview.newShifts.length > 0 && (
        <div className={layoutStyles.stackSmall}>
          <p className={formStyles.fieldLabel}>Horários sem código no catálogo global</p>
          <ul className={workbookStyles.workbookList}>
            {preview.newShifts.map(marks => (
              <li key={marks.join(" ")}>{markingLabel(marks)}</li>
            ))}
          </ul>
          {preview.registersNewShifts === false ? (
            <p className={textStyles.muted}>Peça à administração para cadastrar os horários listados e confira a planilha novamente.</p>
          ) : (
            <Check
              label="Cadastrar esses horários no catálogo global e usar na escala"
              checked={confirmed}
              disabled={disabled || busy || reviewPending}
              onChange={value => setValue("confirmed", value)}
            />
          )}
        </div>
      )}
      {preview.identityChanges && (
        <WorkbookIdentityReview
          identity={preview.identityChanges}
          confirmed={identityFor === preview.previewId}
          disabled={disabled || busy || reviewPending}
          onChange={enabled => setValue("identityFor", enabled ? preview.previewId : undefined)}
        />
      )}
      {preview.publicationIssues && <WorkbookPublicationNotice diagnostics={preview.publicationIssues} />}
      <div className={workbookStyles.workbookFooter}>
        <p className={textStyles.muted}>Aplicar salva uma nova revisão do rascunho.</p>
        <Button
          type="button"
          variant="primary"
          disabled={
            disabled ||
            busy ||
            waitingForRetry ||
            reviewPending ||
            incompleteAbsences ||
            (preview.newShifts.length > 0 && (preview.registersNewShifts === false || !confirmed))
          }
          onClick={() => void run("APPLY")}
        >
          Aplicar ao rascunho
        </Button>
      </div>
      {preview.ignoredRows && (
        <WorkbookIgnoredRows lines={new Set(preview.ignoredRows.issues.map(issue => issue.line)).size}>
          <CopyWorkbookErrors heading="Linhas que não serão importadas" diagnostics={preview.ignoredRows} />
          <WorkbookDiagnosticsDetails diagnostics={preview.ignoredRows} />
        </WorkbookIgnoredRows>
      )}
      {preview.fixedRestChanges && <FixedRestNotice summary={preview.fixedRestChanges} changes heading="Mudanças de folgas fixas (informativo)" />}
      {preview.missingPeopleWarnings && <WorkbookRosterNotices missingPeople={preview.missingPeopleWarnings} />}
      {preview.preserved || preview.fixed.length || preview.markingWarnings || preview.holidayRestWarnings || preview.absenceWarnings ? (
        <details className={disclosureStyles.disclosure}>
          <summary className={disclosureStyles.disclosureTrigger}>Ver marcações e linhas preservadas</summary>
          {preview.preserved > 0 && <p className={textStyles.muted}>Datas protegidas preservadas: {preview.preserved}.</p>}
          {preview.fixed.length > 0 && (
            <details className={disclosureStyles.disclosure}>
              <summary className={disclosureStyles.disclosureTrigger}>Folgas fixas identificadas ({preview.fixed.length})</summary>
              <ul className={workbookStyles.workbookList}>
                {preview.fixed.map(item => (
                  <li key={item.registration}>
                    Matrícula {item.registration}: {item.days.length ? item.days.join(" e ") : "folgas em rodízio"}
                  </li>
                ))}
              </ul>
            </details>
          )}
          {preview.markingWarnings && <WorkbookMarkingNotice diagnostics={preview.markingWarnings} />}
          {preview.holidayRestWarnings && (
            <WorkbookMarkingNotice diagnostics={preview.holidayRestWarnings} heading="Folgas preservadas na semana do feriado." />
          )}
          <WorkbookRosterNotices absences={preview.absenceWarnings} />
        </details>
      ) : null}
    </section>
  );
}
