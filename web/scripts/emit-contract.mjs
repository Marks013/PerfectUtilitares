import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const contractFiles = ["contract.json", "contract.d.ts"];

const webRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const contractDirectory = path.join(webRoot, "src/generated/contract");
const buildDirectory = path.join(webRoot, ".contract-build");

/**
 * O Prisma 8 rejeita o argumento `ops:` de índice (usado pelo índice trigram).
 * O índice real continua vindo das migrações do Prisma 7; o contrato só perde
 * a classe de operador, que não participa de nenhuma consulta.
 */
export function deriveContractSchema(schema) {
  const derived = schema.replace(/\(\s*ops:\s*raw\("[^"]*"\)\s*\)/g, "");
  if (/\bops\s*:/.test(derived)) throw new Error("Há um argumento `ops:` de índice em um formato que a derivação do contrato não reconhece.");
  return derived;
}

function emit(outputDirectory) {
  mkdirSync(buildDirectory, { recursive: true });
  writeFileSync(path.join(buildDirectory, "schema.prisma"), deriveContractSchema(readFileSync(path.join(webRoot, "prisma/schema.prisma"), "utf8")));
  const cli = path.join(webRoot, "node_modules/prisma/dist/prisma.js");
  execFileSync(process.execPath, [cli, "contract", "emit", "--output-path", outputDirectory], {
    cwd: webRoot,
    env: { ...process.env, DO_NOT_TRACK: "1" },
    stdio: ["ignore", "ignore", "inherit"],
  });
}

function check() {
  mkdirSync(buildDirectory, { recursive: true });
  // Dentro do projeto, para o CLI enxergar as dependências de tipos do contrato.
  const directory = mkdtempSync(path.join(buildDirectory, "check-"));
  try {
    emit(directory);
    const stale = contractFiles.filter(
      file => readFileSync(path.join(directory, file), "utf8") !== readFileSync(path.join(contractDirectory, file), "utf8"),
    );
    if (stale.length) {
      console.error(`Contrato do Prisma 8 desatualizado (${stale.join(", ")}). Execute npm run contract:emit e versione o resultado.`);
      process.exitCode = 1;
    } else {
      console.log("Contrato do Prisma 8 confere com prisma/schema.prisma.");
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.includes("--check")) check();
  else emit(contractDirectory);
}
