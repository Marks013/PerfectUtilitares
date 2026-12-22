"use client";

import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { canonicalBranchCode } from "@/lib/escalas/branch-code";
import { absencePropagationNotice } from "./absence-propagation-notice";
import { canDisplayEscalaAction, isEscalaAdministrator, useEscalaClientAccess } from "./access-context";
import { buttonClass, Check, controlClass, Field, panelClass, primaryClass } from "./controls";
import styles from "./escalas.module.css";
import { Fpre136MissingJourneys } from "./fpre136-missing-journeys";
import importLayout from "./import-layout.module.css";
import { ImportDiagnostics } from "./import-diagnostics";
import {
  applyWorkforceImport, previewWorkforceImport, WorkforceImportFeedbackError, WorkforceRequestFeedbackError,
  type WorkforceAbsence, type WorkforceImportPreview, type WorkforceImportPurpose,
  type WorkforceEmployeeDetails, type WorkforcePerson, type WorkforceRegistrationCorrection,
} from "./workforce-panel-client";
import { WorkforceNewBranchShift, WorkforceShifts } from "./workforce-shifts";
import { WorkforceTrainingPreview, type WorkforceTrainingStatus } from "./workforce-training-preview";
import { useBranchWorkforce } from "./use-branch-workforce";
import { EmployeeSexOptions, type Mutate, parseSex, PersonAbsences, PersonDismissal, PersonForm } from "./workforce-person-forms";

type FocusRequest = { registration?: string };
type PanelProps = {
  branchCode: string; refreshKey?: number; canAddBranchShifts?: boolean; focusRequest?: FocusRequest; onChanged?: () => void | Promise<void>;
  onTrainingStatus?: (status: WorkforceTrainingStatus) => void;
  trainingWritePending?: boolean;
};
type ImportReview = { sequence: number; file: File; purpose: WorkforceImportPurpose; corrections: WorkforceRegistrationCorrection[];
  employeeDetails: WorkforceEmployeeDetails[]; sourceCompanyCode?: string; preview: WorkforceImportPreview };
export function EscalaWorkforcePanel(props: PanelProps) {
  const access = useEscalaClientAccess();
  const branchCode = canonicalBranchCode(props.branchCode);
  const canEditPeople = canDisplayEscalaAction(access, "employee.manage", branchCode);
  const canChangeShift = canEditPeople && canDisplayEscalaAction(access, "shift.manage", branchCode);
  const canAddBranchShifts = Boolean(props.canAddBranchShifts && isEscalaAdministrator(access));
  const canEditSex = isEscalaAdministrator(access) && canDisplayEscalaAction(access, "settings.manage", branchCode);
  return branchCode ? <BranchWorkforcePanel key={`${branchCode}:${canChangeShift}:${canAddBranchShifts}:${canEditSex}`}
    {...props} branchCode={branchCode} focusRequest={canEditPeople ? props.focusRequest : undefined}
    canChangeShift={canChangeShift} canAddBranchShifts={canAddBranchShifts} canEditSex={canEditSex} /> : null;
}

