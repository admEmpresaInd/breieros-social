// Fase 3 — Worker de comentários e DMs (Facebook + YouTube).
//   node src/cli.js worker --once [--dry-run] [--avatar <slug>]
// Lê comentários/DMs novos, responde regras simples (auto_reply.comment_rules) e escala o resto
// para o bot do avatar (state/escalations.jsonl). Deduplicação persistente em state/processed.json.
import fs from "node:fs";
import path from "node:path";
import { MODULE_ROOT, redact } from "./env.js";
import { loadAccounts } from "./config.js";
import { MetaClient } from "./meta_client.js";
import { YouTubeClient } from "./youtube_client.js";
import { runExtraNetworks, EXTRA_BUCKETS } from "./worker_networks.js";
import { InstagramClient } from "./instagram_client.js";
import { LinkedInClient } from "./linkedin_client.js";
import { XClient } from "./x_client.js";
import { ThreadsClient } from "./threads_client.js";

export function stateDir() {
  return process.env.BREIEROS_SOCIAL_STATE_DIR || path.join(MODULE_ROOT, "state");
}
export function processedPath() { return path.join(stateDir(), "processed.json"); }
export function escalationsPath() { return path.join(stateDir(), "escalations.jsonl"); }

const EMPTY_PROCESSED = () => ({ version: 1, facebook_comments: {}, facebook_messages: {}, youtube_comments: {}, ...Object.fromEntries(EXTRA_BUCKETS.map((b) => [b, {}])) });

export function loadProcessed(file = processedPath()) {
  const base = EMPTY_PROCESSED();
  if (!fs.existsSync(file)) return base;
  try {
    const data = JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
    for (const k of Object.keys(base)) if (k !== "version" && data[k] && typeof data[k] === "object") base[k] = data[k];
    // Preserva buckets de outras redes (Instagram, LinkedIn, X, Threads) já gravados.
    for (const [k, v] of Object.entries(data)) if (k !== "version" && !(k in base) && v && typeof v === "object") base[k] = v;
    for (const b of EXTRA_BUCKETS) if (!base[b]) base[b] = {};
    return base;
  } catch {
    // Arquivo corrompido: preserva uma cópia e recomeça (pior caso: reprocessa; nunca perde o original).
    try { fs.copyFileSync(file, file + ".corrupt-" + Date.now()); } catch {}
    return base;
  }
}

export function saveProcessed(state, file = processedPath()) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2), "utf8");
  fs.renameSync(tmp, file);
}

export function readEscalations({ pendingOnly = false, avatar } = {}, file = escalationsPath()) {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, "utf8").split(/\r?\n/).filter(Boolean)
    .map((l) => { try { return JSON.parse(l); } catch { return null; } })
    .filter(Boolean)
    .filter((e) => !pendingOnly || e.status === "pending")
    .filter((e) => !avatar || e.avatar === avatar);
}

function writeEscalations(rows, file = escalationsPath()) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + ".tmp";
  fs.writeFileSync(tmp, rows.map((r) => redact(JSON.stringify(r))).join("\n") + (rows.length ? "\n" : ""), "utf8");
  fs.renameSync(tmp, file);
}

export function appendEscalation(entry, file = escalationsPath()) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const row = { status: "pending", logged_at: new Date().toISOString(), ...entry };
  fs.appendFileSync(file, redact(JSON.stringify(row)) + "\n", "utf8");
  return row;
}

/** Marca como "replied" as escalações pendentes que casam com o predicado. Devolve quantas mudaram. */
export function markEscalationsReplied(predicate, info = {}, file = escalationsPath()) {
  const rows = readEscalations({}, file);
  let n = 0;
  for (const r of rows) {
    if (r.status === "pending" && predicate(r)) {
      r.status = "replied";
      r.replied_at = new Date().toISOString();
      Object.assign(r, info);
      n++;
    }
  }
  if (n) writeEscalations(rows, file);
  return n;
}

