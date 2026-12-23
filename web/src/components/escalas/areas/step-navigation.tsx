"use client";

import { Field, controlClass } from "../controls";
import styles from "../escalas.module.css";
import type { Area } from "./types";

export function StepNavigation({
  steps,
  selectedArea,
  visited,
  selectArea,
}: {
  steps: readonly { id: Area; label: string }[];
  selectedArea: Area;
  visited: ReadonlySet<Area>;
  selectArea: (next: Area) => void;
}) {
  return (
    <div className={styles.navigationFrame}>
      <div className={styles.desktopSectionPicker}>
        <nav aria-label="Etapas do planejamento" className={styles.guidedNavigation}>
          {steps.map((item) => {
            const panel =
              item.id === "roster"
                ? visited.has("roster") || visited.has("hours")
                  ? "roster"
                  : undefined
                : visited.has(item.id) || (item.id === "review" && visited.has("coverage")) || item.id === "generate"
                  ? item.id
                  : undefined;
            return (
              <button
                key={item.id}
                type="button"
                aria-current={selectedArea === item.id ? "step" : undefined}
                aria-controls={panel && `escala-area-${panel}`}
                className={styles.guidedStep}
                onClick={() => selectArea(item.id)}
              >
                {item.label}
              </button>
            );
          })}
        </nav>
      </div>
      <div className={styles.mobileSectionPicker}>
        <Field label="Área do planejamento">
          {(id) => (
            <select
              id={id}
              className={controlClass}
              value={selectedArea}
              onChange={(event) => {
                const next = steps.find((item) => item.id === event.target.value);
                if (next) selectArea(next.id);
              }}
            >
              {steps.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.label}
                </option>
              ))}
            </select>
          )}
        </Field>
      </div>
    </div>
  );
}
