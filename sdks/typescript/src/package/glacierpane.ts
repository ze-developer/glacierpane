#!/usr/bin/env node
// Bundle command of the TypeScript SDK (D-018, D-036): `npx glacierpane bundle --format rpm`, called in the app's
// folder. Without --format: shows which packages work.
//
// Here is only what TypeScript needs: reading the details, bundling the code into one file, adding Node. The shared
// `glacierpane-packager` (packager/) does the checking and packing.
//
// The host and the audio program are in the folder $GLACIERPANE_PARTS, the packager at $GLACIERPANE_PACKAGER. The
// packager sets both when it is started in the repository (`just package` or packager.exe); later they come with the
// SDK (D-018).
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { build } from "esbuild";

class Abort extends Error {}

interface Project {
  folder: string;
  version: string;
  start: string;
  description?: string;
  license?: string;
  /** Do not build if a license is missing. */
  requireLicenses: boolean;
}

/** What `new App(…)` stores in describe mode (src/app.ts). */
interface Description {
  id: string;
  name: string;
  icon?: string;
  fileTypes?: { name: string; extensions: string[]; mimeTypes: string[]; rank?: string }[];
}

const HELP = `Usage in the app's folder:
  npx glacierpane bundle                  shows which packages work for the app
  npx glacierpane bundle --format rpm     builds the package into dist/
Options: --format <f,…>   --output <folder>`;

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { format: { type: "string" }, output: { type: "string", default: "dist" }, help: { type: "boolean", short: "h" } },
  });
  if (values.help || positionals[0] !== "bundle" || positionals.length > 1) {
    console.log(HELP);
    if (!values.help) process.exitCode = 2;
    return;
  }
  const project = readProject(process.cwd());
  const packager = process.env.GLACIERPANE_PACKAGER ?? part("glacierpane-packager");
  if (!values.format) {
    console.log(`Packages for ${project.start} (TypeScript):`);
    start(packager, ["check", "--language", "typescript"]);
    return;
  }
  const formats = [...new Set(values.format.split(",").map((f) => f.trim()).filter(Boolean))];
  if (!formats.length) throw new Abort("--format is empty (example: --format rpm)");
  start(packager, ["check", "--language", "typescript", "--format", formats.join(",")]);

  const tmp = mkdtempSync(join(tmpdir(), "glacierpane-bundle-"));
  try {
    console.log("· bundling the app");
    const b = await describe(project, tmp);
    for (const format of formats) {
      console.log(`· ${b.name} ${project.version} (${b.id}): building ${format}`);
      const bundle = join(tmp, format);
      mkdirSync(join(bundle, "app"), { recursive: true });
      const { programs, components } = await bundleCode(project, join(bundle, "app", "app.mjs"));
      const windows = format.startsWith("msi");
      const node = join("app", windows ? "node.exe" : "node");
      copyFileSync(windows === (process.platform === "win32") ? realpathSync(process.execPath) : await nodeForWindows(), join(bundle, node));
      chmodSync(join(bundle, node), 0o755);
      start(packager, ["build"], JSON.stringify({
        language: "typescript",
        format,
        details: { id: b.id, name: b.name, version: project.version, description: project.description, license: project.license, icon: b.icon, filetypes: b.fileTypes ?? [] },
        bundle,
        start: [windows ? "app/node.exe" : "app/node", "app/app.mjs"],
        programs,
        components: [{ name: "Node.js", version: process.versions.node, license: "MIT", source: "https://nodejs.org", folder: await nodeLicense() }, ...components],
        project: project.folder,
        require_licenses: project.requireLicenses,
        parts: process.env.GLACIERPANE_PARTS,
        output: resolve(project.folder, values.output),
      }));
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/** The app's package.json: version, description and `"glacierpane": { "start": … }`. */
function readProject(folder: string): Project {
  const file = join(folder, "package.json");
  if (!existsSync(file)) throw new Abort(`There is no package.json here (${folder}). Run the command in the app's folder.`);
  const p = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  const text = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
  const own = p.glacierpane as Record<string, unknown> | undefined;
  const start = text(own?.start);
  if (!start) throw new Abort(`The start file is missing in ${file}, e.g.:\n  "glacierpane": { "start": "app.ts" }`);
  if (!existsSync(join(folder, start))) throw new Abort(`The start file ${start} does not exist (it is named in ${file}).`);
  const version = text(p.version);
  if (!version) throw new Abort(`"version" is missing in ${file} (e.g. "1.0.0").`);
  return { folder, start, version, description: text(p.description), license: text(p.license), requireLicenses: yesNo(own?.requireLicenses, file) };
}

function yesNo(v: unknown, file: string): boolean {
  if (v === undefined || typeof v === "boolean") return v ?? false;
  throw new Abort(`"requireLicenses" in ${file} must be true or false.`);
}

/**
 * Code and all dependencies in one file, so that the package needs no node_modules. Result: what is in it and the
 * programs that libraries need.
 */
async function bundleCode(project: Project, target: string, define: Record<string, string> = {}): Promise<{ programs: string[]; components: Component[] }> {
  const { metafile } = await build({
    entryPoints: [join(project.folder, project.start)],
    absWorkingDir: project.folder,
    outfile: target,
    bundle: true,
    platform: "node",
    format: "esm",
    target: `node${process.versions.node}`,
    metafile: true,
    define,
    logLevel: "error",
    // Runs before everything else: CommonJS packages call `require` for Node modules, which does not exist by itself
    // in ESM; the SDK and libraries find their programs via GLACIERPANE_BUNDLE.
    banner: {
      js: [
        'import { createRequire as __gpRequire } from "node:module"; const require = __gpRequire(import.meta.url);',
        ...(Object.keys(define).length ? [] : ['process.env.GLACIERPANE_BUNDLE = require("node:path").dirname(require("node:path").dirname(require("node:url").fileURLToPath(import.meta.url)));']),
      ].join("\n"),
    },
  }).catch(() => {
    throw new Abort("The code could not be bundled (see above).");
  });
  return contents(metafile, project.folder);
}

/** An npm package in the bundle, for licenses.txt (D-081). */
interface Component {
  name: string;
  version?: string;
  license?: string;
  source?: string;
  folder: string;
}

/**
 * Packages in the bundled code and the programs they need: `"glacierpane": { "programs": […] }` in the package.json
 * of every bundled file.
 */
function contents(meta: { inputs: Record<string, unknown> }, folder: string): { programs: string[]; components: Component[] } {
  const names = new Set<string>();
  const components = new Map<string, Component>();
  for (const input of Object.keys(meta.inputs)) {
    for (let o = dirname(resolve(folder, input)); ; o = dirname(o)) {
      const file = join(o, "package.json");
      if (existsSync(file)) {
        const p = JSON.parse(readFileSync(file, "utf8")) as { name?: string; version?: string; license?: unknown; glacierpane?: { programs?: string[] } };
        for (const n of p.glacierpane?.programs ?? []) names.add(n);
        if (p.name) {
          const license = typeof p.license === "string" ? p.license : undefined;
          if (o !== resolve(folder)) components.set(o, { name: p.name, version: p.version, license, source: `https://www.npmjs.com/package/${p.name}`, folder: o });
          break;
        }
      }
      if (o === dirname(o)) break;
    }
  }
  return { programs: [...names].sort(), components: [...components.values()] };
}

/**
 * Describe mode: the app starts briefly; `new App(…)` writes its details into the file and ends the program before
 * a host starts. For that it gets a bundle of its own in which `import.meta` points to the real start file –
 * otherwise paths such as `join(import.meta.dirname, "icon.png")` would be wrong.
 */
async function describe(project: Project, tmp: string): Promise<Description> {
  const code = join(tmp, "describe.mjs");
  const target = join(tmp, "details.json");
  const start = join(project.folder, project.start);
  await bundleCode(project, code, {
    "import.meta.dirname": JSON.stringify(dirname(start)),
    "import.meta.filename": JSON.stringify(start),
    "import.meta.url": JSON.stringify(pathToFileURL(start).href),
  });
  const r = spawnSync(process.execPath, [code], {
    cwd: project.folder,
    env: { ...process.env, GLACIERPANE_DESCRIBE: target },
    encoding: "utf8",
    timeout: 30_000,
  });
  if (!existsSync(target)) {
    throw new Abort(`${project.start} did not describe an app: it must call \`new App({ id, name })\` when it starts.\n${r.stderr ?? ""}`.trim());
  }
  const b = JSON.parse(readFileSync(target, "utf8")) as Description;
  if (b.icon) {
    b.icon = resolve(dirname(start), b.icon); // relative to the main file, as at run time
    if (!existsSync(b.icon)) throw new Abort(`Icon not found: ${b.icon}`);
  }
  return b;
}

/**
 * Node for Windows when building on Linux: the same version as here, from nodejs.org, checked against their
 * checksums and afterwards from the cache.
 */
async function nodeForWindows(): Promise<string> {
  const version = `v${process.versions.node}`;
  const folder = join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "glacierpane", `node-${version}-win-x64`);
  const file = join(folder, "node.exe");
  if (existsSync(file)) return file;
  console.log(`· downloading Node ${version} for Windows (once)`);
  const load = async (path: string) => {
    const url = `https://nodejs.org/dist/${version}/${path}`;
    const r = await fetch(url).catch((e: Error) => { throw new Abort(`${url}: ${e.message}`); });
    if (!r.ok) throw new Abort(`${url}: ${r.status} ${r.statusText}`);
    return Buffer.from(await r.arrayBuffer());
  };
  const sums = (await load("SHASUMS256.txt")).toString("utf8");
  const should = sums.split("\n").map((z) => z.trim().split(/\s+/)).find(([, name]) => name === "win-x64/node.exe")?.[0];
  const bytes = await load("win-x64/node.exe");
  const is = createHash("sha256").update(bytes).digest("hex");
  if (!should || is !== should) throw new Abort("The checksum of node.exe is wrong. Please try again.");
  mkdirSync(folder, { recursive: true });
  // First write completely, then rename: never half a file in the cache.
  writeFileSync(`${file}.part`, bytes);
  renameSync(`${file}.part`, file);
  return file;
}

/** Folder with the license of Node (and of everything in it). Node often comes without it; then once from its repository. */
async function nodeLicense(): Promise<string> {
  const program = dirname(realpathSync(process.execPath));
  const version = `v${process.versions.node}`;
  const folder = join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "glacierpane", `node-${version}-license`);
  const file = join(folder, "LICENSE");
  if (existsSync(file)) return folder;
  const here = [join(program, "LICENSE"), join(program, "..", "LICENSE")].find((d) => existsSync(d) && readFileSync(d, "utf8").startsWith("Node.js"));
  let text = here && readFileSync(here, "utf8");
  if (!text) {
    const url = `https://raw.githubusercontent.com/nodejs/node/${version}/LICENSE`;
    const r = await fetch(url).catch((e: Error) => { throw new Abort(`License of Node: ${url}: ${e.message}`); });
    if (!r.ok) throw new Abort(`License of Node: ${url}: ${r.status} ${r.statusText}`);
    text = await r.text();
  }
  mkdirSync(folder, { recursive: true });
  writeFileSync(`${file}.part`, text);
  renameSync(`${file}.part`, file);
  return folder;
}

function part(name: string): string {
  const folder = process.env.GLACIERPANE_PARTS;
  const file = folder && join(folder, process.platform === "win32" ? `${name}.exe` : name);
  if (file && existsSync(file)) return file;
  throw new Abort(
    folder
      ? `${name} is missing in ${folder} (GLACIERPANE_PARTS).`
      : `${name} not found: GLACIERPANE_PARTS is not set. In the Glacierpane repository: just package <example> [format]`,
  );
}

/** Start a program; its messages go directly to the developer. */
function start(program: string, args: string[], input?: string): void {
  const r = spawnSync(program, args, { input: input ?? "", stdio: ["pipe", "inherit", "inherit"] });
  if (r.error) throw new Abort(`${program}: ${r.error.message}`);
  if (r.status !== 0) throw new Abort("");
}

main().catch((e: unknown) => {
  if (!(e instanceof Abort)) throw e;
  if (e.message) console.error(`✘ ${e.message}`);
  process.exitCode = 1;
});
