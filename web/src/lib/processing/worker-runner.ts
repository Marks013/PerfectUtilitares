import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { ProcessingWorkerError, reviveTaskFailure, type TaskReply } from "./task-errors";
import type { ProcessingTaskInput, ProcessingTaskName, ProcessingTaskOutput } from "./tasks";

export const PROCESSING_LIMITS = {
  /** Pedidos que aguardam vaga em cada fila; além disso a falha é imediata. */
  queue: 8,
  /** Prazo total, contando a espera por vaga. */
  timeoutMs: 180_000,
  /** Um pouco acima do que a thread do servidor tinha em produção (cerca de 1,1 GiB). */
  maxOldGenerationSizeMb: 1280,
};

type Limits = Partial<Pick<typeof PROCESSING_LIMITS, "timeoutMs" | "maxOldGenerationSizeMb">>;
type Queue = Array<() => void>;

/**
 * Uma thread por vez no processo: duas com o teto de memória acima passariam do limite
 * do contêiner (2 GiB). A fila da Jornada, aberta ao público, é separada e atendida
 * depois, para não recusar nem atrasar quem tem login.
 */
let running = false;
const signedInQueue: Queue = [];
const publicQueue: Queue = [];

function acquireSlot(queue: Queue, deadline: AbortSignal) {
  if (!running) {
    running = true;
    return Promise.resolve();
  }
  if (queue.length >= PROCESSING_LIMITS.queue) return Promise.reject(new ProcessingWorkerError("busy"));
  return new Promise<void>((resolve, reject) => {
    const grant = () => {
      deadline.removeEventListener("abort", expire);
      resolve();
    };
    const expire = () => {
      queue.splice(queue.indexOf(grant), 1);
      reject(new ProcessingWorkerError("timeout"));
    };
    queue.push(grant);
    deadline.addEventListener("abort", expire, { once: true });
  });
}

function releaseSlot() {
  // A vaga passa direto para o próximo da fila.
  const next = signedInQueue.shift() ?? publicQueue.shift();
  if (next) next();
  else running = false;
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
  const queue = task === "jornada-batch" ? publicQueue : signedInQueue;
  let reply: TaskReply;
  try {
    await acquireSlot(queue, deadline);
    try {
      reply = await runThread(task, input, deadline, maxOldGenerationSizeMb);
    } finally {
      releaseSlot();
    }
  } catch (error) {
    // Só o motivo: a mensagem original poderia citar o conteúdo processado.
    console.error(JSON.stringify({ event: "processing_worker_failed", task, reason: error instanceof ProcessingWorkerError ? error.reason : "crashed" }));
    throw error;
  }
  if (!reply.ok) throw reviveTaskFailure(reply.failure);
  return reply.value as ProcessingTaskOutput<Name>;
}
