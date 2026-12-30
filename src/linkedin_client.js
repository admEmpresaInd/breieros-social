// Cliente do LinkedIn — OAuth 2.0 (3-legged) + Posts API (/rest/posts), upload de imagem/vídeo
// (/rest/images|videos?action=initializeUpload) e comentários (/rest/socialActions/{urn}/comments).
// Token por avatar em tokens/<avatar>.linkedin.json (refresh automático quando o app tem refresh token).
import fs from "node:fs";
import {
  SocialApiError, hasNetworkToken, loadNetworkToken, saveNetworkToken, waitForOAuthCode, parseJsonResponse, mimeFor, isImageFile,
} from "./oauth_util.js";

export const LINKEDIN_SCOPES = ["openid", "profile", "w_member_social"];
const AUTH_URL = "https://www.linkedin.com/oauth/v2/authorization";
const TOKEN_URL = "https://www.linkedin.com/oauth/v2/accessToken";
const API = "https://api.linkedin.com";

export class LinkedInClient {
  constructor({ fetchImpl, clientId, clientSecret, version } = {}) {
    this.fetch = fetchImpl || globalThis.fetch;
    this.clientId = clientId ?? process.env.LINKEDIN_CLIENT_ID ?? "";
    this.clientSecret = clientSecret ?? process.env.LINKEDIN_CLIENT_SECRET ?? "";
    this.version = version || process.env.LINKEDIN_VERSION || "202411";
  }

  _requireApp() {
    if (!this.clientId || !this.clientSecret) throw new SocialApiError("LinkedIn: defina LINKEDIN_CLIENT_ID e LINKEDIN_CLIENT_SECRET no .env.local.", { network: "linkedin" });
  }

  isAuthorized(slug) { return hasNetworkToken(slug, "linkedin"); }

