import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "breieros-social-"));
process.env.BREIEROS_SOCIAL_HISTORY = path.join(tmp, "history.jsonl");
process.env.BREIEROS_SOCIAL_TOKENS_DIR = path.join(tmp, "tokens");
process.env.GOOGLE_CLIENT_SECRETS_PATH = path.join(tmp, "fake-client.json");
process.env.META_SYSTEM_USER_TOKEN = "EAAfakeSystemUserTokenForTestsOnly0000";

// Configuração fictícia e isolada: os testes não usam accounts.json.
process.env.BREIEROS_SOCIAL_ACCOUNTS = path.join(tmp, "accounts-test.json");
process.env.BREIEROS_SOCIAL_STATE_DIR = path.join(tmp, "state");
fs.writeFileSync(process.env.BREIEROS_SOCIAL_ACCOUNTS, JSON.stringify({
  "avatars": {
    "meu-perfil": {
      "name": "Meu Perfil",
      "enabled": true,
      "facebook": {
        "page_id": "100001"
      },
      "youtube": {
        "channel_id": "UC_PERFIL_FICTICIO_1"
      },
      "auto_reply": {
        "enabled": true,
        "comment_rules": [
          {
            "id": "guia",
            "match": "word",
            "keywords": [
              "MORNING"
            ],
            "reply_comment": "Check your messages for the guide.",
            "yt_reply_comment": "Here is the quick ratio: 1:16.",
            "send_dm": true,
            "dm_text": "Try a 1:16 ratio."
          }
        ],
        "dm_rules": [],
        "fallback": "escalate_to_bot"
      }
    },
    "outro-perfil": {
      "name": "Outro Perfil",
      "enabled": true,
      "facebook": {
        "page_id": "100002"
      },
      "youtube": {
        "channel_id": "UC_PERFIL_FICTICIO_2"
      },
      "auto_reply": {
        "enabled": false
      }
    }
  }
}));

const { MetaClient } = await import("../src/meta_client.js");
const { YouTubeClient } = await import("../src/youtube_client.js");
const { publish } = await import("../src/publisher.js");
const { createServer } = await import("../src/server.js");
const { redact } = await import("../src/env.js");
const { readHistory } = await import("../src/history.js");

const video = path.join(tmp, "pilot.mp4");
fs.writeFileSync(video, Buffer.alloc(2048, 7));
fs.writeFileSync(process.env.GOOGLE_CLIENT_SECRETS_PATH, JSON.stringify({ installed: { client_id: "fake-id", client_secret: "fake-secret" } }));

function jsonResponse(obj, status = 200, headers = {}) {
  return new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json", ...headers } });
}

// ---------- Meta ----------
test("Meta: troca System User Token por Page Token e publica Reel em 3 passos", async () => {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const u = String(url);
    calls.push({ u, method: init.method, headers: init.headers });
    if (u.includes("/me/accounts")) return jsonResponse({ data: [{ id: "111", name: "Meu Perfil", access_token: "PAGE_TOKEN_FAKE" }] });
    if (u.includes("/111/video_reels") && u.includes("upload_phase=start")) return jsonResponse({ video_id: "999", upload_url: "https://rupload.facebook.com/video-upload/v21.0/999" });
    if (u.startsWith("https://rupload.facebook.com/")) {
      assert.equal(init.headers.Authorization, "OAuth PAGE_TOKEN_FAKE");
      assert.equal(init.headers.file_size, "2048");
      assert.equal(init.headers.offset, "0");
      return jsonResponse({ success: true });
    }
    if (u.includes("/111/video_reels") && u.includes("upload_phase=finish")) {
      assert.ok(u.includes("video_state=PUBLISHED"));
      assert.ok(u.includes("video_id=999"));
      return jsonResponse({ success: true });
    }
    throw new Error("URL inesperada: " + u);
  };
  const meta = new MetaClient({ fetchImpl });
  const r = await meta.publishFacebookReel("111", video, "Descrição teste");
  assert.equal(r.video_id, "999");
  assert.equal(r.url, "https://www.facebook.com/reel/999");
  assert.equal(calls.length, 4);
  // cache: segunda chamada não repete /me/accounts
  await meta.getPageToken("111");
  assert.equal(calls.filter((c) => c.u.includes("/me/accounts")).length, 1);
});

