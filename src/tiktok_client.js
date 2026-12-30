// Cliente do TikTok — Login Kit (OAuth 2.0) + Content Posting API v2.
// Token por avatar em tokens/<avatar>.tiktok.json, com refresh automático.
// Publicação: POST /v2/post/publish/video/init/ (FILE_UPLOAD em chunks via PUT, ou PULL_FROM_URL) + polling /v2/post/publish/status/fetch/.
//
// Limitação da API oficial: comentários e DMs do TikTok NÃO são expostos pela Content Posting API / Display API
// públicas (só por programas de parceiros aprovados, como a Research API). Por isso o worker não varre o TikTok.
import fs from "node:fs";
import {
  SocialApiError, hasNetworkToken, loadNetworkToken, saveNetworkToken, waitForOAuthCode, parseJsonResponse, sleep, mimeFor,
} from "./oauth_util.js";

export const TIKTOK_SCOPES = ["user.info.basic", "video.publish", "video.upload"];
export const TIKTOK_COMMENTS_DMS_NOTE = "TikTok: a API oficial pública não permite ler/responder comentários nem DMs (restrito a parceiros aprovados). Publicação funciona pela Content Posting API.";

const AUTH_URL = "https://www.tiktok.com/v2/auth/authorize/";
const TOKEN_URL = "https://open.tiktokapis.com/v2/oauth/token/";
const API = "https://open.tiktokapis.com";
const CHUNK = 10 * 1024 * 1024; // 10 MB
const MAX_SINGLE = 64 * 1024 * 1024; // até 64 MB em um único chunk

export class TikTokClient {
  constructor({ fetchImpl, clientKey, clientSecret, pollIntervalMs = 3000, pollAttempts = 40 } = {}) {
    this.fetch = fetchImpl || globalThis.fetch;
    this.clientKey = clientKey ?? process.env.TIKTOK_CLIENT_KEY ?? "";
    this.clientSecret = clientSecret ?? process.env.TIKTOK_CLIENT_SECRET ?? "";
    this.pollIntervalMs = pollIntervalMs;
    this.pollAttempts = pollAttempts;
  }

  _requireApp() {
    if (!this.clientKey || !this.clientSecret) throw new SocialApiError("TikTok: defina TIKTOK_CLIENT_KEY e TIKTOK_CLIENT_SECRET no .env.local.", { network: "tiktok" });
  }

  isAuthorized(slug) { return hasNetworkToken(slug, "tiktok"); }

