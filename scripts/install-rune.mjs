#!/usr/bin/env node
// Installs opencode-provider-manager: the Rune UI plugin (rune/) into the OpenCode (Rune) plugins
// directory, and the server plugin (this repo root) into the OpenCode config "plugins" array.
// Dependency-free Node 22 ESM. Never reads or prints credentials.

import { existsSync } from "node:fs";
import { chmod, cp, lstat, mkdir, readFile, readlink, realpath, rename, rm, stat, symlink, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const PLUGIN_ID = "provider-manager";
const PACKAGE_NAME = "opencode-provider-manager";
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const RUNE_SOURCE = path.join(REPO_ROOT, "rune");
const DIST_ENTRY = path.join(REPO_ROOT, "dist", "index.js");

const USAGE = `Usage: node scripts/install-rune.mjs [options]

Installs the Rune UI plugin (rune/) and registers the server plugin in opencode.json.

Options:
  --copy           Copy rune/ instead of symlinking it
  --rune-only      Only install the Rune UI plugin; leave opencode.json alone
  --config <path>  OpenCode config file (default: $XDG_CONFIG_HOME/opencode/opencode.json)
  --status         Show installation status
  --uninstall      Remove the Rune plugin and the opencode.json "plugins" entry
  --dry-run        Print the actions without changing any file
  -h, --help       Show this help`;

function out(line = "") {
  process.stdout.write(`${line}\n`);
}

function err(line) {
  process.stderr.write(`${line}\n`);
}

class UsageError extends Error {}

function parseArgs(argv) {
  const opts = { copy: false, runeOnly: false, config: null, status: false, uninstall: false, dryRun: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    switch (a) {
      case "--copy":
        opts.copy = true;
        break;
      case "--rune-only":
        opts.runeOnly = true;
        break;
      case "--status":
        opts.status = true;
        break;
      case "--uninstall":
        opts.uninstall = true;
        break;
      case "--dry-run":
        opts.dryRun = true;
        break;
      case "-h":
      case "--help":
        opts.help = true;
        break;
      case "--config": {
        const v = argv[++i];
        if (!v || v.startsWith("--")) throw new UsageError("--config requires a path");
        opts.config = v;
        break;
      }
      default:
        if (a.startsWith("--config=")) {
          opts.config = a.slice("--config=".length);
          if (!opts.config) throw new UsageError("--config requires a path");
          break;
        }
        throw new UsageError(`Unknown option: ${a}`);
    }
  }
  if (opts.status && opts.uninstall) throw new UsageError("--status and --uninstall cannot be combined");
  return opts;
}

function expandHome(p) {
  if (p === "~") return os.homedir();
  if (p.startsWith("~/") || p.startsWith("~\\")) return path.join(os.homedir(), p.slice(2));
  return p;
}

function runePluginsDir() {
  const home = os.homedir();
  if (process.platform === "darwin") {
    return path.join(home, "Library", "Application Support", "rune-opencode", "plugins");
  }
  if (process.platform === "win32") {
    const appData = process.env.APPDATA || path.join(home, "AppData", "Roaming");
    return path.join(appData, "rune-opencode", "plugins");
  }
  const dataHome = process.env.XDG_DATA_HOME || path.join(home, ".local", "share");
  return path.join(dataHome, "rune-opencode", "plugins");
}

function resolveConfigPath(explicit) {
  if (explicit) return path.resolve(expandHome(explicit));
  const configHome = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
  const json = path.join(configHome, "opencode", "opencode.json");
  const jsonc = path.join(configHome, "opencode", "opencode.jsonc");
  if (!existsSync(json) && existsSync(jsonc)) return jsonc;
  return json;
}

/** Strips line and block comments plus trailing commas outside strings so JSONC parses as JSON. */
function stripJsonc(text) {
  let result = "";
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    const n = text[i + 1];
    if (inString) {
      result += c;
      if (c === "\\") {
        result += n ?? "";
        i++;
      } else if (c === '"') {
        inString = false;
      }
      continue;
    }
    if (c === '"') {
      inString = true;
      result += c;
    } else if (c === "/" && n === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      result += "\n";
    } else if (c === "/" && n === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++;
      i++;
    } else {
      result += c;
    }
  }
  return result.replace(/,(\s*[}\]])/g, "$1");
}

