#!/usr/bin/env node
// CLI do breieros-social.
//   node src/cli.js health
//   node src/cli.js accounts
//   node src/cli.js pages                         (lista Páginas do System User; não mostra tokens)
//   node src/cli.js auth-channel <avatar> [--no-open] [--port 8765]
//   node src/cli.js publish --avatar <slug> (--video <caminho> | --pilot <codigo>) [--targets facebook,youtube] [--title ..] [--description ..] [--tags a,b] [--privacy public] [--dry-run]
//   node src/cli.js pilot <avatar> <codigo> [--targets ...] [--dry-run]
//   node src/cli.js history [--avatar <slug>] [--limit 20]
//   node src/cli.js serve [--port 3847]
import fs from "node:fs";
import { googleClientSecretsPath, loadAccounts, publicAccounts, tokenPath } from "./config.js";
import { readHistory } from "./history.js";
import { MetaClient } from "./meta_client.js";
import { YouTubeClient } from "./youtube_client.js";
import { publish } from "./publisher.js";
import { redact } from "./env.js";
import { runWorkerOnce, readEscalations, replyCommentManual, sendDmManual } from "./worker.js";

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
      });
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
      const r = await replyCommentManual({ avatar: flags.avatar, platform: flags.platform, id: flags.id, text: flags.text });
      out(r);
      return;
    }
    case "send-dm": {
      const r = await sendDmManual({ avatar: flags.avatar, recipient: flags.recipient, text: flags.text });
      out(r);
      return;
    }
    case "serve": {
      if (flags.port) process.env.PORT = String(flags.port);
      await import("./server.js");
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
  publish --avatar <slug> (--video <caminho> | --pilot <codigo>) [--targets facebook,youtube] [--title ..] [--description ..] [--tags a,b] [--privacy public|unlisted|private] [--dry-run]
  pilot <avatar> <codigo> [--targets facebook,youtube] [--dry-run]
  history [--avatar <slug>] [--limit N]
  serve [--port 3847]
  worker --once [--dry-run] [--avatar <slug>]
  escalations [--pending] [--avatar <slug>]
  reply-comment --avatar <slug> --platform facebook|youtube --id <comment_id> --text "..."
  send-dm --avatar <slug> --recipient <psid> --text "..."`);
  }
}

main().catch((err) => {
  console.error(redact(`ERRO: ${err?.message || err}`));
  process.exitCode = 1;
});
