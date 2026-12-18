import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export function createFavorites({ dataDir, nodeId }) {
  const file = join(dataDir, `favorites-${nodeId}.json`);
  mkdirSync(dataDir, { recursive: true });

  let list = [];
  try {
    const raw = JSON.parse(readFileSync(file, "utf8"));
    if (Array.isArray(raw)) list = raw;
  } catch { list = []; }

  const ids = new Set(list.map((m) => m.id));

  function persist() {
    writeFileSync(file, JSON.stringify(list));
  }

  return {
    add(msg) {
      if (!msg || typeof msg.id !== "string" || ids.has(msg.id)) return false;
      ids.add(msg.id);
      list.push(msg);
      persist();
      return true;
    },
    remove(id) {
      const i = list.findIndex((m) => m.id === id);
      if (i === -1) return false;
      ids.delete(id);
      list.splice(i, 1);
      persist();
      return true;
    },
    list() { return list; },
  };
}