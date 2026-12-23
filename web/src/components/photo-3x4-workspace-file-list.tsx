"use client";

import { Download, Loader2, X } from "lucide-react";
import { useEffect, useState } from "react";
import type { usePhoto3x4WorkspaceController } from "./photo-3x4-workspace";
import { getEditorState, getFileKey } from "./photo-3x4-workspace-model";

type Model = ReturnType<typeof usePhoto3x4WorkspaceController>;
type Props = Pick<
  Model,
  | "clearFiles"
  | "editorStates"
  | "files"
  | "isBusy"
  | "processPhotoFile"
  | "processingFileKey"
  | "selectedIndex"
  | "setSelectedIndex"
  | "singlePhotoMutation"
>;

function PhotoLotThumbnail({ file }: { file: File }) {
  const [source, setSource] = useState<string>();

  useEffect(() => {
    const url = URL.createObjectURL(file);
    setSource(url);
    return () => URL.revokeObjectURL(url);
  }, [file]);

  if (!source) return null;

  return (
    // biome-ignore lint/performance/noImgElement: miniatura de arquivo local selecionado
    <img className="photo-file-row__thumbnail" src={source} alt="" loading="lazy" decoding="async" />
  );
}

export function PhotoFileList({
  clearFiles,
  editorStates,
  files,
  isBusy,
  processPhotoFile,
  processingFileKey,
  selectedIndex,
  setSelectedIndex,
  singlePhotoMutation,
}: Props) {
  return (
    <div className="photo-file-list">
      <div className="photo-file-list__header">
        <h2>Fotos do lote</h2>
        <button type="button" onClick={clearFiles} disabled={isBusy} className="photo-mini-button">
          <X className="size-3" aria-hidden="true" />
          Limpar
        </button>
      </div>
      <div className="photo-file-list__items">
        {files.map((file, index) => {
          const fileKey = getFileKey(file);
          const fileState = getEditorState(editorStates, fileKey);
          const hasFaceCrop = fileState.cropMode === "manual" && Boolean(fileState.croppedArea);
          const isProcessingThisFile = singlePhotoMutation.isPending && processingFileKey === fileKey;
          return (
            <div key={fileKey} className={index === selectedIndex ? "photo-file-row photo-file-row--active" : "photo-file-row"}>
              <button
                type="button"
                onClick={() => setSelectedIndex(index)}
                aria-pressed={index === selectedIndex}
                title={file.name}
                className="photo-file-row__select"
              >
                <PhotoLotThumbnail file={file} />
                <span className="photo-file-row__index" aria-hidden="true">
                  {index + 1}
                </span>
                <span className="photo-file-row__name">{file.name}</span>
              </button>
              <span className="photo-file-row__meta">
                {hasFaceCrop ? <small>Recorte manual</small> : null}
                {(file.size / 1024 / 1024).toFixed(2)} MB
              </span>
              <button
                type="button"
                onClick={() => processPhotoFile(file)}
                disabled={isBusy}
                className="photo-file-row__download"
                title={`Baixar ${file.name}`}
                aria-label={`Baixar ${file.name}`}
              >
                {isProcessingThisFile ? (
                  <Loader2 className="size-4 animate-spin" aria-hidden="true" />
                ) : (
                  <Download className="size-4" aria-hidden="true" />
                )}
              </button>
            </div>
          );
        })}
      </div>
    </div>
  );
}
