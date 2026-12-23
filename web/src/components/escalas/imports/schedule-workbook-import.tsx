"use client";

import { ChevronDown, FileSpreadsheet, TriangleAlert } from "lucide-react";
import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { useForm, useWatch } from "react-hook-form";
import { parseRetryAfterSeconds, retryAfterInstruction } from "@/lib/api/retry-after";
import { isDate } from "@/lib/escalas/dates";
import {
  scheduleWorkbookAbsenceRequestSchema,
  scheduleWorkbookDiagnosticsSchema,
  workbookManualClockChoicesSchema,
  type ScheduleWorkbookAbsenceRequest,
  type ScheduleWorkbookCommand,
  type ScheduleWorkbookConflict,
  type ScheduleWorkbookDiagnostics,
  type ScheduleWorkbookPreview,
} from "@/lib/escalas/workbook/schedule-workbook-contracts";
import type { TurnoClockMarks } from "@/lib/escalas/shift-catalog/contracts";
import type { EscalaWorkspace } from "@/lib/escalas/types";
import { buttonClass, Check, controlClass, Field, primaryClass } from "../controls";
import { CopyWorkbookErrors, markingLabel, periodLabel } from "./schedule-workbook-copy";
import { FixedRestNotice } from "../holidays/fixed-rest-notice";
import { WorkbookIdentityReview } from "./schedule-workbook-identity-notice";
import styles from "../escalas.module.css";
import flow from "./import-flow.module.css";
import importLayout from "./import-layout.module.css";
import { clock, displayDate, parseClock } from "../workspace/workspace-model";
import {
  absenceConfirmation,
  absenceDefaults,
  absenceKey,
  focusWorkbookHeading,
  WorkbookAbsenceReview,
  type AbsenceDraft,
} from "./schedule-workbook-absence-review";
import { WorkbookHiddenRowsNotice, WorkbookIgnoredRows, WorkbookPartialChoice } from "./schedule-workbook-partial";

type Props = {
  workspace: Pick<EscalaWorkspace, "id" | "revision">;
  disabled: boolean;
  onApplied: (saved: EscalaWorkspace) => boolean;
  active?: boolean;
};

type WorkbookIssue = ScheduleWorkbookDiagnostics["issues"][number];
type ImportError = { message: string; diagnostics?: ScheduleWorkbookDiagnostics; fileProblem?: boolean; focusAlert?: boolean; rateLimited?: boolean };
type AbsenceReview = {
  requests: ScheduleWorkbookAbsenceRequest[];
  warnings?: ScheduleWorkbookDiagnostics;
  missingPeople?: ScheduleWorkbookDiagnostics;
};
const optionalDiagnostics = scheduleWorkbookDiagnosticsSchema.optional();
const absenceRequestsSchema = scheduleWorkbookAbsenceRequestSchema.array().min(1);
const REVIEW_DELAY_MS = 450;
const REVIEW_TIMEOUT_MS = 30_000;
const REVIEW_WINDOW_MS = 60_000;
const AUTOMATIC_REVIEW_LIMIT = 8;
const sourceLabel = {
  FILE: "Planilha",
  RULE: "Regra da escala",
  HISTORY: "Histórico do rascunho",
  DRAFT: "Rascunho",
};
const workbookDateLabel = (date: string) => date.split("-").reverse().join("/");

function WorkbookChecks({ checks, actionLabel = "Como corrigir." }: { checks: ScheduleWorkbookConflict[]; actionLabel?: string }) {
  return (
    <ul className={styles.workbookChecks} aria-label="Motivos e orientações">
      {checks.map(check => (
        <li key={JSON.stringify(check)}>
          <strong>{check.title}</strong>
          <p className={styles.muted}>
            {sourceLabel[check.source]}
            {check.column ? ` · Coluna: ${check.column}` : ""}
            {check.dates?.length && check.dates.length <= 3 ? ` · ${check.dates.map(workbookDateLabel).join(", ")}` : ""}
          </p>
          <p>{check.message}</p>
          {check.action && (
            <p className={flow.fix}>
              <strong>{actionLabel}</strong> {check.action}
            </p>
          )}
          {check.dates && check.dates.length > 3 && (
            <details>
              <summary className={styles.disclosureTrigger}>Ver {check.dates.length} datas afetadas</summary>
              <p>{check.dates.map(workbookDateLabel).join(", ")}</p>
            </details>
          )}
        </li>
      ))}
    </ul>
  );
}

function WorkbookIssueDetails({ issue, actionLabel, hideMessage }: { issue: WorkbookIssue; actionLabel?: string; hideMessage?: boolean }) {
  if (issue.checks?.length) return <WorkbookChecks checks={issue.checks} actionLabel={actionLabel} />;
  return (
    <div className={styles.workbookIssueDetails}>
      {issue.source && issue.source !== "FILE" && <p className={styles.muted}>{sourceLabel[issue.source]}</p>}
      {issue.clock && (
        <p>
          Na coluna <strong>Horário proposto</strong>: <strong>{markingLabel(issue.clock)}</strong>
          {issue.workMinutes !== undefined && (
            <>
              {" "}
              · Total de trabalho <strong>{clock(issue.workMinutes)}</strong>
            </>
          )}
        </p>
      )}
      {!hideMessage && <p>{issue.message}</p>}
      {issue.periods?.length ? (
        <>
          <ul className={styles.workbookList}>
            {issue.periods.map(period => (
              <li key={period.period}>
                <strong>{periodLabel[period.period]}</strong> ({period.start}–{period.end}): <strong>{clock(period.minutes)}</strong> de trabalho, limite de{" "}
                <strong>{clock(period.maxMinutes)}</strong>. Mantendo o início, o trecho deve terminar até{" "}
                <strong>{clock(parseClock(period.start) + period.maxMinutes)}</strong>.
              </li>
            ))}
          </ul>
          <p className={flow.fix}>
            <strong>{actionLabel ?? "Como corrigir."}</strong> Ajuste a entrada ou a saída do trecho indicado e confira se o total de trabalho e o intervalo
            continuam corretos.
          </p>
        </>
      ) : null}
    </div>
  );
}

