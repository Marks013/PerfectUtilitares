"use client";

import { useState } from "react";
import { buttonClass, controlClass, Field } from "../controls";
import feedbackStyles from "../styles/feedback.module.css";
import layoutStyles from "../styles/layout.module.css";
import textStyles from "../styles/text.module.css";
import { EscalaWorkforcePanel } from "../workforce/workforce-panel";
import type { WorkforceTrainingStatus } from "../workforce/workforce-training-preview";
import { useAdminPlans } from "./use-admin-plans";

/** A Base Global de qualquer filial, sem precisar abrir um planejamento. */
export function BranchTeam() {
  const { plans, error, retry } = useAdminPlans();
  const branches = [...new Map((plans ?? []).map(plan => [plan.input.branchCode, plan.input.branchName])).entries()].sort(([left], [right]) =>
    left.localeCompare(right),
  );
  const [chosen, setChosen] = useState<string | null>(null);
  const [training, setTraining] = useState<WorkforceTrainingStatus>();
  const branch = chosen ?? branches[0]?.[0] ?? "";
  return (
    <div className={layoutStyles.stackSmall}>
      {training && (
        <div className={feedbackStyles.feedback} role={training.phase === "error" ? "alert" : "status"}>
          <p>{training.message}</p>
          {training.phase !== "pending" && (
            <button type="button" className={buttonClass} onClick={() => setTraining(undefined)}>
              Fechar aviso de treinamento
            </button>
          )}
        </div>
      )}
      {!plans && !error && <p role="status">Carregando filiais…</p>}
      {error && (
        <>
          <p role="alert" className={textStyles.errorText}>
            {error} Você ainda pode digitar o código da filial.
          </p>
          <div className={layoutStyles.actions}>
            <button type="button" className={buttonClass} onClick={retry}>
              Carregar filiais novamente
            </button>
          </div>
        </>
      )}
      <Field label="Filial para consultar" hint="Escolha na lista ou digite o código.">
        {(id, accessibility) => (
          <input
            {...accessibility}
            id={id}
            className={controlClass}
            list="escala-admin-branches"
            value={branch}
            onChange={event => setChosen(event.target.value)}
          />
        )}
      </Field>
      <datalist id="escala-admin-branches">
        {branches.map(([code, name]) => (
          <option key={code} value={code}>
            {name}
          </option>
        ))}
      </datalist>
      {Boolean(branch.trim()) && (
        <EscalaWorkforcePanel
          key={branch}
          branchCode={branch}
          canAddBranchShifts
          onTrainingStatus={setTraining}
          trainingWritePending={training?.phase === "pending"}
        />
      )}
    </div>
  );
}
