import fs from "node:fs";
import { getAvatar, loadAccounts } from "./config.js";
import { appendHistory } from "./history.js";
import { MetaClient, buildFacebookReelFinishParams } from "./meta_client.js";
import { YouTubeClient, buildYouTubeVideoMetadata } from "./youtube_client.js";
import { redact } from "./env.js";
import { DEFAULT_TIMEZONE, checkFacebookScheduleWindow, parseBool, parseSchedule } from "./schedule.js";
import { ALL_TARGETS, normalizeTargets, normalizeType, splitUrls, usesExtendedFlow, publishExtendedTarget } from "./publisher_networks.js";

const VALID_TARGETS = ["facebook", "youtube"];

function firstDefined(...vals) {
  return vals.find((v) => v !== undefined);
}

/** Mesma normalização de título/descrição/#Shorts usada no upload do YouTube (para a prévia do dry-run). */
function youtubeTextPreview(videoPath, title, description, tags) {
  const finalTitle = (title || videoPath.split(/[\\/]/).pop().replace(/\.[^.]+$/, "")).slice(0, 100);
  let finalDesc = description || "";
  const hasShorts = /#shorts\b/i.test(finalTitle) || /#shorts\b/i.test(finalDesc);
  if (!hasShorts) finalDesc = (finalDesc ? finalDesc + "\n\n" : "") + "#Shorts";
  return { finalTitle, finalDesc, tagSet: [...new Set([...(tags || []), "Shorts"])] };
}

/**
 * Publica um vídeo de um avatar no Facebook (Reel) e/ou YouTube (Short).
 * req: { avatar, video_path?, pilot?, targets?: ["facebook","youtube"], title?, description?, tags?, privacy?, dry_run?, source?,
 *        schedule? | scheduled_at? | scheduledAt? | scheduled_for?, timezone?, ai_generated? | aiGenerated?, made_for_kids? | madeForKids? }
 * Sem os campos novos, o comportamento é idêntico ao anterior (publicação imediata, sem rótulo).
 */
