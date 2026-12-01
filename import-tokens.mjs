#!/usr/bin/env node
// Import OAuth tokens issued by `opencode mcp auth samokat` into tokens.json.
// Locates the opencode data dir (XDG_DATA_HOME aware), scans JSON files for an
// object holding the samokat OAuth tokens, and writes a normalized tokens.json.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { OPENCODE_ENV, PROJECT_DIR } from "./paths.mjs";

const SERVER = "samokat";
const DEFAULT_CLIENT_ID = "https://opencode.ai/oauth/opencode/client.json";
// Same resolution as proxy.mjs: relative to the project folder, not the current directory.
const OUT = path.resolve(PROJECT_DIR, process.env.TOKENS_FILE ?? "tokens.json");

function log(event, extra = {}) {
  process.stdout.write(
    JSON.stringify({ ts: new Date().toISOString(), event, ...extra }) + "\n",
  );
}

function fail(message) {
  process.stderr.write(message + "\n");
  process.exit(1);
}

// Strip //, /* */ and trailing commas from opencode's JSONC config. String-aware,
// because config values contain "https://".
function parseJsonc(text) {
  let out = "";
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      i = text.indexOf("*/", i + 2);
      if (i === -1) break;
      i++;
      continue;
    }
    out += ch;
  }
  return JSON.parse(out.replace(/,\s*([}\]])/g, "$1"));
}

function* jsonFiles(dir) {
  const queue = [dir];
  while (queue.length) {
    const current = queue.pop();
    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) queue.push(full);
      else if (/\.(json|jsonc)$/i.test(entry.name)) yield full;
    }
  }
}

// Depth-first search for the first object that looks like OAuth token storage.
// Opencode stores camelCase keys (accessToken/refreshToken/expiresAt); the OAuth
// RFC uses snake_case — accept both.
function findTokens(value, breadcrumbs = []) {
  if (!value || typeof value !== "object") return null;
  const hasSnake = typeof value.access_token === "string";
  const hasCamel = typeof value.accessToken === "string";
  if (hasSnake || hasCamel) {
    return { value, format: hasCamel ? "camel" : "snake", breadcrumbs: [...breadcrumbs] };
  }
  for (const [key, child] of Object.entries(value)) {
    const found = findTokens(child, [...breadcrumbs, key]);
    if (found) return found;
  }
  return null;
}

function containsName(value, name) {
  return JSON.stringify(value ?? "").includes(name);
}

function dataDirs() {
  const roots = [];
  if (process.env.XDG_DATA_HOME) roots.push(path.join(process.env.XDG_DATA_HOME, "opencode"));
  roots.push(path.join(OPENCODE_ENV.XDG_DATA_HOME, "opencode")); // project-local login (npm run login)
  roots.push(path.join(os.homedir(), ".local", "share", "opencode"));
  return [...new Set(roots)].filter((dir) => fs.existsSync(dir));
}

// Opencode's config lives under XDG_CONFIG_HOME (default ~/.config), not next to the data dir.
function configDirs() {
  const roots = [];
  if (process.env.XDG_CONFIG_HOME) roots.push(path.join(process.env.XDG_CONFIG_HOME, "opencode"));
  roots.push(path.join(OPENCODE_ENV.XDG_CONFIG_HOME, "opencode"));
  roots.push(path.join(os.homedir(), ".config", "opencode"));
  return [...new Set(roots)];
}

function readConfigClientId() {
  for (const dir of configDirs()) {
    for (const configName of ["opencode.jsonc", "opencode.json"]) {
      const configPath = path.join(dir, configName);
      if (!fs.existsSync(configPath)) continue;
      try {
        const config = parseJsonc(fs.readFileSync(configPath, "utf8"));
        const clientId = config?.mcp?.[SERVER]?.oauth?.client_id;
        if (typeof clientId === "string" && clientId) return { clientId, from: configPath };
      } catch (error) {
        log("config.parse_failed", { path: configPath, error: String(error) });
      }
    }
  }
  return null;
}

async function main() {
  const dirs = dataDirs();
  log("scan.start", { dirs });
  if (!dirs.length) fail("opencode data directory not found; run `opencode mcp auth samokat` first");

  let hit = null;
  for (const dir of dirs) {
    for (const file of jsonFiles(dir)) {
      let parsed;
      try {
        parsed = JSON.parse(fs.readFileSync(file, "utf8"));
      } catch (error) {
        log("file.parse_failed", { file, error: String(error) });
        continue;
      }
      if (!containsName(parsed, SERVER)) continue;
      const found = findTokens(parsed, [file]);
      if (found) {
        hit = { file, ...found };
        break;
      }
      log("file.no_tokens", { file });
    }
    if (hit) break;
  }

  if (!hit) fail("no OAuth tokens for `samokat` found in opencode data dirs");

  const configured = readConfigClientId();
  const clientId = hit.value.client_id ?? configured?.clientId ?? DEFAULT_CLIENT_ID;
  let expiresAt = null;
  if (hit.format === "camel") {
    if (typeof hit.value.expiresAt === "number") expiresAt = hit.value.expiresAt * 1000;
  } else if (typeof hit.value.expires_in === "number") {
    expiresAt = Date.now() + hit.value.expires_in * 1000;
  }
  const tokens = {
    client_id: clientId,
    access_token: hit.value.access_token ?? hit.value.accessToken,
    refresh_token: hit.value.refresh_token ?? hit.value.refreshToken ?? null,
    scope: hit.value.scope ?? null,
    expires_at: expiresAt,
    imported_at: new Date().toISOString(),
    source: hit.file,
  };

  // tmp + rename: the running proxy reloads tokens.json and must never see a half-written file.
  fs.writeFileSync(OUT + ".tmp", JSON.stringify(tokens, null, 2) + "\n");
  fs.renameSync(OUT + ".tmp", OUT);
  log("import.done", {
    source: hit.file,
    breadcrumbs: hit.breadcrumbs,
    hasRefreshToken: Boolean(tokens.refresh_token),
    client_id: clientId,
    expires_at: tokens.expires_at,
    out: OUT,
  });
  process.stderr.write(`Токены самоката импортированы в ${OUT}\n`);
}

main().catch((error) => fail(String(error)));
