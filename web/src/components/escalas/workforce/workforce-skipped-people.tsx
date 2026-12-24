import { addDays } from "@/lib/escalas/dates";
import { buttonClass } from "../controls";
import layoutStyles from "../styles/layout.module.css";
import type { WorkforcePendingPeople as Pending } from "../workspace/workspace-workforce-actions";

export type SkippedWorkforcePeople = Pending["people"] | undefined;

const day = (date: string) => date.split("-").reverse().slice(0, 2).join("/");

/** Consecutive days read as one range: "13/12 a 18/12, 21/12". */
function dayRanges(dates: readonly string[]) {
  const ranges: [string, string][] = [];
  for (const date of [...dates].sort()) {
    const last = ranges.at(-1);
    if (last && addDays(last[1], 1) === date) last[1] = date;
    else ranges.push([date, date]);
  }
  return ranges.map(([from, to]) => (from === to ? day(from) : `${day(from)} a ${day(to)}`)).join(", ");
}

function PeopleList({ people }: { people: Pending["people"] }) {
  return (
    <ul>
      {people.map(person => {
        const dates = person.dates ?? (person.date ? [person.date] : []);
        return (
          <li key={person.registration}>
            <strong>
              Matrícula {person.registration}
              {person.name ? ` · ${person.name}` : ""}
            </strong>
            <br />
            Dias: {dates.length ? dayRanges(dates) : "nenhum dia específico; o período inteiro da pessoa ficou como estava"}
            <br />
            Motivo: {person.message} {person.action}
          </li>
        );
      })}
    </ul>
  );
}

/** People whose conflict was isolated: they stay as saved and need a manual adjustment. */
export function WorkforceSkippedPeople({ people }: { people: SkippedWorkforcePeople }) {
  if (!people?.length) return null;
  return (
    <div role="note">
      <p>{people.length} pessoa(s) ficam como estão neste rascunho e precisam de ajuste manual. As demais são atualizadas.</p>
      <PeopleList people={people} />
    </div>
  );
}

/** The same list after the update was applied, so it does not vanish with the preview. */
export function WorkforcePendingPeople({ pending, workspaceId, onClose }: { pending: Pending | null; workspaceId: string | undefined; onClose: () => void }) {
  if (!pending || pending.workspaceId !== workspaceId) return null;
  return (
    <section className={layoutStyles.stackSmall} aria-label="Pessoas para ajuste manual">
      <p>{pending.people.length} pessoa(s) ficaram como estavam neste rascunho e precisam de ajuste manual.</p>
      <PeopleList people={pending.people} />
      <div className={layoutStyles.actions}>
        <button type="button" className={buttonClass} onClick={onClose}>
          Fechar lista
        </button>
      </div>
    </section>
  );
}
