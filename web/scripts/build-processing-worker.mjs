import path from "node:path";
import { build } from "esbuild";

// O unicode-properties (usado pelo pdfkit) lê a tabela de um arquivo ao lado dele,
// que não existe num pacote único: usa a variante com a tabela embutida.
const embeddedUnicodeTrie = {
  name: "embedded-unicode-trie",
  setup(pluginBuild) {
    pluginBuild.onResolve({ filter: /^#binary-trie$/ }, args => ({ path: path.join(args.resolveDir, "binaryTrie.browser.js") }));
  },
};

await build({
  entryPoints: ["src/workers/processing-worker.ts"],
  outfile: process.argv[2] ?? "dist/processing-worker.cjs",
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "node24",
  sourcemap: false,
  logLevel: "error",
  plugins: [embeddedUnicodeTrie],
});
