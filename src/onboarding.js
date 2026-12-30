// Orquestrador de criação e onboarding de contas de novos avatares.
//   node src/cli.js onboard --input perfil.json
//   node src/cli.js onboard --status <slug>
//   node src/cli.js onboard --resume <slug>
//   node src/cli.js onboard --set-step <slug> <rede> <pending|needs_human_input|connected> [--reason "..."] [--id <id>]
//   POST /onboard   (mesmo JSON do perfil, ou { "action": "status|resume|set-step", ... })
// Cria/atualiza o avatar em accounts.json SEM apagar os existentes (escrita atômica + backup) e gera
// state/onboarding/<slug>.json com o checklist por rede.
import fs from "node:fs";
import path from "node:path";
import { accountsPath, loadAccounts, tokensDir, tokenPath } from "./config.js";
import { stateDir } from "./worker.js";
import { redact } from "./env.js";

export const ONBOARD_NETWORKS = ["facebook", "instagram", "youtube", "tiktok", "linkedin", "x", "threads"];
export const STEP_STATUSES = ["pending", "needs_human_input", "connected"];

const NETWORK_ALIASES = {
  fb: "facebook", facebook_reel: "facebook", facebook_page: "facebook",
  ig: "instagram", insta: "instagram",
  yt: "youtube", youtube_short: "youtube", shorts: "youtube",
  twitter: "x",
};

export function onboardingDir() { return path.join(stateDir(), "onboarding"); }
export function onboardingPath(slug) {
  assertSlug(slug);
  return path.join(onboardingDir(), `${slug}.json`);
}

function assertSlug(slug) {
  if (typeof slug !== "string" || !/^[a-z0-9][a-z0-9-]*$/.test(slug)) throw new Error(`slug inválido: ${slug} (use minúsculas, números e hífens)`);
}

export function normalizeNetwork(n) {
  const k = String(n || "").trim().toLowerCase();
  return NETWORK_ALIASES[k] || k;
}

const SECRET_KEY = /(token|secret|password|senha|pass|cookie|api_key|apikey)/i;

function stripSecrets(obj) {
  if (Array.isArray(obj)) return obj.map(stripSecrets);
  if (obj && typeof obj === "object") {
    const out = {};
    for (const [k, v] of Object.entries(obj)) if (!SECRET_KEY.test(k)) out[k] = stripSecrets(v);
    return out;
  }
  return obj;
}

function atomicWriteJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", "utf8");
  fs.renameSync(tmp, file);
}

function readAccountsSafe() {
  const file = accountsPath();
  if (!fs.existsSync(file)) return { _schema_version: 1, defaults: {}, avatars: {} };
  return loadAccounts(file);
}

function tokenExists(slug, network) {
  try {
    if (network === "youtube") return fs.existsSync(tokenPath(slug));
    return fs.existsSync(path.join(tokensDir(), `${slug}.${network}.json`));
  } catch { return false; }
}

/** Detecta se a rede já está conectada olhando accounts.json + tokens (sem chamar APIs). */
export function detectConnected(slug, network, avatar = {}) {
  switch (network) {
    case "facebook": return Boolean(avatar.facebook?.page_id);
    case "instagram": return Boolean(avatar.instagram?.ig_user_id);
    case "youtube": return tokenExists(slug, "youtube");
    case "tiktok": return tokenExists(slug, "tiktok");
    case "linkedin": return tokenExists(slug, "linkedin");
    case "x": return tokenExists(slug, "x");
    case "threads": return tokenExists(slug, "threads");
    default: return false;
  }
}

