"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { clientErrorMessage } from "@/lib/api/client-error-message";
import { clearOwnHistory, deleteSelectedHistory, downloadPdf, fetchHistory } from "./jornada-validation-api";
import {
  createPdfPerson,
  groupHistory,
  HISTORY_PAGE_SIZE,
  type HistoryItem,
  type HistoryRecord,
  historyQueryKey,
  type PdfPerson,
} from "./jornada-validation-form-model";

/** Itens selecionados, cada um com as pessoas do PDF. Jornada com erro é selecionada sem pessoas. */
type Selection = Record<string, PdfPerson[]>;

const select = (current: Selection, item: HistoryItem): Selection => ({
  ...current,
  [item.key]: current[item.key] ?? (item.valido ? [createPdfPerson()] : []),
});

function without(current: Selection, keys: Iterable<string>): Selection {
  const next = { ...current };
  for (const key of keys) delete next[key];
  return next;
}

export function useJornadaHistory({ enabled, signal }: { enabled: boolean; signal: () => AbortSignal }) {
  const queryClient = useQueryClient();
  const [selection, setSelection] = useState<Selection>({});
  const [requestedPage, setRequestedPage] = useState(1);
  const [hideInvalid, setHideInvalid] = useState(false);
  const query = useQuery({ queryKey: historyQueryKey, queryFn: fetchHistory, enabled });

  const items = useMemo(() => groupHistory(query.data ?? []), [query.data]);
  const filtered = useMemo(() => (hideInvalid ? items.filter((item) => item.valido) : items), [hideInvalid, items]);
  const pageCount = Math.max(1, Math.ceil(filtered.length / HISTORY_PAGE_SIZE));
  const page = Math.min(requestedPage, pageCount);
  const visible = filtered.slice((page - 1) * HISTORY_PAGE_SIZE, page * HISTORY_PAGE_SIZE);
  const selected = items.filter((item) => Object.hasOwn(selection, item.key));
  const selectedValid = selected.filter((item) => item.valido);
  const selectedIds = [...new Set(selected.flatMap((item) => item.ids))];
  // Válidas e com erro não se misturam numa mesma seleção.
  const selectionMode = selected.length === 0 ? null : selectedValid.length === selected.length ? "valid" : "invalid";
  const bulkMode =
    selectionMode ??
    (visible.length > 0 && visible.every((item) => item.valido) ? "valid" : visible.length > 0 && visible.every((item) => !item.valido) ? "invalid" : null);
  const selectableVisible = bulkMode === null ? [] : visible.filter((item) => item.valido === (bulkMode === "valid"));
  const allVisibleSelected = selectableVisible.length > 0 && selectableVisible.every((item) => Object.hasOwn(selection, item.key));

  const isBlocked = (item: HistoryItem) => (selectionMode === "valid" && !item.valido) || (selectionMode === "invalid" && item.valido);

  function toggleAllVisible() {
    if (!bulkMode) return;
    setSelection((current) =>
      allVisibleSelected
        ? without(current, selectableVisible.map((item) => item.key))
        : selectableVisible.reduce(select, current),
    );
  }

  function toggle(item: HistoryItem) {
    setSelection((current) => {
      if (Object.hasOwn(current, item.key)) return without(current, [item.key]);
      return isBlocked(item) ? current : select(current, item);
    });
  }

  function addPerson(key: string) {
    setSelection((current) => ({ ...current, [key]: [...(current[key] ?? []), createPdfPerson()] }));
  }

  function removePerson(key: string, personId: string) {
    setSelection((current) => {
      const people = (current[key] ?? []).filter((person) => person.localId !== personId);
      // Sem ninguém no PDF, a jornada deixa de estar selecionada.
      return people.length ? { ...current, [key]: people } : without(current, [key]);
    });
  }

  function updatePerson(key: string, personId: string, field: keyof Omit<PdfPerson, "localId">, value: string) {
    setSelection((current) => ({
      ...current,
      [key]: (current[key] ?? []).map((person) => (person.localId === personId ? { ...person, [field]: value } : person)),
    }));
  }

  const exportPdf = useMutation({
    mutationFn: async () => {
      const entries = selectedValid.flatMap((item) =>
        (selection[item.key] ?? []).map((person) => ({
          ids: item.ids,
          nome: person.nome.trim(),
          matricula: person.matricula.trim(),
          dataAlteracao: person.dataAlteracao,
        })),
      );
      if (entries.length === 0 || entries.some((entry) => !entry.nome || !entry.dataAlteracao)) {
        throw new Error("Informe nome e data de alteração para gerar o PDF.");
      }
      await downloadPdf(entries, signal());
    },
  });

  // Exclusões aparecem na hora e voltam se o servidor recusar.
  async function removeAtOnce(keep: (record: HistoryRecord) => boolean) {
    await queryClient.cancelQueries({ queryKey: historyQueryKey });
    const previous = queryClient.getQueryData<HistoryRecord[]>(historyQueryKey);
    queryClient.setQueryData<HistoryRecord[]>(historyQueryKey, (current) => (current ?? []).filter(keep));
    return { previous };
  }
  const restore = (context: { previous?: HistoryRecord[] } | undefined) => {
    if (context?.previous) queryClient.setQueryData(historyQueryKey, context.previous);
  };
  const reload = () => queryClient.invalidateQueries({ queryKey: historyQueryKey });

  const clearAll = useMutation({
    mutationFn: clearOwnHistory,
    onMutate: async () => {
      const context = await removeAtOnce(() => false);
      setSelection({});
      setRequestedPage(1);
      return context;
    },
    onError: (_error, _variables, context) => restore(context),
    onSuccess: reload,
  });
  const deleteSelected = useMutation({
    mutationFn: deleteSelectedHistory,
    onMutate: async (ids) => {
      const removed = new Set(ids);
      const keys = items.filter((item) => item.ids.some((id) => removed.has(id))).map((item) => item.key);
      const context = await removeAtOnce((record) => !removed.has(record.id));
      setSelection((current) => without(current, keys));
      return context;
    },
    onError: (_error, _variables, context) => restore(context),
    onSuccess: reload,
  });

  return {
    query,
    items,
    filtered,
    visible,
    page,
    pageCount,
    setPage: setRequestedPage,
    hideInvalid,
    toggleHideInvalid: () => {
      setHideInvalid((value) => !value);
      setRequestedPage(1);
    },
    selection,
    selectedCount: selected.length,
    selectedValid,
    selectedIds,
    selectionMode,
    bulkMode,
    selectableVisible,
    allVisibleSelected,
    isBlocked,
    toggle,
    toggleAllVisible,
    addPerson,
    removePerson,
    updatePerson,
    clearSelection: () => setSelection({}),
    exportPdf,
    exportError: exportPdf.isError ? clientErrorMessage(exportPdf.error, "Falha ao exportar PDF") : null,
    clearAll,
    deleteSelected,
    invalidate: reload,
  };
}

export type JornadaHistory = ReturnType<typeof useJornadaHistory>;
