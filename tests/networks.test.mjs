// Testes das redes adicionais e do orquestrador de onboarding. Tudo com HTTP simulado (sem APIs reais).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "breieros-social-redes-"));
const accountsFile = path.join(tmp, "accounts.json");
process.env.BREIEROS_SOCIAL_ACCOUNTS = accountsFile;
process.env.BREIEROS_SOCIAL_HISTORY = path.join(tmp, "history.jsonl");
process.env.BREIEROS_SOCIAL_TOKENS_DIR = path.join(tmp, "tokens");
process.env.BREIEROS_SOCIAL_STATE_DIR = path.join(tmp, "state");
process.env.META_SYSTEM_USER_TOKEN = "EAAfakeSystemUserTokenForTestsOnly0000";
process.env.TIKTOK_CLIENT_KEY = "tk-key";
process.env.TIKTOK_CLIENT_SECRET = "tk-secret";
process.env.LINKEDIN_CLIENT_ID = "li-id";
process.env.LINKEDIN_CLIENT_SECRET = "li-secret";
process.env.X_CLIENT_ID = "x-id";
process.env.THREADS_APP_ID = "th-id";
process.env.THREADS_APP_SECRET = "th-secret";

const baseAccounts = {
  defaults: { youtube_privacy: "public" },
  avatars: {
    "perfil-a": {
      name: "Perfil A", enabled: true,
      facebook: { page_id: "1001" },
      instagram: { ig_user_id: "2002" },
      youtube: { channel_id: null },
      auto_reply: { enabled: true, comment_rules: [{ id: "guia", match: "word", keywords: ["GUIA"], reply_comment: "Te mandei!" }], dm_rules: [{ id: "oi", match: "word", keywords: ["OI"], reply_dm: "Olá!" }], fallback: "escalate_to_bot" },
    },
    "perfil-b": { name: "Perfil B", enabled: true, facebook: { page_id: "1003" }, instagram: { ig_user_id: null }, youtube: { channel_id: null }, auto_reply: { enabled: true, comment_rules: [], dm_rules: [] } },
    "perfil-existente": { name: "Existente", enabled: true, facebook: { page_id: "1004" }, auto_reply: { enabled: false } },
  },
};
fs.writeFileSync(accountsFile, JSON.stringify(baseAccounts, null, 2));

const { MetaClient } = await import("../src/meta_client.js");
const { InstagramClient } = await import("../src/instagram_client.js");
const { TikTokClient } = await import("../src/tiktok_client.js");
const { LinkedInClient } = await import("../src/linkedin_client.js");
const { XClient } = await import("../src/x_client.js");
const { ThreadsClient } = await import("../src/threads_client.js");
const { publish } = await import("../src/publisher.js");
const worker = await import("../src/worker.js");
const onboarding = await import("../src/onboarding.js");
const { createServer } = await import("../src/server.js");

const video = path.join(tmp, "v.mp4");
fs.writeFileSync(video, Buffer.alloc(4096, 3));
const image = path.join(tmp, "foto.jpg");
fs.writeFileSync(image, Buffer.alloc(1024, 5));
const tokensDir = process.env.BREIEROS_SOCIAL_TOKENS_DIR;
fs.mkdirSync(tokensDir, { recursive: true });
const seed = (slug, net, data) => fs.writeFileSync(path.join(tokensDir, `${slug}.${net}.json`), JSON.stringify(data));

function jsonResponse(obj, status = 200, headers = {}) {
  return new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json", ...headers } });
}
const pagesMock = (u) => u.includes("/me/accounts") ? jsonResponse({ data: [{ id: "1001", name: "A", access_token: "PT" }] }) : null;

