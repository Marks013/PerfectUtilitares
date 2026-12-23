"use client";

import { useMutation } from "@tanstack/react-query";
import { useEffect, useId, useRef, useState } from "react";
import { useForm, useWatch } from "react-hook-form";
import { canonicalBranchCode } from "@/lib/escalas/branch-code";
import { absencePropagationNotice } from "../absences/absence-propagation-notice";
import { canDisplayEscalaAction, isEscalaAdministrator, useEscalaClientAccess } from "../access-context";
import { buttonClass, Check, controlClass, Field, primaryClass } from "../controls";
import styles from "../escalas.module.css";
import { Fpre136MissingJourneys } from "../roster/fpre136-missing-journeys";
import importLayout from "../imports/import-layout.module.css";
import { ImportDiagnostics } from "../imports/import-diagnostics";
import {
  applyWorkforceImport,
  previewWorkforceImport,
  WorkforceImportFeedbackError,
  WorkforceRequestFeedbackError,
  type WorkforceImportPreview,
  type WorkforceImportPurpose,
  type WorkforceEmployeeDetails,
  type WorkforceRegistrationCorrection,
} from "./workforce-panel-client";
import { NewPerson } from "../team/new-person";
import { PersonDrawer, type PersonTab } from "../team/person-drawer";
import { matchesTeamText, TeamFilters, teamSectors } from "../team/team-filters";
import { TeamTable } from "../team/team-table";
import { baseRows, matchesTeamFilter, type TeamFilter, type TeamRow } from "../team/team-table-model";
import { useBranchWorkforce } from "./use-branch-workforce";
import { WorkforceNewBranchShift } from "./workforce-shifts";
import { type BaseTeam, WorkforceRecord } from "./workforce-record";
import { EmployeeSexOptions, parseSex } from "./workforce-person-forms";

type PanelProps = {
  branchCode: string;
  refreshKey?: number;
  canAddBranchShifts?: boolean;
  onChanged?: () => void | Promise<void>;
} & Pick<BaseTeam, "onTrainingStatus" | "trainingWritePending">;
type ImportReview = {
  sequence: number;
  file: File;
  purpose: WorkforceImportPurpose;
  corrections: WorkforceRegistrationCorrection[];
  employeeDetails: WorkforceEmployeeDetails[];
  sourceCompanyCode?: string;
  preview: WorkforceImportPreview;
};
export function EscalaWorkforcePanel(props: PanelProps) {
  const access = useEscalaClientAccess();
  const branchCode = canonicalBranchCode(props.branchCode);
  const canEditPeople = canDisplayEscalaAction(access, "employee.manage", branchCode);
  const canChangeShift = canEditPeople && canDisplayEscalaAction(access, "shift.manage", branchCode);
  const canAddBranchShifts = Boolean(props.canAddBranchShifts && isEscalaAdministrator(access));
  const canEditSex = isEscalaAdministrator(access) && canDisplayEscalaAction(access, "settings.manage", branchCode);
  return branchCode ? (
    <BranchWorkforcePanel
      key={`${branchCode}:${canChangeShift}:${canAddBranchShifts}:${canEditSex}`}
      {...props}
      branchCode={branchCode}
      canEditPeople={canEditPeople}
      canChangeShift={canChangeShift}
      canAddBranchShifts={canAddBranchShifts}
      canEditSex={canEditSex}
    />
  ) : null;
}