test("Meta: comentários, resposta, conversas e DM (Fase 3)", async () => {
  const seen = [];
  const fetchImpl = async (url, init = {}) => {
    const u = String(url);
    seen.push({ u, method: init.method, body: init.body });
    if (u.includes("/me/accounts")) return jsonResponse({ data: [{ id: "111", name: "P", access_token: "PT" }] });
    if (u.includes("/111/feed")) return jsonResponse({ data: [{ id: "111_1", permalink_url: "x", comments: { data: [{ id: "c1", message: "MORNING" }] } }] });
    if (u.includes("/c1/comments")) return jsonResponse({ id: "r1" });
    if (u.includes("/111/conversations")) return jsonResponse({ data: [{ id: "t1" }] });
    if (u.includes("/111/messages")) return jsonResponse({ message_id: "m1" });
    throw new Error("URL inesperada: " + u);
  };
  const meta = new MetaClient({ fetchImpl });
  const comments = await meta.listPageComments("111", "2026-12-01T00:00:00Z");
  assert.equal(comments[0].message, "MORNING");
  assert.equal(comments[0].post_id, "111_1");
  assert.ok(seen.find((s) => s.u.includes("/111/feed")).u.includes("since="));
  assert.equal((await meta.replyComment("111", "c1", "Oi")).id, "r1");
  assert.equal((await meta.listPageConversations("111"))[0].id, "t1");
  assert.equal((await meta.sendPageDm("111", "psid1", "Olá")).message_id, "m1");
  const dm = seen.find((s) => s.u.includes("/111/messages"));
  assert.deepEqual(JSON.parse(dm.body).recipient, { id: "psid1" });
});

test("Meta: erro da API é propagado sem vazar token", async () => {
  const fetchImpl = async () => jsonResponse({ error: { message: "Invalid OAuth access token EAAfakeSystemUserTokenForTestsOnly0000", code: 190 } }, 400);
  const meta = new MetaClient({ fetchImpl });
  await assert.rejects(() => meta.listPages(), (e) => {
    assert.ok(!e.message.includes("EAAfakeSystemUserTokenForTestsOnly0000"));
    assert.equal(e.code, 190);
    return true;
  });
});

// ---------- YouTube ----------
function seedYouTubeToken(slug) {
  fs.mkdirSync(process.env.BREIEROS_SOCIAL_TOKENS_DIR, { recursive: true });
  fs.writeFileSync(path.join(process.env.BREIEROS_SOCIAL_TOKENS_DIR, slug + ".youtube.json"), JSON.stringify({ refresh_token: "rt-fake" }));
}

test("YouTube: upload retomável de Short com #Shorts", async () => {
  seedYouTubeToken("meu-perfil");
  let metaSent;
  const fetchImpl = async (url, init = {}) => {
    const u = String(url);
    if (u === "https://oauth2.googleapis.com/token") return jsonResponse({ access_token: "ya29.fake", expires_in: 3600 });
    if (u.startsWith("https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable")) {
      metaSent = JSON.parse(init.body);
      return new Response("", { status: 200, headers: { location: "https://upload.example/session1" } });
    }
    if (u === "https://upload.example/session1") {
      assert.equal(init.method, "PUT");
      return jsonResponse({ id: "abc123", snippet: { title: metaSent.snippet.title, channelId: "UC1" }, status: { privacyStatus: "public" } });
    }
    throw new Error("URL inesperada: " + u);
  };
  const yt = new YouTubeClient({ fetchImpl });
  const r = await yt.publishYouTubeShort("meu-perfil", video, "My first sample video", "Comment MORNING", ["morning"], "public");
  assert.equal(r.video_id, "abc123");
  assert.equal(r.url, "https://www.youtube.com/shorts/abc123");
  assert.ok(metaSent.snippet.description.includes("#Shorts"));
  assert.ok(metaSent.snippet.tags.includes("Shorts"));
  assert.equal(metaSent.status.privacyStatus, "public");
});

