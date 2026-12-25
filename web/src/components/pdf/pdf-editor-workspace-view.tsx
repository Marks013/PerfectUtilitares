"use client";

import { ArrowLeft, Check, Download, Eraser, Loader2, Redo2, Save, Trash2, Undo2, Upload } from "lucide-react";
import Link from "next/link";
import { useMemo } from "react";
import { triggerDownload } from "../shared/download-blob";
import type { usePdfEditorWorkspaceController } from "./use-pdf-editor-workspace";
import { EditorCanvas, TOOL_OPTIONS } from "./pdf-editor-workspace-model";
import { PdfPageThumbnail } from "./pdf-page-thumbnail";
import actionStyles from "./styles/actions.module.css";
import editorStyles from "./styles/editor.module.css";
import shellStyles from "./styles/shell.module.css";

type Model = ReturnType<typeof usePdfEditorWorkspaceController>;

function EditorHeader({ operation, saveState, canUndo, canRedo, undo, redo }: Model["header"]) {
  return (
    <header className={shellStyles.workspaceHeader}>
      <div>
        <Link href="/pdf">
          <ArrowLeft className="size-4" aria-hidden="true" />
          Ferramentas PDF
        </Link>
        <p className={shellStyles.eyebrow}>{operation === "ANNOTATE" ? "Anotar PDF" : "Editar PDF"}</p>
        <h1>{operation === "ANNOTATE" ? "Destaque e registre observações" : "Adicione conteúdo ao documento"}</h1>
      </div>
      <div className={editorStyles.editorHeaderActions}>
        <span className={editorStyles.saveState} data-testid="pdf-save-state" data-state={saveState}>
          {saveState === "saving"
            ? "Salvando"
            : saveState === "saved"
              ? "Alterações salvas"
              : saveState === "error"
                ? "Falha ao salvar"
                : "Rascunho automático"}
        </span>
        {saveState === "error" ? <span role="alert">Alterações não salvas. Use Salvar PDF para tentar novamente.</span> : null}
        <button type="button" className={shellStyles.iconButton} title="Desfazer" disabled={!canUndo} onClick={undo}>
          <Undo2 className="size-4" aria-hidden="true" />
        </button>
        <button type="button" className={shellStyles.iconButton} title="Refazer" disabled={!canRedo} onClick={redo}>
          <Redo2 className="size-4" aria-hidden="true" />
        </button>
      </div>
    </header>
  );
}

function EditorDropzone({ getRootProps, getInputProps, isDragActive, recovering, uploadProgress }: Model["upload"]) {
  return (
    <div {...getRootProps()} className={`${shellStyles.dropzone} ${shellStyles.dropzoneEditor}`} data-testid="pdf-editor-dropzone" data-active={isDragActive}>
      <input {...getInputProps({ "aria-label": "Selecionar um arquivo PDF" })} />
      {recovering ? (
        <>
          <Loader2 className="size-8 animate-spin" aria-hidden="true" />
          <strong>Reabrindo edição</strong>
          <span>Aguarde enquanto o documento é reaberto.</span>
        </>
      ) : uploadProgress !== null ? (
        <>
          <Loader2 className="size-8 animate-spin" aria-hidden="true" />
          <strong>Enviando PDF</strong>
          <div className={`${actionStyles.progress} ${actionStyles.progressDropzone}`}>
            <span style={{ width: `${uploadProgress}%` }} />
          </div>
          <small>{uploadProgress}%</small>
        </>
      ) : (
        <>
          <Upload className="size-8" aria-hidden="true" />
          <strong>Solte um PDF aqui</strong>
          <span>ou selecione um arquivo de até 100 MB</span>
        </>
      )}
    </div>
  );
}

type SheetProps = Model["sheet"] & { document: NonNullable<Model["sheet"]["document"]>; selectedPage: NonNullable<Model["sheet"]["selectedPage"]> };

