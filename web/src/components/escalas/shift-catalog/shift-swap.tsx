"use client";

import { useInfiniteQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useForm, useWatch } from "react-hook-form";
import type { EscalaEmployee, EscalaManualShiftOverride, EscalaWorkspace } from "@/lib/escalas/types";
import type { TurnoClockMarks, TurnoSwapPreviewDto, TurnoSwapRequest } from "@/lib/escalas/shift-catalog/contracts";
import { clockMinutes, isValidatorIntegrationCode, readTurnoClockMarks } from "@/lib/escalas/shift-catalog/domain";
import { canAssignCatalogShift } from "@/lib/escalas/shift-catalog/reference-choices";
import type { TurnoCatalogOptionsDto } from "@/lib/escalas/shift-catalog/flow-contracts";
import { turnoCatalogOptionsSchema } from "@/lib/escalas/shift-catalog/flow-contracts";
import { isDate, operationalDates } from "@/lib/escalas/dates";
import { holidayRestDates } from "@/lib/escalas/holidays/holiday-rest";
import { canStartShiftOnClosedSunday } from "@/lib/escalas/manual-roster-edit";
import { buttonClass, controlClass, Field, panelClass, primaryClass } from "../controls";
import { clock, displayDate } from "../workspace/workspace-model";
import { canDisplayEscalaAction, useEscalaClientAccess } from "../access-context";
import { employeeClockGroups } from "../team/employee-clock-choices";
import { rosterShiftOptions, rosterWorkShift } from "../roster/roster-model";
import styles from "../escalas.module.css";
import local from "./flow.module.css";
import { catalogError, catalogPost, catalogRequest } from "./client";
import { CatalogScope, revealCatalogError } from "./use-catalog-task";
import { validCatalogEntry } from "./catalog-entry";
import { ShiftSwapReviewFeedback, ShiftSwapSearchFeedback, shiftTimeLabel, type CurrentPayrollReference } from "./shift-swap-feedback";

type Props = {
  workspace: EscalaWorkspace;
  employee: EscalaEmployee;
  initialDate?: string;
  disabled: boolean;
  onApplied: (saved: EscalaWorkspace, date: string) => void;
  onClose: () => void;
};
type ShiftChoice = TurnoCatalogOptionsDto["entries"][number];
type RestoreRange = Pick<EscalaManualShiftOverride, "effectiveFrom" | "effectiveUntil">;
type RestorePreview = TurnoSwapPreviewDto & { restoresReference: true };
type SwapReview = { kind: "swap"; key: string; value: TurnoSwapPreviewDto } | { kind: "restore"; range: RestoreRange; value: RestorePreview };
type OptionsPage = TurnoCatalogOptionsDto & { entries: ShiftChoice[] };
type OptionsCursor = { cursor: string; loaded: OptionsPage[] };
type SwapValues = { from: string; rangeEnd: string | null; search: string; selection: string | null };

const choiceKey = (entry: ShiftChoice) => `code:${entry.code}`;
const choiceTarget = (entry: ShiftChoice) => ({ catalogCode: entry.code });
const sameRange = (left: RestoreRange, right: RestoreRange) => left.effectiveFrom === right.effectiveFrom && left.effectiveUntil === right.effectiveUntil;
const rangeLabel = ({ effectiveFrom, effectiveUntil }: RestoreRange) =>
  effectiveFrom === effectiveUntil ? displayDate(effectiveFrom) : `${displayDate(effectiveFrom)} a ${displayDate(effectiveUntil)}`;
const restoreTarget = ({ effectiveFrom, effectiveUntil }: RestoreRange) => ({ restoreReference: true, effectiveFrom, effectiveUntil }) as const;

function validPreview(
  result: TurnoSwapPreviewDto,
  request: Pick<TurnoSwapRequest, "workspaceId" | "expectedRevision" | "employeeId" | "effectiveFrom">,
  expectedUntil: string | undefined,
) {
  return (
    /^[a-f0-9]{64}$/.test(result.previewId) &&
    result.workspaceId === request.workspaceId &&
    result.expectedRevision === request.expectedRevision &&
    result.employeeId === request.employeeId &&
    result.effectiveFrom === request.effectiveFrom &&
    result.effectiveUntil === expectedUntil &&
    typeof result.continues === "boolean" &&
    Array.isArray(result.affected) &&
    Array.isArray(result.preserved) &&
    Array.isArray(result.validationIssues) &&
    (result.hasRemainingPlanErrors === undefined || typeof result.hasRemainingPlanErrors === "boolean") &&
    typeof result.canApply === "boolean" &&
    ["FULL_SCHEDULE", "NO_SCHEDULE"].includes(result.validationLevel)
  );
}

