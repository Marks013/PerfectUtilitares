"use client";

import { journeyOptions, type EscalaJourneyChoice } from "@/lib/escalas/hours/journey";
import { controlClass, Field } from "../controls";
import type { Mutate } from "./workforce-person-forms";
import type { WorkforcePerson } from "./workforce-panel-client";

export function JourneyOptions() {
  return (
    <>
      {journeyOptions.map(option => (
        <option key={option.value} value={option.value}>
          {option.label}
        </option>
      ))}
    </>
  );
}

/** Jornada do cadastro na Base Global: vale para todos os meses, também para quem foi incluído sem importação. */
export function WorkforceJourney({ person, disabled, mutate }: { person: WorkforcePerson; disabled: boolean; mutate: Mutate }) {
  const { registration, journey } = person.employee;
  return (
    <Field
      label="Jornada"
      hint="Define a carga e a duração diária dos horários. Vale para todos os meses; um horário diferente no relatório da folha substitui esta escolha."
    >
      {(id, accessibility) => (
        <select
          id={id}
          {...accessibility}
          className={controlClass}
          disabled={disabled}
          value={journey ?? "42H"}
          onChange={event => void mutate({ action: "UPDATE_PERSON", registration, journey: event.target.value as EscalaJourneyChoice })}
        >
          <JourneyOptions />
        </select>
      )}
    </Field>
  );
}
