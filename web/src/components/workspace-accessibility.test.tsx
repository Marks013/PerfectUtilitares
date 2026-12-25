import { isValidElement, type ReactElement, type ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import { JornadaValidationFields } from "./jornada-validation-form-sections";
import { PhotoOutputPanel } from "./photo-3x4-workspace-output-panel";
import { Button } from "@/components/ui/button";

type Props = { children?: ReactNode; [key: string]: unknown };

function elements(root: ReactNode): ReactElement<Props>[] {
  if (Array.isArray(root)) return root.flatMap(elements);
  if (!isValidElement<Props>(root)) return [];
  return [root, ...elements(root.props.children)];
}

function text(root: ReactNode): string {
  if (typeof root === "string" || typeof root === "number") return String(root);
  if (Array.isArray(root)) return root.map(text).join("");
  return isValidElement<Props>(root) ? text(root.props.children) : "";
}

/** Abre as seções da tela de fotos (sem hooks) para enxergar o que elas desenham. */
function photoElements(root: ReactNode): ReactElement<Props>[] {
  return elements(root).flatMap(node =>
    typeof node.type === "function" ? [node, ...photoElements((node.type as (props: Props) => ReactNode)(node.props))] : [node],
  );
}

function jornadaProps(errors: Record<string, { message: string }>, mode: string, onClear?: () => void) {
  return {
    errors,
    horariosField: { name: "horarios" },
    segundaJornadaField: { name: "segundaJornadaHorarios" },
    sabadoField: { name: "sabadoHorarios" },
    interjornadaAtiva: mode === "interjornada",
    canShowSabado: mode === "sabado",
    onClear,
  } as unknown as Parameters<typeof JornadaValidationFields>[0];
}

function photoProps(addBorder: boolean, borderWidth: number) {
  return {
    hasFiles: false,
    contrast: 1,
    brightness: 1,
    watchedAddBorder: addBorder,
    watchedQuality: 92,
    form: {
      watch: vi.fn(() => borderWidth),
      register: vi.fn(() => ({})),
      formState: { errors: {} },
    },
  } as unknown as Parameters<typeof PhotoOutputPanel>[0];
}

describe("workspace accessibility and output information", () => {
  it.each([
    ["horarios", "jornada-horarios", "principal"],
    ["segundaJornadaHorarios", "jornada-segunda", "interjornada"],
    ["sabadoHorarios", "jornada-sabado", "sabado"],
  ])("associates the %s validation error with its input", (field, id, mode) => {
    const nodes = elements(JornadaValidationFields(jornadaProps({ [field]: { message: "Confira os horários." } }, mode)));
    const input = nodes.find(node => node.type === "input" && node.props.id === id);
    expect(input?.props["aria-invalid"]).toBe(true);
    const references = String(input?.props["aria-describedby"]).split(" ");
    expect(references).toContain(`${id}-error`);
    for (const reference of references) {
      expect(nodes.some(node => node.props.id === reference)).toBe(true);
    }
    const error = nodes.find(node => node.props.id === `${id}-error`);
    expect(error?.props.role).toBe("alert");
    expect(text(error)).toContain("Confira os horários.");
  });

  it("does not mark a valid field invalid and preserves its hint", () => {
    const nodes = elements(JornadaValidationFields(jornadaProps({}, "principal")));
    const input = nodes.find(node => node.props.id === "jornada-horarios");
    expect(input?.props["aria-invalid"]).toBeUndefined();
    expect(input?.props["aria-describedby"]).toBe("jornada-horarios-hint");
    expect(nodes.find(node => node.props.id === "jornada-horarios-hint")).toBeDefined();
  });

  it("places Jornada's clear action after the input and its primary action", () => {
    const onClear = vi.fn();
    const nodes = elements(JornadaValidationFields(jornadaProps({}, "principal", onClear)));
    const input = nodes.findIndex(node => node.props.id === "jornada-horarios");
    const submit = nodes.findIndex(node => node.type === Button && node.props.type === "submit");
    const clear = nodes.findIndex(node => node.type === Button && node.props.onClick === onClear);
    expect(input).toBeGreaterThanOrEqual(0);
    expect(submit).toBeGreaterThan(input);
    expect(clear).toBeGreaterThan(submit);
    expect(nodes[clear].props.type).toBe("button");
  });

  it.each([
    [true, 5, "354 × 472 px"],
    [false, 5, "354 × 472 px"],
    [true, 80, "354 × 472 px"],
    [true, 0, "Confira a borda"],
    [true, 2.5, "Confira a borda"],
  ])("reports actual dimensions for border=%s width=%s", (addBorder, borderWidth, expected) => {
    const root = PhotoOutputPanel(photoProps(addBorder, borderWidth));
    const nodes = photoElements(root);
    const output = nodes.find(node => node.type === "output");
    expect(text(output)).toBe(expected);
    expect(output?.props["aria-live"]).toBe("polite");
    expect(
      nodes
        .filter(node => typeof node.type === "string")
        .map(text)
        .join(""),
    ).not.toContain("NaN");
  });
});
