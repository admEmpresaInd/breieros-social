// Cliente do Instagram (conta profissional vinculada a uma Página do Facebook) via Meta Graph API.
// Publicação: Reels, imagem no feed e carrossel (container -> polling status_code -> media_publish).
// Comentários (/{media-id}/comments, /{comment-id}/replies) e DMs (/{ig-user-id}/conversations, /{ig-user-id}/messages).
// A mídia precisa estar em URL pública (image_url / video_url), exigência da API.
import { graphVersion } from "./config.js";
import { redact } from "./env.js";
import { MetaApiError } from "./meta_client.js";
import { sleep } from "./oauth_util.js";

export class InstagramClient {
  /**
   * @param {object} opts
   * @param {import("./meta_client.js").MetaClient} [opts.meta] cliente Meta (para obter o Page Access Token)
   * @param {string} [opts.pageId] Página vinculada à conta do Instagram
   * @param {string} [opts.accessToken] token direto (opcional; senão usa o Page Token da Página)
   */
  constructor({ meta, pageId, accessToken, fetchImpl, version, pollIntervalMs = 3000, pollAttempts = 40 } = {}) {
    this.meta = meta;
    this.pageId = pageId ? String(pageId) : null;
    this.accessToken = accessToken || null;
    this.fetch = fetchImpl || meta?.fetch || globalThis.fetch;
    this.version = version || graphVersion();
    this.base = `https://graph.facebook.com/${this.version}`;
    this.pollIntervalMs = pollIntervalMs;
    this.pollAttempts = pollAttempts;
  }

  async token() {
    if (this.accessToken) return this.accessToken;
    if (this.meta && this.pageId) return this.meta.getPageToken(this.pageId);
    if (process.env.META_SYSTEM_USER_TOKEN) return process.env.META_SYSTEM_USER_TOKEN;
    throw new MetaApiError("Instagram: sem token (configure META_SYSTEM_USER_TOKEN e facebook.page_id da Página vinculada).");
  }

  async graph(method, pathname, { params = {}, body, step = pathname } = {}) {
    const url = new URL(this.base + (pathname.startsWith("/") ? pathname : "/" + pathname));
    for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
    const headers = { Authorization: `Bearer ${await this.token()}` };
    let payload;
    if (body !== undefined) { headers["Content-Type"] = "application/json"; payload = JSON.stringify(body); }
    const res = await this.fetch(url, { method, headers, body: payload });
    const text = await res.text();
    let json;
    try { json = text ? JSON.parse(text) : {}; } catch { json = { raw: text }; }
    if (!res.ok || json?.error) {
      const e = json?.error || {};
      throw new MetaApiError(`Instagram API (${step}) falhou [HTTP ${res.status}]: ${e.message || text || res.statusText}`, { status: res.status, code: e.code, subcode: e.error_subcode, step });
    }
    return json;
  }

  /** Descobre o ig_user_id a partir da Página vinculada. */
  async resolveIgUserId(pageId = this.pageId) {
    if (!pageId) throw new MetaApiError("Instagram: informe a Página vinculada para descobrir o ig_user_id.");
    const json = await this.graph("GET", `/${pageId}`, { params: { fields: "instagram_business_account" }, step: "instagram_business_account" });
    return json.instagram_business_account?.id ? String(json.instagram_business_account.id) : null;
  }

  async createContainer(igUserId, params) {
    const json = await this.graph("POST", `/${igUserId}/media`, { params, step: "ig media container" });
    if (!json.id) throw new MetaApiError("Instagram não devolveu o id do container.", { step: "ig media container" });
    return String(json.id);
  }

  async containerStatus(containerId) {
    const json = await this.graph("GET", `/${containerId}`, { params: { fields: "status_code,status" }, step: "ig container status" });
    return json;
  }

  /** Espera status_code=FINISHED (vídeos demoram). Imagens costumam ficar FINISHED de imediato. */
  async waitFinished(containerId, { allowPublished = true } = {}) {
    let last = null;
    for (let i = 0; i < this.pollAttempts; i++) {
      last = await this.containerStatus(containerId);
      const s = last.status_code;
      if (s === "FINISHED" || (allowPublished && s === "PUBLISHED")) return last;
      if (s === "ERROR" || s === "EXPIRED") throw new MetaApiError(`Instagram: container ${containerId} terminou com status ${s}: ${last.status || ""}`, { step: "ig container status" });
      if (this.pollIntervalMs > 0) await sleep(this.pollIntervalMs);
    }
    throw new MetaApiError(`Instagram: container ${containerId} não ficou FINISHED a tempo (último status: ${last?.status_code || "?"}).`, { step: "ig container status" });
  }

  async publishContainer(igUserId, containerId) {
    const json = await this.graph("POST", `/${igUserId}/media_publish`, { params: { creation_id: containerId }, step: "ig media_publish" });
    if (!json.id) throw new MetaApiError("Instagram não devolveu o id da mídia publicada.", { step: "ig media_publish" });
    return String(json.id);
  }

