"use client";

import { RotateCcw } from "lucide-react";
import { Fragment, useCallback, useState, type ReactNode } from "react";
import { useConfirm } from "@/components/ui/confirm-dialog";
import shellStyles from "./styles/shell.module.css";
import { Button } from "@/components/ui/button";

export type PdfWorkspaceActivity = { hasWork: boolean; processing: boolean };
export type PdfWorkspaceActivityReporter = (activity: PdfWorkspaceActivity) => void;

export function getPdfWorkspaceResetConfirmation(activity: PdfWorkspaceActivity) {
  if (!activity.hasWork) return null;
  return activity.processing
    ? "O acompanhamento será interrompido e os arquivos e resultados sairão desta tela. O servidor pode concluir um processamento já iniciado. Deseja continuar?"
    : "Os arquivos e resultados sairão desta tela. Deseja continuar?";
}

type PdfWorkspaceResetChild = (props: { reportActivity: PdfWorkspaceActivityReporter }, key: number) => ReactNode;

export function PdfWorkspaceResetBoundary({ children }: { children: ReactNode | PdfWorkspaceResetChild }) {
  const { confirm, dialog } = useConfirm();
  const [version, setVersion] = useState(0);
  const [activity, setActivity] = useState<PdfWorkspaceActivity>({
    hasWork: false,
    processing: false,
  });
  const controlled = typeof children === "function";
  const reportActivity = useCallback((next: PdfWorkspaceActivity) => {
    setActivity(next);
  }, []);

  async function reset() {
    const confirmation = controlled ? getPdfWorkspaceResetConfirmation(activity) : null;
    if (confirmation && !(await confirm(confirmation, { title: "Limpar o trabalho?", confirmLabel: "Limpar trabalho", danger: true }))) return;
    if (controlled && !activity.hasWork) {
      return;
    }
    const url = new URL(window.location.href);
    url.searchParams.delete("job");
    window.history.replaceState(window.history.state, "", url);
    setActivity({ hasWork: false, processing: false });
    setVersion(current => current + 1);
  }

  return (
    <>
      {dialog}
      <div className="flex justify-end px-4 pt-4">
        <Button variant="plain" type="button" className={shellStyles.secondaryButton} onClick={() => void reset()} disabled={controlled && !activity.hasWork}>
          <RotateCcw className="size-4" aria-hidden="true" />
          Limpar trabalho
        </Button>
      </div>
      {controlled ? children({ reportActivity }, version) : <Fragment key={version}>{children}</Fragment>}
    </>
  );
}