  async _tokenRequest(params, step) {
    const res = await this.fetch(TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", "Cache-Control": "no-cache" },
      body: new URLSearchParams(params),
    });
    const { json } = await parseJsonResponse(res, step, "TikTok");
    if (!json.access_token) throw new SocialApiError(`TikTok (${step}) não devolveu access_token.`, { network: "tiktok" });
    return json;
  }

  /** OAuth local (loopback). redirectUri pode ser fixado por TIKTOK_REDIRECT_URI se o app exigir URI cadastrada exata. */
  async authTikTok(slug, { port = Number(process.env.TIKTOK_OAUTH_PORT || 0), open = true, timeoutMs, log = console.log } = {}) {
    this._requireApp();
    const fixed = process.env.TIKTOK_REDIRECT_URI;
    let usedRedirect;
    const { code } = await waitForOAuthCode({
      port: fixed && new URL(fixed).port ? Number(new URL(fixed).port) : port,
      callbackPath: fixed ? new URL(fixed).pathname : "/callback",
      open, timeoutMs, log, label: `o TikTok de "${slug}"`,
      buildUrl: (redirectUri, state) => {
        usedRedirect = fixed || redirectUri;
        const u = new URL(AUTH_URL);
        u.searchParams.set("client_key", this.clientKey);
        u.searchParams.set("scope", TIKTOK_SCOPES.join(","));
        u.searchParams.set("response_type", "code");
        u.searchParams.set("redirect_uri", usedRedirect);
        u.searchParams.set("state", state);
        return u.toString();
      },
    });
    const redirectUri = usedRedirect;
    const tok = await this._tokenRequest({ client_key: this.clientKey, client_secret: this.clientSecret, code, grant_type: "authorization_code", redirect_uri: redirectUri }, "oauth token");
    const file = saveNetworkToken(slug, "tiktok", {
      avatar: slug,
      access_token: tok.access_token,
      refresh_token: tok.refresh_token ?? null,
      open_id: tok.open_id ?? null,
      scope: tok.scope ?? null,
      expires_at: Date.now() + (tok.expires_in || 86400) * 1000 - 60000,
      refresh_expires_at: tok.refresh_expires_in ? Date.now() + tok.refresh_expires_in * 1000 : null,
      authorized_at: new Date().toISOString(),
    });
    return { avatar: slug, token_file: file, open_id: tok.open_id ?? null, scope: tok.scope ?? null };
  }

  async getAccessToken(slug) {
    const stored = loadNetworkToken(slug, "tiktok", "auth-tiktok");
    if (stored.access_token && stored.expires_at && stored.expires_at > Date.now()) return stored.access_token;
    if (!stored.refresh_token) {
      if (stored.access_token) return stored.access_token;
      throw new SocialApiError(`TikTok de "${slug}" sem refresh_token. Rode: node src/cli.js auth-tiktok ${slug}`, { network: "tiktok" });
    }
    this._requireApp();
    const tok = await this._tokenRequest({ client_key: this.clientKey, client_secret: this.clientSecret, grant_type: "refresh_token", refresh_token: stored.refresh_token }, "refresh token");
    saveNetworkToken(slug, "tiktok", {
      ...stored,
      access_token: tok.access_token,
      refresh_token: tok.refresh_token || stored.refresh_token,
      expires_at: Date.now() + (tok.expires_in || 86400) * 1000 - 60000,
      refreshed_at: new Date().toISOString(),
    });
    return tok.access_token;
  }

  async _api(slug, pathname, body, step) {
    const token = await this.getAccessToken(slug);
    const res = await this.fetch(API + pathname, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json; charset=UTF-8" },
      body: JSON.stringify(body ?? {}),
    });
    const { json } = await parseJsonResponse(res, step, "TikTok");
    return json;
  }

  /** Informações do criador (privacy options disponíveis etc.). */
  async queryCreatorInfo(slug) {
    return this._api(slug, "/v2/post/publish/creator_info/query/", {}, "creator_info");
  }

  /**
   * Publica um vídeo. source: arquivo local (FILE_UPLOAD) ou videoUrl (PULL_FROM_URL).
   * privacy: PUBLIC_TO_EVERYONE | MUTUAL_FOLLOW_FRIENDS | FOLLOWER_OF_CREATOR | SELF_ONLY
   */
  async publishVideo(slug, { videoPath, videoUrl, title = "", privacy = process.env.TIKTOK_PRIVACY_LEVEL || "SELF_ONLY", disableComment = false, disableDuet = false, disableStitch = false, coverTimestampMs } = {}) {
    const postInfo = { title: String(title || "").slice(0, 2200), privacy_level: privacy, disable_comment: disableComment, disable_duet: disableDuet, disable_stitch: disableStitch };
    if (coverTimestampMs !== undefined) postInfo.video_cover_timestamp_ms = coverTimestampMs;

    let init;
    let size = 0;
    if (videoUrl) {
      init = await this._api(slug, "/v2/post/publish/video/init/", { post_info: postInfo, source_info: { source: "PULL_FROM_URL", video_url: videoUrl } }, "publish init");
    } else {
      if (!videoPath || !fs.existsSync(videoPath)) throw new SocialApiError(`Vídeo não encontrado: ${videoPath}`, { network: "tiktok" });
      size = fs.statSync(videoPath).size;
      if (size <= 0) throw new SocialApiError(`Vídeo vazio: ${videoPath}`, { network: "tiktok" });
      const chunkSize = size <= MAX_SINGLE ? size : CHUNK;
      const totalChunks = size <= MAX_SINGLE ? 1 : Math.floor(size / CHUNK); // o último chunk absorve o resto (< 2x chunk)
      init = await this._api(slug, "/v2/post/publish/video/init/", {
        post_info: postInfo,
        source_info: { source: "FILE_UPLOAD", video_size: size, chunk_size: chunkSize, total_chunk_count: totalChunks },
      }, "publish init");
      const uploadUrl = init.data?.upload_url;
      if (!uploadUrl) throw new SocialApiError("TikTok não devolveu upload_url.", { network: "tiktok", step: "publish init" });
      const bytes = fs.readFileSync(videoPath);
      for (let i = 0; i < totalChunks; i++) {
        const start = i * chunkSize;
        const end = i === totalChunks - 1 ? size : start + chunkSize; // exclusivo
        const part = bytes.subarray(start, end);
        const res = await this.fetch(uploadUrl, {
          method: "PUT",
          headers: { "Content-Type": mimeFor(videoPath) === "application/octet-stream" ? "video/mp4" : mimeFor(videoPath), "Content-Length": String(part.length), "Content-Range": `bytes ${start}-${end - 1}/${size}` },
          body: part,
        });
        if (!res.ok) throw new SocialApiError(`TikTok: upload do chunk ${i + 1}/${totalChunks} falhou [HTTP ${res.status}]`, { status: res.status, network: "tiktok", step: "upload" });
      }
    }
    const publishId = init.data?.publish_id;
    if (!publishId) throw new SocialApiError("TikTok não devolveu publish_id.", { network: "tiktok", step: "publish init" });
    const status = await this.waitForPublish(slug, publishId);
    return {
      platform: "tiktok",
      publish_id: publishId,
      status: status.status,
      post_ids: status.publicaly_available_post_id || status.publicly_available_post_id || [],
      privacy,
      bytes: size || undefined,
      source: videoUrl ? "PULL_FROM_URL" : "FILE_UPLOAD",
      note: privacy === "SELF_ONLY" ? "Apps ainda não auditados pelo TikTok só publicam como SELF_ONLY (privado)." : undefined,
    };
  }

  async fetchStatus(slug, publishId) {
    const json = await this._api(slug, "/v2/post/publish/status/fetch/", { publish_id: publishId }, "status fetch");
    return json.data || {};
  }

  async waitForPublish(slug, publishId) {
    let last = {};
    for (let i = 0; i < this.pollAttempts; i++) {
      last = await this.fetchStatus(slug, publishId);
      if (last.status === "PUBLISH_COMPLETE") return last;
      if (last.status === "FAILED") throw new SocialApiError(`TikTok: publicação falhou: ${last.fail_reason || "motivo não informado"}`, { network: "tiktok", step: "status fetch" });
      if (this.pollIntervalMs > 0) await sleep(this.pollIntervalMs);
    }
    return { ...last, status: last.status || "PROCESSING", pending: true };
  }
}
