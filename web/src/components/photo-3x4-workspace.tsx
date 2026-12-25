"use client";

import { Image as ImageIcon } from "lucide-react";
import { PhotoFileList } from "./photo-3x4-workspace-file-list";
import { PhotoOutputPanel } from "./photo-3x4-workspace-output-panel";
import { PhotoPreviewStage } from "./photo-3x4-workspace-preview-stage";
import { PhotoCurrentFile, PhotoEditorControls, PhotoUploadHeader, PhotoWorkProgress } from "./photo-3x4-workspace-workbench";
import previewStyles from "./photo-3x4/preview-stage.module.css";
import studioStyles from "./photo-3x4/studio.module.css";
import workbenchStyles from "./photo-3x4/workbench.module.css";
import { usePhoto3x4WorkspaceController } from "./use-photo-3x4-workspace";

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

        <section className={`${studioStyles.card} ${workbenchStyles.workbench}`} aria-label="Enquadramento 3:4">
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
