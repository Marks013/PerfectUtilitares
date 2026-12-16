"use client";

import { useEffect, useState } from "react";
import { maxPhotoBorderWidth, photoBorderWidthError, photoSettingsSchema } from "@/lib/photos/schema";
import { PhotoWorkspaceError } from "./photo-3x4-workspace-model";
import type { usePhoto3x4WorkspaceController } from "./photo-3x4-workspace";

type Model = ReturnType<typeof usePhoto3x4WorkspaceController>;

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

export function Photo3x4WorkspaceView({ model }: { model: Model }) {
  const { Archive, ChevronLeft, ChevronRight, Cropper, Download, ImageIcon, Loader2, PHOTO_ASPECT, PHOTO_DEFAULTS, RotateCcw, ScanFace, Scissors, Upload, X, clearFiles, cropAreaBorderWidth, cropModeDescription, detectFace, detectFacesInBatch, downloadResult, editorStates, faceStatus, files, form, getEditorState, getFileKey, getPhotoFormErrorMessages, goToPhoto, hasFiles, isBatch, isBusy, isDetectingBatchFaces, isDetectingFace, previewBorderColor, previewBorderWidth, previewFilter, previewUrl, processPhotoFile, processZip, processingFileKey, progressPercent, resetAdjustments, selectedEditor, selectedFile, selectedIndex, selectedKey, setCropGeometry, setSelectedEditorState, setSelectedIndex, singlePhotoMutation, singleResult, updateFiles, watchedAddBorder, watchedBorderColor, watchedQuality, workPreview, workProgress, zipMutation, zipResult } = model;
  const parsedBorder = photoSettingsSchema.shape.borderWidth.safeParse(form.watch("borderWidth"));
  const maxBorderWidth = maxPhotoBorderWidth(PHOTO_DEFAULTS.width, PHOTO_DEFAULTS.height);
  const outputBorder = !watchedAddBorder ? 0
    : parsedBorder.success && parsedBorder.data <= maxBorderWidth ? parsedBorder.data : null;
  const borderError = outputBorder === null
    ? parsedBorder.success ? photoBorderWidthError(maxBorderWidth) : parsedBorder.error.issues[0]?.message
    : undefined;
  const outputSize = outputBorder === null
    ? "Confira a borda"
    : `${PHOTO_DEFAULTS.width} × ${PHOTO_DEFAULTS.height} px`;
  const processingError = singlePhotoMutation.error ?? zipMutation.error;
  const processingErrorMessage = processingError instanceof PhotoWorkspaceError
    ? processingError.message
    : "Não foi possível preparar o download. Confira sua conexão e tente novamente.";
  return (
    <div className="photo-studio">
      <header className="photo-studio__header">
        <h1>Fotos 3×4</h1>
        <label className="photo-primary-button photo-upload-button">
          <Upload className="size-4" aria-hidden="true" />
          <span>Selecionar fotos</span>
          <input
            type="file"
            aria-label="Selecionar fotos"
            multiple
            disabled={isBusy}
            accept="image/jpeg,image/png,image/webp"
            className="sr-only"
            onChange={(event) => {
              updateFiles(Array.from(event.target.files ?? []));
              event.currentTarget.value = "";
            }}
          />
        </label>
      </header>
      <div className="photo-studio__body" data-has-files={hasFiles}>
        {hasFiles ? (
          <div className="photo-file-list">
            <div className="photo-file-list__header">
              <h2>Fotos do lote</h2>
              <button
                type="button"
                onClick={clearFiles}
                disabled={isBusy}
                className="photo-mini-button"
              >
                <X className="size-3" aria-hidden="true" />
                Limpar
              </button>
            </div>
            <div className="photo-file-list__items">
              {files.map((file, index) => {
                const fileKey = getFileKey(file);
                const fileState = getEditorState(editorStates, fileKey);
                const hasFaceCrop =
                  fileState.cropMode === "manual" && Boolean(fileState.croppedArea);
                const isProcessingThisFile =
                  singlePhotoMutation.isPending && processingFileKey === fileKey;
                return (
                  <div
                    key={fileKey}
                    className={
                      index === selectedIndex
                        ? "photo-file-row photo-file-row--active"
                        : "photo-file-row"
                    }
                  >
                    <button
                      type="button"
                      onClick={() => setSelectedIndex(index)}
                      aria-pressed={index === selectedIndex}
                      title={file.name}
                      className="photo-file-row__select"
                    >
                      <PhotoLotThumbnail file={file} />
                      <span className="photo-file-row__index" aria-hidden="true">{index + 1}</span>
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
        ) : null}

        <section className="photo-workbench" aria-label="Enquadramento 3:4">
          <h2>Enquadramento 3:4</h2>
          {hasFiles ? (
            <div className="space-y-4">
              <div className="photo-current-file">
                <div>
                  <p className="text-xs font-semibold uppercase app-text-muted">
                    Editando
                  </p>
                  <p className="truncate text-sm font-semibold app-text" title={selectedFile?.name}>
                    {selectedFile?.name}
                  </p>
                </div>
                {isBatch ? (
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => goToPhoto(-1)}
                      className="photo-icon-button"
                      aria-label="Foto anterior"
                    >
                      <ChevronLeft className="size-4" aria-hidden="true" />
                    </button>
                    <span className="min-w-16 text-center text-sm font-medium app-text-muted">
                      {selectedIndex + 1}/{files.length}
                    </span>
                    <button
                      type="button"
                      onClick={() => goToPhoto(1)}
                      className="photo-icon-button"
                      aria-label="Próxima foto"
                    >
                      <ChevronRight className="size-4" aria-hidden="true" />
                    </button>
                  </div>
                ) : null}
              </div>

              {workProgress ? (
                <div className="photo-work-progress" aria-live="polite">
                  <div className="photo-work-progress__head">
                    <span>{workProgress.label}</span>
                    <strong>{progressPercent}%</strong>
                  </div>
                  <div className="photo-work-progress__bar">
                    <span style={{ width: `${progressPercent}%` }} />
                  </div>
                  <div className="photo-work-progress__meta">
                    <span>
                      {workProgress.current}/{workProgress.total}
                    </span>
                    {workProgress.detail ? (
                      <span title={workProgress.detail}>
                        {workProgress.detail}
                      </span>
                    ) : null}
                  </div>
                </div>
              ) : null}

              <div className="photo-preview-stage">
                {workProgress &&
                (isDetectingFace ||
                  isDetectingBatchFaces ||
                  singlePhotoMutation.isPending ||
                  zipMutation.isPending) ? (
                  <div className="photo-preview-overlay" aria-hidden="true">
                    <Loader2 className="size-8 animate-spin" />
                    <span>{workProgress.label}</span>
                    {workProgress.detail ? <small>{workProgress.detail}</small> : null}
                  </div>
                ) : null}
                {workPreview ? (
                  <div className="flex h-full items-center justify-center p-6">
                    {/* biome-ignore lint/performance/noImgElement: preview local do editor 3x4 */}
                    <img
                      src={workPreview.url}
                      alt=""
                      className="max-h-full max-w-full app-radius-md object-contain shadow-xl"
                      style={{ filter: previewFilter }}
                    />
                  </div>
                ) : previewUrl && selectedEditor.cropMode === "manual" ? (
                  <Cropper
                    key={selectedKey}
                    image={previewUrl}
                    crop={selectedEditor.crop}
                    zoom={selectedEditor.zoom}
                    zoomWithScroll={false}
                    aspect={PHOTO_ASPECT}
                    initialCroppedAreaPixels={
                      selectedEditor.croppedArea ?? undefined
                    }
                    onCropChange={(nextCrop) => {
                      if (selectedEditor.pendingFaceArea) return;
                      setSelectedEditorState({ crop: nextCrop });
                    }}
                    onCropComplete={(_, areaPixels) => {
                      if (selectedEditor.pendingFaceArea) return;
                      setSelectedEditorState({ croppedArea: areaPixels });
                    }}
                    onCropSizeChange={(nextCropSize) => {
                      if (!selectedKey) return;
                      setCropGeometry((current) => ({
                        key: selectedKey,
                        mediaSize:
                          current.key === selectedKey ? current.mediaSize : null,
                        cropSize: nextCropSize,
                      }));
                    }}
                    onMediaLoaded={(nextMediaSize) => {
                      if (!selectedKey) return;
                      setCropGeometry((current) => ({
                        key: selectedKey,
                        mediaSize: nextMediaSize,
                        cropSize:
                          current.key === selectedKey ? current.cropSize : null,
                      }));
                    }}
                    onZoomChange={(nextZoom) => {
                      if (selectedEditor.pendingFaceArea) return;
                      setSelectedEditorState({ zoom: nextZoom });
                    }}
                    style={{
                      mediaStyle: {
                        filter: previewFilter,
                      },
                      cropAreaStyle: {
                        border: `${cropAreaBorderWidth}px solid ${previewBorderColor}`,
                        boxShadow: `0 0 0 9999px rgba(15, 23, 42, 0.45), inset 0 0 0 1px ${watchedBorderColor === "white" ? "#cbd5e1" : "#000000"}`,
                      },
                    }}
                    showGrid={false}
                  />
                ) : previewUrl ? (
                  <div className="flex h-full items-center justify-center p-6">
                    <div
                      className="overflow-hidden app-radius-md border border-white/70 shadow-xl"
                      style={{
                        aspectRatio: `${PHOTO_DEFAULTS.width} / ${PHOTO_DEFAULTS.height}`,
                        backgroundColor: previewBorderColor,
                        padding: previewBorderWidth,
                        height: "100%",
                        maxHeight: "440px",
                      }}
                    >
                      {/* biome-ignore lint/performance/noImgElement: preview local recortado do editor 3x4 */}
                      <img
                        src={previewUrl}
                        alt=""
                        className="h-full w-full object-cover"
                        style={{ filter: previewFilter }}
                      />
                    </div>
                  </div>
                ) : (
                  <div className="flex h-full items-center justify-center app-text-subtle">
                    <ImageIcon className="size-10" aria-hidden="true" />
                  </div>
                )}
              </div>

              <div className="photo-editor-toolbar">
                <button
                  type="button"
                  aria-pressed={selectedEditor.cropMode === "auto"}
                  onClick={() => setSelectedEditorState({ cropMode: "auto" })}
                  className={
                    selectedEditor.cropMode === "auto"
                      ? "photo-mode-button photo-mode-button--active"
                      : "photo-mode-button"
                  }
                >
                  Recorte automático
                </button>
                <button
                  type="button"
                  aria-pressed={selectedEditor.cropMode === "manual"}
                  onClick={() => setSelectedEditorState({ cropMode: "manual" })}
                  className={
                    selectedEditor.cropMode === "manual"
                      ? "photo-mode-button photo-mode-button--active"
                      : "photo-mode-button"
                  }
                >
                  Recorte manual
                </button>
                <button
                  type="button"
                  onClick={detectFace}
                  disabled={!previewUrl || isBusy}
                  className="photo-mode-button"
                >
                  {isDetectingFace ? (
                    <Loader2 className="size-4 animate-spin" aria-hidden="true" />
                  ) : (
                    <ScanFace className="size-4" aria-hidden="true" />
                  )}
                  {isDetectingFace ? "Detectando..." : "Auto detectar rosto"}
                </button>
                {isBatch ? (
                  <button
                    type="button"
                    onClick={detectFacesInBatch}
                    disabled={!hasFiles || isBusy}
                    className="photo-mode-button"
                  >
                    {isDetectingBatchFaces ? (
                      <Loader2 className="size-4 animate-spin" aria-hidden="true" />
                    ) : (
                      <ScanFace className="size-4" aria-hidden="true" />
                    )}
                    {isDetectingBatchFaces ? "Detectando lote..." : "Auto detectar lote"}
                  </button>
                ) : null}
              </div>
              <p className="text-xs app-text-muted">
                {cropModeDescription}
              </p>
              {selectedEditor.cropMode === "manual" ? (
                <label className="photo-zoom-control">
                  Zoom
                  <input
                    type="range"
                    min={1}
                    max={3}
                    step={0.05}
                    value={selectedEditor.zoom}
                    onChange={(event) =>
                      setSelectedEditorState({ zoom: Number(event.target.value) })
                    }
                    disabled={!previewUrl}
                    className="w-full"
                  />
                </label>
              ) : null}
            </div>
          ) : (
            <div className="photo-preview-stage photo-preview-stage--empty">
              <ImageIcon className="size-8" aria-hidden="true" />
              <p>Selecione fotos JPG, PNG ou WebP para começar.</p>
            </div>
          )}
          {faceStatus ? (
            <p role="status" className="app-radius-md border app-border app-bg-surface p-3 text-sm app-text-muted">
              {faceStatus}
            </p>
          ) : null}

        </section>

        <aside className="photo-controls-panel">
          <h2>Saída</h2>
          <div className="mt-4 grid gap-4">
            <label className="block text-sm font-medium app-text">
              Formato
              <select
                {...form.register("format")}
                aria-label="Formato"
                className="mt-1 w-full app-radius-md border app-border px-3 py-2 text-sm outline-none app-focus-border"
              >
                <option value="jpeg">JPG</option>
                <option value="png">PNG</option>
                <option value="webp">WEBP</option>
              </select>
            </label>

            <label className="block text-sm font-medium app-text">
              Brilho
              <input
                type="range"
                min={0.1}
                max={3}
                step={0.05}
                value={selectedEditor.brightness}
                onChange={(event) =>
                  setSelectedEditorState({ brightness: Number(event.target.value) })
                }
                className="mt-2 w-full"
              />
              <span className="mt-1 block text-xs app-text-muted">
                {Number(selectedEditor.brightness || PHOTO_DEFAULTS.brightness).toFixed(2)}
              </span>
            </label>

            <label className="block text-sm font-medium app-text">
              Contraste
              <input
                type="range"
                min={0.1}
                max={3}
                step={0.05}
                value={selectedEditor.contrast}
                onChange={(event) =>
                  setSelectedEditorState({ contrast: Number(event.target.value) })
                }
                className="mt-2 w-full"
              />
              <span className="mt-1 block text-xs app-text-muted">
                {Number(selectedEditor.contrast || PHOTO_DEFAULTS.contrast).toFixed(2)}
              </span>
            </label>

            <label className="photo-border-control">
              <input
                type="checkbox"
                {...form.register("addBorder")}
              />
              Adicionar borda
            </label>

            {watchedAddBorder ? (
              <div className="grid gap-3 sm:grid-cols-2">
                <label className="block text-sm font-medium app-text">
                  Borda
                  <input
                    type="number"
                    min={1}
                    max={maxBorderWidth}
                    aria-invalid={Boolean(borderError)}
                    aria-describedby={borderError ? "photo-border-width-error" : undefined}
                    {...form.register("borderWidth", { valueAsNumber: true })}
                    className="mt-1 w-full app-radius-md border app-border px-3 py-2 text-sm outline-none app-focus-border"
                  />
                  {borderError ? (
                    <span id="photo-border-width-error" className="mt-1 block text-xs">
                      {borderError}
                    </span>
                  ) : null}
                </label>
                <label className="block text-sm font-medium app-text">
                  Cor
                  <select
                    {...form.register("borderColor")}
                    className="mt-1 w-full app-radius-md border app-border px-3 py-2 text-sm outline-none app-focus-border"
                  >
                    <option value="black">Preta</option>
                    <option value="white">Branca</option>
                  </select>
                </label>
              </div>
            ) : null}

            <label className="block text-sm font-medium app-text">
              Qualidade
              <input
                type="range"
                min={40}
                max={100}
                step={1}
                {...form.register("quality", { valueAsNumber: true })}
                className="mt-2 w-full"
              />
              <span className="mt-1 block text-xs app-text-muted">
                {Number(watchedQuality || PHOTO_DEFAULTS.quality)}
              </span>
            </label>
          </div>

          {Object.values(form.formState.errors).length ? (
            <div role="alert" className="mt-4 app-radius-md border app-border-danger app-bg-danger-soft p-3 text-sm app-text-danger">
              <p className="font-medium">Revise as configurações da foto.</p>
              <ul className="mt-2 list-disc space-y-1 pl-5">
                {getPhotoFormErrorMessages(form.formState.errors).map((message) => (
                  <li key={message}>{message}</li>
                ))}
              </ul>
            </div>
          ) : null}

            <div className="photo-actions">
              <button
                type="button"
                onClick={() => processPhotoFile(selectedFile)}
                disabled={!hasFiles || isBusy}
                className="photo-primary-button"
              >
                {singlePhotoMutation.isPending ? (
                  <Loader2 className="size-4 animate-spin" aria-hidden="true" />
                ) : (
                  <Scissors className="size-4" aria-hidden="true" />
                )}
                {singlePhotoMutation.isPending ? "Processando..." : "Baixar foto atual"}
              </button>

              {isBatch ? (
                <button
                  type="button"
                  onClick={processZip}
                  disabled={!hasFiles || isBusy}
                  className="photo-secondary-button"
                >
                  {zipMutation.isPending ? (
                    <Loader2 className="size-4 animate-spin" aria-hidden="true" />
                  ) : (
                    <Archive className="size-4" aria-hidden="true" />
                  )}
                  Baixar ZIP
                </button>
              ) : null}

              {singleResult ? (
                <button
                  type="button"
                  onClick={() => downloadResult(singleResult)}
                  className="photo-secondary-button"
                >
                  <Download className="size-4" aria-hidden="true" />
                  Baixar foto novamente
                </button>
              ) : null}

              {zipResult ? (
                <button
                  type="button"
                  onClick={() => downloadResult(zipResult)}
                  className="photo-secondary-button"
                >
                  <Download className="size-4" aria-hidden="true" />
                  Baixar ZIP novamente
                </button>
              ) : null}
            </div>
          {singlePhotoMutation.isError || zipMutation.isError ? (
            <p role="alert" className="mt-3 app-radius-md border app-border-danger app-bg-danger-soft p-3 text-sm app-text-danger">
              {processingErrorMessage}
            </p>
          ) : null}
          <details className="photo-output-details">
            <summary>Dimensões e ajustes</summary>
            <div className="grid gap-3">
              <button
                type="button"
                onClick={resetAdjustments}
                className="inline-flex items-center justify-center gap-2 app-radius-md border app-border px-4 py-2 text-sm font-medium app-text app-hover-surface"
              >
                <RotateCcw className="size-4" aria-hidden="true" />
                {hasFiles ? "Restaurar ajustes desta foto" : "Restaurar ajustes"}
              </button>

              <div className="app-radius-md border app-border app-bg-surface p-3">
                <p className="text-xs font-semibold uppercase app-text-muted">
                  Dimensões da imagem
                </p>
                <output className="mt-1 block text-lg font-semibold app-text" aria-live="polite">
                  {outputSize}
                </output>
                <p className="mt-1 text-xs app-text-muted">
                  Área da foto: {PHOTO_DEFAULTS.width} × {PHOTO_DEFAULTS.height} px (3x4).
                  {outputBorder !== null && outputBorder > 0
                    ? ` A borda ocupa ${outputBorder} px em cada lado da imagem final.`
                    : ""}
                </p>
              </div>
            </div>
          </details>
        </aside>
      </div>
    </div>
  );
}
