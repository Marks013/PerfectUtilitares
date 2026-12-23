import type { BoundWorkforcePreview } from "../workspace/workspace-workforce-actions";

const dateLabel = (date: string) => date.split("-").reverse().join("/");

function describe(change: NonNullable<BoundWorkforcePreview["employmentChanges"]>[number]) {
  const days =
    change.removedDays && change.firstDate && change.lastDate
      ? `${change.removedDays === 1 ? "1 marcação removida" : `${change.removedDays} marcações removidas`}, de ${dateLabel(change.firstDate)} a ${dateLabel(change.lastDate)}`
      : "sem marcações para remover";
  if (change.left) return `sai do rascunho: não está na equipe desta filial no período, por transferência, saída da lista ou datas de vínculo (${days}).`;
  const employment = [
    change.activeFrom ? `admissão em ${dateLabel(change.activeFrom)}` : "",
    change.activeUntil ? `último dia em ${dateLabel(change.activeUntil)}` : "",
  ]
    .filter(Boolean)
    .join(", ");
  return `${days}${employment ? ` (${employment})` : ""}.`;
}

/** Days and people that the Base Global takes out of this draft: admission and dismissal dates, transfer or list exit. */
export function WorkforceEmploymentChanges({
  changes,
  people,
}: {
  changes: BoundWorkforcePreview["employmentChanges"];
  people: readonly { id: string; name: string }[];
}) {
  if (!changes?.length) return null;
  const names = new Map(people.map(person => [person.id, person.name]));
  return (
    <div role="note">
      <p>Quem sai do rascunho ou perde dias:</p>
      <ul>
        {changes.map(change => (
          <li key={change.employeeId}>
            Matrícula {change.registration}
            {names.get(change.employeeId) ? ` · ${names.get(change.employeeId)}` : ""}: {describe(change)}
          </li>
        ))}
      </ul>
    </div>
  );
}
