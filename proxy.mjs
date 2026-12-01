#!/usr/bin/env node
// Local reverse proxy: forwards MCP requests to the Samokat upstream, injecting
// the OAuth bearer token from tokens.json and refreshing it on expiry or 401.
// Listens on 127.0.0.1 only. Logs as JSON Lines on stdout.

import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HOST = "127.0.0.1";
const PORT = Number(process.env.PORT ?? 8317);
const UPSTREAM = process.env.UPSTREAM ?? "https://ai.samokat.ru/mcp";
// Relative paths resolve against the project folder, absolute ones (incl. D:\...) are kept as is.
const TOKENS_FILE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), process.env.TOKENS_FILE ?? "tokens.json");
const TOKEN_URL = process.env.TOKEN_URL ?? "https://auth.samokat.ru/oauth2/token";
// RFC 8707: Samokat binds tokens to this resource audience; the refresh request must name it too,
// otherwise the token endpoint replies 400 invalid_target.
const RESOURCE = process.env.RESOURCE ?? "https://ai.samokat.ru/mcp";
const EXPIRY_MARGIN_MS = 60_000;

function log(event, extra = {}) {
  process.stdout.write(
    JSON.stringify({ ts: new Date().toISOString(), event, ...extra }) + "\n",
  );
}

function fail(message) {
  process.stderr.write(message + "\n");
  process.exit(1);
}

let tokens = null;
let tokensMtime = 0;

function loadTokens() {
  const raw = fs.readFileSync(TOKENS_FILE, "utf8");
  const parsed = JSON.parse(raw);
  if (typeof parsed.access_token !== "string") throw new Error("tokens.json has no access_token");
  if (typeof parsed.client_id !== "string") throw new Error("tokens.json has no client_id");
  tokens = parsed;
  tokensMtime = fs.statSync(TOKENS_FILE).mtimeMs;
}

// `npm run import` after a re-login rewrites tokens.json while the proxy runs:
// pick the new tokens up instead of refreshing (and overwriting) the stale chain.
function reloadTokensIfChanged() {
  if (refreshInFlight) return;
  let mtime;
  try {
    mtime = fs.statSync(TOKENS_FILE).mtimeMs;
  } catch {
    return;
  }
  if (mtime === tokensMtime) return;
  loadTokens();
  log("tokens.reloaded");
}

function saveTokens() {
  const tmp = TOKENS_FILE + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(tokens, null, 2) + "\n");
  fs.renameSync(tmp, TOKENS_FILE);
  tokensMtime = fs.statSync(TOKENS_FILE).mtimeMs;
}

function tokenExpired() {
  return typeof tokens.expires_at === "number" && Date.now() >= tokens.expires_at - EXPIRY_MARGIN_MS;
}

function tokenRequest(form) {
  const body = new URLSearchParams(form).toString();
  return new Promise((resolve, reject) => {
    const req = https.request(
      TOKEN_URL,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          "Content-Length": Buffer.byteLength(body),
          Accept: "application/json",
        },
      },
      (res) => {
        let data = "";
        res.on("data", (chunk) => (data += chunk));
        res.on("end", () => {
          try {
            resolve({ status: res.statusCode, body: JSON.parse(data) });
          } catch {
            reject(new Error(`token endpoint returned non-JSON (HTTP ${res.statusCode})`));
          }
        });
      },
    );
    req.setTimeout(30_000, () => req.destroy(new Error("token endpoint timeout")));
    req.on("error", reject);
    req.end(body);
  });
}

let refreshInFlight = null;

async function refreshTokens(reason) {
  if (refreshInFlight) return refreshInFlight;
  // Throw, not exit: one request fails with 502, the proxy keeps running and picks up re-imported tokens.
  if (!tokens.refresh_token) throw new Error("no refresh_token stored; re-run `npm run import` after `opencode mcp auth samokat`");
  refreshInFlight = (async () => {
    log("token.refresh.start", { reason });
    const result = await tokenRequest({
      grant_type: "refresh_token",
      refresh_token: tokens.refresh_token,
      client_id: tokens.client_id,
      resource: RESOURCE,
    });
    if (result.status !== 200 || typeof result.body.access_token !== "string") {
      throw new Error(`refresh failed: HTTP ${result.status} ${JSON.stringify(result.body).slice(0, 300)}`);
    }
    tokens.access_token = result.body.access_token;
    if (typeof result.body.refresh_token === "string") tokens.refresh_token = result.body.refresh_token;
    if (typeof result.body.scope === "string") tokens.scope = result.body.scope;
    tokens.expires_at = typeof result.body.expires_in === "number" ? Date.now() + result.body.expires_in * 1000 : null;
    tokens.refreshed_at = new Date().toISOString();
    saveTokens();
    log("token.refresh.done", { expires_at: tokens.expires_at, scope: tokens.scope });
  })().finally(() => {
    refreshInFlight = null;
  });
  return refreshInFlight;
}