test("YouTube: comentários e resposta (Fase 3)", async () => {
  seedYouTubeToken("outro-perfil");
  const fetchImpl = async (url, init = {}) => {
    const u = String(url);
    if (u === "https://oauth2.googleapis.com/token") return jsonResponse({ access_token: "ya29.fake", expires_in: 3600 });
    if (u.includes("/commentThreads")) return jsonResponse({ items: [{ id: "th1", snippet: { totalReplyCount: 0, topLevelComment: { id: "cm1", snippet: { authorDisplayName: "Ana", textDisplay: "ERVAS", publishedAt: "2026-12-29T00:00:00Z" } } } }] });
    if (u.includes("/youtube/v3/comments?part=snippet")) {
      assert.equal(JSON.parse(init.body).snippet.parentId, "cm1");
      return jsonResponse({ id: "rep1" });
    }
    throw new Error("URL inesperada: " + u);
  };
  const yt = new YouTubeClient({ fetchImpl });
  const list = await yt.listVideoComments("outro-perfil", "vid1");
  assert.equal(list[0].comment_id, "cm1");
  assert.equal((await yt.replyYouTubeComment("outro-perfil", "cm1", "Sent!")).id, "rep1");
});

test("YouTube: avatar sem autorização dá erro claro", async () => {
  const yt = new YouTubeClient({ fetchImpl: async () => { throw new Error("não deveria chamar"); } });
  await assert.rejects(() => yt.getAccessToken("avatar-sem-token"), /auth-channel/);
});

// ---------- Publisher / dry-run ----------
test("publish dry-run dos pilotos não chama rede e grava histórico", async () => {
  const r = await publish({ avatar: "meu-perfil", video_path: video, targets: ["facebook", "youtube"], dry_run: true });
  assert.equal(r.ok, true);
  assert.equal(r.results.length, 2);
  assert.ok(r.results.every((x) => x.status === "dry_run"));
  const hist = readHistory({ avatar: "meu-perfil" });
  assert.ok(hist.length >= 2);
});

test("publish com vídeo inexistente retorna erro por destino", async () => {
  const r = await publish({ avatar: "outro-perfil", video_path: path.join(tmp, "nao-existe.mp4"), dry_run: true });
  assert.equal(r.ok, false);
  assert.ok(r.results.every((x) => x.status === "error"));
});

test("publish real (mock) usa clientes injetados", async () => {
  const meta = { publishFacebookReel: async (pageId) => ({ platform: "facebook", page_id: pageId, video_id: "1" }) };
  const youtube = { publishYouTubeShort: async (slug) => ({ platform: "youtube", avatar: slug, video_id: "2" }) };
  const r = await publish({ avatar: "outro-perfil", video_path: video }, { meta, youtube });
  const fb = r.results.find((x) => x.target === "facebook");
  const yt = r.results.find((x) => x.target === "youtube");
  assert.equal(fb.status, "published");
  assert.equal(fb.page_id, "100002");
  assert.equal(yt.status, "published");
});

// ---------- Servidor ----------
let server, base;
before(async () => {
  server = createServer();
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  base = "http://127.0.0.1:" + server.address().port;
});
after(() => server.close());

test("HTTP: /health, /accounts, /publish dry-run, 404", async () => {
  const h = await (await fetch(base + "/health")).json();
  assert.equal(h.ok, true);
  const a = await (await fetch(base + "/accounts")).json();
  assert.ok(a.accounts["meu-perfil"]);
  assert.ok(a.accounts["outro-perfil"]);
  const p = await fetch(base + "/publish", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ avatar: "outro-perfil", video_path: video, dry_run: true }) });
  assert.equal(p.status, 200);
  const pj = await p.json();
  assert.equal(pj.dry_run, true);
  assert.equal((await fetch(base + "/nada")).status, 404);
});