// ---------- Facebook Feed ----------
test("Facebook Feed: vídeo (/videos), foto (/photos) e texto/link (/feed)", async () => {
  const seen = [];
  const fetchImpl = async (url, init = {}) => {
    const u = String(url);
    seen.push({ u, method: init.method, body: init.body });
    const p = pagesMock(u); if (p) return p;
    if (u.endsWith("/1001/videos")) { assert.ok(init.body instanceof FormData); assert.ok(init.body.get("source")); return jsonResponse({ id: "v1" }); }
    if (u.endsWith("/1001/photos")) { assert.ok(init.body instanceof FormData); assert.equal(init.body.get("caption"), "Legenda"); return jsonResponse({ id: "ph1", post_id: "1001_ph1" }); }
    if (u.includes("/1001/feed")) return jsonResponse({ id: "1001_f1" });
    throw new Error("URL inesperada: " + u);
  };
  const meta = new MetaClient({ fetchImpl });
  const v = await meta.publishFacebookFeedVideo("1001", video, "desc", { title: "t" });
  assert.equal(v.video_id, "v1");
  assert.equal(v.kind, "feed_video");
  const p = await meta.publishFacebookPhoto("1001", { photoPath: image, caption: "Legenda" });
  assert.equal(p.post_id, "1001_ph1");
  const t = await meta.publishFacebookFeedPost("1001", "Olá feed", { link: "https://example.com" });
  assert.equal(t.post_id, "1001_f1");
  const feedCall = seen.find((s) => s.u.includes("/1001/feed"));
  assert.ok(feedCall.u.includes("link=https"));
});

test("publish --type feed/photo/text no Facebook usa os métodos do Feed; reel continua padrão", async () => {
  const calls = [];
  const meta = {
    publishFacebookReel: async () => { calls.push("reel"); return { video_id: "r" }; },
    publishFacebookFeedVideo: async () => { calls.push("feed"); return { video_id: "f" }; },
    publishFacebookPhoto: async (pid, o) => { calls.push("photo:" + (o.photoPath ? "file" : "url")); return { photo_id: "p" }; },
    publishFacebookFeedPost: async (pid, msg) => { calls.push("text:" + msg); return { post_id: "t" }; },
  };
  let r = await publish({ avatar: "perfil-a", video_path: video, targets: "facebook" }, { meta });
  assert.equal(r.ok, true);
  r = await publish({ avatar: "perfil-a", video_path: video, targets: "facebook", type: "feed" }, { meta });
  r = await publish({ avatar: "perfil-a", video_path: image, targets: "facebook", type: "photo" }, { meta });
  r = await publish({ avatar: "perfil-a", targets: "facebook", type: "text", text: "Oi" }, { meta });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(calls, ["reel", "feed", "photo:file", "text:Oi"]);
});

// ---------- Instagram ----------
test("Instagram: Reel, imagem e carrossel (container -> FINISHED -> media_publish)", async () => {
  const created = [];
  let n = 0;
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(String(url));
    const p = pagesMock(u.href); if (p) return p;
    if (u.pathname.endsWith("/2002/media") && init.method === "POST") { created.push(Object.fromEntries(u.searchParams)); return jsonResponse({ id: "c" + (++n) }); }
    if (u.searchParams.get("fields") === "status_code,status") return jsonResponse({ status_code: "FINISHED" });
    if (u.pathname.endsWith("/2002/media_publish")) return jsonResponse({ id: "m" + u.searchParams.get("creation_id") });
    if (u.searchParams.get("fields") === "permalink") return jsonResponse({ permalink: "https://www.instagram.com/p/x/" });
    throw new Error("URL inesperada: " + u.href);
  };
  const meta = new MetaClient({ fetchImpl });
  const ig = new InstagramClient({ meta, pageId: "1001", fetchImpl, pollIntervalMs: 0 });
  const reel = await ig.publishReel("2002", "https://cdn.example/v.mp4", "cap");
  assert.equal(reel.kind, "reel");
  assert.equal(created[0].media_type, "REELS");
  const img = await ig.publishImage("2002", "https://cdn.example/i.jpg", "cap");
  assert.equal(img.kind, "image");
  const car = await ig.publishCarousel("2002", ["https://cdn.example/1.jpg", "https://cdn.example/2.jpg"], "cap");
  assert.equal(car.kind, "carousel");
  assert.equal(car.children.length, 2);
  assert.ok(created.find((c) => c.media_type === "CAROUSEL" && c.children === "c3,c4"));
  await assert.rejects(() => ig.publishCarousel("2002", ["https://cdn.example/1.jpg"], "x"), /2 a 10/);
});

