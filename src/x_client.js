// Cliente do X (Twitter) — OAuth 2.0 com PKCE, API v2.
// Token por avatar em tokens/<avatar>.x.json, com refresh automático (escopo offline.access).
// Posts (/2/tweets), upload de mídia (/2/media/upload), menções (/2/users/:id/mentions),
// DMs (/2/dm_events, /2/dm_conversations/with/:participant_id/messages).
import fs from "node:fs";
import {
  SocialApiError, hasNetworkToken, loadNetworkToken, saveNetworkToken, waitForOAuthCode, parseJsonResponse, pkcePair, mimeFor, isVideoFile,
} from "./oauth_util.js";

export const X_SCOPES = ["tweet.read", "tweet.write", "users.read", "offline.access", "dm.read", "dm.write", "media.write"];
const AUTH_URL = "https://x.com/i/oauth2/authorize";
const TOKEN_URL = "https://api.x.com/2/oauth2/token";
const API = "https://api.x.com";
const CHUNK = 4 * 1024 * 1024;

export class XClient {
  constructor({ fetchImpl, clientId, clientSecret } = {}) {
    this.fetch = fetchImpl || globalThis.fetch;
    this.clientId = clientId ?? process.env.X_CLIENT_ID ?? "";
    this.clientSecret = clientSecret ?? process.env.X_CLIENT_SECRET ?? "";
  }

  _requireApp() {
    if (!this.clientId) throw new SocialApiError("X: defina X_CLIENT_ID no .env.local.", { network: "x" });
  }

  isAuthorized(slug) { return hasNetworkToken(slug, "x"); }

  async _tokenRequest(params, step) {
    const headers = { "Content-Type": "application/x-www-form-urlencoded" };
    if (this.clientSecret) headers.Authorization = "Basic " + Buffer.from(`${this.clientId}:${this.clientSecret}`).toString("base64");
    const res = await this.fetch(TOKEN_URL, { method: "POST", headers, body: new URLSearchParams({ ...params, client_id: this.clientId }) });
    const { json } = await parseJsonResponse(res, step, "X");
    if (!json.access_token) throw new SocialApiError(`X (${step}) não devolveu access_token.`, { network: "x" });
    return json;
  }

  async authX(slug, { port = Number(process.env.X_OAUTH_PORT || 0), open = true, timeoutMs, log = console.log } = {}) {
    this._requireApp();
    const { verifier, challenge } = pkcePair();
    let usedRedirect;
    const { code } = await waitForOAuthCode({
      port, callbackPath: "/callback", open, timeoutMs, log, label: `o X de "${slug}"`,
      buildUrl: (redirect, state) => {
        usedRedirect = process.env.X_REDIRECT_URI || redirect;
        const u = new URL(AUTH_URL);
        u.searchParams.set("response_type", "code");
        u.searchParams.set("client_id", this.clientId);
        u.searchParams.set("redirect_uri", usedRedirect);
        u.searchParams.set("scope", X_SCOPES.join(" "));
        u.searchParams.set("state", state);
        u.searchParams.set("code_challenge", challenge);
        u.searchParams.set("code_challenge_method", "S256");
        return u.toString();
      },
    });
    const tok = await this._tokenRequest({ grant_type: "authorization_code", code, redirect_uri: usedRedirect, code_verifier: verifier }, "oauth token");
    const me = await this._raw("GET", "/2/users/me", tok.access_token, undefined, "users/me").catch(() => null);
    const file = saveNetworkToken(slug, "x", {
      avatar: slug,
      access_token: tok.access_token,
      refresh_token: tok.refresh_token ?? null,
      expires_at: Date.now() + (tok.expires_in || 7200) * 1000 - 60000,
      scope: tok.scope ?? null,
      user_id: me?.data?.id ?? null,
      username: me?.data?.username ?? null,
      authorized_at: new Date().toISOString(),
    });
    return { avatar: slug, token_file: file, user_id: me?.data?.id ?? null, username: me?.data?.username ?? null };
  }

