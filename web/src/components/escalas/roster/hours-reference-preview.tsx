"use client";

import { useMemo } from "react";
import { isAdministrativeEscalaSector, isEscalaPlanningParticipant } from "@/lib/escalas/roster/eligibility";
import { HOURS_WITHOUT_DAILY_SCHEDULE_LABEL } from "@/lib/escalas/export/export-labels";
import { sortEmployees } from "@/lib/escalas/presentation/order";
import type { EscalaEmployee, EscalaInput } from "@/lib/escalas/types";
import { panelClass } from "../controls";
import { savedEmployeeClocks, SavedEmployeeClocks } from "../team/saved-employee-clocks";
import disclosureStyles from "../styles/disclosure.module.css";
import textStyles from "../styles/text.module.css";

function savedClockGroups(input: EscalaInput) {
  const shifts = new Map(input.shifts.map(shift => [shift.id, shift]));
  const groups = new Map<
    string,
    {
      sector: string;
      role: string;
      imported: string;
      status: string;
      clocks: ReturnType<typeof savedEmployeeClocks>;
      people: EscalaEmployee[];
    }
  >();
  for (const person of sortEmployees(input.employees)) {
    if (isAdministrativeEscalaSector(person.sector)) continue;
    const { sector, role, sourceSchedule } = person;
    const imported = [sourceSchedule?.weekday, sourceSchedule?.saturday && `Sábado ${sourceSchedule.saturday}`].filter(Boolean).join(" · ");
    const status = !isEscalaPlanningParticipant(person)
      ? person.planningExclusionReason || "Fora da geração"
      : person.scheduleMode === "MISSING"
        ? "Sem horário fixo · informe uma referência para propor a jornada"
        : person.scheduleMode === "UNTIMED"
          ? "ENC · sem horário fixo, nenhum horário foi atribuído"
          : "";
    const clocks = status ? { base: [], dated: [], current: undefined } : savedEmployeeClocks(person, shifts);
    const key = JSON.stringify([sector, role, imported, status, clocks]);
    const group = groups.get(key) ?? { sector, role, imported, status, clocks, people: [] };
    group.people.push(person);
    groups.set(key, group);
  }
  return [...groups].map(([key, group]) => ({ key, ...group }));
}

/** References are not daily attendance; no calendar cells or coverage claims are created. */
export function HoursReferencePreview({ input }: { input: EscalaInput }) {
  const groups = useMemo(() => savedClockGroups(input), [input]);
  return (
    <section className={panelClass} aria-labelledby="escala-hour-references-title">
      <h2 id="escala-hour-references-title" className={textStyles.sectionTitle}>
        {HOURS_WITHOUT_DAILY_SCHEDULE_LABEL}
      </h2>
      <p className={textStyles.muted}>
        Nas datas de vigência, o horário salvo vale se houver trabalho. Nenhum dia de trabalho ou folga foi criado. A cobertura diária depende da grade.
      </p>
      <ul className="space-y-3">
        {groups.map(group => (
          <li key={group.key} className="min-w-0 break-words border-t border-app-border pt-3 text-sm">
            <h3 className="font-semibold">
              {group.sector || "Setor não informado"} · {group.role || "Cargo não informado"}
            </h3>
            {group.imported && (
              <p>
                <strong>Horário original do cadastro:</strong> {group.imported}
              </p>
            )}
            {group.status && <p>{group.status}</p>}
            <SavedEmployeeClocks {...group.clocks} />
            <details>
              <summary className={disclosureStyles.disclosureTrigger}>{group.people.length} colaborador(es)</summary>
              <ul>
                {group.people.map(person => (
                  <li key={person.id}>
                    {person.name} · {person.registration}
                  </li>
                ))}
              </ul>
            </details>
          </li>
        ))}
      </ul>
    </section>
  );
}
