"use client";

import { Image as ImageIcon } from "lucide-react";
import { useEffect, useEffectEvent, useState } from "react";
import { PHOTO_DEFAULTS } from "@/lib/photos/schema";
import { getEditorState, type WorkProgress, type WorkPreview } from "./photo-3x4-workspace-model";
import { PhotoFileList } from "./photo-3x4-workspace-file-list";
import { PhotoOutputPanel } from "./photo-3x4-workspace-output-panel";
import { PhotoPreviewStage } from "./photo-3x4-workspace-preview-stage";
import { PhotoCurrentFile, PhotoEditorControls, PhotoUploadHeader, PhotoWorkProgress } from "./photo-3x4-workspace-workbench";
import { usePhotoSettings } from "./use-photo-settings";
import { usePhotoEditor } from "./use-photo-editor";
import { usePhotoProcessing } from "./use-photo-processing";
import { usePhotoFaceDetection } from "./use-photo-face-detection";
import previewStyles from "./photo-3x4/preview-stage.module.css";
import studioStyles from "./photo-3x4/studio.module.css";
import workbenchStyles from "./photo-3x4/workbench.module.css";

export function usePhoto3x4WorkspaceController({ userId }: { userId: string }) {
  const form = usePhotoSettings(userId);
  const [workProgress, setWorkProgress] = useState<WorkProgress>(null);
  const [workPreview, setWorkPreview] = useState<WorkPreview>(null);
  const editor = usePhotoEditor(resetWork);
  const {
    files,
    editorStates,
    faceStatus,
    hasFiles,
    isBatch,
    previewUrl,
    selectedEditor,
    selectedFile,
    selectedIndex,
    selectedKey,
    setCropGeometry,
    setFaceStatus,
    setEditorStates,
    setSelectedEditorState,
    setSelectedIndex,
    updateFiles,
    clearFiles,
    goToPhoto,
  } = editor;
  const processing = usePhotoProcessing({
    editor,
    form,
    setWorkPreview,
    setWorkProgress,
  });
  const { clearResults, singlePhotoMutation, zipMutation, processZip, processPhotoFile, processingFileKey, singleResult, zipResult } = processing;
  const { detectFace, detectFacesInBatch, isDetectingFace, isDetectingBatchFaces, cancelDetection } = usePhotoFaceDetection({
    editor,
    clearResults,
    setWorkPreview,
    setWorkProgress,
  });

  function resetWork() {
    processing.clearResults();
    cancelDetection();
    setFaceStatus(null);
    setWorkProgress(null);
    setWorkPreview(null);
  }

  const onSettingsChange = useEffectEvent(resetWork);
  useEffect(() => {
    const subscription = form.watch((_values, { name }) => {
      if (name) onSettingsChange();
    });
    return () => subscription.unsubscribe();
  }, [form]);

  const visibleEditor = workPreview ? getEditorState(editorStates, workPreview.key) : selectedEditor;
  const watchedQuality = form.watch("quality");
  const watchedAddBorder = form.watch("addBorder");
  const watchedBorderWidth = form.watch("borderWidth");
  const watchedBorderColor = form.watch("borderColor");
  const previewFilter = `brightness(${Number(visibleEditor.brightness || PHOTO_DEFAULTS.brightness)}) contrast(${Number(visibleEditor.contrast || PHOTO_DEFAULTS.contrast)})`;
  const previewBorderWidth = watchedAddBorder ? Math.max(1, Number(watchedBorderWidth || PHOTO_DEFAULTS.borderWidth)) : 0;
  const previewBorderColor = watchedBorderColor === "white" ? "#ffffff" : "#111827";
  const cropAreaBorderWidth = watchedAddBorder ? Math.min(14, Math.max(2, Math.round(previewBorderWidth / 2))) : 1;
  const cropModeDescription =
    selectedEditor.cropMode === "manual"
      ? "Arraste a foto ou use o zoom para ajustar o enquadramento."
      : "O recorte automático centraliza a foto. Use a detecção de rosto para ajustar o enquadramento.";
  const progressPercent = workProgress ? Math.round((workProgress.current / Math.max(1, workProgress.total)) * 100) : 0;

  function resetAdjustments() {
    resetWork();
    setFaceStatus(null);
    setWorkProgress(null);
    setCropGeometry({ key: null, mediaSize: null, cropSize: null });

    if (selectedKey) {
      setEditorStates(current => {
        const nextStates = { ...current };
        delete nextStates[selectedKey];
        return nextStates;
      });
      return;
    }

    form.reset({
      ...PHOTO_DEFAULTS,
      format: "jpeg",
      replaceOriginal: true,
      convertToJpg: false,
    });
  }

  const isBusy = singlePhotoMutation.isPending || zipMutation.isPending || isDetectingFace || isDetectingBatchFaces;

  return {
    clearFiles,
    cropAreaBorderWidth,
    cropModeDescription,
    detectFace,
    detectFacesInBatch,
    editorStates,
    faceStatus,
    files,
    form,
    goToPhoto,
    hasFiles,
    isBatch,
    isBusy,
    isDetectingBatchFaces,
    isDetectingFace,
    previewBorderColor,
    previewBorderWidth,
    previewFilter,
    previewUrl,
    processPhotoFile,
    processZip,
    processingFileKey,
    progressPercent,
    resetAdjustments,
    selectedEditor,
    selectedFile,
    selectedIndex,
    selectedKey,
    setCropGeometry,
    setSelectedEditorState,
    setSelectedIndex,
    singlePhotoMutation,
    singleResult,
    updateFiles,
    watchedAddBorder,
    watchedBorderColor,
    watchedQuality,
    workPreview,
    workProgress,
    zipMutation,
    zipResult,
  };
}

