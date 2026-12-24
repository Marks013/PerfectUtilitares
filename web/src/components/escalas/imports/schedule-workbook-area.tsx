"use client";

import { useState } from "react";
import { WorkbookApplied } from "./schedule-workbook-applied";
import { type AppliedWorkbook, ScheduleWorkbookImport, type ScheduleWorkbookImportProps } from "./schedule-workbook-import";

/** A importação recomeça a cada revisão do rascunho; o aviso do que ela aplicou precisa sobreviver a isso. */
export function ScheduleWorkbookArea(props: Omit<ScheduleWorkbookImportProps, "onImported">) {
  const [applied, setApplied] = useState<AppliedWorkbook>();
  return (
    <>
      <ScheduleWorkbookImport key={props.workspace.revision} {...props} onImported={setApplied} />
      {applied?.revision === props.workspace.revision && <WorkbookApplied leftOut={applied.leftOut} />}
    </>
  );
}