test("redact esconde tokens", () => {
  const s = redact("x access_token=EAAabc123&y Authorization? OAuth EAAzzzzzzzzzzzzzzzzzzzzzzz ya29.a0AfB_byC GOCSPX-abc");
  assert.ok(!s.includes("EAAabc123"));
  assert.ok(!s.includes("ya29.a0AfB_byC"));
  assert.ok(!s.includes("GOCSPX-abc"));
});


// ---------- Fase 3: worker de comentários e DMs ----------
process.env.BREIEROS_SOCIAL_STATE_DIR = path.join(tmp, "state");
const worker = await import("../src/worker.js");

const PAGE = "100001";
const CH = "UC_PERFIL_FICTICIO_1";

function mockMeta({ comments = {}, conversations = [] } = {}) {
  const calls = { replies: [], privateReplies: [], dms: [], gets: [] };
  return {
    calls,
    async getPageToken() { return "PT"; },
    async graph(method, pathname) {
      calls.gets.push(pathname);
      if (pathname === "/" + PAGE + "/posts") return { data: [{ id: PAGE + "_p1" }] };
      if (pathname === "/" + PAGE + "/video_reels") return { data: [{ id: "reel1" }, { id: PAGE + "_p1" }] };
      const m = pathname.match(/^\/(.+)\/comments$/);
      if (m) return { data: comments[m[1]] || [] };
      throw new Error("GET inesperado " + pathname);
    },
    async listPageConversations() { return conversations; },
    async replyComment(pageId, cid, text) { calls.replies.push({ pageId, cid, text }); return { id: "r_" + cid }; },
    async privateReplyToComment(pageId, cid, text) { calls.privateReplies.push({ pageId, cid, text }); return { message_id: "pm_" + cid }; },
    async sendPageDm(pageId, psid, text) { calls.dms.push({ pageId, psid, text }); return { message_id: "dm_" + psid }; },
  };
}
function mockYouTube(threads = []) {
  const calls = { replies: [], lists: 0 };
  return {
    calls,
    async listChannelCommentThreads(slug, channelId) { calls.lists++; assert.equal(channelId, CH); return threads; },
    async replyYouTubeComment(slug, cid, text) { calls.replies.push({ slug, cid, text }); return { id: "yr_" + cid }; },
  };
}
function resetState() { fs.rmSync(process.env.BREIEROS_SOCIAL_STATE_DIR, { recursive: true, force: true }); }

test("Worker: palavra-chave responde comentário FB + DM privado, e YouTube com yt_reply_comment", async () => {
  resetState();
  const meta = mockMeta({ comments: { [PAGE + "_p1"]: [{ id: "fbc1", from: { id: "u1", name: "John" }, message: "MORNING please!" }] } });
  const yt = mockYouTube([{ thread_id: "t1", comment_id: "ytc1", author: "Mary", author_channel_id: "UCviewer", text: "morning!", replies: [] }]);
  const r = await worker.runWorkerOnce({ avatar: "meu-perfil", meta, youtube: yt });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(meta.calls.replies.length, 1);
  assert.equal(meta.calls.replies[0].cid, "fbc1");
  assert.match(meta.calls.replies[0].text, /Check your messages/);
  assert.equal(meta.calls.privateReplies.length, 1);
  assert.match(meta.calls.privateReplies[0].text, /1:16/);
  assert.equal(yt.calls.replies.length, 1);
  assert.match(yt.calls.replies[0].text, /quick ratio/);
  assert.equal(r.totals.replied, 2);
  assert.equal(r.totals.dms_sent, 1);
  // objeto duplicado (post e reel) só é lido uma vez
  assert.equal(meta.calls.gets.filter((g) => g === "/" + PAGE + "_p1/comments").length, 1);
  const st = worker.loadProcessed();
  assert.ok(st.facebook_comments.fbc1);
  assert.ok(st.youtube_comments.ytc1);
});

