"use client";

import { clientErrorMessage } from "@/lib/api/client-error-message";
import { canonicalBranchCode } from "@/lib/escalas/branch-code";
import { isDate } from "@/lib/escalas/dates";
import { useEffect, useId, useRef, useState } from "react";
import { useForm, useWatch } from "react-hook-form";
import { buttonClass, controlClass, Field, primaryClass } from "../controls";
import disclosureStyles from "../styles/disclosure.module.css";
import formStyles from "../styles/form.module.css";
import layoutStyles from "../styles/layout.module.css";
import textStyles from "../styles/text.module.css";
import {
  cancelTrainingTransfer,
  confirmTrainingTransfer,
  previewTrainingTransfer,
  type TrainingTransferConfirmation,
  type TrainingTransferFields,
  type TrainingTransferPreview,
} from "./workforce-training-preview-client";

const displayDate = (value: string) => value.split("-").reverse().join("/");

type TrainingRequestPhase = "preview" | "confirm" | "cancel" | "update";
export type WorkforceTrainingStatus = { phase: "pending" | "success" | "error"; message: string };

const pendingMessages: Record<TrainingRequestPhase, string> = {
  preview: "Conferindo a realocação…",
  confirm: "Confirmando a realocação…",
  cancel: "Desfazendo a realocação…",
  update: "Aplicando alterações ao treinamento…",
};

export function startTrainingRequest<T>(
  phase: TrainingRequestPhase,
  run: (signal: AbortSignal) => Promise<T>,
  callbacks: {
    onSuccess: (result: T) => void;
    onError: (message: string) => void;
    onDone: () => void;
    onTrainingStatus?: (status: WorkforceTrainingStatus) => void;
    successMessage?: (result: T) => string;
  },
) {
  const controller = new AbortController();
  let attached = true;
  const report = phase === "preview" ? undefined : callbacks.onTrainingStatus;
  const completion = Promise.resolve().then(async () => {
    if (controller.signal.aborted) return;
    report?.({ phase: "pending", message: pendingMessages[phase] });
    try {
      const result = await run(controller.signal);
      if (controller.signal.aborted) return;
      if (attached) callbacks.onSuccess(result);
      if (report && callbacks.successMessage) report({ phase: "success", message: callbacks.successMessage(result) });
    } catch (cause) {
      if (controller.signal.aborted) return;
      const error = clientErrorMessage(cause, "Não foi possível concluir a solicitação.");
      const message = phase === "cancel" ? `${error} Faça uma nova prévia antes de tentar novamente.` : error;
      if (report) report({ phase: "error", message });
      else if (attached) callbacks.onError(message);
    } finally {
      if (attached) callbacks.onDone();
    }
  });
  return {
    completion,
    detach() {
      attached = false;
      if (phase === "preview") controller.abort();
    },
  };
}

function trainingResultMessage(phase: "confirm" | "cancel", confirmation: TrainingTransferConfirmation) {
  const explanation = phase === "cancel" ? "Realocação desfeita. Dias e horários mantidos." : "Realocação registrada.";
  return `${explanation} Rascunhos atualizados: ${confirmation.updatedDrafts}. Recarregue os rascunhos das filiais para conferir as marcações. Nenhuma escala foi publicada.`;
}

function preparedConfirmation(preview?: TrainingTransferPreview) {
  return preview?.conflicts.length === 0 && !preparedCancellation(preview) ? preview.confirmationToken : undefined;
}

function preparedCancellation(preview?: TrainingTransferPreview) {
  return preview?.cancelTransferId && preview.cancellationToken ? { transferId: preview.cancelTransferId, token: preview.cancellationToken } : undefined;
}

type CancellationActions = {
  reviewing: boolean;
  onReview: () => void;
  onBack: () => void;
  onUndo: () => void;
};

export function TrainingCancellationActions({ reviewing, onReview, onBack, onUndo, disabled }: CancellationActions & { disabled?: boolean }) {
  const headingId = useId();
  const heading = useRef<HTMLHeadingElement>(null);
  const opener = useRef<HTMLButtonElement>(null);
  const restoreFocus = useRef(false);
  useEffect(() => {
    if (reviewing) heading.current?.focus();
    else if (restoreFocus.current) {
      restoreFocus.current = false;
      opener.current?.focus();
    }
  }, [reviewing]);
  if (!reviewing)
    return (
      <div className={layoutStyles.actions}>
        <button className={buttonClass} ref={opener} type="button" disabled={disabled} onClick={onReview}>
          Desfazer realocação
        </button>
      </div>
    );
  return (
    <section className={layoutStyles.stackSmall} aria-labelledby={headingId}>
      <h4 className={formStyles.fieldLabel} id={headingId} ref={heading} tabIndex={-1}>
        Conferir antes de desfazer
      </h4>
      <p>Os dias e horários registrados serão mantidos. Apenas o vínculo de treinamento será desfeito nos dois rascunhos. Nenhuma escala será publicada.</p>
      <div className={layoutStyles.actions}>
        <button className={primaryClass} type="button" disabled={disabled} onClick={onUndo}>
          Confirmar que deseja desfazer
        </button>
        <button
          className={buttonClass}
          type="button"
          disabled={disabled}
          onClick={() => {
            restoreFocus.current = true;
            onBack();
          }}
        >
          Voltar sem desfazer
        </button>
      </div>
    </section>
  );
}