  async getAccessToken(slug) {
    const stored = loadNetworkToken(slug, "x", "auth-x");
    if (stored.access_token && (!stored.expires_at || stored.expires_at > Date.now())) return stored.access_token;
    if (!stored.refresh_token) throw new SocialApiError(`Token do X de "${slug}" expirou e não há refresh_token (peça o escopo offline.access). Rode: node src/cli.js auth-x ${slug}`, { network: "x" });
    this._requireApp();
    const tok = await this._tokenRequest({ grant_type: "refresh_token", refresh_token: stored.refresh_token }, "refresh token");
    saveNetworkToken(slug, "x", { ...stored, access_token: tok.access_token, refresh_token: tok.refresh_token || stored.refresh_token, expires_at: Date.now() + (tok.expires_in || 7200) * 1000 - 60000, refreshed_at: new Date().toISOString() });
    return tok.access_token;
  }

  async userId(slug, configured) {
    if (configured) return String(configured);
    const stored = loadNetworkToken(slug, "x", "auth-x");
    if (stored.user_id) return String(stored.user_id);
    const me = await this._api(slug, "GET", "/2/users/me", undefined, "users/me");
    return String(me.data.id);
  }

  async _raw(method, pathname, token, body, step, { form } = {}) {
    const headers = { Authorization: `Bearer ${token}` };
    let payload;
    if (form) payload = form;
    else if (body !== undefined) { headers["Content-Type"] = "application/json"; payload = JSON.stringify(body); }
    const res = await this.fetch(API + pathname, { method, headers, body: payload });
    const { json } = await parseJsonResponse(res, step, "X");
    if (Array.isArray(json?.errors) && json.errors.length && !json.data) {
      throw new SocialApiError(`X (${step}) falhou: ${json.errors.map((e) => e.detail || e.message || e.title).join("; ")}`, { status: res.status, step, network: "x" });
    }
    return json;
  }

  async _api(slug, method, pathname, body, step, opts) {
    return this._raw(method, pathname, await this.getAccessToken(slug), body, step, opts);
  }

  /** Upload de mídia. Imagens: upload simples; vídeos: INIT/APPEND/FINALIZE + STATUS. */
  async uploadMedia(slug, mediaPath) {
    if (!fs.existsSync(mediaPath)) throw new SocialApiError(`Mídia não encontrada: ${mediaPath}`, { network: "x" });
    const bytes = fs.readFileSync(mediaPath);
    const mime = mimeFor(mediaPath);
    if (!isVideoFile(mediaPath) && bytes.length <= 5 * 1024 * 1024) {
      const form = new FormData();
      form.append("media", new Blob([bytes], { type: mime }), "media");
      form.append("media_category", mime === "image/gif" ? "tweet_gif" : "tweet_image");
      const json = await this._api(slug, "POST", "/2/media/upload", undefined, "media upload", { form });
      const id = json.data?.id || json.media_id_string;
      if (!id) throw new SocialApiError("X não devolveu o id da mídia.", { network: "x" });
      return String(id);
    }
    const initForm = new FormData();
    initForm.append("command", "INIT");
    initForm.append("media_type", mime);
    initForm.append("total_bytes", String(bytes.length));
    initForm.append("media_category", isVideoFile(mediaPath) ? "tweet_video" : "tweet_image");
    const init = await this._api(slug, "POST", "/2/media/upload", undefined, "media INIT", { form: initForm });
    const id = String(init.data?.id || init.media_id_string || "");
    if (!id) throw new SocialApiError("X não devolveu o id da mídia (INIT).", { network: "x" });
    for (let i = 0, off = 0; off < bytes.length; i++, off += CHUNK) {
      const form = new FormData();
      form.append("command", "APPEND");
      form.append("media_id", id);
      form.append("segment_index", String(i));
      form.append("media", new Blob([bytes.subarray(off, Math.min(off + CHUNK, bytes.length))]), "chunk");
      await this._api(slug, "POST", "/2/media/upload", undefined, "media APPEND", { form });
    }
    const finForm = new FormData();
    finForm.append("command", "FINALIZE");
    finForm.append("media_id", id);
    const fin = await this._api(slug, "POST", "/2/media/upload", undefined, "media FINALIZE", { form: finForm });
    let info = fin.data?.processing_info || fin.processing_info;
    for (let i = 0; info && info.state !== "succeeded" && i < 30; i++) {
      if (info.state === "failed") throw new SocialApiError(`X: processamento da mídia falhou: ${info.error?.message || ""}`, { network: "x" });
      await new Promise((r) => setTimeout(r, Math.max(1, info.check_after_secs || 2) * 1000));
      const st = await this._api(slug, "GET", `/2/media/upload?command=STATUS&media_id=${encodeURIComponent(id)}`, undefined, "media STATUS");
      info = st.data?.processing_info || st.processing_info;
    }
    return id;
  }

