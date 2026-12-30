#!/usr/bin/env node
// CLI do breieros-social.
//   node src/cli.js health
//   node src/cli.js accounts
//   node src/cli.js pages                         (lista Páginas do System User; não mostra tokens)
//   node src/cli.js auth-channel <avatar> [--no-open] [--port 8765]
//   node src/cli.js publish --avatar <slug> (--video <caminho> | --pilot <codigo>) [--targets facebook,youtube] [--title ..] [--description ..] [--tags a,b] [--privacy public] [--dry-run]
//     opcionais: [--schedule <ISO-8601> | --scheduled-at <ISO-8601>] [--timezone America/Sao_Paulo] [--ai-generated] [--made-for-kids]
//   node src/cli.js pilot <avatar> <codigo> [--targets ...] [--dry-run]
//   node src/cli.js history [--avatar <slug>] [--limit 20]
//   node src/cli.js serve [--port 8787]
import fs from "node:fs";
import { googleClientSecretsPath, loadAccounts, publicAccounts, tokenPath } from "./config.js";
import { readHistory } from "./history.js";
import { MetaClient } from "./meta_client.js";
import { YouTubeClient } from "./youtube_client.js";
import { publish } from "./publisher.js";
import { redact } from "./env.js";
import { runWorkerOnce, readEscalations, replyCommentManual, sendDmManual } from "./worker.js";
import { pickScheduleFlag } from "./schedule.js";
import { TikTokClient } from "./tiktok_client.js";
import { LinkedInClient } from "./linkedin_client.js";
import { XClient } from "./x_client.js";
import { ThreadsClient } from "./threads_client.js";
import { handleOnboard } from "./onboarding.js";
import { tokensDir } from "./config.js";
import path from "node:path";

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const [k, v] = a.slice(2).split(/=(.*)/s);
      if (v !== undefined) flags[k] = v;
      else if (argv[i + 1] !== undefined && !argv[i + 1].startsWith("--")) flags[k] = argv[++i];
      else flags[k] = true;
    } else positional.push(a);
  }
  return { positional, flags };
}

function out(obj) {
  console.log(redact(JSON.stringify(obj, null, 2)));
}

