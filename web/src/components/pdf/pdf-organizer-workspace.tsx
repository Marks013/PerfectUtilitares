"use client";

import { useEffect } from "react";
import { PdfOrganizerWorkspaceView } from "./pdf-organizer-workspace-view";
import { PdfWorkspaceResetBoundary, type PdfWorkspaceActivityReporter } from "./pdf-workspace-reset-boundary";
import { usePdfOrganizerWorkspaceController } from "./use-pdf-organizer-workspace";

function OrganizerContent({
  reportActivity,
  ...props
}: Parameters<typeof usePdfOrganizerWorkspaceController>[0] & {
  reportActivity: PdfWorkspaceActivityReporter;
}) {
  const model = usePdfOrganizerWorkspaceController(props);
  const hasWork = Boolean(model.run.jobId || model.upload || model.pages.length);
  const processing = Boolean(model.upload || model.run.saveState === "saving" || (model.processingLocked && model.run.processing.status !== "SUCCEEDED"));
  useEffect(() => reportActivity({ hasWork, processing }), [hasWork, processing, reportActivity]);
  return <PdfOrganizerWorkspaceView {...model} />;
}

export function PdfOrganizerWorkspace(props: Parameters<typeof usePdfOrganizerWorkspaceController>[0]) {
  return (
    <PdfWorkspaceResetBoundary>
      {({ reportActivity }, key) => <OrganizerContent key={key} {...props} reportActivity={reportActivity} />}
    </PdfWorkspaceResetBoundary>
  );
}