export function TrainingPreviewSummary({
  preview,
  onConfirm,
  cancellation,
  disabled,
}: {
  preview: TrainingTransferPreview;
  onConfirm?: () => void;
  cancellation?: CancellationActions;
  disabled?: boolean;
}) {
  const conflicts = new Map(preview.conflicts.map(conflict => [JSON.stringify(conflict), conflict]));
  return (
    <>
      <p>
        Filial {preview.branchCode} para filial {preview.destinationBranchCode}, de {displayDate(preview.startDate)} a {displayDate(preview.endDate)}, incluindo
        o último dia. Retorno previsto à origem: {displayDate(preview.returnDate)}.
      </p>
      <ul className="list-disc pl-5">
        <li>Rascunhos da origem no período: {preview.sourceDrafts}</li>
        <li>Rascunhos do destino no período: {preview.destinationDrafts}</li>
        <li>Marcações editáveis possivelmente afetadas: {preview.editableAssignments}</li>
      </ul>
      {conflicts.size ? (
        <div className={layoutStyles.stackSmall}>
          <p className={textStyles.errorText}>Bloqueios identificados</p>
          <ul className="list-disc pl-5">
            {[...conflicts].map(([key, conflict]) => (
              <li key={key}>
                {conflict.date && <strong>{displayDate(conflict.date)}: </strong>}
                {conflict.message}
              </li>
            ))}
          </ul>
        </div>
      ) : (
        <p>Nenhum bloqueio identificado nesta conferência.</p>
      )}
      <p>
        Se a realocação for aplicada, a jornada de treinamento entra no cálculo da carga horária e na verificação dos descansos. Não conta para a cobertura
        mínima do setor na filial de destino.
      </p>
      <p className={formStyles.fieldHint}>A conferência não grava a realocação nem altera rascunhos ou publicações.</p>
      {onConfirm && preparedConfirmation(preview) && (
        <div className={layoutStyles.stackSmall}>
          <p>A confirmação atualiza os rascunhos envolvidos. Não publica a escala.</p>
          <div className={layoutStyles.actions}>
            <button className={primaryClass} type="button" disabled={disabled} onClick={onConfirm}>
              Confirmar realocação
            </button>
          </div>
        </div>
      )}
      {cancellation && preparedCancellation(preview) && <TrainingCancellationActions {...cancellation} disabled={disabled} />}
    </>
  );
}

