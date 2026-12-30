// Servidor HTTP local (padrão 127.0.0.1:8787; 3847 ao usar .env.example) para bots e scripts publicarem com uma chamada.
//   GET  /health
//   GET  /accounts
//   GET  /history?avatar=<slug>&limit=20
//   POST /publish   { "avatar": "meu-perfil", "pilot": "PILOTO-01", "targets": ["facebook","youtube"], "dry_run": true }
import http from "node:http";
import fs from "node:fs";
import { pathToFileURL } from "node:url";
import { googleClientSecretsPath, publicAccounts } from "./config.js";
import { readHistory } from "./history.js";
import { MetaClient } from "./meta_client.js";
import { publish } from "./publisher.js";
import { redact } from "./env.js";
import { readEscalations, replyCommentManual, sendDmManual, runWorkerOnce } from "./worker.js";
import { handleOnboard, onboardingStatus, listOnboardings } from "./onboarding.js";

function send(res, status, obj) {
  const body = redact(JSON.stringify(obj, null, 2));
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(body);
}

function readBody(req, max = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > max) { reject(new Error("Corpo grande demais")); req.destroy(); return; }
      chunks.push(c);
    });
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      if (!text) return resolve({});
      try { resolve(JSON.parse(text)); } catch { reject(new Error("JSON inválido")); }
    });
    req.on("error", reject);
  });
}

function authorized(req) {
  const expected = process.env.BREIEROS_SOCIAL_HTTP_TOKEN;
  if (!expected) return true;
  return req.headers.authorization === `Bearer ${expected}`;
}

export function createServer(deps = {}) {
  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, "http://localhost");
      if (!authorized(req)) return send(res, 401, { ok: false, error: "não autorizado" });

      if (req.method === "GET" && url.pathname === "/health") {
        return send(res, 200, {
          ok: true,
          module: "breieros-social",
          meta_system_user_token_configured: new MetaClient().hasToken(),
          google_client_secrets_found: fs.existsSync(googleClientSecretsPath()),
        });
      }
      if (req.method === "GET" && url.pathname === "/accounts") {
        return send(res, 200, { ok: true, accounts: publicAccounts() });
      }
      if (req.method === "GET" && url.pathname === "/history") {
        return send(res, 200, { ok: true, history: readHistory({ avatar: url.searchParams.get("avatar") || undefined, limit: Number(url.searchParams.get("limit") || 20) }) });
      }
      if (req.method === "GET" && url.pathname === "/escalations") {
        const all = url.searchParams.get("all") === "1" || url.searchParams.get("status") === "all";
        return send(res, 200, { ok: true, escalations: readEscalations({ pendingOnly: !all, avatar: url.searchParams.get("avatar") || undefined }) });
      }
      if (req.method === "POST" && url.pathname === "/reply-comment") {
        const body = await readBody(req);
        return send(res, 200, await replyCommentManual(body, deps));
      }
      if (req.method === "POST" && url.pathname === "/send-dm") {
        const body = await readBody(req);
        return send(res, 200, await sendDmManual(body, deps));
      }
      if (req.method === "POST" && url.pathname === "/worker/run") {
        const body = await readBody(req);
        const r = await runWorkerOnce({ dryRun: body.dry_run !== false, avatar: body.avatar, ...deps });
        return send(res, r.ok ? 200 : 502, r);
      }
      if (req.method === "POST" && url.pathname === "/onboard") {
        const body = await readBody(req);
        const r = handleOnboard(body);
        return send(res, r.ok ? 200 : 400, r);
      }
      if (req.method === "GET" && url.pathname === "/onboard") {
        return send(res, 200, { ok: true, onboardings: listOnboardings() });
      }
      if (req.method === "GET" && url.pathname.startsWith("/onboard/")) {
        const slug = decodeURIComponent(url.pathname.slice("/onboard/".length));
        try { return send(res, 200, onboardingStatus(slug)); } catch (e) { return send(res, 404, { ok: false, error: redact(e?.message || String(e)) }); }
      }
      if (req.method === "POST" && url.pathname === "/publish") {
        const body = await readBody(req);
        const result = await publish({ ...body, source: body.source || "http" }, deps);
        return send(res, result.ok ? 200 : 502, result);
      }
      return send(res, 404, { ok: false, error: "rota não encontrada" });
    } catch (err) {
      return send(res, 400, { ok: false, error: redact(err?.message || String(err)) });
    }
  });
}

export function startServer({ host = process.env.BREIEROS_SOCIAL_HOST || "127.0.0.1", port = Number(process.env.PORT || process.env.BREIEROS_SOCIAL_PORT || 8787) } = {}) {
  const server = createServer();
  server.listen(port, host, () => console.log(`breieros-social ouvindo em http://${host}:${port}`));
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) startServer();