test("Instagram: comentários, resposta, conversas e DM", async () => {
  const fetchImpl = async (url, init = {}) => {
    const u = String(url);
    if (u.includes("/m1/comments")) return jsonResponse({ data: [{ id: "ic1", text: "GUIA", username: "ana" }] });
    if (u.includes("/ic1/replies")) { assert.equal(JSON.parse(init.body).message, "ok"); return jsonResponse({ id: "ir1" }); }
    if (u.includes("/2002/conversations")) return jsonResponse({ data: [{ id: "cv" }] });
    if (u.includes("/2002/messages")) { assert.deepEqual(JSON.parse(init.body).recipient, { id: "u5" }); return jsonResponse({ message_id: "dm" }); }
    throw new Error("URL inesperada: " + u);
  };
  const ig = new InstagramClient({ fetchImpl, accessToken: "T" });
  assert.equal((await ig.listMediaComments("m1"))[0].id, "ic1");
  assert.equal((await ig.replyComment("ic1", "ok")).id, "ir1");
  assert.equal((await ig.listConversations("2002"))[0].id, "cv");
  assert.equal((await ig.sendDm("2002", "u5", "oi")).message_id, "dm");
});

// ---------- TikTok ----------
test("TikTok: init FILE_UPLOAD em chunks + PUT + status PUBLISH_COMPLETE; refresh automático", async () => {
  seed("perfil-a", "tiktok", { access_token: "old", refresh_token: "rt", expires_at: Date.now() - 1000 });
  const puts = [];
  let refreshed = false;
  const fetchImpl = async (url, init = {}) => {
    const u = String(url);
    if (u.includes("/v2/oauth/token/")) { refreshed = true; assert.ok(String(init.body).includes("grant_type=refresh_token")); return jsonResponse({ access_token: "new", refresh_token: "rt2", expires_in: 86400 }); }
    if (u.endsWith("/v2/post/publish/video/init/")) {
      assert.equal(init.headers.Authorization, "Bearer new");
      const b = JSON.parse(init.body);
      assert.equal(b.source_info.source, "FILE_UPLOAD");
      assert.equal(b.source_info.video_size, 4096);
      return jsonResponse({ data: { publish_id: "p1", upload_url: "https://upload.tiktok.example/u1" }, error: { code: "ok" } });
    }
    if (u === "https://upload.tiktok.example/u1") { puts.push(init.headers["Content-Range"]); return new Response("", { status: 201 }); }
    if (u.endsWith("/v2/post/publish/status/fetch/")) return jsonResponse({ data: { status: "PUBLISH_COMPLETE" }, error: { code: "ok" } });
    throw new Error("URL inesperada: " + u);
  };
  const tt = new TikTokClient({ fetchImpl, pollIntervalMs: 0 });
  const r = await tt.publishVideo("perfil-a", { videoPath: video, title: "oi" });
  assert.equal(refreshed, true);
  assert.equal(r.publish_id, "p1");
  assert.equal(r.status, "PUBLISH_COMPLETE");
  assert.deepEqual(puts, ["bytes 0-4095/4096"]);
  const saved = JSON.parse(fs.readFileSync(path.join(tokensDir, "perfil-a.tiktok.json"), "utf8"));
  assert.equal(saved.refresh_token, "rt2");
});

test("TikTok: PULL_FROM_URL e avatar sem autorização dá erro claro", async () => {
  seed("perfil-b", "tiktok", { access_token: "tok", expires_at: Date.now() + 100000 });
  const fetchImpl = async (url, init = {}) => {
    const u = String(url);
    if (u.endsWith("/video/init/")) { assert.equal(JSON.parse(init.body).source_info.source, "PULL_FROM_URL"); return jsonResponse({ data: { publish_id: "p2" }, error: { code: "ok" } }); }
    if (u.endsWith("/status/fetch/")) return jsonResponse({ data: { status: "PUBLISH_COMPLETE" } });
    throw new Error("URL inesperada: " + u);
  };
  const tt = new TikTokClient({ fetchImpl, pollIntervalMs: 0 });
  assert.equal((await tt.publishVideo("perfil-b", { videoUrl: "https://cdn.example/v.mp4" })).source, "PULL_FROM_URL");
  await assert.rejects(() => tt.publishVideo("perfil-existente", { videoPath: video }), /auth-tiktok/);
});

