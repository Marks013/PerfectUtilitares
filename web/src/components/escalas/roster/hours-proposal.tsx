"use client";

import { isAdministrativeEscalaSector, isEscalaPlanningParticipant } from "@/lib/escalas/roster/eligibility";
import { fpre136ClockPolicy } from "@/lib/escalas/imports/fpre136-clock-policy";
import { useState } from "react";
import disclosureStyles from "../styles/disclosure.module.css";
import layoutStyles from "../styles/layout.module.css";
import textStyles from "../styles/text.module.css";
import { escalaCatalogActions } from "@/lib/escalas/access/access-contracts";
import { useEscalaClientAccess } from "../access-context";
import { sortEmployees } from "@/lib/escalas/presentation/order";
import { requiresWorkBlockBalance } from "@/lib/escalas/generation/preparation";
import { reducedClockMinutes } from "@/lib/escalas/hours/reduced-clock";
import { FIXED_WEEKEND_STANDARD_MARKS, hasFixedWeekendBranch, usesEntryOnlyClockProfile } from "@/lib/escalas/rest/rest-configuration";
import { TURNO_WORK_BLOCK_LIMIT_CLOCK } from "@/lib/escalas/shift-catalog/domain";
import { adaptCompatibleSchedules, type ScheduleException } from "@/lib/escalas/roster/schedule-adaptation";
import type { EscalaInput, EscalaShift } from "@/lib/escalas/types";
import { Check, controlClass, Field, panelClass } from "../controls";
import { changeContinuousWorkLimit, clock, errorMessage } from "../workspace/workspace-model";
import { Button } from "@/components/ui/button";

export function ContinuousWorkOption({ input, disabled, onChange }: { input: EscalaInput; disabled: boolean; onChange: (input: EscalaInput) => void }) {
  if (usesEntryOnlyClockProfile(input)) return null;
  const enabled = input.policy.limitContinuousWorkBlocks === true;
  const shifts = new Map(input.shifts.map(shift => [shift.id, shift]));
  const longLocked =
    enabled &&
    input.assignments.some(day => {
      const shift = day.locked && day.kind === "WORK" && day.shiftId ? shifts.get(day.shiftId) : undefined;
      return shift && requiresWorkBlockBalance(shift);
    });
  return (
    <div className={layoutStyles.stackSmall}>
      <div>
        <Check
          label={`Equilibrar os dois períodos de trabalho em até ${TURNO_WORK_BLOCK_LIMIT_CLOCK} cada`}
          checked={enabled}
          disabled={disabled}
          onChange={checked => onChange(changeContinuousWorkLimit(input, checked))}
        />
        <p className={textStyles.muted}>
          Nas propostas automáticas com dois períodos de trabalho, redistribui o tempo antes e depois do intervalo, mantendo a duração total da jornada e a
          pausa.
        </p>
      </div>
      {longLocked && (
        <p role="status" className={textStyles.muted}>
          Este horário está bloqueado e foi mantido. Desbloqueie o dia se quiser ajustar os períodos de trabalho.
        </p>
      )}
    </div>
  );
}

type Anchor = "arrival" | "departure" | "both";
function duration(shift: EscalaShift) {
  return shift.segments.reduce((total, segment) => total + (segment.kind === "BREAK" ? 0 : segment.end - segment.start), 0);
}
function shiftText(shift: EscalaShift) {
  return shift.segments.map(segment => `${segment.kind === "BREAK" ? "intervalo " : ""}${clock(segment.start)}–${clock(segment.end)}`).join(" · ");
}