  async permalink(mediaId) {
    try {
      const json = await this.graph("GET", `/${mediaId}`, { params: { fields: "permalink" }, step: "ig permalink" });
      return json.permalink || null;
    } catch { return null; }
  }

  async _publish(igUserId, containerId, kind) {
    await this.waitFinished(containerId);
    const mediaId = await this.publishContainer(igUserId, containerId);
    return { platform: "instagram", ig_user_id: String(igUserId), kind, container_id: containerId, media_id: mediaId, url: await this.permalink(mediaId) };
  }

  _requireIg(igUserId) {
    if (!igUserId) throw new MetaApiError("instagram.ig_user_id não configurado em accounts.json.");
  }

  /** Reel: media_type=REELS + video_url. */
  async publishReel(igUserId, videoUrl, caption = "", { coverUrl, shareToFeed = true } = {}) {
    this._requireIg(igUserId);
    if (!videoUrl) throw new MetaApiError("Instagram Reels exige --media-url (URL pública do vídeo).");
    const id = await this.createContainer(igUserId, { media_type: "REELS", video_url: videoUrl, caption, cover_url: coverUrl, share_to_feed: shareToFeed ? "true" : "false" });
    return this._publish(igUserId, id, "reel");
  }

  /** Imagem no feed: image_url. */
  async publishImage(igUserId, imageUrl, caption = "") {
    this._requireIg(igUserId);
    if (!imageUrl) throw new MetaApiError("Instagram feed exige --media-url (URL pública da imagem).");
    const id = await this.createContainer(igUserId, { image_url: imageUrl, caption });
    return this._publish(igUserId, id, "image");
  }

  /** Vídeo comum no feed (media_type=VIDEO) — mantido por compatibilidade; Reels é o padrão para vídeo. */
  async publishVideo(igUserId, videoUrl, caption = "") {
    this._requireIg(igUserId);
    if (!videoUrl) throw new MetaApiError("Instagram vídeo exige --media-url (URL pública do vídeo).");
    const id = await this.createContainer(igUserId, { media_type: "VIDEO", video_url: videoUrl, caption });
    return this._publish(igUserId, id, "video");
  }

  /** Carrossel: 2 a 10 itens (URLs de imagem, ou { url, type: "image"|"video" }). */
  async publishCarousel(igUserId, items, caption = "") {
    this._requireIg(igUserId);
    const list = (items || []).map((it) => (typeof it === "string" ? { url: it } : it)).filter((it) => it && it.url);
    if (list.length < 2 || list.length > 10) throw new MetaApiError(`Carrossel do Instagram precisa de 2 a 10 itens (recebido: ${list.length}).`);
    const children = [];
    for (const it of list) {
      const video = it.type === "video" || /\.(mp4|mov)(\?|$)/i.test(it.url);
      const cid = await this.createContainer(igUserId, video ? { media_type: "VIDEO", video_url: it.url, is_carousel_item: "true" } : { image_url: it.url, is_carousel_item: "true" });
      if (video) await this.waitFinished(cid);
      children.push(cid);
    }
    const parent = await this.createContainer(igUserId, { media_type: "CAROUSEL", children: children.join(","), caption });
    const r = await this._publish(igUserId, parent, "carousel");
    return { ...r, children };
  }

  // ---------- comentários ----------

  async listRecentMedia(igUserId, { limit = 10 } = {}) {
    const json = await this.graph("GET", `/${igUserId}/media`, { params: { fields: "id,caption,permalink,timestamp,comments_count", limit }, step: "ig media list" });
    return json.data || [];
  }

  async listMediaComments(mediaId, { limit = 50 } = {}) {
    const json = await this.graph("GET", `/${mediaId}/comments`, {
      params: { fields: "id,text,username,timestamp,from,replies.limit(20){id,text,username,from,timestamp}", limit },
      step: "ig comments",
    });
    return json.data || [];
  }

  /** Responde um comentário: POST /{comment-id}/replies. */
  async replyComment(commentId, message) {
    return this.graph("POST", `/${commentId}/replies`, { body: { message }, step: "ig reply comment" });
  }

  // ---------- DMs ----------

  async listConversations(igUserId, { limit = 10 } = {}) {
    const json = await this.graph("GET", `/${igUserId}/conversations`, {
      params: { platform: "instagram", fields: "id,updated_time,participants,messages.limit(5){id,message,from,created_time}", limit },
      step: "ig conversations",
    });
    return json.data || [];
  }

  /** Envia DM: POST /{ig-user-id}/messages (janela de 24h da Meta). */
  async sendDm(igUserId, recipientId, text) {
    return this.graph("POST", `/${igUserId}/messages`, { body: { recipient: { id: String(recipientId) }, message: { text } }, step: "ig send dm" });
  }
}

export { redact as _redactInstagram };