function EditorPageList({ document, fileName, pages, selectedPage, setSelectedPageId, annotations }: SheetProps & Pick<Model["marks"], "annotations">) {
  const annotatedPageIds = useMemo(() => new Set(annotations.map(annotation => annotation.pageId)), [annotations]);
  return (
    <aside className={editorStyles.editorPages} aria-label="Páginas">
      <div className={editorStyles.editorPagesTitle} data-testid="pdf-editor-pages__title">
        <strong>{fileName}</strong>
        <span>{pages.length} páginas</span>
      </div>
      <div className={editorStyles.editorPagesList}>
        {pages.map((page, index) => (
          <button
            key={page.id}
            type="button"
            className={editorStyles.editorPage}
            data-testid="pdf-editor-page"
            data-selected={page.id === selectedPage.id}
            onClick={() => setSelectedPageId(page.id)}
          >
            <PdfPageThumbnail document={document} pageNumber={page.sourcePage} rotation={page.rotation} />
            <span>Página {index + 1}</span>
            {annotatedPageIds.has(page.id) ? <Check className="size-3.5" aria-label="Página alterada" /> : null}
          </button>
        ))}
      </div>
    </aside>
  );
}

function EditorStage({
  document,
  selectedPage,
  locked,
  drawing: { color, fontSize, lineWidth, opacity, text, tool, setTool },
  pageAnnotations,
  commitAnnotations,
}: Pick<SheetProps, "document" | "selectedPage"> & Pick<Model, "locked" | "drawing"> & Pick<Model["marks"], "pageAnnotations" | "commitAnnotations">) {
  return (
    <main className={editorStyles.editorStage}>
      <div className={editorStyles.editorToolbar} role="toolbar">
        {TOOL_OPTIONS.map(option => {
          const Icon = option.icon;
          return (
            <button
              key={option.value}
              type="button"
              data-active={tool === option.value}
              disabled={locked}
              title={option.label}
              onClick={() => setTool(option.value)}
            >
              <Icon className="size-4" aria-hidden="true" />
              <span>{option.label}</span>
            </button>
          );
        })}
      </div>
      <div className={editorStyles.editorStageScroll}>
        <EditorCanvas
          key={selectedPage.id}
          locked={locked}
          annotations={pageAnnotations}
          color={color}
          document={document}
          fontSize={fontSize}
          lineWidth={lineWidth}
          opacity={opacity}
          page={selectedPage}
          text={text}
          tool={tool}
          onAdd={annotation => commitAnnotations(current => [...current, annotation])}
        />
      </div>
    </main>
  );
}

function EditorProperties({
  selectedPage,
  locked,
  drawing: { color, fontSize, lineWidth, opacity, tool, register },
  pageAnnotations,
  commitAnnotations,
}: Pick<SheetProps, "selectedPage"> & Pick<Model, "locked" | "drawing"> & Pick<Model["marks"], "pageAnnotations" | "commitAnnotations">) {
  return (
    <aside className={editorStyles.editorProperties} data-testid="pdf-editor-properties">
      <section>
        <h2>Propriedades</h2>
        <label>
          Cor
          <span className={editorStyles.colorControl}>
            <input type="color" disabled={locked} {...register("color")} />
            <code>{color.toUpperCase()}</code>
          </span>
        </label>
        {tool === "TEXT" ? (
          <>
            <label>
              Texto
              <textarea maxLength={2_000} disabled={locked} rows={4} {...register("text")} />
            </label>
            <label>
              Tamanho <span>{fontSize} pt</span>
              <input type="range" min="8" max="96" disabled={locked} {...register("fontSize", { valueAsNumber: true })} />
            </label>
          </>
        ) : null}
        {tool === "DRAW" ? (
          <label>
            Espessura <span>{lineWidth} pt</span>
            <input type="range" min="1" max="24" disabled={locked} {...register("lineWidth", { valueAsNumber: true })} />
          </label>
        ) : null}
        {tool === "HIGHLIGHT" || tool === "RECTANGLE" || tool === "DRAW" ? (
          <label>
            Opacidade <span>{Math.round(opacity * 100)}%</span>
            <input type="range" min="0.05" max="1" step="0.05" disabled={locked} {...register("opacity", { valueAsNumber: true })} />
          </label>
        ) : null}
      </section>

      <section>
        <div className={editorStyles.editorPropertiesHeading}>
          <h2>Elementos nesta página</h2>
          <span>{pageAnnotations.length}</span>
        </div>
        <div className={editorStyles.editorElements}>
          {pageAnnotations.length ? (
            pageAnnotations.map((annotation, index) => (
              <div key={annotation.id}>
                <span className={editorStyles.editorElementsSwatch} style={{ background: annotation.color }} />
                <span>
                  {annotation.type === "TEXT"
                    ? annotation.text
                    : annotation.type === "HIGHLIGHT"
                      ? `Destaque ${index + 1}`
                      : annotation.type === "RECTANGLE"
                        ? `Retângulo ${index + 1}`
                        : `Desenho ${index + 1}`}
                </span>
                <button
                  type="button"
                  title="Excluir elemento"
                  disabled={locked}
                  onClick={() => commitAnnotations(current => current.filter(item => item.id !== annotation.id))}
                >
                  <Trash2 className="size-4" aria-hidden="true" />
                </button>
              </div>
            ))
          ) : (
            <p>Nenhum elemento nesta página.</p>
          )}
        </div>
        {pageAnnotations.length ? (
          <button
            type="button"
            className={editorStyles.editorClear}
            disabled={locked}
            onClick={() => commitAnnotations(current => current.filter(annotation => annotation.pageId !== selectedPage.id))}
          >
            <Eraser className="size-4" aria-hidden="true" />
            Limpar página
          </button>
        ) : null}
      </section>
    </aside>
  );
}

