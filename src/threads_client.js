// Cliente do Threads — OAuth oficial da Threads API (graph.threads.net).
// Token por avatar em tokens/<avatar>.threads.json; troca por token de longa duração (60 dias) e renova com refresh.
// Publicação: texto, imagem, vídeo e carrossel (/{user}/threads -> status -> /{user}/threads_publish).
// Respostas: GET /{media-id}/replies; responder = criar container com reply_to_id + publicar.
import {
  SocialApiError, hasNetworkToken, loadNetworkToken, saveNetworkToken, waitForOAuthCode, parseJsonResponse, sleep,
} from "./oauth_util.js";

export const THREADS_SCOPES = ["threads_basic", "threads_content_publish", "threads_manage_replies", "threads_read_replies"];
const AUTH_URL = "https://threads.net/oauth/authorize";
const API = "https://graph.threads.net";
const DAY = 24 * 3600 * 1000;

export class ThreadsClient {
  constructor({ fetchImpl, appId, appSecret, pollIntervalMs = 3000, pollAttempts = 30 } = {}) {
    this.fetch = fetchImpl || globalThis.fetch;
    this.appId = appId ?? process.env.THREADS_APP_ID ?? "";
    this.appSecret = appSecret ?? process.env.THREADS_APP_SECRET ?? "";
    this.pollIntervalMs = pollIntervalMs;
    this.pollAttempts = pollAttempts;
  }

  _requireApp() {
    if (!this.appId || !this.appSecret) throw new SocialApiError("Threads: defina THREADS_APP_ID e THREADS_APP_SECRET no .env.local.", { network: "threads" });
  }

  isAuthorized(slug) { return hasNetworkToken(slug, "threads"); }

  async _get(url, step) {
    const res = await this.fetch(url, { method: "GET" });
    const { json } = await parseJsonResponse(res, step, "Threads");
    return json;
  }

  async exchangeLongLived(shortToken) {
    const u = new URL(API + "/access_token");
    u.searchParams.set("grant_type", "th_exchange_token");
    u.searchParams.set("client_secret", this.appSecret);
    u.searchParams.set("access_token", shortToken);
    return this._get(u, "long-lived token");
  }

  async refreshLongLived(longToken) {
    const u = new URL(API + "/refresh_access_token");
    u.searchParams.set("grant_type", "th_refresh_token");
    u.searchParams.set("access_token", longToken);
    return this._get(u, "refresh token");
  }