export function Photo3x4Workspace(props: Parameters<typeof usePhoto3x4WorkspaceController>[0]) {
  const {
    clearFiles,
    cropAreaBorderWidth,
    cropModeDescription,
    detectFace,
    detectFacesInBatch,
    editorStates,
    faceStatus,
    files,
    form,
    goToPhoto,
    hasFiles,
    isBatch,
    isBusy,
    isDetectingBatchFaces,
    isDetectingFace,
    previewBorderColor,
    previewBorderWidth,
    previewFilter,
    previewUrl,
    processPhotoFile,
    processZip,
    processingFileKey,
    progressPercent,
    resetAdjustments,
    selectedEditor,
    selectedFile,
    selectedIndex,
    selectedKey,
    setCropGeometry,
    setSelectedEditorState,
    setSelectedIndex,
    singlePhotoMutation,
    singleResult,
    updateFiles,
    watchedAddBorder,
    watchedBorderColor,
    watchedQuality,
    workPreview,
    workProgress,
    zipMutation,
    zipResult,
  } = usePhoto3x4WorkspaceController(props);
  return (
    <div className={studioStyles.studio}>
      <PhotoUploadHeader isBusy={isBusy} updateFiles={updateFiles} />
      <div className={studioStyles.studioBody} data-has-files={hasFiles}>
        {hasFiles ? (
          <PhotoFileList
            clearFiles={clearFiles}
            editorStates={editorStates}
            files={files}
            isBusy={isBusy}
            isDownloading={singlePhotoMutation.isPending}
            processPhotoFile={processPhotoFile}
            processingFileKey={processingFileKey}
            selectedIndex={selectedIndex}
            setSelectedIndex={setSelectedIndex}
          />
        ) : null}

        <section className={workbenchStyles.workbench} aria-label="Enquadramento 3:4">
          <h2>Enquadramento 3:4</h2>
          {hasFiles ? (
            <div className="space-y-4">
              <PhotoCurrentFile fileName={selectedFile?.name} goToPhoto={goToPhoto} isBatch={isBatch} selectedIndex={selectedIndex} total={files.length} />

              {workProgress ? <PhotoWorkProgress progress={workProgress} percent={progressPercent} /> : null}

              <PhotoPreviewStage
                cropAreaBorderWidth={cropAreaBorderWidth}
                isBusy={isBusy}
                previewBorderColor={previewBorderColor}
                previewBorderWidth={previewBorderWidth}
                previewFilter={previewFilter}
                previewUrl={previewUrl}
                selectedEditor={selectedEditor}
                selectedKey={selectedKey}
                setCropGeometry={setCropGeometry}
                setSelectedEditorState={setSelectedEditorState}
                watchedBorderColor={watchedBorderColor}
                workPreview={workPreview}
                workProgress={workProgress}
              />

              <PhotoEditorControls
                cropMode={selectedEditor.cropMode}
                cropModeDescription={cropModeDescription}
                detectFace={detectFace}
                detectFacesInBatch={detectFacesInBatch}
                hasFiles={hasFiles}
                isBatch={isBatch}
                isBusy={isBusy}
                isDetectingBatchFaces={isDetectingBatchFaces}
                isDetectingFace={isDetectingFace}
                previewUrl={previewUrl}
                setSelectedEditorState={setSelectedEditorState}
                zoom={selectedEditor.zoom}
              />
            </div>
          ) : (
            <div className={`${previewStyles.previewStage} ${previewStyles.previewStageEmpty}`}>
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

        <PhotoOutputPanel
          brightness={selectedEditor.brightness}
          contrast={selectedEditor.contrast}
          downloadCurrentPhoto={() => processPhotoFile(selectedFile)}
          form={form}
          hasFiles={hasFiles}
          hasProcessingError={singlePhotoMutation.isError || zipMutation.isError}
          isBatch={isBatch}
          isBusy={isBusy}
          isProcessingPhoto={singlePhotoMutation.isPending}
          isProcessingZip={zipMutation.isPending}
          processingError={singlePhotoMutation.error ?? zipMutation.error}
          processZip={processZip}
          resetAdjustments={resetAdjustments}
          setSelectedEditorState={setSelectedEditorState}
          singleResult={singleResult}
          watchedAddBorder={watchedAddBorder}
          watchedQuality={watchedQuality}
          zipResult={zipResult}
        />
      </div>
    </div>
  );
}