// ---------- LinkedIn ----------
test("LinkedIn: post de texto, imagem (initializeUpload + PUT) e comentários", async () => {
  seed("perfil-a", "linkedin", { access_token: "li", expires_at: Date.now() + 1e9, person_urn: "urn:li:person:abc" });
  const posts = [];
  const fetchImpl = async (url, init = {}) => {
    const u = String(url);
    assert.equal(init.headers["LinkedIn-Version"] ?? "202411", "202411");
    if (u.endsWith("/rest/posts")) { posts.push(JSON.parse(init.body)); return new Response("", { status: 201, headers: { "x-restli-id": "urn:li:share:77" } }); }
    if (u.includes("/rest/images?action=initializeUpload")) { assert.equal(JSON.parse(init.body).initializeUploadRequest.owner, "urn:li:person:abc"); return jsonResponse({ value: { uploadUrl: "https://upload.linkedin.example/i", image: "urn:li:image:1" } }); }
    if (u === "https://upload.linkedin.example/i") { assert.equal(init.method, "PUT"); return new Response("", { status: 201 }); }
    if (u.includes("/rest/socialActions/") && init.method === "GET") return jsonResponse({ elements: [{ id: "c9", actor: "urn:li:person:zzz", message: { text: "GUIA" } }] });
    if (u.includes("/rest/socialActions/") && init.method === "POST") { assert.equal(JSON.parse(init.body).actor, "urn:li:person:abc"); return jsonResponse({ id: "r9" }); }
    throw new Error("URL inesperada: " + u);
  };
  const li = new LinkedInClient({ fetchImpl });
  const t = await li.publishPost("perfil-a", { text: "Olá rede", type: "text" });
  assert.equal(t.post_urn, "urn:li:share:77");
  const i = await li.publishPost("perfil-a", { text: "foto", mediaPath: image });
  assert.equal(i.kind, "image");
  assert.equal(posts[1].content.media.id, "urn:li:image:1");
  const c = await li.listComments("perfil-a", "urn:li:share:77");
  assert.equal(c[0].text, "GUIA");
  assert.equal((await li.replyComment("perfil-a", "urn:li:share:77", "ok")).id, "r9");
});

test("LinkedIn: vídeo em partes (initializeUpload -> PUT partes -> finalizeUpload)", async () => {
  const steps = [];
  const fetchImpl = async (url, init = {}) => {
    const u = String(url);
    if (u.endsWith("/rest/posts")) { steps.push("post:" + JSON.parse(init.body).content.media.id); return new Response("", { status: 201, headers: { "x-restli-id": "urn:li:ugcPost:5" } }); }
    if (u.includes("/rest/videos?action=initializeUpload")) return jsonResponse({ value: { video: "urn:li:video:9", uploadToken: "", uploadInstructions: [{ uploadUrl: "https://up.example/1", firstByte: 0, lastByte: 2047 }, { uploadUrl: "https://up.example/2", firstByte: 2048, lastByte: 4095 }] } });
    if (u.startsWith("https://up.example/")) { steps.push("part" + init.body.length); return new Response("", { status: 200, headers: { etag: "e" + u.slice(-1) } }); }
    if (u.includes("finalizeUpload")) { assert.deepEqual(JSON.parse(init.body).finalizeUploadRequest.uploadedPartIds, ["e1", "e2"]); steps.push("finalize"); return jsonResponse({}); }
    throw new Error("URL inesperada: " + u);
  };
  const li = new LinkedInClient({ fetchImpl });
  const r = await li.publishPost("perfil-a", { text: "vídeo", mediaPath: video });
  assert.equal(r.kind, "video");
  assert.deepEqual(steps, ["part2048", "part2048", "finalize", "post:urn:li:video:9"]);
});

