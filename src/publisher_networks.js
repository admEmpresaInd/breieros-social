// Publicação nas redes adicionais (Facebook Feed/foto/texto, Instagram, TikTok, LinkedIn, X, Threads).
// Chamado pelo publisher.js só quando --targets inclui uma rede nova ou --type muda o formato do Facebook.
import fs from "node:fs";
import { MetaClient } from "./meta_client.js";
import { InstagramClient } from "./instagram_client.js";
import { TikTokClient, TIKTOK_COMMENTS_DMS_NOTE } from "./tiktok_client.js";
import { LinkedInClient } from "./linkedin_client.js";
import { XClient } from "./x_client.js";
import { ThreadsClient } from "./threads_client.js";
import { isImageFile } from "./oauth_util.js";

export const ALL_TARGETS = ["facebook", "instagram", "youtube", "tiktok", "linkedin", "x", "threads"];
export const POST_TYPES = ["reel", "feed", "photo", "text", "carousel"];

const ALIASES = { facebook_reel: "facebook", fb: "facebook", youtube_short: "youtube", yt: "youtube", ig: "instagram", instagram_reels: "instagram", twitter: "x" };

export function normalizeTargets(targets) {
  let list = targets && targets.length ? targets : ["facebook", "youtube"];
  if (typeof list === "string") list = list.split(",").map((t) => t.trim()).filter(Boolean);
  return list.map((t) => ALIASES[String(t).toLowerCase()] || String(t).toLowerCase());
}

export function normalizeType(t) {
  if (t === undefined || t === null || t === "") return null;
  const k = String(t).toLowerCase();
  const map = { reels: "reel", video: "feed", image: "photo", imagem: "photo", foto: "photo", texto: "text", carrossel: "carousel" };
  const v = map[k] || k;
  if (!POST_TYPES.includes(v)) throw new Error(`--type inválido: ${t}. Use ${POST_TYPES.join("|")}.`);
  return v;
}

export function splitUrls(v) {
  if (!v) return [];
  if (Array.isArray(v)) return v.flatMap(splitUrls);
  return String(v).split(/[\s,]+/).map((s) => s.trim()).filter(Boolean);
}

/** true se o pedido usa algum recurso novo (e portanto passa pelo fluxo estendido). */
export function usesExtendedFlow(req, targets) {
  const type = normalizeType(req.type ?? req.post_type);
  if (targets.some((t) => !["facebook", "youtube"].includes(t))) return true;
  if (type && type !== "reel") return true;
  return false;
}

function igClientFor(avatar, deps, meta) {
  if (deps.instagram) return deps.instagram;
  const m = meta || new MetaClient();
  return new InstagramClient({ meta: m, pageId: avatar.facebook?.page_id || null, fetchImpl: m.fetch });
}

/**
 * Publica em UM destino do fluxo estendido. Lança erro em falha (o publisher converte em status error).
 */
