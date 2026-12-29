import fs from "node:fs";
import { getAvatar, loadAccounts } from "./config.js";
import { appendHistory } from "./history.js";
import { MetaClient } from "./meta_client.js";
import { YouTubeClient } from "./youtube_client.js";
import { redact } from "./env.js";

const VALID_TARGETS = ["facebook", "youtube"];

/**
 * Publica um vídeo de um avatar no Facebook (Reel) e/ou YouTube (Short).
 * req: { avatar, video_path?, pilot?, targets?: ["facebook","youtube"], title?, description?, tags?, privacy?, dry_run?, source? }
 */
export async function publish(req, { meta, youtube, logHistory = true } = {}) {
  if (!req || !req.avatar) throw new Error("Campo obrigatório: avatar");
  const data = loadAccounts();
  const avatar = getAvatar(req.avatar, data);

  let videoPath = req.video_path;
  let pilot = null;
  if (req.pilot) {
    pilot = avatar.pilots?.[req.pilot];
    if (!pilot) throw new Error(`Piloto "${req.pilot}" não cadastrado para ${req.avatar}`);
    videoPath = videoPath || pilot.video_path;
  }
  if (!videoPath) throw new Error("Campo obrigatório: video_path (ou pilot)");

  let targets = req.targets && req.targets.length ? req.targets : VALID_TARGETS;
  if (typeof targets === "string") targets = targets.split(",").map((t) => t.trim()).filter(Boolean);
  targets = targets.map((t) => (t === "facebook_reel" || t === "fb" ? "facebook" : t === "youtube_short" || t === "yt" ? "youtube" : t));
  for (const t of targets) if (!VALID_TARGETS.includes(t)) throw new Error(`Destino inválido: ${t}. Use facebook e/ou youtube.`);

  const title = req.title ?? pilot?.title ?? "";
  const description = req.description ?? pilot?.description ?? title;
  const tags = req.tags ?? avatar.youtube?.default_tags ?? [];
  const privacy = req.privacy ?? avatar.youtube?.privacy ?? data.defaults?.youtube_privacy ?? "public";
  const dryRun = req.dry_run === true;

  const fileExists = fs.existsSync(videoPath);
  const results = [];

  for (const target of targets) {
    const base = { avatar: req.avatar, target, video_path: videoPath, pilot: req.pilot ?? null, dry_run: dryRun, source: req.source ?? "cli" };
    try {
      if (!fileExists) throw new Error(`Vídeo não encontrado: ${videoPath}`);
      if (avatar.enabled === false) throw new Error(`Avatar ${req.avatar} está desativado em accounts.json`);

      if (target === "facebook") {
        const pageId = req.page_id ?? avatar.facebook?.page_id;
        if (dryRun) {
          results.push({ ...base, status: "dry_run", page_id: pageId ?? null, warning: pageId ? undefined : "facebook.page_id ainda não configurado" });
          continue;
        }
        if (!pageId) throw new Error(`facebook.page_id de ${req.avatar} não configurado em accounts.json`);
        const client = meta || new MetaClient();
        const r = await client.publishFacebookReel(pageId, videoPath, description, { title: title || undefined });
        results.push({ ...base, status: "published", ...r });
      } else if (target === "youtube") {
        if (dryRun) {
          results.push({ ...base, status: "dry_run", privacy, title });
          continue;
        }
        const client = youtube || new YouTubeClient();
        const r = await client.publishYouTubeShort(req.avatar, videoPath, title, description, tags, privacy, {
          madeForKids: avatar.youtube?.made_for_kids === true,
        });
        results.push({ ...base, status: "published", ...r });
      }
    } catch (err) {
      results.push({ ...base, status: "error", error: redact(err?.message || String(err)) });
    }
  }

  if (logHistory) for (const r of results) appendHistory(r);
  const ok = results.every((r) => r.status !== "error");
  return { ok, avatar: req.avatar, dry_run: dryRun, results };
}