const checkKey = ({ source, title, message, action, column }: ScheduleWorkbookConflict) => JSON.stringify([source, title, message, action, column]);
const issueKey = ({ source, message, clock, periods, workMinutes }: WorkbookIssue) => JSON.stringify([source, message, clock, periods, workMinutes]);
type IssueGroup = { byLine: Map<number, Set<string>>; count: number } & (
  | { check: ScheduleWorkbookConflict; issue?: never }
  | { issue: WorkbookIssue; check?: never }
);

function repeatedWorkbookIssues(issues: WorkbookIssue[]) {
  const grouped = new Map<string, IssueGroup>();
  for (const issue of issues) {
    for (const item of issue.checks?.length ? issue.checks : [undefined]) {
      const key = item ? checkKey(item) : issueKey(issue);
      const group = grouped.get(key) ?? { ...(item ? { check: item } : { issue }), byLine: new Map<number, Set<string>>(), count: 0 };
      const dates = group.byLine.get(issue.line) ?? new Set<string>();
      for (const date of item?.dates ?? []) dates.add(date);
      group.byLine.set(issue.line, dates);
      group.count += 1;
      grouped.set(key, group);
    }
  }
  return new Map([...grouped].filter(([, group]) => group.count > 1));
}

function workbookLineLabel(lines: number[]) {
  const ranges: { start: number; end: number }[] = [];
  for (const line of [...lines].sort((a, b) => a - b)) {
    const previous = ranges.at(-1);
    if (previous && previous.end + 1 === line) previous.end = line;
    else ranges.push({ start: line, end: line });
  }
  return (lines.length === 1 ? "Linha " : "Linhas ") + ranges.map(({ start, end }) => (start === end ? String(start) : `${start} a ${end}`)).join(", ");
}

/** "3689 · NOME" de quem está na linha, quando o arquivo ou o rascunho informam. */
const linePerson = ({ registration, name }: { registration?: string; name?: string }) => [registration, name].filter(Boolean).join(" · ");

function WorkbookIssueLocations({ byLine, people }: { byLine: IssueGroup["byLine"]; people: ReadonlyMap<number, string> }) {
  const byDate = new Map<string, { dates: string[]; lines: number[] }>();
  for (const [line, days] of byLine) {
    const dates = [...days].sort();
    const key = dates.join();
    const item = byDate.get(key) ?? { dates, lines: [] };
    item.lines.push(line);
    byDate.set(key, item);
  }
  return (
    <ul className={flow.where} aria-label="Linhas e datas afetadas">
      {[...byDate].map(([key, { dates, lines }]) => {
        const single = lines.length === 1 ? people.get(lines[0]) : undefined;
        const named = lines.length > 1 ? [...lines].sort((a, b) => a - b).filter(line => people.has(line)) : [];
        const list = (
          <ul className={flow.people} aria-label="Colaboradores das linhas">
            {named.map(line => (
              <li key={line}>
                Linha {line} · {people.get(line)}
              </li>
            ))}
          </ul>
        );
        return (
          <li key={key}>
            <strong>
              {workbookLineLabel(lines)}
              {single && ` · ${single}`}
            </strong>
            {dates.length > 0 && ` · ${dates.map(workbookDateLabel).join(", ")}`}
            {named.length > 5 ? (
              <details className={styles.disclosure}>
                <summary className={styles.disclosureTrigger}>Ver {named.length} colaboradores</summary>
                {list}
              </details>
            ) : (
              named.length > 0 && list
            )}
          </li>
        );
      })}
    </ul>
  );
}