function validRestoreTarget(target: RestorePreview["target"]) {
  return (
    target &&
    typeof target.name === "string" &&
    Boolean(target.name.trim()) &&
    (target.code === null || (Number.isInteger(target.code) && target.code > 0)) &&
    Array.isArray(target.markings) &&
    target.markings.length === 4 &&
    target.markings.every(mark => typeof mark === "string") &&
    Boolean(readTurnoClockMarks(target.markings.join(" ")))
  );
}

function validShiftChoice(entry: unknown): entry is ShiftChoice {
  if (!entry || typeof entry !== "object") return false;
  const candidate = entry as Partial<ShiftChoice>;
  const valid =
    candidate.fromValidator === true
      ? typeof candidate.code === "number" &&
        isValidatorIntegrationCode(candidate.code) &&
        typeof candidate.name === "string" &&
        Array.isArray(candidate.markings) &&
        candidate.markings.length === 4 &&
        candidate.markings.every(mark => typeof mark === "string") &&
        Boolean(readTurnoClockMarks(candidate.markings.join(" ")))
      : validCatalogEntry(candidate);
  return valid && (candidate.unavailableReason === undefined || typeof candidate.unavailableReason === "string");
}
function validCurrentPayrollReference(reference: unknown): reference is CurrentPayrollReference {
  return (
    typeof reference === "object" &&
    reference !== null &&
    "code" in reference &&
    "markings" in reference &&
    typeof reference.code === "string" &&
    /^\d{4}$/.test(reference.code) &&
    isValidatorIntegrationCode(Number(reference.code)) &&
    Array.isArray(reference.markings) &&
    reference.markings.length === 4 &&
    reference.markings.every(mark => typeof mark === "string" && /^\d{2}:\d{2}$/.test(mark)) &&
    Boolean(readTurnoClockMarks(reference.markings.join(" ")))
  );
}

function shiftTimeDetails(markings: TurnoClockMarks) {
  const [start, firstEnd, secondStart, end] = markings.map(clockMinutes);
  if (
    start === null ||
    firstEnd === null ||
    secondStart === null ||
    end === null ||
    firstEnd <= start ||
    (end !== 0 && (secondStart < firstEnd || end <= secondStart))
  )
    return null;
  const separated = end !== 0;
  return {
    total: clock(firstEnd - start + (separated ? end - secondStart : 0)),
    interval: separated && secondStart > firstEnd ? `${markings[1]}–${markings[2]}` : null,
  };
}

/** Uma página seguinte só entra na lista quando continua a mesma consulta que a primeira. */
function continuesList([first, ...rest]: OptionsPage[], next: OptionsPage) {
  const current = next.currentPayrollReference;
  const known = new Set([first, ...rest].flatMap(page => page.entries.map(choiceKey)));
  return (
    first.context.effectiveUntil === next.context.effectiveUntil &&
    first.validatorSearchAvailable === next.validatorSearchAvailable &&
    (!current || (current.code === first.currentPayrollReference?.code && current.markings.join(" ") === first.currentPayrollReference.markings.join(" "))) &&
    !next.entries.some(entry => known.has(choiceKey(entry)))
  );
}

export function ShiftSwap(props: Props) {
  const access = useEscalaClientAccess();
  return (
    <CatalogScope allowed={canDisplayEscalaAction(access, "shift.manage", props.workspace.input.branchCode)}>
      <SwapSession key={`${props.workspace.id}:${props.workspace.revision}:${props.employee.id}:${props.initialDate ?? ""}`} {...props} />
    </CatalogScope>
  );
}

