// Cliente da Meta Graph API (Facebook Páginas / Reels / comentários / Messenger).
// Usa o System User Token e troca por Page Access Tokens via GET /me/accounts (cache em memória).
import fs from "node:fs";
import path from "node:path";
import { graphVersion } from "./config.js";
import { redact } from "./env.js";

export class MetaApiError extends Error {
  constructor(message, { status, code, subcode, step } = {}) {
    super(redact(message));
    this.name = "MetaApiError";
    this.status = status;
    this.code = code;
    this.subcode = subcode;
    this.step = step;
  }
}

/**
 * Monta os parâmetros do passo finish de POST /{page_id}/video_reels (função pura, sem rede).
 * - scheduledPublishTime (unix em segundos) => video_state=SCHEDULED + scheduled_publish_time
 * - aiGenerated=true => is_ai_generated=true (parâmetro oficial da Meta para Reels, fase finish)
 */
export function buildFacebookReelFinishParams({ videoId, description, title, videoState = "PUBLISHED", scheduledPublishTime, aiGenerated = false } = {}) {
  const scheduled = scheduledPublishTime !== undefined && scheduledPublishTime !== null && scheduledPublishTime !== "";
  const params = {
    upload_phase: "finish",
    video_id: videoId,
    video_state: scheduled ? "SCHEDULED" : videoState,
    scheduled_publish_time: scheduled ? Number(scheduledPublishTime) : undefined,
    description,
    title,
  };
  if (aiGenerated === true) params.is_ai_generated = true;
  return params;
}

export class MetaClient {
  /**
   * @param {object} opts
   * @param {string} [opts.systemUserToken] padrão: process.env.META_SYSTEM_USER_TOKEN
   * @param {string} [opts.version] padrão: v21.0
   * @param {typeof fetch} [opts.fetchImpl] injetável para testes
   */
  constructor({ systemUserToken, version, fetchImpl } = {}) {
    this.systemUserToken = systemUserToken ?? process.env.META_SYSTEM_USER_TOKEN ?? "";
    this.version = version || graphVersion();
    this.fetch = fetchImpl || globalThis.fetch;
    this.graphBase = `https://graph.facebook.com/${this.version}`;
    this.ruploadBase = `https://rupload.facebook.com/video-upload/${this.version}`;
    /** @type {Map<string, {id:string,name:string,access_token:string,instagram_business_account?:object}>|null} */
    this._pages = null;
  }

  hasToken() {
    return Boolean(this.systemUserToken);
  }

  _requireToken() {
    if (!this.systemUserToken) {
      throw new MetaApiError("META_SYSTEM_USER_TOKEN não configurado (defina em .env.local ou no ambiente).");
    }
  }

