"use client";

import { useState } from "react";
import { ReajusteSalarialWorkspaceView } from "./reajuste-salarial-workspace-view";
import { useSalaryRevisionWorkspaceController } from "./salary-revision-workspace";
import { useSalaryAdvanceWorkspaceController } from "./use-salary-advance-workspace";

export function ReajusteSalarialWorkspace() {
  const [mode, setMode] = useState<"advance" | "revision">("advance");
  const advanceModel = useSalaryAdvanceWorkspaceController();
  return (
    <ReajusteSalarialWorkspaceView
      advanceModel={advanceModel}
      mode={mode}
      onModeChange={next => {
        if (next !== "advance") advanceModel.suspend();
        setMode(next);
      }}
      revisionModel={useSalaryRevisionWorkspaceController()}
    />
  );
}
