import fs from "node:fs";
import { historyPath } from "./config.js";
import { redact } from "./env.js";

/** Acrescenta uma linha JSON ao histórico local (history.jsonl). */
export function appendHistory(entry, file = historyPath()) {
  const row = { ts: new Date().toISOString(), ...entry };
  const line = redact(JSON.stringify(row));
  fs.appendFileSync(file, line + "\n", "utf8");
  return JSON.parse(line);
}

export function readHistory({ limit = 50, avatar } = {}, file = historyPath()) {
  if (!fs.existsSync(file)) return [];
  const rows = fs
    .readFileSync(file, "utf8")
    .split(/\r?\n/)
    .filter(Boolean)
    .map((l) => {
      try { return JSON.parse(l); } catch { return null; }
    })
    .filter(Boolean)
    .filter((r) => !avatar || r.avatar === avatar);
  return rows.slice(-limit);
}