/** A Base Global de uma filial sem planejamento aberto: a mesma lista e a mesma ficha lateral da equipe. */
function BranchWorkforcePanel({
  branchCode,
  refreshKey,
  onChanged,
  canEditPeople,
  canChangeShift,
  canAddBranchShifts,
  canEditSex,
  onTrainingStatus,
  trainingWritePending,
}: PanelProps & { canEditPeople: boolean; canChangeShift: boolean; canEditSex: boolean }) {
  const workforce = useBranchWorkforce(branchCode, { refreshKey, onChanged, canChangeShift, canAddBranchShifts });
  const { snapshot, loading, busy, error, notice, setNotice, refresh } = workforce;
  const base: BaseTeam = {
    ...workforce,
    branchCode,
    canChangeShift,
    canAddShifts: Boolean(canAddBranchShifts),
    canEditSex,
    onTrainingStatus,
    trainingWritePending,
  };
  const [open, setOpen] = useState<{ registration: string; tab: PersonTab } | null>(null);
  const [search, setSearch] = useState("");
  const [sector, setSector] = useState("");
  const [filter, setFilter] = useState<TeamFilter>("all");
  const searchInput = useRef<HTMLInputElement>(null);
  const errorRef = useRef<HTMLParagraphElement>(null);
  const titleId = useId();

  useEffect(() => {
    if (error) errorRef.current?.focus();
  }, [error]);

  const today = new Date().toLocaleDateString("sv-SE", { timeZone: "America/Sao_Paulo" });
  const rows = snapshot ? baseRows(snapshot, snapshot.catalogs.find(item => item.branchCode === branchCode)?.shifts ?? [], today) : [];
  const found = rows.filter(row => matchesTeamText(row, search) && (!sector || row.sector === sector));
  const shown = found.filter(row => matchesTeamFilter(row, filter));
  const current = open ? rows.find(row => row.registration === open.registration) : undefined;
  const openDrawer = (registration: string, tab: PersonTab) => {
    setNotice("");
    setOpen({ registration, tab });
  };

  function actions({ name, registration, dismissed }: TeamRow) {
    const button = (label: string, tab: PersonTab) => (
      <button type="button" className={buttonClass} aria-haspopup="dialog" aria-label={`${label} ${name}`} onClick={() => openDrawer(registration, tab)}>
        {label}
      </button>
    );
    if (dismissed || !canEditPeople) return button("Ver ficha", "record");
    return (
      <>
        {button("Editar", "record")}
        {button("Horário", "clock")}
        {button("Afastar", "absences")}
        {button("Demitir", "dismissal")}
      </>
    );
  }

  const tab = (id: "record" | "clock" | "absences" | "dismissal", label: string) => ({
    id,
    label,
    content: () => open && <WorkforceRecord base={base} registration={open.registration} section={id} />,
  });

  return (
    <section className={styles.stackSmall} aria-busy={busy || loading} aria-labelledby={titleId}>
      <h3 id={titleId} className={styles.sectionTitle}>
        Base de pessoal · filial {branchCode}
      </h3>
      <p className={styles.muted}>
        Colaboradores e afastamentos da filial são usados nos rascunhos em todos os meses. Alterações não modificam publicações anteriores.
      </p>
      {snapshot && (
        <p className={styles.statusTag}>
          {snapshot.revision ? `Revisão ${snapshot.revision} · ${snapshot.people.length} colaborador(es)` : "Base ainda não inicializada"}
        </p>
      )}
      {(busy || loading) && <p role="status">{busy ? "Processando alteração na base de pessoal…" : "Carregando a base de pessoal…"}</p>}
      {error && (
        <p ref={errorRef} tabIndex={-1} role="alert" className={styles.errorText}>
          {error}
        </p>
      )}
      {notice && (
        <p role="status" className={styles.muted}>
          {notice}
        </p>
      )}
      <div className={styles.actions}>
        {canEditPeople && <NewPerson base={base} onCreated={registration => openDrawer(registration, "record")} />}
        <button type="button" className={buttonClass} disabled={loading || busy} onClick={() => void refresh()}>
          Atualizar base da filial
        </button>
      </div>
      {canAddBranchShifts && snapshot && snapshot.revision > 0 && snapshot.catalogs.some(item => item.branchCode === branchCode) && (
        <WorkforceNewBranchShift disabled={workforce.disabled} mutate={workforce.mutate} />
      )}
      {snapshot && (
        <>
          <TeamFilters
            search={search}
            onSearch={setSearch}
            searchRef={searchInput}
            sector={sector}
            onSector={setSector}
            sectors={teamSectors(rows)}
            found={found}
            filters={["all", "away", "dismissed"]}
            filter={filter}
            onFilter={setFilter}
          />
          {shown.length ? (
            <TeamTable rows={shown} actions={actions} />
          ) : (
            <p role="status" className={styles.muted}>
              {rows.length ? "Nenhum colaborador corresponde à busca. Tente parte do nome ou a matrícula." : "Nenhum colaborador cadastrado."}
            </p>
          )}
        </>
      )}
      {open && current && (
        <PersonDrawer
          key={open.registration}
          title={current.name}
          subtitle={`${current.registration} · ${current.sector} · ${current.role}`}
          tabs={[tab("record", "Cadastro"), tab("clock", "Horário"), tab("absences", "Afastamentos"), tab("dismissal", "Vínculo")]}
          active={open.tab}
          onTab={next => setOpen(value => value && { ...value, tab: next })}
          onClose={() => setOpen(null)}
        />
      )}
    </section>
  );
}

