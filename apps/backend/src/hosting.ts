// BOTIVA hosting engine: every bot runs in its own independent OS process that
// survives dashboard logouts and browser closes. The backend supervises processes
// it spawned and adopts running workers through their heartbeat after a restart.

import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { getDb, newId, notify, audit } from '../../../packages/db/src/index';
import { config, ownerDiscordId } from './config';
import { redactText } from './crypto';

const MANAGED = new Map<string, { child: ChildProcess; startedAt: number }>();
const STOPPING = new Set<string>();
const RESTARTS = new Map<string, number>();

let monitorTimer: NodeJS.Timeout | null = null;

const FATAL_TOKEN = /invalid bot token|token decryption|no bot token|improper token|401: unauthorized/i;

function runtimeCommand(botId: string): { cmd: string; args: string[]; cwd: string } {
  const root = process.cwd();
  const distEntry = path.join(root, 'dist', 'bot-runtime.js');
  if (fs.existsSync(distEntry)) return { cmd: process.execPath, args: [distEntry, botId], cwd: root };
  const srcEntry = path.join(root, 'apps', 'bot-runtime', 'src', 'index.ts');
  const tsxCli = path.join(root, 'node_modules', 'tsx', 'dist', 'cli.mjs');
  if (fs.existsSync(tsxCli)) return { cmd: process.execPath, args: [tsxCli, srcEntry, botId], cwd: root };
  return { cmd: 'tsx', args: [srcEntry, botId], cwd: root };
}

async function notifyOwnerUser(kind: string, title: string, body: string, link = '/owner') {
  try {
    const db = await getDb();
    const owner = await db.get('SELECT id FROM users WHERE discord_id = ?', [ownerDiscordId()]);
    if (owner) await notify(db, owner.id, kind, title, body, link);
  } catch { /* owner row may not exist yet */ }
}

