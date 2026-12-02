// Builds the example into example/dist:
//   extension/                    the unpacked extension (JSON messages, Chrome's default)
//   extension-structured-clone/   the same, with "message_serialization": "structured_clone"
//   site/                         the website page that calls the extension
// The package is taken from ../dist, so run `npm run build` first.

import { build } from "esbuild";
import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const here = (p) => fileURLToPath(new URL(p, import.meta.url));
const out = here("./dist/");

const common = {
  bundle: true,
  target: "chrome120",
  logLevel: "warning",
  alias: { "@wargasipil/connectrpc-service-worker": here("../dist/index.js") },
};

await rm(out, { recursive: true, force: true });

async function extension(dir, manifestExtra) {
  await mkdir(dir, { recursive: true });
  await build({ ...common, entryPoints: [here("./src/background.ts")], outfile: `${dir}/background.js`, format: "esm" });
  await build({
    ...common,
    entryPoints: { popup: here("./src/popup.ts"), content: here("./src/content.ts") },
    outdir: dir,
    format: "iife",
  });
  await cp(here("./public/popup.html"), `${dir}/popup.html`);
  const manifest = JSON.parse(await readFile(here("./public/manifest.json"), "utf8"));
  await writeFile(`${dir}/manifest.json`, JSON.stringify({ ...manifest, ...manifestExtra }, null, 2) + "\n");
}

await extension(`${out}extension`, {});
await extension(`${out}extension-structured-clone`, {
  name: "connectrpc-service-worker example (structured clone)",
  message_serialization: "structured_clone",
});

await mkdir(`${out}site`, { recursive: true });
await build({ ...common, entryPoints: [here("./src/site.ts")], outfile: `${out}site/site.js`, format: "iife" });
await cp(here("./site/index.html"), `${out}site/index.html`);

console.log("built example/dist: extension, extension-structured-clone, site");
