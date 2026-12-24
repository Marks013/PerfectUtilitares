import { PDFDocument, StandardFonts } from "pdf-lib";
import { HOURS_WITHOUT_DAILY_SCHEDULE_LABEL } from "./export-labels";
import { safePdfText } from "./export-pdf-layout";
import { operationalEscalaInput } from "../roster/eligibility";
import type { EscalaWorkspace } from "../types";
import { compareSectors, type EscalaDisplayOrder } from "../presentation/order";
import { analyzeCoverage } from "../staffing/coverage-analysis";
import { buildCoverageReport } from "../reports/coverage-report";
import type { EscalaExportMode } from "../presentation/presentation";
import { compareDisplayRank, hourEntries, type ReportPerson } from "./export-hour-rows";
import { operationalDates } from "../dates";
import { isHoursReferenceOnly } from "../hours/hours-reference";
import { workbookTraining, type WorkbookIdentity } from "./export-training";
import { displayRank, scheduleForExport, type EscalaExportView } from "./export-view";
import { coverageReport } from "./export-coverage-rows";
import { pdfRoster, pdfTrainingHours, projectPdfLocal, type PdfModel } from "./export-pdf-rows";
import { renderPdfSection } from "./export-pdf-section";

type PdfLayout = {
  separateSectors?: boolean;
  projection?: "BASIC_SCHEDULE" | "ADMIN_FULL";
  omittedHourShifts?: ReadonlySet<string>;
  order?: EscalaDisplayOrder;
  draftForReview?: boolean;
  view?: EscalaExportView;
};

export async function exportEscalaPdf(
  raw: EscalaWorkspace,
  mode: EscalaExportMode = "both",
  { separateSectors = true, projection = "ADMIN_FULL", omittedHourShifts, order, draftForReview = false, view }: PdfLayout = {},
): Promise<Uint8Array> {
  const workspace = { ...raw, input: operationalEscalaInput(raw.input) };
  const referencesOnly = view?.referencesOnly ?? isHoursReferenceOnly(workspace.input);
  if (referencesOnly) mode = "hours";
  const document = await PDFDocument.create();
  const font = await document.embedFont(StandardFonts.Helvetica),
    bold = await document.embedFont(StandardFonts.HelveticaBold);
  const source = view?.model ?? scheduleForExport(workspace, omittedHourShifts);
  const training = view ? undefined : workbookTraining(workspace.input, source.dates.length ? source.dates : operationalDates(workspace.input));
  const project = (people: ReportPerson[]) => (training ? people.flatMap(person => projectPdfLocal(person, training) ?? []) : people);
  const model: PdfModel = {
    ...source,
    people: project(source.people),
    restPeople: project(source.restPeople),
    hoursPeople: project(source.hoursPeople),
    excluded: source.excluded.filter(({ employee }) => !training?.incoming.has(employee.registration)),
  };
  const rank = displayRank(workspace.input, order);
  if (rank) model.restPeople = [...model.restPeople].sort((left, right) => compareDisplayRank(rank, left, right));
  const restRows = mode === "hours" ? [] : pdfRoster(model.restPeople, training, rank);
  const localHours = mode === "rest" ? [] : (view?.hourly ?? hourEntries(model, workspace.input, "pdf", rank, draftForReview));
  const hourly = mode === "hours" && training ? pdfTrainingHours(localHours, training.incoming, rank) : localHours;
  const dates = workspace.input.scheduleWorkbookDates;
  const analysis =
    view || projection === "BASIC_SCHEDULE" || referencesOnly || mode === "rest"
      ? null
      : analyzeCoverage(workspace.input, workspace.input, { referenceOrigin: "PERSISTED", details: true, dates });
  const coverage = coverageReport(
    analysis
      ? buildCoverageReport(workspace.input, workspace.input, { referenceOrigin: "PERSISTED", dates, context: { revision: workspace.revision, kind: "SAVED" } })
      : null,
    workspace.input,
  );
  const hasTraining = Boolean(training?.incoming.size || training?.outgoing.size);
  const reportPeople = hasTraining
    ? [...restRows, ...hourly]
    : mode === "rest"
      ? model.restPeople
      : mode === "hours"
        ? model.hoursPeople
        : [...model.restPeople, ...model.hoursPeople];
  const localRegistrations = new Set(workspace.input.employees.map(employee => employee.registration));
  const fallbackTrainingSector = ({ sector, registration }: WorkbookIdentity) =>
    sector === "Treinamento" && Boolean(training?.incoming.has(registration)) && !localRegistrations.has(registration);
  const nativeSectors = (rows: { employee: WorkbookIdentity }[]) =>
    [...new Set(rows.filter(({ employee }) => !fallbackTrainingSector(employee)).map(({ employee }) => employee.sector))].sort(compareSectors);
  const trainingSection = nativeSectors(restRows).at(-1) ?? nativeSectors(reportPeople).at(-1);
  // Fold the fallback training band into a regular section instead of allocating a page to it.
  const sectionFor = (employee: WorkbookIdentity) => (fallbackTrainingSector(employee) ? (trainingSection ?? employee.sector) : employee.sector);
  const sectors = [
    ...new Set([
      ...reportPeople.map(({ employee }) => sectionFor(employee)),
      ...model.excluded.map(({ employee }) => employee.sector),
      ...coverage.map(row => row.sector),
      ...(view?.holidayWorkRows.map(({ employee }) => employee.sector) ?? []),
    ]),
  ].sort(compareSectors);
  if (separateSectors && sectors.length) {
    for (const sector of sectors) {
      renderPdfSection(
        document,
        font,
        bold,
        workspace,
        mode,
        {
          ...model,
          people: model.people.filter(({ employee }) => employee.sector === sector),
          hoursPeople: model.hoursPeople.filter(({ employee }) => employee.sector === sector),
          restPeople: model.restPeople.filter(({ employee }) => employee.sector === sector),
          excluded: model.excluded.filter(({ employee }) => employee.sector === sector),
        },
        restRows.filter(({ employee }) => sectionFor(employee) === sector),
        hourly.filter(({ employee }) => sectionFor(employee) === sector),
        coverage.filter(row => row.sector === sector),
        analysis,
        draftForReview,
        hasTraining,
        sector,
        view,
      );
    }
  } else renderPdfSection(document, font, bold, workspace, mode, model, restRows, hourly, coverage, analysis, draftForReview, hasTraining, undefined, view);
  const pages = document.getPages();
  pages.forEach((item, index) => {
    item.drawText(`PerfectUtilitares | Filial ${safePdfText(workspace.input.branchCode, font)} | ${index + 1}/${pages.length}`, {
      x: 26,
      y: 16,
      size: 8,
      font,
    });
  });
  document.setTitle(
    `${referencesOnly ? HOURS_WITHOUT_DAILY_SCHEDULE_LABEL : "Escala"} - Filial ${workspace.input.branchCode} - ${model.dates[0] ?? workspace.input.startDate}`,
  );
  return document.save();
}
