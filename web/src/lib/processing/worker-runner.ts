import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { ProcessingWorkerError, reviveTaskFailure, type TaskReply } from "./task-errors";
import type { ProcessingTaskInput, ProcessingTaskName, ProcessingTaskOutput } from "./tasks";

export const PROCESSING_LIMITS = {
  /**
   * Uma thread por faixa: o Reajuste, que é o que mais usa memória, não segura a Jornada e a Unimed,
   * e duas tarefas grandes dele não se somam dentro do limite do contêiner (2 GiB).
   */
  concurrencyPerLane: 1,
  /** Pedidos que aguardam vaga em cada faixa; além disso a falha é imediata. */
  queue: 8,
  /** Prazo total, contando a espera por vaga. */
  timeoutMs: 180_000,
  /** Um pouco acima do que a thread do servidor tinha em produção (cerca de 1,1 GiB). */
  maxOldGenerationSizeMb: 1280,
};

type Limits = Partial<Pick<typeof PROCESSING_LIMITS, "timeoutMs" | "maxOldGenerationSizeMb">>;
type Lane = { active: number; waiting: Array<() => void> };

const reajusteLane: Lane = { active: 0, waiting: [] };
const generalLane: Lane = { active: 0, waiting: [] };

function acquireSlot(lane: Lane, deadline: AbortSignal) {
  if (lane.active < PROCESSING_LIMITS.concurrencyPerLane) {
    lane.active += 1;
    return Promise.resolve();
  }
  if (lane.waiting.length >= PROCESSING_LIMITS.queue) return Promise.reject(new ProcessingWorkerError("busy"));
  return new Promise<void>((resolve, reject) => {
    const grant = () => {
      deadline.removeEventListener("abort", expire);
      resolve();
    };
    const expire = () => {
      lane.waiting.splice(lane.waiting.indexOf(grant), 1);
      reject(new ProcessingWorkerError("timeout"));
    };
    lane.waiting.push(grant);
    deadline.addEventListener("abort", expire, { once: true });
  });
}

function releaseSlot(lane: Lane) {
  // A vaga passa direto para o próximo da fila.
  const next = lane.waiting.shift();
  if (next) next();
  else lane.active -= 1;
}

/** A thread não recebe banco, tokens nem segredos: só o que o processamento consulta. */
function workerEnvironment() {
  const env: Record<string, string> = { NODE_ENV: process.env.NODE_ENV ?? "production" };
  for (const name of ["TZ", "APP_TIME_ZONE"]) {
    const value = process.env[name];
    if (value) env[name] = value;
  }
  return env as NodeJS.ProcessEnv;
}

async function runThread(task: ProcessingTaskName, input: unknown, deadline: AbortSignal, maxOldGenerationSizeMb: number) {
  let worker: Worker;
  try {
    worker = new Worker(join(process.cwd(), "dist/processing-worker.cjs"), {
      workerData: { task, input },
      resourceLimits: { maxOldGenerationSizeMb, maxYoungGenerationSizeMb: 64, stackSizeMb: 8 },
      env: workerEnvironment(),
      execArgv: [],
      stdout: true,
      stderr: true,
    });
  } catch (error) {
    throw new ProcessingWorkerError("crashed", error);
  }
  worker.stdout?.resume();
  worker.stderr?.resume();
  let onExpire: (() => void) | undefined;
  try {
    return await new Promise<TaskReply>((resolve, reject) => {
      onExpire = () => reject(new ProcessingWorkerError("timeout"));
      deadline.addEventListener("abort", onExpire, { once: true });
      worker.once("message", resolve);
      worker.once("error", (error: Error & { code?: string }) =>
        reject(new ProcessingWorkerError(error.code === "ERR_WORKER_OUT_OF_MEMORY" ? "memory" : "crashed", error)),
      );
      worker.once("exit", () => reject(new ProcessingWorkerError("crashed")));
      if (deadline.aborted) onExpire();
    });
  } finally {
    if (onExpire) deadline.removeEventListener("abort", onExpire);
    // Aguardar o encerramento: nenhum processamento sobrevive à vaga liberada.
    await worker.terminate();
  }
}

/**
 * Executa a tarefa numa thread própria. Os erros da tarefa voltam com a classe
 * original; falhas da thread viram ProcessingWorkerError.
 */
export async function runInWorker<Name extends ProcessingTaskName>(
  task: Name,
  input: ProcessingTaskInput<Name>,
  limits: Limits = {},
): Promise<ProcessingTaskOutput<Name>> {
  const { timeoutMs, maxOldGenerationSizeMb } = { ...PROCESSING_LIMITS, ...limits };
  const deadline = AbortSignal.timeout(timeoutMs);
  const lane = task.startsWith("salary-") ? reajusteLane : generalLane;
  let reply: TaskReply;
  try {
    await acquireSlot(lane, deadline);
    try {
      reply = await runThread(task, input, deadline, maxOldGenerationSizeMb);
    } finally {
      releaseSlot(lane);
    }
  } catch (error) {
    // Só o motivo: a mensagem original poderia citar o conteúdo processado.
    console.error(JSON.stringify({ event: "processing_worker_failed", task, reason: error instanceof ProcessingWorkerError ? error.reason : "crashed" }));
    throw error;
  }
  if (!reply.ok) throw reviveTaskFailure(reply.failure);
  return reply.value as ProcessingTaskOutput<Name>;
}
