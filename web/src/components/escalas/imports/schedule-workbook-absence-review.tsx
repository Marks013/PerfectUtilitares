"use client";

import { useEffect, useId, useRef } from "react";
import { addDays, isDate } from "@/lib/escalas/dates";
import {
  scheduleWorkbookAbsenceConfirmationSchema,
  type ScheduleWorkbookAbsenceConfirmation,
  type ScheduleWorkbookAbsenceRequest,
} from "@/lib/escalas/workbook/schedule-workbook-contracts";
import { controlClass, Field } from "../controls";
import workbookStyles from "./workbook-import.module.css";
import feedbackStyles from "../styles/feedback.module.css";
import formStyles from "@/components/ui/field.module.css";
import layoutStyles from "../styles/layout.module.css";
import textStyles from "../styles/text.module.css";
import { displayDate } from "../workspace/workspace-model";

export type AbsenceDraft = {
  startDate: string;
  reason: ScheduleWorkbookAbsenceConfirmation["reason"] | "";
  returnMode: "" | "DATED" | "OPEN";
  returnDate: string;
};

export const absenceKey = (item: ScheduleWorkbookAbsenceRequest) => `${item.line}:${item.startDate}`;
export const absenceDefaults = (item: ScheduleWorkbookAbsenceRequest): AbsenceDraft => ({
  startDate: item.startDate,
  reason: "",
  returnMode: "",
  returnDate: "",
});

export function absenceConfirmation(item: ScheduleWorkbookAbsenceRequest, draft: AbsenceDraft): ScheduleWorkbookAbsenceConfirmation | undefined {
  if (!isDate(draft.startDate) || draft.startDate > item.startDate || !draft.reason || !draft.returnMode) return;
  if (draft.returnMode === "DATED" && (!isDate(draft.returnDate) || draft.returnDate <= item.lastMarkedDate)) return;
  const validated = scheduleWorkbookAbsenceConfirmationSchema.safeParse({
    line: item.line,
    markedStartDate: item.startDate,
    startDate: draft.startDate,
    returnDate: draft.returnMode === "DATED" ? draft.returnDate : null,
    reason: draft.reason,
  });
  if (validated.success) return validated.data;
}

export function focusWorkbookHeading(heading: HTMLHeadingElement | null) {
  const panel = heading?.closest("details");
  if (!heading || !panel?.open || heading.closest("[hidden], [inert]")) return;
  const { activeElement, body } = heading.ownerDocument;
  // Async previews must not interrupt a control the user moved to while waiting.
  if (activeElement && activeElement !== body && !panel.contains(activeElement)) return;
  heading.focus({ preventScroll: true });
  heading.scrollIntoView({ block: "center" });
}