export async function publish(req, { meta, youtube, logHistory = true, now = new Date(), ...clients } = {}) {
  if (!req || !req.avatar) throw new Error("Campo obrigatório: avatar");

  // Opções novas (validadas antes de qualquer chamada de rede).
  const scheduleInput = firstDefined(req.schedule, req.scheduled_at, req.scheduledAt, req["scheduled-at"], req.scheduled_for, req.scheduledFor);
  const timezone = req.timezone || DEFAULT_TIMEZONE;
  const schedule = parseSchedule(scheduleInput, { timezone, now });
  const aiGenerated = parseBool(firstDefined(req.ai_generated, req.aiGenerated, req["ai-generated"]), { name: "ai-generated", defaultValue: false });
  const madeForKidsRaw = firstDefined(req.made_for_kids, req.madeForKids, req["made-for-kids"]);
  const madeForKidsOverride = madeForKidsRaw === undefined ? undefined : parseBool(madeForKidsRaw, { name: "made-for-kids", defaultValue: false });

  const data = loadAccounts();
  const avatar = getAvatar(req.avatar, data);

  let videoPath = req.video_path;
  let pilot = null;
  if (req.pilot) {
    pilot = avatar.pilots?.[req.pilot];
    if (!pilot) throw new Error(`Piloto "${req.pilot}" não cadastrado para ${req.avatar}`);
    videoPath = videoPath || pilot.video_path;
  }
  let targets = normalizeTargets(req.targets);
  for (const t of targets) if (!ALL_TARGETS.includes(t)) throw new Error(`Destino inválido: ${t}. Use ${ALL_TARGETS.join(", ")}.`);
  const postType = normalizeType(req.type ?? req.post_type);
  const mediaUrl = req.media_url ?? req.mediaUrl ?? null;
  const mediaUrls = splitUrls(req.media_urls ?? req.mediaUrls);
  const extended = usesExtendedFlow(req, targets);
  const fileOptional = extended && (postType === "text" || postType === "carousel" || Boolean(mediaUrl) || mediaUrls.length > 0 || targets.every((t) => ["instagram", "threads"].includes(t)));
  if (!videoPath && !fileOptional) throw new Error("Campo obrigatório: video_path (ou pilot)");

  if (schedule && targets.includes("facebook")) checkFacebookScheduleWindow(schedule, now);

  const title = req.title ?? pilot?.title ?? "";
  const description = req.description ?? pilot?.description ?? title;
  const tags = req.tags ?? avatar.youtube?.default_tags ?? [];
  const privacy = req.privacy ?? avatar.youtube?.privacy ?? data.defaults?.youtube_privacy ?? "public";
  const madeForKids = madeForKidsOverride ?? avatar.youtube?.made_for_kids === true;
  const dryRun = req.dry_run === true;

  const scheduleInfo = schedule
    ? { scheduledFor: schedule.local, scheduledForUtc: schedule.utc, timezone: schedule.timezone }
    : { scheduledFor: null };
  const labelInfo = { aiGenerated, madeForKids };

  const fileExists = videoPath ? fs.existsSync(videoPath) : false;
  const results = [];

  for (const target of targets) {
    const base = { avatar: req.avatar, target, video_path: videoPath, pilot: req.pilot ?? null, dry_run: dryRun, source: req.source ?? "cli", ...scheduleInfo, ...labelInfo };
    try {
      if (!fileExists && !(extended && (postType === "text" || postType === "carousel" || mediaUrl || mediaUrls.length))) throw new Error(`Vídeo não encontrado: ${videoPath}`);
      if (avatar.enabled === false) throw new Error(`Avatar ${req.avatar} está desativado em accounts.json`);

      if (extended && (target !== "youtube")) {
        const r = await publishExtendedTarget(target, {
          avatarSlug: req.avatar, avatar, type: postType, videoPath, mediaUrl, mediaUrls, title, description,
          text: req.text, link: req.link, schedule, dryRun, pageId: req.page_id, aiGenerated, privacyTikTok: req.tiktok_privacy, tiktokSource: req.tiktok_source,
        }, { meta, youtube, ...clients });
        const st = r.status === "dry_run" ? "dry_run" : schedule ? "scheduled" : "published";
        const { status: _s, ...rest } = r;
        results.push({ ...base, type: postType ?? undefined, ...rest, status: st });
        continue;
      }
      if (target === "facebook") {
        const pageId = req.page_id ?? avatar.facebook?.page_id;
        if (dryRun) {
          const planned = buildFacebookReelFinishParams({
            videoId: "<video_id>",
            description,
            title: title || undefined,
            scheduledPublishTime: schedule ? schedule.unix : undefined,
            aiGenerated,
          });
          results.push({
            ...base,
            status: "dry_run",
            page_id: pageId ?? null,
            planned_action: schedule ? "agendar" : "publicar_agora",
            planned_finish_params: planned,
            ai_label: aiGenerated ? "is_ai_generated=true (Graph API, fase finish do Reel)" : "não solicitado",
            warning: pageId ? undefined : "facebook.page_id ainda não configurado",
          });
          continue;
        }
        if (!pageId) throw new Error(`facebook.page_id de ${req.avatar} não configurado em accounts.json`);
        const client = meta || new MetaClient();
        const r = await client.publishFacebookReel(pageId, videoPath, description, {
          title: title || undefined,
          ...(schedule ? { scheduledPublishTime: schedule.unix } : {}),
          aiGenerated,
        });
        results.push({ ...base, status: schedule ? "scheduled" : "published", ...r });
      } else if (target === "youtube") {
        if (dryRun) {
          const { finalTitle, finalDesc, tagSet } = youtubeTextPreview(videoPath, title, description, tags);
          const planned = buildYouTubeVideoMetadata({
            title: finalTitle,
            description: finalDesc,
            tags: tagSet,
            privacy,
            madeForKids,
            publishAt: schedule ? schedule.utc : undefined,
            containsSyntheticMedia: aiGenerated,
          });
          const warnings = [];
          if (schedule && privacy !== "private") warnings.push(`YouTube: com agendamento, status.privacyStatus é enviado como "private" (exigência da API para publishAt); o vídeo fica público em ${schedule.local}.`);
          results.push({
            ...base,
            status: "dry_run",
            privacy: planned.status.privacyStatus,
            title,
            planned_action: schedule ? "agendar" : "publicar_agora",
            planned_metadata: planned,
            ai_label: aiGenerated ? "status.containsSyntheticMedia=true" : "não solicitado",
            ...(warnings.length ? { warnings } : {}),
          });
          continue;
        }
        const client = youtube || new YouTubeClient();
        const r = await client.publishYouTubeShort(req.avatar, videoPath, title, description, tags, privacy, {
          madeForKids,
          ...(schedule ? { publishAt: schedule.utc } : {}),
          containsSyntheticMedia: aiGenerated,
        });
        results.push({ ...base, status: schedule ? "scheduled" : "published", ...r });
      }
    } catch (err) {
      results.push({ ...base, status: "error", error: redact(err?.message || String(err)) });
    }
  }

  if (logHistory) for (const r of results) appendHistory(r);
  const ok = results.every((r) => r.status !== "error");
  return { ok, avatar: req.avatar, dry_run: dryRun, ...(schedule ? { scheduled: true, ...scheduleInfo } : {}), ai_generated: aiGenerated, results };
}
