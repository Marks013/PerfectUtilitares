"use client";

import { useEffect } from "react";
import { PdfEditorWorkspaceView } from "./pdf-editor-workspace-view";
import { PdfWorkspaceResetBoundary, type PdfWorkspaceActivityReporter } from "./pdf-workspace-reset-boundary";
import { usePdfEditorWorkspaceController } from "./use-pdf-editor-workspace";

function PdfEditorWorkspaceSession({
  reportActivity,
  ...props
}: Parameters<typeof usePdfEditorWorkspaceController>[0] & {
  reportActivity: PdfWorkspaceActivityReporter;
}) {
  const model = usePdfEditorWorkspaceController(props);
  const hasWork = Boolean(model.jobId || model.recovering || model.uploadProgress !== null);
  const processing =
    model.recovering || model.uploadProgress !== null || model.saveState === "saving" || (model.locked && model.processing.status !== "SUCCEEDED");
  useEffect(() => reportActivity({ hasWork, processing }), [hasWork, processing, reportActivity]);
  return <PdfEditorWorkspaceView model={model} />;
}

export function PdfEditorWorkspace(props: Parameters<typeof usePdfEditorWorkspaceController>[0]) {
  return (
    <PdfWorkspaceResetBoundary>
      {({ reportActivity }, key) => <PdfEditorWorkspaceSession key={key} {...props} reportActivity={reportActivity} />}
    </PdfWorkspaceResetBoundary>
  );
}
