"use client";

import { clientErrorMessage } from "@/lib/api/client-error-message";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { EscalaWorkspace } from "@/lib/escalas/types";
import type { TurnoCatalogEntryDto, TurnoCatalogPageDto, TurnoCatalogSyncResult } from "@/lib/escalas/shift-catalog/contracts";
import type { TurnoExportFormat } from "@/lib/escalas/shift-catalog/domain";
import { turnoExportToday } from "@/lib/escalas/shift-catalog/export-period";
import type { TurnoFlowFilters, TurnoSelectionManifestDto } from "@/lib/escalas/shift-catalog/flow-contracts";
import type { WorkspaceSummary } from "../use-escalas-workspace";
import { planPeriod } from "../plan-selector";
import { useCatalogTask } from "./use-catalog-task";
import { catalogBytes, catalogError, catalogPost, catalogRequest, requiresNewExportReview } from "./client";
import { appendConsultedCatalogPage, chosenReference, confirmManifest, emptyFilters, expectedBytes, filteredCatalog, filterPeople, flowPeople, intersectSelection, isCurrentTurnoReview, selectionRequest } from "./flow-model";

type Format = TurnoExportFormat;
const reviewExpired = "A conferência expirou. Use “Conferir seleção para arquivo” para liberar os downloads novamente.";
export const EXPORT_PAGE_SIZE = 20;

