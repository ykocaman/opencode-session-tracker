// Plugin runtime: module state that must survive opencode hot-reloads.
//
// Hot reload re-evaluates every module (wiping `let` bindings) but keeps
// `globalThis`. The Telegram polling bot lives there, so on reload we must
// RE-SYNC from globalThis + config instead of assuming fresh state.
// Saga lesson: startTelegramBot early-returned on the surviving bot while
// module-level allowedUsers reset to [] -> all notifies + incoming auth
// silently dead. bindSetup() below makes that impossible: every setup()
// re-binds ctx and reloads allowedUsers from disk, unconditionally.
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import os from 'os';
import TelegramBot from 'node-telegram-bot-api';

const G = globalThis as any;
G.__stRuntime = G.__stRuntime || {};
const RT = G.__stRuntime;

// Process-stable identity. Deriving this per module evaluation broke hot
// reload: the reloaded module got a new UUID, so it could never own the
// lock the previous module instance kept refreshing and never reached
// startTelegramBot for the surviving (possibly dead) bot.
export const INSTANCE_ID: string = RT.instanceId || (RT.instanceId = crypto.randomUUID());

export const STATE_DIR = path.join(os.homedir(), '.cache', 'opencode-session-tracker');
try {
  if (!fs.existsSync(STATE_DIR)) fs.mkdirSync(STATE_DIR, { recursive: true });
} catch (e) {}

export const LOCK_FILE = path.join(STATE_DIR, 'session-tracker.lock');
/** Legacy single-JSON store (pre-rewrite). Read-only fallback for migration. */
export const LEGACY_STATE_FILE = path.join(STATE_DIR, 'session-tracker.json');

export function logDebug(_msg: string) {
  // Disabled in production
}

export const LOG_FILE = path.join(STATE_DIR, 'session-tracker.log');
// Hard cap on disk use: 256 KB live file + one rotated copy (512 KB total).
const LOG_MAX_BYTES = 256 * 1024;
// A dead socket retries every second; identical failures are logged once per
// window instead of flooding both opencode's log and this file.
const LOG_DEDUPE_MS = 5 * 60_000;
const LOG_MAX_KEYS = 100;
const LOG_LINE_MAX = 400;

type LogThrottle = { ts: number; suppressed: number };
const logThrottle: Map<string, LogThrottle> =
  RT.logThrottle || (RT.logThrottle = new Map());

/**
 * Errors inside the TUI process never reach a log file (opencode swallows
 * plugin stderr), so a silently dead Telegram bot leaves no trace. Append to
 * a rotating file next to the state so failures are diagnosable after the
 * fact. Throttled so a failing poll loop cannot grow the file without bound.
 */
export function logError(scope: string, err: unknown) {
  const detail = (err as any)?.stack || (err as any)?.message || String(err);
  const firstLine = String(detail).split('\n')[0];
  const key = `${scope}|${firstLine}`;
  const now = Date.now();
  const prev = logThrottle.get(key);
  if (prev && now - prev.ts < LOG_DEDUPE_MS) {
    prev.suppressed++;
    return;
  }
  const suppressed = prev?.suppressed || 0;
  if (logThrottle.size >= LOG_MAX_KEYS) {
    for (const [k, v] of logThrottle) {
      if (now - v.ts >= LOG_DEDUPE_MS) logThrottle.delete(k);
    }
    if (logThrottle.size >= LOG_MAX_KEYS) logThrottle.clear();
  }
  logThrottle.set(key, { ts: now, suppressed: 0 });
  const note = suppressed > 0 ? ` (+${suppressed} similar suppressed)` : '';
  try {
    console.error(`[${scope}]`, detail, note);
  } catch {}
  try {
    try {
      if (fs.statSync(LOG_FILE).size > LOG_MAX_BYTES) {
        fs.renameSync(LOG_FILE, `${LOG_FILE}.1`);
      }
    } catch {}
    const line = firstLine.slice(0, LOG_LINE_MAX);
    fs.appendFileSync(LOG_FILE, `${new Date().toISOString()} [${scope}] ${line}${note}\n`);
  } catch {}
}

// --- Surviving state (mirrored to globalThis) ---

export let bot: TelegramBot | null = RT.bot || null;
export function setBot(newBot: TelegramBot | null) {
  bot = newBot;
  if (newBot) RT.bot = newBot;
  else delete RT.bot;
}

export let apiRef: any = RT.ctx || null;
export function setApiRef(api: any) {
  apiRef = api;
  RT.ctx = api;
}

export let allowedUsers: number[] = RT.allowedUsers || [];
export function setAllowedUsers(users: number[]) {
  allowedUsers = users;
  RT.allowedUsers = users;
}

export function isAllowed(userId: number): boolean {
  return allowedUsers.includes(userId);
}

// --- Ephemeral per-setup state (fresh on every reload is correct) ---

export let selectedModel: any = null;
export function setSelectedModel(model: any) {
  selectedModel = model;
}

export let activeProjectDir: string | null = null;
export function setActiveProjectDir(dir: string | null) {
  activeProjectDir = dir;
}

export let isLeader = false;
export function setIsLeader(val: boolean) {
  isLeader = val;
}

export let leaderInterval: any = null;
export function setLeaderInterval(interval: any) {
  leaderInterval = interval;
}

export let lastSessionsMessage: { chatId: number; messageId: number; timestamp: number } | null = null;
export function setLastSessionsMessage(msg: typeof lastSessionsMessage) {
  lastSessionsMessage = msg;
}

export let lastProjectsMessage: { chatId: number; messageId: number; timestamp: number } | null = null;
export function setLastProjectsMessage(msg: typeof lastProjectsMessage) {
  lastProjectsMessage = msg;
}

export let lastHistoryMessage: { chatId: number; messageId: number; timestamp: number } | null = null;
export function setLastHistoryMessage(msg: typeof lastHistoryMessage) {
  lastHistoryMessage = msg;
}

/** Monotonic setup counter — staleness guard for async work started pre-reload. */
export let setupVersion = 0;

export interface TelegramConfig {
  token: string;
  allowedUsers: number[];
}

export function loadConfig(): TelegramConfig | null {
  const configPath = path.join(os.homedir(), '.config', 'opencode', 'telegram.json');
  if (!fs.existsSync(configPath)) return null;
  try {
    const data = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    if (data.token && Array.isArray(data.allowedUsers)) return data;
  } catch (err) {
    console.error('[Telegram] Error reading config', err);
  }
  return null;
}

/**
 * Called on EVERY plugin setup (including hot reloads). Re-binds ctx,
 * re-syncs the surviving bot, reloads allowedUsers from disk, resets
 * election state so this setup re-elects cleanly.
 */
export function bindSetup(ctx: any): TelegramConfig | null {
  setApiRef(ctx);
  setupVersion++;
  setIsLeader(false);
  setLeaderInterval(null);
  // Re-sync surviving globals (module lets were just re-initialized).
  bot = RT.bot || null;
  const cfg = loadConfig();
  setAllowedUsers(cfg?.allowedUsers || []);
  return cfg;
}
