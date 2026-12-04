import { execFileSync } from "node:child_process";
import { chmod, copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const root = fileURLToPath(new URL("../../", import.meta.url));
const destination = resolve(process.argv[2] ?? join(root, "dist"));
const internal = "@catizen/";
const packages = new Map();
const dependencies = {};
const imports = {};

async function collect(name) {
  if (packages.has(name)) return;
  const folder = name.slice(internal.length);
  const metadata = JSON.parse(await readFile(join(root, "packages", folder, "package.json"), "utf8"));
  const staged = folder === "cli" ? "src" : `packages/${folder}/src`;
  packages.set(name, { folder, staged, metadata });
  const exports = typeof metadata.exports === "string" ? { ".": metadata.exports } : metadata.exports ?? {};
  for (const [entry, target] of Object.entries(exports)) {
    const source = typeof target === "string" ? target : target.default;
    const specifier = `#catizen/${folder}${entry.slice(1)}`;
    imports[specifier] = `./packages/${folder}/${source.slice(2).replace(/\.ts$/, ".js")}`;
  }
  for (const [dependency, version] of Object.entries(metadata.dependencies ?? {})) {
    if (dependency.startsWith(internal)) {
      await collect(dependency);
    } else {
      if (dependencies[dependency] && dependencies[dependency] !== version) {
        throw new Error(`Conflicting runtime versions for ${dependency}`);
      }
      dependencies[dependency] = version;
    }
  }
}

function rewriteImports(code, filename) {
  const source = ts.createSourceFile(filename, code, ts.ScriptTarget.ESNext);
  const replacements = [];
  function visit(node) {
    let specifier;
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && ts.isStringLiteral(node.moduleSpecifier)) specifier = node.moduleSpecifier;
    else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword && ts.isStringLiteral(node.arguments[0])) specifier = node.arguments[0];
    if (specifier?.text.startsWith(internal)) {
      const alias = `#catizen/${specifier.text.slice(internal.length)}`;
      if (!imports[alias]) throw new Error(`Missing packaged export for ${specifier.text}`);
      replacements.push({ start: specifier.getStart(source), end: specifier.end, alias });
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  for (const { start, end, alias } of replacements.reverse()) code = code.slice(0, start) + JSON.stringify(alias) + code.slice(end);
  return code;
}

await collect("@catizen/cli");
const staging = await mkdtemp(join(tmpdir(), "catizen-pack-"));
try {
  for (const { folder, staged } of packages.values()) {
    const compiled = join(root, "dist", "packages", folder, "src");
    for (const file of await readdir(compiled, { recursive: true, withFileTypes: true })) {
      if (!file.isFile() || !file.name.endsWith(".js")) continue;
      const input = join(file.parentPath, file.name);
      const output = join(staging, staged, input.slice(compiled.length + 1));
      await mkdir(dirname(output), { recursive: true });
      await writeFile(output, rewriteImports(await readFile(input, "utf8"), file.name));
    }
  }
  const { version } = packages.get("@catizen/cli").metadata;
  const name = "catizen";
  await writeFile(join(staging, "package.json"), JSON.stringify({
    name, version, type: "module",
    description: "Catizen CLI and MCP server for verified software bug-fix memory and vaccine verification",
    keywords: ["catizen", "mcp", "bug-memory", "debugging", "ai-agents", "claude-code", "codex", "cursor", "superlinked"],
    homepage: "https://github.com/aryanvishwakarma/catizen#readme",
    repository: { type: "git", url: "git+https://github.com/aryanvishwakarma/catizen.git" },
    bugs: { url: "https://github.com/aryanvishwakarma/catizen/issues" },
    license: "MIT",
    publishConfig: { access: "public" },
    engines: { node: "^24.23.0 || ^26.0.0" },
    bin: { catizen: "./src/cli.js" }, imports, dependencies,
  }, null, 2) + "\n");
  await chmod(join(staging, "src", "cli.js"), 0o755);
  await copyFile(join(root, "LICENSE"), join(staging, "LICENSE"));
  await copyFile(join(root, "packages", "mcp", "README.md"), join(staging, "README.md"));
  await mkdir(join(staging, "data"), { recursive: true });
  await copyFile(join(root, "data", "community-fixes.json"), join(staging, "data", "community-fixes.json"));
  await copyFile(join(root, "data", "library-qualification.json"), join(staging, "data", "library-qualification.json"));
  await mkdir(destination, { recursive: true });
  const output = execFileSync("npm", ["pack", staging, "--ignore-scripts", "--json", "--pack-destination", destination], { encoding: "utf8" });
  const result = JSON.parse(output);
  console.log(join(destination, (result[name] ?? result[0]).filename));
} finally {
  await rm(staging, { recursive: true, force: true });
}