test("Worker: deduplicação — segundo ciclo não responde de novo", async () => {
  const meta = mockMeta({ comments: { reel1: [{ id: "fbc1", from: { id: "u1", name: "John" }, message: "MORNING" }] } });
  const yt = mockYouTube([{ comment_id: "ytc1", author_channel_id: "UCviewer", text: "MORNING", replies: [] }]);
  const r = await worker.runWorkerOnce({ avatar: "meu-perfil", meta, youtube: yt });
  assert.equal(meta.calls.replies.length, 0);
  assert.equal(meta.calls.privateReplies.length, 0);
  assert.equal(yt.calls.replies.length, 0);
  assert.equal(r.totals.already_processed, 2);
});

test("Worker: ignora comentários/DMs da própria Página e do próprio canal (sem loop)", async () => {
  resetState();
  const meta = mockMeta({
    comments: { reel1: [
      { id: "self1", from: { id: PAGE, name: "Meu Perfil" }, message: "MORNING" },
      { id: "self2", from: { id: PAGE, name: "Meu Perfil" }, message: "Thanks everyone" },
    ] },
    conversations: [{ id: "conv1", messages: { data: [{ id: "mself", from: { id: PAGE, name: "Meu Perfil" }, message: "Here you go" }] } }],
  });
  const yt = mockYouTube([
    { comment_id: "ytself", author_channel_id: CH, text: "MORNING", replies: [] },
    { comment_id: "ytdone", author_channel_id: "UCviewer", text: "MORNING", replies: [{ comment_id: "yr", author_channel_id: CH, text: "done" }] },
  ]);
  const r = await worker.runWorkerOnce({ avatar: "meu-perfil", meta, youtube: yt });
  assert.equal(meta.calls.replies.length, 0);
  assert.equal(yt.calls.replies.length, 0);
  assert.equal(r.totals.skipped_self, 4);
  assert.equal(r.totals.escalated, 0);
  assert.equal(worker.readEscalations().length, 0);
});

test("Worker: comentário sem regra e DM vão para escalations.jsonl como pending; dry-run não grava", async () => {
  resetState();
  const comments = { reel1: [{ id: "fbq1", from: { id: "u9", name: "Ann" }, message: "Which grinder do you use?" }] };
  const conversations = [{ id: "conv2", messages: { data: [{ id: "dm1", from: { id: "u9", name: "Ann" }, message: "Hello there" }] } }];
  const dry = await worker.runWorkerOnce({ avatar: "meu-perfil", dryRun: true, meta: mockMeta({ comments, conversations }), youtube: mockYouTube([{ comment_id: "ytq1", author: "Bob", author_channel_id: "UCbob", text: "Nice video", replies: [] }]) });
  assert.equal(dry.dry_run, true);
  assert.equal(dry.totals.escalated, 3);
  assert.equal(worker.readEscalations().length, 0);
  assert.equal(fs.existsSync(worker.processedPath()), false);

  const meta = mockMeta({ comments, conversations });
  const r = await worker.runWorkerOnce({ avatar: "meu-perfil", meta, youtube: mockYouTube([{ comment_id: "ytq1", author: "Bob", author_channel_id: "UCbob", text: "Nice video", replies: [] }]) });
  assert.equal(r.totals.escalated, 3);
  assert.equal(meta.calls.replies.length, 0);
  const esc = worker.readEscalations({ pendingOnly: true });
  assert.equal(esc.length, 3);
  assert.ok(esc.every((e) => e.status === "pending" && e.avatar === "meu-perfil"));
  assert.deepEqual(esc.map((e) => e.platform + ":" + e.kind).sort(), ["facebook:comment", "facebook:dm", "youtube:comment"]);
  const dm = esc.find((e) => e.kind === "dm");
  assert.equal(dm.author_id, "u9");
  // segundo ciclo: nada duplicado
  const r2 = await worker.runWorkerOnce({ avatar: "meu-perfil", meta: mockMeta({ comments, conversations }), youtube: mockYouTube([]) });
  assert.equal(r2.totals.escalated, 0);
  assert.equal(worker.readEscalations().length, 3);
});

