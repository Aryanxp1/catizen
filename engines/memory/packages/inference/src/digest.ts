import { createHash } from "node:crypto";

function canonical(value: unknown): string {
  if (value === null) return "null";
  switch (typeof value) {
    case "string":
      return JSON.stringify(value);
    case "number":
      if (!Number.isFinite(value)) {
        throw new TypeError("Cannot digest a non-finite number");
      }
      return JSON.stringify(value);
    case "boolean":
      return value ? "true" : "false";
    case "undefined":
      return "null";
    case "object": {
      if (Array.isArray(value)) {
        return `[${value.map((entry) => canonical(entry)).join(",")}]`;
      }
      const record = value as Record<string, unknown>;
      const keys = Object.keys(record).sort();
      return `{${keys
        .map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`)
        .join(",")}}`;
    }
    default:
      throw new TypeError(`Cannot digest a value of type ${typeof value}`);
  }
}

export function canonicalJson(value: unknown): string {
  return canonical(value);
}

export function sha256Digest(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value), "utf8").digest("hex");
}

export function normalizeText(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

export function digestText(text: string): string {
  return sha256Digest({ text: normalizeText(text) });
}