type CompanyImportProps = {
  purpose: WorkforceImportPurpose;
  onBusyChange?: (busy: boolean) => void;
};

export function EscalaCompanyImports(props: CompanyImportProps) {
  const access = useEscalaClientAccess();
  return isEscalaAdministrator(access) && canDisplayEscalaAction(access, "import.manage") ? <CompanyImportForm {...props} /> : null;
}

const reportHint: Record<WorkforceImportPurpose, string> = {
  EMPLOYEES: "Relatório FPRE136 em CSV, até 512 KB.",
  ABSENCES: "FPHI105 em CSV, até 512 KB. Inclua as filiais no mesmo arquivo, mantendo o código oficial da empresa vinculada.",
  DEMOGRAPHICS: "FPRE129 em CSV, até 512 KB. Atualiza o sexo cadastral de colaboradores encontrados na mesma filial.",
};
const employeeDetailsKey = ({ branchCode, registration }: Pick<WorkforceEmployeeDetails, "branchCode" | "registration">) =>
  JSON.stringify([branchCode, registration]);

type ImportFields = {
  file: File | undefined;
  typedCompanyCode: string;
  corrections: Record<number, string>;
  employeeDetails: Record<string, WorkforceEmployeeDetails>;
  confirmed: boolean;
  confirmedRemovals: boolean;
  dismissalDays: Record<string, string>;
};
const emptyImport: ImportFields = {
  file: undefined,
  typedCompanyCode: "",
  corrections: {},
  employeeDetails: {},
  confirmed: false,
  confirmedRemovals: false,
  dismissalDays: {},
};
type ImportRequest = { label: string; fallback: string; operation: () => Promise<unknown> };

