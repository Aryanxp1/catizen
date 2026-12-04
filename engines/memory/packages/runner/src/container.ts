import { readFile } from "node:fs/promises";
import { runExperiment } from "./index.ts";
import type { AdapterFactory, Applicability } from "./index.ts";

const request: { manifest: unknown; applicability: Applicability; seed: number } =
  JSON.parse(await readFile("/input/request.json", "utf8"));
const adapterUrl = new URL("file:///input/adapter.mjs");
const module: { default?: AdapterFactory } = await import(adapterUrl.href);
if (typeof module.default !== "function") throw new Error("Adapter must export a factory");
const result = await runExperiment(request.manifest, module.default, request.applicability, request.seed);
process.stdout.write(`${JSON.stringify(result)}\n`);