function networkChecklist(slug, network, input) {
  const handle = input.handle || slug;
  const common = { network, status: "pending", needs_human: [], notes: [] };
  switch (network) {
    case "facebook":
      return { ...common,
        steps: [
          { id: "create_page", title: `Criar a Página do Facebook "${input.name}" (categoria Criador de conteúdo digital)`, status: "pending" },
          { id: "portfolio", title: "Adicionar a Página ao portfólio empresarial e dar acesso total ao System User do app publicador", status: "pending" },
          { id: "page_id", title: "Descobrir o ID: node src/cli.js pages e gravar em facebook.page_id", status: "pending" },
        ],
        oauth_command: null,
        needs_human: ["login do Facebook com acesso à Página (2FA/captcha, se pedido)"],
      };
    case "instagram":
      return { ...common,
        steps: [
          { id: "create_account", title: `Criar a conta profissional @${handle} no Instagram`, status: "pending" },
          { id: "link_page", title: "Vincular a conta do Instagram à Página do Facebook do avatar", status: "pending" },
          { id: "ig_user_id", title: "Gravar instagram.ig_user_id (aparece em node src/cli.js pages)", status: "pending" },
        ],
        oauth_command: null,
        needs_human: ["código de confirmação por e-mail/SMS", "captcha, se aparecer"],
        notes: ["Publicação usa URL pública da mídia (--media-url)."],
      };
    case "youtube":
      return { ...common,
        steps: [
          { id: "create_channel", title: `Criar o canal do YouTube ${input.youtube_handle || "@" + handle.replace(/[^a-z0-9]/gi, "")}`, status: "pending" },
          { id: "oauth", title: `Autorizar o canal: node src/cli.js auth-channel ${slug}`, status: "pending" },
        ],
        oauth_command: `node src/cli.js auth-channel ${slug}`,
        needs_human: ["escolher a conta Google/canal de marca no seletor do OAuth"],
      };
    case "tiktok":
      return { ...common,
        steps: [
          { id: "create_account", title: `Criar a conta @${handle} no TikTok`, status: "pending" },
          { id: "app", title: "Conferir TIKTOK_CLIENT_KEY/TIKTOK_CLIENT_SECRET no .env.local (app com Content Posting API)", status: "pending" },
          { id: "oauth", title: `Autorizar: node src/cli.js auth-tiktok ${slug}`, status: "pending" },
        ],
        oauth_command: `node src/cli.js auth-tiktok ${slug}`,
        needs_human: ["código de verificação por e-mail/SMS", "captcha, se aparecer"],
        notes: ["Comentários e DMs do TikTok não estão disponíveis na API oficial pública."],
      };
    case "linkedin":
      return { ...common,
        steps: [
          { id: "create_account", title: `Criar o perfil/Página ${input.name} no LinkedIn`, status: "pending" },
          { id: "oauth", title: `Autorizar: node src/cli.js auth-linkedin ${slug}`, status: "pending" },
          { id: "author", title: "Opcional: gravar linkedin.author_urn (urn:li:person:... ou urn:li:organization:...)", status: "pending" },
        ],
        oauth_command: `node src/cli.js auth-linkedin ${slug}`,
        needs_human: ["verificação por e-mail/telefone", "captcha, se aparecer"],
      };
    case "x":
      return { ...common,
        steps: [
          { id: "create_account", title: `Criar a conta @${handle} no X`, status: "pending" },
          { id: "oauth", title: `Autorizar (OAuth 2.0 PKCE): node src/cli.js auth-x ${slug}`, status: "pending" },
        ],
        oauth_command: `node src/cli.js auth-x ${slug}`,
        needs_human: ["código de verificação por e-mail/SMS", "captcha Arkose, se aparecer"],
      };
    case "threads":
      return { ...common,
        steps: [
          { id: "create_profile", title: `Ativar o perfil do Threads a partir do Instagram @${handle}`, status: "pending" },
          { id: "oauth", title: `Autorizar: node src/cli.js auth-threads ${slug}`, status: "pending" },
        ],
        oauth_command: `node src/cli.js auth-threads ${slug}`,
        needs_human: ["login do Instagram vinculado"],
      };
    default:
      throw new Error(`Rede desconhecida: ${network}`);
  }
}

function validateProfile(input) {
  if (!input || typeof input !== "object") throw new Error("Perfil inválido: envie um JSON.");
  assertSlug(input.slug);
  if (!input.name || typeof input.name !== "string") throw new Error("Campo obrigatório: name");
  let networks = input.networks;
  if (typeof networks === "string") networks = networks.split(",");
  if (!Array.isArray(networks) || !networks.length) networks = ONBOARD_NETWORKS;
  networks = [...new Set(networks.map(normalizeNetwork))];
  for (const n of networks) if (!ONBOARD_NETWORKS.includes(n)) throw new Error(`Rede inválida em networks: ${n}. Use: ${ONBOARD_NETWORKS.join(", ")}`);
  return networks;
}

function normalizeAutoReply(ar) {
  if (!ar || typeof ar !== "object") return { enabled: false, comment_rules: [], dm_rules: [], fallback: "escalate_to_bot" };
  return {
    enabled: ar.enabled === true,
    comment_rules: Array.isArray(ar.comment_rules) ? ar.comment_rules : (Array.isArray(ar.rules) ? ar.rules : []),
    dm_rules: Array.isArray(ar.dm_rules) ? ar.dm_rules : [],
    fallback: ar.fallback || "escalate_to_bot",
    ...(ar.keywords && !ar.comment_rules ? {} : {}),
  };
}