function WorkbookDiagnosticsDetails({ diagnostics, actionLabel }: { diagnostics: ScheduleWorkbookDiagnostics; actionLabel?: string }) {
  const repeated = repeatedWorkbookIssues(diagnostics.issues);
  const issuesByLine = new Map<number, WorkbookIssue[]>();
  const people = new Map(diagnostics.issues.flatMap(issue => (linePerson(issue) ? [[issue.line, linePerson(issue)] as const] : [])));
  for (const issue of diagnostics.issues) {
    const checks = issue.checks?.length ? issue.checks.filter(check => !repeated.has(checkKey(check))) : undefined;
    if (checks ? !checks.length : repeated.has(issueKey(issue))) continue;
    const lineIssues = issuesByLine.get(issue.line) ?? [];
    lineIssues.push({ ...issue, checks });
    issuesByLine.set(issue.line, lineIssues);
  }
  const individual = (
    <ul className={styles.workbookIssues} aria-label="Linhas para conferir">
      {[...issuesByLine]
        .sort(([left], [right]) => left - right)
        .map(([line, issues]) => (
          <li key={line}>
            <strong>
              Linha {line}
              {people.has(line) && ` · ${people.get(line)}`}
            </strong>
            {issues.map(issue => (
              <WorkbookIssueDetails key={JSON.stringify(issue)} issue={issue} actionLabel={actionLabel} />
            ))}
          </li>
        ))}
    </ul>
  );
  return (
    <>
      {diagnostics.general?.length ? <WorkbookChecks checks={diagnostics.general} actionLabel={actionLabel} /> : null}
      {repeated.size > 0 && (
        <ul className={styles.workbookIssues} aria-label="Problemas que se repetem">
          {[...repeated].map(([key, group]) => (
            <li key={key}>
              {group.check ? (
                <WorkbookChecks checks={[{ ...group.check, dates: undefined }]} actionLabel={actionLabel} />
              ) : (
                <WorkbookIssueDetails issue={group.issue} actionLabel={actionLabel} />
              )}
              <WorkbookIssueLocations byLine={group.byLine} people={people} />
            </li>
          ))}
        </ul>
      )}
      {issuesByLine.size > 5 ? (
        <details className={styles.disclosure}>
          <summary className={styles.disclosureTrigger}>Ver {issuesByLine.size} linhas com ocorrências individuais</summary>
          {individual}
        </details>
      ) : (
        issuesByLine.size > 0 && individual
      )}
    </>
  );
}

const errorCategories = [
  { title: "Dados da planilha", sources: ["FILE"] },
  { title: "Regras da escala", sources: ["RULE"] },
  { title: "Marcações já salvas", sources: ["DRAFT", "HISTORY"] },
] as const satisfies ReadonlyArray<{ title: string; sources: readonly ScheduleWorkbookConflict["source"][] }>;

function separateWorkbookErrors({ general, issues }: ScheduleWorkbookDiagnostics) {
  return errorCategories.flatMap(({ title, sources }) => {
    const belongs = (source: ScheduleWorkbookConflict["source"]) => sources.some(item => item === source);
    const overall = general?.filter(check => belongs(check.source));
    const rows = issues.flatMap(issue => {
      if (!issue.checks?.length) return belongs(issue.source ?? "FILE") ? [issue] : [];
      const checks = issue.checks.filter(check => belongs(check.source));
      return checks.length ? [{ ...issue, checks }] : [];
    });
    return overall?.length || rows.length
      ? [{ title, diagnostics: { general: overall, issues: rows }, lines: new Set(rows.map(issue => issue.line)).size }]
      : [];
  });
}

export function WorkbookError({ id, message, diagnostics, focusAlert = true, children }: ImportError & { id?: string; children?: ReactNode }) {
  const alert = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (focusAlert) alert.current?.focus();
  }, [focusAlert]);
  const first = diagnostics?.issues[0];
  const summarized =
    diagnostics?.issues.length === 1 && !diagnostics.general?.length && first && !first.checks?.length && message === `Linha ${first.line}: ${first.message}`
      ? first
      : undefined;
  const categories = !summarized && diagnostics ? separateWorkbookErrors(diagnostics) : [];
  const checkCount = (diagnostics?.general?.length ?? 0) + (diagnostics?.issues.reduce((count, issue) => count + (issue.checks?.length || 1), 0) ?? 0);
  return (
    <div className={`${styles.feedback} ${styles.feedbackError}`}>
      <div className={flow.errorHead}>
        <TriangleAlert size={20} aria-hidden="true" />
        <p id={id} ref={alert} className={styles.workbookErrorSummary} role="alert" tabIndex={-1}>
          {message}
        </p>
      </div>
      {summarized && linePerson(summarized) && (
        <p>
          <strong>
            Linha {summarized.line} · {linePerson(summarized)}
          </strong>
        </p>
      )}
      {summarized?.clock && <WorkbookIssueDetails issue={summarized} hideMessage />}
      {children}
      {diagnostics && <CopyWorkbookErrors key={message} heading={message} diagnostics={diagnostics} />}
      {categories.length > 0 && (
        <div className={styles.stackSmall}>
          <p className={styles.muted}>Corrija no Excel ou no LibreOffice e selecione o arquivo atualizado.</p>
          {categories.map(({ title, diagnostics, lines }, index) => (
            <details key={title} className={styles.workbookErrorCategory} open={!index || checkCount <= 4}>
              <summary className={styles.disclosureTrigger}>
                {title}
                {lines > 0 && ` · ${lines} ${lines === 1 ? "linha" : "linhas"}`}
              </summary>
              <div>
                <WorkbookDiagnosticsDetails diagnostics={diagnostics} />
              </div>
            </details>
          ))}
        </div>
      )}
    </div>
  );
}

function workbookFailureMessage(action: "PREVIEW" | "APPLY", status?: number): string {
  if (status === 401) return "Entre novamente para continuar.";
  if (status === 403) return "Você não pode importar neste rascunho. Peça acesso à administração.";
  if (status === 409) return "Não foi possível confirmar esta versão do rascunho. Reabra-o e confira a planilha de novo.";
  if (status === 413) return "A planilha passa de 512 KB. Salve um arquivo menor e selecione-o novamente.";
  return action === "APPLY"
    ? "Não foi possível confirmar a importação. Reabra o rascunho e confira se as mudanças foram salvas."
    : "Não foi possível conferir a planilha. Tente novamente.";
}