// Hop-by-hop and managed headers must not be forwarded verbatim.
const DROP_REQUEST_HEADERS = new Set([
  "host",
  "connection",
  "keep-alive",
  "proxy-connection",
  "transfer-encoding",
  "te",
  "trailer",
  "upgrade",
  "content-length",
  "expect",
  "authorization",
]);

const DROP_RESPONSE_HEADERS = new Set(["connection", "keep-alive", "transfer-encoding", "content-length"]);

function upstreamUrl(req) {
  const target = new URL(UPSTREAM);
  const incoming = new URL(req.url, `http://${HOST}:${PORT}`);
  // Root and the proxy's own /mcp alias map to the upstream path; anything else passes through.
  let pathname = incoming.pathname;
  if (pathname === "/" || pathname === "/mcp") pathname = target.pathname;
  const merged = new URL(target.origin + pathname + incoming.search);
  return merged;
}

const server = http.createServer(async (req, res) => {
  const started = Date.now();
  try {
    reloadTokensIfChanged();
    if (tokenExpired()) await refreshTokens("expired");

    // The incoming body is a one-shot stream: read it once so the 401 retry can resend it.
    const body = await new Promise((resolve, reject) => {
      const chunks = [];
      req.on("data", (chunk) => chunks.push(chunk));
      req.on("end", () => resolve(Buffer.concat(chunks)));
      req.on("error", reject);
    });
    const url = upstreamUrl(req);

    const attempt = () =>
      new Promise((resolve, reject) => {
        const upstream = https.request(
          url,
          {
            method: req.method,
            headers: {
              ...Object.fromEntries(
                Object.entries(req.headers).filter(([name]) => !DROP_REQUEST_HEADERS.has(name.toLowerCase())),
              ),
              Host: url.host,
              Authorization: `Bearer ${tokens.access_token}`,
              "Content-Length": body.length,
            },
          },
          resolve,
        );
        upstream.setTimeout(120_000, () => {
          upstream.destroy(new Error("upstream timeout"));
        });
        upstream.on("error", reject);
        upstream.end(body);
      });

    let upstreamRes = await attempt();
    if (upstreamRes.statusCode === 401) {
      log("upstream.unauthorized", { retrying: true });
      upstreamRes.resume(); // discard the 401 body so the socket is released
      await refreshTokens("401");
      upstreamRes = await attempt();
    }

    res.writeHead(upstreamRes.statusCode, {
      ...Object.fromEntries(
        Object.entries(upstreamRes.headers).filter(([name]) => !DROP_RESPONSE_HEADERS.has(name.toLowerCase())),
      ),
    });
    upstreamRes.pipe(res);
    upstreamRes.on("end", () => {
      log("request.done", { method: req.method, url: req.url, status: upstreamRes.statusCode, ms: Date.now() - started });
    });
    upstreamRes.on("error", (error) => {
      log("request.upstream_error", { url: req.url, error: String(error) });
      res.destroy();
    });
  } catch (error) {
    log("request.failed", { method: req.method, url: req.url, error: String(error) });
    if (!res.headersSent) res.writeHead(502, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "proxy_failure", detail: String(error) }));
  }
});

if (!fs.existsSync(TOKENS_FILE)) {
  fail(`tokens file not found: ${TOKENS_FILE} — run \`npm run import\` first`);
}
loadTokens();

server.listen(PORT, HOST, () => {
  log("proxy.listening", {
    host: HOST,
    port: PORT,
    upstream: UPSTREAM,
    client_id: tokens.client_id,
    expires_at: tokens.expires_at,
    has_refresh_token: Boolean(tokens.refresh_token),
  });
});