/** Cria ou atualiza o avatar no accounts.json, preservando todos os outros e os campos já existentes. */
export function upsertAvatar(input) {
  const networks = validateProfile(input);
  const file = accountsPath();
  const data = readAccountsSafe();
  const before = Object.keys(data.avatars || {});
  const existing = data.avatars[input.slug];
  const clean = stripSecrets(input);
  const av = existing ? { ...existing } : { enabled: true };

  for (const k of ["name", "handle", "bio", "language", "market", "niche", "email", "avatar_image", "code", "youtube_handle"]) {
    if (clean[k] !== undefined) av[k] = clean[k];
  }
  if (clean.enabled !== undefined) av.enabled = clean.enabled === true;
  av.facebook = { page_id: null, page_name: null, publish_as: "reel", ...(av.facebook || {}) };
  av.instagram = { ig_user_id: null, username: null, ...(av.instagram || {}) };
  if (clean.handle && !av.instagram.username) av.instagram.username = String(clean.handle).replace(/^@/, "");
  av.youtube = { channel_id: null, channel_title: null, default_tags: ["Shorts"], made_for_kids: false, ...(av.youtube || {}) };
  for (const n of ["tiktok", "linkedin", "x", "threads"]) av[n] = { ...(av[n] || {}) };
  if (clean.tiktok?.privacy_level) av.tiktok.privacy_level = clean.tiktok.privacy_level;
  if (clean.linkedin?.author_urn) av.linkedin.author_urn = clean.linkedin.author_urn;
  if (clean.ids && typeof clean.ids === "object") {
    if (clean.ids.facebook_page_id) av.facebook.page_id = String(clean.ids.facebook_page_id);
    if (clean.ids.instagram_user_id) av.instagram.ig_user_id = String(clean.ids.instagram_user_id);
    if (clean.ids.youtube_channel_id) av.youtube.channel_id = String(clean.ids.youtube_channel_id);
    if (clean.ids.threads_user_id) av.threads.user_id = String(clean.ids.threads_user_id);
    if (clean.ids.x_user_id) av.x.user_id = String(clean.ids.x_user_id);
    if (clean.ids.linkedin_author_urn) av.linkedin.author_urn = String(clean.ids.linkedin_author_urn);
  }
  av.networks = [...new Set([...(existing?.networks || []), ...networks])];
  av.pilots = av.pilots || {};
  if (clean.auto_reply !== undefined || !existing) av.auto_reply = clean.auto_reply !== undefined ? normalizeAutoReply(clean.auto_reply) : (av.auto_reply || normalizeAutoReply(null));
  av.escalation = av.escalation || { endpoint: null };
  av.onboarding = { ...(av.onboarding || {}), updated_at: new Date().toISOString(), plan: `state/onboarding/${input.slug}.json` };

  data.avatars = { ...(data.avatars || {}), [input.slug]: av };
  const after = Object.keys(data.avatars);
  for (const s of before) if (!after.includes(s)) throw new Error(`Proteção: avatar existente ${s} sumiria; gravação abortada.`);

  if (fs.existsSync(file)) fs.copyFileSync(file, `${file}.bak-onboard`);
  atomicWriteJson(file, data);
  return { created: !existing, avatar: av, avatars_before: before.length, avatars_after: after.length };
}

function summarize(plan) {
  const nets = Object.values(plan.networks || {});
  const counts = { pending: 0, needs_human_input: 0, connected: 0 };
  for (const n of nets) counts[n.status] = (counts[n.status] || 0) + 1;
  plan.summary = counts;
  plan.status = nets.length && counts.connected === nets.length ? "completed" : counts.needs_human_input ? "waiting_human_input" : "in_progress";
  plan.next_actions = nets.filter((n) => n.status !== "connected").map((n) => ({
    network: n.network,
    status: n.status,
    action: n.status === "needs_human_input" ? `Aguardando input humano: ${n.human_reason || (n.needs_human || []).join("; ")}` : (n.oauth_command || n.steps?.find((s) => s.status !== "connected")?.title || null),
  }));
  return plan;
}