export function useExportFlow(plans: WorkspaceSummary[], disabled: boolean, canDefine: boolean) {
  const task = useCatalogTask();
  const cancelTask = task.invalidate, reportError = task.reportError;
  const [mode, setMode] = useState<"CATALOG" | "EMPLOYEES">("CATALOG"), [scope, setScope] = useState<"ALL" | "USED">("ALL");
  const [period, setPeriod] = useState(() => plans[0] ? planPeriod(plans[0]).key : new Date().toLocaleDateString("sv-SE", { timeZone: "America/Sao_Paulo" }).slice(0, 7));
  const periodRef = useRef<HTMLInputElement>(null);
  const periodError = /^\d{4}-(0[1-9]|1[0-2])$/.test(period) && Number(period.slice(0, 4)) >= 2026 ? "" : "Informe um mês válido a partir de janeiro de 2026.";
  const [sources, setSources] = useState<Record<string, string>>({});
  const [loaded, setLoaded] = useState<EscalaWorkspace[]>([]), [entries, setEntries] = useState<TurnoCatalogEntryDto[]>([]), [complete, setComplete] = useState(false);
  const [filters, setFilters] = useState<TurnoFlowFilters>(emptyFilters), [selected, setSelected] = useState<string[]>([]), [choices, setChoices] = useState<Record<string, string>>({}), [page, setPage] = useState(0);
  const [manifest, setManifest] = useState<TurnoSelectionManifestDto | null>(null), [acceptOmissions, setAcceptOmissions] = useState(false), [confirmSync, setConfirmSync] = useState(false);
  const [files, setFiles] = useState<Partial<Record<Format, string>>>({}), [notice, setNotice] = useState("");
  const urls = useRef<Partial<Record<Format, string>>>({});
  const relational = mode === "EMPLOYEES" || scope === "USED";
  const summaries = plans.filter(plan => planPeriod(plan).key === period);
  const groups = [...new Set(summaries.map(plan => planPeriod(plan).branch))].sort();
  const selectedPlans = summaries.filter(plan => sources[planPeriod(plan).branch] === plan.id);
  const sourceKey = JSON.stringify(plans.map(plan => [plan.id, plan.revision, planPeriod(plan).branch, planPeriod(plan).key]).sort());
  // Status/consent/download state does not change eligibility; a new local date can.
  const today = turnoExportToday();
  const people = useMemo(() => flowPeople(loaded, entries, today), [loaded, entries, today]);
  const matchingPeople = useMemo(() => filterPeople(people, filters), [people, filters]);
  const matchingEntries = useMemo(() => filteredCatalog(entries, people, filters, scope), [entries, people, filters, scope]);
  const keys = useMemo(() => mode === "CATALOG" ? matchingEntries.map(entry => String(entry.code)) : matchingPeople.map(person => person.key), [mode, matchingEntries, matchingPeople]);
  const unavailableChoices = useMemo(() => {
    if (mode !== "EMPLOYEES" || !selected.length) return false;
    const selection = new Set(selected);
    return matchingPeople.some(person => selection.has(person.key) && !person.conflictingWork && person.references.length > 1 && !chosenReference(person, choices, filters));
  }, [mode, selected, matchingPeople, choices, filters]);
  const pages = Math.max(1, Math.ceil(keys.length / EXPORT_PAGE_SIZE)), currentPage = Math.min(page, pages - 1), visibleKeys = keys.slice(currentPage * EXPORT_PAGE_SIZE, (currentPage + 1) * EXPORT_PAGE_SIZE);
  const releaseFiles = useCallback(() => { Object.values(urls.current).forEach(url => { if (url) URL.revokeObjectURL(url); }); urls.current = {}; setFiles({}); }, []);
  const invalidate = useCallback(() => { cancelTask(); setManifest(null); setAcceptOmissions(false); setConfirmSync(false); releaseFiles(); }, [cancelTask, releaseFiles]);
  const rejectReview = useCallback((message: string, focus = false) => { invalidate(); setNotice(""); reportError(message, focus); }, [invalidate, reportError]);
  const resetData = useCallback(() => { invalidate(); setComplete(false); setLoaded([]); setEntries([]); setSelected([]); setChoices({}); setFilters(emptyFilters()); setPage(0); setNotice(""); }, [invalidate]);
  const previousSources = useRef(sourceKey);
  useEffect(() => { if (previousSources.current !== sourceKey) { previousSources.current = sourceKey; resetData(); setSources({}); } }, [sourceKey, resetData]);
  useEffect(() => { if (disabled) invalidate(); }, [disabled, invalidate]);
  useEffect(() => () => { Object.values(urls.current).forEach(url => { if (url) URL.revokeObjectURL(url); }); }, []);
  useEffect(() => {
    if (!manifest) return;
    const expiresAt = Date.parse(manifest.expiresAt);
    let timer: ReturnType<typeof setTimeout>;
    const checkDeadline = () => {
      clearTimeout(timer);
      const delay = expiresAt - Date.now();
      if (delay > 0) timer = setTimeout(checkDeadline, Math.min(delay, 2_147_483_647));
      else rejectReview(reviewExpired);
    };
    checkDeadline();
    window.addEventListener("pageshow", checkDeadline);
    document.addEventListener("visibilitychange", checkDeadline);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("pageshow", checkDeadline);
      document.removeEventListener("visibilitychange", checkDeadline);
    };
  }, [manifest, rejectReview]);

  async function consult() {
    if (disabled || relational && (!selectedPlans.length || selectedPlans.length > 50)) return;
    if (periodError) { periodRef.current?.scrollIntoView({ block: "center" }); periodRef.current?.focus({ preventScroll: true }); return; }
    resetData();
    await task.run("Consultando catálogo e referências…", async signal => {
      const catalogue: TurnoCatalogEntryDto[] = [], codes = new Set<number>(), cursors = new Set<string>(); let cursor = "0";
      for (;;) {
        signal.throwIfAborted();
        const result = await catalogRequest<TurnoCatalogPageDto>(`/api/escalas/turnos?${new URLSearchParams({ limit: "100", cursor })}`, { signal });
        appendConsultedCatalogPage(catalogue, codes, result.entries, Number(cursor));
        if (result.nextCursor === null) break;
        if (!/^\d+$/.test(result.nextCursor) || Number(result.nextCursor) <= Number(cursor) || cursors.has(result.nextCursor)) throw new Error("A paginação do catálogo não foi confirmada.");
        cursor = result.nextCursor; cursors.add(cursor);
      }
      const workspaces: EscalaWorkspace[] = [];
      if (relational) for (const plan of selectedPlans) {
        const value = await catalogRequest<EscalaWorkspace>(`/api/escalas?id=${encodeURIComponent(plan.id)}`, { signal });
        if (value.id !== plan.id || value.revision !== plan.revision || planPeriod(value).branch !== planPeriod(plan).branch || planPeriod(value).key !== period) throw new Error("Uma fonte ou revisão mudou. Atualize os planejamentos e confira novamente.");
        workspaces.push(value);
      }
      return { catalogue, workspaces };
    }, result => { setEntries(result.catalogue); setLoaded(result.workspaces); setComplete(true); setNotice("Consulta completa. Marque os itens que entrarão no arquivo."); });
  }

  function changeFilters(next: TurnoFlowFilters) {
    invalidate(); setFilters(next); setPage(0);
    const filtered = filterPeople(people, next);
    const nextKeys = mode === "CATALOG" ? filteredCatalog(entries, people, next, scope).map(entry => String(entry.code)) : filtered.map(person => person.key);
    const retained = intersectSelection(selected, nextKeys); setSelected(retained);
    const byKey = new Map(filtered.map(person => [person.key, person])), codes = new Set(next.catalogCodes);
    setChoices(previous => Object.fromEntries(Object.entries(previous).filter(([key, id]) => byKey.get(key)?.references
      .some(ref => ref.shiftId === id && (!codes.size || ref.code !== null && codes.has(ref.code))))));
    setNotice(selected.length > retained.length ? `${selected.length - retained.length} item(ns) retirado(s) da seleção por incompatibilidade com os filtros. Confira novamente.` : "Filtros alterados. Confira a seleção novamente.");
  }
  function changeSelected(next: string[]) { invalidate(); setSelected(next); setNotice(""); }
  async function preview() {
    if (disabled || !complete || !selected.length || manifest) return;
    invalidate();
    try {
      const request = selectionRequest(mode, scope, period, loaded, entries, filters, selected, choices);
      await task.run("Conferindo seleção e revisões…", async signal => confirmManifest(await catalogPost<TurnoSelectionManifestDto>("/api/escalas/turnos/export/manifest", request, signal), request, entries), value => { setManifest(value); if (value.blockers.length) task.reportError(value.blockers.map(blocker => blocker.message).join(" "), true); }, { focusOnError: true });
    } catch (cause) { task.reportError(clientErrorMessage(cause, "Confira a seleção."), true); }
  }
  function confirmReviewDeadline(reviewed: TurnoSelectionManifestDto) {
    if (isCurrentTurnoReview(reviewed)) return true;
    rejectReview(reviewExpired, true);
    return false;
  }

  async function loadUnderReview<T>(signal: AbortSignal, load: () => Promise<T>): Promise<T> {
    try { return await load(); }
    catch (cause) {
      if (!signal.aborted && requiresNewExportReview(cause)) rejectReview(catalogError(cause), true);
      throw cause;
    }
  }

  function canActivateFile(format: Format, url: string): boolean {
    return Boolean(!disabled && manifest && !manifest.catalogPreparation && !manifest.blockers.length
      && (!manifest.omissions.length || acceptOmissions) && urls.current[format] === url
      && confirmReviewDeadline(manifest));
  }

  async function prepareFile(format: Format) {
    if (disabled || !manifest || manifest.catalogPreparation || manifest.blockers.length || manifest.omissions.length && !acceptOmissions) return;
    if (!confirmReviewDeadline(manifest)) return;
    const expected = expectedBytes(manifest, format);
    const old = urls.current[format]; if (old) URL.revokeObjectURL(old);
    const remaining = { ...urls.current }; delete remaining[format]; urls.current = remaining; setFiles(remaining);
    const query = new URLSearchParams({ manifestId: manifest.manifestId, format, acceptOmissions: String(acceptOmissions) });
    await task.run("Preparando arquivo conferido…", signal => loadUnderReview(signal,
      () => catalogBytes(`/api/escalas/turnos/export?${query}`, signal)), bytes => {
      if (!confirmReviewDeadline(manifest)) return;
      if (!expected.length || bytes.length !== expected.length || bytes.some((value, i) => value !== expected[i])) throw new Error("O arquivo recebido difere das linhas conferidas. Nenhum download foi liberado; confira novamente.");
      const url = URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type: "text/plain;charset=utf-8" }));
      urls.current = { ...urls.current, [format]: url }; setFiles(urls.current);
    }, { focusOnError: true });
  }
  async function finalizeCodes() {
    if (disabled || !canDefine || !manifest?.catalogPreparation || manifest.blockers.length || !manifest.rows.length
      || manifest.mode === "CATALOG" && manifest.context.scope === "ALL"
      || manifest.omissions.length && !acceptOmissions) return;
    const reviewed = manifest;
    if (!confirmReviewDeadline(reviewed)) return;
    await task.run("Fixando os códigos da primeira emissão…", async signal => {
      const result = await loadUnderReview(signal, () => catalogPost<TurnoSelectionManifestDto>("/api/escalas/turnos/export/manifest", {
        action: "FINALIZE_CODES", manifestId: reviewed.manifestId, confirm: true, acceptOmissions,
      }, signal));
      const value = confirmManifest(result, reviewed.context, entries);
      if (value.catalogPreparation || value.selectionDigest !== reviewed.selectionDigest) throw new Error("A emissão não corresponde à seleção conferida. Atualize antes de baixar.");
      return value;
    }, value => {
      setManifest(value);
      setNotice("Códigos definitivos. Os arquivos podem ser preparados com a seleção conferida.");
      window.dispatchEvent(new Event("escalas:catalog-sealed"));
    }, { focusOnError: true });
  }
  async function syncMissing() {
    if (disabled || !canDefine || !confirmSync || !manifest || manifest.mode !== "EMPLOYEES" || !confirmReviewDeadline(manifest)) return;
    const bySource = new Map<string, Set<string>>();
    for (const omission of manifest.omissions.filter(item => item.reason === "CATALOG_REQUIRED")) {
      const person = people.find(row => row.workspaceId === omission.workspaceId && row.employeeId === omission.employeeId);
      const shift = person && chosenReference(person, choices, filters);
      if (!person || !shift) { task.reportError("Uma referência está indisponível. Confira a seleção antes de cadastrar.", true); return; }
      const group = bySource.get(person.workspaceId) ?? new Set<string>(); group.add(shift); bySource.set(person.workspaceId, group);
    }
    const payload = [...bySource].flatMap(([workspaceId, ids]) => { const source = loaded.find(item => item.id === workspaceId); return source ? [{ workspaceId, expectedRevision: source.revision, localShiftIds: [...ids] }] : []; });
    if (!payload.length || payload.some(source => source.localShiftIds.length > 120)) { task.reportError("Selecione referências válidas, até 120 por fonte, antes de cadastrar.", true); return; }
    const failureMessage = "O cadastro não foi confirmado. Consulte o catálogo antes de repetir; uma gravação já aceita não é desfeita pelo cancelamento.";
    let failed = false;
    const confirmed = await task.run("Cadastrando referências confirmadas…", signal => catalogPost<TurnoCatalogSyncResult>("/api/escalas/turnos", { action: "SYNC", confirm: true, sources: payload }, signal), result => { resetData(); setNotice(`${result.createdCount} referência(s) cadastrada(s); ${result.unchangedCount} já existente(s). Consulte e confira novamente.`); }, { focusOnError: true, onError: () => { failed = true; resetData(); return failureMessage; } });
    if (!confirmed && !failed) { resetData(); task.setError(failureMessage); }
  }
  return { task, mode, scope, period, periodRef, periodError, sources, loaded, entries, complete, filters, selected, choices, manifest, acceptOmissions, confirmSync, files, notice,
    relational, summaries, groups, selectedPlans, people, matchingPeople, matchingEntries, keys, pages, currentPage, visibleKeys,
    consult, preview, prepareFile, canActivateFile, finalizeCodes, syncMissing, changeFilters, changeSelected, setPage, setConfirmSync,
    setMode: (value: "CATALOG" | "EMPLOYEES") => { resetData(); setMode(value); },
    setScope: (value: "ALL" | "USED") => { resetData(); setScope(value); },
    setPeriod: (value: string) => { resetData(); setSources({}); setPeriod(value); },
    setSource: (branch: string, id: string) => { resetData(); setSources(previous => ({ ...previous, [branch]: id })); },
    setChoice: (key: string, id: string) => { invalidate(); setChoices(previous => ({ ...previous, [key]: id })); },
    setAcceptOmissions: (value: boolean) => { task.invalidate(); releaseFiles(); setAcceptOmissions(value); },
    unavailableChoices,
  };
}

export type ExportFlow = ReturnType<typeof useExportFlow>;
