"use client";

import { useEffect, useId, useRef, useState } from "react";
import { useForm, useWatch } from "react-hook-form";
import { buttonClass, controlClass, Field, primaryClass } from "../controls";
import formStyles from "../styles/form.module.css";
import layoutStyles from "../styles/layout.module.css";
import textStyles from "../styles/text.module.css";
import {
  cancelTrainingTransfer,
  lookupTrainingTransfer,
  previewTrainingChanges,
  updateTrainingChanges,
  type TrainingDayChange,
  type TrainingEditableDay,
  type TrainingManagementRequest,
  type TrainingTransferConfirmation,
  type TrainingTransferPreview,
} from "./workforce-training-preview-client";
import { startTrainingRequest, TrainingCancellationActions, TrainingPreviewSummary, type WorkforceTrainingStatus } from "./workforce-training-preview";

type Mode = "shift" | "rest";
type Phase = "lookup" | "preview" | "update" | "cancel";
type DayForm = { mode: Mode; workDate: string; restDate: string; shiftId: string };
const emptyDays: DayForm = { mode: "shift", workDate: "", restDate: "", shiftId: "" };
const displayDate = (date: string) => date.split("-").reverse().join("/");
const canChangeClock = (day: TrainingEditableDay) => day.kind === "WORK" && day.shifts.some(shift => shift.id !== day.currentShiftId);

export function trainingDayChanges(days: TrainingEditableDay[], mode: Mode, workDate: string, restDate: string, shiftId: string): TrainingDayChange[] {
  const work = days.find(day => day.date === workDate && day.kind === "WORK");
  const rest = days.find(day => day.date === restDate && day.kind === "OFF");
  if (!work) return [];
  if (mode === "shift")
    return shiftId !== work.currentShiftId && work.shifts.some(shift => shift.id === shiftId) ? [{ date: work.date, kind: "WORK", shiftId }] : [];
  return rest?.shifts.some(shift => shift.id === shiftId)
    ? [
        { date: work.date, kind: "OFF" },
        { date: rest.date, kind: "WORK", shiftId },
      ]
    : [];
}