async function writeLog(botId: string, level: string, message: string) {
  try {
    const db = await getDb();
    const clean = redactText(message).replace(/\u001b\[[0-9;]*m/g, '').slice(0, 2000);
    if (clean.trim()) await db.run('INSERT INTO runtime_logs (id, bot_id, level, message, created_at) VALUES (?,?,?,?,?)', [newId(), botId, level, clean, Date.now()]);
  } catch { /* ignore logging failures */ }
}

export function isManaged(botId: string): boolean {
  return MANAGED.has(botId);
}

export function managedCount(): number {
  return MANAGED.size;
}

/** Spawn (or verify) the worker process for a bot that should be running. */
export async function spawnBot(botId: string, reason = 'start'): Promise<{ ok: boolean; message: string }> {
  const db = await getDb();
  const bot = await db.get('SELECT * FROM bots WHERE id = ?', [botId]);
  if (!bot) return { ok: false, message: 'Bot not found.' };
  if (MANAGED.has(botId)) return { ok: true, message: 'Bot process is already running.' };

  await db.run('UPDATE bots SET status = ?, desired_state = ?, updated_at = ? WHERE id = ?', ['starting', 'running', botId, Date.now()]);
  const { cmd, args, cwd } = runtimeCommand(botId);
  let child: ChildProcess;
  try {
    child = spawn(cmd, args, {
      cwd,
      env: { ...process.env, BOTIVA_BOT_ID: botId, NODE_ENV: config.isProd ? 'production' : 'development' },
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: false,
    });
  } catch (e: any) {
    const msg = redactText(String(e?.message || e));
    await db.run('UPDATE bots SET status = ?, desired_state = ?, last_error = ?, updated_at = ? WHERE id = ?', ['error', 'stopped', msg, botId, Date.now()]);
    return { ok: false, message: msg };
  }
  MANAGED.set(botId, { child, startedAt: Date.now() });
  STOPPING.delete(botId);

  child.stdout?.on('data', (buf: Buffer) => { void writeLog(botId, 'console', buf.toString('utf8')); });
  child.stderr?.on('data', (buf: Buffer) => { void writeLog(botId, 'stderr', buf.toString('utf8')); });

  await db.run('INSERT INTO deployments (id, bot_id, action, status, message, created_at) VALUES (?,?,?,?,?,?)', [newId(), botId, reason, 'started', `Worker pid ${child.pid}`, Date.now()]);

  child.on('exit', (code, signal) => { void handleExit(botId, code, signal); });
  child.on('error', (err) => { void writeLog(botId, 'error', `Spawn error: ${err.message}`); });

  return { ok: true, message: 'Bot process launched.' };
}

async function handleExit(botId: string, code: number | null, signal: NodeJS.Signals | null) {
  const entry = MANAGED.get(botId);
  MANAGED.delete(botId);
  const db = await getDb();
  const bot = await db.get('SELECT * FROM bots WHERE id = ?', [botId]);
  if (!bot) return;
  const uptimeMs = entry ? Date.now() - entry.startedAt : 0;

  if (STOPPING.has(botId) || bot.desired_state !== 'running') {
    STOPPING.delete(botId);
    await db.run('UPDATE bots SET status = ?, updated_at = ? WHERE id = ?', [bot.desired_state === 'running' ? 'stopped' : 'stopped', botId, Date.now()]);
    await db.run('INSERT INTO deployments (id, bot_id, action, status, message, created_at) VALUES (?,?,?,?,?,?)', [newId(), botId, 'stop', 'stopped', `Worker exited (code ${code ?? 'null'}, signal ${signal ?? 'none'})`, Date.now()]);
    return;
  }

  // Unexpected exit while the bot should be running.
  const lastError = String(bot.last_error || '');
  await writeLog(botId, 'error', `Worker exited unexpectedly (code ${code ?? 'null'}, signal ${signal ?? 'none'}).`);

  if (FATAL_TOKEN.test(lastError)) {
    await db.run('UPDATE bots SET status = ?, desired_state = ?, updated_at = ? WHERE id = ?', ['error', 'stopped', botId, Date.now()]);
    await db.run('INSERT INTO deployments (id, bot_id, action, status, message, created_at) VALUES (?,?,?,?,?,?)', [newId(), botId, 'crash', 'failed', lastError.slice(0, 300), Date.now()]);
    await notify(db, bot.user_id, 'bot_crashed', `Bot "${bot.name}" stopped`, `The bot could not connect: ${lastError.slice(0, 180)}`, `/bots/${botId}`);
    await notifyOwnerUser('bot_crash', `Bot crash: ${bot.name}`, `Bot ${botId} failed with a fatal token error.`, `/owner/bots`);
    return;
  }

  if (uptimeMs > 60_000) RESTARTS.set(botId, 0);
  const attempt = RESTARTS.get(botId) ?? 0;

  if (attempt >= 5) {
    await db.run('UPDATE bots SET status = ?, desired_state = ?, restart_count = COALESCE(restart_count, 0) + 1, updated_at = ? WHERE id = ?', ['error', 'stopped', botId, Date.now()]);
    await db.run('INSERT INTO deployments (id, bot_id, action, status, message, created_at) VALUES (?,?,?,?,?,?)', [newId(), botId, 'crash', 'failed', 'Crash loop detected — automatic restarts are paused.', Date.now()]);
    await notify(db, bot.user_id, 'bot_crashed', `Bot "${bot.name}" crashed`, 'The bot crashed repeatedly and automatic restarts are paused. Check the runtime logs.', `/bots/${botId}`);
    await notifyOwnerUser('bot_crash', `Crash loop: ${bot.name}`, `Bot ${botId} exceeded the automatic restart limit.`, `/owner/bots`);
    return;
  }

  RESTARTS.set(botId, attempt + 1);
  const delay = Math.min(15_000, 1_500 * Math.pow(2, attempt));
  await db.run('UPDATE bots SET status = ?, restart_count = COALESCE(restart_count, 0) + 1, updated_at = ? WHERE id = ?', ['starting', botId, Date.now()]);
  await db.run('INSERT INTO deployments (id, bot_id, action, status, message, created_at) VALUES (?,?,?,?,?,?)', [newId(), botId, 'auto-restart', 'pending', `Crash recovery attempt ${attempt + 1} in ${Math.round(delay / 1000)}s`, Date.now()]);
  await writeLog(botId, 'info', `Crash recovery: restarting worker in ${Math.round(delay / 1000)}s (attempt ${attempt + 1}/5).`);
  setTimeout(() => {
    void (async () => {
      const fresh = await db.get('SELECT desired_state FROM bots WHERE id = ?', [botId]);
      if (fresh?.desired_state === 'running' && !MANAGED.has(botId)) await spawnBot(botId, 'auto-restart');
    })();
  }, delay).unref?.();
}

export async function stopBot(botId: string, actorId: string | null, action = 'stop'): Promise<{ ok: boolean; message: string }> {
  const db = await getDb();
  const bot = await db.get('SELECT * FROM bots WHERE id = ?', [botId]);
  if (!bot) return { ok: false, message: 'Bot not found.' };
  RESTARTS.delete(botId);
  STOPPING.add(botId);
  await db.run('UPDATE bots SET desired_state = ?, status = ?, updated_at = ? WHERE id = ?', ['stopped', 'stopped', botId, Date.now()]);
  const entry = MANAGED.get(botId);
  if (entry) {
    try { entry.child.kill('SIGTERM'); } catch { /* already gone */ }
    const killTimer = setTimeout(() => { try { entry.child.kill('SIGKILL'); } catch { /* ignore */ } }, 4000);
    killTimer.unref?.();
  } else {
    // Worker may have been adopted after a backend restart; signal its pid.
    const inst = await db.get('SELECT pid FROM runtime_instances WHERE bot_id = ?', [botId]);
    if (inst?.pid && Number(inst.pid) !== process.pid) {
      try { process.kill(Number(inst.pid), 'SIGTERM'); } catch { /* not running */ }
    }
  }
  await db.run('INSERT INTO deployments (id, bot_id, action, status, message, created_at) VALUES (?,?,?,?,?,?)', [newId(), botId, action, 'stopped', actorId ? 'Requested from dashboard' : 'System', Date.now()]);
  await notify(db, bot.user_id, 'bot_stopped', `Bot "${bot.name}" stopped`, 'The bot was stopped.', `/bots/${botId}`);
  return { ok: true, message: 'Bot stopped.' };
}

export async function restartBot(botId: string, actorId: string | null): Promise<{ ok: boolean; message: string }> {
  await stopBot(botId, actorId, 'restart');
  const entry = MANAGED.get(botId);
  if (entry) {
    await new Promise<void>((resolve) => {
      const done = () => resolve();
      entry.child.once('exit', done);
      setTimeout(done, 3500);
    });
  } else {
    await new Promise((r) => setTimeout(r, 800));
  }
  return spawnBot(botId, 'restart');
}

export async function startBot(botId: string, actorId: string | null): Promise<{ ok: boolean; message: string }> {
  const res = await spawnBot(botId, 'start');
  if (res.ok) {
    const db = await getDb();
    const bot = await db.get('SELECT * FROM bots WHERE id = ?', [botId]);
    if (bot) await notify(db, bot.user_id, 'bot_started', `Bot "${bot.name}" started`, 'The bot is starting up.', `/bots/${botId}`);
  }
  return res;
}

/** Deletes a bot's process (if any) without notifications when the bot is removed. */
export async function killBotProcess(botId: string): Promise<void> {
  RESTARTS.delete(botId);
  STOPPING.add(botId);
  const entry = MANAGED.get(botId);
  if (entry) { try { entry.child.kill('SIGTERM'); } catch { /* ignore */ } }
  try { await stopBot(botId, null, 'delete'); } catch { /* row may be gone */ }
  await new Promise((r) => setTimeout(r, 300));
  STOPPING.delete(botId);
}

/** Health monitor: restarts stale workers and recovers bots after a backend reboot. */
async function monitorTick() {
  try {
    const db = await getDb();
    const bots = await db.all("SELECT id, status, desired_state FROM bots WHERE desired_state = 'running'");
    const now = Date.now();
    for (const bot of bots) {
      const inst = await db.get('SELECT heartbeat, pid, status FROM runtime_instances WHERE bot_id = ?', [bot.id]);
      const managed = MANAGED.has(bot.id);
      const hbAge = inst?.heartbeat ? now - Number(inst.heartbeat) : Infinity;
      if (!managed) {
        if (inst && hbAge < 45_000) continue; // adopted: worker alive across backend restart
        if (inst && inst.pid && Number(inst.pid) !== process.pid) {
          try { process.kill(Number(inst.pid), 0); /* still alive → wait for heartbeat */ await new Promise((r) => setTimeout(r, 50)); if (inst.status === 'running' && hbAge < 120_000) continue; } catch { /* dead */ }
        }
        await writeLog(bot.id, 'info', 'Health monitor: relaunching worker.');
        await spawnBot(bot.id, 'recover');
      } else if (hbAge > 90_000 && inst?.status === 'running') {
        await writeLog(bot.id, 'error', 'Health monitor: heartbeat stale — restarting worker.');
        await restartBot(bot.id, null);
      }
    }
  } catch (e: any) {
    await writeLog('system', 'error', `Health monitor error: ${e?.message || e}`);
  }
}

export function initHosting() {
  if (monitorTimer) return;
  monitorTimer = setInterval(() => { void monitorTick(); }, 15_000);
  monitorTimer.unref?.();
}

export async function stopAllManaged() {
  if (monitorTimer) { clearInterval(monitorTimer); monitorTimer = null; }
  for (const [botId, entry] of MANAGED) {
    try { entry.child.kill('SIGTERM'); } catch { /* ignore */ }
    void botId;
  }
}

/** Diagnostics for a bot (/diagnose and dashboard). */
export async function diagnoseBot(botId: string): Promise<Record<string, any>> {
  const db = await getDb();
  const bot = await db.get('SELECT * FROM bots WHERE id = ?', [botId]);
  if (!bot) return { ok: false, error: 'Bot not found' };
  const inst = await db.get('SELECT * FROM runtime_instances WHERE bot_id = ?', [botId]);
  const commands = await db.all('SELECT kind, name, enabled FROM commands WHERE bot_id = ?', [botId]);
  const logs = await db.all('SELECT level, message, created_at FROM runtime_logs WHERE bot_id = ? ORDER BY created_at DESC LIMIT 8', [botId]);
  const errors = await db.get("SELECT COUNT(*) AS c FROM runtime_logs WHERE bot_id = ? AND level = 'error'", [botId]);
  const now = Date.now();
  const hb = inst?.heartbeat ? now - Number(inst.heartbeat) : null;
  return {
    ok: true,
    bot: { id: bot.id, name: bot.name, status: bot.status, desiredState: bot.desired_state, lastError: bot.last_error },
    token: { configured: !!bot.token_enc, hint: bot.token_hint, valid: bot.status === 'running' || (!!inst && hb !== null && hb < 45_000) },
    runtime: {
      managed: MANAGED.has(botId), pid: inst?.pid ?? null, status: inst?.status ?? 'offline',
      heartbeatAgeMs: hb, healthy: hb !== null && hb < 45_000,
      guildCount: inst?.guild_count ?? 0, userCount: inst?.user_count ?? 0, ping: inst?.ping ?? 0,
      cpu: inst?.cpu ?? 0, ramMb: inst?.ram_mb ?? 0, uptimeMs: inst?.uptime_ms ?? 0, errors: Number(inst?.errors ?? errors?.c ?? 0),
    },
    commands: { total: commands.length, enabled: commands.filter((c: any) => c.enabled).length, slash: commands.filter((c: any) => c.kind === 'slash').length },
    events: commands.filter((c: any) => c.kind === 'event').map((c: any) => c.name),
    recentErrors: logs.filter((l: any) => l.level === 'error' || l.level === 'stderr').slice(0, 5),
    recentLogs: logs,
  };
}

export async function recordDeployment(botId: string, action: string, status: string, message: string, actorId?: string) {
  const db = await getDb();
  await db.run('INSERT INTO deployments (id, bot_id, action, status, message, created_at) VALUES (?,?,?,?,?,?)', [newId(), botId, action, status, message, Date.now()]);
  if (actorId) await audit(db, actorId, `bot.${action}`, botId, { status });
}