function EditorFooter({
  processing,
  jobId,
  finish,
  locked,
  saveState,
  annotations,
}: Model["run"] & Pick<Model, "locked"> & Pick<Model["header"], "saveState"> & Pick<Model["marks"], "annotations">) {
  return (
    <footer className={actionStyles.workspaceFooter}>
      <div>
        {processing.status === "QUEUED" || processing.status === "RUNNING" ? (
          <>
            <span>Aplicando suas alterações</span>
            <div className={actionStyles.progress}>
              <span style={{ width: `${processing.progress}%` }} />
            </div>
          </>
        ) : processing.status === "SUCCEEDED" ? (
          <span className={actionStyles.finished}>
            <Check className="size-4" aria-hidden="true" />
            PDF pronto para download
          </span>
        ) : (
          <span>
            {annotations.length} elemento
            {annotations.length === 1 ? "" : "s"} no documento
          </span>
        )}
      </div>
      <div>
        {processing.output && jobId ? (
          <button
            type="button"
            className={actionStyles.secondaryAction}
            onClick={() => {
              const output = processing.output;
              if (!output) return;

              triggerDownload(`/api/pdf/jobs/${jobId}/outputs/${output.id}`);
            }}
          >
            <Download className="size-4" aria-hidden="true" />
            Baixar novamente
          </button>
        ) : null}
        <button
          type="button"
          className={actionStyles.primaryAction}
          data-testid="pdf-primary-action"
          disabled={!jobId || locked || saveState === "saving"}
          onClick={finish}
        >
          {processing.status === "QUEUED" || processing.status === "RUNNING" ? (
            <Loader2 className="size-4 animate-spin" aria-hidden="true" />
          ) : (
            <Save className="size-4" aria-hidden="true" />
          )}
          Salvar PDF
        </button>
      </div>
    </footer>
  );
}

export function PdfEditorWorkspaceView({ header, upload, sheet, drawing, marks, run, locked, error }: Model) {
  const { document, selectedPage } = sheet;
  return (
    <div className={`${shellStyles.workspace} ${editorStyles.editorWorkspace}`} data-testid="pdf-workspace">
      <EditorHeader {...header} />

      {!document || !selectedPage ? (
        <EditorDropzone {...upload} />
      ) : (
        <div className={editorStyles.editorLayout}>
          <EditorPageList {...sheet} document={document} selectedPage={selectedPage} annotations={marks.annotations} />
          <EditorStage
            document={document}
            selectedPage={selectedPage}
            locked={locked}
            drawing={drawing}
            pageAnnotations={marks.pageAnnotations}
            commitAnnotations={marks.commitAnnotations}
          />
          <EditorProperties
            selectedPage={selectedPage}
            locked={locked}
            drawing={drawing}
            pageAnnotations={marks.pageAnnotations}
            commitAnnotations={marks.commitAnnotations}
          />
        </div>
      )}

      {error ? (
        <div className={actionStyles.workspaceError} data-testid="pdf-workspace__error" role="alert">
          {error}
        </div>
      ) : null}

      {document ? <EditorFooter {...run} locked={locked} saveState={header.saveState} annotations={marks.annotations} /> : null}
    </div>
  );
}