function CompanyImportForm({ purpose, onBusyChange }: CompanyImportProps) {
  const { control, setValue, getValues, handleSubmit } = useForm<ImportFields>({ defaultValues: emptyImport });
  const [file, typedCompanyCode, corrections, employeeDetails, confirmed, confirmedRemovals, dismissalDays] = useWatch({
    control,
    name: ["file", "typedCompanyCode", "corrections", "employeeDetails", "confirmed", "confirmedRemovals", "dismissalDays"],
  });
  const [review, setReview] = useState<ImportReview>();
  const [detailRows, setDetailRows] = useState<NonNullable<WorkforceImportPreview["missingEmployeeDetails"]>>([]);
  const [needsReview, setNeedsReview] = useState(false);
  const [notice, setNotice] = useState("");
  const request = useMutation<unknown, Error, ImportRequest>({
    gcTime: 0,
    mutationFn: async ({ operation, fallback }) => {
      try {
        return await operation();
      } catch (cause) {
        throw cause instanceof WorkforceRequestFeedbackError ? cause : new Error(fallback);
      }
    },
  });
  const sending = useRef(false);
  const lifetime = useRef<AbortController | null>(null);
  const errorRef = useRef<HTMLDivElement>(null);
  const previewRef = useRef<HTMLDivElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const reviewButton = useRef<HTMLButtonElement>(null);
  const reviewSequence = useRef(0);
  const busy = request.isPending ? request.variables.label : "";
  const error = request.error;
  const disabled = Boolean(busy);
  useEffect(
    () => () => {
      lifetime.current?.abort();
      lifetime.current = null;
    },
    [],
  );
  useEffect(() => {
    onBusyChange?.(disabled);
  }, [disabled, onBusyChange]);
  useEffect(() => {
    if (error) (errorRef.current?.querySelector<HTMLElement>("[data-import-blockers]") ?? errorRef.current)?.focus();
  }, [error]);
  const run = async <T,>(label: string, fallback: string, operation: (signal: AbortSignal) => Promise<T>): Promise<T | undefined> => {
    if (sending.current) return undefined;
    lifetime.current ??= new AbortController();
    const { signal } = lifetime.current;
    sending.current = true;
    setNotice("");
    try {
      const result = await request.mutateAsync({ label, fallback, operation: () => operation(signal) });
      return signal.aborted ? undefined : (result as T);
    } catch {
      return undefined; // The refusal stays in the mutation, shown above the form.
    } finally {
      sending.current = false;
    }
  };
  const submitted = Object.entries(corrections).flatMap(([line, registration]) =>
    registration.trim() ? [{ line: Number(line), registration: registration.trim() }] : [],
  );
  const submittedDetails = Object.values(employeeDetails).filter(detail => detail.sex || detail.activeFrom);
  const sourceCompanyCode = purpose === "EMPLOYEES" ? typedCompanyCode.trim() || undefined : undefined;
  const matchedReview =
    review?.file === file &&
    review?.purpose === purpose &&
    review.sourceCompanyCode === sourceCompanyCode &&
    JSON.stringify(review.corrections) === JSON.stringify(submitted)
      ? review
      : undefined;
  const currentReview =
    !needsReview && matchedReview && JSON.stringify(matchedReview.employeeDetails) === JSON.stringify(submittedDetails) ? matchedReview : undefined;
  const missingDetails = matchedReview?.preview.missingEmployeeDetails ?? [];
  const missingJourneyCodes = matchedReview?.preview.missingJourneyCodes ?? [];
  const detailsForReview = matchedReview ? detailRows : [];
  const ignoredAttendanceRows = review?.purpose === "ABSENCES" ? (review.preview.ignoredAttendanceRows ?? 0) : 0;
  const unknownRows = review?.purpose === "ABSENCES" ? (review.preview.unknownRegistrationRows ?? []) : [];
  const ignoredRowCount = review?.purpose === "ABSENCES" ? (review.preview.ignoredRowCount ?? 0) : 0;
  const ignoredRows = review?.purpose === "ABSENCES" ? (review.preview.ignoredRows ?? []) : [];
  const demographicsWithoutMatch = review?.purpose === "DEMOGRAPHICS" && review.preview.matchedCount === 0;
  const requiresRemovals = Boolean(currentReview?.preview.requiresRemovalConfirmation);
  const hasRemovalImpact = !requiresRemovals || Boolean(currentReview?.preview.impactByBranch?.length);
  const missingRegistrations = Boolean(currentReview?.preview.missingRegistrations?.some(row => !row.resolved));
  const canApply = Boolean(
    currentReview?.preview.canApply &&
      currentReview.preview.changed &&
      hasRemovalImpact &&
      !missingDetails.length &&
      !missingRegistrations &&
      !missingJourneyCodes.length,
  );
  useEffect(() => {
    if (review) (previewRef.current?.querySelector<HTMLElement>("[aria-invalid='true'], [data-import-blockers]") ?? previewRef.current)?.focus();
  }, [review]);

  function resetConfirmations() {
    setValue("confirmed", false);
    setValue("confirmedRemovals", false);
    setValue("dismissalDays", {});
  }
  function resetDetails() {
    setValue("employeeDetails", {});
    setDetailRows([]);
  }
  function reset() {
    setReview(undefined);
    setValue("corrections", {});
    resetDetails();
    resetConfirmations();
    setNeedsReview(false);
    request.reset();
    setNotice("");
  }
  function cancelPreview() {
    if (fileInput.current) {
      fileInput.current.value = "";
      fileInput.current.focus();
    }
    setValue("file", undefined);
    reset();
  }
  function updateDetails(row: Pick<WorkforceEmployeeDetails, "branchCode" | "registration">, change: Pick<WorkforceEmployeeDetails, "activeFrom" | "sex">) {
    const { branchCode, registration } = row;
    const key = employeeDetailsKey(row);
    const previous = getValues("employeeDetails");
    setValue("employeeDetails", { ...previous, [key]: { ...(previous[key] ?? { branchCode, registration }), ...change } });
    resetConfirmations();
  }

  async function preview() {
    if (disabled || !file) return;
    resetConfirmations();
    setNeedsReview(true);
    const result = await run(
      "Conferindo arquivo da empresa…",
      "Não foi possível conferir o arquivo. Tente novamente. Nenhuma alteração foi solicitada.",
      signal => previewWorkforceImport(file, purpose, submitted, signal, { sourceCompanyCode, employeeDetails: submittedDetails }),
    );
    if (result) {
      reviewSequence.current += 1;
      setReview({
        sequence: reviewSequence.current,
        file,
        purpose,
        corrections: submitted,
        employeeDetails: submittedDetails,
        sourceCompanyCode,
        preview: result,
      });
      setDetailRows(previous => {
        const known = new Set(previous.map(employeeDetailsKey));
        return [...previous, ...(result.missingEmployeeDetails ?? []).filter(row => !known.has(employeeDetailsKey(row)))];
      });
      setNeedsReview(false);
    }
  }

  async function apply() {
    if (disabled || !confirmed || !canApply || !currentReview || (requiresRemovals && !confirmedRemovals)) return;
    const { file, purpose, corrections, preview, sourceCompanyCode, employeeDetails } = currentReview;
    const chosenDismissalDays = dismissalDays;
    resetConfirmations();
    setReview(undefined);
    const result = await run(
      "Aplicando importação da empresa…",
      "Não foi possível confirmar se a importação foi salva. Atualize a base para conferir antes de tentar novamente.",
      signal =>
        applyWorkforceImport(file, purpose, corrections, preview, signal, {
          sourceCompanyCode,
          employeeDetails,
          confirmRemovals: confirmedRemovals,
          dismissals: Object.entries(chosenDismissalDays).map(([registration, lastDay]) => ({ registration, lastDay })),
        }),
    );
    if (!result) return;
    resetDetails();
    setNotice(
      result.changed
        ? `Base de pessoal atualizada. Revisão ${result.revision}.${absencePropagationNotice(result.drafts)}`
        : "Nenhuma alteração na base de pessoal.",
    );
  }

  return (
    <div className={`${styles.stackSmall} ${importLayout.companyLayout}`} aria-busy={disabled}>
      <p className={styles.muted}>
        Envie um relatório da empresa vinculada, com uma ou várias filiais. Confira as filiais na prévia antes de confirmar. Escalas publicadas permanecem
        intactas. Para importar horários e folgas do Excel, abra o rascunho correspondente.
      </p>
      {busy && <p role="status">{busy}</p>}
      {error && (
        <div ref={errorRef} tabIndex={-1} className={styles.feedbackFocus}>
          {error instanceof WorkforceImportFeedbackError ? (
            <ImportDiagnostics diagnostics={error.issues} blocking />
          ) : (
            <p role="alert" className={styles.errorText}>
              {error.message}
            </p>
          )}
        </div>
      )}
      {notice && (
        <p role="status" className={styles.muted}>
          {notice}
        </p>
      )}
      <form className={styles.stackSmall} onSubmit={handleSubmit(preview)}>
        <div className={`${styles.formGrid} ${importLayout.companyFields}`}>
          <Field label="Arquivo da base de pessoal" hint={reportHint[purpose]}>
            {(id, a11y) => (
              <>
                <input
                  ref={fileInput}
                  id={id}
                  {...a11y}
                  type="file"
                  className={`${controlClass} ${importLayout.nativeFile}`}
                  accept=".csv"
                  required
                  disabled={disabled}
                  onChange={event => {
                    setValue("file", event.target.files?.[0]);
                    reset();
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
          {purpose === "EMPLOYEES" && (
            <Field
              label="Código da empresa na origem"
              hint="Informe o código na primeira importação, incluindo os zeros à esquerda. Se a empresa já estiver vinculada, deixe em branco."
            >
              {id => (
                <input
                  id={id}
                  className={controlClass}
                  inputMode="numeric"
                  pattern="[0-9]{1,60}"
                  maxLength={60}
                  value={typedCompanyCode}
                  disabled={disabled}
                  onChange={event => {
                    setValue("typedCompanyCode", event.target.value);
                    resetDetails();
                    resetConfirmations();
                    setNeedsReview(true);
                    request.reset();
                  }}
                />
              )}
            </Field>
          )}
        </div>
        {review && (
          <div ref={previewRef} tabIndex={-1} className={styles.feedback}>
            <h3 className={styles.sectionTitle}>Prévia da importação</h3>
            <p>
              Revisão {review.preview.revision} · {review.preview.rowCount} {review.preview.rowCount === 1 ? "registro" : "registros"}
              {review.preview.openRowCount !== undefined ? ` · ${review.preview.openRowCount} sem retorno` : ""}.
            </p>
            {missingJourneyCodes.length > 0 && (
              <Fpre136MissingJourneys
                key={review.sequence}
                missing={missingJourneyCodes}
                creatable={matchedReview?.preview.creatableJourneyCodes ?? []}
                disabled={disabled}
                onCancel={cancelPreview}
                reviewButton={reviewButton}
              />
            )}
            {demographicsWithoutMatch && (
              <ImportDiagnostics
                blocking
                diagnostics={[
                  {
                    message:
                      "Nenhuma matrícula do relatório foi encontrada na mesma filial. Confira as filiais e matrículas na base de pessoal e exporte o FPRE129 novamente.",
                  },
                ]}
              />
            )}
            <ImportDiagnostics
              diagnostics={[
                ...(unknownRows.length
                  ? [
                      {
                        message: `${unknownRows.length} ${unknownRows.length === 1 ? "linha ficou" : "linhas ficaram"} fora da importação porque a matrícula não está na Base Global: ${unknownRows
                          .slice(0, 20)
                          .map(row => `linha ${row.line} (matrícula ${row.registration})`)
                          .join(
                            ", ",
                          )}${unknownRows.length > 20 ? "…" : ""}. Cadastre a pessoa e importe o arquivo de novo se esses afastamentos forem necessários.`,
                      },
                    ]
                  : []),
                ...(ignoredRowCount
                  ? [
                      {
                        message: `${ignoredRowCount} ${ignoredRowCount === 1 ? "linha ficou" : "linhas ficaram"} fora da importação por problema no arquivo: ${ignoredRows
                          .slice(0, 10)
                          .map(row => `linha ${row.line} (${row.message})`)
                          .join(
                            "; ",
                          )}${ignoredRowCount > 10 ? "…" : ""}. As demais linhas serão aplicadas. Corrija o arquivo e importe de novo se esses afastamentos forem necessários.`,
                      },
                    ]
                  : []),
                ...(ignoredAttendanceRows
                  ? [
                      {
                        message: `${ignoredAttendanceRows} ${ignoredAttendanceRows === 1 ? "apontamento de falta ficou" : "apontamentos de falta ficaram"} fora da importação. O relatório não indica afastamento de dia inteiro nessas linhas.`,
                      },
                    ]
                  : []),
                ...(review.purpose === "DEMOGRAPHICS" && !demographicsWithoutMatch && review.preview.unmatchedCount
                  ? [
                      {
                        message: `${review.preview.unmatchedCount} ${review.preview.unmatchedCount === 1 ? "registro não encontrou" : "registros não encontraram"} matrícula na mesma filial. Confira o cadastro se esperava atualizar essas pessoas.`,
                      },
                    ]
                  : []),
              ]}
            />
            {review.preview.branchCodes?.length ? <p>Filiais no arquivo: {review.preview.branchCodes.join(", ")}.</p> : null}
            {review.purpose === "DEMOGRAPHICS" && review.preview.matchedCount !== undefined && (
              <p>
                {review.preview.matchedCount} encontrados na base · {review.preview.updatedCount ?? 0} a atualizar · {review.preview.unmatchedCount ?? 0} sem
                correspondência.
              </p>
            )}
            {review.preview.recordsByBranch?.length ? (
              <ul aria-label="Registros de afastamento por filial" className={styles.stackSmall}>
                {review.preview.recordsByBranch.map(impact => (
                  <li key={impact.branchCode}>
                    <strong>Filial {impact.branchCode}</strong>: {impact.rowCount} {impact.rowCount === 1 ? "registro" : "registros"}, {impact.openRowCount} sem
                    retorno.
                  </li>
                ))}
              </ul>
            ) : null}
            {review.preview.impactByBranch?.length ? (
              <ul aria-label="Impacto por filial" className={styles.stackSmall}>
                {review.preview.impactByBranch.map(impact => (
                  <li key={impact.branchCode}>
                    <strong>Filial {impact.branchCode}</strong>: {impact.added} inclusões, {impact.removed} saídas da lista, {impact.transferredIn}{" "}
                    transferências recebidas, {impact.transferredOut} transferências enviadas, {impact.replacedAbsences} afastamentos substituídos.
                  </li>
                ))}
              </ul>
            ) : null}
            {review.preview.missingRegistrations?.length ? (
              <div className={styles.formGrid}>
                {review.preview.missingRegistrations.map(row => (
                  <Field
                    key={row.line}
                    label={`Matrícula da linha ${row.line}${row.name ? ` · ${row.name}` : ""}`}
                    hint={row.branchCode ? `Filial ${row.branchCode}.` : undefined}
                    error={!row.resolved && !corrections[row.line]?.trim() ? "Informe a matrícula oficial, incluindo os zeros à esquerda." : undefined}
                  >
                    {(id, a11y) => (
                      <input
                        {...a11y}
                        id={id}
                        className={controlClass}
                        inputMode="numeric"
                        pattern="[0-9]{1,60}"
                        maxLength={60}
                        value={corrections[row.line] ?? ""}
                        disabled={disabled}
                        onChange={event => {
                          const registration = event.target.value;
                          setValue("corrections", { ...getValues("corrections"), [row.line]: registration });
                          resetDetails();
                          resetConfirmations();
                        }}
                      />
                    )}
                  </Field>
                ))}
              </div>
            ) : null}
            {detailsForReview.length > 0 && (
              <div className={styles.stackSmall}>
                <h4 className={styles.sectionTitle}>{canApply ? "Dados cadastrais conferidos" : "Dados cadastrais pendentes"}</h4>
                <p className={styles.muted}>
                  {canApply
                    ? "Se alterar um campo, confira os dados novamente antes de importar."
                    : "Preencha apenas os campos solicitados e confira os dados antes de confirmar a importação."}
                </p>
                {detailsForReview.map(row => {
                  const key = employeeDetailsKey(row);
                  const detail = employeeDetails[key];
                  return (
                    <fieldset key={key} className={`${styles.formGrid} ${importLayout.employeeFields}`} disabled={disabled}>
                      <legend>
                        {row.name} · Filial {row.branchCode} · Matrícula {row.registration}
                      </legend>
                      {row.needsSex && (
                        <Field label="Sexo cadastral" error={!detail?.sex ? "Informe o sexo cadastral registrado no RH." : undefined}>
                          {(id, a11y) => (
                            <select
                              {...a11y}
                              id={id}
                              className={controlClass}
                              required
                              value={detail?.sex ?? ""}
                              onChange={event => updateDetails(row, { sex: parseSex(event.target.value) })}
                            >
                              <EmployeeSexOptions />
                            </select>
                          )}
                        </Field>
                      )}
                      {row.needsAdmission && (
                        <Field label="Data de admissão" error={!detail?.activeFrom ? "Informe a data de admissão registrada no RH." : undefined}>
                          {(id, a11y) => (
                            <input
                              {...a11y}
                              id={id}
                              className={controlClass}
                              type="date"
                              min="1900-01-01"
                              max="2099-12-31"
                              required
                              value={detail?.activeFrom ?? ""}
                              onChange={event => updateDetails(row, { activeFrom: event.target.value || undefined })}
                            />
                          )}
                        </Field>
                      )}
                    </fieldset>
                  );
                })}
              </div>
            )}
            {!currentReview && <p role="status">Os dados mudaram. Clique em Conferir arquivo para atualizar a prévia.</p>}
            {currentReview && missingRegistrations && (
              <p role="status">Preencha as matrículas oficiais nas linhas indicadas, incluindo os zeros à esquerda, e confira novamente.</p>
            )}
            {currentReview &&
              !review.preview.changed &&
              !demographicsWithoutMatch &&
              !missingDetails.length &&
              !missingRegistrations &&
              !missingJourneyCodes.length && <p>Nenhuma alteração encontrada.</p>}
            {!hasRemovalImpact && <p role="alert">Não foi possível listar quem sairia da equipe em cada filial. Confira novamente antes de confirmar.</p>}
          </div>
        )}
        <div className={styles.actions}>
          <button ref={reviewButton} type="submit" className={buttonClass} disabled={disabled || !file}>
            {missingJourneyCodes.length
              ? "Conferir arquivo novamente"
              : detailsForReview.length
                ? "Conferir dados preenchidos"
                : purpose === "EMPLOYEES"
                  ? "Conferir todas as filiais do arquivo"
                  : "Conferir arquivo"}
          </button>
        </div>
      </form>
      {canApply && (
        <div className={styles.stackSmall}>
          <Check
            label="Conferi a prévia e confirmo as mudanças na base de pessoal."
            checked={confirmed}
            onChange={value => setValue("confirmed", value)}
            disabled={disabled}
          />
          {Boolean(currentReview?.preview.roleSectorChanges?.length) && (
            <div className={styles.stackSmall}>
              <p>Mudaram de cargo ou setor (valem a partir desta importação):</p>
              <ul>
                {currentReview?.preview.roleSectorChanges?.map(change => (
                  <li key={`${change.branchCode}:${change.registration}`}>
                    {change.registration} - {change.name} (filial {change.branchCode}): {change.before.sector || "sem setor"} /{" "}
                    {change.before.role || "sem cargo"} → {change.after.sector} / {change.after.role}
                  </li>
                ))}
              </ul>
            </div>
          )}
          {Boolean(currentReview?.preview.partialFileBranches?.length) && (
            <p role="alert">
              Atenção: o arquivo parece trazer só parte {currentReview?.preview.partialFileBranches?.length === 1 ? "da filial" : "das filiais"}{" "}
              {currentReview?.preview.partialFileBranches
                ?.map(branch => `${branch.branchCode} (${branch.removed} de ${branch.listedBefore} pessoas ficariam de fora)`)
                .join("; ")}
              . Confira se o FPRE136 foi exportado com todos os setores antes de confirmar as saídas.
            </p>
          )}
          {requiresRemovals && Boolean(currentReview?.preview.removedPeople?.length) && (
            <div className={styles.stackSmall}>
              <p>
                Estas pessoas não estão no arquivo novo. Elas serão desligadas e saem das próximas escalas; o histórico é mantido. Ajuste o último dia de cada
                uma, se precisar.
              </p>
              <ul>
                {currentReview?.preview.removedPeople?.map(person => (
                  <li key={`${person.branchCode}:${person.registration}`}>
                    <label>
                      {person.registration} - {person.name} (filial {person.branchCode}) · último dia{" "}
                      <input
                        type="date"
                        name="dismissal-last-day"
                        min={person.activeFrom}
                        disabled={disabled}
                        value={dismissalDays[person.registration] ?? person.suggestedLastDay}
                        onChange={event => setValue("dismissalDays", { ...getValues("dismissalDays"), [person.registration]: event.target.value })}
                      />
                    </label>
                  </li>
                ))}
              </ul>
            </div>
          )}
          {requiresRemovals && (
            <Check
              label="Confirmo também as saídas da equipe indicadas por filial."
              checked={confirmedRemovals}
              onChange={value => setValue("confirmedRemovals", value)}
              disabled={disabled}
            />
          )}
          <div className={styles.actions}>
            <button
              type="button"
              className={primaryClass}
              disabled={disabled || !confirmed || (requiresRemovals && !confirmedRemovals)}
              onClick={() => void apply()}
            >
              {purpose === "EMPLOYEES" ? "Importar todas as filiais do arquivo" : "Confirmar importação"}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
