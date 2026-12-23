import type { ReviewTarget } from "../review/validation-guidance";

export type EscalaRecoveryContext = {
  employeeId?: string;
  date?: string;
  sector?: string;
  role?: string;
  start?: number;
  coverageView?: "minima" | "timeline";
};
export type EscalaRecoveryRequest = EscalaRecoveryContext & { target: ReviewTarget; request: number };

export function recoveryArea(target: ReviewTarget, context: EscalaRecoveryContext = {}): "team" | "coverage" | "roster" | "generate" | "adjustments" {
  if (target === "coverage" && context.coverageView === "minima") return "adjustments";
  return target === "team" || target === "coverage" || target === "roster" || target === "generate" ? target : "adjustments";
}

/** Reveal only the requested section and its ancestors, after React has mounted that area. */
function revealRecoveryElement(element: HTMLElement): void {
  for (let current: HTMLElement | null = element; current; current = current.parentElement) {
    if (current.tagName === "DETAILS") (current as HTMLDetailsElement).open = true;
  }
  const focus = element.tagName === "DETAILS" ? (element.querySelector<HTMLElement>(":scope > summary") ?? element) : element;
  focus.scrollIntoView({ behavior: "instant", block: "start" });
  focus.focus({ preventScroll: true });
}

export function revealRecoveryTarget(target: ReviewTarget, document: Pick<Document, "getElementById">, context: EscalaRecoveryContext = {}): boolean {
  const available = (id: string) => {
    const element = document.getElementById(id);
    for (let parent = element; parent; parent = parent.parentElement) {
      if (parent.hidden || parent.inert) return null;
    }
    return element;
  };
  const direct =
    target === "generate"
      ? "escala-generate-title"
      : target === "team" && context.employeeId
        ? "escala-employee-editor"
        : target === "roster" && context.employeeId
          ? "escala-roster-focus"
          : target === "coverage" && context.coverageView === "minima"
            ? "escala-coverage-required"
            : target === "coverage" && (context.coverageView === "timeline" || context.start !== undefined)
              ? "escala-coverage-timeline"
              : target === "intervals"
                ? "escala-short-meal"
                : "";
  if (direct) {
    const destination = available(direct);
    if (!destination) return false;
    revealRecoveryElement(destination);
    return true;
  }
  const preferred = target === "team" ? "escala-team-review" : target === "coverage" ? "escala-coverage-required" : `escala-${target}`;
  const element = available(preferred) ?? available(`escala-${target}`);
  if (!element) return false;
  revealRecoveryElement(element);
  return true;
}
