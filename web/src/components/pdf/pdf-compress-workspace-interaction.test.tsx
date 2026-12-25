// PERFECT_PDF_REVALIDATION_V1_2

import Link from "next/link";
import { isValidElement, type ReactElement, type ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import { PdfCompressWorkspaceView } from "./pdf-compress-workspace-view";
import {
  applyCompressionSettingsPatch,
  getCompressionSelectionError,
  resolveCompressionCompletion,
  type CompressionSettings,
  type PdfOutput,
  type WorkState,
} from "./pdf-compress-workspace-model";

type ViewProps = Parameters<typeof PdfCompressWorkspaceView>[0];
type ViewModel = ViewProps["dropzone"] &
  ViewProps["selection"] &
  ViewProps["analysis"] &
  ViewProps["options"] &
  ViewProps["run"] &
  ViewProps["result"] &
  ViewProps["messages"];

/** A tela recebe os campos agrupados por assunto; os testes montam o estado como uma lista plana. */
function screen(state: ViewModel) {
  return PdfCompressWorkspaceView({
    dropzone: state,
    selection: state,
    analysis: state,
    options: state,
    run: state,
    result: state,
    messages: state,
  });
}

type LooseProps = {
  children?: ReactNode;
  [key: string]: unknown;
};

/** Entra nas partes da tela, que são funções sem hooks; o Link do Next fica como elemento. */
function children(element: ReactElement<LooseProps>): ReactNode {
  if (typeof element.type !== "function" || element.type === Link) return element.props.children;
  return (element.type as (props: LooseProps) => ReactNode)(element.props);
}

function visit(node: ReactNode, callback: (element: ReactElement<LooseProps>) => void): void {
  if (Array.isArray(node)) {
    for (const child of node) visit(child, callback);
    return;
  }
  if (!isValidElement<LooseProps>(node)) return;
  callback(node);
  visit(children(node), callback);
}

function findElement(root: ReactNode, predicate: (element: ReactElement<LooseProps>) => boolean): ReactElement<LooseProps> {
  let found: ReactElement<LooseProps> | null = null;
  visit(root, element => {
    if (!found && predicate(element)) found = element;
  });
  if (!found) throw new Error("Elemento esperado não encontrado.");
  return found;
}

function textContent(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textContent).join(" ");
  if (!isValidElement<LooseProps>(node)) return "";
  return textContent(children(node));
}

function makeOutput(outcome: "COMPRESSED" | "UNCHANGED", id = "output-1"): PdfOutput {
  return {
    id,
    kind: "OUTPUT",
    originalName: "documento.pdf",
    sizeBytes: outcome === "COMPRESSED" ? "500" : "1000",
    metadata: {
      compression: {
        sourceArtifactId: "source-1",
        sourceName: "documento.pdf",
        sourceSizeBytes: "1000",
        outcome,
        strategy: outcome === "COMPRESSED" ? "IMAGE_RECOMPRESSION" : "SKIP",
      },
    },
  };
}

function makeSettings(): CompressionSettings {
  return {
    preset: "BALANCED",
    method: "AUTO",
    dpi: 150,
    colorMode: "KEEP_DETECTED",
    imageQuality: 72,
    monochromeThreshold: 160,
    userOverrides: {
      method: false,
      dpi: false,
      colorMode: false,
      imageQuality: false,
      monochromeThreshold: false,
    },
  };
}

