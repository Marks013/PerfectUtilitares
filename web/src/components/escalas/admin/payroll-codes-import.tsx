"use client";

import { useEffect } from "react";
import textStyles from "../styles/text.module.css";
import { PayrollReferencePanel } from "../shift-catalog/payroll-reference-panel";
import { useCatalogTask } from "../shift-catalog/use-catalog-task";

/** Importação do FPRE113 fora da tela de códigos, com o mesmo estado de espera e de erro dela. */
export function PayrollCodesImport({ onBusyChange }: { onBusyChange: (busy: boolean) => void }) {
  const task = useCatalogTask();
  const busy = Boolean(task.busy);
  useEffect(() => {
    onBusyChange(busy);
  }, [busy, onBusyChange]);
  return (
    <>
      {task.error && (
        <div ref={task.errorRef} role="alert" tabIndex={-1} className={textStyles.errorText}>
          {task.error}
        </div>
      )}
      <PayrollReferencePanel task={task} />
      {task.busy && <p role="status">{task.busy}</p>}
    </>
  );
}
