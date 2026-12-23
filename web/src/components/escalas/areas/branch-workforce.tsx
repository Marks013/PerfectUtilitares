"use client";

import { canDisplayEscalaAction, useEscalaClientAccess } from "../access-context";
import { Field, controlClass } from "../controls";
import styles from "../escalas.module.css";
import { EscalaWorkforcePanel } from "../workforce/workforce-panel";
import type { WorkforceTrainingStatus } from "../workforce/workforce-training-preview";

export function BranchWorkforce(props: {
  branches: readonly string[];
  selected: string;
  onBranchChange: (code: string) => void;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  hidden: boolean;
  trainingStatus: WorkforceTrainingStatus | undefined;
  onTrainingStatus: (status: WorkforceTrainingStatus) => void;
  refreshKey: number;
  onChanged: () => void;
}) {
  const {
    branches,
    selected,
    onBranchChange,
    open,
    onOpenChange,
    hidden,
    trainingStatus,
    onTrainingStatus,
    refreshKey,
    onChanged,
  } = props;
  const access = useEscalaClientAccess();
  return (
    <details
      id="escala-workforce"
      hidden={hidden}
      className={styles.secondaryPanel}
      onToggle={(event) => onOpenChange(event.currentTarget.open)}
    >
      <summary className={styles.disclosureTrigger}>
        {branches.length === 1 ? `Base de pessoal da filial ${branches[0]}` : "Base de pessoal por filial"}
      </summary>
      {open && (
        <div className={styles.stackSmall}>
          {branches.length > 1 && (
            <Field label="Filial para consultar">
              {(id) => (
                <select
                  id={id}
                  className={controlClass}
                  value={selected}
                  onChange={(event) => onBranchChange(event.target.value)}
                >
                  {branches.map((code) => (
                    <option key={code} value={code}>
                      {code}
                    </option>
                  ))}
                </select>
              )}
            </Field>
          )}
          {Boolean(selected.trim()) && (
            <EscalaWorkforcePanel
              key={selected}
              branchCode={selected}
              onTrainingStatus={onTrainingStatus}
              trainingWritePending={trainingStatus?.phase === "pending"}
              canAddBranchShifts={canDisplayEscalaAction(access, "shift.manage", selected)}
              refreshKey={refreshKey}
              onChanged={onChanged}
            />
          )}
        </div>
      )}
    </details>
  );
}