  async authThreads(slug, { port = Number(process.env.THREADS_OAUTH_PORT || 0), open = true, timeoutMs, log = console.log } = {}) {
    this._requireApp();
    let usedRedirect;
    const { code } = await waitForOAuthCode({
      port, callbackPath: "/callback", open, timeoutMs, log, label: `o Threads de "${slug}"`,
      buildUrl: (redirect, state) => {
        usedRedirect = process.env.THREADS_REDIRECT_URI || redirect;
        const u = new URL(AUTH_URL);
        u.searchParams.set("client_id", this.appId);
        u.searchParams.set("redirect_uri", usedRedirect);
        u.searchParams.set("scope", THREADS_SCOPES.join(","));
        u.searchParams.set("response_type", "code");
        u.searchParams.set("state", state);
        return u.toString();
      },
    });
    const res = await this.fetch(API + "/oauth/access_token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: this.appId, client_secret: this.appSecret, grant_type: "authorization_code", redirect_uri: usedRedirect, code }),
    });
    const { json: short } = await parseJsonResponse(res, "oauth token", "Threads");
    if (!short.access_token) throw new SocialApiError("Threads não devolveu access_token.", { network: "threads" });
    const long = await this.exchangeLongLived(short.access_token);
    const token = long.access_token || short.access_token;
    const me = await this._apiToken("GET", "/v1.0/me", token, { fields: "id,username" }, "me").catch(() => null);
    const file = saveNetworkToken(slug, "threads", {
      avatar: slug,
      access_token: token,
      long_lived: Boolean(long.access_token),
      expires_at: Date.now() + (long.expires_in || 3600) * 1000,
      user_id: short.user_id ? String(short.user_id) : (me?.id ? String(me.id) : null),
      username: me?.username ?? null,
      authorized_at: new Date().toISOString(),
    });
    return { avatar: slug, token_file: file, user_id: short.user_id ? String(short.user_id) : (me?.id ?? null), username: me?.username ?? null, long_lived: Boolean(long.access_token) };
  }

  async getAccessToken(slug) {
    const stored = loadNetworkToken(slug, "threads", "auth-threads");
    const exp = stored.expires_at || 0;
    if (!exp || exp - Date.now() > 7 * DAY) return stored.access_token;
    if (exp < Date.now()) throw new SocialApiError(`Token do Threads de "${slug}" expirou. Rode: node src/cli.js auth-threads ${slug}`, { network: "threads" });
    // Faltando menos de 7 dias: renova (a Threads só permite refresh de token com mais de 24h de vida).
    try {
      const r = await this.refreshLongLived(stored.access_token);
      if (r.access_token) {
        saveNetworkToken(slug, "threads", { ...stored, access_token: r.access_token, expires_at: Date.now() + (r.expires_in || 5184000) * 1000, refreshed_at: new Date().toISOString() });
        return r.access_token;
      }
    } catch { /* segue com o token atual enquanto válido */ }
    return stored.access_token;
  }

  userId(slug, configured) {
    if (configured) return String(configured);
    const stored = loadNetworkToken(slug, "threads", "auth-threads");
    if (stored.user_id) return String(stored.user_id);
    return "me";
  }

  async _apiToken(method, pathname, token, params = {}, step = pathname) {
    const url = new URL(API + pathname);
    for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
    const res = await this.fetch(url, { method, headers: { Authorization: `Bearer ${token}` } });
    const { json } = await parseJsonResponse(res, step, "Threads");
    return json;
  }

  async _api(slug, method, pathname, params, step) {
    return this._apiToken(method, pathname, await this.getAccessToken(slug), params, step);
  }

  async createContainer(slug, userId, params) {
    const json = await this._api(slug, "POST", `/v1.0/${userId}/threads`, params, "threads container");
    if (!json.id) throw new SocialApiError("Threads não devolveu o id do container.", { network: "threads" });
    return String(json.id);
  }

  async waitReady(slug, containerId) {
    let last = {};
    for (let i = 0; i < this.pollAttempts; i++) {
      last = await this._api(slug, "GET", `/v1.0/${containerId}`, { fields: "status,error_message" }, "threads status");
      if (!last.status || last.status === "FINISHED" || last.status === "PUBLISHED") return last;
      if (last.status === "ERROR" || last.status === "EXPIRED") throw new SocialApiError(`Threads: container ${containerId} com status ${last.status}: ${last.error_message || ""}`, { network: "threads" });
      if (this.pollIntervalMs > 0) await sleep(this.pollIntervalMs);
    }
    throw new SocialApiError(`Threads: container ${containerId} não ficou pronto a tempo (status ${last.status}).`, { network: "threads" });
  }

  async publishContainer(slug, userId, containerId) {
    const json = await this._api(slug, "POST", `/v1.0/${userId}/threads_publish`, { creation_id: containerId }, "threads_publish");
    if (!json.id) throw new SocialApiError("Threads não devolveu o id publicado.", { network: "threads" });
    return String(json.id);
  }

  async permalink(slug, mediaId) {
    try { return (await this._api(slug, "GET", `/v1.0/${mediaId}`, { fields: "permalink" }, "permalink")).permalink || null; } catch { return null; }
  }

  /**
   * Publica. type: text | image | video | carousel. mediaUrl / mediaUrls para imagem/vídeo/carrossel.
   */
  async publish(slug, { userId, type = "text", text = "", mediaUrl, mediaUrls, replyToId } = {}) {
    const uid = this.userId(slug, userId);
    let container;
    let kind = type === "photo" || type === "feed" ? "image" : type === "reel" ? "video" : type;
    if (kind === "carousel") {
      const items = (mediaUrls || []).map((it) => (typeof it === "string" ? { url: it } : it)).filter((it) => it?.url);
      if (items.length < 2 || items.length > 20) throw new SocialApiError(`Carrossel do Threads precisa de 2 a 20 itens (recebido: ${items.length}).`, { network: "threads" });
      const children = [];
      for (const it of items) {
        const video = it.type === "video" || /\.(mp4|mov)(\?|$)/i.test(it.url);
        const cid = await this.createContainer(slug, uid, video ? { media_type: "VIDEO", video_url: it.url, is_carousel_item: "true" } : { media_type: "IMAGE", image_url: it.url, is_carousel_item: "true" });
        if (video) await this.waitReady(slug, cid);
        children.push(cid);
      }
      container = await this.createContainer(slug, uid, { media_type: "CAROUSEL", children: children.join(","), text });
    } else if (kind === "image") {
      if (!mediaUrl) throw new SocialApiError("Threads: imagem exige --media-url (URL pública).", { network: "threads" });
      container = await this.createContainer(slug, uid, { media_type: "IMAGE", image_url: mediaUrl, text });
    } else if (kind === "video") {
      if (!mediaUrl) throw new SocialApiError("Threads: vídeo exige --media-url (URL pública).", { network: "threads" });
      container = await this.createContainer(slug, uid, { media_type: "VIDEO", video_url: mediaUrl, text });
    } else {
      kind = "text";
      if (!text) throw new SocialApiError("Threads: post de texto precisa de --description/--title.", { network: "threads" });
      container = await this.createContainer(slug, uid, { media_type: "TEXT", text, reply_to_id: replyToId });
    }
    if (kind !== "text" || mediaUrl) await this.waitReady(slug, container);
    const id = await this.publishContainer(slug, uid, container);
    return { platform: "threads", kind, threads_user_id: uid, container_id: container, media_id: id, url: await this.permalink(slug, id) };
  }

  // ---------- respostas ----------

  async listUserThreads(slug, userId, { limit = 10 } = {}) {
    const uid = this.userId(slug, userId);
    const json = await this._api(slug, "GET", `/v1.0/${uid}/threads`, { fields: "id,text,timestamp,permalink", limit }, "user threads");
    return json.data || [];
  }

  async listReplies(slug, mediaId) {
    const json = await this._api(slug, "GET", `/v1.0/${mediaId}/replies`, { fields: "id,text,username,timestamp,replied_to,is_reply_owned_by_me,hide_status" }, "replies");
    return json.data || [];
  }

  /** Responde a um post/resposta: container TEXT com reply_to_id, depois publica. */
  async replyToThread(slug, replyToId, text, { userId } = {}) {
    const uid = this.userId(slug, userId);
    const container = await this.createContainer(slug, uid, { media_type: "TEXT", text, reply_to_id: String(replyToId) });
    const id = await this.publishContainer(slug, uid, container);
    return { id };
  }
}