export function WorkbookAbsenceReview({
  requests,
  drafts,
  disabled,
  reviewed,
  onChange,
}: {
  requests: ScheduleWorkbookAbsenceRequest[];
  drafts: Record<string, AbsenceDraft>;
  disabled: boolean;
  reviewed: boolean;
  onChange: (item: ScheduleWorkbookAbsenceRequest, patch: Partial<AbsenceDraft>) => void;
}) {
  const headingId = useId();
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    focusWorkbookHeading(heading.current);
  }, []);
  return (
    <section className={workbookStyles.workbookPreview} aria-labelledby={headingId}>
      <div>
        <h3 id={headingId} ref={heading} tabIndex={-1} className={`${textStyles.sectionTitle} ${feedbackStyles.feedbackFocus}`}>
          Novos afastamentos na planilha
        </h3>
        <p className={textStyles.muted}>
          {reviewed
            ? "Os dados conferidos serão salvos ao aplicar. Se mudar algum campo, confira a planilha novamente."
            : "Preencha o motivo e a previsão de retorno de cada afastamento. A prévia será atualizada quando os dados estiverem completos."}
        </p>
      </div>
      {requests.length > 1 && (
        <Field
          label="Motivo para todos os afastamentos"
          hint="Preenche o motivo de todos e, onde ainda estiver vazio, a volta no dia seguinte ao último AF. Você pode ajustar cada pessoa abaixo."
        >
          {(fieldId, accessibility) => (
            <select
              id={fieldId}
              {...accessibility}
              name="absence-batch-reason"
              className={controlClass}
              disabled={disabled}
              value={
                requests.every(
                  item =>
                    (drafts[absenceKey(item)] ?? absenceDefaults(item)).reason === (drafts[absenceKey(requests[0])] ?? absenceDefaults(requests[0])).reason,
                )
                  ? (drafts[absenceKey(requests[0])] ?? absenceDefaults(requests[0])).reason
                  : ""
              }
              onChange={event => {
                const reason = event.target.value as AbsenceDraft["reason"];
                if (!reason) return;
                for (const item of requests) {
                  const current = drafts[absenceKey(item)] ?? absenceDefaults(item);
                  onChange(item, { reason, ...(current.returnMode ? {} : { returnMode: "DATED" as const, returnDate: addDays(item.lastMarkedDate, 1) }) });
                }
              }}
            >
              <option value="">Selecione o motivo</option>
              <option value="VACATION">Férias</option>
              <option value="ABSENCE">Falta</option>
              <option value="MEDICAL_CERTIFICATE">Atestado</option>
              <option value="WORK_ACCIDENT">Acidente de trabalho</option>
            </select>
          )}
        </Field>
      )}
      <ul className={workbookStyles.workbookIssues}>
        {requests.map(item => {
          const draft = drafts[absenceKey(item)] ?? absenceDefaults(item);
          const firstReturn = addDays(item.lastMarkedDate, 1);
          const period =
            item.startDate === item.lastMarkedDate
              ? `em ${displayDate(item.startDate)}`
              : `de ${displayDate(item.startDate)} a ${displayDate(item.lastMarkedDate)}`;
          return (
            <li key={absenceKey(item)}>
              <fieldset className={layoutStyles.formGrid} disabled={disabled}>
                <legend className={formStyles.fieldLabel}>
                  Linha {item.line} · {item.registration} - {item.name}
                </legend>
                <p className={textStyles.muted}>Afastamento marcado {period}.</p>
                <Field label="Início do afastamento" hint={`Até ${displayDate(item.startDate)}, primeira data marcada na planilha.`}>
                  {(fieldId, accessibility) => (
                    <input
                      id={fieldId}
                      {...accessibility}
                      name="absence-start"
                      type="date"
                      className={controlClass}
                      value={draft.startDate}
                      max={item.startDate}
                      required
                      onChange={event => onChange(item, { startDate: event.target.value })}
                    />
                  )}
                </Field>
                <Field label="Motivo">
                  {(fieldId, accessibility) => (
                    <select
                      id={fieldId}
                      {...accessibility}
                      name="absence-reason"
                      className={controlClass}
                      value={draft.reason}
                      required
                      onChange={event => onChange(item, { reason: event.target.value as AbsenceDraft["reason"] })}
                    >
                      <option value="">Selecione o motivo</option>
                      <option value="VACATION">Férias</option>
                      <option value="ABSENCE">Falta</option>
                      <option value="MEDICAL_CERTIFICATE">Atestado</option>
                      <option value="WORK_ACCIDENT">Acidente de trabalho</option>
                    </select>
                  )}
                </Field>
                <Field label="Previsão de retorno">
                  {(fieldId, accessibility) => (
                    <select
                      id={fieldId}
                      {...accessibility}
                      name="absence-return-mode"
                      className={controlClass}
                      value={draft.returnMode}
                      required
                      onChange={event => onChange(item, { returnMode: event.target.value as AbsenceDraft["returnMode"] })}
                    >
                      <option value="">Selecione a previsão</option>
                      <option value="DATED">Com data prevista</option>
                      <option value="OPEN">Sem data prevista</option>
                    </select>
                  )}
                </Field>
                {draft.returnMode === "DATED" && (
                  <Field label="Data prevista de retorno" hint={`A partir de ${displayDate(firstReturn)}, após o último dia marcado.`}>
                    {(fieldId, accessibility) => (
                      <input
                        id={fieldId}
                        {...accessibility}
                        name="absence-return-date"
                        type="date"
                        className={controlClass}
                        min={firstReturn}
                        value={draft.returnDate}
                        required
                        onChange={event => onChange(item, { returnDate: event.target.value })}
                      />
                    )}
                  </Field>
                )}
              </fieldset>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