/** Group equivalent proposals so a branch review does not require editing each person. */
export function hoursProposalGroups(input: EscalaInput, proposed: EscalaInput) {
  const before = new Map(input.employees.map(person => [person.id, person]));
  const beforeShifts = new Map(input.shifts.map(shift => [shift.id, shift]));
  const afterShifts = new Map(proposed.shifts.map(shift => [shift.id, shift]));
  const groups = new Map<string, { sector: string; role: string; original: string; proposal: string[]; people: string[] }>();
  for (const person of sortEmployees(proposed.employees)) {
    if (isAdministrativeEscalaSector(person.sector)) continue;
    const previous = before.get(person.id);
    const original =
      person.sourceSchedule?.weekday ||
      previous?.shiftIds
        .map(id => {
          const shift = beforeShifts.get(id);
          return shift ? shiftText(shift) : "";
        })
        .join(" / ") ||
      "Sem horário fixo";
    const proposal = !isEscalaPlanningParticipant(person)
      ? [person.planningExclusionReason || "Fora da geração"]
      : reducedClockMinutes(person, afterShifts) !== undefined
        ? ["Horário reduzido mantido · alteração manual ou por importação"]
        : person.scheduleMode === "MISSING"
          ? [input.generationMode === "HOURS_ONLY" ? "Sem horário fixo · informe uma referência para propor a jornada" : "Sem horário fixo · folgas planejadas"]
          : person.scheduleMode === "UNTIMED"
            ? [input.generationMode === "HOURS_ONLY" ? "ENC · sem horário fixo, nenhum horário foi atribuído" : "ENC · folgas planejadas sem horário fixo"]
            : person.shiftIds.flatMap(id => {
                const shift = afterShifts.get(id);
                return shift ? [`${shiftText(shift)} (${clock(duration(shift))} trabalhadas)`] : [];
              });
    const key = JSON.stringify([person.sector, person.role, original, proposal]);
    const group = groups.get(key) ?? { sector: person.sector, role: person.role, original, proposal, people: [] };
    group.people.push(`${person.name} · ${person.registration}`);
    groups.set(key, group);
  }
  return [...groups].map(([key, group]) => ({ key, ...group }));
}

type HoursProposalProps = { input: EscalaInput; disabled: boolean; officialFpre136EmployeeIds?: readonly string[]; onChange: (input: EscalaInput) => void };

export function HoursProposal(props: HoursProposalProps) {
  const access = useEscalaClientAccess();
  if (
    !access ||
    !escalaCatalogActions(access, props.input.branchCode).canDefine ||
    fpre136ClockPolicy(props.input, props.officialFpre136EmployeeIds).preserveAll
  )
    return null;
  return <ManualHoursProposal {...props} />;
}