export function WorkbookPublicationNotice({ diagnostics }: { diagnostics: ScheduleWorkbookDiagnostics }) {
  return (
    <div className={styles.stackSmall}>
      <p role="status">
        <strong>Pendências antes da aprovação interna.</strong> Você pode aplicar a planilha ao rascunho. Confira os itens abaixo antes de aprovar e publicar a
        escala.
      </p>
      <details className={styles.disclosure}>
        <summary className={styles.disclosureTrigger}>Ver dias, setores e ajustes pendentes</summary>
        <WorkbookDiagnosticsDetails diagnostics={diagnostics} />
      </details>
    </div>
  );
}

export function WorkbookMarkingNotice({
  diagnostics,
  heading = "Linhas sem marcações.",
  description = "Você pode aplicar a planilha ao rascunho.",
}: {
  diagnostics: ScheduleWorkbookDiagnostics;
  heading?: string;
  description?: string;
}) {
  const details = <WorkbookDiagnosticsDetails diagnostics={diagnostics} actionLabel="Como conferir." />;
  return (
    <div className={styles.stackSmall}>
      <p role="status">
        <strong>{heading}</strong> {description}
      </p>
      {diagnostics.issues.length > 4 ? (
        <details className={styles.disclosure}>
          <summary className={styles.disclosureTrigger}>Ver os avisos da planilha</summary>
          {details}
        </details>
      ) : (
        details
      )}
    </div>
  );
}

function WorkbookRosterNotices({ absences, missingPeople }: { absences?: ScheduleWorkbookDiagnostics; missingPeople?: ScheduleWorkbookDiagnostics }) {
  return (
    <>
      {absences && (
        <WorkbookMarkingNotice
          diagnostics={absences}
          heading="Afastamentos para conferir."
          description="Os afastamentos já salvos serão preservados. Confira as diferenças abaixo."
        />
      )}
      {missingPeople && (
        <WorkbookMarkingNotice
          diagnostics={missingPeople}
          heading="Colaboradores que não vieram na planilha."
          description="As folgas e os horários dessas pessoas não vêm do arquivo: ficam como estavam no rascunho, inclusive folgas sugeridas pelo sistema. Confira cada uma na grade."
        />
      )}
    </>
  );
}

type WorkbookFields = {
  file: File | undefined;
  replaceManualClockLines: number[];
  clockChangeFrom: string;
  removeSavedClocks: boolean;
  partial: boolean;
  confirmed: boolean;
  identityFor: string | undefined;
  absenceDrafts: Record<string, AbsenceDraft>;
};
const emptyWorkbookFields: WorkbookFields = {
  file: undefined,
  replaceManualClockLines: [],
  clockChangeFrom: "",
  removeSavedClocks: false,
  partial: false,
  confirmed: false,
  identityFor: undefined,
  absenceDrafts: {},
};

