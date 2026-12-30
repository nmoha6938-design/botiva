// Hosting, runtime control, logs, diagnostics, deployments and analytics.

import express from 'express';
import { getDb, newId } from '../../../../packages/db/src/index';
import { requireAuth } from '../auth';
import { startBot, stopBot, restartBot, diagnoseBot, isManaged } from '../hosting';
import { ownedBot, gateFeature } from '../util';
import { resolvePlan } from '../plan-engine';

function dayList(days: number): string[] {
  const out: string[] = [];
  for (let i = days - 1; i >= 0; i--) {
    const d = new Date(Date.now() - i * 86400_000);
    out.push(d.toISOString().slice(0, 10));
  }
  return out;
}

export function registerHostingRoutes(app: express.Express) {
  // ---------------- Runtime control ----------------
  app.post('/api/bots/:id/start', requireAuth, async (req, res) => {
    const bot = await ownedBot(req.user!.id, req.params.id);
    if (!bot) return res.status(404).json({ error: 'not_found', message: 'Bot not found.' });
    if (!bot.token_enc) return res.status(400).json({ error: 'missing_token', message: 'Add a Discord bot token before starting this bot.' });
    if (req.user!.banned) return res.status(403).json({ error: 'banned' });
    const plan = await resolvePlan(req.user!.id, { botId: bot.id, projectId: bot.project_id });
    const running = await getDb().then((db) => db.get("SELECT COUNT(*) AS c FROM bots WHERE user_id = ? AND desired_state = 'running' AND id <> ?", [req.user!.id, bot.id]));
    // Concurrent hosted bots are bounded by the plan's bot slots.
    if (Number(running?.c || 0) >= plan.maxBots) {
      return res.status(403).json({ error: 'plan_limit', limit: 'running_bots', current: Number(running?.c || 0), max: plan.maxBots, requiredPlan: 'premium', message: `Your plan allows ${plan.maxBots} bot slot(s). Stop another bot or request an upgrade.` });
    }
    const result = await startBot(bot.id, req.user!.id);
    if (!result.ok) return res.status(400).json({ error: 'start_failed', message: result.message });
    res.json({ ok: true, message: result.message, status: 'starting' });
  });

  app.post('/api/bots/:id/stop', requireAuth, async (req, res) => {
    const bot = await ownedBot(req.user!.id, req.params.id);
    if (!bot) return res.status(404).json({ error: 'not_found' });
    const result = await stopBot(bot.id, req.user!.id);
    res.json({ ok: result.ok, message: result.message, status: 'stopped' });
  });

  app.post('/api/bots/:id/restart', requireAuth, async (req, res) => {
    const bot = await ownedBot(req.user!.id, req.params.id);
    if (!bot) return res.status(404).json({ error: 'not_found' });
    if (!bot.token_enc) return res.status(400).json({ error: 'missing_token', message: 'Add a Discord bot token before restarting this bot.' });
    const result = await restartBot(bot.id, req.user!.id);
    res.json({ ok: result.ok, message: result.message, status: result.ok ? 'starting' : 'error' });
  });

  app.get('/api/bots/:id/runtime', requireAuth, async (req, res) => {
    const bot = await ownedBot(req.user!.id, req.params.id);
    if (!bot) return res.status(404).json({ error: 'not_found' });
    const db = await getDb();
    const inst = await db.get('SELECT * FROM runtime_instances WHERE bot_id = ?', [bot.id]);
    res.json({
      bot: { id: bot.id, name: bot.name, status: bot.status, desiredState: bot.desired_state, lastError: bot.last_error, restarts: Number(bot.restart_count || 0) },
      managed: isManaged(bot.id),
      instance: inst ? {
        status: inst.status, pid: inst.pid, startedAt: inst.started_at == null ? null : Number(inst.started_at),
        heartbeatAt: inst.heartbeat == null ? null : Number(inst.heartbeat), online: inst.heartbeat != null && Date.now() - Number(inst.heartbeat) < 45_000 && inst.status === 'running',
        guilds: Number(inst.guild_count || 0), users: Number(inst.user_count || 0), ping: Number(inst.ping || 0),
        cpu: Number(inst.cpu || 0), ramMb: Number(inst.ram_mb || 0), uptimeMs: Number(inst.uptime_ms || 0), errors: Number(inst.errors || 0),
      } : null,
    });
  });

  app.get('/api/bots/:id/diagnostics', requireAuth, async (req, res) => {
    const bot = await ownedBot(req.user!.id, req.params.id);
    if (!bot) return res.status(404).json({ error: 'not_found' });
    res.json(await diagnoseBot(bot.id));
  });

  app.post('/api/bots/:id/reload', requireAuth, async (req, res) => {
    const bot = await ownedBot(req.user!.id, req.params.id);
    if (!bot) return res.status(404).json({ error: 'not_found' });
    const db = await getDb();
    const now = Date.now();
    // Touch commands so the worker's control loop re-registers slash commands.
    await db.run('UPDATE commands SET updated_at = ? WHERE bot_id = ?', [now, bot.id]);
    await db.run('UPDATE bots SET updated_at = ? WHERE id = ?', [now, bot.id]);
    res.json({ ok: true, message: bot.desired_state === 'running' ? 'The running worker reloads commands within a few seconds.' : 'Bot is stopped; commands will load on next start.' });
  });

  // ---------------- Logs ----------------
  app.get('/api/bots/:id/logs', requireAuth, async (req, res) => {
    const bot = await ownedBot(req.user!.id, req.params.id);
    if (!bot) return res.status(404).json({ error: 'not_found' });
    const db = await getDb();
    const limit = Math.min(300, Math.max(1, Number(req.query.limit) || 120));
    const level = String(req.query.level || '').trim();
    const after = Number(req.query.after) || 0;
    let rows;
    if (level && level !== 'all') {
      rows = await db.all('SELECT * FROM runtime_logs WHERE bot_id = ? AND level = ? AND created_at > ? ORDER BY created_at DESC LIMIT ?', [bot.id, level, after, limit]);
    } else {
      rows = await db.all('SELECT * FROM runtime_logs WHERE bot_id = ? AND created_at > ? ORDER BY created_at DESC LIMIT ?', [bot.id, after, limit]);
    }
    res.json({ logs: rows.reverse().map((l: any) => ({ id: l.id, level: l.level, message: l.message, createdAt: Number(l.created_at) })) });
  });

  app.delete('/api/bots/:id/logs', requireAuth, async (req, res) => {
    const bot = await ownedBot(req.user!.id, req.params.id);
    if (!bot) return res.status(404).json({ error: 'not_found' });
    const db = await getDb();
    await db.run('DELETE FROM runtime_logs WHERE bot_id = ?', [bot.id]);
    res.json({ ok: true });
  });

  // ---------------- Deployments ----------------
  app.get('/api/bots/:id/deployments', requireAuth, async (req, res) => {
    const bot = await ownedBot(req.user!.id, req.params.id);
    if (!bot) return res.status(404).json({ error: 'not_found' });
    const db = await getDb();
    const rows = await db.all('SELECT * FROM deployments WHERE bot_id = ? ORDER BY created_at DESC LIMIT 60', [bot.id]);
    res.json({ deployments: rows.map((d: any) => ({ id: d.id, action: d.action, status: d.status, message: d.message, createdAt: Number(d.created_at) })) });
  });

  // ---------------- Analytics ----------------
  app.get('/api/bots/:id/analytics', requireAuth, async (req, res) => {
    const bot = await ownedBot(req.user!.id, req.params.id);
    if (!bot) return res.status(404).json({ error: 'not_found' });
    const db = await getDb();
    const requested = Math.min(90, Math.max(1, Number(req.query.days) || 7));
    let days = requested;
    if (requested > 7) {
      const plan = await resolvePlan(req.user!.id, { botId: bot.id, projectId: bot.project_id });
      if (!plan.features.has('analytics.advanced')) days = 7;
    }
    const since = new Date(Date.now() - (days - 1) * 86400_000).toISOString().slice(0, 10);
    const rows = await db.all('SELECT * FROM bot_stats WHERE bot_id = ? AND day >= ? ORDER BY day ASC', [bot.id, since]);
    const byDay: Record<string, any> = {};
    for (const d of dayList(days)) byDay[d] = { day: d, commands: 0, events: 0, errors: 0, messages: 0, runtimeMs: 0 };
    for (const r of rows) {
      if (!byDay[r.day]) byDay[r.day] = { day: r.day, commands: 0, events: 0, errors: 0, messages: 0, runtimeMs: 0 };
      byDay[r.day].commands += Number(r.commands || 0);
      byDay[r.day].events += Number(r.events || 0);
      byDay[r.day].errors += Number(r.errors || 0);
      byDay[r.day].messages += Number(r.messages || 0);
      byDay[r.day].runtimeMs += Number(r.runtime_ms || 0);
    }
    const series = Object.values(byDay);
    const totals = series.reduce((a: any, d: any) => ({ commands: a.commands + d.commands, events: a.events + d.events, errors: a.errors + d.errors, messages: a.messages + d.messages, runtimeMs: a.runtimeMs + d.runtimeMs }), { commands: 0, events: 0, errors: 0, messages: 0, runtimeMs: 0 });
    const inst = await db.get('SELECT uptime_ms, guild_count, user_count, ping, cpu, ram_mb, errors FROM runtime_instances WHERE bot_id = ?', [bot.id]);
    const commandCount = await db.get('SELECT COUNT(*) AS c FROM commands WHERE bot_id = ? AND enabled = 1', [bot.id]);
    res.json({
      days, series, totals,
      live: inst ? { uptimeMs: Number(inst.uptime_ms || 0), guilds: Number(inst.guild_count || 0), users: Number(inst.user_count || 0), ping: Number(inst.ping || 0), cpu: Number(inst.cpu || 0), ramMb: Number(inst.ram_mb || 0) } : null,
      commandsEnabled: Number(commandCount?.c || 0),
      limitedToBasic: requested > 7 && days === 7,
    });
  });

  // ---------------- Hosting overview ----------------
  app.get('/api/hosting/overview', requireAuth, async (req, res) => {
    const db = await getDb();
    const plan = await resolvePlan(req.user!.id);
    const bots = await db.all(
      `SELECT b.id, b.name, b.status, b.desired_state, b.project_id, b.last_error, b.updated_at,
              ri.status AS inst_status, ri.heartbeat, ri.guild_count, ri.user_count, ri.ping, ri.cpu, ri.ram_mb, ri.uptime_ms, ri.pid
         FROM bots b LEFT JOIN runtime_instances ri ON ri.bot_id = b.id WHERE b.user_id = ? ORDER BY b.created_at DESC`,
      [req.user!.id],
    );
    const now = Date.now();
    res.json({
      plan: { tier: plan.tier, maxBots: plan.maxBots, cpu: plan.cpu, ramMb: plan.ramMb, storageMb: plan.storageMb },
      bots: bots.map((b: any) => ({
        id: b.id, name: b.name, projectId: b.project_id, status: b.status, desiredState: b.desired_state, lastError: b.last_error,
        online: b.heartbeat != null && now - Number(b.heartbeat) < 45_000 && b.inst_status === 'running',
        guilds: Number(b.guild_count || 0), users: Number(b.user_count || 0), ping: Number(b.ping || 0),
        cpu: Number(b.cpu || 0), ramMb: Number(b.ram_mb || 0), uptimeMs: Number(b.uptime_ms || 0), pid: b.pid || null,
      })),
    });
  });
}
