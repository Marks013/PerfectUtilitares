import { compareProposedSchedules, compareSectors } from "../presentation/order";
import type { OperationalReportModel } from "./operational-report";
import { lastChangeLine, latestVariants, withoutSaturdayClock } from "../imports/latest-clock";
import type { PeriodPdfHeader, ReportCanvas } from "./operational-report-pdf-canvas";

/** Quem mudou de horário entra só com o atual. */
function currentVariants(person: OperationalReportModel["people"][number]) {
  const current = latestVariants(person);
  return current.length ? current : withoutSaturdayClock(person.proposedVariants).map(variant => ({ ...variant, changedOn: undefined }));
}

/** O sábado sem horário à vista continua contando entre os dias previstos da pessoa. */
function journeyVariants(person: OperationalReportModel["people"][number]) {
  const rows = currentVariants(person);
  return rows.length === 1 && !rows[0].changedOn
    ? [{ ...rows[0], dates: [...new Set(person.proposedVariants.flatMap(variant => variant.dates))].sort() }]
    : rows;
}

export function renderJourneysSection(canvas: ReportCanvas, model: OperationalReportModel, period?: PeriodPdfHeader) {
  const { stateText, paragraph, table } = canvas;
  const people = model.people;
  paragraph("Horários previstos para cada colaborador. Quando o horário mudou no período, aparece o atual e o dia da última alteração.");
  const rows = people.flatMap(person =>
    person.proposedVariants.length
      ? journeyVariants(person).map(variant => [
          `${person.employee.registration} - ${person.employee.name}\n${person.employee.role}\nSetor: ${person.employee.sector}`,
          variant.code,
          variant.schedule,
          variant.interval,
          variant.daily,
          variant.changedOn
            ? lastChangeLine(variant.changedOn)
            : variant.dates.length
              ? variant.dates.map(date => `${date.slice(8)}/${date.slice(5, 7)}`).join(", ")
              : "Referência sem datas",
        ])
      : [
          [
            `${person.employee.registration} - ${person.employee.name}\n${person.employee.role}\nSetor: ${person.employee.sector}`,
            period?.encOnly ? "ENC" : "—",
            stateText(person.proposedSchedule),
            "Não se aplica",
            "Não apurada",
            model.referencesOnly ? "Sem datas" : "Sem trabalho com horário definido",
          ],
        ],
  );
  table(["Colaborador", "Turno", "Horários", "Intervalos", "Jornada", "Dias previstos"], rows, [2.2, 0.7, 2.3, 1.8, 0.8, 1.8]);
}

export function renderVariantsSection(canvas: ReportCanvas, model: OperationalReportModel, period?: PeriodPdfHeader) {
  const { paragraph, table } = canvas;
  const people = model.people;
  if (period?.encOnly) {
    const byRole = new Map<string, number>();
    for (const { employee } of people) byRole.set(employee.role, (byRole.get(employee.role) ?? 0) + 1);
    table(
      ["Cargo", "Classificação", "Colaboradores"],
      [...byRole].sort(([left], [right]) => compareSectors(left, right)).map(([role, count]) => [role, "ENC — Sem horário fixo", String(count)]),
      [2, 2, 1],
    );
    return;
  }
  paragraph(
    "Cada linha reúne colaboradores do mesmo setor, cargo e horário. Uma pessoa pode aparecer em mais de um horário; os totais não devem ser somados. Confira os dias de cada colaborador na seção de jornadas.",
  );
  const groups = new Map<
    string,
    { sector: string; role: string; variant: OperationalReportModel["people"][number]["proposedVariants"][number]; people: Set<string>; dates: Set<string> }
  >();
  for (const person of people)
    for (const variant of currentVariants(person)) {
      const key = `${person.employee.sector}\0${person.employee.role}\0${variant.shiftId}`;
      const group = groups.get(key) ?? {
        sector: person.employee.sector,
        role: person.employee.role,
        variant,
        people: new Set<string>(),
        dates: new Set<string>(),
      };
      group.people.add(person.employee.id);
      variant.dates.forEach(date => {
        group.dates.add(date);
      });
      groups.set(key, group);
    }
  const rows = [...groups.values()]
    .sort(
      (a, b) =>
        compareSectors(a.sector, b.sector) ||
        compareSectors(a.role, b.role) ||
        compareProposedSchedules(a.variant.schedule, b.variant.schedule) ||
        a.variant.code.localeCompare(b.variant.code),
    )
    .map(group => [
      `${group.sector}\n${group.role}\n${group.variant.code}`,
      group.variant.schedule,
      group.variant.interval,
      group.variant.daily,
      String(group.people.size),
      group.dates.size
        ? [...group.dates]
            .sort()
            .map(date => `${date.slice(8)}/${date.slice(5, 7)}`)
            .join(", ")
        : "Referência sem datas",
    ]);
  table(["Setor / cargo / turno", "Horários", "Intervalos", "Jornada", "Colaboradores", "Dias previstos"], rows, [1.2, 2, 1.7, 0.8, 1, 2]);
}