async function main() {
  const { positional, flags } = parseArgs(process.argv.slice(2));
  const cmd = positional[0] || "help";

  switch (cmd) {
    case "health": {
      const meta = new MetaClient();
      out({
        ok: true,
        module: "breieros-social",
        node: process.version,
        meta_system_user_token_configured: meta.hasToken(),
        google_client_secrets_found: fs.existsSync(googleClientSecretsPath()),
        accounts_file_found: (() => { try { loadAccounts(); return true; } catch { return false; } })(),
      });
      return;
    }
    case "accounts":
      out(publicAccounts());
      return;
    case "pages": {
      const pages = await new MetaClient().listPages({ refresh: true });
      out(pages.map((p) => ({ id: p.id, name: p.name, instagram_business_account: p.instagram_business_account?.id ?? null })));
      return;
    }
    case "auth-channel": {
      const slug = positional[1];
      if (!slug) throw new Error("Uso: auth-channel <avatar>");
      const r = await new YouTubeClient().authChannel(slug, {
        open: flags["no-open"] !== true,
        port: flags.port ? Number(flags.port) : 0,
      });
      out({ ok: true, ...r });
      return;
    }
    case "publish":
    case "pilot": {
      const req = cmd === "pilot"
        ? { avatar: positional[1], pilot: positional[2] }
        : { avatar: flags.avatar, pilot: flags.pilot };
      Object.assign(req, {
        video_path: flags.video,
        targets: flags.targets,
        title: flags.title,
        description: flags.description,
        tags: typeof flags.tags === "string" ? flags.tags.split(",").map((t) => t.trim()).filter(Boolean) : undefined,
        privacy: flags.privacy,
        dry_run: flags["dry-run"] === true,
        source: "cli",
        type: flags.type,
        media_url: flags["media-url"],
        media_urls: flags["media-urls"],
        text: flags.text,
        link: flags.link,
        tiktok_privacy: flags["tiktok-privacy"],
      });
      // Agendamento e rótulos (opcionais; sem eles o comportamento é o de antes).
      const scheduleFlag = pickScheduleFlag(flags);
      if (scheduleFlag !== undefined) req.schedule = scheduleFlag;
      if (flags.timezone !== undefined) req.timezone = flags.timezone;
      if (flags["ai-generated"] !== undefined) req.ai_generated = flags["ai-generated"];
      if (flags["made-for-kids"] !== undefined) req.made_for_kids = flags["made-for-kids"];
      if (cmd === "pilot" && (!req.avatar || !req.pilot)) throw new Error("Uso: pilot <avatar> <codigo> [--dry-run]");
      const r = await publish(req);
      out(r);
      if (!r.ok) process.exitCode = 1;
      return;
    }
    case "history":
      out(readHistory({ avatar: flags.avatar, limit: flags.limit ? Number(flags.limit) : 20 }));
      return;
    case "worker": {
      if (flags.once !== true) throw new Error("Uso: worker --once [--dry-run] [--avatar <slug>] (o agendamento fica na Tarefa Agendada do Windows).");
      const r = await runWorkerOnce({ dryRun: flags["dry-run"] === true, avatar: typeof flags.avatar === "string" ? flags.avatar : undefined });
      out(r);
      if (!r.ok) process.exitCode = 1;
      return;
    }
    case "escalations":
      out(readEscalations({ pendingOnly: flags.pending === true, avatar: typeof flags.avatar === "string" ? flags.avatar : undefined }));
      return;
    case "reply-comment": {
      const r = await replyCommentManual({ avatar: flags.avatar, platform: flags.platform, id: flags.id, text: flags.text, post_urn: flags["post-urn"] });
      out(r);
      return;
    }
    case "send-dm": {
      const r = await sendDmManual({ avatar: flags.avatar, recipient: flags.recipient, text: flags.text, platform: typeof flags.platform === "string" ? flags.platform : undefined });
      out(r);
      return;
    }
    case "serve": {
      if (flags.port) process.env.BREIEROS_SOCIAL_PORT = String(flags.port);
      await import("./server.js");
      return;
    }
    case "auth-tiktok":
    case "auth-linkedin":
    case "auth-x":
    case "auth-threads": {
      const slug = positional[1];
      if (!slug) throw new Error(`Uso: ${cmd} <avatar>`);
      const opts = { open: flags["no-open"] !== true, ...(flags.port ? { port: Number(flags.port) } : {}) };
      const client = { "auth-tiktok": () => new TikTokClient().authTikTok(slug, opts), "auth-linkedin": () => new LinkedInClient().authLinkedIn(slug, opts), "auth-x": () => new XClient().authX(slug, opts), "auth-threads": () => new ThreadsClient().authThreads(slug, opts) }[cmd];
      out({ ok: true, ...(await client()) });
      return;
    }
    case "networks-status": {
      const slug = positional[1] || (typeof flags.avatar === "string" ? flags.avatar : null);
      const data = loadAccounts();
      const slugs = slug ? [slug] : Object.keys(data.avatars);
      const res = {};
      for (const s2 of slugs) {
        const av = data.avatars[s2] || {};
        const tok = (n) => fs.existsSync(path.join(tokensDir(), `${s2}.${n}.json`));
        res[s2] = {
          facebook: Boolean(av.facebook?.page_id),
          instagram: Boolean(av.instagram?.ig_user_id),
          youtube: fs.existsSync(tokenPath(s2)),
          tiktok: tok("tiktok"),
          linkedin: tok("linkedin"),
          x: tok("x"),
          threads: tok("threads"),
        };
      }
      out(res);
      return;
    }
    case "onboard": {
      let req;
      if (typeof flags.status === "string") req = { action: "status", slug: flags.status };
      else if (typeof flags.resume === "string") req = { action: "resume", slug: flags.resume, clear_human: flags["clear-human"] === true };
      else if (flags["set-step"] !== undefined) {
        const [s1, n1, st1] = typeof flags["set-step"] === "string" ? [flags["set-step"], ...positional.slice(1)] : positional.slice(1);
        if (!s1 || !n1 || !st1) throw new Error("Uso: onboard --set-step <slug> <rede> <pending|needs_human_input|connected> [--reason ...]");
        req = { action: "set-step", slug: s1, network: n1, step_status: st1, reason: flags.reason, id: flags.id };
      } else if (flags.list === true) req = { action: "list" };
      else {
        if (typeof flags.input !== "string") throw new Error("Uso: onboard --input perfil.json | --status <slug> | --resume <slug> | --set-step <slug> <rede> <status>");
        req = JSON.parse(fs.readFileSync(flags.input, "utf8").replace(/^﻿/, ""));
      }
      const r = handleOnboard(req);
      out(r);
      if (!r.ok) process.exitCode = 1;
      return;
    }
    case "youtube-status": {
      const slug = positional[1];
      out({ avatar: slug, authorized: slug ? fs.existsSync(tokenPath(slug)) : false });
      return;
    }
    default:
      console.log(`breieros-social — comandos:
  health
  accounts
  pages
  auth-channel <avatar> [--no-open] [--port N]
  auth-tiktok <avatar> | auth-linkedin <avatar> | auth-x <avatar> | auth-threads <avatar> [--no-open] [--port N]
  networks-status [avatar]
  publish --avatar <slug> (--video <caminho> | --pilot <codigo>) [--targets facebook,youtube] [--title ..] [--description ..] [--tags a,b] [--privacy public|unlisted|private] [--dry-run]
      [--type reel|feed|photo|text|carousel] [--media-url <url pública>] [--media-urls u1,u2] [--text ..] [--link ..]
      [--targets facebook,instagram,youtube,tiktok,linkedin,x,threads]
      [--schedule <ISO-8601> | --scheduled-at <ISO-8601>] [--timezone America/Sao_Paulo] [--ai-generated[=true|false]] [--made-for-kids[=true|false]]
  pilot <avatar> <codigo> [--targets facebook,youtube] [--dry-run]
  history [--avatar <slug>] [--limit N]
  serve [--port 8787]
  worker --once [--dry-run] [--avatar <slug>]
  escalations [--pending] [--avatar <slug>]
  reply-comment --avatar <slug> --platform facebook|youtube|instagram|threads|x|linkedin --id <comment_id> --text "..."
  send-dm --avatar <slug> --recipient <psid> --text "..." [--platform facebook|instagram|x]
  onboard --input perfil.json
  onboard --status <slug> | --resume <slug> [--clear-human] | --list
  onboard --set-step <slug> <rede> <pending|needs_human_input|connected> [--reason "..."] [--id <id>]`);
  }
}

main().catch((err) => {
  console.error(redact(`ERRO: ${err?.message || err}`));
  process.exitCode = 1;
});