// ---------- X ----------
test("X: post com imagem, menções, resposta e DMs; refresh com PKCE client", async () => {
  seed("perfil-a", "x", { access_token: "xold", refresh_token: "xr", expires_at: Date.now() - 5, user_id: "900" });
  const tweets = [];
  const fetchImpl = async (url, init = {}) => {
    const u = String(url);
    if (u.endsWith("/2/oauth2/token")) return jsonResponse({ access_token: "xnew", refresh_token: "xr2", expires_in: 7200 });
    if (u.endsWith("/2/media/upload") && init.method === "POST") { assert.equal(init.headers.Authorization, "Bearer xnew"); return jsonResponse({ data: { id: "med1" } }); }
    if (u.endsWith("/2/tweets")) { tweets.push(JSON.parse(init.body)); return jsonResponse({ data: { id: "t" + tweets.length, text: "x" } }); }
    if (u.includes("/2/users/900/mentions")) return jsonResponse({ data: [{ id: "men1", text: "@a GUIA", author_id: "111" }], includes: { users: [{ id: "111", username: "bob" }] } });
    if (u.includes("/2/dm_events")) return jsonResponse({ data: [{ id: "d1", text: "OI", sender_id: "111" }] });
    if (u.includes("/2/dm_conversations/with/111/messages")) return jsonResponse({ data: { dm_event_id: "d2" } });
    throw new Error("URL inesperada: " + u);
  };
  const xc = new XClient({ fetchImpl });
  const p = await xc.publishPost("perfil-a", { text: "foto", mediaPath: image });
  assert.deepEqual(tweets[0].media.media_ids, ["med1"]);
  assert.equal(p.post_id, "t1");
  const m = await xc.listMentions("perfil-a");
  assert.equal(m[0].author, "bob");
  await xc.replyToPost("perfil-a", "men1", "Valeu");
  assert.deepEqual(tweets[1].reply, { in_reply_to_tweet_id: "men1" });
  assert.equal((await xc.listDmEvents("perfil-a"))[0].event_id, "d1");
  assert.equal((await xc.sendDm("perfil-a", "111", "Olá!")).data.dm_event_id, "d2");
});

// ---------- Threads ----------
test("Threads: texto, imagem, carrossel e respostas (reply_to_id)", async () => {
  seed("perfil-a", "threads", { access_token: "th", expires_at: Date.now() + 50 * 86400000, user_id: "3003" });
  const containers = [];
  let n = 0;
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(String(url));
    if (u.pathname === "/v1.0/3003/threads") { containers.push(Object.fromEntries(u.searchParams)); return jsonResponse({ id: "tc" + (++n) }); }
    if (u.pathname === "/v1.0/3003/threads_publish") return jsonResponse({ id: "tp" + u.searchParams.get("creation_id") });
    if (u.searchParams.get("fields") === "status,error_message") return jsonResponse({ status: "FINISHED" });
    if (u.searchParams.get("fields") === "permalink") return jsonResponse({ permalink: "https://www.threads.net/t/x" });
    if (u.pathname === "/v1.0/3003/threads" || u.pathname.endsWith("/threads")) return jsonResponse({ data: [] });
    if (u.pathname === "/v1.0/tp1/replies") return jsonResponse({ data: [{ id: "tr1", text: "GUIA", username: "bia" }] });
    throw new Error("URL inesperada: " + u.href + " " + init.method);
  };
  const th = new ThreadsClient({ fetchImpl, pollIntervalMs: 0 });
  assert.equal((await th.publish("perfil-a", { type: "text", text: "oi" })).kind, "text");
  assert.equal(containers[0].media_type, "TEXT");
  assert.equal((await th.publish("perfil-a", { type: "image", mediaUrl: "https://cdn.example/i.jpg", text: "img" })).kind, "image");
  const car = await th.publish("perfil-a", { type: "carousel", mediaUrls: ["https://cdn.example/1.jpg", "https://cdn.example/2.jpg"] });
  assert.equal(car.kind, "carousel");
  assert.ok(containers.find((c) => c.media_type === "CAROUSEL"));
  assert.equal((await th.listReplies("perfil-a", "tp1"))[0].id, "tr1");
  await th.replyToThread("perfil-a", "tr1", "Te mandei!");
  assert.equal(containers.at(-1).reply_to_id, "tr1");
});

test("Threads: token perto de expirar é renovado (refresh_access_token)", async () => {
  seed("perfil-b", "threads", { access_token: "th-old", expires_at: Date.now() + 2 * 86400000, user_id: "3004" });
  const fetchImpl = async (url) => {
    const u = String(url);
    if (u.includes("/refresh_access_token")) return jsonResponse({ access_token: "th-new", expires_in: 5184000 });
    throw new Error("URL inesperada: " + u);
  };
  const th = new ThreadsClient({ fetchImpl });
  assert.equal(await th.getAccessToken("perfil-b"), "th-new");
});

