"use client";

import { clientErrorMessage } from "@/lib/api/client-error-message";
import { Fragment, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useForm, useWatch } from "react-hook-form";
import type { ImportSyncPreview, ImportSyncPurpose } from "@/lib/escalas/imports/import-sync-contracts";
import { importSyncCommandSchema, isImportSyncFileSizeAllowed } from "@/lib/escalas/imports/import-sync-contracts";
import { useEscalaClientAccess } from "../access-context";
import { buttonClass, controlClass, Field, panelClass } from "../controls";
import importLayout from "./import-layout.module.css";
import { importReplacementFileSizeMessage } from "./import-replacement-client";
import { renderPendingEmployeeDetails, renderRegistrationCorrections } from "./import-replacement-corrections";
import {
  dateLabel,
  replacementDateErrors,
  type DetailFields,
  type EmployeeDetailRows,
  type EmployeeDetails,
  type ImportReplacementProps,
  type RegistrationCorrections,
  type RegistrationRows,
  type ReplacementFields,
} from "./import-replacement-model";
import { renderReplacementPreview } from "./import-replacement-preview";
import disclosureStyles from "../styles/disclosure.module.css";
import feedbackStyles from "../styles/feedback.module.css";
import formStyles from "../styles/form.module.css";
import layoutStyles from "../styles/layout.module.css";
import textStyles from "../styles/text.module.css";
import local from "./import-replacement.module.css";

export { replacementDateErrors, type ImportReplacementProps } from "./import-replacement-model";

export function ImportReplacement(props: ImportReplacementProps & { purpose: ImportSyncPurpose }) {
  const access = useEscalaClientAccess();
  const identity = useRef({ access, epoch: 0 });
  if (identity.current.access !== access) identity.current = { access, epoch: identity.current.epoch + 1 };
  const [locked, setLocked] = useState(false),
    [epoch, setEpoch] = useState(0);
  useEffect(() => {
    const lock = () => setLocked(true),
      unlock = () => {
        setLocked(false);
        setEpoch(value => value + 1);
      };
    window.addEventListener("escalas:unlock-required", lock);
    window.addEventListener("escalas:unlocked", unlock);
    return () => {
      window.removeEventListener("escalas:unlock-required", lock);
      window.removeEventListener("escalas:unlocked", unlock);
    };
  }, []);
  if (locked || access?.channel !== "ACCOUNT" || !access.administrator || !access.allBranches) return null;
  return (
    <Fragment key={`${identity.current.epoch}:${epoch}:${props.workspace.id}:${props.purpose}`}>
      <ReplacementSession {...props} />
    </Fragment>
  );
}