function makeModel(options?: { phase?: WorkState["phase"]; outputs?: PdfOutput[] }) {
  const file = new File(["x"], "documento.pdf", {
    type: "application/pdf",
    lastModified: 1_700_000_000_000,
  });
  const outputs = options?.outputs ?? [makeOutput("UNCHANGED")];
  const phase = options?.phase ?? "UNCHANGED";
  const updateSettings = vi.fn();
  const applyPreset = vi.fn();

  const model = {
    analyses: [],
    analysisProgress: null,
    analysisSummary: null,
    analyzing: false,
    applyDocumentRecommendation: vi.fn(),
    applyPreset,
    busy: false,
    error: null,
    files: [file],
    getInputProps: () => ({}),
    getRootProps: (props: LooseProps) => props,
    inputBytes: file.size,
    isDragActive: false,
    jobId: "job-1",
    outputBytes: outputs.reduce((total, output) => total + Number(output.sizeBytes), 0),
    outputs,
    processFiles: vi.fn(async () => undefined),
    removeFile: vi.fn(),
    savedPercent: 0,
    setError: vi.fn(),
    setWarning: vi.fn(),
    settings: makeSettings(),
    updateSettings,
    warning: null,
    work: {
      phase,
      progress: 100,
      detail:
        phase === "PARTIAL"
          ? "Alguns arquivos foram compactados"
          : phase === "UNCHANGED"
            ? "Os arquivos já estavam bem otimizados"
            : "Compactação concluída com sucesso",
    },
  } as unknown as ViewModel;

  return { model, updateSettings, applyPreset };
}