test("Worker: falha no DM privado cai para DM por PSID e registra erro sem repetir resposta", async () => {
  resetState();
  const meta = mockMeta({ comments: { reel1: [{ id: "fbg", from: { id: "u5", name: "Kim" }, message: "ervas" }] } });
  meta.privateReplyToComment = async () => { throw new Error("janela restrita"); };
  // o primeiro perfil usa a regra MORNING -> usa comentário MORNING
  const meta2 = mockMeta({ comments: { reel1: [{ id: "fbm", from: { id: "u5", name: "Kim" }, message: "MORNING" }] } });
  meta2.privateReplyToComment = async () => { throw new Error("janela restrita"); };
  const r = await worker.runWorkerOnce({ avatar: "meu-perfil", meta: meta2, youtube: mockYouTube([]) });
  assert.equal(meta2.calls.dms.length, 1);
  assert.equal(meta2.calls.dms[0].psid, "u5");
  assert.equal(r.avatars["meu-perfil"].facebook.actions[0].dm, "sent_via_psid");
});

test("HTTP: GET /escalations e POST /reply-comment marca escalação como replied; POST /send-dm idem", async () => {
  const srv = createServer({
    meta: { replyComment: async () => ({ id: "manual_r" }), sendPageDm: async () => ({ message_id: "manual_dm" }) },
    youtube: { replyYouTubeComment: async () => ({ id: "manual_y" }) },
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const b = "http://127.0.0.1:" + srv.address().port;
  resetState();
  await worker.runWorkerOnce({ avatar: "meu-perfil", meta: mockMeta({ comments: { reel1: [{ id: "fbq1", from: { id: "u9", name: "Ann" }, message: "Which grinder do you use?" }] }, conversations: [{ id: "conv2", messages: { data: [{ id: "dm1", from: { id: "u9", name: "Ann" }, message: "Hello there" }] } }] }), youtube: mockYouTube([{ comment_id: "ytq1", author: "Bob", author_channel_id: "UCbob", text: "Nice video", replies: [] }]) });
  try {
    const list = await (await fetch(b + "/escalations?avatar=meu-perfil")).json();
    assert.equal(list.escalations.length, 3);
    const rc = await fetch(b + "/reply-comment", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ avatar: "meu-perfil", platform: "facebook", id: "fbq1", text: "A sample answer." }) });
    assert.equal(rc.status, 200);
    const rcj = await rc.json();
    assert.equal(rcj.escalations_marked_replied, 1);
    const dm = await fetch(b + "/send-dm", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ avatar: "meu-perfil", recipient: "u9", text: "Hello Ann!" }) });
    assert.equal((await dm.json()).escalations_marked_replied, 1);
    const pending = await (await fetch(b + "/escalations")).json();
    assert.deepEqual(pending.escalations.map((e) => e.item_id), ["ytq1"]);
    const all = await (await fetch(b + "/escalations?all=1")).json();
    assert.equal(all.escalations.filter((e) => e.status === "replied").length, 2);
  } finally {
    srv.close();
  }
});

test("keywordMatches: palavra inteira, sem diferenciar maiúsculas", () => {
  assert.equal(worker.keywordMatches("Morning!", "MORNING"), true);
  assert.equal(worker.keywordMatches("good morning, sir", "MORNING"), true);
  assert.equal(worker.keywordMatches("mornings are hard", "MORNING"), false);
  assert.equal(worker.keywordMatches("#ERVAS", "ERVAS"), true);
});
