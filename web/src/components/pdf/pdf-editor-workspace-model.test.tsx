import type { PDFDocumentProxy } from "pdfjs-dist";
import { Children, isValidElement, type ReactElement } from "react";
import { describe, expect, it, vi } from "vitest";
import { EditorCanvas } from "./pdf-editor-workspace-model";

const state = vi.hoisted(() => ({ preview: "ready" }));

vi.mock("react", async original => ({
  ...(await original<typeof import("react")>()),
  useRef: (current: unknown) => ({ current }),
  useState: (value: unknown) => [value === "loading" ? state.preview : value, vi.fn()],
  useEffect: vi.fn(),
}));

describe("editor canvas interaction lock", () => {
  it.each([
    { locked: true, preview: "ready", allowed: false },
    { locked: false, preview: "ready", allowed: true },
    { locked: false, preview: "loading", allowed: false },
    { locked: false, preview: "failed", allowed: false },
  ])("allows text only on an editable preview ($locked, $preview)", ({ locked, preview, allowed }) => {
    state.preview = preview;
    const onAdd = vi.fn();
    const tree = EditorCanvas({
      annotations: [],
      color: "#000000",
      document: {} as PDFDocumentProxy,
      fontSize: 18,
      lineWidth: 3,
      locked,
      onAdd,
      opacity: 0.35,
      page: { id: "page", artifactId: "input", sourcePage: 1, rotation: 0 },
      text: "Anotação",
      tool: "TEXT",
    });
    const overlay = Children.toArray(tree.props.children).find(
      child => isValidElement<{ "data-testid"?: string }>(child) && child.props["data-testid"] === "pdf-editor-canvas__overlay",
    ) as ReactElement<{ onPointerDown: (event: unknown) => void }>;
    overlay.props.onPointerDown({
      clientX: 25,
      clientY: 50,
      currentTarget: { getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 200 }) },
    });
    expect(onAdd).toHaveBeenCalledTimes(allowed ? 1 : 0);
    if (allowed) expect(onAdd).toHaveBeenCalledWith(expect.objectContaining({ x: 0.25, y: 0.25, text: "Anotação" }));
  });
});
