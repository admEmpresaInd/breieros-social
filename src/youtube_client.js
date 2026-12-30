// Cliente da YouTube Data API v3 (upload retomável de Shorts + comentários), OAuth Desktop por avatar.
// O JSON do cliente OAuth é lido só em tempo de execução; nenhum segredo é impresso.
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { googleClientSecretsPath, tokenPath, tokensDir } from "./config.js";
import { redact } from "./env.js";

export const YT_SCOPES = [
  "https://www.googleapis.com/auth/youtube.upload",
  "https://www.googleapis.com/auth/youtube.force-ssl",
  "https://www.googleapis.com/auth/youtube.readonly",
];

export class YouTubeApiError extends Error {
  constructor(message, { status, step } = {}) {
    super(redact(message));
    this.name = "YouTubeApiError";
    this.status = status;
    this.step = step;
  }
}

function readClientSecrets(file = googleClientSecretsPath()) {
  if (!fs.existsSync(file)) {
    throw new YouTubeApiError(`JSON do cliente OAuth não encontrado em ${file}. Defina GOOGLE_CLIENT_SECRETS_PATH.`);
  }
  const json = JSON.parse(fs.readFileSync(file, "utf8"));
  const c = json.installed || json.web;
  if (!c?.client_id || !c?.client_secret) throw new YouTubeApiError("JSON do cliente OAuth inválido (sem client_id/client_secret).");
  return { client_id: c.client_id, client_secret: c.client_secret };
}

function saveToken(slug, data) {
  fs.mkdirSync(tokensDir(), { recursive: true });
  const file = tokenPath(slug);
  fs.writeFileSync(file, JSON.stringify(data, null, 2), { encoding: "utf8", mode: 0o600 });
  return file;
}

