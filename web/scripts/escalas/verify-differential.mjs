/**
 * Teste diferencial entre o modelo do processador (Python/CP-SAT) e o verificador TypeScript.
 *
 * Uso: verify-differential.mjs <python> | --docker <imagem local> [--count N] [--start N] [--report arquivo.json]
 *      verify-differential.mjs --input casos.jsonl [--input ...]   (reconfere grades já geradas)
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createReadStream, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { createSolverContext } from "../../src/lib/escalas/solver/solver-context.ts";
import { restoreProcessorAssignments, verifyProcessorResult } from "../../src/lib/escalas/solver/solver-response-checks.ts";
import { validateEscalaProposal } from "../../src/lib/escalas/validation/validation.ts";
import { hasBlockingDecemberHolidayRest } from "../../src/lib/escalas/holidays/holiday-rest.ts";
import { matchesHoursOnlyAssignments } from "../../src/lib/escalas/hours/hours-reference.ts";
import { matchesRestOnlyReferences } from "../../src/lib/escalas/generation/generation-references.ts";
import { compareRoster, createTally, summarize, uncovered } from "./differential-rules.mjs";

const { values } = parseArguments(process.argv.slice(2));

function parseArguments(args) {
  const values = { inputs: [], count: 90, start: 0 };
  for (let index = 0; index < args.length; index++) {
    const flag = args[index];
    if (flag === "--docker") values.image = args[++index];
    else if (flag === "--input") values.inputs.push(args[++index]);
    else if (flag === "--count") values.count = Number(args[++index]);
    else if (flag === "--start") values.start = Number(args[++index]);
    else if (flag === "--report") values.report = args[++index];
    else values.python = flag;
  }
  if (!values.python && !values.image && !values.inputs.length) throw new Error("Informe o Python com OR-Tools, --docker <imagem local> ou --input <arquivo>.");
  return { values };
}

function generator() {
  const directory = fileURLToPath(new URL("../../ops/escalas/", import.meta.url));
  const script = ["differential_cases.py", "--start", String(values.start), "--count", String(values.count)];
  const [command, args] = values.image
    ? [
        "docker",
        [
          "run",
          "--rm",
          "--pull=never",
          "--network",
          "none",
          "--read-only",
          "--cpus=1",
          "--memory=1536m",
          "--mount",
          `type=bind,src=${directory},dst=/model,readonly`,
          "--workdir",
          "/model",
          "--env",
          "PYTHONDONTWRITEBYTECODE=1",
          "--entrypoint",
          "python",
          values.image,
          ...script,
        ],
      ]
    : [values.python, ["-B", ...script]];
  const child = spawn(command, args, { cwd: directory, stdio: ["ignore", "pipe", "inherit"], timeout: 1_800_000 });
  const finished = new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("close", code => (code === 0 ? resolve() : reject(new Error("A geração dos casos no processador falhou."))));
  });
  return { lines: createInterface({ input: child.stdout, crlfDelay: Number.POSITIVE_INFINITY }), finished };
}

function toAssignment([employeeId, date, kind, shiftId, locked]) {
  return { employeeId, date, kind, ...(shiftId ? { shiftId } : {}), ...(locked ? { locked: true } : {}) };
}

/** A mesma conferência que o serviço faz antes de aceitar uma proposta do processador. */
function verify(context, assignments) {
  const codes = new Set();
  const result = { status: "FEASIBLE", assignments: assignments.map(day => ({ ...day })) };
  const trace = { stage: "", reason: "", details: undefined };
  try {
    restoreProcessorAssignments(context, result, trace);
    verifyProcessorResult(context, result, trace);
  } catch {
    codes.add(trace.reason === "RULES_INVALID" ? "SELECAO_MANUAL" : `PRESERVACAO_${trace.reason}`);
  }
  // Como o serviço monta a proposta antes da validação final.
  const proposal = { ...context.parsed, needsRegeneration: false, assignments: result.assignments };
  const validation = validateEscalaProposal(proposal, context.restProtection);
  const warnings = new Set();
  for (const issue of validation.issues)
    if (issue.severity === "ERROR" || issue.code === "DAY_PENDING") codes.add(issue.code);
    else warnings.add(issue.code);
  assert(!codes.has("INPUT_INVALID"), `grade fora do contrato: ${validation.issues[0]?.message}`);
  if (hasBlockingDecemberHolidayRest(context.parsed, proposal)) codes.add("FERIADO_DEZEMBRO");
  const protectedDays = context.restProtection.lockedDays;
  if (!matchesHoursOnlyAssignments(context.parsed, proposal, { protectedDays })) codes.add("HOURS_ONLY_CHANGED");
  if (!matchesRestOnlyReferences(context.parsed, proposal.assignments, protectedDays)) codes.add("REST_ONLY_CHANGED");
  return { codes: [...codes].sort(), warnings: [...warnings] };
}

const tally = createTally();

function check(line) {
  if (!line.trim()) return;
  const record = JSON.parse(line);
  assert(!record.modelInputError, `semente ${record.seed}: entrada recusada pelo processador ${JSON.stringify(record.modelInputError)}`);
  tally.instances++;
  if (record.precheck) {
    tally.prechecks++;
    return;
  }
  if (record.feasible) tally.feasible++;
  let context;
  try {
    context = createSolverContext(record.input, undefined, 0);
  } catch (error) {
    throw new Error(`semente ${record.seed}: entrada recusada pelo aplicativo: ${error.message}`);
  }
  for (const roster of record.rosters) {
    const { codes, warnings } = verify(context, roster.assignments.map(toAssignment));
    compareRoster(tally, record, roster, codes, warnings);
  }
}

if (values.inputs.length) {
  for (const path of values.inputs)
    for await (const line of createInterface({ input: createReadStream(path), crlfDelay: Number.POSITIVE_INFINITY })) check(line);
} else {
  const { lines, finished } = generator();
  for await (const line of lines) check(line);
  await finished;
}

const summary = summarize(tally);
if (values.report) writeFileSync(values.report, JSON.stringify(summary, null, 2));
console.log(JSON.stringify({ ...summary.counts, diferencasConhecidas: summary.known, regrasRecusadasPelosDois: Object.keys(summary.rules).length }));
if (summary.divergences.length) {
  console.error(JSON.stringify(summary.divergences.slice(0, 15), null, 1));
  console.error(`${summary.divergences.length} grupo(s) de divergência entre o processador e o verificador.`);
  process.exitCode = 1;
} else {
  assert(tally.rosters > 0 && tally.feasible > 0, "Nenhuma grade foi conferida.");
  if (!values.inputs.length && values.start === 0 && values.count >= 90)
    assert.deepEqual(uncovered(summary.rules), [], "Há regra que nenhuma grade exercitou nos dois lados.");
}