async function readConfig(configPath) {
  let text;
  try {
    text = await readFile(configPath, "utf8");
  } catch (e) {
    if (e && e.code === "ENOENT") return { exists: false, config: {}, hadComments: false };
    throw e;
  }
  if (text.trim() === "") return { exists: true, config: {}, hadComments: false };
  try {
    return { exists: true, config: JSON.parse(text), hadComments: false };
  } catch {
    try {
      return { exists: true, config: JSON.parse(stripJsonc(text)), hadComments: true };
    } catch (e) {
      throw new Error(`Cannot parse ${configPath}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
}

/** Atomic write via temp file + rename; follows symlinks to the real target and keeps its mode. */
async function writeConfigAtomic(configPath, config) {
  let target = configPath;
  try {
    target = await realpath(configPath);
  } catch {
    // New file: write at the given path.
  }
  let mode = 0o600;
  try {
    mode = (await stat(target)).mode & 0o777;
  } catch {
    // Default mode for a new file.
  }
  await mkdir(path.dirname(target), { recursive: true });
  const tmp = path.join(path.dirname(target), `.${path.basename(target)}.${process.pid}.${Date.now()}.tmp`);
  try {
    await writeFile(tmp, `${JSON.stringify(config, null, 2)}\n`, { mode });
    await chmod(tmp, mode);
    await rename(tmp, target);
  } catch (e) {
    await rm(tmp, { force: true });
    throw e;
  }
}

function entryPath(entry) {
  if (typeof entry === "string") return entry;
  if (Array.isArray(entry) && typeof entry[0] === "string") return entry[0];
  if (entry && typeof entry === "object") {
    for (const key of ["package", "path", "name", "module", "id"]) {
      if (typeof entry[key] === "string") return entry[key];
    }
  }
  return null;
}

function isOurEntry(entry, repoReal) {
  const p = entryPath(entry);
  if (p === null) return false;
  if (p === PACKAGE_NAME || p.startsWith(`${PACKAGE_NAME}@`)) return true;
  const raw = p.startsWith("file://") ? fileURLToPath(p) : expandHome(p);
  if (!path.isAbsolute(raw)) return false;
  const resolved = path.resolve(raw);
  const candidates = new Set([REPO_ROOT, repoReal, path.join(REPO_ROOT, "dist", "index.js"), path.join(repoReal, "dist", "index.js")]);
  return candidates.has(resolved);
}

async function describeRuneInstall(dest) {
  let info;
  try {
    info = await lstat(dest);
  } catch {
    return { kind: "missing" };
  }
  if (info.isSymbolicLink()) {
    const link = await readlink(dest);
    const target = path.resolve(path.dirname(dest), link);
    const exists = existsSync(target);
    let ours = false;
    try {
      ours = (await realpath(target)) === (await realpath(RUNE_SOURCE));
    } catch {
      ours = false;
    }
    return { kind: "symlink", target, exists, ours };
  }
  if (info.isDirectory()) return { kind: "directory" };
  return { kind: "file" };
}

function claudeConfigDirs(config) {
  const providers = config && typeof config === "object" ? config.providers : undefined;
  const agent = providers && typeof providers === "object" ? providers["claude-agent"] : undefined;
  const settings = agent && typeof agent === "object" ? agent.settings : undefined;
  const dir = settings && typeof settings === "object" ? settings.configDir : undefined;
  if (typeof dir === "string") return [dir];
  if (Array.isArray(dir)) return dir.filter((d) => typeof d === "string");
  return [];
}

async function status(ctx) {
  out(`Repository:      ${REPO_ROOT}`);
  out(`Server build:    ${existsSync(DIST_ENTRY) ? `built (${DIST_ENTRY})` : "NOT built (run `npm run build`)"}`);

  const rune = await describeRuneInstall(ctx.runeDest);
  let runeLine;
  switch (rune.kind) {
    case "missing":
      runeLine = "not installed";
      break;
    case "symlink":
      runeLine = `symlink -> ${rune.target}${rune.exists ? "" : " (BROKEN)"}${rune.ours ? "" : " (not this repo)"}`;
      break;
    case "directory":
      runeLine = "installed (copied directory)";
      break;
    default:
      runeLine = "unexpected file at install path";
  }
  out(`Rune plugin:     ${runeLine}`);
  out(`  path:          ${ctx.runeDest}`);

  out(`OpenCode config: ${ctx.configPath}`);
  let parsed;
  try {
    parsed = await readConfig(ctx.configPath);
  } catch (e) {
    out(`  error:         ${e instanceof Error ? e.message : String(e)}`);
    return;
  }
  if (!parsed.exists) {
    out("  (file does not exist)");
    return;
  }
  const plugins = Array.isArray(parsed.config.plugins) ? parsed.config.plugins : [];
  const ours = plugins.filter((p) => isOurEntry(p, ctx.repoReal));
  out(`Server plugin:   ${ours.length > 0 ? `registered (${ours.map(entryPath).join(", ")})` : 'not registered in "plugins"'}`);
  const dirs = claudeConfigDirs(parsed.config);
  if (dirs.length === 0) {
    out('claude-agent:    no providers["claude-agent"].settings.configDir configured');
  } else {
    out("claude-agent configDirs (priority order):");
    dirs.forEach((d, i) => {
      const exists = existsSync(expandHome(d));
      out(`  ${i + 1}. ${d}${exists ? "" : " (missing)"}`);
    });
  }
}

async function removeRune(ctx) {
  const rune = await describeRuneInstall(ctx.runeDest);
  if (rune.kind === "missing") {
    out(`Rune plugin not installed at ${ctx.runeDest}`);
    return;
  }
  if (rune.kind === "symlink") {
    out(`${ctx.dryRun ? "[dry-run] would remove" : "Removing"} symlink ${ctx.runeDest}`);
    if (!ctx.dryRun) await unlink(ctx.runeDest);
  } else {
    out(`${ctx.dryRun ? "[dry-run] would remove" : "Removing"} ${rune.kind} ${ctx.runeDest}`);
    if (!ctx.dryRun) await rm(ctx.runeDest, { recursive: true, force: true });
  }
}

async function installRune(ctx) {
  if (!existsSync(path.join(RUNE_SOURCE, "plugin.toml"))) {
    throw new Error(`Rune plugin source not found: ${path.join(RUNE_SOURCE, "plugin.toml")}`);
  }
  const rune = await describeRuneInstall(ctx.runeDest);
  if (!ctx.copy && rune.kind === "symlink" && rune.ours) {
    out(`Rune plugin already symlinked: ${ctx.runeDest} -> ${rune.target}`);
    return;
  }
  if (rune.kind !== "missing") await removeRune(ctx);

  if (ctx.dryRun) {
    if (!existsSync(ctx.pluginsDir)) out(`[dry-run] would create directory ${ctx.pluginsDir}`);
  } else {
    await mkdir(ctx.pluginsDir, { recursive: true });
  }

  if (ctx.copy) {
    out(`${ctx.dryRun ? "[dry-run] would copy" : "Copying"} ${RUNE_SOURCE} -> ${ctx.runeDest}`);
    if (!ctx.dryRun) await cp(RUNE_SOURCE, ctx.runeDest, { recursive: true });
  } else {
    out(`${ctx.dryRun ? "[dry-run] would symlink" : "Symlinking"} ${ctx.runeDest} -> ${RUNE_SOURCE}`);
    if (!ctx.dryRun) await symlink(RUNE_SOURCE, ctx.runeDest, process.platform === "win32" ? "junction" : "dir");
  }
}

async function updateConfig(ctx, mode) {
  const parsed = await readConfig(ctx.configPath);
  const config = parsed.config;
  if (config === null || typeof config !== "object" || Array.isArray(config)) {
    throw new Error(`${ctx.configPath} is not a JSON object`);
  }
  if (config.plugins !== undefined && !Array.isArray(config.plugins)) {
    throw new Error(`${ctx.configPath}: "plugins" is not an array; refusing to modify it`);
  }
  const plugins = Array.isArray(config.plugins) ? config.plugins : [];
  const kept = plugins.filter((p) => !isOurEntry(p, ctx.repoReal));
  const removed = plugins.length - kept.length;

  let next;
  if (mode === "register") {
    if (removed === 1 && plugins.some((p) => entryPath(p) === REPO_ROOT)) {
      out(`Server plugin already registered in ${ctx.configPath}`);
      return;
    }
    next = [...kept, REPO_ROOT];
    out(`${ctx.dryRun ? "[dry-run] would register" : "Registering"} server plugin ${REPO_ROOT} in ${ctx.configPath} "plugins"`);
  } else {
    if (removed === 0) {
      out(`Server plugin not registered in ${ctx.configPath}`);
      return;
    }
    next = kept;
    out(`${ctx.dryRun ? "[dry-run] would remove" : "Removing"} ${removed} server plugin entr${removed === 1 ? "y" : "ies"} from ${ctx.configPath} "plugins"`);
  }
  if (parsed.hadComments) {
    out(`  note: ${path.basename(ctx.configPath)} contains comments, which will not be preserved`);
  }
  if (ctx.dryRun) return;
  await writeConfigAtomic(ctx.configPath, { ...config, plugins: next });
}

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (e) {
    if (e instanceof UsageError) {
      err(e.message);
      err(USAGE);
      return 2;
    }
    throw e;
  }
  if (opts.help) {
    out(USAGE);
    return 0;
  }

  const pluginsDir = runePluginsDir();
  let repoReal = REPO_ROOT;
  try {
    repoReal = await realpath(REPO_ROOT);
  } catch {
    // Keep the unresolved path.
  }
  const ctx = {
    ...opts,
    pluginsDir,
    runeDest: path.join(pluginsDir, PLUGIN_ID),
    configPath: resolveConfigPath(opts.config),
    repoReal,
  };

  if (opts.status) {
    await status(ctx);
    return 0;
  }

  if (opts.uninstall) {
    await removeRune(ctx);
    if (!opts.runeOnly) await updateConfig(ctx, "unregister");
    out(opts.dryRun ? "Dry run complete; nothing changed." : "Uninstalled. Restart the OpenCode server and reload OpenCode (Rune).");
    return 0;
  }

  if (!opts.runeOnly && !existsSync(DIST_ENTRY)) {
    err(`Server plugin is not built: ${DIST_ENTRY} is missing.`);
    err("Run `npm run build` first (or pass --rune-only to install only the UI plugin).");
    return 1;
  }

  await installRune(ctx);
  if (!opts.runeOnly) await updateConfig(ctx, "register");
  if (opts.dryRun) {
    out("Dry run complete; nothing changed.");
  } else {
    out("Done. OpenCode reloads the server plugin automatically (or run /reload). In OpenCode (Rune), reload and trust the plugin under");
    out("Settings -> Extensions -> Plugins.");
  }
  return 0;
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (e) => {
    err(`install-rune: ${e instanceof Error ? e.message : String(e)}`);
    process.exitCode = 1;
  },
);