function readPlan(slug) {
  const file = onboardingPath(slug);
  if (!fs.existsSync(file)) throw new Error(`Não há plano de onboarding para "${slug}" (${file}).`);
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function refreshConnections(plan) {
  let avatar = {};
  try { avatar = readAccountsSafe().avatars?.[plan.slug] || {}; } catch {}
  for (const n of Object.values(plan.networks || {})) {
    if (detectConnected(plan.slug, n.network, avatar)) {
      n.status = "connected";
      n.human_reason = undefined;
      for (const s of n.steps || []) s.status = "connected";
    }
  }
  return plan;
}

/** Cria/atualiza avatar + plano. */
export function startOnboarding(input) {
  const networks = validateProfile(input);
  const up = upsertAvatar(input);
  const file = onboardingPath(input.slug);
  let plan = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : null;
  const now = new Date().toISOString();
  if (!plan) {
    plan = { version: 1, slug: input.slug, created_at: now, profile: {}, networks: {}, history: [] };
  }
  plan.updated_at = now;
  plan.profile = { ...plan.profile, ...stripSecrets({ slug: input.slug, name: input.name, handle: input.handle, bio: input.bio, language: input.language, market: input.market, niche: input.niche, email: input.email, avatar_image: input.avatar_image }) };
  for (const n of networks) if (!plan.networks[n]) plan.networks[n] = networkChecklist(input.slug, n, input);
  refreshConnections(plan);
  plan.history.push({ at: now, event: up.created ? "created" : "updated", networks });
  summarize(plan);
  atomicWriteJson(file, plan);
  return { ok: true, slug: input.slug, avatar_created: up.created, avatars_before: up.avatars_before, avatars_after: up.avatars_after, plan_file: file, plan };
}

export function onboardingStatus(slug) {
  const plan = refreshConnections(readPlan(slug));
  summarize(plan);
  return { ok: true, slug, plan };
}

/** Retoma: reavalia conexões e volta needs_human_input resolvidos para pending. */
export function resumeOnboarding(slug, { clearHuman = false } = {}) {
  const plan = readPlan(slug);
  refreshConnections(plan);
  if (clearHuman) for (const n of Object.values(plan.networks)) if (n.status === "needs_human_input") { n.status = "pending"; n.human_reason = undefined; }
  plan.updated_at = new Date().toISOString();
  plan.history.push({ at: plan.updated_at, event: "resume" });
  summarize(plan);
  atomicWriteJson(onboardingPath(slug), plan);
  return { ok: true, slug, plan };
}

export function setOnboardingStep(slug, network, status, { reason, id } = {}) {
  network = normalizeNetwork(network);
  if (!STEP_STATUSES.includes(status)) throw new Error(`status inválido: ${status}. Use: ${STEP_STATUSES.join(", ")}`);
  const plan = readPlan(slug);
  const n = plan.networks[network];
  if (!n) throw new Error(`A rede "${network}" não está no plano de "${slug}". Redes: ${Object.keys(plan.networks).join(", ")}`);
  n.status = status;
  n.updated_at = new Date().toISOString();
  if (status === "needs_human_input") n.human_reason = reason || "input humano necessário (código, captcha ou confirmação)";
  else n.human_reason = undefined;
  if (status === "connected") for (const s of n.steps || []) s.status = "connected";
  if (id) {
    // grava o ID informado no accounts.json, sem mexer nos outros avatares
    const data = readAccountsSafe();
    const av = data.avatars[slug];
    if (av) {
      if (network === "facebook") av.facebook = { ...(av.facebook || {}), page_id: String(id) };
      else if (network === "instagram") av.instagram = { ...(av.instagram || {}), ig_user_id: String(id) };
      else if (network === "youtube") av.youtube = { ...(av.youtube || {}), channel_id: String(id) };
      else av[network] = { ...(av[network] || {}), [network === "linkedin" ? "author_urn" : "user_id"]: String(id) };
      const file = accountsPath();
      fs.copyFileSync(file, `${file}.bak-onboard`);
      atomicWriteJson(file, data);
    }
  }
  plan.updated_at = n.updated_at;
  plan.history.push({ at: n.updated_at, event: "set-step", network, status, reason: reason || undefined });
  summarize(plan);
  atomicWriteJson(onboardingPath(slug), plan);
  return { ok: true, slug, network, status, plan };
}

export function listOnboardings() {
  const dir = onboardingDir();
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((f) => f.endsWith(".json")).map((f) => {
    try { const p = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")); summarize(p); return { slug: p.slug, status: p.status, summary: p.summary, updated_at: p.updated_at }; } catch { return { slug: f.replace(/\.json$/, ""), error: "plano ilegível" }; }
  });
}

/** Entrada única para CLI/HTTP. */
export function handleOnboard(req = {}) {
  try {
    if (req.action === "status" || (req.status_of && !req.slug)) return onboardingStatus(req.slug || req.status_of);
    if (req.action === "resume") return resumeOnboarding(req.slug, { clearHuman: req.clear_human === true });
    if (req.action === "set-step" || req.action === "set_step") return setOnboardingStep(req.slug, req.network, req.step_status ?? req.status, { reason: req.reason, id: req.id });
    if (req.action === "list") return { ok: true, onboardings: listOnboardings() };
    return startOnboarding(req.profile || req);
  } catch (e) {
    return { ok: false, error: redact(e?.message || String(e)) };
  }
}