export function TrainingTransferManagement({
  command,
  employeeName,
  disabled = false,
  onStatus,
}: {
  command: TrainingManagementRequest;
  employeeName: string;
  disabled?: boolean;
  onStatus?: (status: WorkforceTrainingStatus) => void;
}) {
  const panelId = useId();
  const opener = useRef<HTMLButtonElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const reviewHeading = useRef<HTMLHeadingElement>(null);
  const request = useRef<ReturnType<typeof startTrainingRequest> | null>(null);
  const [details, setDetails] = useState<TrainingTransferPreview>();
  const { control, setValue, reset, handleSubmit } = useForm<DayForm>({ defaultValues: emptyDays });
  const [editingMode, workDate, restDate, shiftId] = useWatch({ control, name: ["mode", "workDate", "restDate", "shiftId"] });
  const [reviewed, setReviewed] = useState<{ preview: TrainingTransferPreview; changes: TrainingDayChange[] }>();
  const [confirmCancel, setConfirmCancel] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState<Phase | null>(null);
  const [needsReload, setNeedsReload] = useState(false);
  const blocked = disabled || Boolean(busy);

  useEffect(() => () => request.current?.detach(), []);
  useEffect(() => {
    if (details) heading.current?.focus();
  }, [details]);
  useEffect(() => {
    if (reviewed) reviewHeading.current?.focus();
  }, [reviewed]);

  function run<T>(phase: Phase, action: (signal: AbortSignal) => Promise<T>, success: (result: T) => void, successMessage?: (result: T) => string) {
    if (request.current || disabled) return;
    setBusy(phase);
    setError("");
    request.current = startTrainingRequest(phase === "lookup" ? "preview" : phase, action, {
      onSuccess: success,
      onError: setError,
      onDone: () => {
        request.current = null;
        setBusy(null);
      },
      onTrainingStatus: onStatus,
      successMessage,
    });
  }

  function open() {
    setNotice("");
    setNeedsReload(false);
    run(
      "lookup",
      signal => lookupTrainingTransfer(command, signal),
      result => {
        setReviewed(undefined);
        setConfirmCancel(false);
        reset({ ...emptyDays, mode: result.editableDays?.some(canChangeClock) ? "shift" : "rest" });
        setDetails(result);
      },
    );
  }

  function close() {
    setDetails(undefined);
    setReviewed(undefined);
    setConfirmCancel(false);
    requestAnimationFrame(() => opener.current?.focus());
  }

  const days = details?.editableDays ?? [];
  const workDays = days.filter(day => day.kind === "WORK");
  const clockDays = workDays.filter(canChangeClock);
  const restDays = days.filter(day => day.kind === "OFF" && day.shifts.length);
  const canEdit = clockDays.length > 0 || (workDays.length > 0 && restDays.length > 0);
  const work = workDays.find(day => day.date === workDate);
  const rest = restDays.find(day => day.date === restDate);
  const shifts = editingMode === "rest" ? (rest?.shifts ?? []) : (work?.shifts ?? []).filter(shift => shift.id !== work?.currentShiftId);
  const changes = trainingDayChanges(days, editingMode, workDate, restDate, shiftId);
  const internalCommand = details && { ...command, startDate: details.startDate, endDate: details.endDate };

  function clearReview() {
    setValue("shiftId", "");
    setReviewed(undefined);
    setError("");
  }

  function preview() {
    if (!internalCommand || !changes.length || blocked || needsReload) return;
    setReviewed(undefined);
    run(
      "preview",
      signal => previewTrainingChanges(internalCommand, changes, signal),
      result => setReviewed({ preview: result, changes }),
    );
  }

  function successMessage(action: "update" | "cancel", result: TrainingTransferConfirmation) {
    return `${action === "update" ? "Realocação atualizada." : "Realocação desfeita. Os dias e horários foram mantidos."} Rascunhos atualizados: ${result.updatedDrafts}. Nenhuma escala foi publicada.`;
  }

  function apply() {
    const current = reviewed;
    const token = current?.preview.updateToken;
    if (!internalCommand || !current || !token || current.preview.conflicts.length || blocked || needsReload) return;
    setReviewed(undefined);
    setNeedsReload(true);
    run(
      "update",
      signal => updateTrainingChanges(internalCommand, current.changes, token, signal),
      result => {
        setNotice(successMessage("update", result));
        close();
      },
      result => successMessage("update", result),
    );
  }

  function undo() {
    if (!internalCommand || !details?.cancellationToken || details.cancelTransferId !== command.transferId || !confirmCancel || blocked || needsReload) return;
    const token = details.cancellationToken;
    const { transferId, ...requestCommand } = internalCommand;
    setConfirmCancel(false);
    setNeedsReload(true);
    run(
      "cancel",
      signal => cancelTrainingTransfer(requestCommand, transferId, token, signal),
      result => {
        setNotice(successMessage("cancel", result));
        close();
      },
      result => successMessage("cancel", result),
    );
  }

  return (
    <div className={layoutStyles.stackSmall}>
      {!details && (
        <button
          className={buttonClass}
          type="button"
          ref={opener}
          aria-expanded={false}
          aria-label={`Gerenciar treinamento de ${employeeName}`}
          disabled={blocked}
          onClick={open}
        >
          Gerenciar realocação
        </button>
      )}
      {(busy === "lookup" || busy === "preview") && <p role="status">{busy === "lookup" ? "Carregando a realocação…" : "Conferindo as alterações…"}</p>}
      {error && (
        <p role="alert" className={textStyles.errorText}>
          {error}
        </p>
      )}
      {notice && !onStatus && <p role="status">{notice}</p>}
      {details && (
        <section className={layoutStyles.stackSmall} aria-labelledby={panelId} aria-busy={Boolean(busy)}>
          <h5 className={formStyles.fieldLabel} id={panelId} ref={heading} tabIndex={-1}>
            Gerenciar realocação de {employeeName}
          </h5>
          <TrainingPreviewSummary preview={details} />
          {needsReload && (
            <button type="button" className={buttonClass} disabled={blocked} onClick={open}>
              Consultar a realocação novamente
            </button>
          )}
          {!needsReload && !details.conflicts.length && !confirmCancel && canEdit && (
            <form className={layoutStyles.stackSmall} onSubmit={handleSubmit(preview)}>
              <Field label="O que deseja ajustar?">
                {id => (
                  <select
                    id={id}
                    className={controlClass}
                    value={editingMode}
                    disabled={blocked}
                    onChange={event => {
                      setValue("mode", event.target.value === "rest" ? "rest" : "shift");
                      clearReview();
                    }}
                  >
                    <option value="shift" disabled={!clockDays.length}>
                      Alterar horário de trabalho
                    </option>
                    <option value="rest" disabled={!restDays.length}>
                      Trocar uma folga por um dia trabalhado
                    </option>
                  </select>
                )}
              </Field>
              <Field label="Dia de trabalho no treinamento">
                {id => (
                  <select
                    id={id}
                    className={controlClass}
                    required
                    value={workDate}
                    disabled={blocked}
                    onChange={event => {
                      setValue("workDate", event.target.value);
                      clearReview();
                    }}
                  >
                    <option value="">Selecione a data</option>
                    {(editingMode === "rest" ? workDays : clockDays).map(day => (
                      <option key={day.date} value={day.date}>
                        {displayDate(day.date)}
                      </option>
                    ))}
                  </select>
                )}
              </Field>
              {editingMode === "rest" && (
                <Field label="Folga que passará a ser dia trabalhado">
                  {id => (
                    <select
                      id={id}
                      className={controlClass}
                      required
                      value={restDate}
                      disabled={blocked}
                      onChange={event => {
                        setValue("restDate", event.target.value);
                        clearReview();
                      }}
                    >
                      <option value="">Selecione a data</option>
                      {restDays.map(day => (
                        <option key={day.date} value={day.date}>
                          {displayDate(day.date)}
                        </option>
                      ))}
                    </select>
                  )}
                </Field>
              )}
              <Field label="Novo horário de trabalho">
                {id => (
                  <select
                    id={id}
                    className={controlClass}
                    required
                    value={shiftId}
                    disabled={blocked || !shifts.length}
                    onChange={event => {
                      setValue("shiftId", event.target.value);
                      setReviewed(undefined);
                    }}
                  >
                    <option value="">Selecione o horário</option>
                    {shifts.map(shift => (
                      <option key={shift.id} value={shift.id}>
                        {shift.label}
                      </option>
                    ))}
                  </select>
                )}
              </Field>
              <button type="submit" className={buttonClass} disabled={blocked || !changes.length}>
                Conferir alterações
              </button>
            </form>
          )}
          {!needsReload && !details.conflicts.length && !canEdit && <p>Não há horários ou trocas de folga disponíveis nesta realocação.</p>}
          {reviewed && (
            <section className={layoutStyles.stackSmall} aria-label="Conferência das alterações">
              <h5 ref={reviewHeading} tabIndex={-1} className={formStyles.fieldLabel}>
                Conferência das alterações
              </h5>
              <ul className="list-disc pl-5">
                {reviewed.changes.map(change => (
                  <li key={change.date}>
                    <strong>{displayDate(change.date)}: </strong>
                    {change.kind === "OFF"
                      ? "Folga"
                      : (days.find(day => day.date === change.date)?.shifts.find(shift => shift.id === change.shiftId)?.label ?? "Trabalho")}
                  </li>
                ))}
              </ul>
              <TrainingPreviewSummary preview={reviewed.preview} />
              {!reviewed.preview.conflicts.length && reviewed.preview.updateToken && (
                <>
                  <p>Ao confirmar, os rascunhos da origem e do destino serão atualizados juntos. Nenhuma escala será publicada.</p>
                  <button type="button" className={primaryClass} disabled={blocked} onClick={apply}>
                    Confirmar alterações
                  </button>
                </>
              )}
            </section>
          )}
          {!needsReload && details.cancellationToken && details.cancelTransferId === command.transferId && (
            <TrainingCancellationActions
              reviewing={confirmCancel}
              onReview={() => {
                setReviewed(undefined);
                setConfirmCancel(true);
              }}
              onBack={() => setConfirmCancel(false)}
              onUndo={undo}
              disabled={blocked}
            />
          )}
          <button type="button" className={buttonClass} disabled={blocked} onClick={close}>
            Fechar gestão de realocação
          </button>
        </section>
      )}
    </div>
  );
}
