export type SkippedWorkforcePeople = readonly { registration: string; date?: string; message: string; action: string }[] | undefined;

/** People whose conflict was isolated: they stay as saved and need a manual adjustment. */
export function WorkforceSkippedPeople({ people }: { people: SkippedWorkforcePeople }) {
  if (!people?.length) return null;
  return <div role="note">
    <p>{people.length} pessoa(s) ficam como estão neste rascunho e precisam de ajuste manual. As demais são atualizadas.</p>
    <ul>{people.map(person => <li key={person.registration}>
      Matrícula {person.registration}{person.date ? ` em ${person.date.split("-").reverse().join("/")}` : ""} · {person.message} {person.action}</li>)}</ul>
  </div>;
}