function SwapSession({ workspace, employee, initialDate, disabled, onApplied, onClose }: Props) {
  const holidays = holidayRestDates(workspace.input);
  const closedDates = new Set(workspace.input.policy.closedDates);
  const activeDates = operationalDates(workspace.input).filter(
    date => (!employee.activeFrom || date >= employee.activeFrom) && (!employee.activeUntil || date <= employee.activeUntil),
  );
  const lastDate = activeDates.at(-1);
  const dates = activeDates.filter(
    date =>
      !holidays.has(date) &&
      (!closedDates.has(date) || Boolean(lastDate && date < lastDate && canStartShiftOnClosedSunday(workspace.input, employee.id, date, holidays))),
  );
  const minDate = dates[0] ?? "",
    until = activeDates.at(-1) ?? "";
  const { control, setValue } = useForm<SwapValues>({
    defaultValues: { from: initialDate && dates.includes(initialDate) ? initialDate : minDate, rangeEnd: null, search: "", selection: null },
  });
  const [from, rangeEnd, search, selection] = useWatch({ control, name: ["from", "rangeEnd", "search", "selection"] });
  const closedStart = closedDates.has(from) && dates.includes(from);
  const effectiveUntil = closedStart ? (rangeEnd ?? until) : undefined;
  /** Aviso de espera cancelada e marca da última falha de busca já substituída por outra operação. */
  const [cancelled, setCancelled] = useState(""),
    [dismissed, setDismissed] = useState(0);
  const [settledSearch, setSettledSearch] = useState("");
  const previewing = useMutation({ gcTime: 0, mutationFn: ({ run }: { kind: SwapReview["kind"]; run: () => Promise<SwapReview> }) => run() });
  const applying = useMutation({ gcTime: 0, mutationFn: ({ run }: { restore: boolean; run: () => Promise<EscalaWorkspace> }) => run() });
  const queryClient = useQueryClient();
  const active = useRef<AbortController | null>(null);
  const errorRef = useRef<HTMLDivElement>(null);
  const fromRef = useRef<HTMLInputElement>(null),
    endRef = useRef<HTMLInputElement>(null),
    searchRef = useRef<HTMLInputElement>(null);
  const heading = useRef<HTMLHeadingElement>(null),
    reviewHeading = useRef<HTMLHeadingElement>(null);
  const opener = useRef<HTMLElement | null>(null);
  const restoreOpener = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    if (!opener.current && document.activeElement instanceof HTMLElement) opener.current = document.activeElement;
    heading.current?.scrollIntoView?.({ block: "nearest" });
    heading.current?.focus({ preventScroll: true });
  }, []);
  function restoreFocus() {
    const target = opener.current;
    if (target?.isConnected && !target.closest("[hidden], [inert]")) target.focus({ preventScroll: true });
  }
  const optionsValidation = turnoCatalogOptionsSchema.safeParse({
    workspaceId: workspace.id,
    expectedRevision: workspace.revision,
    employeeId: employee.id,
    effectiveFrom: from,
    effectiveUntil,
    search,
    cursor: "0",
    limit: 30,
  });
  const fieldErrors: Partial<Record<"effectiveFrom" | "effectiveUntil" | "search", string>> = {};
  if (!optionsValidation.success)
    for (const issue of optionsValidation.error.issues) {
      if (issue.path[0] === "effectiveFrom") fieldErrors.effectiveFrom = "Informe uma data inicial válida.";
      else if (issue.path[0] === "search") fieldErrors.search = "Use até 48 caracteres na busca.";
      else if (!issue.path.length) fieldErrors.effectiveFrom ??= "Escolha uma data inicial dentro do vínculo neste planejamento.";
    }
  if (from && (from < minDate || from > until)) fieldErrors.effectiveFrom = "Escolha uma data inicial dentro do vínculo neste planejamento.";
  else if (from && !dates.includes(from)) fieldErrors.effectiveFrom = "Escolha uma data da grade. Em domingo fechado, a folga já precisa estar registrada.";
  if (closedStart && (!effectiveUntil || effectiveUntil <= from || !activeDates.includes(effectiveUntil))) {
    fieldErrors.effectiveUntil = "Escolha uma data final da grade posterior ao domingo de início.";
  }
  const validOptions = optionsValidation.success && !Object.keys(fieldErrors).length;
  function validateFields() {
    const target = fieldErrors.effectiveFrom ? fromRef.current : fieldErrors.effectiveUntil ? endRef.current : fieldErrors.search ? searchRef.current : null;
    if (target) {
      target.scrollIntoView?.({ block: "center" });
      target.focus({ preventScroll: true });
    }
    return validOptions;
  }
  const scope = JSON.stringify([workspace.id, workspace.revision, employee.id, from, effectiveUntil, until, search]);
  const editable = !disabled && workspace.canEdit && workspace.status === "DRAFT" && canAssignCatalogShift(employee);
  const enabled = editable && dates.length > 0;

  async function requestOptions(currentCursor: string, signal: AbortSignal): Promise<OptionsPage> {
    const request = turnoCatalogOptionsSchema.safeParse({
      workspaceId: workspace.id,
      expectedRevision: workspace.revision,
      employeeId: employee.id,
      effectiveFrom: from,
      ...(effectiveUntil ? { effectiveUntil } : {}),
      search,
      cursor: currentCursor,
      limit: 30,
    });
    if (!request.success) throw new Error("Confira as datas e a busca antes de consultar turnos permitidos.");
    const query = new URLSearchParams(Object.entries(request.data).map(([key, value]) => [key, String(value)]));
    const result = await catalogRequest<TurnoCatalogOptionsDto>(`/api/escalas/turnos/opcoes?${query}`, { signal });
    const ctx = result.context;
    const next = result.nextCursor;
    const validatorEntries = result.validatorEntries ?? [];
    const current = result.currentPayrollReference;
    const invalidCursor =
      next !== null &&
      (typeof next !== "string" ||
        next === currentCursor ||
        !turnoCatalogOptionsSchema.safeParse({ ...request.data, cursor: next }).success ||
        (/^\d+$/.test(currentCursor) && /^\d+$/.test(next) && Number(next) <= Number(currentCursor)));
    if (
      !ctx ||
      ctx.workspaceId !== workspace.id ||
      ctx.revision !== workspace.revision ||
      ctx.employeeId !== employee.id ||
      ctx.effectiveFrom !== from ||
      !isDate(ctx.effectiveUntil) ||
      ctx.effectiveUntil < from ||
      ctx.effectiveUntil > until ||
      (effectiveUntil !== undefined && ctx.effectiveUntil !== effectiveUntil) ||
      !Array.isArray(result.entries) ||
      result.entries.some(entry => !validShiftChoice(entry) || entry.fromValidator) ||
      new Set(result.entries.map(choiceKey)).size !== result.entries.length ||
      !Array.isArray(validatorEntries) ||
      (currentCursor !== "0" && validatorEntries.length > 0) ||
      (result.validatorSearchAvailable !== undefined && typeof result.validatorSearchAvailable !== "boolean") ||
      (result.validatorSearchAvailable === false && validatorEntries.length > 0) ||
      validatorEntries.some(entry => !validShiftChoice(entry) || entry.fromValidator !== true) ||
      new Set(validatorEntries.map(choiceKey)).size !== validatorEntries.length ||
      (current !== undefined && !validCurrentPayrollReference(current)) ||
      invalidCursor
    )
      throw new Error("A lista não corresponde à pessoa, ao período ou à revisão atual. Consulte novamente.");
    return { ...result, entries: [...validatorEntries.filter(entry => entry.code !== Number(current?.code)), ...result.entries] };
  }
  // A busca digitada espera uma pausa antes de ser enviada.
  useEffect(() => {
    if (!search.trim()) return;
    const timer = window.setTimeout(() => setSettledSearch(search), 180);
    return () => window.clearTimeout(timer);
  }, [search]);
  const searchReady = !search.trim() || settledSearch === search;
  const queryKey = ["escalas", "turnos", "options", scope];
  const catalog = useInfiniteQuery({
    queryKey,
    queryFn: async ({ pageParam, signal }) => {
      const result = await requestOptions(pageParam.cursor, signal);
      if (pageParam.loaded.length && !continuesList(pageParam.loaded, result)) throw new Error("A lista mudou durante a paginação. Consulte novamente.");
      return result;
    },
    initialPageParam: { cursor: "0", loaded: [] } as OptionsCursor,
    getNextPageParam: (last, pages): OptionsCursor | undefined => (last.nextCursor ? { cursor: last.nextCursor, loaded: pages } : undefined),
    enabled: enabled && validOptions && searchReady,
    gcTime: 0,
    retry: false,
    refetchOnMount: "always",
    refetchOnReconnect: false,
    refetchOnWindowFocus: false,
  });
  const loaded = enabled && validOptions ? catalog.data : undefined;
  const firstPage = loaded?.pages[0];
  const entries = loaded?.pages.flatMap(page => page.entries) ?? [];
  const cursor = loaded && catalog.hasNextPage;
  const chosen = entries.find(entry => choiceKey(entry) === selection && !entry.unavailableReason);
  const savedRanges = workspace.input.employees.find(item => item.id === employee.id)?.manualShiftOverrides ?? [];
  const preview = previewing.data;
  const restoreReview = editable && preview?.kind === "restore" && savedRanges.some(range => sameRange(range, preview.range)) ? preview : null;
  const swapReview = enabled && preview?.kind === "swap" && preview.key === `${scope}:${selection}` ? preview : null;
  const currentPreview = restoreReview?.value ?? swapReview?.value;
  const showReview = currentPreview !== undefined;
  const busy = applying.isPending
    ? applying.variables.restore
      ? "Removendo alteração manual…"
      : "Salvando atribuição…"
    : previewing.isPending
      ? previewing.variables.kind === "restore"
        ? "Conferindo a volta ao horário de referência…"
        : "Conferindo efeito da atribuição…"
      : catalog.isFetching
        ? "Consultando turnos permitidos…"
        : "";
  const commandFailure = previewing.error ?? applying.error;
  const catalogFailure = catalog.isError && !catalog.isFetching && catalog.errorUpdatedAt > dismissed ? catalog.error : null;
  const error = cancelled || (commandFailure || catalogFailure ? catalogError(commandFailure ?? catalogFailure) : "");
  useEffect(() => {
    if (!showReview) return;
    reviewHeading.current?.focus({ preventScroll: true });
    reviewHeading.current?.scrollIntoView({ block: "nearest" });
  }, [showReview]);
  useLayoutEffect(() => {
    if (commandFailure && errorRef.current) revealCatalogError(errorRef.current);
  }, [commandFailure]);

  function abort() {
    active.current?.abort();
    active.current = null;
  }
  /** Descarta a conferência em curso ou concluída; o que for digitado depois precisa de nova prévia. */
  function invalidate() {
    abort();
    previewing.reset();
    applying.reset();
    setCancelled("");
  }
  const resetPreview = previewing.reset,
    resetApply = applying.reset;
  // biome-ignore lint/correctness/useExhaustiveDependencies: qualquer mudança na consulta descarta a escolha e a conferência.
  useEffect(() => {
    active.current?.abort();
    active.current = null;
    resetPreview();
    resetApply();
    setCancelled("");
    setValue("selection", null);
  }, [scope, enabled, validOptions, resetPreview, resetApply, setValue]);
  useEffect(
    () => () => {
      active.current?.abort();
      active.current = null;
    },
    [],
  );

  function invalidateChoice() {
    invalidate();
    setValue("selection", null);
  }
  /** Uma operação por vez; devolve o sinal que "Cancelar espera" e o fechamento abortam. */
  function start() {
    if (active.current || busy) return null;
    active.current = new AbortController();
    setCancelled("");
    setDismissed(catalog.errorUpdatedAt);
    return active.current;
  }
  const settle = (controller: AbortController) => () => {
    if (active.current === controller) active.current = null;
  };
  function cancelWait() {
    const restoring = applying.isPending && applying.variables.restore;
    abort();
    if (previewing.isPending || restoring) previewing.reset();
    applying.reset();
    void queryClient.cancelQueries({ queryKey });
    setCancelled("Espera cancelada. Confira o estado antes de repetir uma operação de gravação.");
  }
  function loadMore() {
    if (!enabled || !cursor || busy) return;
    invalidate();
    setDismissed(catalog.errorUpdatedAt);
    void catalog.fetchNextPage();
  }
  const context = { workspaceId: workspace.id, expectedRevision: workspace.revision, employeeId: employee.id };
  function requestPreview() {
    if (!enabled || !validateFields() || !chosen) return;
    const controller = start();
    if (!controller) return;
    const request = { ...context, ...choiceTarget(chosen), effectiveFrom: from, effectiveUntil };
    const key = `${scope}:${selection}`,
      expectedUntil = firstPage?.context.effectiveUntil;
    applying.reset();
    previewing.mutate(
      {
        kind: "swap",
        run: async () => {
          const result = await catalogPost<TurnoSwapPreviewDto>("/api/escalas/turnos", { action: "PREVIEW_SWAP", ...request }, controller.signal);
          if (
            !validPreview(result, request, expectedUntil) ||
            result.restoresReference === true ||
            !validShiftChoice(result.target) ||
            choiceKey(result.target) !== choiceKey(chosen) ||
            JSON.stringify(result.target.markings) !== JSON.stringify(chosen.markings)
          )
            throw new Error("A prévia não corresponde à atribuição escolhida. Confira novamente.");
          return { kind: "swap", key, value: result };
        },
      },
      { onSettled: settle(controller) },
    );
  }
  function requestRestore(range: RestoreRange) {
    if (!editable || !savedRanges.some(saved => sameRange(saved, range))) return;
    const controller = start();
    if (!controller) return;
    const request = { ...context, ...restoreTarget(range) };
    applying.reset();
    previewing.mutate(
      {
        kind: "restore",
        run: async () => {
          const result = await catalogPost<RestorePreview>("/api/escalas/turnos", { action: "PREVIEW_SWAP", ...request }, controller.signal);
          if (!validPreview(result, request, range.effectiveUntil) || result.restoresReference !== true || !validRestoreTarget(result.target))
            throw new Error("A prévia não corresponde à alteração manual escolhida. Confira novamente.");
          return { kind: "restore", range, value: result };
        },
      },
      { onSettled: settle(controller) },
    );
  }
  function apply() {
    if (!currentPreview?.canApply) return;
    const target = restoreReview
      ? restoreTarget(restoreReview.range)
      : chosen && validateFields()
        ? { ...choiceTarget(chosen), effectiveFrom: from, effectiveUntil }
        : null;
    if (!target) return;
    const controller = start();
    if (!controller) return;
    const reviewed = currentPreview,
      restore = Boolean(restoreReview);
    applying.mutate(
      {
        restore,
        run: async () => {
          const result = await catalogPost<EscalaWorkspace>(
            "/api/escalas/turnos",
            { action: "APPLY_SWAP", ...context, ...target, previewId: reviewed.previewId, confirm: true },
            controller.signal,
          );
          if (result.id !== workspace.id || result.revision !== workspace.revision + 1 || result.input?.branchCode !== workspace.input.branchCode)
            throw new Error("A gravação não foi confirmada. Atualize o planejamento antes de repetir.");
          return result;
        },
      },
      {
        onSuccess: saved => {
          previewing.reset();
          restoreFocus();
          onApplied(saved, reviewed.affected.map(day => day.date).sort()[0] ?? reviewed.effectiveFrom);
        },
        // Uma remoção recusada precisa ser conferida de novo.
        onError: () => {
          if (restore) previewing.reset();
        },
        onSettled: settle(controller),
      },
    );
  }
  const savedDay = workspace.input.assignments.find(day => day.employeeId === employee.id && day.date === from && day.kind === "WORK");
  const originalId = savedDay?.shiftId ?? (from && rosterWorkShift(workspace.input, employee, from));
  const original = employeeClockGroups(
    originalId ? workspace.input.shifts.filter(shift => shift.id === originalId) : rosterShiftOptions(workspace.input.shifts, employee, from),
  );
  const details = currentPreview ? shiftTimeDetails(currentPreview.target.markings) : null;
  return (
    <section className={panelClass} aria-label={`Atribuir turno cadastrado a ${employee.name}`}>
      <div className={styles.header}>
        <div>
          <h3 ref={heading} tabIndex={-1} className={`${styles.sectionTitle} ${styles.feedbackFocus}`}>
            Alterar horário
          </h3>
          <p className={styles.muted}>
            {employee.registration} - {employee.name}
          </p>
        </div>
        <button
          type="button"
          className={buttonClass}
          disabled={Boolean(busy)}
          onClick={() => {
            restoreFocus();
            onClose();
          }}
        >
          Fechar
        </button>
      </div>
      {error && (
        <div ref={errorRef} role="alert" tabIndex={-1} aria-label="Problemas na atribuição de turno" className={`${styles.errorText} ${styles.feedbackFocus}`}>
          <p>
            <strong>Confira a atribuição de turno</strong>
          </p>
          <p>{error}</p>
        </div>
      )}
      <p className={styles.muted}>
        <strong>{savedDay ? "Horário salvo na data inicial:" : "Horário de referência na data inicial:"}</strong>{" "}
        {original.map(group => group.title).join(" · ") || "Sem horário informado"}
      </p>
      {savedRanges.length > 0 && (
        <div hidden={showReview} className={styles.stackSmall}>
          <div>
            <h4>Alterações manuais salvas</h4>
            <p className={styles.muted}>
              Remova uma vigência para voltar ao horário de referência, sem cadastrar ou atribuir outro código. Confira o efeito antes de salvar.
            </p>
          </div>
          <ul className={local.rows}>
            {savedRanges.map(range => (
              <li key={range.effectiveFrom}>
                <p>
                  {rangeLabel(range)} · {shiftTimeLabel(range.markings)}
                  {range.continues && " · Vigência contínua"}
                </p>
                <button
                  type="button"
                  className={buttonClass}
                  disabled={!editable || Boolean(busy)}
                  onClick={event => {
                    restoreOpener.current = event.currentTarget;
                    requestRestore(range);
                  }}
                >
                  Conferir remoção de {rangeLabel(range)}
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
      <div className={styles.stackSmall} hidden={!enabled || showReview}>
        <Field label="Aplicar a partir de" error={fieldErrors.effectiveFrom}>
          {id => (
            <input
              id={id}
              ref={fromRef}
              type="date"
              min={minDate}
              max={until}
              className={controlClass}
              value={from}
              disabled={!enabled}
              onChange={event => {
                invalidateChoice();
                setValue("rangeEnd", null);
                setValue("from", event.target.value);
              }}
            />
          )}
        </Field>
        {closedStart && (
          <Field label="Aplicar até" error={fieldErrors.effectiveUntil}>
            {id => (
              <input
                id={id}
                ref={endRef}
                type="date"
                min={activeDates.find(date => date > from)}
                max={until}
                className={controlClass}
                value={effectiveUntil}
                disabled={!enabled}
                onChange={event => {
                  invalidateChoice();
                  setValue("rangeEnd", event.target.value);
                }}
              />
            )}
          </Field>
        )}
        <p className={styles.muted}>
          {closedStart
            ? "A folga de domingo será mantida. O novo horário terá vigência desde essa data, mas só será aplicado nos dias trabalhados e editáveis."
            : "Escolha no catálogo global. Uma folga pode ser a data de início e fica preservada. O novo horário permanece até a próxima alteração, respeitando o fim do vínculo."}
        </p>
        <Field label="Buscar horário pelo código ou pelas horas" error={fieldErrors.search}>
          {id => (
            <input
              id={id}
              ref={searchRef}
              type="search"
              maxLength={48}
              className={controlClass}
              value={search}
              disabled={!enabled}
              onChange={event => {
                invalidateChoice();
                setValue("search", event.target.value);
              }}
            />
          )}
        </Field>
        {firstPage && (
          <ShiftSwapSearchFeedback
            validatorSearchAvailable={firstPage.validatorSearchAvailable}
            empty={!entries.length && !cursor}
            searching={Boolean(search.trim())}
            currentPayrollReference={firstPage.currentPayrollReference}
            quiet={Boolean(busy || error)}
          />
        )}
        {entries.length > 0 && (
          <fieldset className={local.filterOptions}>
            <legend className={styles.fieldLabel}>Novo turno</legend>
            <ul className={local.rows}>
              {entries.map(entry => {
                const unavailable = entry.unavailableReason;
                return (
                  <li key={choiceKey(entry)}>
                    <label className={styles.check}>
                      <input
                        type="radio"
                        className={styles.checkInput}
                        name={`permitted-${employee.id}`}
                        disabled={!enabled || Boolean(busy) || Boolean(unavailable)}
                        checked={selection === choiceKey(entry)}
                        onChange={() => {
                          setValue("selection", choiceKey(entry));
                          previewing.reset();
                        }}
                      />
                      <span>
                        {entry.validatorCodeText ?? entry.code} · {shiftTimeLabel(entry.markings)}
                        {entry.fromValidator && " · Código da folha"}
                        {unavailable && <span className={`block ${styles.muted}`}>{unavailable}</span>}
                      </span>
                    </label>
                  </li>
                );
              })}
            </ul>
          </fieldset>
        )}
        {cursor && (
          <button type="button" className={buttonClass} disabled={!enabled || Boolean(busy)} onClick={loadMore}>
            Carregar mais turnos
          </button>
        )}
        <div className={styles.actions}>
          {error && !loaded && (
            <button
              type="button"
              className={buttonClass}
              disabled={!enabled || Boolean(busy)}
              onClick={() => {
                if (!validateFields()) return;
                invalidateChoice();
                void catalog.refetch();
              }}
            >
              Consultar turnos permitidos novamente
            </button>
          )}
          <button type="button" className={primaryClass} disabled={!enabled || Boolean(busy) || !chosen} onClick={requestPreview}>
            Conferir troca de turno
          </button>
        </div>
      </div>
      {showReview && (
        <div className={styles.stackSmall}>
          <h4 ref={reviewHeading} tabIndex={-1} className={styles.feedbackFocus}>
            {restoreReview ? "Conferir remoção da alteração manual" : "Conferir troca de turno"}
          </h4>
          <p>
            {restoreReview
              ? "O horário de referência volta a valer nas datas editáveis desta vigência. Dias protegidos são preservados."
              : currentPreview.validationLevel === "NO_SCHEDULE"
                ? "Altera a referência de horário; não cria dias de trabalho nem folgas."
                : "Confira os dias afetados e preservados antes de salvar."}
          </p>
          <p>
            <strong>{restoreReview ? "Horário de referência:" : "Novo horário:"}</strong> {shiftTimeLabel(currentPreview.target.markings)}
            {details?.interval && ` · Intervalo ${details.interval}`}
            {details && ` · Total do dia ${details.total}`}
          </p>
          <p>
            <strong>Nesta grade:</strong>{" "}
            {restoreReview
              ? rangeLabel(restoreReview.range)
              : `${displayDate(from)} a ${displayDate(currentPreview.effectiveUntil ?? until)}. ${currentPreview.continues ? "O horário segue vigente para os próximos planejamentos compatíveis." : "A vigência respeita o fim do vínculo e as trocas já programadas."}`}
          </p>
          <p>
            {currentPreview.affected.length} {currentPreview.affected.length === 1 ? "dia" : "dias"} com troca · {currentPreview.preserved.length}{" "}
            {currentPreview.preserved.length === 1 ? "dia mantido" : "dias mantidos"}.
          </p>
          <ShiftSwapReviewFeedback {...currentPreview} />
          {!currentPreview.affected.length && currentPreview.validationLevel === "FULL_SCHEDULE" && currentPreview.canApply && (
            <p>
              {restoreReview
                ? "Nenhum dia trabalhado será alterado; apenas a vigência manual será removida."
                : "Nenhum dia trabalhado pode ser alterado nessa vigência. O novo horário ficará como referência para os dias editáveis."}
            </p>
          )}
          {currentPreview.affected.length > 0 && (
            <details>
              <summary className={styles.disclosureTrigger}>Dias afetados</summary>
              <ul>
                {currentPreview.affected.map(day => (
                  <li key={day.date}>
                    {displayDate(day.date)} · {day.previousCatalogCode ?? "Referência local"} → {day.nextCatalogCode ?? "Horário da filial"}
                  </li>
                ))}
              </ul>
            </details>
          )}
          {currentPreview.preserved.length > 0 && (
            <details>
              <summary className={styles.disclosureTrigger}>Dias preservados</summary>
              <ul>
                {currentPreview.preserved.map(day => (
                  <li key={`${day.date}:${day.reason}`}>
                    {displayDate(day.date)} ·{" "}
                    {
                      (
                        {
                          LOCKED: "Bloqueado",
                          MANUAL: "Ajuste manual",
                          ABSENCE: "Afastamento",
                          OFF: "Folga",
                          HOLIDAY: "Feriado",
                          NO_SHIFT: "Sem turno",
                        } as const
                      )[day.reason]
                    }
                  </li>
                ))}
              </ul>
            </details>
          )}
          <div className={styles.actions}>
            <button type="button" className={primaryClass} disabled={Boolean(busy) || !currentPreview.canApply} onClick={apply}>
              {restoreReview ? "Confirmar remoção da alteração manual" : "Salvar troca de turno"}
            </button>
            <button
              type="button"
              className={buttonClass}
              disabled={Boolean(busy)}
              onClick={() => {
                invalidate();
                requestAnimationFrame(() => (restoreReview ? restoreOpener.current : searchRef.current)?.focus());
              }}
            >
              Voltar à escolha
            </button>
          </div>
        </div>
      )}
      {busy && (
        <p role="status">
          {busy}{" "}
          <button type="button" className={buttonClass} onClick={cancelWait}>
            Cancelar espera
          </button>
        </p>
      )}
      {!enabled && (
        <p className={styles.muted}>
          {disabled ? "Salve o rascunho antes de trocar o turno." : "A troca exige um rascunho editável e um colaborador com horário informado no período."}
        </p>
      )}
    </section>
  );
}