function escapeRegex(s) { return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"); }

/** Casa palavra/expressão inteira, sem diferenciar maiúsculas (ex.: "MORNING" casa "Morning!" mas não "mornings"? -> casa só palavra inteira). */
export function keywordMatches(text, keyword, mode = "word") {
  if (!text || !keyword) return false;
  const t = String(text);
  const k = String(keyword).trim();
  if (!k) return false;
  if (mode === "substring") return t.toLowerCase().includes(k.toLowerCase());
  const re = new RegExp(`(^|[^\\p{L}\\p{N}_])${escapeRegex(k)}($|[^\\p{L}\\p{N}_])`, "iu");
  return re.test(t);
}

export function findRule(rules, text) {
  for (const rule of rules || []) {
    for (const kw of rule.keywords || []) {
      if (keywordMatches(text, kw, rule.match || "word")) return rule;
    }
  }
  return null;
}

function acquireLock(dir = stateDir(), staleMs = 10 * 60 * 1000) {
  fs.mkdirSync(dir, { recursive: true });
  const lock = path.join(dir, "worker.lock");
  try {
    const fd = fs.openSync(lock, "wx");
    fs.writeSync(fd, String(process.pid));
    fs.closeSync(fd);
  } catch (e) {
    if (e.code !== "EEXIST") throw e;
    const age = Date.now() - fs.statSync(lock).mtimeMs;
    if (age < staleMs) return null;
    fs.rmSync(lock, { force: true });
    return acquireLock(dir, staleMs);
  }
  return () => { try { fs.rmSync(lock, { force: true }); } catch {} };
}

function errMsg(e) { return redact(e?.message || String(e)); }

/**
 * Executa um ciclo completo de polling.
 * @param {object} opts
 * @param {boolean} [opts.dryRun] só lê; não responde e não grava estado
 * @param {string} [opts.avatar] limita a um avatar
 */
export async function runWorkerOnce({ dryRun = false, avatar, meta, youtube, accounts, fetchImpl, log = () => {}, instagram, linkedin, x, threads } = {}) {
  const data = accounts || loadAccounts();
  meta = meta || new MetaClient();
  youtube = youtube || new YouTubeClient();
  const doFetch = fetchImpl || globalThis.fetch;

  const release = dryRun ? () => {} : acquireLock();
  if (!release) return { ok: false, skipped: true, reason: "outro ciclo do worker ainda está rodando (state/worker.lock)" };

  const processed = loadProcessed();
  const knownEscalations = new Set(readEscalations().map((e) => `${e.platform}:${e.kind}:${e.item_id}`));
  const summary = {
    ok: true,
    dry_run: dryRun,
    started_at: new Date().toISOString(),
    avatars: {},
    totals: { facebook_comments_checked: 0, facebook_dms_checked: 0, youtube_comments_checked: 0, replied: 0, dms_sent: 0, escalated: 0, skipped_self: 0, already_processed: 0, errors: 0 },
  };

  const mark = (bucket, id, info) => { if (!dryRun) processed[bucket][id] = { at: new Date().toISOString(), ...info }; };

  async function escalate(avatarSlug, av, item) {
    const key = `${item.platform}:${item.kind}:${item.item_id}`;
    if (knownEscalations.has(key)) return { duplicate: true };
    knownEscalations.add(key);
    summary.totals.escalated++;
    if (dryRun) return { dry_run: true };
    const endpoint = av.escalation?.endpoint || data.defaults?.escalation?.endpoint || null;
    const row = appendEscalation({ avatar: avatarSlug, ...item, endpoint_status: endpoint ? "pending_post" : "no_endpoint" });
    if (endpoint) {
      try {
        const res = await doFetch(endpoint, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(row) });
        row.endpoint_status = res.ok ? "delivered" : `http_${res.status}`;
      } catch (e) {
        row.endpoint_status = "error: " + errMsg(e);
      }
      markEscalationsReplied(() => false); // no-op; status do endpoint fica só no retorno
    }
    return row;
  }

  try {
    for (const [slug, avRaw] of Object.entries(data.avatars || {})) {
      if (avatar && slug !== avatar) continue;
      const av = avRaw;
      if (av.enabled === false) continue;
      if (av.auto_reply?.enabled !== true) { summary.avatars[slug] = { skipped: "auto_reply desativado" }; continue; }
      const rep = { facebook: { posts_checked: 0, comments_checked: 0, dms_checked: 0, actions: [], errors: [] }, youtube: { comments_checked: 0, actions: [], errors: [] } };
      summary.avatars[slug] = rep;
      const rules = av.auto_reply?.comment_rules || [];
      const dmRules = av.auto_reply?.dm_rules || [];

      // ---------------- Facebook ----------------
      const pageId = av.facebook?.page_id ? String(av.facebook.page_id) : null;
      if (pageId) {
        const objectIds = new Set();
        const reelIds = new Set();
        for (const edge of ["posts", "video_reels"]) {
          try {
            const token = await meta.getPageToken(pageId);
            const json = await meta.graph("GET", `/${pageId}/${edge}`, { params: { fields: "id,created_time", limit: 10 }, token, step: `page ${edge}` });
            for (const o of json.data || []) if (o?.id) { objectIds.add(String(o.id)); if (edge === "video_reels") reelIds.add(String(o.id)); }
          } catch (e) {
            rep.facebook.errors.push(`${edge}: ${errMsg(e)}`);
            summary.totals.errors++;
          }
        }
        rep.facebook.posts_checked = objectIds.size;

        for (const objectId of objectIds) {
          let comments = [];
          try {
            const token = await meta.getPageToken(pageId);
            const json = await meta.graph("GET", `/${objectId}/comments`, { params: { fields: "id,from,message,created_time", limit: 25 }, token, step: "object comments" });
            comments = json.data || [];
          } catch (e) {
            // Posts comuns (nao-video) exigem pages_read_user_content, que o token atual nao tem.
            // Os Reels (onde ficam os comentarios dos pilotos) sao lidos normalmente: vira aviso, nao erro.
            if (!reelIds.has(objectId) && (e?.code === 10 || /pages_read_user_content/.test(e?.message || ""))) {
              rep.facebook.warnings = rep.facebook.warnings || [];
              rep.facebook.warnings.push("comments " + objectId + ": post comum sem permissao pages_read_user_content (ignorado)");
              summary.totals.warnings = (summary.totals.warnings || 0) + 1;
            } else {
              rep.facebook.errors.push("comments " + objectId + ": " + errMsg(e));
              summary.totals.errors++;
            }
            continue;
          }
          for (const c of comments) {
            const cid = String(c.id);
            rep.facebook.comments_checked++;
            summary.totals.facebook_comments_checked++;
            if (c.from?.id && String(c.from.id) === pageId) { summary.totals.skipped_self++; continue; }
            if (processed.facebook_comments[cid]) { summary.totals.already_processed++; continue; }
            const text = c.message || "";
            const author = c.from?.name || null;
            const rule = findRule(rules, text);
            if (rule && rule.reply_comment) {
              const action = { kind: "facebook_comment", item_id: cid, object_id: objectId, author, text, rule: rule.id, reply: rule.reply_comment };
              if (!dryRun) {
                try {
                  const r = await meta.replyComment(pageId, cid, rule.reply_comment);
                  action.reply_id = r?.id || null;
                } catch (e) {
                  action.error = errMsg(e);
                  rep.facebook.errors.push(`reply ${cid}: ${action.error}`);
                  summary.totals.errors++;
                  rep.facebook.actions.push(action);
                  continue; // não marca: tenta de novo no próximo ciclo
                }
              }
              summary.totals.replied++;
              if (rule.send_dm && rule.dm_text) {
                if (dryRun) action.dm = "dry_run";
                else {
                  try {
                    const dm = await meta.privateReplyToComment(pageId, cid, rule.dm_text);
                    action.dm = "sent";
                    action.dm_message_id = dm?.message_id || null;
                    summary.totals.dms_sent++;
                  } catch (e1) {
                    let sent = false;
                    if (c.from?.id) {
                      try {
                        const dm2 = await meta.sendPageDm(pageId, c.from.id, rule.dm_text);
                        action.dm = "sent_via_psid";
                        action.dm_message_id = dm2?.message_id || null;
                        summary.totals.dms_sent++;
                        sent = true;
                      } catch (e2) {
                        action.dm = "failed";
                        action.dm_error = `private_reply: ${errMsg(e1)} | dm: ${errMsg(e2)}`;
                      }
                    } else {
                      action.dm = "failed";
                      action.dm_error = errMsg(e1);
                    }
                    if (!sent) log(`DM privado não enviado para comentário ${cid}: ${action.dm_error}`);
                  }
                }
              }
              mark("facebook_comments", cid, { avatar: slug, action: "replied", rule: rule.id });
              rep.facebook.actions.push(action);
            } else {
              const item = { platform: "facebook", kind: "comment", item_id: cid, object_id: objectId, author, author_id: c.from?.id ? String(c.from.id) : null, text, timestamp: c.created_time || null, reason: rule ? "rule_without_reply" : "no_rule_match" };
              const esc = await escalate(slug, av, item);
              mark("facebook_comments", cid, { avatar: slug, action: "escalated" });
              rep.facebook.actions.push({ kind: "facebook_comment", item_id: cid, author, text, escalated: true, duplicate: esc.duplicate === true });
            }
          }
        }

        // DMs
        try {
          const convs = await meta.listPageConversations(pageId, { limit: 10 });
          for (const conv of convs) {
            for (const m of conv.messages?.data || []) {
              const mid = String(m.id);
              rep.facebook.dms_checked++;
              summary.totals.facebook_dms_checked++;
              if (m.from?.id && String(m.from.id) === pageId) { summary.totals.skipped_self++; continue; }
              if (processed.facebook_messages[mid]) { summary.totals.already_processed++; continue; }
              const text = m.message || "";
              const rule = findRule(dmRules, text);
              if (rule && rule.reply_dm && m.from?.id) {
                const action = { kind: "facebook_dm", item_id: mid, author: m.from?.name || null, text, rule: rule.id, reply: rule.reply_dm };
                if (!dryRun) {
                  try { await meta.sendPageDm(pageId, m.from.id, rule.reply_dm); summary.totals.dms_sent++; }
                  catch (e) { action.error = errMsg(e); rep.facebook.errors.push(`dm reply ${mid}: ${action.error}`); summary.totals.errors++; rep.facebook.actions.push(action); continue; }
                }
                mark("facebook_messages", mid, { avatar: slug, action: "replied", rule: rule.id });
                rep.facebook.actions.push(action);
              } else {
                const esc = await escalate(slug, av, { platform: "facebook", kind: "dm", item_id: mid, conversation_id: conv.id, author: m.from?.name || null, author_id: m.from?.id ? String(m.from.id) : null, text, timestamp: m.created_time || null, reason: "no_rule_match" });
                mark("facebook_messages", mid, { avatar: slug, action: "escalated" });
                rep.facebook.actions.push({ kind: "facebook_dm", item_id: mid, author: m.from?.name || null, text, escalated: true, duplicate: esc.duplicate === true });
              }
            }
          }
        } catch (e) {
          rep.facebook.errors.push(`conversations: ${errMsg(e)}`);
          summary.totals.errors++;
        }
      }

      // ---------------- Redes adicionais (Instagram, LinkedIn, X, Threads) ----------------
      try {
        const extra = await runExtraNetworks(slug, av, { processed, mark, escalate, findRule, summary, dryRun, errMsg, clients: { meta, instagram, linkedin, x, threads } });
        Object.assign(rep, extra);
      } catch (e) {
        rep.extra_networks = { errors: [errMsg(e)] };
        summary.totals.errors++;
      }

      // ---------------- YouTube ----------------
      const channelId = av.youtube?.channel_id ? String(av.youtube.channel_id) : null;
      if (channelId) {
        try {
          const threads = await youtube.listChannelCommentThreads(slug, channelId, { maxResults: 100 });
          for (const t of threads) {
            const cid = String(t.comment_id || t.thread_id);
            rep.youtube.comments_checked++;
            summary.totals.youtube_comments_checked++;
            if (t.author_channel_id && String(t.author_channel_id) === channelId) { summary.totals.skipped_self++; continue; }
            if (processed.youtube_comments[cid]) { summary.totals.already_processed++; continue; }
            // Se o canal já respondeu nesta thread, não responde de novo.
            if ((t.replies || []).some((r) => r.author_channel_id && String(r.author_channel_id) === channelId)) {
              summary.totals.already_processed++;
              mark("youtube_comments", cid, { avatar: slug, action: "channel_already_replied" });
              continue;
            }
            const text = t.text || "";
            const rule = findRule(rules, text);
            const ytReply = rule ? (rule.yt_reply_comment || rule.reply_comment) : null;
            if (rule && ytReply) {
              const action = { kind: "youtube_comment", item_id: cid, video_id: t.video_id || null, author: t.author || null, text, rule: rule.id, reply: ytReply };
              if (!dryRun) {
                try { const r = await youtube.replyYouTubeComment(slug, cid, ytReply); action.reply_id = r?.id || null; }
                catch (e) { action.error = errMsg(e); rep.youtube.errors.push(`reply ${cid}: ${action.error}`); summary.totals.errors++; rep.youtube.actions.push(action); continue; }
              }
              summary.totals.replied++;
              mark("youtube_comments", cid, { avatar: slug, action: "replied", rule: rule.id });
              rep.youtube.actions.push(action);
            } else {
              const esc = await escalate(slug, av, { platform: "youtube", kind: "comment", item_id: cid, video_id: t.video_id || null, author: t.author || null, author_id: t.author_channel_id || null, text, timestamp: t.published_at || null, reason: rule ? "rule_without_reply" : "no_rule_match" });
              mark("youtube_comments", cid, { avatar: slug, action: "escalated" });
              rep.youtube.actions.push({ kind: "youtube_comment", item_id: cid, author: t.author || null, text, escalated: true, duplicate: esc.duplicate === true });
            }
          }
        } catch (e) {
          rep.youtube.errors.push(errMsg(e));
          summary.totals.errors++;
        }
      }
    }
    if (!dryRun) saveProcessed(processed);
  } finally {
    release();
  }
  summary.finished_at = new Date().toISOString();
  summary.ok = summary.totals.errors === 0;
  return summary;
}