function BranchWorkforcePanel({ branchCode, refreshKey, onChanged, canChangeShift, canAddBranchShifts, canEditSex, focusRequest, onTrainingStatus, trainingWritePending }:
  PanelProps & { canChangeShift: boolean; canEditSex: boolean }) {
  const { snapshot, loading, busy, error, notice, setNotice, registeredClock, refresh, mutate, disabled } =
    useBranchWorkforce(branchCode, { refreshKey, onChanged, canChangeShift, canAddBranchShifts });
  const [registration, setRegistration] = useState("");
  const errorRef = useRef<HTMLParagraphElement>(null);
  const panel = useRef<HTMLDetailsElement>(null);
  const picker = useRef<HTMLSelectElement>(null);
  const handledFocus = useRef<FocusRequest | null>(null);
  const createSection = useRef<HTMLDetailsElement>(null);
  const personHeading = useRef<HTMLHeadingElement>(null);
  const focusRegistration = useRef<string | null>(null);
  const personTitle = useId();

  useEffect(() => {
    if (error) errorRef.current?.focus();
  }, [error]);

  const people = [...snapshot?.people ?? []].sort((a, b) => a.employee.name.localeCompare(b.employee.name, "pt-BR") || a.employee.registration.localeCompare(b.employee.registration));
  const person = people.find(item => item.employee.registration === registration);
  const employee = person?.employee;
  const absences = snapshot?.absences.filter(item => item.registration === registration) ?? [];
  // Reload a form only when its saved fields change, not on unrelated catalog revisions.
  const personFormKey = employee && JSON.stringify([registration, employee.name, employee.sector, employee.role, employee.sex, employee.activeFrom]);
  const operationsKey = JSON.stringify([registration, person?.dismissedFrom, absences.map(({ startDate, endDate, source }) => [startDate, endDate, source])]);
  const branchShifts = snapshot?.catalogs.find(item => item.branchCode === branchCode)?.shifts ?? [];
  useEffect(() => {
    if (focusRequest && panel.current) panel.current.open = true;
  }, [focusRequest]);
  useEffect(() => {
    if (!focusRequest || handledFocus.current === focusRequest || disabled || !snapshot) return;
    handledFocus.current = focusRequest;
    const requested = focusRequest.registration;
    if (requested && snapshot.people.some(item => item.employee.registration === requested)) {
      if (registration === requested) personHeading.current?.focus();
      else {
        focusRegistration.current = requested;
        setRegistration(requested);
      }
    } else {
      if (requested) {
        setRegistration("");
        setNotice("Este cadastro não está na Base de pessoal desta filial. Confira a lista de colaboradores.");
      }
      if (snapshot.people.length) picker.current?.focus();
      else panel.current?.querySelector("summary")?.focus();
    }
  }, [disabled, focusRequest, registration, setNotice, snapshot]);
  useEffect(() => {
    if (person?.employee.registration !== focusRegistration.current) return;
    personHeading.current?.focus();
    focusRegistration.current = null;
  }, [person]);

  function openCreatedPerson(registration: string) {
    focusRegistration.current = registration;
    if (createSection.current) createSection.current.open = false;
    setRegistration(registration);
  }

  return <details ref={panel} className={panelClass} aria-busy={busy || loading}>
    <summary className={styles.disclosureTrigger}>Base de pessoal · filial {branchCode}</summary>
    <div className={styles.stackSmall}>
      <p className={styles.muted}>Colaboradores e afastamentos da filial são usados nos rascunhos em todos os meses. Alterações não modificam publicações anteriores.</p>
      {snapshot && <p className={styles.statusTag}>{snapshot.revision ? `Revisão ${snapshot.revision} · ${people.length} colaborador(es)` : "Base ainda não inicializada"}</p>}
      {(busy || loading) && <p role="status">{busy ? "Processando alteração na base de pessoal…" : "Carregando a base de pessoal…"}</p>}
      {error && <p ref={errorRef} tabIndex={-1} role="alert" className={styles.errorText}>{error}</p>}
      {notice && <p role="status" className={styles.muted}>{notice}</p>}
      <div className={styles.actions}><button type="button" className={buttonClass} disabled={loading || busy} onClick={() => void refresh()}>Atualizar base da filial</button></div>
      {snapshot && <>
        <Field label="Colaborador da filial">
          {id => <select ref={picker} id={id} className={controlClass} value={registration} disabled={disabled || !people.length} onChange={event => setRegistration(event.target.value)}>
            <option value="">{people.length ? "Selecione para abrir a ficha" : "Nenhum colaborador cadastrado"}</option>
            {people.map(item => <option key={item.employee.registration} value={item.employee.registration}>
              {item.employee.name} · {item.employee.registration}{item.dismissedFrom ? " · Desligado" : item.listed === false ? " · Fora da lista atual" : ""}
            </option>)}
          </select>}
        </Field>
        {snapshot.catalogs.length ? <details ref={createSection} className={styles.disclosure}>
          <summary className={styles.disclosureTrigger}>Novo colaborador</summary>
          <PersonForm disabled={disabled} mutate={mutate} onCreated={openCreatedPerson} />
        </details> : <p className={styles.muted}>A filial precisa constar na base global antes do cadastro manual.</p>}
        {person && <section className={`${styles.stackSmall} ${styles.disclosure}`} aria-labelledby={personTitle}>
          <h3 id={personTitle} ref={personHeading} tabIndex={-1} className={`${styles.sectionTitle} ${styles.feedbackFocus}`}>Ficha de {person.employee.name}</h3>
          <section className={styles.stackSmall} aria-label="Dados do colaborador">
            <h4 className={styles.fieldLabel}>Dados do colaborador</h4>
            <PersonForm key={personFormKey} person={person} disabled={disabled} canEditSex={canEditSex} mutate={mutate} />
          </section>
          <WorkforceShifts key={registration} branchCode={branchCode} person={person} absences={absences} shifts={branchShifts} registeredClock={registeredClock}
            canEdit={canChangeShift && snapshot.revision > 0} disabled={disabled} mutate={mutate} />
          <PersonOperations key={operationsKey} person={person} absences={absences} disabled={disabled} mutate={mutate} />
          <WorkforceTrainingPreview key={`training:${registration}`} allowed={canEditSex} branchCode={branchCode} registration={registration}
            disabled={disabled || trainingWritePending === true} onTrainingStatus={onTrainingStatus} />
        </section>}
        {canAddBranchShifts && snapshot.revision > 0 && snapshot.catalogs.some(item => item.branchCode === branchCode)
          && <WorkforceNewBranchShift disabled={disabled} mutate={mutate} />}
      </>}
    </div>
  </details>;
}

