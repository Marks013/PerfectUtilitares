"use client";

import { clockSuggestionDisabled } from "@/lib/escalas/clock-suggestion";
import { isEscalaPlanningParticipant } from "@/lib/escalas/eligibility";
import { fpre136ClockPolicy } from "@/lib/escalas/imports/fpre136-clock-policy";
import { usesEntryOnlyClockProfile, usesFixedWeekendProfile } from "@/lib/escalas/rest/rest-configuration";
import { useId } from "react";
import type { EscalaInput } from "@/lib/escalas/types";
import { changeGenerationMode } from "../workspace/workspace-model";
import { buttonClass } from "../controls";
import formStyles from "../styles/form.module.css";
import layoutStyles from "../styles/layout.module.css";
import textStyles from "../styles/text.module.css";

export function hasHourReferences(input: EscalaInput) {
  const shifts = new Set(input.shifts.filter(shift => shift.segments.some(segment => segment.kind === "WORK")).map(shift => shift.id));
  return input.employees.some(
    person =>
      isEscalaPlanningParticipant(person) &&
      person.scheduleMode !== "UNTIMED" &&
      person.scheduleMode !== "MISSING" &&
      person.shiftIds.some(id => shifts.has(id)),
  );
}

export function GenerationModeOption({
  input,
  disabled,
  readOnly = false,
  officialFpre136EmployeeIds,
  onChange,
  onSelectImportedRest,
}: {
  input: EscalaInput;
  disabled: boolean;
  readOnly?: boolean;
  officialFpre136EmployeeIds?: readonly string[];
  onChange: (input: EscalaInput) => void;
  onSelectImportedRest?: () => void;
}) {
  const id = useId();
  const mode = input.generationMode ?? "DAYS_AND_HOURS";
  const fixedWeekend = usesFixedWeekendProfile(input);
  const entryOnly = usesEntryOnlyClockProfile(input);
  const { preserveAll, matchingEmployeeIds } = fpre136ClockPolicy(input, officialFpre136EmployeeIds);
  if (clockSuggestionDisabled(input))
    return (
      <div className={layoutStyles.nextStep}>
        <p role="status">
          <strong>Jornada de 42 horas: só folgas.</strong> A sugestão de horários está desativada nesta jornada. A geração sugere as folgas e mantém os horários
          cadastrados.
        </p>
        {mode !== "REST_ONLY" &&
          (readOnly ? (
            <p className={textStyles.muted}>
              Este rascunho ainda está configurado para sugerir horários. Peça à administração para selecionar a geração de folgas.
            </p>
          ) : (
            <button type="button" className={buttonClass} disabled={disabled} onClick={() => onChange(changeGenerationMode(input, "REST_ONLY"))}>
              Selecionar geração de folgas
            </button>
          ))}
      </div>
    );
  if (preserveAll)
    return (
      <div className={layoutStyles.nextStep}>
        <p role="status">
          <strong>Horários da Base Global em uso.</strong> O FPRE136 corresponde às {input.defaultWeeklyHours}h do rascunho. A escala usa os horários da Base
          Global, incluindo os padrões definidos na ficha da equipe.
        </p>
        {mode === "HOURS_ONLY" &&
          (readOnly ? (
            <p className={textStyles.muted}>Este rascunho está configurado para gerar só horários. Peça à administração para selecionar a geração de folgas.</p>
          ) : (
            <button
              type="button"
              className={buttonClass}
              disabled={disabled}
              onClick={() => {
                onSelectImportedRest?.();
                onChange(changeGenerationMode(input, "REST_ONLY"));
              }}
            >
              Selecionar geração de folgas
            </button>
          ))}
      </div>
    );
  const options = [
    { value: "DAYS_AND_HOURS", label: entryOnly ? "Grade e ajuste de entrada" : "Folgas e horários" },
    { value: "REST_ONLY", label: fixedWeekend ? "Grade com folgas fixas" : "Só folgas" },
    { value: "HOURS_ONLY", label: entryOnly ? "Ajustar só a entrada" : "Só horários" },
  ] as const;
  const branchDescription = {
    DAYS_AND_HOURS: fixedWeekend
      ? "Monta a grade com folgas aos sábados e domingos. A sugestão pode ajustar a entrada e mantém o intervalo e a saída."
      : "Monta a grade respeitando as folgas fixas de cada colaborador. A sugestão pode ajustar a entrada e mantém o intervalo e a saída.",
    REST_ONLY: fixedWeekend
      ? "Monta a grade com folgas aos sábados e domingos e mantém os horários cadastrados."
      : "Sugere apenas folgas, respeita os dias fixos de cada colaborador e mantém os horários cadastrados.",
    HOURS_ONLY: "Ajusta só a entrada e mantém a saída, o intervalo e os dias já registrados. Sem grade, prepara referências de horário para conferência.",
  };
  const matchingNotice = matchingEmployeeIds.size > 0 && (
    <p className={textStyles.muted}>
      Para quem já tem a jornada selecionada no FPRE136, a escala segue o horário da Base Global. A sugestão fica disponível para o restante da equipe.
    </p>
  );
  if (readOnly)
    return (
      <section className={textStyles.muted} aria-label="Modo definido pela administração">
        <strong>Modo definido pela administração:</strong> {options.find(option => option.value === mode)?.label} · {input.defaultWeeklyHours} horas semanais.
        {matchingNotice}
      </section>
    );
  return (
    <fieldset disabled={disabled} aria-describedby={`${id}-help`} className={layoutStyles.stackSmall}>
      <legend className={formStyles.fieldLabel}>O que gerar?</legend>
      <div className={layoutStyles.actions}>
        {options.map(option => (
          <label key={option.value} className={formStyles.check}>
            <input
              type="radio"
              name={id}
              value={option.value}
              checked={mode === option.value}
              className={formStyles.checkInput}
              onChange={() => onChange(changeGenerationMode(input, option.value))}
            />
            <span>{option.label}</span>
          </label>
        ))}
      </div>
      <p id={`${id}-help`} className={textStyles.muted}>
        {entryOnly
          ? branchDescription[mode]
          : mode === "HOURS_ONLY"
            ? "Ajusta somente os horários. Folgas, afastamentos e dias de trabalho já definidos são mantidos. Sem grade, gera referências de horário para conferir e exportar, sem criar presenças ou folgas."
            : mode === "REST_ONLY"
              ? "Sugere apenas folgas e mantém os horários configurados, sem otimizar entradas e saídas. Quando a regra de 8h/9h está ativa, distribui os dias de 8h e 9h entre os horários permitidos. Horários bloqueados são preservados."
              : "Distribui folgas e procura os horários permitidos que melhor atendem cada setor. Você confere antes de aplicar."}
      </p>
      {matchingNotice}
    </fieldset>
  );
}
