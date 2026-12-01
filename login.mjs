#!/usr/bin/env node
// Log in to Samokat through the locally installed opencode, then import the tokens.
// Equivalent of the manual flow: set XDG_* to ./data, `opencode mcp auth samokat`, `npm run import`.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { OPENCODE_ENV, PROJECT_DIR } from "./paths.mjs";

// The tracked opencode.jsonc is the source of truth; the copy under data/ is what opencode reads.
const configDir = path.join(OPENCODE_ENV.XDG_CONFIG_HOME, "opencode");
fs.mkdirSync(configDir, { recursive: true });
fs.copyFileSync(path.join(PROJECT_DIR, "opencode.jsonc"), path.join(configDir, "opencode.jsonc"));

// Resolve the binary from the package itself: opencode.exe on Windows, opencode elsewhere.
const require = createRequire(import.meta.url);
const pkgPath = require.resolve("opencode-ai/package.json");
const bin = path.join(path.dirname(pkgPath), require(pkgPath).bin.opencode);

const env = { ...process.env, ...OPENCODE_ENV };
const run = (cmd, args) => spawnSync(cmd, args, { cwd: PROJECT_DIR, env, stdio: "inherit" }).status ?? 1;

const authStatus = run(bin, ["mcp", "auth", "samokat"]);
if (authStatus !== 0) process.exit(authStatus);
process.exit(run(process.execPath, [path.join(PROJECT_DIR, "import-tokens.mjs")]));
