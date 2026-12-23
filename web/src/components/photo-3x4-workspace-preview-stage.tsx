"use client";

import { Image as ImageIcon, Loader2 } from "lucide-react";
import Cropper from "react-easy-crop";
import { PHOTO_DEFAULTS } from "@/lib/photos/schema";
import type { usePhoto3x4WorkspaceController } from "./photo-3x4-workspace";
import { PHOTO_ASPECT } from "./photo-3x4-workspace-model";

type Model = ReturnType<typeof usePhoto3x4WorkspaceController>;
type Props = Pick<
  Model,
  | "cropAreaBorderWidth"
  | "isDetectingBatchFaces"
  | "isDetectingFace"
  | "previewBorderColor"
  | "previewBorderWidth"
  | "previewFilter"
  | "previewUrl"
  | "selectedEditor"
  | "selectedKey"
  | "setCropGeometry"
  | "setSelectedEditorState"
  | "singlePhotoMutation"
  | "watchedBorderColor"
  | "workPreview"
  | "workProgress"
  | "zipMutation"
>;

export function PhotoPreviewStage({
  cropAreaBorderWidth,
  isDetectingBatchFaces,
  isDetectingFace,
  previewBorderColor,
  previewBorderWidth,
  previewFilter,
  previewUrl,
  selectedEditor,
  selectedKey,
  setCropGeometry,
  setSelectedEditorState,
  singlePhotoMutation,
  watchedBorderColor,
  workPreview,
  workProgress,
  zipMutation,
}: Props) {
  return (
    <div className="photo-preview-stage">
      {workProgress && (isDetectingFace || isDetectingBatchFaces || singlePhotoMutation.isPending || zipMutation.isPending) ? (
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
          initialCroppedAreaPixels={selectedEditor.croppedArea ?? undefined}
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
              mediaSize: current.key === selectedKey ? current.mediaSize : null,
              cropSize: nextCropSize,
            }));
          }}
          onMediaLoaded={(nextMediaSize) => {
            if (!selectedKey) return;
            setCropGeometry((current) => ({
              key: selectedKey,
              mediaSize: nextMediaSize,
              cropSize: current.key === selectedKey ? current.cropSize : null,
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
            <img src={previewUrl} alt="" className="h-full w-full object-cover" style={{ filter: previewFilter }} />
          </div>
        </div>
      ) : (
        <div className="flex h-full items-center justify-center app-text-subtle">
          <ImageIcon className="size-10" aria-hidden="true" />
        </div>
      )}
    </div>
  );
}