// ---------- publish multi-rede ----------
test("publish com targets novos usa clientes injetados; dry-run não chama rede", async () => {
  const hit = [];
  const deps = {
    instagram: { publishReel: async (id, url) => { hit.push("ig:" + id + ":" + url); return { media_id: "i" }; } },
    tiktok: { publishVideo: async (slug) => { hit.push("tt:" + slug); return { publish_id: "p" }; } },
    linkedin: { publishPost: async (slug) => { hit.push("li:" + slug); return { post_urn: "urn:li:share:1" }; } },
    x: { publishPost: async (slug) => { hit.push("x:" + slug); return { post_id: "1" }; } },
    threads: { publish: async (slug, o) => { hit.push("th:" + o.type); return { media_id: "t" }; } },
  };
  const dry = await publish({ avatar: "perfil-a", video_path: video, targets: "instagram,tiktok,linkedin,x,threads", media_url: "https://cdn.example/v.mp4", dry_run: true }, deps);
  assert.equal(dry.ok, true, JSON.stringify(dry));
  assert.equal(dry.results.length, 5);
  assert.equal(hit.length, 0);
  const r = await publish({ avatar: "perfil-a", video_path: video, targets: ["instagram", "tiktok", "linkedin", "x", "threads"], media_url: "https://cdn.example/v.mp4", description: "d" }, deps);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(hit, ["ig:2002:https://cdn.example/v.mp4", "tt:perfil-a", "li:perfil-a", "x:perfil-a", "th:video"]);
});

test("publish rejeita destino inválido", async () => {
  await assert.rejects(() => publish({ avatar: "perfil-a", video_path: video, targets: "orkut", dry_run: true }), /Destino inválido/);
});

// ---------- Worker redes extras ----------
function fbSilent() {
  return {
    async getPageToken() { return "PT"; },
    async graph(method, p) { if (/\/(posts|video_reels)$/.test(p)) return { data: [] }; if (p.endsWith("/comments")) return { data: [] }; throw new Error("inesperado " + p); },
    async listPageConversations() { return []; },
  };
}

