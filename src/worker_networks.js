// Worker — varredura de comentários/DMs das redes adicionais: Instagram, LinkedIn, X e Threads.
// Redes não configuradas para o avatar (sem ID e/ou sem token) são ignoradas em silêncio, sem erro.
// TikTok: a API oficial pública não expõe comentários/DMs; é ignorado.
import fs from "node:fs";
import path from "node:path";
import { tokensDir } from "./config.js";
import { readHistory } from "./history.js";
import { MetaClient } from "./meta_client.js";
import { InstagramClient } from "./instagram_client.js";
import { LinkedInClient } from "./linkedin_client.js";
import { XClient } from "./x_client.js";
import { ThreadsClient } from "./threads_client.js";

export const EXTRA_BUCKETS = ["instagram_comments", "instagram_messages", "linkedin_comments", "x_mentions", "x_messages", "threads_replies"];

function tokenFile(slug, network) { return path.join(tokensDir(), `${slug}.${network}.json`); }
function readToken(slug, network) {
  try { return JSON.parse(fs.readFileSync(tokenFile(slug, network), "utf8")); } catch { return null; }
}

/** URNs de posts do LinkedIn publicados por este motor (para varrer comentários). */
export function linkedinPostUrns(slug, avatar) {
  const set = new Set((avatar.linkedin?.post_urns || []).map(String));
  try {
    for (const h of readHistory({ avatar: slug, limit: 50 })) {
      if (h.target === "linkedin" && h.post_urn && h.status !== "error") set.add(String(h.post_urn));
    }
  } catch {}
  return [...set].slice(-20);
}

/**
 * Processa as redes extras de um avatar.
 * helpers: { processed, mark, escalate, findRule, rules, dmRules, summary, dryRun, errMsg, clients }
 */
