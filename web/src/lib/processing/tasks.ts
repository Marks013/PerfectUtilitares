import { jornadaBatchTask } from "@/lib/jornada/batch-task";
import { salaryAdvancePdfTask, salaryEventsTask, salaryRevisionAnalysisTask, salaryRevisionPdfTask } from "@/lib/reajuste-salarial/processing-tasks";
import { unimedCsvTask } from "@/lib/unimed/csv-task";
import { describeTaskFailure, type TaskReply } from "./task-errors";

/** Trabalho pesado de CPU que roda fora da thread que atende as requisições. */
const processingTasks = {
  "salary-advance-pdf": salaryAdvancePdfTask,
  "salary-revision-analysis": salaryRevisionAnalysisTask,
  "salary-revision-pdf": salaryRevisionPdfTask,
  "salary-events": salaryEventsTask,
  "jornada-batch": jornadaBatchTask,
  "unimed-csv": unimedCsvTask,
};

type Tasks = typeof processingTasks;
export type ProcessingTaskName = keyof Tasks;
export type ProcessingTaskInput<Name extends ProcessingTaskName> = Parameters<Tasks[Name]>[0];
export type ProcessingTaskOutput<Name extends ProcessingTaskName> = Awaited<ReturnType<Tasks[Name]>>;

export async function executeProcessingTask<Name extends ProcessingTaskName>(name: Name, input: ProcessingTaskInput<Name>): Promise<TaskReply> {
  let stage = "start";
  try {
    // A união dos parâmetros não se resolve por nome; o par é garantido pela assinatura acima.
    const task = processingTasks[name] as (value: unknown, setStage: (next: string) => void) => unknown;
    return {
      ok: true,
      value: await task(input, next => {
        stage = next;
      }),
    };
  } catch (error) {
    return { ok: false, failure: describeTaskFailure(error, stage) };
  }
}