export function ScheduleWorkbookImport({ workspace, disabled, onApplied, active = true }: Props) {
  const id = useId();
  const request = useRef<{ action: "PREVIEW" | "APPLY"; controller: AbortController } | null>(null);
  const previewHeading = useRef<HTMLHeadingElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const focusNextPreview = useRef(false);
  const inputVersion = useRef(0);
  const recentReviews = useRef<number[]>([]);
  const { control, setValue, getValues } = useForm<WorkbookFields>({ defaultValues: emptyWorkbookFields });
  const [file, replaceManualClockLines, clockChangeFrom, removeSavedClocks, partial, confirmed, identityFor, absenceDrafts] = useWatch({
    control,
    name: ["file", "replaceManualClockLines", "clockChangeFrom", "removeSavedClocks", "partial", "confirmed", "identityFor", "absenceDrafts"],
  });
  const [preview, setPreview] = useState<ScheduleWorkbookPreview>();
  const [reviewVersion, setReviewVersion] = useState(0);
  const [reviewPending, setReviewPending] = useState(false);
  const [pending, setPending] = useState<"PREVIEW" | "APPLY">();
  const [error, setError] = useState<ImportError>();
  const [retryUntil, setRetryUntil] = useState<number>();
  const [completed, setCompleted] = useState(false);
  const [leftOut, setLeftOut] = useState<string[]>([]);
  const [absenceReview, setAbsenceReview] = useState<AbsenceReview>();
  const busy = pending !== undefined;
  const applying = pending === "APPLY";
  const waitingForRetry = retryUntil !== undefined;
  const absenceConfirmations = useMemo(
    () =>
      absenceReview?.requests.flatMap(item => {
        const confirmation = absenceConfirmation(item, absenceDrafts[absenceKey(item)] ?? absenceDefaults(item));
        return confirmation ? [confirmation] : [];
      }) ?? [],
    [absenceDrafts, absenceReview],
  );
  const incompleteAbsences = absenceReview !== undefined && absenceConfirmations.length !== absenceReview.requests.length;
  const helpId = `${id}-help`;
  const fileId = `${id}-file`;
  const errorId = `${id}-error`;
  const previewTitleId = `${id}-preview-title`;
  useEffect(
    () => () => {
      const current = request.current;
      request.current = null;
      current?.controller.abort();
    },
    [],
  );
  useEffect(() => {
    if (!active || !preview || !focusNextPreview.current) return;
    focusNextPreview.current = false;
    focusWorkbookHeading(previewHeading.current);
  }, [active, preview]);

  useEffect(() => {
    if (retryUntil === undefined) return;
    const timer = setTimeout(() => setRetryUntil(undefined), Math.max(0, retryUntil - Date.now()));
    return () => clearTimeout(timer);
  }, [retryUntil]);

  const invalidatePreview = useCallback(() => {
    inputVersion.current += 1;
    setReviewVersion(inputVersion.current);
    setReviewPending(true);
    setError(undefined);
  }, []);

  function editAbsence(item: ScheduleWorkbookAbsenceRequest, patch: Partial<AbsenceDraft>) {
    const key = absenceKey(item);
    invalidatePreview();
    const drafts = getValues("absenceDrafts");
    setValue("absenceDrafts", { ...drafts, [key]: { ...(drafts[key] ?? absenceDefaults(item)), ...patch } });
  }

  const run = useCallback(
    async (action: "PREVIEW" | "APPLY", automatic = false) => {
      if (
        !active ||
        disabled ||
        busy ||
        waitingForRetry ||
        request.current ||
        !file ||
        completed ||
        incompleteAbsences ||
        reviewVersion !== inputVersion.current ||
        (action === "APPLY" && (!preview || reviewPending || (preview.newShifts.length && (preview.registersNewShifts === false || !confirmed))))
      )
        return;
      const target = {
        workspaceId: workspace.id,
        expectedRevision: workspace.revision,
        ...(absenceConfirmations.length ? { absenceConfirmations } : {}),
        ...(replaceManualClockLines.length ? { replaceManualClockLines } : {}),
        ...(isDate(clockChangeFrom) ? { clockChangeFrom } : {}),
        ...(removeSavedClocks ? { removeSavedClocks } : {}),
        ...(partial ? { allowPartial: true } : {}),
      };
      const command: ScheduleWorkbookCommand =
        action === "APPLY" && preview
          ? {
              ...target,
              action,
              previewId: preview.previewId,
              confirmNewShifts: confirmed,
              ...(identityFor === preview.previewId && preview.identityChanges?.canConfirm ? { confirmIdentityChanges: true } : {}),
            }
          : { ...target, action: "PREVIEW" };
      const controller = new AbortController();
      const attempt = { action, controller };
      const isCurrent = () => request.current === attempt && !controller.signal.aborted && reviewVersion === inputVersion.current;
      const discardPreview = () => {
        setPreview(undefined);
        setValue("confirmed", false);
        setValue("replaceManualClockLines", []);
      };
      request.current = attempt;
      setError(undefined);
      setPending(action);
      let timeout: ReturnType<typeof setTimeout> | undefined;
      if (action === "PREVIEW") {
        recentReviews.current = [...recentReviews.current.filter(time => Date.now() - time < REVIEW_WINDOW_MS), Date.now()];
        setReviewPending(true);
        timeout = setTimeout(() => {
          if (request.current !== attempt) return;
          if (isCurrent()) setError({ message: "A conferência demorou a responder. O arquivo continua selecionado. Tente novamente.", focusAlert: !automatic });
          request.current = null;
          controller.abort();
          setPending(undefined);
        }, REVIEW_TIMEOUT_MS);
      }
      try {
        const data = new FormData();
        data.set("purpose", "SCHEDULE_XLSX");
        data.set("command", JSON.stringify(command));
        data.set("file", file);
        const response = await fetch("/api/escalas/import", { method: "POST", body: data, signal: controller.signal });
        if (request.current !== attempt || controller.signal.aborted) return;
        if (response.status === 429) {
          const seconds = parseRetryAfterSeconds(response.headers.get("Retry-After")) ?? 60;
          setRetryUntil(Date.now() + seconds * 1000);
          if (isCurrent()) setError({ message: retryAfterInstruction(seconds), focusAlert: !automatic, rateLimited: true });
          return;
        }
        if (!isCurrent()) return;
        const result = await response.json().catch(() => null);
        if (!isCurrent()) return;
        if (response.status === 401) window.dispatchEvent(new Event("escalas:unlock-required"));
        if (!response.ok) {
          if (action === "APPLY" && response.status === 409 && result?.error?.code === "ESCALA_WORKBOOK_STALE") {
            setReviewPending(true);
            setValue("confirmed", false);
            return;
          }
          // Even a 422 can mean the catalogue or the inputs changed since the preview.
          if (action === "APPLY") discardPreview();
          const diagnostics = scheduleWorkbookDiagnosticsSchema.safeParse(result?.error?.details);
          setError({
            message:
              typeof result?.error?.message === "string" && result.error.message.trim() && response.status < 500
                ? result.error.message
                : workbookFailureMessage(action, response.status),
            diagnostics: diagnostics.success ? diagnostics.data : undefined,
            focusAlert: !automatic,
          });
          return;
        }
        if (action === "PREVIEW") {
          if (result?.absenceRequests !== undefined) {
            const requests = absenceRequestsSchema.safeParse(result.absenceRequests);
            const warnings = optionalDiagnostics.safeParse(result.absenceWarnings);
            const missingPeople = optionalDiagnostics.safeParse(result.missingPeopleWarnings);
            if (!requests.success || !warnings.success || !missingPeople.success) throw new Error("Não foi possível exibir os afastamentos da planilha.");
            focusNextPreview.current = false;
            discardPreview();
            setReviewPending(false);
            setAbsenceReview(previous => {
              const byMarking = new Map((previous?.requests ?? []).map(item => [absenceKey(item), item]));
              for (const item of requests.data) byMarking.set(absenceKey(item), item);
              return { requests: [...byMarking.values()], warnings: warnings.data, missingPeople: missingPeople.data };
            });
            return;
          }
          if (
            !result?.preview?.previewId ||
            !Array.isArray(result.preview.newShifts) ||
            !Array.isArray(result.preview.fixed) ||
            !Array.isArray(result.preview.dateRanges) ||
            !result.preview.dateRanges.length
          ) {
            setError({ message: workbookFailureMessage(action), focusAlert: !automatic });
            return;
          }
          const issues = optionalDiagnostics.safeParse(result.preview.publicationIssues);
          const markings = optionalDiagnostics.safeParse(result.preview.markingWarnings);
          const holidayRests = optionalDiagnostics.safeParse(result.preview.holidayRestWarnings);
          const absences = optionalDiagnostics.safeParse(result.preview.absenceWarnings);
          const missingPeople = optionalDiagnostics.safeParse(result.preview.missingPeopleWarnings);
          const ignored = optionalDiagnostics.safeParse(result.preview.ignoredRows);
          if (!issues.success || !markings.success || !holidayRests.success || !absences.success || !missingPeople.success || !ignored.success) {
            setError({ message: "Não foi possível mostrar os avisos. Tente conferir a planilha novamente.", focusAlert: !automatic });
            return;
          }
          const clockChoices = workbookManualClockChoicesSchema.safeParse(result.preview.manualClockChoices ?? []);
          if (!clockChoices.success) {
            setError({ message: "Não foi possível mostrar as opções de horário. Confira a planilha novamente.", focusAlert: !automatic });
            return;
          }
          const previouslySelected = preview?.manualClockChoices?.filter(item => replaceManualClockLines.includes(item.line)) ?? [];
          const newShiftKeys = (shifts: TurnoClockMarks[]) =>
            shifts
              .map(marks => marks.join(" "))
              .sort()
              .join("|");
          if (
            preview?.registersNewShifts !== result.preview.registersNewShifts ||
            newShiftKeys(preview?.newShifts ?? []) !== newShiftKeys(result.preview.newShifts)
          )
            setValue("confirmed", false);
          setReviewPending(false);
          setPreview({
            ...result.preview,
            publicationIssues: issues.data,
            markingWarnings: markings.data,
            holidayRestWarnings: holidayRests.data,
            absenceWarnings: absences.data,
            missingPeopleWarnings: missingPeople.data,
            ignoredRows: ignored.data,
            manualClockChoices: [...new Map([...previouslySelected, ...clockChoices.data].map(item => [item.line, item])).values()],
          });
        } else if (result?.workspace?.id === workspace.id && result.workspace.revision === workspace.revision + 1) {
          setLeftOut((preview?.missingPeopleWarnings?.general ?? []).map(item => item.title));
          discardPreview();
          setAbsenceReview(undefined);
          setValue("absenceDrafts", {});
          if (!onApplied(result.workspace)) {
            setError({
              message: `A planilha foi salva na revisão ${result.workspace.revision}, mas esta tela mudou. Abra o rascunho salvo para conferir; não reaplique o arquivo.`,
            });
          } else setCompleted(true);
        } else {
          discardPreview();
          setError({ message: workbookFailureMessage(action) });
        }
      } catch {
        if (isCurrent()) {
          if (action === "APPLY") discardPreview();
          setError({ message: workbookFailureMessage(action), focusAlert: !automatic });
        }
      } finally {
        if (timeout !== undefined) clearTimeout(timeout);
        if (request.current === attempt) {
          request.current = null;
          setPending(undefined);
        }
      }
    },
    [
      absenceConfirmations,
      active,
      busy,
      clockChangeFrom,
      completed,
      confirmed,
      disabled,
      file,
      identityFor,
      incompleteAbsences,
      onApplied,
      preview,
      partial,
      removeSavedClocks,
      replaceManualClockLines,
      reviewPending,
      reviewVersion,
      setValue,
      waitingForRetry,
      workspace.id,
      workspace.revision,
    ],
  );

  useEffect(() => {
    if (!active || !reviewPending || disabled || busy || waitingForRetry || !file || incompleteAbsences || error) return;
    const recent = recentReviews.current.filter(time => Date.now() - time < REVIEW_WINDOW_MS);
    const wait = recent.length >= AUTOMATIC_REVIEW_LIMIT ? recent[recent.length - AUTOMATIC_REVIEW_LIMIT] + REVIEW_WINDOW_MS - Date.now() : 0;
    const timer = setTimeout(() => void run("PREVIEW", true), Math.max(wait, REVIEW_DELAY_MS));
    return () => clearTimeout(timer);
  }, [active, busy, disabled, error, file, incompleteAbsences, reviewPending, run, waitingForRetry]);

  function cancelImport() {
    invalidatePreview();
    setReviewPending(false);
    setValue("file", undefined);
    setValue("partial", false);
    setPreview(undefined);
    setValue("confirmed", false);
    setAbsenceReview(undefined);
    setValue("absenceDrafts", {});
    setValue("replaceManualClockLines", []);
    if (fileInput.current) fileInput.current.value = "";
  }

  const checkButton = (
    <button
      type="button"
      className={buttonClass}
      disabled={disabled || busy || waitingForRetry || !file || completed || incompleteAbsences}
      onClick={() => void run("PREVIEW")}
    >
      Conferir mudanças
    </button>
  );

  const step = completed || (preview && !reviewPending) ? 2 : file ? 1 : 0;

  return (
    <details className={styles.workbookImport} aria-busy={busy} open>
      <summary className={styles.workbookToggle}>
        <FileSpreadsheet size={20} aria-hidden="true" />
        <span>Importar escala do Excel</span>
        <ChevronDown size={18} aria-hidden="true" className={styles.workbookChevron} />
      </summary>
      <div className={styles.workbookBody}>
        <ol className={flow.steps} aria-label="Etapas da importação">
          {["1. Escolher", "2. Conferir", "3. Aplicar"].map((label, index) => (
            <li key={label} aria-current={!completed && index === step ? "step" : undefined} data-done={completed || index < step || undefined}>
              {label}
            </li>
          ))}
        </ol>
        <div>
          <p className={styles.muted} id={helpId}>
            Envie o XLSX de folgas baixado aqui. Nada muda antes de você aplicar.
          </p>
          <details>
            <summary className={styles.disclosureTrigger}>Como preencher a planilha</summary>
            <ul className={styles.workbookList}>
              <li>Mantenha a matrícula como texto, inclusive os zeros à esquerda.</li>
              <li>Preencha “Horário proposto” para indicar trabalho com horário.</li>
              <li>Os dias e horários informados substituem as escolhas anteriores nas datas editáveis da planilha.</li>
              <li>FE retira a exceção de folga no feriado; marcar F no feriado exige aprovação.</li>
            </ul>
          </details>
        </div>
        <div className={styles.workbookFileRow}>
          <div className={styles.field}>
            <label className={styles.fieldLabel} htmlFor={fileId}>
              Planilha de folgas (.xlsx)
            </label>
            <input
              id={fileId}
              ref={fileInput}
              type="file"
              className={`${controlClass} ${importLayout.nativeFile} ${flow.dropZone}`}
              accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
              aria-invalid={error?.fileProblem || undefined}
              aria-describedby={error?.fileProblem ? `${helpId} ${errorId}` : helpId}
              disabled={disabled || applying}
              onChange={event => {
                const current = request.current;
                if (current?.action === "APPLY") return;
                if (current) {
                  request.current = null;
                  current.controller.abort();
                  setPending(undefined);
                }
                const next = event.target.files?.[0];
                invalidatePreview();
                setPreview(undefined);
                setValue("confirmed", false);
                setCompleted(false);
                setLeftOut([]);
                setAbsenceReview(undefined);
                setValue("absenceDrafts", {});
                setValue("replaceManualClockLines", []);
                setValue("partial", false);
                const fileMessage = !next
                  ? undefined
                  : !next.name.toLowerCase().endsWith(".xlsx")
                    ? "Esse arquivo não é uma planilha XLSX. Selecione a planilha baixada em Escalas."
                    : !next.size
                      ? "A planilha está vazia. Salve a planilha preenchida e selecione o novo arquivo."
                      : next.size > 512 * 1024
                        ? workbookFailureMessage("PREVIEW", 413)
                        : undefined;
                focusNextPreview.current = !fileMessage && Boolean(next);
                setReviewPending(!fileMessage && Boolean(next));
                if (fileMessage) {
                  event.currentTarget.value = "";
                  setValue("file", undefined);
                  setError({ message: fileMessage, fileProblem: true });
                } else {
                  setValue("file", next);
                  setError(undefined);
                }
              }}
            />
          </div>
          {checkButton}
        </div>
        {file && (
          <p className={importLayout.selectedFileName} aria-hidden="true">
            Selecionado: <bdi>{file.name}</bdi>
          </p>
        )}
        {disabled && <p className={styles.muted}>Salve ou descarte as mudanças abertas antes de importar.</p>}
        {(pending || (reviewPending && !disabled && !waitingForRetry && !incompleteAbsences && !error)) && (
          <p className={styles.feedbackText} role="status">
            {applying ? "Aplicando ao rascunho…" : pending ? "Conferindo a planilha…" : "Aguardando atualização da conferência."}
          </p>
        )}
        {waitingForRetry && !error && (
          <p className={styles.feedbackText} role="status">
            Aguardando a liberação da próxima conferência.
          </p>
        )}
        {error && (
          <WorkbookError id={errorId} {...error} message={error.rateLimited && !waitingForRetry ? "Você já pode tentar novamente." : error.message}>
            {error.diagnostics && !error.fileProblem ? (
              <WorkbookPartialChoice
                partial={partial}
                disabled={disabled || busy}
                problemLines={new Set(error.diagnostics.issues.map(issue => issue.line)).size}
                onCancel={cancelImport}
                onPartial={() => {
                  setValue("partial", true);
                  invalidatePreview();
                }}
              />
            ) : null}
          </WorkbookError>
        )}
        {completed && (
          <p className={`${styles.feedback} ${styles.feedbackSuccess}`} role="status">
            Planilha aplicada ao rascunho.
          </p>
        )}
        {completed && leftOut.length > 0 && (
          <div className={styles.stackSmall} role="status">
            <p>
              <strong>{leftOut.length === 1 ? "1 colaborador não veio na planilha." : `${leftOut.length} colaboradores não vieram na planilha.`}</strong> As
              folgas e os horários dessas pessoas ficaram como estavam, inclusive folgas sugeridas pelo sistema. Confira cada uma na grade.
            </p>
            <ul className={styles.workbookList}>
              {leftOut.slice(0, 30).map(title => (
                <li key={title}>{title}</li>
              ))}
            </ul>
            {leftOut.length > 30 && <p className={styles.muted}>E mais {leftOut.length - 30}.</p>}
          </div>
        )}
        {absenceReview && (
          <WorkbookAbsenceReview
            requests={absenceReview.requests}
            drafts={absenceDrafts}
            disabled={disabled || applying}
            reviewed={Boolean(preview) && !reviewPending}
            onChange={editAbsence}
          />
        )}
        {!preview && absenceReview?.missingPeople && <WorkbookRosterNotices missingPeople={absenceReview.missingPeople} />}
        {!preview && absenceReview?.warnings && (
          <details className={styles.disclosure}>
            <summary className={styles.disclosureTrigger}>Consultar marcações preservadas</summary>
            <WorkbookRosterNotices absences={absenceReview.warnings} />
          </details>
        )}
        {preview && (
          <section className={styles.workbookPreview} aria-labelledby={previewTitleId}>
            <div>
              <h3 id={previewTitleId} ref={previewHeading} tabIndex={-1} className={`${styles.sectionTitle} ${styles.feedbackFocus}`}>
                Prévia da importação
              </h3>
              <WorkbookPreviewPeriod dateRanges={preview.dateRanges} legacyPrefix={preview.legacyPrefix} />
            </div>
            {Boolean(preview.ignoredHiddenRows) && <WorkbookHiddenRowsNotice rows={preview.ignoredHiddenRows ?? 0} sectors={preview.ignoredHiddenSectors} />}
            <dl className={styles.workbookCounts}>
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
              <p className={styles.muted}>
                {preview.holidayRestRemovals === 1
                  ? "1 exceção de folga no feriado será retirada"
                  : `${preview.holidayRestRemovals} exceções de folga no feriado serão retiradas`}
                . As datas marcadas FE voltarão a aparecer como feriado fechado.
              </p>
            )}
            {!reviewPending && preview.clockChanges === 0 && !preview.manualClockChoices?.length && (
              <p className={styles.muted}>Nenhum horário será alterado. Se esperava uma mudança, confira a coluna “Horário proposto” na planilha.</p>
            )}
            {(preview.clockChanges > 0 || removeSavedClocks || isDate(clockChangeFrom)) && (
              <div className={styles.stackSmall}>
                <h4 className={styles.sectionTitle}>Mudança de horário</h4>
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
              <div className={styles.stackSmall}>
                <h4 className={styles.sectionTitle}>Horários diferentes das escolhas do rascunho</h4>
                <p className={styles.muted}>
                  Na planilha antiga, escolha as linhas em que deseja usar o “Horário proposto” no lugar do horário salvo. Isso só vale para dias já trabalhados
                  e que podem ser editados.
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
              <div className={styles.stackSmall}>
                <p className={styles.fieldLabel}>Horários sem código no catálogo global</p>
                <ul className={styles.workbookList}>
                  {preview.newShifts.map(marks => (
                    <li key={marks.join(" ")}>{markingLabel(marks)}</li>
                  ))}
                </ul>
                {preview.registersNewShifts === false ? (
                  <p className={styles.muted}>Peça à administração para cadastrar os horários listados e confira a planilha novamente.</p>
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
            <div className={styles.workbookFooter}>
              <p className={styles.muted}>Aplicar salva uma nova revisão do rascunho.</p>
              <button
                type="button"
                className={primaryClass}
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
              </button>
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
              <details className={styles.disclosure}>
                <summary className={styles.disclosureTrigger}>Ver marcações e linhas preservadas</summary>
                {preview.preserved > 0 && <p className={styles.muted}>Datas protegidas preservadas: {preview.preserved}.</p>}
                {preview.fixed.length > 0 && (
                  <details className={styles.disclosure}>
                    <summary className={styles.disclosureTrigger}>Folgas fixas identificadas ({preview.fixed.length})</summary>
                    <ul className={styles.workbookList}>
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
        )}
      </div>
    </details>
  );
}

export function WorkbookPreviewPeriod({ dateRanges, legacyPrefix }: Pick<ScheduleWorkbookPreview, "dateRanges" | "legacyPrefix">) {
  return (
    <div role="status">
      <p className={styles.muted}>
        <strong>Dias da importação:</strong>{" "}
        {dateRanges.map(({ from, to }) => (from === to ? displayDate(from) : `${displayDate(from)} a ${displayDate(to)}`)).join(", ")}. A grade e os arquivos da
        filial mostrarão este recorte.
        {!legacyPrefix && " Os demais dias ficam no histórico."}
      </p>
      {legacyPrefix && (
        <p className={styles.muted}>
          <strong>Transição de dezembro</strong>
          <br />
          Ao aplicar, serão retiradas as marcações editáveis de 01/12/2026 a 12/12/2026 somente das pessoas importadas. Quem não está na planilha mantém suas
          marcações. Marcações a retirar <strong>{legacyPrefix.cleared}</strong>. Registros protegidos a manter <strong>{legacyPrefix.protected}</strong>.
          {legacyPrefix.untouched ? (
            <>
              {" "}
              Marcações de pessoas fora da planilha a manter <strong>{legacyPrefix.untouched}</strong>.
            </>
          ) : null}
        </p>
      )}
    </div>
  );
}