test("Worker: Instagram, X e Threads respondem palavra-chave; LinkedIn escala; redes sem config são ignoradas", async () => {
  fs.rmSync(process.env.BREIEROS_SOCIAL_STATE_DIR, { recursive: true, force: true });
  seed("perfil-a", "x", { access_token: "x", expires_at: Date.now() + 1e9, user_id: "900" });
  seed("perfil-a", "threads", { access_token: "t", expires_at: Date.now() + 1e9, user_id: "3003" });
  seed("perfil-a", "linkedin", { access_token: "l", expires_at: Date.now() + 1e9, person_urn: "urn:li:person:abc" });
  const acc = JSON.parse(fs.readFileSync(accountsFile, "utf8"));
  acc.avatars["perfil-a"].linkedin = { post_urns: ["urn:li:share:77"] };
  fs.writeFileSync(accountsFile, JSON.stringify(acc));
  const calls = [];
  const clients = {
    meta: fbSilent(),
    youtube: { async listChannelCommentThreads() { return []; } },
    instagram: {
      async listRecentMedia() { return [{ id: "m1" }]; },
      async listMediaComments() { return [{ id: "ic1", text: "GUIA por favor", from: { id: "u1" }, username: "ana", replies: { data: [] } }, { id: "icself", text: "GUIA", from: { id: "2002" } }]; },
      async replyComment(id, t) { calls.push("ig-reply:" + id); return { id: "r" }; },
      async listConversations() { return [{ id: "cv", messages: { data: [{ id: "igdm", message: "OI", from: { id: "u1", username: "ana" } }] } }]; },
      async sendDm(ig, to, t) { calls.push("ig-dm:" + to); return { message_id: "d" }; },
    },
    x: {
      async listMentions() { return [{ post_id: "men1", text: "GUIA", author_id: "111", author: "bob" }]; },
      async replyToPost(slug, id) { calls.push("x-reply:" + id); return { post_id: "xr" }; },
      async listDmEvents() { return [{ event_id: "xd1", text: "OI", sender_id: "111" }, { event_id: "xdself", text: "OI", sender_id: "900" }]; },
      async sendDm(slug, to) { calls.push("x-dm:" + to); return {}; },
    },
    threads: {
      async listUserThreads() { return [{ id: "tp1" }]; },
      async listReplies() { return [{ id: "tr1", text: "quero GUIA", username: "bia" }, { id: "tr2", text: "pergunta qualquer", username: "caio" }]; },
      async replyToThread(slug, id) { calls.push("th-reply:" + id); return { id: "thr" }; },
    },
    linkedin: {
      async listComments() { return [{ comment_id: "lc1", comment_urn: "urn:li:comment:1", actor: "urn:li:person:zzz", text: "GUIA" }]; },
      async replyComment() { calls.push("li-reply"); return { id: "lr" }; },
    },
  };
  const r = await worker.runWorkerOnce({ avatar: "perfil-a", ...clients });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(calls.sort(), ["ig-dm:u1", "ig-reply:ic1", "li-reply", "th-reply:tr1", "x-dm:111", "x-reply:men1"]);
  const esc = worker.readEscalations({ avatar: "perfil-a" });
  assert.deepEqual(esc.map((e) => e.platform).sort(), ["threads"]);
  const st = worker.loadProcessed();
  assert.ok(st.instagram_comments.ic1 && st.x_mentions.men1 && st.threads_replies.tr1 && st.linkedin_comments["urn:li:comment:1"]);
  // segundo ciclo: nada repetido
  calls.length = 0;
  const r2 = await worker.runWorkerOnce({ avatar: "perfil-a", ...clients });
  assert.equal(calls.length, 0);
  assert.equal(r2.ok, true);

  // perfil-b: IG sem id e sem tokens -> redes extras ignoradas, sem erros e sem seção
  for (const n of ["tiktok", "linkedin", "x", "threads"]) fs.rmSync(path.join(tokensDir, "perfil-b." + n + ".json"), { force: true });
  const boom = new Proxy({}, { get() { throw new Error("não deveria chamar rede extra"); } });
  const rb = await worker.runWorkerOnce({ avatar: "perfil-b", meta: fbSilent(), youtube: clients.youtube, instagram: boom, x: boom, threads: boom, linkedin: boom });
  assert.equal(rb.ok, true, JSON.stringify(rb));
  assert.equal(rb.totals.errors, 0);
  assert.equal(rb.avatars["perfil-b"].instagram, undefined);
  assert.equal(rb.avatars["perfil-b"].x, undefined);
});

