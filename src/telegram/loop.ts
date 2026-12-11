// Cross-instance loop: heartbeat, durable queue consumption, leader
// election, and leader-only duties (Telegram bot, error flush, external
// answer cleanup, menu updates). 1s cadence, reentrancy-guarded.
//
// Restart-safe by construction: job claims are durable (no in-memory
// dedupe), so a TUI restart can never replay a consumed job.
import {
  apiRef, bot, isLeader, setIsLeader, leaderInterval, setLeaderInterval,
  bindSetup, TelegramConfig, setBot, logError,
} from '../core/runtime';
import { storeGet, storeSet, setTelegramStatus, cleanupStaleCacheFiles } from '../core/store';
import { electLeader, updateActiveProjects } from '../core/leader';
import { workdir } from '../core/ctx';
import { INSTANCE_ID } from '../core/runtime';
import { claimDue, ack, handleJob, takeSyncError, clearSyncError, reportError } from '../core/queue';
import { startTelegramBot, stopTelegramBot, notifyTelegram } from './bot';
import { triggerSessionsMenuUpdate } from '../core/store';
import { closeExternallyAnsweredQuestions } from './forms';

const QUESTION_CHECK_EVERY = 30;
const ERROR_FLUSH_STAMP_KEY = 'lastSyncErrorTimestamp';

// Polling is silent when it dies: after a network drop / sleep / 409 the bot
// object stays on globalThis, so `if (!bot)` never fires again. Watch it.
const PROBE_INTERVAL_MS = 60_000;
const PROBE_TIMEOUT_MS = 15_000;
const MAX_PROBE_FAILURES = 2;

let loopRunning = false;
let tick = 0;
let restartInFlight = false;
let lastProbeAt = 0;
let probeFailures = 0;

/** Tear down the current bot and build a fresh polling one, off the shared state. */
async function restartTelegramBot(reason: string) {
  if (restartInFlight) return;
  restartInFlight = true;
  try {
    const old = bot;
    logError('telegram:restart', new Error(reason));
    setBot(null);
    try {
      await (old as any)?.stopPolling?.({ cancel: true });
    } catch {}
    startTelegramBot();
  } finally {
    restartInFlight = false;
  }
}

/** Liveness probe: polling can report "running" while its socket is dead. */
async function probeBot() {
  const target = bot;
  if (!target) return;
  let timer: any;
  const timeout = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), PROBE_TIMEOUT_MS);
  });
  const ok = await Promise.race([
    target.getMe().then(() => true).catch(() => false),
    timeout,
  ]);
  clearTimeout(timer);
  if (bot !== target) return; // swapped while probing
  if (ok) {
    probeFailures = 0;
    return;
  }
  if (!bot?.isPolling?.()) {
    void restartTelegramBot('getMe failed and polling is not running');
    return;
  }
  probeFailures++;
  logError('telegram:probe', new Error(`getMe failed (${probeFailures}/${MAX_PROBE_FAILURES})`));
  if (probeFailures >= MAX_PROBE_FAILURES) {
    probeFailures = 0;
    void restartTelegramBot('getMe failed repeatedly');
  }
}

async function loop() {
  if (loopRunning) return;
  loopRunning = true;
  try {
    const now = Date.now();
    updateActiveProjects();

    // Consume this instance's queued jobs.
    const dir = workdir();
    if (dir) {
      for (const job of claimDue(dir, INSTANCE_ID)) {
        try {
          await handleJob(job);
          ack(job.id);
        } catch {
          ack(job.id, 'failed'); // error already reported via reportError
        }
      }
    }

    // Leader menu-update trigger.
    if (isLeader) {
      try {
        const ts = storeGet<number>('menuUpdateTimestamp', 0);
        const last = storeGet<number>('lastMenuFlush', 0);
        if (ts > last) {
          storeSet('lastMenuFlush', now);
          triggerSessionsMenuUpdate();
        }
      } catch {}
    }

    // Election.
    let elected = false;
    try {
      elected = electLeader(now);
    } catch (e) {
      logError('telegram:election', e);
    }
    if (elected) {
      if (!isLeader) {
        setIsLeader(true);
        startTelegramBot();
      } else if (!bot) {
        if (!restartInFlight) startTelegramBot();
      } else if (!bot.isPolling?.()) {
        // Bot object survived a reload/restart but its polling loop is gone.
        void restartTelegramBot('polling is not running');
      }
    } else if (isLeader) {
      setIsLeader(false);
      stopTelegramBot();
    }

    if (isLeader && bot) {
      // Liveness probe (every ~60s).
      if (!restartInFlight && now - lastProbeAt >= PROBE_INTERVAL_MS) {
        lastProbeAt = now;
        void probeBot();
      }
      // External answer cleanup (every ~30s).
      if (++tick % QUESTION_CHECK_EVERY === 0) {
        try {
          closeExternallyAnsweredQuestions();
        } catch (e) {
          logError('telegram:questions', e);
        }
      }
      // Flush execution errors to Telegram (clear-after-send).
      try {
        const err = takeSyncError();
        if (err && err.timestamp > storeGet<number>(ERROR_FLUSH_STAMP_KEY, 0)) {
          storeSet(ERROR_FLUSH_STAMP_KEY, err.timestamp);
          await notifyTelegram(`❌ ${err.action} failed: ${err.detail || 'unknown error'}`);
          clearSyncError();
        }
      } catch (e) {
        logError('telegram:syncError', e);
      }
    }
  } catch (e) {
    logError('telegram:loop', e);
  } finally {
    loopRunning = false;
  }
}

/**
 * Plugin entry for the Telegram integration. Binds ctx (reloading config
 * every time, including hot reloads) and starts the loop once per setup.
 */
export function initTelegram(ctx: any) {
  const cfg: TelegramConfig | null = bindSetup(ctx);
  if (!cfg) {
    setTelegramStatus('missing');
    return;
  }
  setTelegramStatus('ok');
  cleanupStaleCacheFiles();
  if (!leaderInterval) {
    void loop();
    setLeaderInterval(setInterval(loop, 1000));
  }
}

export { apiRef };
