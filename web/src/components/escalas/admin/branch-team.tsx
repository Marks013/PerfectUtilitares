"use client";

import { useEffect, useState } from "react";
import { controlClass, Field } from "../controls";
import feedbackStyles from "../styles/feedback.module.css";
import layoutStyles from "../styles/layout.module.css";
import textStyles from "../styles/text.module.css";
import { EscalaWorkforcePanel } from "../workforce/workforce-panel";
import type { WorkforceTrainingStatus } from "../workforce/workforce-training-preview";
import { useAdminPlans } from "./use-admin-plans";
import { Button } from "@/components/ui/button";

const TYPING_PAUSE_MS = 400;

/** A Base Global de qualquer filial, sem precisar abrir um planejamento. */
export function BranchTeam() {
  const { plans, error, retry } = useAdminPlans();
  const branches = [...new Map((plans ?? []).map(plan => [plan.input.branchCode, plan.input.branchName])).entries()].sort(([left], [right]) =>
    left.localeCompare(right),
  );
  const [typed, setTyped] = useState<string>();
  const [settled, setSettled] = useState<string>();
  // A base só é consultada depois de uma pausa na digitação, e não a cada letra.
  useEffect(() => {
    if (typed === undefined) return;
    const timer = window.setTimeout(() => setSettled(typed), TYPING_PAUSE_MS);
    return () => window.clearTimeout(timer);
  }, [typed]);
  const [training, setTraining] = useState<WorkforceTrainingStatus>();
  const first = branches[0]?.[0] ?? "";
  const consulted = settled ?? first;
  return (
    <div className={layoutStyles.stackSmall}>
      {training && (
        <div className={feedbackStyles.feedback} role={training.phase === "error" ? "alert" : "status"}>
          <p>{training.message}</p>
          {training.phase !== "pending" && (
            <Button type="button" onClick={() => setTraining(undefined)}>
              Fechar aviso de treinamento
            </Button>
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
            <Button type="button" onClick={retry}>
              Carregar filiais novamente
            </Button>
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
            value={typed ?? first}
            onChange={event => setTyped(event.target.value)}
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
      {Boolean(consulted.trim()) && (
        <EscalaWorkforcePanel
          key={consulted}
          branchCode={consulted}
          canAddBranchShifts
          onTrainingStatus={setTraining}
          trainingWritePending={training?.phase === "pending"}
        />
      )}
    </div>
  );
}