// ---------- Onboarding ----------
test("onboard: cria avatar sem apagar existentes, gera plano, status/needs_human_input/resume/set-step", async () => {
  const before = Object.keys(JSON.parse(fs.readFileSync(accountsFile, "utf8")).avatars);
  const input = {
    slug: "novo-avatar", name: "Novo Avatar", handle: "novo.avatar", bio: "bio", language: "pt-BR", market: "BR", niche: "café",
    email: "novo@example.com", avatar_image: "./novo.png", networks: ["facebook", "instagram", "youtube", "tiktok", "linkedin", "x", "threads"],
    auto_reply: { enabled: false, comment_rules: [{ id: "g", keywords: ["GUIA"], reply_comment: "ok" }], fallback: "escalate_to_bot" },
    password: "nao-deve-gravar",
  };
  const r = onboarding.handleOnboard(input);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.avatar_created, true);
  const acc = JSON.parse(fs.readFileSync(accountsFile, "utf8"));
  for (const s of before) assert.ok(acc.avatars[s], "avatar existente preservado: " + s);
  assert.equal(Object.keys(acc.avatars).length, before.length + 1);
  assert.equal(acc.avatars["novo-avatar"].instagram.username, "novo.avatar");
  assert.equal(acc.avatars["novo-avatar"].auto_reply.comment_rules[0].id, "g");
  assert.ok(!JSON.stringify(acc).includes("nao-deve-gravar"));
  assert.equal(Object.keys(r.plan.networks).length, 7);
  assert.equal(r.plan.networks.tiktok.oauth_command, "node src/cli.js auth-tiktok novo-avatar");
  assert.equal(r.plan.networks.youtube.oauth_command, "node src/cli.js auth-channel novo-avatar");
  assert.ok(fs.existsSync(onboarding.onboardingPath("novo-avatar")));

  const s1 = onboarding.handleOnboard({ action: "set-step", slug: "novo-avatar", network: "tiktok", step_status: "needs_human_input", reason: "código SMS" });
  assert.equal(s1.plan.networks.tiktok.status, "needs_human_input");
  assert.equal(s1.plan.status, "waiting_human_input");
  const st = onboarding.handleOnboard({ action: "status", slug: "novo-avatar" });
  assert.equal(st.plan.summary.needs_human_input, 1);

  seed("novo-avatar", "x", { access_token: "x" });
  const rs = onboarding.handleOnboard({ action: "resume", slug: "novo-avatar" });
  assert.equal(rs.plan.networks.x.status, "connected");
  assert.equal(rs.plan.networks.tiktok.status, "needs_human_input");

  const s2 = onboarding.handleOnboard({ action: "set-step", slug: "novo-avatar", network: "facebook", step_status: "connected", id: "5555" });
  assert.equal(s2.plan.networks.facebook.status, "connected");
  const acc2 = JSON.parse(fs.readFileSync(accountsFile, "utf8"));
  assert.equal(acc2.avatars["novo-avatar"].facebook.page_id, "5555");
  assert.equal(acc2.avatars["perfil-existente"].facebook.page_id, "1004");

  // atualizar de novo não recria nem apaga
  const again = onboarding.handleOnboard({ slug: "novo-avatar", name: "Novo Avatar 2", networks: ["x"] });
  assert.equal(again.avatar_created, false);
  const acc3 = JSON.parse(fs.readFileSync(accountsFile, "utf8"));
  assert.equal(acc3.avatars["novo-avatar"].facebook.page_id, "5555");
  assert.equal(acc3.avatars["novo-avatar"].name, "Novo Avatar 2");
  for (const s of before) assert.ok(acc3.avatars[s]);

  assert.equal(onboarding.handleOnboard({ slug: "Slug Inválido", name: "x" }).ok, false);
  assert.equal(onboarding.handleOnboard({ action: "set-step", slug: "novo-avatar", network: "x", step_status: "feito" }).ok, false);
});

test("HTTP: POST /onboard, GET /onboard e GET /onboard/<slug>", async () => {
  const srv = createServer();
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const b = "http://127.0.0.1:" + srv.address().port;
  try {
    const p = await fetch(b + "/onboard", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ slug: "http-avatar", name: "HTTP Avatar", networks: ["x", "threads"] }) });
    assert.equal(p.status, 200);
    const pj = await p.json();
    assert.deepEqual(Object.keys(pj.plan.networks).sort(), ["threads", "x"]);
    const g = await (await fetch(b + "/onboard/http-avatar")).json();
    assert.equal(g.plan.slug, "http-avatar");
    const l = await (await fetch(b + "/onboard")).json();
    assert.ok(l.onboardings.some((o) => o.slug === "http-avatar"));
    assert.equal((await fetch(b + "/onboard/nao-existe")).status, 404);
    const bad = await fetch(b + "/onboard", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "sem slug" }) });
    assert.equal(bad.status, 400);
  } finally { srv.close(); }
});

test("CLI: onboard --input / --status / --set-step", async () => {
  const { execFileSync } = await import("node:child_process");
  const { fileURLToPath } = await import("node:url");
  const inputFile = path.join(tmp, "perfil.json");
  fs.writeFileSync(inputFile, JSON.stringify({ slug: "cli-avatar", name: "CLI Avatar", networks: ["linkedin"] }));
  const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
  const run = (args) => JSON.parse(execFileSync(process.execPath, [cli, "onboard", ...args], { env: process.env, encoding: "utf8" }));
  assert.equal(run(["--input", inputFile]).avatar_created, true);
  assert.equal(run(["--set-step", "cli-avatar", "linkedin", "connected"]).plan.networks.linkedin.status, "connected");
  assert.equal(run(["--status", "cli-avatar"]).plan.status, "completed");
});
