import type { EscalaEmployee, EscalaInput } from "@/lib/escalas/types";
import { personCardSections } from "./person-card-model";
import styles from "./escalas.module.css";

/** Single record of a person, read-only; each change still goes through the controls next to it. */
export function PersonCard({ input, person }: { input: Pick<EscalaInput, "assignments" | "shifts">; person: EscalaEmployee }) {
  return <details className="text-sm">
    <summary className="min-h-11 cursor-pointer py-2 font-semibold">Ficha da pessoa<span className="sr-only"> {person.name}</span></summary>
    <div className="grid gap-3 sm:grid-cols-2">
      {personCardSections(input, person).map(section => <section key={section.title} aria-label={section.title}>
        <h4 className="font-semibold">{section.title}</h4>
        <ul className={styles.muted}>{section.lines.map(line => <li key={line} className="break-words">{line}</li>)}</ul>
      </section>)}
    </div>
  </details>;
}