export function WorkforceTrainingPreview({
  allowed,
  branchCode,
  registration,
  disabled,
  onTrainingStatus,
}: {
  allowed: boolean;
  branchCode: string;
  registration: string;
  disabled: boolean;
  onTrainingStatus?: (status: WorkforceTrainingStatus) => void;
}) {
  const { control, setValue, handleSubmit } = useForm<TrainingTransferFields>({
    defaultValues: { destinationBranchCode: "", startDate: "", endDate: "" },
  });
  const [destinationBranchCode, startDate, endDate] = useWatch({ control, name: ["destinationBranchCode", "startDate", "endDate"] });
  const fields: TrainingTransferFields = { destinationBranchCode, startDate, endDate };
  const [preview, setPreview] = useState<TrainingTransferPreview>();
  const [notice, setNotice] = useState("");
  const [reviewingCancellation, setReviewingCancellation] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState<TrainingRequestPhase | null>(null);
  const request = useRef<ReturnType<typeof startTrainingRequest> | null>(null);
  const resultHeading = useRef<HTMLHeadingElement>(null);
  const destination = canonicalBranchCode(fields.destinationBranchCode);
  const sameBranch = Boolean(destination && destination === branchCode);
  const reversedDates = Boolean(fields.startDate && fields.endDate && fields.endDate < fields.startDate);

  useEffect(() => () => request.current?.detach(), []);
  useEffect(() => {
    if (preview) resultHeading.current?.focus();
  }, [preview]);

  function change(field: keyof TrainingTransferFields, value: string) {
    setValue(field, value);
    setPreview(undefined);
    setNotice("");
    setReviewingCancellation(false);
    setError("");
  }

  function run<T>(
    phase: TrainingRequestPhase,
    action: (signal: AbortSignal) => Promise<T>,
    onSuccess: (result: T) => void,
    successMessage?: (result: T) => string,
  ) {
    setBusy(phase);
    setError("");
    request.current = startTrainingRequest(phase, action, {
      onSuccess,
      onError: setError,
      onTrainingStatus,
      successMessage,
      onDone: () => {
        request.current = null;
        setBusy(null);
      },
    });
  }

  function submit() {
    if (!allowed || disabled || request.current || !destination || sameBranch || reversedDates || !isDate(fields.startDate) || !isDate(fields.endDate)) return;
    setPreview(undefined);
    setNotice("");
    setReviewingCancellation(false);
    run("preview", signal => previewTrainingTransfer({ branchCode, registration, ...fields }, signal), setPreview);
  }

  function confirm() {
    const token = preparedConfirmation(preview);
    if (!allowed || disabled || request.current || !preview || !token) return;
    setPreview({ ...preview, confirmationToken: undefined });
    const message = (confirmation: TrainingTransferConfirmation) => trainingResultMessage("confirm", confirmation);
    run(
      "confirm",
      signal => confirmTrainingTransfer({ branchCode, registration, ...fields }, token, signal),
      confirmation => {
        if (!onTrainingStatus) setNotice(message(confirmation));
      },
      message,
    );
  }

  function undo() {
    const cancellation = preparedCancellation(preview);
    if (!allowed || disabled || request.current || !preview || !cancellation || !reviewingCancellation) return;
    setReviewingCancellation(false);
    setPreview({ ...preview, cancelTransferId: undefined, cancellationToken: undefined, confirmationToken: undefined });
    const message = (confirmation: TrainingTransferConfirmation) => trainingResultMessage("cancel", confirmation);
    run(
      "cancel",
      signal => cancelTrainingTransfer({ branchCode, registration, ...fields }, cancellation.transferId, cancellation.token, signal),
      confirmation => {
        if (!onTrainingStatus) setNotice(message(confirmation));
      },
      message,
    );
  }

  if (!allowed) return null;
  const blocked = disabled || Boolean(busy);
  return (
    <details className={disclosureStyles.disclosure}>
      <summary className={disclosureStyles.disclosureTrigger}>Realocação temporária para treinamento</summary>
      <form className={layoutStyles.stackSmall} aria-busy={Boolean(busy)} onSubmit={handleSubmit(submit)}>
        <p className={textStyles.muted}>
          Filial de origem {branchCode} · matrícula {registration}. Esta etapa apenas confere o impacto, sem registrar a realocação.
        </p>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field
            label="Código da filial de destino"
            hint="Use o código exibido no seletor de filiais."
            error={sameBranch ? "A filial de destino deve ser diferente da origem." : undefined}
          >
            {(id, accessibility) => (
              <input
                id={id}
                {...accessibility}
                className={controlClass}
                required
                maxLength={160}
                disabled={blocked}
                value={fields.destinationBranchCode}
                onChange={event => change("destinationBranchCode", event.target.value)}
              />
            )}
          </Field>
          <Field label="Primeiro dia do treinamento">
            {(id, accessibility) => (
              <input
                id={id}
                {...accessibility}
                className={controlClass}
                type="date"
                required
                disabled={blocked}
                value={fields.startDate}
                onChange={event => change("startDate", event.target.value)}
              />
            )}
          </Field>
          <Field
            label="Último dia do treinamento"
            hint="Este dia ainda conta no destino. O retorno à origem fica previsto para o dia seguinte."
            error={reversedDates ? "Informe uma data igual ou posterior ao primeiro dia." : undefined}
          >
            {(id, accessibility) => (
              <input
                id={id}
                {...accessibility}
                className={controlClass}
                type="date"
                required
                min={fields.startDate || undefined}
                disabled={blocked}
                value={fields.endDate}
                onChange={event => change("endDate", event.target.value)}
              />
            )}
          </Field>
        </div>
        <div className={layoutStyles.actions}>
          <button className={buttonClass} type="submit" disabled={blocked || sameBranch || reversedDates}>
            Conferir realocação
          </button>
        </div>
        {busy && (busy === "preview" || !onTrainingStatus) && <p role="status">{pendingMessages[busy]}</p>}
        {error && (
          <p role="alert" className={textStyles.errorText}>
            {error}
          </p>
        )}
        {notice && <p role="status">{notice}</p>}
        {preview && (
          <div className={layoutStyles.stackSmall}>
            <h4 tabIndex={-1} ref={resultHeading} className={formStyles.fieldLabel}>
              Resultado da conferência
            </h4>
            <TrainingPreviewSummary
              preview={preview}
              onConfirm={confirm}
              disabled={blocked}
              cancellation={{
                reviewing: reviewingCancellation,
                onReview: () => setReviewingCancellation(true),
                onBack: () => setReviewingCancellation(false),
                onUndo: undo,
              }}
            />
          </div>
        )}
      </form>
    </details>
  );
}