  async _parse(res, step) {
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : {}; } catch { json = { raw: text }; }
    if (!res.ok || json?.error) {
      const e = json?.error || {};
      const msg = e.message || json?.debug_info?.message || text || res.statusText;
      throw new MetaApiError(`Meta API (${step}) falhou [HTTP ${res.status}]: ${msg}`, {
        status: res.status, code: e.code, subcode: e.error_subcode, step,
      });
    }
    return json;
  }

  async graph(method, pathname, { params = {}, token, body, step = pathname } = {}) {
    const url = new URL(this.graphBase + (pathname.startsWith("/") ? pathname : "/" + pathname));
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
    }
    const headers = { Authorization: `Bearer ${token || this.systemUserToken}` };
    let payload;
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
      payload = JSON.stringify(body);
    }
    const res = await this.fetch(url, { method, headers, body: payload });
    return this._parse(res, step);
  }

  /** Lista as Páginas acessíveis ao System User, com Page Access Token de cada uma. */
  async listPages({ refresh = false } = {}) {
    if (this._pages && !refresh) return [...this._pages.values()];
    this._requireToken();
    const pages = new Map();
    let after;
    for (let i = 0; i < 20; i++) {
      const json = await this.graph("GET", "/me/accounts", {
        params: { fields: "id,name,access_token,instagram_business_account", limit: 100, after },
        step: "me/accounts",
      });
      for (const p of json.data || []) pages.set(String(p.id), p);
      after = json.paging?.cursors?.after;
      if (!json.paging?.next || !after) break;
    }
    this._pages = pages;
    return [...pages.values()];
  }

  /** Page Access Token da Página (cache). Fallback: GET /{page_id}?fields=access_token. */
  async getPageToken(pageId) {
    this._requireToken();
    const id = String(pageId);
    if (!this._pages) await this.listPages();
    const cached = this._pages.get(id);
    if (cached?.access_token) return cached.access_token;
    const json = await this.graph("GET", `/${id}`, { params: { fields: "id,name,access_token" }, step: "page access_token" });
    if (!json.access_token) throw new MetaApiError(`Sem Page Access Token para a Página ${id}. Verifique se o System User tem acesso a ela.`);
    this._pages.set(id, { id, name: json.name, access_token: json.access_token });
    return json.access_token;
  }

  /**
   * Publica um Reel na Página pelo fluxo oficial de upload retomável em 3 passos:
   * 1) POST /{page_id}/video_reels upload_phase=start
   * 2) POST rupload.facebook.com/video-upload/{ver}/{video_id} (binário)
   * 3) POST /{page_id}/video_reels upload_phase=finish & video_state=PUBLISHED
   */
  async publishFacebookReel(pageId, videoPath, description = "", { title, videoState = "PUBLISHED", scheduledPublishTime, aiGenerated = false } = {}) {
    if (!pageId) throw new MetaApiError("page_id não informado (configure facebook.page_id em accounts.json).");
    if (!fs.existsSync(videoPath)) throw new MetaApiError(`Vídeo não encontrado: ${videoPath}`);
    const size = fs.statSync(videoPath).size;
    if (size <= 0) throw new MetaApiError(`Vídeo vazio: ${videoPath}`);
    const pageToken = await this.getPageToken(pageId);

    // 1) start
    const start = await this.graph("POST", `/${pageId}/video_reels`, {
      params: { upload_phase: "start" }, token: pageToken, step: "reels start",
    });
    const videoId = start.video_id;
    if (!videoId) throw new MetaApiError("A Meta não devolveu video_id no passo start.", { step: "reels start" });
    const uploadUrl = start.upload_url || `${this.ruploadBase}/${videoId}`;

    // 2) upload binário
    const bytes = fs.readFileSync(videoPath);
    const upRes = await this.fetch(uploadUrl, {
      method: "POST",
      headers: {
        Authorization: `OAuth ${pageToken}`,
        offset: "0",
        file_size: String(size),
        "Content-Type": "application/octet-stream",
      },
      body: bytes,
    });
    const up = await this._parse(upRes, "reels upload");
    if (up && up.success === false) throw new MetaApiError("Upload do Reel recusado pela Meta.", { step: "reels upload" });

    // 3) finish
    const finishParams = buildFacebookReelFinishParams({ videoId, description, title, videoState, scheduledPublishTime, aiGenerated });
    const finish = await this.graph("POST", `/${pageId}/video_reels`, {
      params: finishParams,
      token: pageToken,
      step: "reels finish",
    });
    return {
      platform: "facebook",
      page_id: String(pageId),
      video_id: String(videoId),
      success: finish.success !== false,
      state: scheduledPublishTime ? "SCHEDULED" : videoState,
      ...(scheduledPublishTime ? { scheduled_publish_time: Number(scheduledPublishTime) } : {}),
      ai_generated: aiGenerated === true,
      file: path.basename(videoPath),
      bytes: size,
      url: `https://www.facebook.com/reel/${videoId}`,
    };
  }

  /** Status de processamento de um vídeo/Reel. */
  async getVideoStatus(pageId, videoId) {
    const pageToken = await this.getPageToken(pageId);
    return this.graph("GET", `/${videoId}`, { params: { fields: "status,permalink_url" }, token: pageToken, step: "video status" });
  }

  // ---------- Fase 3: comentários ----------

  /** Lista posts/reels recentes da Página com seus comentários. since: ISO ou unix (segundos). */
  async listPageComments(pageId, since, { limit = 25, commentsPerPost = 100 } = {}) {
    const pageToken = await this.getPageToken(pageId);
    const sinceParam = since ? (typeof since === "number" ? since : Math.floor(new Date(since).getTime() / 1000)) : undefined;
    const json = await this.graph("GET", `/${pageId}/feed`, {
      params: {
        fields: `id,permalink_url,created_time,comments.limit(${commentsPerPost}){id,message,from,created_time,parent{id},comment_count}`,
        limit,
        since: sinceParam,
      },
      token: pageToken,
      step: "page feed comments",
    });
    const out = [];
    for (const post of json.data || []) {
      for (const c of post.comments?.data || []) {
        out.push({ ...c, post_id: post.id, post_permalink: post.permalink_url });
      }
    }
    return out;
  }

  /** Comentários de um vídeo/Reel específico. */
  async listVideoComments(pageId, videoId, { limit = 100 } = {}) {
    const pageToken = await this.getPageToken(pageId);
    const json = await this.graph("GET", `/${videoId}/comments`, {
      params: { fields: "id,message,from,created_time,parent{id},comment_count", limit, filter: "toplevel" },
      token: pageToken,
      step: "video comments",
    });
    return json.data || [];
  }

  /** Responde um comentário (POST /{comment_id}/comments). */
  async replyComment(pageId, commentId, message) {
    const pageToken = await this.getPageToken(pageId);
    return this.graph("POST", `/${commentId}/comments`, { body: { message }, token: pageToken, step: "reply comment" });
  }

  // ---------- Fase 3: DMs (Messenger da Página) ----------

  async listPageConversations(pageId, { limit = 25 } = {}) {
    const pageToken = await this.getPageToken(pageId);
    const json = await this.graph("GET", `/${pageId}/conversations`, {
      params: { platform: "messenger", fields: "id,updated_time,participants,messages.limit(5){id,message,from,created_time}", limit },
      token: pageToken,
      step: "page conversations",
    });
    return json.data || [];
  }

  /** Envia DM pela Página. Dentro da janela de 24h: messaging_type RESPONSE. */
  async sendPageDm(pageId, recipientPsid, message, { messagingType = "RESPONSE", tag } = {}) {
    const pageToken = await this.getPageToken(pageId);
    return this.graph("POST", `/${pageId}/messages`, {
      body: { recipient: { id: String(recipientPsid) }, messaging_type: messagingType, tag, message: { text: message } },
      token: pageToken,
      step: "send dm",
    });
  }

  /** Resposta privada a um comentário (DM aberto a partir do comentário). */
  async privateReplyToComment(pageId, commentId, message) {
    const pageToken = await this.getPageToken(pageId);
    return this.graph("POST", `/${pageId}/messages`, {
      body: { recipient: { comment_id: String(commentId) }, message: { text: message } },
      token: pageToken,
      step: "private reply",
    });
  }

  // ---------- Feed da Página: vídeo, foto e texto/link ----------

  async _multipart(pageId, edge, fields, filePath, step) {
    const pageToken = await this.getPageToken(pageId);
    const form = new FormData();
    for (const [k, v] of Object.entries(fields)) if (v !== undefined && v !== null) form.append(k, String(v));
    if (filePath) {
      if (!fs.existsSync(filePath)) throw new MetaApiError(`Arquivo não encontrado: ${filePath}`);
      form.append("source", new Blob([fs.readFileSync(filePath)]), path.basename(filePath));
    }
    const res = await this.fetch(`${this.graphBase}/${pageId}/${edge}`, { method: "POST", headers: { Authorization: `Bearer ${pageToken}` }, body: form });
    return this._parse(res, step);
  }

  /** Publica um vídeo no Feed da Página: POST /{page-id}/videos (upload multipart do arquivo local). */
  async publishFacebookFeedVideo(pageId, videoPath, description = "", { title, scheduledPublishTime } = {}) {
    if (!pageId) throw new MetaApiError("page_id não informado (configure facebook.page_id em accounts.json).");
    if (!videoPath || !fs.existsSync(videoPath)) throw new MetaApiError(`Vídeo não encontrado: ${videoPath}`);
    const json = await this._multipart(pageId, "videos", {
      description,
      title,
      published: scheduledPublishTime ? "false" : "true",
      scheduled_publish_time: scheduledPublishTime,
    }, videoPath, "feed video");
    return { platform: "facebook", kind: "feed_video", page_id: String(pageId), video_id: String(json.id), file: path.basename(videoPath), url: `https://www.facebook.com/${pageId}/videos/${json.id}` };
  }

  /** Publica uma foto no Feed: POST /{page-id}/photos (arquivo local ou URL pública). */
  async publishFacebookPhoto(pageId, { photoPath, photoUrl, caption = "", scheduledPublishTime } = {}) {
    if (!pageId) throw new MetaApiError("page_id não informado (configure facebook.page_id em accounts.json).");
    if (!photoPath && !photoUrl) throw new MetaApiError("Foto não informada (use --video <imagem> ou --media-url <url>).");
    let json;
    if (photoPath) {
      json = await this._multipart(pageId, "photos", { caption, published: scheduledPublishTime ? "false" : "true", scheduled_publish_time: scheduledPublishTime }, photoPath, "feed photo");
    } else {
      const pageToken = await this.getPageToken(pageId);
      json = await this.graph("POST", `/${pageId}/photos`, { params: { url: photoUrl, caption, published: scheduledPublishTime ? "false" : "true", scheduled_publish_time: scheduledPublishTime }, token: pageToken, step: "feed photo url" });
    }
    const id = json.post_id || json.id;
    return { platform: "facebook", kind: "photo", page_id: String(pageId), photo_id: String(json.id), post_id: json.post_id ? String(json.post_id) : null, url: `https://www.facebook.com/${id}` };
  }

  /** Publica texto (e link opcional) no Feed: POST /{page-id}/feed. */
  async publishFacebookFeedPost(pageId, message = "", { link, scheduledPublishTime } = {}) {
    if (!pageId) throw new MetaApiError("page_id não informado (configure facebook.page_id em accounts.json).");
    if (!message && !link) throw new MetaApiError("Post de texto precisa de --description/--title ou --link.");
    const pageToken = await this.getPageToken(pageId);
    const json = await this.graph("POST", `/${pageId}/feed`, {
      params: { message, link, published: scheduledPublishTime ? "false" : "true", scheduled_publish_time: scheduledPublishTime },
      token: pageToken, step: "feed post",
    });
    return { platform: "facebook", kind: "text", page_id: String(pageId), post_id: String(json.id), url: `https://www.facebook.com/${json.id}` };
  }
}
