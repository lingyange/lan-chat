import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const VERSION_FILE = "version.json";

export function readShareVersion(dir) {
  try {
    const raw = readFileSync(join(dir, VERSION_FILE), "utf8");
    const v = JSON.parse(raw);
    if (typeof v.build !== "number") return null;
    return { build: v.build, publishedAt: typeof v.publishedAt === "string" ? v.publishedAt : "", releaseNotes: typeof v.releaseNotes === "string" ? v.releaseNotes : "", zip: typeof v.zip === "string" ? v.zip : "" };
  } catch {
    return null;
  }
}

export function ensureShareVersion(dir) {
  let fileExists = true;
  try {
    readFileSync(join(dir, VERSION_FILE), "utf8");
  } catch {
    fileExists = false;
  }
  if (!fileExists) {
    return writeShareVersion(dir, { build: 1, publishedAt: new Date().toISOString(), releaseNotes: "", zip: "" });
  }
  const existing = readShareVersion(dir);
  if (existing) return existing;
  throw new Error(`version.json exists but is invalid: ${join(dir, VERSION_FILE)}`);
}

export function writeShareVersion(dir, data) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, VERSION_FILE), JSON.stringify(data, null, 2), "utf8");
  return data;
}