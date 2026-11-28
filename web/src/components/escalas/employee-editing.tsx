"use client";

import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import type { EscalaEmployee } from "@/lib/escalas/types";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { buttonClass } from "./controls";

type PendingEdit = { employee: EscalaEmployee | null; existing: boolean; trigger: HTMLButtonElement | null };

export function useEmployeeEditing(
  employees: EscalaEmployee[],
  enabled: boolean,
  fallbackFocus: RefObject<HTMLInputElement | null>,
) {
  const [editing, setEditing] = useState<EscalaEmployee | null>(null);
  const editTrigger = useRef<HTMLButtonElement | null>(null);
  const showEditor = useCallback((employee: EscalaEmployee | null, trigger: HTMLButtonElement | null) => {
    if (employee) {
      editTrigger.current = trigger;
    } else {
      const previousTrigger = editTrigger.current;
      editTrigger.current = null;
      requestAnimationFrame(() => {
        if (previousTrigger?.isConnected && !previousTrigger.disabled) previousTrigger.focus();
        else fallbackFocus.current?.focus();
      });
    }
    setEditing(employee);
  }, [fallbackFocus]);
  const [dirty, setDirty] = useState(false);
  const dirtyRef = useRef(false);
  const [pending, setPending] = useState<PendingEdit | null>(null);
  const [error, setError] = useState("");
  const reportDirty = useCallback((value: boolean) => {
    dirtyRef.current = value;
    setDirty(value);
  }, []);
  const requestEdit = useCallback((employee: EscalaEmployee | null, trigger: HTMLButtonElement | null = null) => {
    if (employee && !enabled || employee?.id === editing?.id) return;
    if (dirtyRef.current) {
      setError("");
      setPending({ employee, existing: Boolean(employee && employees.some(item => item.id === employee.id)), trigger });
      return;
    }
    showEditor(employee, trigger);
  }, [editing?.id, enabled, employees, showEditor]);
  const finishEditing = useCallback(() => {
    reportDirty(false);
    showEditor(null, null);
    setPending(null);
    setError("");
  }, [reportDirty, showEditor]);
  function cancelPending() { setPending(null); setError(""); }
  function confirmPending() {
    if (!pending || !enabled) return false;
    const latest = pending.employee && employees.find(item => item.id === pending.employee?.id);
    if (pending.existing && !latest) {
      setError("O colaborador de destino não está mais disponível. Continue editando e confira a equipe.");
      return false;
    }
    reportDirty(false);
    showEditor(latest || pending.employee, pending.trigger);
    setPending(null);
    setError("");
    return true;
  }
  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ""; };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);
  return { editing, dirty, pending, error, enabled, requestEdit, reportDirty, finishEditing, cancelPending, confirmPending };
}

export function EmployeeDraftDialog({ editor }: { editor: ReturnType<typeof useEmployeeEditing> }) {
  const keepFormFocus = useRef(true);
  return <AlertDialog open={Boolean(editor.pending)} onOpenChange={open => { if (!open) editor.cancelPending(); }}>
    <AlertDialogContent onCloseAutoFocus={event => {
      event.preventDefault();
      if (keepFormFocus.current) {
        requestAnimationFrame(() => document.getElementById("escala-employee-editor")?.focus());
      }
      keepFormFocus.current = true;
    }}>
      <AlertDialogHeader>
        <AlertDialogTitle>Descartar edição não aplicada?</AlertDialogTitle>
        <AlertDialogDescription>
          As alterações de {editor.editing?.name || "este colaborador"} ainda não foram aplicadas à proposta.
          Continue editando para aplicar o cadastro ou descarte somente esta edição para {editor.pending?.employee ? "abrir outro cadastro" : "fechar o editor"}.
        </AlertDialogDescription>
      </AlertDialogHeader>
      {editor.error && <p role="alert" className="app-text-danger">{editor.error}</p>}
      <AlertDialogFooter>
        <AlertDialogCancel className={buttonClass}>Continuar editando</AlertDialogCancel>
        <AlertDialogAction disabled={!editor.enabled} className="app-radius-md app-bg-danger px-4 py-2 text-sm font-medium disabled:opacity-60" onClick={event => {
          event.preventDefault();
          if (editor.confirmPending()) keepFormFocus.current = false;
        }}>Descartar edição e continuar</AlertDialogAction>
      </AlertDialogFooter>
    </AlertDialogContent>
  </AlertDialog>;
}
