"use client";

import { useEffect, useId, useRef } from "react";
import { buttonClass } from "../controls";
import feedbackStyles from "../styles/feedback.module.css";
import layoutStyles from "../styles/layout.module.css";
import textStyles from "../styles/text.module.css";
import type { useBranchWorkforce } from "./use-branch-workforce";
import { WorkforceJourney } from "./workforce-journey";
import { PersonAbsences, PersonDismissal, PersonForm } from "./workforce-person-forms";
import { WorkforceNewBranchShift, WorkforceShifts } from "./workforce-shifts";
import { WorkforceTrainingPreview, type WorkforceTrainingStatus } from "./workforce-training-preview";

export type BaseTeam = ReturnType<typeof useBranchWorkforce> & {
  branchCode: string;
  canChangeShift: boolean;
  canAddShifts: boolean;
  canEditSex: boolean;
  onTrainingStatus?: (status: WorkforceTrainingStatus) => void;
  trainingWritePending?: boolean;
};

/** Um assunto da ficha da Base Global: cadastro, horário padrão, afastamentos ou vínculo. */
export function WorkforceRecord({
  base,
  registration,
  section,
}: {
  base: BaseTeam;
  registration: string;
  section: "record" | "journey" | "clock" | "absences" | "dismissal";
}) {
  const { snapshot, loading, busy, error, notice, registeredClock, refresh, mutate, disabled, branchCode } = base;
  const person = snapshot?.people.find(item => item.employee.registration === registration);
  const absences = snapshot?.absences.filter(item => item.registration === registration) ?? [];
  const heading = useRef<HTMLHeadingElement>(null);
  const title = useId();
  const found = Boolean(person);
  useEffect(() => {
    if (found && section === "record") heading.current?.focus();
  }, [found, section]);
  return (
    <div className={layoutStyles.stackSmall} aria-busy={busy || loading}>
      {(busy || loading) && <p role="status">{busy ? "Processando alteração na base de pessoal…" : "Carregando a base de pessoal…"}</p>}
      {error && (
        <>
          <p role="alert" className={textStyles.errorText}>
            {error}
          </p>
          <div className={layoutStyles.actions}>
            <button type="button" className={buttonClass} disabled={loading || busy} onClick={() => void refresh()}>
              Atualizar base da filial
            </button>
          </div>
        </>
      )}
      {notice && (
        <p role="status" className={textStyles.muted}>
          {notice}
        </p>
      )}
      {snapshot && !person && <p className={textStyles.muted}>Este cadastro não está na Base de pessoal desta filial.</p>}
      {person && section === "record" && (
        <section className={layoutStyles.stackSmall} aria-labelledby={title}>
          <h3 id={title} ref={heading} tabIndex={-1} className={`${textStyles.sectionTitle} ${feedbackStyles.feedbackFocus}`}>
            Ficha de {person.employee.name}
          </h3>
          <PersonForm
            key={JSON.stringify([person.employee.name, person.employee.sector, person.employee.role, person.employee.sex, person.employee.activeFrom])}
            person={person}
            disabled={disabled}
            canEditSex={base.canEditSex}
            mutate={mutate}
          />
        </section>
      )}
      {person && section === "journey" && <WorkforceJourney person={person} disabled={disabled} mutate={mutate} />}
      {snapshot && person && section === "clock" && (
        <>
          <WorkforceShifts
            expanded
            branchCode={branchCode}
            person={person}
            absences={absences}
            shifts={snapshot.catalogs.find(item => item.branchCode === branchCode)?.shifts ?? []}
            registeredClock={registeredClock}
            canEdit={base.canChangeShift && snapshot.revision > 0}
            disabled={disabled}
            mutate={mutate}
          />
          {base.canAddShifts && snapshot.revision > 0 && snapshot.catalogs.some(item => item.branchCode === branchCode) && (
            <WorkforceNewBranchShift disabled={disabled} mutate={mutate} />
          )}
        </>
      )}
      {person && section === "absences" && (
        <PersonAbsences
          key={JSON.stringify(absences.map(({ startDate, endDate, source }) => [startDate, endDate, source]))}
          person={person}
          absences={absences}
          disabled={disabled}
          mutate={mutate}
        />
      )}
      {person && section === "dismissal" && (
        <>
          <PersonDismissal key={person.dismissedFrom ?? ""} person={person} disabled={disabled} mutate={mutate} />
          <WorkforceTrainingPreview
            allowed={base.canEditSex}
            branchCode={branchCode}
            registration={registration}
            disabled={disabled || base.trainingWritePending === true}
            onTrainingStatus={base.onTrainingStatus}
          />
        </>
      )}
    </div>
  );
}
