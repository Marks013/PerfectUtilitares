"use client";

import { Download, Loader2, X } from "lucide-react";
import { useEffect, useState } from "react";
import type { usePhoto3x4WorkspaceController } from "./use-photo-3x4-workspace";
import { getEditorState, getFileKey } from "./photo-3x4-workspace-model";
import buttonsStyles from "./photo-3x4/buttons.module.css";
import studioStyles from "./photo-3x4/studio.module.css";
import fileListStyles from "./photo-3x4/file-list.module.css";
import { Button } from "@/components/ui/button";

type Model = ReturnType<typeof usePhoto3x4WorkspaceController>;
type Props = Pick<
  Model,
  "clearFiles" | "editorStates" | "files" | "isBusy" | "processPhotoFile" | "processingFileKey" | "selectedIndex" | "setSelectedIndex"
> & {
  isDownloading: boolean;
};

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
    <img className={fileListStyles.fileRowThumbnail} src={source} alt="" loading="lazy" decoding="async" />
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
  isDownloading,
}: Props) {
  return (
    <div className={`${studioStyles.card} ${fileListStyles.fileList}`}>
      <div className={fileListStyles.fileListHeader}>
        <h2>Fotos do lote</h2>
        <Button variant="plain" type="button" onClick={clearFiles} disabled={isBusy} className={buttonsStyles.miniButton}>
          <X className="size-3" aria-hidden="true" />
          Limpar
        </Button>
      </div>
      <div className={fileListStyles.fileListItems}>
        {files.map((file, index) => {
          const fileKey = getFileKey(file);
          const fileState = getEditorState(editorStates, fileKey);
          const hasFaceCrop = fileState.cropMode === "manual" && Boolean(fileState.croppedArea);
          const isProcessingThisFile = isDownloading && processingFileKey === fileKey;
          return (
            <div key={fileKey} className={index === selectedIndex ? `${fileListStyles.fileRow} ${fileListStyles.fileRowActive}` : fileListStyles.fileRow}>
              <Button
                variant="plain"
                type="button"
                onClick={() => setSelectedIndex(index)}
                aria-pressed={index === selectedIndex}
                title={file.name}
                className={fileListStyles.fileRowSelect}
              >
                <PhotoLotThumbnail file={file} />
                <span className={fileListStyles.fileRowIndex} aria-hidden="true">
                  {index + 1}
                </span>
                <span className={fileListStyles.fileRowName}>{file.name}</span>
              </Button>
              <span className={fileListStyles.fileRowMeta}>
                {hasFaceCrop ? <small>Recorte manual</small> : null}
                {(file.size / 1024 / 1024).toFixed(2)} MB
              </span>
              <Button
                variant="plain"
                type="button"
                onClick={() => processPhotoFile(file)}
                disabled={isBusy}
                className={fileListStyles.fileRowDownload}
                title={`Baixar ${file.name}`}
                aria-label={`Baixar ${file.name}`}
              >
                {isProcessingThisFile ? <Loader2 className="size-4 animate-spin" aria-hidden="true" /> : <Download className="size-4" aria-hidden="true" />}
              </Button>
            </div>
          );
        })}
      </div>
    </div>
  );
}
