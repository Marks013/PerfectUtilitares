"use client";
// PERFECT_PDF_FULL32_V2_2
// PERFECT_PDF_REVALIDATION_V1_2

import { useEffect } from "react";
import { PdfCompressWorkspaceView } from "./pdf-compress-workspace-view";
import { PdfWorkspaceResetBoundary } from "./pdf-workspace-reset-boundary";
import type { PdfWorkspaceActivityReporter } from "./pdf-workspace-reset-boundary";
import { usePdfCompressWorkspaceController } from "./use-pdf-compress-workspace";

function PdfCompressWorkspaceSession({ reportActivity }: { reportActivity: PdfWorkspaceActivityReporter }) {
  const model = usePdfCompressWorkspaceController();
  useEffect(() => {
    reportActivity({
      hasWork: Boolean(model.selection.files.length || model.result.outputs.length || model.run.jobId),
      processing: model.run.busy,
    });
  }, [model.run.busy, model.selection.files.length, model.run.jobId, model.result.outputs.length, reportActivity]);
  return <PdfCompressWorkspaceView {...model} />;
}

export function PdfCompressWorkspace() {
  return (
    <PdfWorkspaceResetBoundary>
      {({ reportActivity }, key) => <PdfCompressWorkspaceSession key={key} reportActivity={reportActivity} />}
    </PdfWorkspaceResetBoundary>
  );
}