function PersonOperations({ person, absences, disabled, mutate }: {
  person: WorkforcePerson; absences: WorkforceAbsence[]; disabled: boolean; mutate: Mutate;
}) {
  return <div className={styles.stackSmall}>
    <details>
      <summary className={styles.disclosureTrigger}>Afastamentos de {person.employee.name} ({absences.length})</summary>
      <PersonAbsences person={person} absences={absences} disabled={disabled} mutate={mutate} />
    </details>
    <details>
      <summary className={styles.disclosureTrigger}>Registrar desligamento</summary>
      <PersonDismissal person={person} disabled={disabled} mutate={mutate} />
    </details>
  </div>;
}

export function EscalaCompanyImports({ onChanged }: { onChanged: () => void | Promise<void> }) {
  const access = useEscalaClientAccess();
  return isEscalaAdministrator(access) && canDisplayEscalaAction(access, "import.manage") ? <CompanyImportForm onChanged={onChanged} /> : null;
}

export const COMPANY_IMPORTS_ID = "escala-importacoes-empresa";

const reportHint: Record<WorkforceImportPurpose, string> = {
  EMPLOYEES: "Relatório FPRE136 em CSV, até 512 KB.",
  ABSENCES: "FPHI105 em CSV, até 512 KB. Inclua as filiais no mesmo arquivo, mantendo o código oficial da empresa vinculada.",
  DEMOGRAPHICS: "FPRE129 em CSV, até 512 KB. Atualiza o sexo cadastral de colaboradores encontrados na mesma filial.",
};
const employeeDetailsKey = ({ branchCode, registration }: Pick<WorkforceEmployeeDetails, "branchCode" | "registration">) =>
  JSON.stringify([branchCode, registration]);