/** Responde manualmente um comentário (usado pelos bots via CLI/HTTP) e marca a escalação como respondida. */
export async function replyCommentManual({ avatar, platform, id, text, post_urn }, deps = {}) {
  const { meta, youtube } = deps;
  if (!avatar || !platform || !id || !text) throw new Error("Informe avatar, platform (facebook|youtube), id e text.");
  const av = loadAccounts().avatars[avatar];
  if (!av) throw new Error(`Avatar "${avatar}" não está em accounts.json.`);
  let result;
  if (platform === "facebook") {
    if (!av.facebook?.page_id) throw new Error(`Avatar "${avatar}" sem facebook.page_id.`);
    result = await (meta || new MetaClient()).replyComment(String(av.facebook.page_id), String(id), text);
  } else if (platform === "youtube") {
    result = await (youtube || new YouTubeClient()).replyYouTubeComment(avatar, String(id), text);
  } else if (platform === "instagram") {
    result = await (deps.instagram || new InstagramClient({ meta: meta || new MetaClient(), pageId: av.facebook?.page_id || null })).replyComment(String(id), text);
  } else if (platform === "threads") {
    result = await (deps.threads || new ThreadsClient()).replyToThread(avatar, String(id), text, { userId: av.threads?.user_id });
  } else if (platform === "x") {
    result = await (deps.x || new XClient()).replyToPost(avatar, String(id), text);
  } else if (platform === "linkedin") {
    if (!post_urn) throw new Error("LinkedIn: informe post_urn (URN do post) para responder o comentário.");
    result = await (deps.linkedin || new LinkedInClient()).replyComment(avatar, String(post_urn), text, { actor: av.linkedin?.author_urn });
  } else throw new Error(`platform inválida: ${platform} (use facebook, youtube, instagram, threads, x ou linkedin)`);
  const bucket = { facebook: "facebook_comments", youtube: "youtube_comments", instagram: "instagram_comments", threads: "threads_replies", x: "x_mentions", linkedin: "linkedin_comments" }[platform];
  const processed = loadProcessed();
  processed[bucket][String(id)] = { at: new Date().toISOString(), avatar, action: "manual_reply" };
  saveProcessed(processed);
  const marked = markEscalationsReplied((r) => r.avatar === avatar && r.platform === platform && r.kind === "comment" && String(r.item_id) === String(id), { replied_via: "reply-comment" });
  return { ok: true, avatar, platform, comment_id: String(id), reply_id: result?.id || null, escalations_marked_replied: marked };
}

