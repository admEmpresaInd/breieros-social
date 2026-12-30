// Utilidades compartilhadas pelos clientes OAuth das novas redes (TikTok, LinkedIn, X, Threads).
// Servidor loopback local para receber o código OAuth, PKCE e leitura/gravação de tokens por avatar.
// Nenhum token é impresso.
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { tokensDir } from "./config.js";
import { redact } from "./env.js";

export class SocialApiError extends Error {
  constructor(message, { status, step, network } = {}) {
    super(redact(message));
    this.name = "SocialApiError";
    this.status = status;
    this.step = step;
    this.network = network;
  }
}

export function assertSlug(slug) {
  if (typeof slug !== "string" || !/^[a-z0-9][a-z0-9-]*$/.test(slug)) throw new SocialApiError(`Slug inválido: ${slug}`);
  return slug;
}

/** tokens/<slug>.<network>.json */
export function networkTokenPath(slug, network) {
  assertSlug(slug);
  if (!/^[a-z]+$/.test(network)) throw new SocialApiError(`Rede inválida: ${network}`);
  return path.join(tokensDir(), `${slug}.${network}.json`);
}

export function hasNetworkToken(slug, network) {
  try { return fs.existsSync(networkTokenPath(slug, network)); } catch { return false; }
}

export function saveNetworkToken(slug, network, data) {
  fs.mkdirSync(tokensDir(), { recursive: true });
  const file = networkTokenPath(slug, network);
  const tmp = file + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { encoding: "utf8", mode: 0o600 });
  fs.renameSync(tmp, file);
  return file;
}

export function loadNetworkToken(slug, network, authCommand) {
  const file = networkTokenPath(slug, network);
  if (!fs.existsSync(file)) {
    throw new SocialApiError(`${network} de "${slug}" ainda não autorizado. Rode: node src/cli.js ${authCommand || "auth-" + network} ${slug}`, { network });
  }
  return JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
}

export function openBrowser(url) {
  try {
    if (process.platform === "win32") spawn("cmd", ["/c", "start", "", url], { detached: true, stdio: "ignore" }).unref();
    else if (process.platform === "darwin") spawn("open", [url], { detached: true, stdio: "ignore" }).unref();
    else spawn("xdg-open", [url], { detached: true, stdio: "ignore" }).unref();
  } catch { /* o usuário pode abrir o link manualmente */ }
}

export function randomString(bytes = 32) {
  return crypto.randomBytes(bytes).toString("base64url");
}

export function pkcePair() {
  const verifier = randomString(48);
  const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

/**
 * Sobe um servidor loopback, chama buildUrl(redirectUri, state) e espera o redirect com ?code=.
 * callbackPath padrão /callback. Devolve { code, redirectUri }.
 */
export async function waitForOAuthCode({ port = 0, callbackPath = "/callback", host = "127.0.0.1", buildUrl, open = true, timeoutMs = 5 * 60 * 1000, log = console.log, label = "rede", state = randomString(16) }) {
  const server = http.createServer();
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(port, host, resolve); });
  const actualPort = server.address().port;
  const redirectUri = `http://${host === "127.0.0.1" ? "127.0.0.1" : host}:${actualPort}${callbackPath}`;
  const authUrl = buildUrl(redirectUri, state);
  log(`Abra este link para autorizar ${label}:\n${authUrl}\n`);
  if (open) openBrowser(authUrl);
  try {
    const code = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new SocialApiError(`Tempo esgotado esperando a autorização (${label}).`)), timeoutMs);
      server.on("request", (req, res) => {
        const u = new URL(req.url, redirectUri);
        if (u.pathname !== callbackPath) { res.writeHead(404).end(); return; }
        const err = u.searchParams.get("error");
        const gotState = u.searchParams.get("state");
        const gotCode = u.searchParams.get("code");
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        if (err || (gotState !== null && gotState !== state) || !gotCode) {
          res.end("<h3>Autorização não concluída. Pode fechar esta aba.</h3>");
          clearTimeout(timer);
          reject(new SocialApiError(`Autorização recusada ou inválida (${label}): ${err || "state/code ausente"}`));
          return;
        }
        res.end("<h3>Conta autorizada. Pode fechar esta aba e voltar ao terminal.</h3>");
        clearTimeout(timer);
        resolve(gotCode);
      });
    });
    return { code, redirectUri };
  } finally {
    server.close();
  }
}

/** Lê a resposta como JSON (ou texto) e lança SocialApiError em erro HTTP / campo error. */
export async function parseJsonResponse(res, step, network) {
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : {}; } catch { json = { raw: text }; }
  const errObj = json && typeof json === "object" ? json.error : null;
  const tiktokErr = errObj && typeof errObj === "object" && errObj.code && errObj.code !== "ok";
  if (!res.ok || tiktokErr || (typeof errObj === "string" && errObj)) {
    let msg;
    if (typeof errObj === "string") msg = json.error_description || errObj;
    else if (errObj && typeof errObj === "object") msg = errObj.message || errObj.code;
    else msg = json?.detail || json?.title || json?.message || text || res.statusText;
    throw new SocialApiError(`${network || "API"} (${step}) falhou [HTTP ${res.status}]: ${msg}`, { status: res.status, step, network });
  }
  return { json, text };
}

export function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

export function mimeFor(file) {
  const ext = path.extname(file || "").toLowerCase();
  return { ".mp4": "video/mp4", ".mov": "video/quicktime", ".webm": "video/webm", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".gif": "image/gif", ".webp": "image/webp" }[ext] || "application/octet-stream";
}

export function isVideoFile(file) {
  return /\.(mp4|mov|webm|m4v)$/i.test(file || "");
}
export function isImageFile(file) {
  return /\.(jpe?g|png|gif|webp)$/i.test(file || "");
}

export function requireEnv(names, network) {
  const missing = names.filter((n) => !process.env[n]);
  if (missing.length) throw new SocialApiError(`${network}: defina ${missing.join(" e ")} no .env.local.`, { network });
  return names.map((n) => process.env[n]);
}
