// Carrega .env.local (nomes e valores) para process.env sem sobrescrever variáveis já definidas.
// Nunca imprime valores.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const MODULE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export function loadEnvLocal(file = path.join(MODULE_ROOT, ".env.local")) {
  if (!fs.existsSync(file)) return { loaded: false, keys: [] };
  const keys = [];
  const text = fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "");
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim().replace(/^export\s+/, "");
    let value = line.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    keys.push(key);
    if (process.env[key] === undefined) process.env[key] = value;
  }
  return { loaded: true, keys };
}

/** Remove qualquer coisa parecida com token de mensagens de erro antes de logar/exibir. */
export function redact(text) {
  if (text === undefined || text === null) return text;
  let s = String(text);
  s = s.replace(/(access_token|refresh_token|client_secret|input_token)=([^&\s"']+)/gi, "$1=[REDIGIDO]");
  s = s.replace(/(OAuth|Bearer)\s+[A-Za-z0-9._\-]+/g, "$1 [REDIGIDO]");
  s = s.replace(/\bEAA[A-Za-z0-9]{20,}\b/g, "[REDIGIDO]");
  s = s.replace(/\bya29\.[A-Za-z0-9._\-]+/g, "[REDIGIDO]");
  s = s.replace(/\b1\/\/[A-Za-z0-9._\-]{20,}/g, "[REDIGIDO]");
  s = s.replace(/GOCSPX-[A-Za-z0-9_\-]+/g, "[REDIGIDO]");
  for (const name of ["META_SYSTEM_USER_TOKEN", "BREIEROS_SOCIAL_HTTP_TOKEN"]) {
    const v = process.env[name];
    if (v && v.length >= 8) s = s.split(v).join("[REDIGIDO]");
  }
  return s;
}
