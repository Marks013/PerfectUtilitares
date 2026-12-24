import "./pdfkit-standard-fonts";
import { parentPort, workerData } from "node:worker_threads";
import { executeProcessingTask, type ProcessingTaskName } from "@/lib/processing/tasks";

async function main() {
  if (!parentPort) throw new Error("Processing worker requires a parent port.");
  const { task, input } = workerData as { task: ProcessingTaskName; input: never };
  parentPort.postMessage(await executeProcessingTask(task, input));
  parentPort.close();
}

void main();