/** Envia DM manual pela Página e marca escalações de DM pendentes desse destinatário como respondidas. */
export async function sendDmManual({ avatar, recipient, text, platform = "facebook" }, deps = {}) {
  const { meta } = deps;
  if (!avatar || !recipient || !text) throw new Error("Informe avatar, recipient (PSID) e text.");
  const av = loadAccounts().avatars[avatar];
  if (!av) throw new Error(`Avatar "${avatar}" não está em accounts.json.`);
  let result;
  if (!platform || platform === "facebook") {
    if (!av.facebook?.page_id) throw new Error(`Avatar "${avatar}" sem facebook.page_id.`);
    result = await (meta || new MetaClient()).sendPageDm(String(av.facebook.page_id), String(recipient), text);
    platform = "facebook";
  } else if (platform === "instagram") {
    if (!av.instagram?.ig_user_id) throw new Error(`Avatar "${avatar}" sem instagram.ig_user_id.`);
    result = await (deps.instagram || new InstagramClient({ meta: meta || new MetaClient(), pageId: av.facebook?.page_id || null })).sendDm(String(av.instagram.ig_user_id), String(recipient), text);
  } else if (platform === "x") {
    result = await (deps.x || new XClient()).sendDm(avatar, String(recipient), text);
  } else throw new Error(`platform inválida para DM: ${platform} (use facebook, instagram ou x)`);
  const marked = markEscalationsReplied((r) => r.avatar === avatar && r.platform === platform && r.kind === "dm" && String(r.author_id) === String(recipient), { replied_via: "send-dm" });
  return { ok: true, avatar, ...(platform !== "facebook" ? { platform } : {}), recipient: String(recipient), message_id: result?.message_id || result?.data?.dm_event_id || null, escalations_marked_replied: marked };
}
