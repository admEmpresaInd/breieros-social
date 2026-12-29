import fs from "node:fs";
import path from "node:path";
import { MODULE_ROOT, loadEnvLocal } from "./env.js";

loadEnvLocal();

export function accountsPath() {
  return process.env.BREIEROS_SOCIAL_ACCOUNTS || path.join(MODULE_ROOT, "accounts.json");
}

export function loadAccounts(file = accountsPath()) {
  if (!fs.existsSync(file)) throw new Error(`Arquivo de contas não encontrado: ${file}`);
  const data = JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
  if (!data || typeof data.avatars !== "object") throw new Error("accounts.json inválido: falta o objeto \"avatars\".");
  return data;
}

export function getAvatar(slug, data = loadAccounts()) {
  const avatar = data.avatars[slug];
  if (!avatar) {
    const known = Object.keys(data.avatars).join(", ");
    throw new Error(`Avatar "${slug}" não está em accounts.json. Conhecidos: ${known}`);
  }
  return { slug, ...avatar, _defaults: data.defaults || {} };
}

/** Versão pública das contas (sem nada sensível; accounts.json não guarda tokens, mas filtramos por garantia). */
export function publicAccounts(data = loadAccounts()) {
  const out = {};
  for (const [slug, a] of Object.entries(data.avatars)) {
    out[slug] = {
      name: a.name ?? slug,
      language: a.language ?? null,
      enabled: a.enabled !== false,
      facebook_page_id: a.facebook?.page_id ?? null,
      instagram_user_id: a.instagram?.ig_user_id ?? null,
      youtube_channel_id: a.youtube?.channel_id ?? null,
      youtube_authorized: fs.existsSync(tokenPath(slug)),
      pilots: Object.keys(a.pilots || {}),
      auto_reply_enabled: a.auto_reply?.enabled === true,
    };
  }
  return out;
}

export function tokensDir() {
  return process.env.BREIEROS_SOCIAL_TOKENS_DIR || path.join(MODULE_ROOT, "tokens");
}

export function tokenPath(slug) {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(slug)) throw new Error(`Slug inválido: ${slug}`);
  return path.join(tokensDir(), `${slug}.youtube.json`);
}

export function googleClientSecretsPath() {
  const legacy = path.join(MODULE_ROOT, "credentials", "google-oauth-client.json");
  const deployed = path.join(MODULE_ROOT, "credentials", "google_client_secret.json");
  const p = process.env.GOOGLE_CLIENT_SECRET_PATH || process.env.GOOGLE_CLIENT_SECRETS_PATH || (!fs.existsSync(legacy) && fs.existsSync(deployed) ? deployed : legacy);
  return path.isAbsolute(p) ? p : path.resolve(MODULE_ROOT, p);
}

export function historyPath() {
  return process.env.BREIEROS_SOCIAL_HISTORY || path.join(MODULE_ROOT, "history.jsonl");
}

export function graphVersion() {
  return process.env.META_GRAPH_VERSION || "v21.0";
}