export async function runExtraNetworks(slug, av, h) {
  const { processed, mark, escalate, findRule, summary, dryRun, errMsg } = h;
  const rules = av.auto_reply?.comment_rules || [];
  const dmRules = av.auto_reply?.dm_rules || [];
  const rep = {};

  const bucketOf = (b) => { if (!processed[b] || typeof processed[b] !== "object") processed[b] = {}; return processed[b]; };

  async function handleComment({ platform, bucket, id, text, author, authorId, reply, extra = {}, replyTextOf }) {
    const b = bucketOf(bucket);
    if (b[String(id)]) { summary.totals.already_processed++; return null; }
    const rule = findRule(rules, text || "");
    const replyText = rule ? (replyTextOf ? replyTextOf(rule) : rule.reply_comment) : null;
    if (rule && replyText) {
      const action = { kind: `${platform}_comment`, item_id: String(id), author, text, rule: rule.id, reply: replyText };
      if (!dryRun) {
        try { const r = await reply(replyText); action.reply_id = r?.id || null; }
        catch (e) { action.error = errMsg(e); return { action, error: action.error }; }
      }
      summary.totals.replied++;
      mark(bucket, String(id), { avatar: slug, action: "replied", rule: rule.id });
      return { action };
    }
    const esc = await escalate(slug, av, { platform, kind: "comment", item_id: String(id), author, author_id: authorId, text, reason: rule ? "rule_without_reply" : "no_rule_match", ...extra });
    mark(bucket, String(id), { avatar: slug, action: "escalated" });
    return { action: { kind: `${platform}_comment`, item_id: String(id), author, text, escalated: true, duplicate: esc.duplicate === true } };
  }

  async function handleDm({ platform, bucket, id, text, author, authorId, send, extra = {} }) {
    const b = bucketOf(bucket);
    if (b[String(id)]) { summary.totals.already_processed++; return null; }
    const rule = findRule(dmRules, text || "");
    if (rule && rule.reply_dm && authorId) {
      const action = { kind: `${platform}_dm`, item_id: String(id), author, text, rule: rule.id, reply: rule.reply_dm };
      if (!dryRun) {
        try { await send(rule.reply_dm); summary.totals.dms_sent++; }
        catch (e) { action.error = errMsg(e); return { action, error: action.error }; }
      }
      mark(bucket, String(id), { avatar: slug, action: "replied", rule: rule.id });
      return { action };
    }
    const esc = await escalate(slug, av, { platform, kind: "dm", item_id: String(id), author, author_id: authorId, text, reason: "no_rule_match", ...extra });
    mark(bucket, String(id), { avatar: slug, action: "escalated" });
    return { action: { kind: `${platform}_dm`, item_id: String(id), author, text, escalated: true, duplicate: esc.duplicate === true } };
  }

  // ---------------- Instagram ----------------
  const igId = av.instagram?.ig_user_id ? String(av.instagram.ig_user_id) : null;
  if (igId && av.instagram?.enabled !== false) {
    const r = { comments_checked: 0, dms_checked: 0, actions: [], errors: [] };
    rep.instagram = r;
    try {
      const ig = h.clients.instagram || new InstagramClient({ meta: h.clients.meta || new MetaClient(), pageId: av.facebook?.page_id || null });
      const media = await ig.listRecentMedia(igId, { limit: 10 });
      for (const m of media) {
        let comments = [];
        try { comments = await ig.listMediaComments(m.id); } catch (e) { r.errors.push(`comments ${m.id}: ${errMsg(e)}`); summary.totals.errors++; continue; }
        for (const c of comments) {
          r.comments_checked++;
          summary.totals.instagram_comments_checked = (summary.totals.instagram_comments_checked || 0) + 1;
          const fromId = c.from?.id ? String(c.from.id) : null;
          if (fromId && fromId === igId) { summary.totals.skipped_self++; continue; }
          if ((c.replies?.data || []).some((x) => x.from?.id && String(x.from.id) === igId)) {
            if (!bucketOf("instagram_comments")[String(c.id)]) mark("instagram_comments", String(c.id), { avatar: slug, action: "already_replied" });
            summary.totals.already_processed++;
            continue;
          }
          const res = await handleComment({ platform: "instagram", bucket: "instagram_comments", id: c.id, text: c.text, author: c.username || c.from?.username || null, authorId: fromId, reply: (t) => ig.replyComment(c.id, t), extra: { media_id: String(m.id), timestamp: c.timestamp || null } });
          if (res) { r.actions.push(res.action); if (res.error) { r.errors.push(`reply ${c.id}: ${res.error}`); summary.totals.errors++; } }
        }
      }
      try {
        const convs = await ig.listConversations(igId, { limit: 10 });
        for (const conv of convs) {
          for (const m of conv.messages?.data || []) {
            r.dms_checked++;
            summary.totals.instagram_dms_checked = (summary.totals.instagram_dms_checked || 0) + 1;
            const fromId = m.from?.id ? String(m.from.id) : null;
            if (fromId && fromId === igId) { summary.totals.skipped_self++; continue; }
            const res = await handleDm({ platform: "instagram", bucket: "instagram_messages", id: m.id, text: m.message, author: m.from?.username || m.from?.name || null, authorId: fromId, send: (t) => ig.sendDm(igId, fromId, t), extra: { conversation_id: conv.id, timestamp: m.created_time || null } });
            if (res) { r.actions.push(res.action); if (res.error) { r.errors.push(`dm ${m.id}: ${res.error}`); summary.totals.errors++; } }
          }
        }
      } catch (e) { r.errors.push(`conversations: ${errMsg(e)}`); summary.totals.errors++; }
    } catch (e) { r.errors.push(errMsg(e)); summary.totals.errors++; }
  }

  // ---------------- LinkedIn ----------------
  if (fs.existsSync(tokenFile(slug, "linkedin")) && av.linkedin?.enabled !== false) {
    const r = { comments_checked: 0, actions: [], errors: [] };
    rep.linkedin = r;
    try {
      const li = h.clients.linkedin || new LinkedInClient();
      const me = av.linkedin?.author_urn || readToken(slug, "linkedin")?.person_urn || null;
      for (const urn of linkedinPostUrns(slug, av)) {
        let comments = [];
        try { comments = await li.listComments(slug, urn); } catch (e) { r.errors.push(`comments ${urn}: ${errMsg(e)}`); summary.totals.errors++; continue; }
        for (const c of comments) {
          r.comments_checked++;
          summary.totals.linkedin_comments_checked = (summary.totals.linkedin_comments_checked || 0) + 1;
          if (me && c.actor && c.actor === me) { summary.totals.skipped_self++; continue; }
          const id = c.comment_urn || c.comment_id;
          const res = await handleComment({ platform: "linkedin", bucket: "linkedin_comments", id, text: c.text, author: c.actor, authorId: c.actor, reply: (t) => li.replyComment(slug, urn, t, { actor: me || undefined, parentComment: c.comment_urn || undefined }), extra: { post_urn: urn, timestamp: c.created_at } });
          if (res) { r.actions.push(res.action); if (res.error) { r.errors.push(`reply ${id}: ${res.error}`); summary.totals.errors++; } }
        }
      }
    } catch (e) { r.errors.push(errMsg(e)); summary.totals.errors++; }
  }

  // ---------------- X ----------------
  if (fs.existsSync(tokenFile(slug, "x")) && av.x?.enabled !== false) {
    const r = { mentions_checked: 0, dms_checked: 0, actions: [], errors: [] };
    rep.x = r;
    try {
      const xc = h.clients.x || new XClient();
      const me = av.x?.user_id ? String(av.x.user_id) : (readToken(slug, "x")?.user_id ? String(readToken(slug, "x").user_id) : null);
      try {
        const mentions = await xc.listMentions(slug, me || undefined);
        for (const m of mentions) {
          r.mentions_checked++;
          summary.totals.x_mentions_checked = (summary.totals.x_mentions_checked || 0) + 1;
          if (me && m.author_id === me) { summary.totals.skipped_self++; continue; }
          const res = await handleComment({ platform: "x", bucket: "x_mentions", id: m.post_id, text: m.text, author: m.author, authorId: m.author_id, reply: (t) => xc.replyToPost(slug, m.post_id, t), extra: { conversation_id: m.conversation_id, timestamp: m.created_at } });
          if (res) { r.actions.push(res.action); if (res.error) { r.errors.push(`reply ${m.post_id}: ${res.error}`); summary.totals.errors++; } }
        }
      } catch (e) { r.errors.push(`mentions: ${errMsg(e)}`); summary.totals.errors++; }
      if (av.x?.dms !== false) {
        try {
          const events = await xc.listDmEvents(slug);
          for (const ev of events) {
            r.dms_checked++;
            summary.totals.x_dms_checked = (summary.totals.x_dms_checked || 0) + 1;
            if (me && ev.sender_id === me) { summary.totals.skipped_self++; continue; }
            const res = await handleDm({ platform: "x", bucket: "x_messages", id: ev.event_id, text: ev.text, author: ev.sender_id, authorId: ev.sender_id, send: (t) => xc.sendDm(slug, ev.sender_id, t), extra: { conversation_id: ev.conversation_id, timestamp: ev.created_at } });
            if (res) { r.actions.push(res.action); if (res.error) { r.errors.push(`dm ${ev.event_id}: ${res.error}`); summary.totals.errors++; } }
          }
        } catch (e) { r.errors.push(`dm_events: ${errMsg(e)}`); summary.totals.errors++; }
      }
    } catch (e) { r.errors.push(errMsg(e)); summary.totals.errors++; }
  }

  // ---------------- Threads ----------------
  if (fs.existsSync(tokenFile(slug, "threads")) && av.threads?.enabled !== false) {
    const r = { replies_checked: 0, actions: [], errors: [] };
    rep.threads = r;
    try {
      const th = h.clients.threads || new ThreadsClient();
      const uid = av.threads?.user_id || undefined;
      const posts = await th.listUserThreads(slug, uid, { limit: 10 });
      for (const p of posts) {
        let replies = [];
        try { replies = await th.listReplies(slug, p.id); } catch (e) { r.errors.push(`replies ${p.id}: ${errMsg(e)}`); summary.totals.errors++; continue; }
        for (const c of replies) {
          r.replies_checked++;
          summary.totals.threads_replies_checked = (summary.totals.threads_replies_checked || 0) + 1;
          if (c.is_reply_owned_by_me === true) { summary.totals.skipped_self++; continue; }
          const res = await handleComment({ platform: "threads", bucket: "threads_replies", id: c.id, text: c.text, author: c.username || null, authorId: c.username || null, reply: (t) => th.replyToThread(slug, c.id, t, { userId: uid }), extra: { media_id: String(p.id), timestamp: c.timestamp || null } });
          if (res) { r.actions.push(res.action); if (res.error) { r.errors.push(`reply ${c.id}: ${res.error}`); summary.totals.errors++; } }
        }
      }
    } catch (e) { r.errors.push(errMsg(e)); summary.totals.errors++; }
  }

  return rep;
}