  async _tokenRequest(params, step) {
    const res = await this.fetch(TOKEN_URL, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(params) });
    const { json } = await parseJsonResponse(res, step, "LinkedIn");
    if (!json.access_token) throw new SocialApiError(`LinkedIn (${step}) não devolveu access_token.`, { network: "linkedin" });
    return json;
  }

  async authLinkedIn(slug, { port = Number(process.env.LINKEDIN_OAUTH_PORT || 0), open = true, timeoutMs, log = console.log, scopes } = {}) {
    this._requireApp();
    const scopeList = scopes || (process.env.LINKEDIN_SCOPES ? process.env.LINKEDIN_SCOPES.split(/[ ,]+/).filter(Boolean) : LINKEDIN_SCOPES);
    let usedRedirect;
    const { code, redirectUri } = await waitForOAuthCode({
      port, callbackPath: "/callback", open, timeoutMs, log, label: `o LinkedIn de "${slug}"`,
      buildUrl: (redirect, state) => {
        usedRedirect = process.env.LINKEDIN_REDIRECT_URI || redirect;
        const u = new URL(AUTH_URL);
        u.searchParams.set("response_type", "code");
        u.searchParams.set("client_id", this.clientId);
        u.searchParams.set("redirect_uri", usedRedirect);
        u.searchParams.set("state", state);
        u.searchParams.set("scope", scopeList.join(" "));
        return u.toString();
      },
    });
    void redirectUri;
    const tok = await this._tokenRequest({ grant_type: "authorization_code", code, redirect_uri: usedRedirect, client_id: this.clientId, client_secret: this.clientSecret }, "oauth token");
    const me = await this._raw("GET", "/v2/userinfo", tok.access_token, undefined, "userinfo").catch(() => null);
    const personUrn = me?.sub ? `urn:li:person:${me.sub}` : null;
    const file = saveNetworkToken(slug, "linkedin", {
      avatar: slug,
      access_token: tok.access_token,
      refresh_token: tok.refresh_token ?? null,
      expires_at: Date.now() + (tok.expires_in || 5184000) * 1000 - 60000,
      scope: tok.scope ?? null,
      person_urn: personUrn,
      name: me?.name ?? null,
      authorized_at: new Date().toISOString(),
    });
    return { avatar: slug, token_file: file, person_urn: personUrn, name: me?.name ?? null };
  }

  async getAccessToken(slug) {
    const stored = loadNetworkToken(slug, "linkedin", "auth-linkedin");
    if (stored.access_token && (!stored.expires_at || stored.expires_at > Date.now())) return stored.access_token;
    if (stored.refresh_token) {
      this._requireApp();
      const tok = await this._tokenRequest({ grant_type: "refresh_token", refresh_token: stored.refresh_token, client_id: this.clientId, client_secret: this.clientSecret }, "refresh token");
      saveNetworkToken(slug, "linkedin", { ...stored, access_token: tok.access_token, refresh_token: tok.refresh_token || stored.refresh_token, expires_at: Date.now() + (tok.expires_in || 5184000) * 1000 - 60000, refreshed_at: new Date().toISOString() });
      return tok.access_token;
    }
    throw new SocialApiError(`Token do LinkedIn de "${slug}" expirou. Rode: node src/cli.js auth-linkedin ${slug}`, { network: "linkedin" });
  }

  /** URN do autor: accounts.json linkedin.author_urn > person_urn salvo no token. */
  authorUrn(slug, configured) {
    if (configured) return configured;
    const stored = loadNetworkToken(slug, "linkedin", "auth-linkedin");
    if (!stored.person_urn) throw new SocialApiError(`LinkedIn: defina linkedin.author_urn de "${slug}" em accounts.json (urn:li:person:... ou urn:li:organization:...).`, { network: "linkedin" });
    return stored.person_urn;
  }

  async _raw(method, pathname, token, body, step, extraHeaders = {}) {
    const headers = {
      Authorization: `Bearer ${token}`,
      "LinkedIn-Version": this.version,
      "X-Restli-Protocol-Version": "2.0.0",
      ...extraHeaders,
    };
    let payload;
    if (body !== undefined) { headers["Content-Type"] = "application/json"; payload = JSON.stringify(body); }
    const res = await this.fetch(API + pathname, { method, headers, body: payload });
    const { json } = await parseJsonResponse(res, step, "LinkedIn");
    const id = res.headers.get("x-restli-id");
    return id && json && typeof json === "object" && !json.id ? { ...json, id } : json;
  }

  async _api(slug, method, pathname, body, step) {
    return this._raw(method, pathname, await this.getAccessToken(slug), body, step);
  }

  async uploadImage(slug, owner, imagePath) {
    if (!fs.existsSync(imagePath)) throw new SocialApiError(`Imagem não encontrada: ${imagePath}`, { network: "linkedin" });
    const init = await this._api(slug, "POST", "/rest/images?action=initializeUpload", { initializeUploadRequest: { owner } }, "images initializeUpload");
    const uploadUrl = init.value?.uploadUrl;
    const image = init.value?.image;
    if (!uploadUrl || !image) throw new SocialApiError("LinkedIn não devolveu uploadUrl/image.", { network: "linkedin" });
    const res = await this.fetch(uploadUrl, { method: "PUT", headers: { Authorization: `Bearer ${await this.getAccessToken(slug)}`, "Content-Type": mimeFor(imagePath) }, body: fs.readFileSync(imagePath) });
    if (!res.ok) throw new SocialApiError(`LinkedIn: upload da imagem falhou [HTTP ${res.status}]`, { status: res.status, network: "linkedin" });
    return image;
  }

  async uploadVideo(slug, owner, videoPath) {
    if (!fs.existsSync(videoPath)) throw new SocialApiError(`Vídeo não encontrado: ${videoPath}`, { network: "linkedin" });
    const size = fs.statSync(videoPath).size;
    const init = await this._api(slug, "POST", "/rest/videos?action=initializeUpload", {
      initializeUploadRequest: { owner, fileSizeBytes: size, uploadCaptions: false, uploadThumbnail: false },
    }, "videos initializeUpload");
    const video = init.value?.video;
    const parts = init.value?.uploadInstructions || [];
    if (!video || !parts.length) throw new SocialApiError("LinkedIn não devolveu uploadInstructions/video.", { network: "linkedin" });
    const bytes = fs.readFileSync(videoPath);
    const etags = [];
    for (const p of parts) {
      const res = await this.fetch(p.uploadUrl, { method: "PUT", headers: { "Content-Type": "application/octet-stream" }, body: bytes.subarray(p.firstByte, p.lastByte + 1) });
      if (!res.ok) throw new SocialApiError(`LinkedIn: upload de parte do vídeo falhou [HTTP ${res.status}]`, { status: res.status, network: "linkedin" });
      etags.push(res.headers.get("etag") || res.headers.get("ETag") || "");
    }
    await this._api(slug, "POST", "/rest/videos?action=finalizeUpload", { finalizeUploadRequest: { video, uploadToken: init.value?.uploadToken || "", uploadedPartIds: etags } }, "videos finalizeUpload");
    return video;
  }

  /**
   * Publica um post. type: text | image | video (padrão: deduz pelo arquivo).
   */
  async publishPost(slug, { author, text = "", mediaPath, type, visibility = "PUBLIC", title } = {}) {
    const owner = this.authorUrn(slug, author);
    let kind = type || (mediaPath ? (isImageFile(mediaPath) ? "image" : "video") : "text");
    if (kind === "photo") kind = "image";
    if (kind === "reel" || kind === "feed") kind = mediaPath ? (isImageFile(mediaPath) ? "image" : "video") : "text";
    const body = {
      author: owner,
      commentary: text || "",
      visibility,
      distribution: { feedDistribution: "MAIN_FEED", targetEntities: [], thirdPartyDistributionChannels: [] },
      lifecycleState: "PUBLISHED",
      isReshareDisabledByAuthor: false,
    };
    let mediaUrn = null;
    if (kind === "image" || kind === "video") {
      if (!mediaPath) throw new SocialApiError(`LinkedIn: post de ${kind} precisa de arquivo (--video <caminho>).`, { network: "linkedin" });
      mediaUrn = kind === "image" ? await this.uploadImage(slug, owner, mediaPath) : await this.uploadVideo(slug, owner, mediaPath);
      body.content = { media: { id: mediaUrn, ...(title ? { title } : {}) } };
    } else if (!text) {
      throw new SocialApiError("LinkedIn: post de texto precisa de --description/--title.", { network: "linkedin" });
    }
    const json = await this._api(slug, "POST", "/rest/posts", body, "posts create");
    const urn = json?.id || null;
    return { platform: "linkedin", kind, author: owner, post_urn: urn, media_urn: mediaUrn, url: urn ? `https://www.linkedin.com/feed/update/${urn}` : null };
  }

  // ---------- comentários ----------

  async listComments(slug, postUrn, { count = 50 } = {}) {
    const json = await this._api(slug, "GET", `/rest/socialActions/${encodeURIComponent(postUrn)}/comments?count=${count}`, undefined, "comments list");
    return (json.elements || []).map((c) => ({
      comment_id: c.id || c.$URN || c.commentUrn,
      comment_urn: c.commentUrn || c.$URN || null,
      actor: c.actor || null,
      text: c.message?.text || "",
      created_at: c.created?.time ? new Date(c.created.time).toISOString() : null,
    }));
  }

  /** Responde/comenta um post (ou responde um comentário com parentComment). */
  async replyComment(slug, postUrn, text, { actor, parentComment } = {}) {
    const body = { actor: this.authorUrn(slug, actor), object: postUrn, message: { text } };
    if (parentComment) body.parentComment = parentComment;
    return this._api(slug, "POST", `/rest/socialActions/${encodeURIComponent(postUrn)}/comments`, body, "comments create");
  }
}
