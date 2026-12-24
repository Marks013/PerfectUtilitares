import { lastChangeLine, latestClockOf, saturdayClockAfterChange } from "@/lib/escalas/imports/latest-clock";
import type { buildEscalaPresentation } from "@/lib/escalas/presentation/presentation";

/** Horário no painel da pessoa na grade: quem mudou de horário vê só o atual e o dia da mudança. */
export function RosterClockSummary({ person }: { person?: ReturnType<typeof buildEscalaPresentation>["people"][number] }) {
  const latest = person && latestClockOf(person);
  const saturday = person && saturdayClockAfterChange(person);
  if (latest)
    return (
      <p className="max-w-64 whitespace-normal text-xs">
        {latest.schedule}
        {saturday && <span className="block">Sábado: {saturday.schedule}</span>}
        <span className="block text-app-muted">{lastChangeLine(latest.since)}</span>
      </p>
    );
  const variants = person?.proposedVariants ?? [];
  return (
    <>
      <p className="max-w-64 whitespace-normal text-xs">{variants.length > 1 ? "Varia no mês; consulte os horários" : person?.proposedSchedule}</p>
      {variants.length > 1 && (
        <details className="font-normal">
          <summary className="min-h-11 cursor-pointer py-1 text-xs">Ver variação dos horários</summary>
          <ul className="max-w-64 whitespace-normal text-xs">
            {variants.map(variant => (
              <li key={variant.shiftId}>
                {variant.code} · {variant.schedule} · dias {variant.dates.map(date => date.slice(8)).join(", ")}
              </li>
            ))}
          </ul>
        </details>
      )}
    </>
  );
}
