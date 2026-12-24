import { reviveTaskFailure } from "@/lib/processing/task-errors";
import { executeProcessingTask, type ProcessingTaskInput, type ProcessingTaskName, type ProcessingTaskOutput } from "@/lib/processing/tasks";

/**
 * Substitui o executor nos testes de rota: mesma tarefa, cópia dos dados e tradução
 * de erros, sem a thread, para os mocks de módulo continuarem valendo.
 * A thread de verdade é exercitada em worker-runner.test.ts.
 */
export async function runInWorker<Name extends ProcessingTaskName>(task: Name, input: ProcessingTaskInput<Name>) {
  const reply = await executeProcessingTask(task, structuredClone(input));
  if (!reply.ok) throw reviveTaskFailure(reply.failure);
  return reply.value as ProcessingTaskOutput<Name>;
}
