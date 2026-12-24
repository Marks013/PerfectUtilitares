import type { EscalaEmployee, EscalaInput } from "@/lib/escalas/types";
import { LazyDetails } from "../shared/lazy-details";
import { personCardSections } from "./person-card-model";
import textStyles from "../styles/text.module.css";

/** Single record of a person, read-only; each change still goes through the controls next to it. */
export function PersonCard({ input, person }: { input: EscalaInput; person: EscalaEmployee }) {
  // A lista da equipe tem uma ficha por pessoa; o conteúdo só é montado quando alguém abre.
  return (
    <LazyDetails
      className="text-sm"
      summaryClassName="min-h-11 cursor-pointer py-2 font-semibold"
      summary={
        <>
          Ficha da pessoa<span className="sr-only"> {person.name}</span>
        </>
      }
    >
      {() => (
        <div className="grid gap-3 sm:grid-cols-2">
          {personCardSections(input, person).map(section => (
            <section key={section.title} aria-label={section.title}>
              <h4 className="font-semibold">{section.title}</h4>
              <ul className={textStyles.muted}>
                {section.lines.map(line => (
                  <li key={line} className="break-words">
                    {line}
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </div>
      )}
    </LazyDetails>
  );
}