describe("PDF compression workspace interaction regressions", () => {
  it("puts upload before compression controls and reveals the controls after analysis", () => {
    const { model } = makeModel({ outputs: [] });
    const testIds = (state: ViewModel) => {
      const ids: string[] = [];
      visit(screen(state), ({ props }) => {
        const id = (props as { "data-testid"?: unknown })["data-testid"];
        if (typeof id === "string") ids.push(id);
      });
      return ids;
    };

    const empty = testIds({ ...model, files: [], settings: null });
    expect(empty).toContain("pdf-dropzone");
    expect(empty).not.toContain("pdf-compress-settings");

    const analyzing = testIds({ ...model, analyzing: true });
    expect(analyzing).toContain("pdf-compress-settings");
    expect(analyzing).not.toContain("pdf-quality-control");
    expect(analyzing).not.toContain("pdf-compression-advanced");

    const ready = testIds(model);
    expect(ready).toContain("pdf-quality-control");
    expect(ready).toContain("pdf-compression-advanced");
    expect(ready.indexOf("pdf-dropzone")).toBeLessThan(ready.indexOf("pdf-quality-control"));
  });

  it("does not call an unchanged rejected candidate already optimized", () => {
    const output = makeOutput("UNCHANGED");
    if (!output.metadata?.compression) throw new Error("Missing compression metadata");
    output.metadata.compression.strategy = "IMAGE_RECOMPRESSION";
    output.metadata.compression.planReason = "Original mantido: falha na verificação de integridade.";
    const completion = resolveCompressionCompletion([output]);
    expect(completion.detail).not.toContain("já estavam bem otimizados");
    const root = screen(makeModel({ outputs: [output] }).model);
    expect(textContent(root)).not.toContain("já estavam bem otimizados");
    expect(textContent(root)).toContain("Nenhuma redução segura foi obtida");
    expect(textContent(root)).toContain("Original mantido: falha na verificação de integridade.");
    expect(textContent(root)).not.toContain("experimente o perfil Compacto");
  });

  it.each([
    { preset: "BALANCED", dpi: 150, sourceDpi: 220, expected: "experimente o perfil Compacto" },
    { preset: "SCREEN", dpi: 120, sourceDpi: 220, expected: "tente 96 DPI" },
    { preset: null, dpi: 150, sourceDpi: 108, expected: "tente 96 DPI" },
    { preset: null, dpi: 96, sourceDpi: 220, expected: "tente 72 DPI" },
    { preset: null, dpi: 72, sourceDpi: 220, expected: null },
    { preset: "AUTOMATIC", dpi: 150, sourceDpi: 220, expected: null },
  ] as const)("uses the measured source and $preset's $dpi DPI when advising a retry", ({ preset, dpi, sourceDpi, expected }) => {
    const output = makeOutput("UNCHANGED");
    if (!output.metadata?.compression) throw new Error("Missing compression metadata");
    output.metadata.compression.analysis = { contentKind: "SCANNED", sourceDpi };
    const { model } = makeModel({ outputs: [output] });
    const root = screen({ ...model, settings: { ...makeSettings(), preset, dpi } });
    if (expected) expect(textContent(root)).toContain(expected);
    else expect(textContent(root)).not.toContain("Se precisar reduzir mais");
  });

  it("does not advise recompressing a signed or vector PDF without relevant image resolution", () => {
    const signed = makeOutput("UNCHANGED", "signed");
    const vector = makeOutput("UNCHANGED", "vector");
    if (!signed.metadata?.compression || !vector.metadata?.compression) throw new Error("Missing compression metadata");
    signed.metadata.compression.analysis = null;
    signed.metadata.compression.planReason = "Original mantido para preservar a assinatura digital.";
    vector.metadata.compression.analysis = { contentKind: "VECTOR", sourceDpi: 240 };
    const root = screen(makeModel({ outputs: [signed, vector] }).model);
    expect(textContent(root)).toContain("Original mantido para preservar a assinatura digital.");
    expect(textContent(root)).toMatch(/Originais:\s*2/);
    expect(textContent(root)).not.toContain("Se precisar reduzir mais");
  });

  it("prefers the requested DPI recorded with each file when building the retry hint", () => {
    const output = makeOutput("UNCHANGED");
    if (!output.metadata?.compression) throw new Error("Missing compression metadata");
    output.metadata.compression.analysis = { contentKind: "SCANNED_OCR", sourceDpi: 200 };
    output.metadata.compression.requested = { quality: "CUSTOM", dpi: 96 };
    const root = screen(makeModel({ outputs: [output] }).model);
    expect(textContent(root)).toContain("tente 72 DPI");
    expect(textContent(root)).not.toContain("experimente o perfil Compacto");
  });

  it("keeps technical details closed and outside the download link", () => {
    const root = screen(makeModel({ phase: "SUCCEEDED", outputs: [makeOutput("COMPRESSED")] }).model);
    const link = findElement(root, element => element.type === "a" && element.props.href === "/api/pdf/jobs/job-1/outputs/output-1");
    expect(textContent(link)).toContain("documento.pdf");
    expect(textContent(link)).not.toContain("IMAGE_RECOMPRESSION");
    visit(link, element => {
      expect(element.type).not.toBe("details");
      expect(element.type).not.toBe("summary");
    });
    const details = findElement(root, element => element.type === "details" && textContent(element).includes("Detalhes técnicos da compactação"));
    expect(details.props.open).not.toBe(true);
    expect(textContent(details)).toContain("IMAGE_RECOMPRESSION");
  });

  it("keeps recompression available and wires user overrides after a result", () => {
    const { model, updateSettings, applyPreset } = makeModel();
    const root = screen(model);

    expect(textContent(root)).toContain("Comprimir novamente");
    expect(textContent(root)).toContain("Opções avançadas");

    const advanced = findElement(root, element => element.type === "details");
    expect(advanced.props.open).not.toBe(true);

    const quality = findElement(
      root,
      element => element.type === "input" && element.props.type === "range" && element.props.min === 35 && element.props.max === 95,
    );
    const qualityChange = quality.props.onChange;
    expect(typeof qualityChange).toBe("function");
    if (typeof qualityChange === "function") {
      qualityChange({ target: { value: "65" } });
    }
    expect(updateSettings).toHaveBeenCalledWith({ imageQuality: 65 });

    const balanced = findElement(
      root,
      element => element.type === "input" && element.props.name === "compression-preset" && element.props.value === "BALANCED",
    );
    const presetChange = balanced.props.onChange;
    expect(typeof presetChange).toBe("function");
    if (typeof presetChange === "function") presetChange();
    expect(applyPreset).toHaveBeenCalledWith("BALANCED");
  });

  it("renders UNCHANGED and PARTIAL as distinct result states", () => {
    const unchangedRoot = screen(
      makeModel({
        phase: "UNCHANGED",
        outputs: [makeOutput("UNCHANGED")],
      }).model,
    );
    expect(textContent(unchangedRoot)).toContain("Nenhuma redução segura foi obtida");
    expect(textContent(unchangedRoot)).toContain("original disponível");

    const partialRoot = screen(
      makeModel({
        phase: "PARTIAL",
        outputs: [makeOutput("COMPRESSED")],
      }).model,
    );
    expect(textContent(partialRoot)).toContain("Lote concluído com falhas");
  });

  it("counts a mixed batch and distinguishes the available downloads from the whole lot", () => {
    const { model } = makeModel({ phase: "PARTIAL", outputs: [makeOutput("COMPRESSED"), makeOutput("UNCHANGED", "kept")] });
    const root = screen({ ...model, savedPercent: 25 });
    const status = findElement(root, panel => panel.props.role === "status" && textContent(panel).includes("Lote concluído com falhas"));
    expect(textContent(status)).toMatch(/Com redução:\s*1\s*·\s*Originais:\s*1/);
    expect(textContent(status)).toContain("25% menor nos arquivos disponíveis");
    const kept = findElement(root, element => element.props.href === "/api/pdf/jobs/job-1/outputs/kept");
    expect(textContent(kept)).toContain("Baixar arquivo original");
    expect(textContent(root)).toContain("Baixar todos em ZIP");
  });

  it("does not claim reduced files or total savings for a failed batch returning only originals without source size", () => {
    const original = makeOutput("UNCHANGED");
    if (!original.metadata?.compression) throw new Error("Missing compression metadata");
    delete original.metadata.compression.sourceSizeBytes;
    const { model } = makeModel({ phase: "PARTIAL", outputs: [original] });
    const root = screen({ ...model, savedPercent: 56 });
    expect(textContent(root)).toContain("Lote concluído com falhas");
    expect(textContent(root)).toContain("comparação de tamanho indisponível");
    expect(textContent(root)).not.toContain("Alguns arquivos foram compactados");
    expect(textContent(root)).not.toContain("56% menor");
  });

  it("auto-downloads only when every successful output was compressed", () => {
    expect(resolveCompressionCompletion([makeOutput("UNCHANGED")], null)).toMatchObject({
      phase: "UNCHANGED",
      autoDownload: false,
    });

    expect(resolveCompressionCompletion([makeOutput("COMPRESSED")], "PDF_COMPRESSION_PARTIAL")).toMatchObject({
      phase: "PARTIAL",
      autoDownload: false,
    });

    expect(resolveCompressionCompletion([makeOutput("COMPRESSED"), makeOutput("COMPRESSED", "output-2")], null)).toMatchObject({
      phase: "SUCCEEDED",
      autoDownload: true,
    });

    expect(resolveCompressionCompletion([makeOutput("COMPRESSED"), makeOutput("UNCHANGED", "output-2")], null)).toMatchObject({
      phase: "SUCCEEDED",
      autoDownload: false,
    });
  });

  it("refuses a selection above the file or size limit instead of sending part of it", () => {
    const file = (size: number) => Object.defineProperty(new File([], "a.pdf"), "size", { value: size });
    expect(getCompressionSelectionError(Array.from({ length: 20 }, () => file(1)))).toBeNull();
    expect(getCompressionSelectionError(Array.from({ length: 21 }, () => file(1)))).toBe("Comprima até 20 PDFs por vez.");
    expect(getCompressionSelectionError(Array.from({ length: 6 }, () => file(100 * 1024 * 1024)))).toBe(
      "O conjunto de arquivos ultrapassa o limite total de 500 MB.",
    );
  });

  it("keeps automatic decisions per document except for explicitly changed settings", () => {
    const automatic = { ...makeSettings(), preset: "AUTOMATIC" as const };
    const withCustomDpi = applyCompressionSettingsPatch(automatic, { dpi: 120 });
    const withCustomQuality = applyCompressionSettingsPatch(withCustomDpi, { imageQuality: 83 });
    expect(withCustomQuality).toEqual({
      ...automatic,
      dpi: 120,
      imageQuality: 83,
      userOverrides: { ...automatic.userOverrides, dpi: true, imageQuality: true },
    });
  });

  it("turns a fixed preset into custom settings after an explicit change", () => {
    const balanced = makeSettings();
    expect(applyCompressionSettingsPatch(balanced, { dpi: 120 })).toEqual({
      ...balanced,
      preset: null,
      dpi: 120,
      userOverrides: { ...balanced.userOverrides, dpi: true },
    });
  });
});