function loadToken(slug) {
  const file = tokenPath(slug);
  if (!fs.existsSync(file)) {
    throw new YouTubeApiError(`Canal do YouTube de "${slug}" ainda não autorizado. Rode: node src/cli.js auth-channel ${slug}`);
  }
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function openBrowser(url) {
  try {
    if (process.platform === "win32") spawn("cmd", ["/c", "start", "", url], { detached: true, stdio: "ignore" }).unref();
    else if (process.platform === "darwin") spawn("open", [url], { detached: true, stdio: "ignore" }).unref();
    else spawn("xdg-open", [url], { detached: true, stdio: "ignore" }).unref();
  } catch { /* o usuário pode abrir o link manualmente */ }
}

/**
 * Monta o corpo de metadata do videos.insert (função pura, sem rede).
 * - publishAt (ISO-8601 UTC, ex.: 2027-01-01T16:00:00Z): exige status.privacyStatus = "private" (regra da YouTube Data API v3).
 * - containsSyntheticMedia=true: declara conteúdo alterado/sintético (rótulo de IA).
 */
export function buildYouTubeVideoMetadata({ title, description = "", tags = [], privacy = "public", madeForKids = false, categoryId = "22", publishAt, containsSyntheticMedia = false } = {}) {
  if (!["public", "unlisted", "private"].includes(privacy)) throw new YouTubeApiError(`privacy inválido: ${privacy}`);
  const status = {
    privacyStatus: publishAt ? "private" : privacy,
    selfDeclaredMadeForKids: Boolean(madeForKids),
  };
  if (publishAt) status.publishAt = publishAt;
  if (containsSyntheticMedia === true) status.containsSyntheticMedia = true;
  return {
    snippet: { title, description, tags, categoryId },
    status,
  };
}

export class YouTubeClient {
  constructor({ fetchImpl, clientSecretsPath } = {}) {
    this.fetch = fetchImpl || globalThis.fetch;
    this.clientSecretsPath = clientSecretsPath;
    this._access = new Map(); // slug -> { token, expires_at }
  }

  /**
   * Fluxo OAuth Desktop (loopback) para autorizar o canal de um avatar.
   * Abre o navegador, recebe o código em http://127.0.0.1:<porta>/oauth2callback e salva o refresh token em tokens/<slug>.youtube.json.
   */
  async authChannel(slug, { port = 0, open = true, timeoutMs = 5 * 60 * 1000, log = console.log } = {}) {
    tokenPath(slug); // valida slug
    const { client_id, client_secret } = readClientSecrets(this.clientSecretsPath);
    const state = crypto.randomBytes(16).toString("hex");

    const server = http.createServer();
    await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
    const actualPort = server.address().port;
    const redirectUri = `http://127.0.0.1:${actualPort}/oauth2callback`;

    const authUrl = new URL("https://accounts.google.com/o/oauth2/v2/auth");
    authUrl.searchParams.set("client_id", client_id);
    authUrl.searchParams.set("redirect_uri", redirectUri);
    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set("scope", YT_SCOPES.join(" "));
    authUrl.searchParams.set("access_type", "offline");
    authUrl.searchParams.set("prompt", "consent select_account");
    authUrl.searchParams.set("state", state);

    log(`Abra este link e escolha o canal do YouTube de "${slug}":\n${authUrl.toString()}\n`);
    if (open) openBrowser(authUrl.toString());

    const code = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => { server.close(); reject(new YouTubeApiError("Tempo esgotado esperando a autorização do Google.")); }, timeoutMs);
      server.on("request", (req, res) => {
        const u = new URL(req.url, redirectUri);
        if (u.pathname !== "/oauth2callback") { res.writeHead(404).end(); return; }
        const err = u.searchParams.get("error");
        const gotState = u.searchParams.get("state");
        const gotCode = u.searchParams.get("code");
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        if (err || gotState !== state || !gotCode) {
          res.end("<h3>Autorização não concluída. Pode fechar esta aba.</h3>");
          clearTimeout(timer); server.close();
          reject(new YouTubeApiError(`Autorização recusada ou inválida: ${err || "state/code ausente"}`));
          return;
        }
        res.end("<h3>Canal autorizado. Pode fechar esta aba e voltar ao terminal.</h3>");
        clearTimeout(timer); server.close();
        resolve(gotCode);
      });
    });

    const tokRes = await this.fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ code, client_id, client_secret, redirect_uri: redirectUri, grant_type: "authorization_code" }),
    });
    const tok = await tokRes.json().catch(() => ({}));
    if (!tokRes.ok || !tok.access_token) {
      throw new YouTubeApiError(`Troca do código OAuth falhou: ${tok.error_description || tok.error || tokRes.status}`, { status: tokRes.status });
    }
    if (!tok.refresh_token) {
      throw new YouTubeApiError("O Google não devolveu refresh_token. Revogue o acesso do app em myaccount.google.com/permissions e autorize de novo.");
    }

    this._access.set(slug, { token: tok.access_token, expires_at: Date.now() + (tok.expires_in || 3600) * 1000 - 60000 });
    const channel = await this._myChannel(tok.access_token).catch(() => null);
    const file = saveToken(slug, {
      avatar: slug,
      refresh_token: tok.refresh_token,
      scope: tok.scope,
      channel_id: channel?.id ?? null,
      channel_title: channel?.snippet?.title ?? null,
      authorized_at: new Date().toISOString(),
    });
    return { avatar: slug, token_file: file, channel_id: channel?.id ?? null, channel_title: channel?.snippet?.title ?? null };
  }

  async _myChannel(accessToken) {
    const res = await this.fetch("https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true", {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw new YouTubeApiError(json?.error?.message || "channels.list falhou", { status: res.status });
    return json.items?.[0] || null;
  }

  async getAccessToken(slug) {
    const cached = this._access.get(slug);
    if (cached && cached.expires_at > Date.now()) return cached.token;
    const stored = loadToken(slug);
    const { client_id, client_secret } = readClientSecrets(this.clientSecretsPath);
    const res = await this.fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id, client_secret, refresh_token: stored.refresh_token, grant_type: "refresh_token" }),
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok || !json.access_token) {
      const hint = json.error === "invalid_grant"
        ? " (refresh token expirado/revogado — se o app OAuth estiver em modo \"Testing\", ele expira em 7 dias; autorize de novo ou publique o app)"
        : "";
      throw new YouTubeApiError(`Renovação do token do YouTube de "${slug}" falhou: ${json.error_description || json.error || res.status}${hint}`, { status: res.status });
    }
    this._access.set(slug, { token: json.access_token, expires_at: Date.now() + (json.expires_in || 3600) * 1000 - 60000 });
    return json.access_token;
  }

  async _api(slug, method, url, { body, headers = {}, step = url } = {}) {
    const token = await this.getAccessToken(slug);
    const res = await this.fetch(url, {
      method,
      headers: { Authorization: `Bearer ${token}`, ...(body !== undefined && !(body instanceof Uint8Array) && !Buffer.isBuffer(body) ? { "Content-Type": "application/json" } : {}), ...headers },
      body: body === undefined ? undefined : (typeof body === "string" || Buffer.isBuffer(body) || body instanceof Uint8Array ? body : JSON.stringify(body)),
    });
    return res;
  }

  async _json(res, step) {
    const text = await res.text();
    let json = {};
    try { json = text ? JSON.parse(text) : {}; } catch { json = { raw: text }; }
    if (!res.ok || json?.error) {
      throw new YouTubeApiError(`YouTube API (${step}) falhou [HTTP ${res.status}]: ${json?.error?.message || text || res.statusText}`, { status: res.status, step });
    }
    return json;
  }

  /**
   * Publica um Short (upload retomável: inicia sessão, depois envia o binário com PUT).
   */
  async publishYouTubeShort(slug, videoPath, title, description = "", tags = [], privacy = "public", { madeForKids = false, categoryId = "22", publishAt, containsSyntheticMedia = false } = {}) {
    if (!fs.existsSync(videoPath)) throw new YouTubeApiError(`Vídeo não encontrado: ${videoPath}`);
    const size = fs.statSync(videoPath).size;
    if (!["public", "unlisted", "private"].includes(privacy)) throw new YouTubeApiError(`privacy inválido: ${privacy}`);
    let finalTitle = (title || path.parse(videoPath).name).slice(0, 100);
    let finalDesc = description || "";
    const hasShorts = /#shorts\b/i.test(finalTitle) || /#shorts\b/i.test(finalDesc);
    if (!hasShorts) finalDesc = (finalDesc ? finalDesc + "\n\n" : "") + "#Shorts";
    const tagSet = [...new Set([...(tags || []), "Shorts"])];

    const metadata = buildYouTubeVideoMetadata({ title: finalTitle, description: finalDesc, tags: tagSet, privacy, madeForKids, categoryId, publishAt, containsSyntheticMedia });

    // 1) iniciar sessão retomável
    const init = await this._api(slug, "POST", "https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status", {
      body: metadata,
      headers: { "Content-Type": "application/json; charset=UTF-8", "X-Upload-Content-Length": String(size), "X-Upload-Content-Type": "video/mp4" },
      step: "videos.insert init",
    });
    if (!init.ok) await this._json(init, "videos.insert init");
    const uploadUrl = init.headers.get("location");
    if (!uploadUrl) throw new YouTubeApiError("YouTube não devolveu a URL de upload retomável.", { step: "videos.insert init" });

    // 2) enviar bytes (com retomada simples em caso de 308/5xx)
    const bytes = fs.readFileSync(videoPath);
    let offset = 0;
    for (let attempt = 0; attempt < 5; attempt++) {
      const token = await this.getAccessToken(slug);
      const res = await this.fetch(uploadUrl, {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "video/mp4",
          "Content-Length": String(size - offset),
          ...(offset > 0 ? { "Content-Range": `bytes ${offset}-${size - 1}/${size}` } : {}),
        },
        body: bytes.subarray(offset),
      });
      if (res.status === 200 || res.status === 201) {
        const json = await this._json(res, "videos.insert upload");
        return {
          platform: "youtube",
          avatar: slug,
          video_id: json.id,
          title: json.snippet?.title ?? finalTitle,
          privacy: json.status?.privacyStatus ?? metadata.status.privacyStatus,
          ...(publishAt ? { scheduled_publish_at: publishAt, publish_at: json.status?.publishAt ?? publishAt } : {}),
          contains_synthetic_media: containsSyntheticMedia === true,
          made_for_kids: Boolean(madeForKids),
          channel_id: json.snippet?.channelId ?? null,
          file: path.basename(videoPath),
          bytes: size,
          url: `https://www.youtube.com/shorts/${json.id}`,
        };
      }
      if (res.status === 308) {
        const range = res.headers.get("range");
        offset = range ? Number(range.split("-")[1]) + 1 : 0;
        continue;
      }
      if (res.status >= 500) { await new Promise((r) => setTimeout(r, 1000 * (attempt + 1))); continue; }
      await this._json(res, "videos.insert upload");
    }
    throw new YouTubeApiError("Upload do Short não foi concluído após várias tentativas.", { step: "videos.insert upload" });
  }

  /** Lista threads de comentários de um vídeo (Fase 3). */
  async listVideoComments(slug, videoId, { maxResults = 100 } = {}) {
    const url = new URL("https://www.googleapis.com/youtube/v3/commentThreads");
    url.searchParams.set("part", "snippet,replies");
    url.searchParams.set("videoId", videoId);
    url.searchParams.set("maxResults", String(Math.min(maxResults, 100)));
    url.searchParams.set("order", "time");
    url.searchParams.set("textFormat", "plainText");
    const json = await this._json(await this._api(slug, "GET", url.toString(), { step: "commentThreads.list" }), "commentThreads.list");
    return (json.items || []).map((t) => ({
      thread_id: t.id,
      comment_id: t.snippet?.topLevelComment?.id,
      author: t.snippet?.topLevelComment?.snippet?.authorDisplayName,
      author_channel_id: t.snippet?.topLevelComment?.snippet?.authorChannelId?.value,
      text: t.snippet?.topLevelComment?.snippet?.textDisplay,
      published_at: t.snippet?.topLevelComment?.snippet?.publishedAt,
      total_replies: t.snippet?.totalReplyCount ?? 0,
      replies: (t.replies?.comments || []).map((r) => ({ comment_id: r.id, author: r.snippet?.authorDisplayName, text: r.snippet?.textDisplay })),
    }));
  }

  /**
   * Todos os comentários recentes do canal em UMA chamada (commentThreads.list, 1 unidade de cota).
   * allThreadsRelatedToChannelId devolve threads de todos os vídeos do canal.
   */
  async listChannelCommentThreads(slug, channelId, { maxResults = 100 } = {}) {
    if (!channelId) throw new YouTubeApiError("channel_id não informado (configure youtube.channel_id em accounts.json).");
    const url = new URL("https://www.googleapis.com/youtube/v3/commentThreads");
    url.searchParams.set("part", "snippet,replies");
    url.searchParams.set("allThreadsRelatedToChannelId", String(channelId));
    url.searchParams.set("maxResults", String(Math.min(maxResults, 100)));
    url.searchParams.set("order", "time");
    url.searchParams.set("textFormat", "plainText");
    const json = await this._json(await this._api(slug, "GET", url.toString(), { step: "commentThreads.list (canal)" }), "commentThreads.list (canal)");
    return (json.items || []).map((t) => ({
      thread_id: t.id,
      video_id: t.snippet?.videoId || t.snippet?.topLevelComment?.snippet?.videoId || null,
      comment_id: t.snippet?.topLevelComment?.id,
      author: t.snippet?.topLevelComment?.snippet?.authorDisplayName,
      author_channel_id: t.snippet?.topLevelComment?.snippet?.authorChannelId?.value,
      text: t.snippet?.topLevelComment?.snippet?.textOriginal ?? t.snippet?.topLevelComment?.snippet?.textDisplay,
      published_at: t.snippet?.topLevelComment?.snippet?.publishedAt,
      total_replies: t.snippet?.totalReplyCount ?? 0,
      replies: (t.replies?.comments || []).map((r) => ({ comment_id: r.id, author: r.snippet?.authorDisplayName, author_channel_id: r.snippet?.authorChannelId?.value, text: r.snippet?.textDisplay })),
    }));
  }

  /** Responde um comentário de nível superior (comments.insert). */
  async replyYouTubeComment(slug, parentCommentId, text) {
    const res = await this._api(slug, "POST", "https://www.googleapis.com/youtube/v3/comments?part=snippet", {
      body: { snippet: { parentId: parentCommentId, textOriginal: text } },
      step: "comments.insert",
    });
    return this._json(res, "comments.insert");
  }

  /** Vídeos enviados recentemente pelo canal (útil para a Fase 3 varrer comentários). */
  async listMyRecentUploads(slug, { maxResults = 20 } = {}) {
    const ch = await this._json(await this._api(slug, "GET", "https://www.googleapis.com/youtube/v3/channels?part=contentDetails&mine=true", { step: "channels.list" }), "channels.list");
    const playlist = ch.items?.[0]?.contentDetails?.relatedPlaylists?.uploads;
    if (!playlist) return [];
    const url = `https://www.googleapis.com/youtube/v3/playlistItems?part=snippet&playlistId=${encodeURIComponent(playlist)}&maxResults=${Math.min(maxResults, 50)}`;
    const json = await this._json(await this._api(slug, "GET", url, { step: "playlistItems.list" }), "playlistItems.list");
    return (json.items || []).map((i) => ({ video_id: i.snippet?.resourceId?.videoId, title: i.snippet?.title, published_at: i.snippet?.publishedAt }));
  }
}