function CompanyImportForm({ onChanged }: { onChanged: () => void | Promise<void> }) {
  const [file, setFile] = useState<File>();
  const [purpose, setPurpose] = useState<WorkforceImportPurpose>("EMPLOYEES");
  const [review, setReview] = useState<ImportReview>();
  const [corrections, setCorrections] = useState<Record<number, string>>({});
  const [employeeDetails, setEmployeeDetails] = useState<Record<string, WorkforceEmployeeDetails>>({});
  const [detailRows, setDetailRows] = useState<NonNullable<WorkforceImportPreview["missingEmployeeDetails"]>>([]);
  const [confirmed, setConfirmed] = useState(false);
  const [confirmedRemovals, setConfirmedRemovals] = useState(false);
  const [dismissalDays, setDismissalDays] = useState<Record<string, string>>({});
  const [typedCompanyCode, setTypedCompanyCode] = useState("");
  const [needsReview, setNeedsReview] = useState(false);
  const [busy, setBusy] = useState("");
  const [notice, setNotice] = useState("");
  const [error, setError] = useState<Error>();
  const requestRef = useRef<AbortController | null>(null);
  const errorRef = useRef<HTMLDivElement>(null);
  const previewRef = useRef<HTMLDivElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const reviewButton = useRef<HTMLButtonElement>(null);
  const reviewSequence = useRef(0);
  const fileId = useId();
  const disabled = Boolean(busy);
  useEffect(() => () => requestRef.current?.abort(), []);
  useEffect(() => {
    if (error) (errorRef.current?.querySelector<HTMLElement>("[data-import-blockers]") ?? errorRef.current)?.focus();
  }, [error]);
  const run = async <T,>(label: string, fallback: string, operation: (signal: AbortSignal) => Promise<T>): Promise<T | undefined> => {
    if (requestRef.current) return undefined;
    const request = new AbortController();
    requestRef.current = request;
    setBusy(label); setNotice(""); setError(undefined);
    try {
      const result = await operation(request.signal);
      return request.signal.aborted ? undefined : result;
    } catch (cause) {
      if (!request.signal.aborted) setError(cause instanceof WorkforceRequestFeedbackError ? cause : new Error(fallback));
    } finally {
      if (requestRef.current === request && !request.signal.aborted) {
        requestRef.current = null;
        setBusy("");
      }
    }
  };
  const submitted = Object.entries(corrections).flatMap(([line, registration]) => registration.trim() ? [{ line: Number(line), registration: registration.trim() }] : []);
  const submittedDetails = Object.values(employeeDetails).filter(detail => detail.sex || detail.activeFrom);
  const sourceCompanyCode = purpose === "EMPLOYEES" ? typedCompanyCode.trim() || undefined : undefined;
  const matchedReview = review?.file === file && review?.purpose === purpose
    && review.sourceCompanyCode === sourceCompanyCode
    && JSON.stringify(review.corrections) === JSON.stringify(submitted) ? review : undefined;
  const currentReview = !needsReview && matchedReview
    && JSON.stringify(matchedReview.employeeDetails) === JSON.stringify(submittedDetails) ? matchedReview : undefined;
  const missingDetails = matchedReview?.preview.missingEmployeeDetails ?? [];
  const missingJourneyCodes = matchedReview?.preview.missingJourneyCodes ?? [];
  const detailsForReview = matchedReview ? detailRows : [];
  const ignoredAttendanceRows = review?.purpose === "ABSENCES" ? review.preview.ignoredAttendanceRows ?? 0 : 0;
  const unknownRows = review?.purpose === "ABSENCES" ? review.preview.unknownRegistrationRows ?? [] : [];
  const ignoredRowCount = review?.purpose === "ABSENCES" ? review.preview.ignoredRowCount ?? 0 : 0;
  const ignoredRows = review?.purpose === "ABSENCES" ? review.preview.ignoredRows ?? [] : [];
  const demographicsWithoutMatch = review?.purpose === "DEMOGRAPHICS" && review.preview.matchedCount === 0;
  const requiresRemovals = Boolean(currentReview?.preview.requiresRemovalConfirmation);
  const hasRemovalImpact = !requiresRemovals || Boolean(currentReview?.preview.impactByBranch?.length);
  const missingRegistrations = Boolean(currentReview?.preview.missingRegistrations?.some(row => !row.resolved));
  const canApply = Boolean(currentReview?.preview.canApply && currentReview.preview.changed
    && hasRemovalImpact && !missingDetails.length && !missingRegistrations && !missingJourneyCodes.length);
  useEffect(() => {
    if (review) (previewRef.current?.querySelector<HTMLElement>("[aria-invalid='true'], [data-import-blockers]") ?? previewRef.current)?.focus();
  }, [review]);

  function resetConfirmations() { setConfirmed(false); setConfirmedRemovals(false); setDismissalDays({}); }
  function resetDetails() { setEmployeeDetails({}); setDetailRows([]); }
  function reset() { setReview(undefined); setCorrections({}); resetDetails(); resetConfirmations(); setNeedsReview(false); setError(undefined); setNotice(""); }
  function cancelPreview() {
    if (fileInput.current) {
      fileInput.current.value = "";
      fileInput.current.focus();
    }
    setFile(undefined);
    reset();
  }
  function updateDetails(row: Pick<WorkforceEmployeeDetails, "branchCode" | "registration">,
    change: Pick<WorkforceEmployeeDetails, "activeFrom" | "sex">) {
    const { branchCode, registration } = row;
    const key = employeeDetailsKey(row);
    setEmployeeDetails(previous => ({ ...previous, [key]: { ...(previous[key] ?? { branchCode, registration }), ...change } }));
    resetConfirmations();
  }

  async function preview(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (disabled || !file) return;
    resetConfirmations();
    setNeedsReview(true);
    const result = await run("Conferindo arquivo da empresa…", "Não foi possível conferir o arquivo. Tente novamente. Nenhuma alteração foi solicitada.", signal => previewWorkforceImport(file, purpose, submitted, signal,
      { sourceCompanyCode, employeeDetails: submittedDetails }));
    if (result) {
      reviewSequence.current += 1;
      setReview({ sequence: reviewSequence.current, file, purpose, corrections: submitted, employeeDetails: submittedDetails,
        sourceCompanyCode, preview: result });
      setDetailRows(previous => {
        const known = new Set(previous.map(employeeDetailsKey));
        return [...previous, ...(result.missingEmployeeDetails ?? []).filter(row => !known.has(employeeDetailsKey(row)))];
      });
      setNeedsReview(false);
    }
  }

  async function apply() {
    if (disabled || !confirmed || !canApply || !currentReview || requiresRemovals && !confirmedRemovals) return;
    const { file, purpose, corrections, preview, sourceCompanyCode, employeeDetails } = currentReview;
    const chosenDismissalDays = dismissalDays;
    resetConfirmations();
    setReview(undefined);
    const result = await run("Aplicando importação da empresa…", "Não foi possível confirmar se a importação foi salva. Atualize a base para conferir antes de tentar novamente.", signal => applyWorkforceImport(file, purpose, corrections, preview, signal,
      { sourceCompanyCode, employeeDetails, confirmRemovals: confirmedRemovals,
        dismissals: Object.entries(chosenDismissalDays).map(([registration, lastDay]) => ({ registration, lastDay })) }));
    if (!result) return;
    resetDetails();
    setNotice(result.changed ? `Base de pessoal atualizada. Revisão ${result.revision}.${absencePropagationNotice(result.drafts)}` : "Nenhuma alteração na base de pessoal.");
    if (!result.changed) return;
    try { await onChanged(); }
    catch { setNotice("A base foi atualizada. Recarregue o planejamento para conferir o rascunho."); }
  }

  return <details id={COMPANY_IMPORTS_ID} className={`${panelClass} ${importLayout.companyLayout}`} aria-busy={disabled}>
    <summary className={styles.disclosureTrigger}>Importações da empresa · todas as filiais</summary>
    <div className={styles.stackSmall}>
    <p className={styles.muted}>Envie um relatório da empresa vinculada, com uma ou várias filiais, independentemente da filial aberta. Confira as filiais na prévia antes de confirmar. Escalas publicadas permanecem intactas. Para importar horários e folgas do Excel, abra o rascunho correspondente.</p>
    {busy && <p role="status">{busy}</p>}
    {error && <div ref={errorRef} tabIndex={-1} className={styles.feedbackFocus}>
      {error instanceof WorkforceImportFeedbackError
        ? <ImportDiagnostics diagnostics={error.issues} blocking />
        : <p role="alert" className={styles.errorText}>{error.message}</p>}
    </div>}
    {notice && <p role="status" className={styles.muted}>{notice}</p>}
    <form className={styles.stackSmall} onSubmit={preview}>
      <div className={`${styles.formGrid} ${importLayout.companyFields}`}>
        <Field label="Tipo de importação">{id => <select id={id} className={controlClass} value={purpose} disabled={disabled} onChange={event => {
          const selected = event.target.value;
          if (selected !== "EMPLOYEES" && selected !== "ABSENCES" && selected !== "DEMOGRAPHICS") return;
          setPurpose(selected);
          setFile(undefined); reset();
        }}>
          <option value="EMPLOYEES">Colaboradores</option><option value="ABSENCES">Afastamentos</option><option value="DEMOGRAPHICS">Sexo cadastral da equipe</option>
        </select>}</Field>
        <Field label="Arquivo da base de pessoal" hint={reportHint[purpose]}>{(id, a11y) => <>
          <input key={`${fileId}:${purpose}`} ref={fileInput} id={id} {...a11y} type="file" className={`${controlClass} ${importLayout.nativeFile}`} accept=".csv"
            required disabled={disabled} onChange={event => { setFile(event.target.files?.[0]); reset(); }} />
          {file && <p className={importLayout.selectedFileName} aria-hidden="true">Selecionado: <bdi>{file.name}</bdi></p>}
        </>}</Field>
        {purpose === "EMPLOYEES" && <Field label="Código da empresa na origem" hint="Informe o código na primeira importação, incluindo os zeros à esquerda. Se a empresa já estiver vinculada, deixe em branco.">{id =>
          <input id={id} className={controlClass} inputMode="numeric" pattern="[0-9]{1,60}" maxLength={60} value={typedCompanyCode} disabled={disabled} onChange={event => {
            setTypedCompanyCode(event.target.value); resetDetails(); resetConfirmations(); setNeedsReview(true); setError(undefined);
          }} />}
        </Field>}
      </div>
      {review && <div ref={previewRef} tabIndex={-1} className={styles.feedback}>
        <h3 className={styles.sectionTitle}>Prévia da importação</h3>
        <p>Revisão {review.preview.revision} · {review.preview.rowCount} {review.preview.rowCount === 1 ? "registro" : "registros"}{review.preview.openRowCount !== undefined ? ` · ${review.preview.openRowCount} sem retorno` : ""}.</p>
        {missingJourneyCodes.length > 0 && <Fpre136MissingJourneys key={review.sequence} missing={missingJourneyCodes}
          creatable={matchedReview?.preview.creatableJourneyCodes ?? []} disabled={disabled} onCancel={cancelPreview} reviewButton={reviewButton} />}
        {demographicsWithoutMatch && <ImportDiagnostics blocking diagnostics={[
          { message: "Nenhuma matrícula do relatório foi encontrada na mesma filial. Confira as filiais e matrículas na base de pessoal e exporte o FPRE129 novamente." },
        ]} />}
        <ImportDiagnostics diagnostics={[
          ...(unknownRows.length ? [{ message: `${unknownRows.length} ${unknownRows.length === 1 ? "linha ficou" : "linhas ficaram"} fora da importação porque a matrícula não está na Base Global: ${unknownRows.slice(0, 20).map(row => `linha ${row.line} (matrícula ${row.registration})`).join(", ")}${unknownRows.length > 20 ? "…" : ""}. Cadastre a pessoa e importe o arquivo de novo se esses afastamentos forem necessários.` }] : []),
          ...(ignoredRowCount ? [{ message: `${ignoredRowCount} ${ignoredRowCount === 1 ? "linha ficou" : "linhas ficaram"} fora da importação por problema no arquivo: ${ignoredRows.slice(0, 10).map(row => `linha ${row.line} (${row.message})`).join("; ")}${ignoredRowCount > 10 ? "…" : ""}. As demais linhas serão aplicadas. Corrija o arquivo e importe de novo se esses afastamentos forem necessários.` }] : []),
          ...(ignoredAttendanceRows ? [{ message: `${ignoredAttendanceRows} ${ignoredAttendanceRows === 1 ? "apontamento de falta ficou" : "apontamentos de falta ficaram"} fora da importação. O relatório não indica afastamento de dia inteiro nessas linhas.` }] : []),
          ...(review.purpose === "DEMOGRAPHICS" && !demographicsWithoutMatch && review.preview.unmatchedCount ? [{ message: `${review.preview.unmatchedCount} ${review.preview.unmatchedCount === 1 ? "registro não encontrou" : "registros não encontraram"} matrícula na mesma filial. Confira o cadastro se esperava atualizar essas pessoas.` }] : []),
        ]} />
        {review.preview.branchCodes?.length ? <p>Filiais no arquivo: {review.preview.branchCodes.join(", ")}.</p> : null}
        {review.purpose === "DEMOGRAPHICS" && review.preview.matchedCount !== undefined &&
          <p>{review.preview.matchedCount} encontrados na base · {review.preview.updatedCount ?? 0} a atualizar · {review.preview.unmatchedCount ?? 0} sem correspondência.</p>}
        {review.preview.recordsByBranch?.length ? <ul aria-label="Registros de afastamento por filial" className={styles.stackSmall}>
          {review.preview.recordsByBranch.map(impact => <li key={impact.branchCode}>
            <strong>Filial {impact.branchCode}</strong>: {impact.rowCount} {impact.rowCount === 1 ? "registro" : "registros"}, {impact.openRowCount} sem retorno.
          </li>)}
        </ul> : null}
        {review.preview.impactByBranch?.length ? <ul aria-label="Impacto por filial" className={styles.stackSmall}>
          {review.preview.impactByBranch.map(impact => <li key={impact.branchCode}>
            <strong>Filial {impact.branchCode}</strong>: {impact.added} inclusões, {impact.removed} saídas da lista,
            {" "}{impact.transferredIn} transferências recebidas, {impact.transferredOut} transferências enviadas,
            {" "}{impact.replacedAbsences} afastamentos substituídos.
          </li>)}
        </ul> : null}
        {review.preview.missingRegistrations?.length ? <div className={styles.formGrid}>{review.preview.missingRegistrations.map(row =>
          <Field key={row.line} label={`Matrícula da linha ${row.line}${row.name ? ` · ${row.name}` : ""}`} hint={row.branchCode ? `Filial ${row.branchCode}.` : undefined}
            error={!row.resolved && !corrections[row.line]?.trim() ? "Informe a matrícula oficial, incluindo os zeros à esquerda." : undefined}>
            {(id, a11y) => <input {...a11y} id={id} className={controlClass} inputMode="numeric" pattern="[0-9]{1,60}" maxLength={60} value={corrections[row.line] ?? ""} disabled={disabled} onChange={event => {
              const registration = event.target.value;
              setCorrections(previous => ({ ...previous, [row.line]: registration })); resetDetails(); resetConfirmations();
            }} />}
          </Field>,
        )}</div> : null}
        {detailsForReview.length > 0 && <div className={styles.stackSmall}>
          <h4 className={styles.sectionTitle}>{canApply ? "Dados cadastrais conferidos" : "Dados cadastrais pendentes"}</h4>
          <p className={styles.muted}>{canApply ? "Se alterar um campo, confira os dados novamente antes de importar." : "Preencha apenas os campos solicitados e confira os dados antes de confirmar a importação."}</p>
          {detailsForReview.map(row => {
            const key = employeeDetailsKey(row);
            const detail = employeeDetails[key];
            return <fieldset key={key} className={`${styles.formGrid} ${importLayout.employeeFields}`} disabled={disabled}>
              <legend>{row.name} · Filial {row.branchCode} · Matrícula {row.registration}</legend>
              {row.needsSex && <Field label="Sexo cadastral" error={!detail?.sex ? "Informe o sexo cadastral registrado no RH." : undefined}>
                {(id, a11y) => <select {...a11y} id={id} className={controlClass} required value={detail?.sex ?? ""}
                  onChange={event => updateDetails(row, { sex: parseSex(event.target.value) })}><EmployeeSexOptions /></select>}
              </Field>}
              {row.needsAdmission && <Field label="Data de admissão" error={!detail?.activeFrom ? "Informe a data de admissão registrada no RH." : undefined}>
                {(id, a11y) => <input {...a11y} id={id} className={controlClass} type="date" min="1900-01-01" max="2099-12-31" required
                  value={detail?.activeFrom ?? ""} onChange={event => updateDetails(row, { activeFrom: event.target.value || undefined })} />}
              </Field>}
            </fieldset>;
          })}
        </div>}
        {!currentReview && <p role="status">Os dados mudaram. Clique em Conferir arquivo para atualizar a prévia.</p>}
        {currentReview && missingRegistrations && <p role="status">Preencha as matrículas oficiais nas linhas indicadas, incluindo os zeros à esquerda, e confira novamente.</p>}
        {currentReview && !review.preview.changed && !demographicsWithoutMatch && !missingDetails.length && !missingRegistrations && !missingJourneyCodes.length &&
          <p>Nenhuma alteração encontrada.</p>}
        {!hasRemovalImpact && <p role="alert">Não foi possível listar quem sairia da equipe em cada filial. Confira novamente antes de confirmar.</p>}
      </div>}
      <div className={styles.actions}><button ref={reviewButton} type="submit" className={buttonClass} disabled={disabled || !file}>
        {missingJourneyCodes.length ? "Conferir arquivo novamente" : detailsForReview.length ? "Conferir dados preenchidos"
          : purpose === "EMPLOYEES" ? "Conferir todas as filiais do arquivo" : "Conferir arquivo"}
      </button></div>
    </form>
    {canApply && <div className={styles.stackSmall}>
      <Check label="Conferi a prévia e confirmo as mudanças na base de pessoal." checked={confirmed} onChange={setConfirmed} disabled={disabled} />
      {Boolean(currentReview?.preview.roleSectorChanges?.length) && <div className={styles.stackSmall}>
        <p>Mudaram de cargo ou setor (valem a partir desta importação):</p>
        <ul>{currentReview?.preview.roleSectorChanges?.map(change => <li key={`${change.branchCode}:${change.registration}`}>
          {change.registration} - {change.name} (filial {change.branchCode}): {change.before.sector || "sem setor"} / {change.before.role || "sem cargo"} → {change.after.sector} / {change.after.role}
        </li>)}</ul>
      </div>}
      {Boolean(currentReview?.preview.partialFileBranches?.length) && <p role="alert">
        Atenção: o arquivo parece trazer só parte {currentReview?.preview.partialFileBranches?.length === 1 ? "da filial" : "das filiais"}{" "}
        {currentReview?.preview.partialFileBranches?.map(branch => `${branch.branchCode} (${branch.removed} de ${branch.listedBefore} pessoas ficariam de fora)`).join("; ")}.
        Confira se o FPRE136 foi exportado com todos os setores antes de confirmar as saídas.</p>}
      {requiresRemovals && Boolean(currentReview?.preview.removedPeople?.length) && <div className={styles.stackSmall}>
        <p>Estas pessoas não estão no arquivo novo. Elas serão desligadas e saem das próximas escalas; o histórico é mantido. Ajuste o último dia de cada uma, se precisar.</p>
        <ul>{currentReview?.preview.removedPeople?.map(person => <li key={`${person.branchCode}:${person.registration}`}>
          <label>{person.registration} - {person.name} (filial {person.branchCode}) · último dia{" "}
            <input type="date" name="dismissal-last-day" min={person.activeFrom} disabled={disabled}
              value={dismissalDays[person.registration] ?? person.suggestedLastDay}
              onChange={event => setDismissalDays(days => ({ ...days, [person.registration]: event.target.value }))} /></label>
        </li>)}</ul>
      </div>}
      {requiresRemovals && <Check label="Confirmo também as saídas da equipe indicadas por filial." checked={confirmedRemovals} onChange={setConfirmedRemovals} disabled={disabled} />}
      <div className={styles.actions}><button type="button" className={primaryClass} disabled={disabled || !confirmed || requiresRemovals && !confirmedRemovals} onClick={() => void apply()}>{purpose === "EMPLOYEES" ? "Importar todas as filiais do arquivo" : "Confirmar importação"}</button></div>
    </div>}
    </div>
  </details>;
}