function ReplacementSession({
  workspace,
  purpose,
  disabled: permanentlyDisabled,
  operationPending = false,
  pendingSave = false,
  onSave,
  replaceImport,
}: ImportReplacementProps & { purpose: ImportSyncPurpose }) {
  const disabled = permanentlyDisabled || operationPending;
  const employees = purpose === "EMPLOYEES",
    title = employees ? "equipe" : "afastamentos";
  const form = useForm<ReplacementFields>({
    defaultValues: {
      file: null,
      coverage: false,
      confirmed: false,
      start: workspace.input.startDate,
      end: workspace.input.endDate,
      registrations: {},
      details: {},
    },
  });
  const [file = null, coverage, confirmed, start, end, registrations = {}, details = {}] = useWatch({
    control: form.control,
    name: ["file", "coverage", "confirmed", "start", "end", "registrations", "details"],
  });
  const { setValue } = form;
  const [preview, setPreview] = useState<ImportSyncPreview | null>(null),
    [busy, setBusy] = useState(""),
    [error, setError] = useState(""),
    [notice, setNotice] = useState("");
  const [dateErrors, setDateErrors] = useState<{ start?: string; end?: string }>({});
  const [registrationRows, setRegistrationRows] = useState<RegistrationRows>([]);
  const [detailRows, setDetailRows] = useState<EmployeeDetailRows>([]);
  const [numericRegistration, setNumericRegistration] = useState(false);
  const checkedCorrections = useRef<RegistrationCorrections>([]);
  const checkedDetails = useRef<EmployeeDetails>([]);
  const registrationRef = useRef<HTMLElement>(null);
  const detailsRef = useRef<HTMLElement>(null);
  const reviewButton = useRef<HTMLButtonElement>(null);
  const errorRef = useRef<HTMLDivElement>(null),
    startRef = useRef<HTMLInputElement>(null),
    endRef = useRef<HTMLInputElement>(null),
    fileRef = useRef<HTMLInputElement>(null),
    previewRef = useRef<HTMLElement>(null);
  const active = useRef<AbortController | null>(null),
    alive = useRef(true);
  const previewFocus = useRef<{ context: string; signal: AbortSignal } | null>(null);
  const context = JSON.stringify([
    workspace.id,
    workspace.revision,
    workspace.status,
    workspace.input.branchCode,
    workspace.input.startDate,
    workspace.input.endDate,
    workspace.input.visibleMonth,
    permanentlyDisabled,
    pendingSave,
  ]);
  const latestContext = useRef(context);
  latestContext.current = context;
  const uncertain =
    "A gravação pode ter sido concluída. Recarregue o planejamento e confira a revisão antes de repetir. Cancelar a espera não desfaz uma gravação.";
  const invalidate = useCallback(() => {
    active.current?.abort();
    active.current = null;
    previewFocus.current = null;
    checkedCorrections.current = [];
    checkedDetails.current = [];
    setPreview(null);
    setValue("confirmed", false);
    setBusy("");
    setError("");
    setDateErrors({});
    setNotice("");
  }, [setValue]);
  const resetDetails = useCallback(() => {
    setDetailRows([]);
    setValue("details", {});
  }, [setValue]);
  const resetRegistrations = useCallback(() => {
    setRegistrationRows([]);
    setValue("registrations", {});
    setNumericRegistration(false);
    resetDetails();
  }, [resetDetails, setValue]);
  useLayoutEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      active.current?.abort();
    };
  }, []);
  useEffect(() => {
    void context;
    invalidate();
    resetRegistrations();
  }, [context, invalidate, resetRegistrations]);
  useEffect(() => {
    setValue("start", workspace.input.startDate);
    setValue("end", workspace.input.endDate);
    setValue("coverage", false);
  }, [workspace.input.startDate, workspace.input.endDate, setValue]);
  useEffect(() => {
    if (error) {
      errorRef.current?.focus();
      errorRef.current?.scrollIntoView({ block: "center" });
    }
  }, [error]);
  useLayoutEffect(() => {
    if (dateErrors.start) startRef.current?.focus();
    else if (dateErrors.end) endRef.current?.focus();
  }, [dateErrors]);
  useLayoutEffect(() => {
    const focus = previewFocus.current;
    if (!preview || busy || !focus) return;
    previewFocus.current = null;
    if (focus.context !== context || focus.signal.aborted || active.current) return;
    const field = preview.missingRegistrations?.some(row => !row.resolved)
      ? registrationRef.current?.querySelector<HTMLInputElement>("input[aria-invalid='true']")
      : preview.missingEmployeeDetails?.length
        ? detailsRef.current?.querySelector<HTMLElement>("[aria-invalid='true']")
        : undefined;
    const target = field ?? previewRef.current?.querySelector<HTMLElement>("[data-import-blockers]") ?? previewRef.current;
    target?.focus({ preventScroll: true });
    target?.scrollIntoView({ block: "center" });
  }, [preview, busy, context]);
  function updateDetails(registration: string, update: DetailFields) {
    invalidate();
    const current = form.getValues("details");
    setValue("details", { ...current, [registration]: { ...current[registration], ...update } });
  }
  function datesValid() {
    const errors = replacementDateErrors(start, end, workspace.input);
    setDateErrors(errors);
    if (errors.start || errors.end) return false;
    const parsed = importSyncCommandSchema.safeParse({
      action: "PREVIEW_REPLACE",
      purpose,
      workspaceId: workspace.id,
      expectedRevision: workspace.revision,
      startDate: start,
      endDate: end,
      completeScopeConfirmed: coverage,
    });
    if (!parsed.success) {
      setError("Recarregue o planejamento antes de conferir o arquivo.");
      return false;
    }
    return true;
  }
  async function execute(apply: boolean) {
    if (active.current || disabled || pendingSave) return;
    if (!file) {
      fileRef.current?.focus();
      return;
    }
    if (!isImportSyncFileSizeAllowed(file.size)) {
      setError(importReplacementFileSizeMessage);
      return;
    }
    if (!datesValid()) return;
    if (
      apply &&
      (!preview?.canApply ||
        preview.effect.noChanges ||
        preview.blockers.length ||
        preview.missingEmployeeDetails?.length ||
        preview.missingRegistrations?.some(row => !row.resolved) ||
        !confirmed ||
        !coverage)
    )
      return;
    const corrections = apply
      ? checkedCorrections.current
      : registrationRows.flatMap(({ line }) => {
          const registration = registrations[line]?.trim();
          return registration ? [{ line, registration }] : [];
        });
    const employeeDetails = apply
      ? checkedDetails.current
      : Object.entries(details)
          .map(([registration, fields]) => ({ registration, ...fields }))
          .filter(detail => detail.sex || detail.activeFrom);
    if (numericRegistration && corrections.some(({ registration }) => !/^\d+$/.test(registration))) {
      setError("Informe somente números na matrícula do relatório FPRE136 e confira novamente.");
      return;
    }
    const current = new AbortController(),
      snapshot = context,
      checked = preview;
    active.current = current;
    setBusy(apply ? "Salvando substituição…" : "Conferindo arquivo…");
    setError("");
    setNotice("");
    if (!apply) {
      checkedCorrections.current = [];
      checkedDetails.current = [];
      setPreview(null);
      setValue("confirmed", false);
    }
    try {
      const base = {
        purpose,
        workspaceId: workspace.id,
        expectedRevision: workspace.revision,
        startDate: start,
        endDate: end,
        completeScopeConfirmed: coverage,
        ...(corrections.length ? { registrationCorrections: corrections } : {}),
        ...(employeeDetails.length ? { employeeDetails } : {}),
      };
      const command =
        apply && checked
          ? {
              ...base,
              action: "APPLY_REPLACE" as const,
              completeScopeConfirmed: true as const,
              confirm: true as const,
              expectedImpactHash: checked.expectedImpactHash,
            }
          : { ...base, action: "PREVIEW_REPLACE" as const };
      const result = await replaceImport(file, command, current.signal);
      if (!alive.current || current.signal.aborted || active.current !== current || latestContext.current !== snapshot) return;
      if (!result) throw new Error(apply ? "Não foi possível confirmar a gravação." : "Não foi possível conferir o arquivo. Tente novamente.");
      if ("preview" in result) {
        previewFocus.current = { context: snapshot, signal: current.signal };
        checkedCorrections.current = corrections;
        checkedDetails.current = employeeDetails;
        setRegistrationRows(result.preview.missingRegistrations ?? []);
        const missing = result.preview.missingEmployeeDetails ?? [];
        setDetailRows(previous => [...previous, ...missing.filter(row => !previous.some(value => value.registration === row.registration))]);
        setNumericRegistration(result.preview.layout === "FPRE136");
        setPreview(result.preview);
      } else {
        checkedCorrections.current = [];
        checkedDetails.current = [];
        resetRegistrations();
        setPreview(null);
        setValue("confirmed", false);
        setNotice(`Substituição salva na revisão ${result.workspace.revision}. Confira a escala antes de gerar ou publicar.`);
      }
    } catch (cause) {
      if (alive.current && !current.signal.aborted && active.current === current && latestContext.current === snapshot) {
        setPreview(null);
        setValue("confirmed", false);
        setError(`${clientErrorMessage(cause, "Não foi possível confirmar a operação.")}${apply ? ` ${uncertain}` : " Nenhuma substituição foi solicitada."}`);
      }
    } finally {
      if (alive.current && active.current === current) {
        active.current = null;
        setBusy("");
      }
    }
  }
  const people = new Map(workspace.input.employees.map(p => [p.id, p.name]));
  const labelPerson = (id: string, registration: string) => `${registration || "Sem matrícula"} · ${people.get(id) ?? "Pessoa incluída pelo arquivo"}`;
  const { startDate, endDate, periodMode, visibleMonth } = workspace.input;
  const hasMonthEdges = !periodMode && visibleMonth && (!startDate.startsWith(visibleMonth) || !endDate.startsWith(visibleMonth));
  const canConfirm = Boolean(
    coverage &&
      preview?.canApply &&
      !preview.blockers.length &&
      !preview.missingEmployeeDetails?.length &&
      !preview.missingRegistrations?.some(row => !row.resolved),
  );
  const missingJourneys = preview?.missingJourneyCodes ?? [];
  const previewBlockers = missingJourneys.length ? preview?.blockers.filter(blocker => blocker.code !== "SOURCE_JOURNEY_CODE") : preview?.blockers;
  function cancelFile() {
    invalidate();
    resetRegistrations();
    setValue("coverage", false);
    setValue("file", null);
    if (fileRef.current) {
      fileRef.current.value = "";
      fileRef.current.focus();
    }
  }
  const reviewPeople = new Map([
    ...workspace.input.employees.map(p => [p.id, labelPerson(p.id, p.registration)] as const),
    ...(preview
      ? Object.values(preview.impact.people)
          .flat()
          .map(p => [p.id, `${p.registration} · ${p.name}`] as const)
      : []),
  ]);
  return (
    <details className={`${panelClass} ${local.root} ${importLayout.companyLayout}`} open={(employees && !workspace.input.employees.length) || undefined}>
      <summary className={disclosureStyles.disclosureTrigger}>Importar e substituir {title}</summary>
      <p>
        Filial {workspace.input.branchCode} · {workspace.input.branchName} · revisão {workspace.revision}. Planejamento completo: {dateLabel(startDate)} a{" "}
        {dateLabel(endDate)}
        {hasMonthEdges ? ", incluindo bordas de outros meses" : ""}.
      </p>
      <p className={textStyles.muted}>
        {employees
          ? "O arquivo completo define a equipe deste período. Os registros do arquivo substituem os dados correspondentes, colaboradores removidos manualmente podem voltar e quem não estiver no arquivo poderá sair. A revisão anterior fica no histórico. A equipe confirmada será usada nos próximos planejamentos aprovados desta filial."
          : "O arquivo completo substitui os afastamentos no intervalo escolhido. Dias antigos ausentes no arquivo serão retirados e ficarão sem atribuição; não será inventado trabalho ou folga. Não classifica férias e não importa dados médicos."}{" "}
        Outras filiais e outros planejamentos existentes não serão alterados.
      </p>
      {pendingSave && (
        <p role="status">
          Há alterações pendentes.{" "}
          <button type="button" className={buttonClass} disabled={disabled || Boolean(busy)} onClick={onSave}>
            Salvar alterações antes de conferir
          </button>
        </p>
      )}
      {disabled && <p className={textStyles.muted}>Conclua a operação, a proposta ou a recuperação pendente. Resolva conflitos antes de importar.</p>}
      <Field label={employees ? "Arquivo de equipe CSV ou XLSX" : "Arquivo de afastamentos CSV"}>
        {id => (
          <>
            <input
              ref={fileRef}
              id={id}
              className={`${controlClass} ${importLayout.nativeFile}`}
              type="file"
              accept={employees ? ".csv,.xlsx" : ".csv"}
              disabled={disabled || Boolean(busy)}
              onChange={event => {
                invalidate();
                resetRegistrations();
                setValue("coverage", false);
                setValue("file", event.target.files?.[0] ?? null);
              }}
            />
            {file && (
              <p className={importLayout.selectedFileName} aria-hidden="true">
                Selecionado: <bdi>{file.name}</bdi>
              </p>
            )}
          </>
        )}
      </Field>
      {employees ? (
        <p>
          Será conferida a equipe de todo o intervalo acima.{hasMonthEdges ? " Relatório apenas do mês visível não autoriza excluir pessoas das bordas." : ""}
        </p>
      ) : (
        <div className={layoutStyles.formGrid}>
          <Field label="Substituir afastamentos a partir de" error={dateErrors.start}>
            {id => (
              <input
                ref={startRef}
                id={id}
                className={controlClass}
                type="date"
                min={workspace.input.startDate}
                max={workspace.input.endDate}
                value={start}
                disabled={disabled || Boolean(busy)}
                onChange={event => {
                  invalidate();
                  setValue("coverage", false);
                  setValue("start", event.target.value);
                }}
              />
            )}
          </Field>
          <Field label="Substituir afastamentos até" error={dateErrors.end}>
            {id => (
              <input
                ref={endRef}
                id={id}
                className={controlClass}
                type="date"
                min={workspace.input.startDate}
                max={workspace.input.endDate}
                value={end}
                disabled={disabled || Boolean(busy)}
                onChange={event => {
                  invalidate();
                  setValue("coverage", false);
                  setValue("end", event.target.value);
                }}
              />
            )}
          </Field>
        </div>
      )}
      <label className={formStyles.check}>
        <input
          className={formStyles.checkInput}
          type="checkbox"
          checked={coverage}
          disabled={disabled || Boolean(busy)}
          onChange={event => {
            invalidate();
            setValue("coverage", event.target.checked);
          }}
        />
        Declaro que o arquivo cobre integralmente{" "}
        {employees ? "a equipe desta filial em todo o planejamento" : "os afastamentos desta filial no intervalo escolhido"}. Vou conferir todas as remoções.
      </label>
      <p className={textStyles.muted}>
        Esta declaração não comprova o arquivo automaticamente e não libera arquivo identificado como parcial, vazio, inválido ou ambíguo.
      </p>
      {employees &&
        registrationRows.length > 0 &&
        renderRegistrationCorrections({
          registrationRef,
          registrationRows,
          registrations,
          preview,
          numericRegistration,
          disabled,
          pendingSave,
          busy,
          onRegistrationChange: (line, registration) => {
            invalidate();
            resetDetails();
            setValue("registrations", { ...form.getValues("registrations"), [line]: registration });
          },
        })}
      {employees &&
        detailRows.length > 0 &&
        renderPendingEmployeeDetails({ detailsRef, detailRows, details, canConfirm, preview, disabled, pendingSave, busy, updateDetails })}
      <button
        ref={reviewButton}
        type="button"
        className={buttonClass}
        disabled={disabled || pendingSave || Boolean(busy) || !file}
        onClick={() => void execute(false)}
      >
        {missingJourneys.length ? "Conferir arquivo novamente" : detailRows.length ? "Conferir dados preenchidos" : `Conferir substituição de ${title}`}
      </button>
      {busy && (
        <p role="status">
          {busy}{" "}
          <button
            type="button"
            className={buttonClass}
            onClick={() => {
              const applying = busy.startsWith("Salvando");
              invalidate();
              setError(applying ? uncertain : "Espera cancelada. Confira novamente quando desejar continuar.");
            }}
          >
            Cancelar espera da importação
          </button>
        </p>
      )}
      {error && (
        <div ref={errorRef} tabIndex={-1} role="alert" className={feedbackStyles.feedbackFocus}>
          <p>{error}</p>
        </div>
      )}
      {notice && <p role="status">{notice}</p>}
      {preview &&
        renderReplacementPreview({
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
          onConfirmedChange: value => setValue("confirmed", value),
          onApply: () => void execute(true),
        })}
    </details>
  );
}
