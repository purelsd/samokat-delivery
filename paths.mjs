// Project-relative locations shared by the scripts: opencode keeps its whole
// footprint (config, login data, cache) inside ./data, so nothing depends on
// where the project is cloned.

import path from "node:path";
import { fileURLToPath } from "node:url";

export const PROJECT_DIR = path.dirname(fileURLToPath(import.meta.url));
export const DATA_DIR = path.join(PROJECT_DIR, "data");

// XDG variables opencode honours; set for every opencode run of this project.
export const OPENCODE_ENV = {
  XDG_CONFIG_HOME: path.join(DATA_DIR, "config"),
  XDG_DATA_HOME: path.join(DATA_DIR, "share"),
  XDG_CACHE_HOME: path.join(DATA_DIR, "cache"),
};