export async function publishExtendedTarget(target, ctx, deps = {}) {
  const { avatarSlug, avatar, type, videoPath, mediaUrl, mediaUrls, title, description, text, link, schedule } = ctx;
  const caption = description || title || "";

  if (schedule && !(target === "facebook")) {
    throw new Error(`Agendamento (--schedule) ainda só é suportado no Facebook e no YouTube; destino: ${target}.`);
  }

  if (target === "facebook") {
    const pageId = ctx.pageId ?? avatar.facebook?.page_id;
    if (ctx.dryRun) return { status: "dry_run", page_id: pageId ?? null, type: type || "reel", warning: pageId ? undefined : "facebook.page_id ainda não configurado" };
    if (!pageId) throw new Error(`facebook.page_id de ${avatarSlug} não configurado em accounts.json`);
    const meta = deps.meta || new MetaClient();
    const scheduledPublishTime = schedule ? schedule.unix : undefined;
    if (type === "photo") {
      const photoPath = videoPath && fs.existsSync(videoPath) ? videoPath : undefined;
      return meta.publishFacebookPhoto(pageId, { photoPath, photoUrl: photoPath ? undefined : mediaUrl, caption, scheduledPublishTime });
    }
    if (type === "text") return meta.publishFacebookFeedPost(pageId, text || caption, { link, scheduledPublishTime });
    if (type === "feed") return meta.publishFacebookFeedVideo(pageId, videoPath, caption, { title: title || undefined, scheduledPublishTime });
    return meta.publishFacebookReel(pageId, videoPath, caption, { title: title || undefined, ...(schedule ? { scheduledPublishTime: schedule.unix } : {}), aiGenerated: ctx.aiGenerated });
  }

  if (target === "instagram") {
    const igUserId = avatar.instagram?.ig_user_id ? String(avatar.instagram.ig_user_id) : null;
    const kind = type === "carousel" ? "carousel" : type === "photo" || type === "feed" ? (type === "feed" && !isImageFile(mediaUrl || "") ? "video" : "image") : "reel";
    if (ctx.dryRun) return { status: "dry_run", ig_user_id: igUserId, type: kind, media_url: mediaUrl ?? null, warning: igUserId ? undefined : "instagram.ig_user_id ainda não configurado" };
    if (!igUserId) throw new Error(`instagram.ig_user_id de ${avatarSlug} não configurado em accounts.json`);
    const ig = igClientFor(avatar, deps, deps.meta);
    if (kind === "carousel") return ig.publishCarousel(igUserId, mediaUrls.length ? mediaUrls : splitUrls(mediaUrl), caption);
    if (kind === "image") return ig.publishImage(igUserId, mediaUrl, caption);
    if (kind === "video") return ig.publishVideo(igUserId, mediaUrl, caption);
    return ig.publishReel(igUserId, mediaUrl, caption);
  }

  if (target === "tiktok") {
    const pullUrl = mediaUrl && !videoPath ? mediaUrl : (ctx.tiktokSource === "pull" ? mediaUrl : null);
    if (ctx.dryRun) return { status: "dry_run", type: "video", source: pullUrl ? "PULL_FROM_URL" : "FILE_UPLOAD", note: TIKTOK_COMMENTS_DMS_NOTE };
    const tt = deps.tiktok || new TikTokClient();
    return tt.publishVideo(avatarSlug, { videoPath: pullUrl ? undefined : videoPath, videoUrl: pullUrl || undefined, title: caption, privacy: ctx.privacyTikTok || avatar.tiktok?.privacy_level || undefined });
  }

  if (target === "linkedin") {
    const liType = type === "text" ? "text" : type === "photo" ? "image" : undefined;
    if (ctx.dryRun) return { status: "dry_run", type: liType || (videoPath ? "media" : "text") };
    const li = deps.linkedin || new LinkedInClient();
    return li.publishPost(avatarSlug, { author: avatar.linkedin?.author_urn, text: type === "text" ? (text || caption) : caption, mediaPath: liType === "text" ? undefined : videoPath, type: liType, title: title || undefined });
  }

  if (target === "x") {
    if (ctx.dryRun) return { status: "dry_run", type: type || "post" };
    const xc = deps.x || new XClient();
    const media = type === "text" ? undefined : (videoPath && fs.existsSync(videoPath) ? videoPath : undefined);
    return xc.publishPost(avatarSlug, { text: text || caption, mediaPath: media });
  }

  if (target === "threads") {
    const kind = type === "carousel" ? "carousel" : type === "photo" ? "image" : type === "reel" || type === "feed" ? "video" : type === "text" ? "text" : (mediaUrl ? (/\.(mp4|mov)(\?|$)/i.test(mediaUrl) ? "video" : "image") : "text");
    if (ctx.dryRun) return { status: "dry_run", type: kind, media_url: mediaUrl ?? null };
    const th = deps.threads || new ThreadsClient();
    return th.publish(avatarSlug, { userId: avatar.threads?.user_id, type: kind, text: text || caption, mediaUrl, mediaUrls: mediaUrls.length ? mediaUrls : splitUrls(mediaUrl) });
  }

  if (target === "youtube") {
    throw new Error("Fluxo estendido não se aplica ao YouTube.");
  }
  throw new Error(`Destino inválido: ${target}. Use ${ALL_TARGETS.join(", ")}.`);
}
