import { useId } from "react";
import { Check } from "./controls";
import styles from "./escalas.module.css";
import { WEEKDAYS } from "./workspace-model";

export function EmployeeDayChoices({ values, change, label }: {
  values: number[];
  change: (days: number[]) => void;
  label: string;
}) {
  const hint = useId();
  return (
    <fieldset className="min-w-0" aria-describedby={hint}>
      <legend className="text-sm font-semibold">{label}</legend>
      <p id={hint} className={styles.fieldHint}>Marque os dias preferidos para as próximas escalas. Para mudar uma folga já marcada, abra a grade.</p>
      <div className="flex flex-wrap gap-x-4">
        {WEEKDAYS.map((day, index) => (
          <Check
            key={day}
            label={day}
            checked={values.includes(index)}
            onChange={(checked) =>
              change(checked ? [...values, index].sort() : values.filter((value) => value !== index))
            }
          />
        ))}
      </div>
    </fieldset>
  );
}