  /** Publica um post (texto e/ou mídia). inReplyTo: id do post respondido. */
  async publishPost(slug, { text = "", mediaPath, mediaPaths, inReplyTo } = {}) {
    const body = {};
    if (text) body.text = text;
    const files = [...(mediaPaths || []), ...(mediaPath ? [mediaPath] : [])].slice(0, 4);
    if (files.length) {
      const ids = [];
      for (const f of files) ids.push(await this.uploadMedia(slug, f));
      body.media = { media_ids: ids };
    }
    if (!body.text && !body.media) throw new SocialApiError("X: post precisa de texto ou mídia.", { network: "x" });
    if (inReplyTo) body.reply = { in_reply_to_tweet_id: String(inReplyTo) };
    const json = await this._api(slug, "POST", "/2/tweets", body, "tweets create");
    const id = json.data?.id ? String(json.data.id) : null;
    return { platform: "x", post_id: id, text: json.data?.text ?? text, media_ids: body.media?.media_ids, url: id ? `https://x.com/i/status/${id}` : null };
  }

  // ---------- menções / respostas ----------

  async listMentions(slug, userId, { maxResults = 50, sinceId } = {}) {
    const id = await this.userId(slug, userId);
    const q = new URLSearchParams({ max_results: String(Math.max(5, Math.min(maxResults, 100))), "tweet.fields": "author_id,created_at,conversation_id,in_reply_to_user_id,referenced_tweets", expansions: "author_id", "user.fields": "username,name" });
    if (sinceId) q.set("since_id", String(sinceId));
    const json = await this._api(slug, "GET", `/2/users/${encodeURIComponent(id)}/mentions?${q}`, undefined, "mentions");
    const users = new Map((json.includes?.users || []).map((u) => [String(u.id), u]));
    return (json.data || []).map((t) => ({
      post_id: String(t.id),
      text: t.text || "",
      author_id: t.author_id ? String(t.author_id) : null,
      author: users.get(String(t.author_id))?.username || null,
      created_at: t.created_at || null,
      conversation_id: t.conversation_id || null,
    }));
  }

  async replyToPost(slug, postId, text) {
    return this.publishPost(slug, { text, inReplyTo: postId });
  }

  // ---------- DMs ----------

  async listDmEvents(slug, { maxResults = 50 } = {}) {
    const q = new URLSearchParams({ max_results: String(Math.max(1, Math.min(maxResults, 100))), "dm_event.fields": "id,text,sender_id,created_at,dm_conversation_id,event_type", event_types: "MessageCreate" });
    const json = await this._api(slug, "GET", `/2/dm_events?${q}`, undefined, "dm_events");
    return (json.data || []).map((e) => ({
      event_id: String(e.id),
      text: e.text || "",
      sender_id: e.sender_id ? String(e.sender_id) : null,
      conversation_id: e.dm_conversation_id || null,
      created_at: e.created_at || null,
    }));
  }

  async sendDm(slug, participantId, text) {
    return this._api(slug, "POST", `/2/dm_conversations/with/${encodeURIComponent(participantId)}/messages`, { text }, "dm send");
  }
}