function ManualHoursProposal({ input, disabled, officialFpre136EmployeeIds, onChange }: HoursProposalProps) {
  const [anchor, setAnchor] = useState<Anchor>("both");
  const [exceptions, setExceptions] = useState<ScheduleException[]>([]);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const fixedWeekend = usesEntryOnlyClockProfile(input);
  const groups = hoursProposalGroups(input, input);
  const mixed = input.defaultWeeklyHours === 42 && Boolean(input.mixed42Sectors?.length);
  const shifts = new Map(input.shifts.map(shift => [shift.id, shift]));
  const timed = input.employees.some(
    person =>
      isEscalaPlanningParticipant(person) &&
      person.scheduleMode !== "UNTIMED" &&
      person.scheduleMode !== "MISSING" &&
      reducedClockMinutes(person, shifts) === undefined,
  );
  function apply(strategy: Anchor) {
    if (disabled || fixedWeekend || mixed || !timed) return;
    setError("");
    setNotice("");
    try {
      const prepared = adaptCompatibleSchedules(
        input,
        strategy === "arrival" ? "PRESERVE_START" : strategy === "departure" ? "PRESERVE_END" : "BOTH",
        officialFpre136EmployeeIds,
      );
      setExceptions(prepared.exceptions);
      onChange(prepared.input);
      setNotice(
        prepared.exceptions.length
          ? "Horários compatíveis ajustados. As exceções abaixo permanecem incluídas, sem alteração de restrições."
          : "Horários ajustados no rascunho. O salvamento automático confirmará a revisão; gere uma nova proposta para conferir o resultado.",
      );
    } catch (cause) {
      setError(errorMessage(cause));
    }
  }
  return (
    <details className={panelClass} aria-labelledby="escala-adjust-hours-title">
      <summary id="escala-adjust-hours-title" className={disclosureStyles.disclosureTrigger}>
        {fixedWeekend ? "Conferir horários da equipe" : `Ajustes da proposta de ${input.defaultWeeklyHours}h`}
      </summary>
      {fixedWeekend ? (
        <>
          {hasFixedWeekendBranch(input) && (
            <p className="text-sm font-semibold">
              Referência da filial de segunda a sexta, {FIXED_WEEKEND_STANDARD_MARKS[0]}–{FIXED_WEEKEND_STANDARD_MARKS[1]} e {FIXED_WEEKEND_STANDARD_MARKS[2]}–
              {FIXED_WEEKEND_STANDARD_MARKS[3]}.
            </p>
          )}
          <p className={textStyles.muted}>Use a geração de propostas para ajustar só a entrada e manter a saída e o intervalo.</p>
        </>
      ) : (
        <>
          <p className={textStyles.muted}>
            Escolha como ajustar a entrada ou a saída neste planejamento. Para editar o horário padrão de uma pessoa, abra a ficha dela em Equipe. Dias
            bloqueados são preservados.
          </p>
          {mixed ? (
            <p className={textStyles.muted}>
              Com setores em jornada mista, use{" "}
              {input.generationMode === "HOURS_ONLY" ? "Gerar referências de horários ou Gerar proposta de horários" : "Gerar escala e horários"} para preparar
              as duas durações. Para voltar ao ajuste uniforme manual, desmarque os setores.
            </p>
          ) : timed ? (
            <fieldset disabled={disabled} className="flex flex-wrap items-end gap-3">
              <Field label="Como ajustar os horários?">
                {id => (
                  <select id={id} className={controlClass} value={anchor} onChange={event => setAnchor(event.target.value as Anchor)}>
                    <option value="both">Automático · comparar alternativas conforme cobertura</option>
                    <option value="arrival">Manual · Manter entrada e intervalo, ajustar a saída</option>
                    <option value="departure">Manual · Manter saída e intervalo, ajustar a entrada</option>
                  </select>
                )}
              </Field>
              <Button type="button" variant="primary" onClick={() => apply(anchor)}>
                Ajustar horários no rascunho
              </Button>
            </fieldset>
          ) : (
            <p className="text-sm">Pessoas sem horário fixo participam normalmente das folgas. A contagem por hora considera somente horários informados.</p>
          )}
          {!mixed && notice && (
            <p role="status" className="text-sm">
              {notice}
            </p>
          )}
          {!mixed && error && (
            <p role="alert" className="text-sm text-app-danger-text">
              {error}
            </p>
          )}
          {!mixed && exceptions.length > 0 && (
            <div className="space-y-2 text-sm">
              <h4 className="font-semibold">Horários que precisam de escolha individual</h4>
              <ul>
                {exceptions.map(person => (
                  <li key={person.employeeId}>
                    {person.registration} · {person.name}: {person.reason}
                  </li>
                ))}
              </ul>
              <Button
                type="button"
                disabled={disabled || anchor === "departure"}
                onClick={() => {
                  setAnchor("departure");
                  apply("departure");
                }}
              >
                Experimentar manter a saída
              </Button>
            </div>
          )}
        </>
      )}
      {groups.length > 0 && (
        <details>
          <summary className="min-h-11 cursor-pointer py-2 font-semibold">Comparar horário original e proposto ({groups.length} grupos)</summary>
          <div className="max-h-80 overflow-auto">
            <table className="w-full text-left text-sm">
              <caption className="sr-only">Horário original e proposto por setor e cargo</caption>
              <thead>
                <tr>
                  <th scope="col" className="p-2">
                    Setor / cargo / equipe
                  </th>
                  <th scope="col" className="p-2">
                    Original importado
                  </th>
                  <th scope="col" className="p-2">
                    {mixed ? "Horários atuais do rascunho" : "Proposto no cenário"}
                  </th>
                </tr>
              </thead>
              <tbody>
                {groups.map(group => (
                  <tr key={group.key} className="border-t border-app-border">
                    <th scope="row" className="p-2 font-normal">
                      {group.sector} / {group.role}
                      <details>
                        <summary className="cursor-pointer py-2">{group.people.length} colaborador(es)</summary>
                        <ul>
                          {group.people.map(name => (
                            <li key={name}>{name}</li>
                          ))}
                        </ul>
                      </details>
                    </th>
                    <td className="p-2">{group.original}</td>
                    <td className="p-2">
                      {group.proposal.map(value => (
                        <p key={value}>{value}</p>
                      ))}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </details>
      )}
    </details>
  );
}
