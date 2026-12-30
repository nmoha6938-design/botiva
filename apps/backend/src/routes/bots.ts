// Projects, bots, commands, events, variables, project files and the editor test runner.

import express from 'express';
import { getDb, newId, audit, notify, dayKey } from '../../../../packages/db/src/index';
import { type CommandType, FEATURE_MAP } from '../../../../packages/shared/src/index';
import { EVENTS, EVENT_BY_KEY } from '../../../../packages/event-registry/src/index';
import { validateBvs, runScript, emptyContext } from '../../../../packages/interpreter/src/index';
import type { ExecCtx, SentMessage, VariableStore } from '../../../../packages/function-registry/src/context';
import { requireAuth } from '../auth';
import { encryptToken, decryptToken, tokenHint } from '../crypto';
import { resolvePlan, interpreterLimits, countPlanUsage } from '../plan-engine';
import {
  ownedBot, ownedProject, ownedBotWithProject, gateFeature, planLimitError, parseJson, asBool, pickString, scrub,
} from '../util';
import { validateDiscordToken, botInviteUrl } from '../discord';
import { createSimState, createDryRunPort, emptyOutput } from '../dryrun';
import { restartBot, stopBot, killBotProcess, recordDeployment } from '../hosting';

const COMMAND_TYPES: CommandType[] = ['prefix', 'slash', 'user', 'message'];
const SLASH_NAME = /^[a-z0-9_-]{1,32}$/;
const PREFIX_NAME = /^[^\s`'"]{1,32}$/;
const EVENT_DEFAULT_CODE = '$sendMessage[Event triggered: $eventName]';

function findEvent(key: string) {
  const k = String(key || '').trim();
  const rec = (EVENT_BY_KEY as unknown as Record<string, any>)[k];
  if (rec) return rec;
  return EVENTS.find((e) => e.key === k || e.name === k || e.discordEvent === k) || null;
}

function publicBot(b: any) {
  if (!b) return null;
  return {
    id: b.id, projectId: b.project_id, userId: b.user_id, name: b.name,
    discordBotId: b.discord_bot_id || null, clientId: b.client_id || b.discord_bot_id || null,
    avatar: b.avatar || null, presence: parseJson(b.presence, { status: 'online', activityType: 'Playing', activityText: '' }),
    status: b.status || 'stopped', desiredState: b.desired_state || 'stopped', settings: parseJson(b.settings, { prefix: '!', language: 'en', autoRestart: true }),
    hosting: parseJson(b.hosting, { autoRestart: true, maxRestarts: 5 }),
    hasToken: !!b.token_enc, tokenHint: b.token_hint || null,
    lastError: b.last_error || null, createdAt: Number(b.created_at || 0), updatedAt: Number(b.updated_at || 0),
    lastStartedAt: b.last_started_at ? Number(b.last_started_at) : null, restartCount: Number(b.restart_count || 0),
  };
}

function publicCommand(c: any) {
  return {
    id: c.id, botId: c.bot_id, kind: c.kind || (c.type === 'event' ? 'event' : 'command'), name: c.name,
    description: c.description || '', type: c.type || 'prefix', eventKey: c.event_key || null,
    aliases: parseJson(c.aliases, [] as string[]), code: c.code || '', options: parseJson(c.options, [] as any[]),
    enabled: !!Number(c.enabled ?? 1), cooldown: Number(c.cooldown ?? 3), permissions: parseJson(c.permissions, [] as string[]),
    category: c.category || 'general', createdAt: Number(c.created_at || 0), updatedAt: Number(c.updated_at || 0),
  };
}

function validateCommandInput(plan: Awaited<ReturnType<typeof resolvePlan>>, input: {
  kind: 'command' | 'event'; name: string; type: string; eventKey?: string | null; code: string;
}) {
  const errors: string[] = [];
  if (input.kind === 'event') {
    const ev = findEvent(input.eventKey || input.name);
    if (!ev) errors.push(`Unknown event "${input.eventKey || input.name}". Use an event from the Event Registry.`);
  } else {
    if (!COMMAND_TYPES.includes(input.type as CommandType)) errors.push(`Invalid command type "${input.type}".`);
    if (input.type === 'slash' && !SLASH_NAME.test(input.name)) errors.push('Slash command names must be 1-32 lowercase letters, digits, "_" or "-".');
    if (input.type !== 'slash' && !PREFIX_NAME.test(input.name)) errors.push('Command names must be 1-32 characters without spaces.');
  }
  const v = validateBvs(input.code || '', {
    planTier: plan.tier,
    featureAllowed: (fn) => plan.features.size === 0 || plan.features.has('bvs.basic') || plan.tier !== 'free',
  });
  for (const d of v.errors) errors.push(`Line ${d.line}: ${d.message}`);
  return { errors, diagnostics: v.errors };
}

/** In-memory store for the editor test runner (nothing persisted). */
function memoryStore(): VariableStore {
  const vars = new Map<string, string>();
  const k = (s: string, key: string, name: string) => `${s}|${key}|${name}`;
  return {
    getVar: async (scope, key, name) => vars.get(k(scope, key, name)) ?? null,
    setVar: async (scope, key, name, value) => { vars.set(k(scope, key, name), String(value)); },
    deleteVar: async (scope, key, name) => { vars.delete(k(scope, key, name)); },
    listVars: async (scope, key) => [...vars.entries()].filter(([key2]) => key2.startsWith(`${scope}|${key}|`)).map(([key2, value]) => ({ name: key2.split('|')[2], value })),
  };
}

export function registerBotRoutes(app: express.Express) {
  // ---------------------------------------------------------------- PROJECTS
  app.get('/api/projects', requireAuth, async (req, res) => {
    const db = await getDb();
    const rows = await db.all(
      `SELECT p.*, (SELECT COUNT(*) FROM bots b WHERE b.project_id = p.id) AS bot_count,
              (SELECT COUNT(*) FROM commands c JOIN bots b2 ON b2.id = c.bot_id WHERE b2.project_id = p.id) AS command_count
       FROM projects p WHERE p.user_id = ? ORDER BY p.updated_at DESC`,
      [req.user!.id],
    );
    res.json({
      projects: rows.map((p: any) => ({
        id: p.id, name: p.name, description: p.description || '', icon: p.icon || null, color: p.color || '#8B5CF6',
        botCount: Number(p.bot_count || 0), commandCount: Number(p.command_count || 0),
        createdAt: Number(p.created_at || 0), updatedAt: Number(p.updated_at || 0),
      })),
    });
  });

  app.post('/api/projects', requireAuth, async (req, res) => {
    const name = pickString(req.body?.name, 60).trim();
    if (name.length < 2) return res.status(400).json({ error: 'invalid_name', message: 'Project name must be at least 2 characters.' });
    const plan = await resolvePlan(req.user!.id);
    const usage = await countPlanUsage(req.user!.id);
    if (!plan.unlimited && usage.projects >= plan.maxProjects) {
      return planLimitError(res, 'projects', usage.projects, plan.maxProjects, 'premium');
    }
    const db = await getDb();
    const id = newId();
    const now = Date.now();
    await db.run(
      'INSERT INTO projects (id, user_id, name, description, icon, color, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)',
      [id, req.user!.id, name, pickString(req.body?.description, 300), pickString(req.body?.icon, 8) || '🤖', pickString(req.body?.color, 9) || '#8B5CF6', now, now],
    );
    await audit(db, req.user!.id, 'project.create', id, { name }, req.ip);
    res.status(201).json({ project: { id, name, description: pickString(req.body?.description, 300), icon: pickString(req.body?.icon, 8) || '🤖', color: pickString(req.body?.color, 9) || '#8B5CF6', createdAt: now, updatedAt: now, botCount: 0, commandCount: 0 } });
  });

  app.get('/api/projects/:id', requireAuth, async (req, res) => {
    const project = await ownedProject(req.user!.id, req.params.id);
    if (!project) return res.status(404).json({ error: 'not_found' });
    const db = await getDb();
    const bots = await db.all('SELECT * FROM bots WHERE project_id = ? ORDER BY created_at ASC', [project.id]);
    res.json({
      project: { id: project.id, name: project.name, description: project.description || '', icon: project.icon || '🤖', color: project.color || '#8B5CF6', createdAt: Number(project.created_at), updatedAt: Number(project.updated_at) },
      bots: bots.map(publicBot),
    });
  });

  app.patch('/api/projects/:id', requireAuth, async (req, res) => {
    const project = await ownedProject(req.user!.id, req.params.id);
    if (!project) return res.status(404).json({ error: 'not_found' });
    const db = await getDb();
    const name = req.body?.name != null ? pickString(req.body.name, 60).trim() : project.name;
    if (name.length < 2) return res.status(400).json({ error: 'invalid_name' });
    await db.run('UPDATE projects SET name = ?, description = ?, icon = ?, color = ?, updated_at = ? WHERE id = ?', [
      name,
      req.body?.description != null ? pickString(req.body.description, 300) : project.description,
      req.body?.icon != null ? pickString(req.body.icon, 8) : project.icon,
      req.body?.color != null ? pickString(req.body.color, 9) : project.color,
      Date.now(), project.id,
    ]);
    res.json({ ok: true });
  });

  app.delete('/api/projects/:id', requireAuth, async (req, res) => {
    const project = await ownedProject(req.user!.id, req.params.id);
    if (!project) return res.status(404).json({ error: 'not_found' });
    const db = await getDb();
    const bots = await db.all('SELECT id FROM bots WHERE project_id = ?', [project.id]);
    for (const b of bots) {
      await stopBot(b.id, req.user!.id, 'delete');
      await killBotProcess(b.id);
      await db.run('DELETE FROM commands WHERE bot_id = ?', [b.id]);
      await db.run('DELETE FROM variables WHERE bot_id = ?', [b.id]);
      await db.run('DELETE FROM runtime_instances WHERE bot_id = ?', [b.id]);
      await db.run('DELETE FROM runtime_logs WHERE bot_id = ?', [b.id]);
      await db.run('DELETE FROM bot_stats WHERE bot_id = ?', [b.id]);
    }
    await db.run('DELETE FROM bots WHERE project_id = ?', [project.id]);
    await db.run('DELETE FROM project_files WHERE project_id = ?', [project.id]);
    await db.run('DELETE FROM projects WHERE id = ?', [project.id]);
    await audit(db, req.user!.id, 'project.delete', project.id, { name: project.name }, req.ip);
    res.json({ ok: true });
  });

  // Export / import (tokens are never exported).
  app.get('/api/projects/:id/export', requireAuth, async (req, res) => {
    const project = await ownedProject(req.user!.id, req.params.id);
    if (!project) return res.status(404).json({ error: 'not_found' });
    const db = await getDb();
    const bots = await db.all('SELECT * FROM bots WHERE project_id = ?', [project.id]);
    const out: any = {
      format: 'botiva.project', version: 1, exportedAt: new Date().toISOString(),
      project: { name: project.name, description: project.description || '', icon: project.icon || '🤖', color: project.color || '#8B5CF6' },
      files: (await db.all('SELECT path, content FROM project_files WHERE project_id = ?', [project.id])).map((f: any) => ({ path: f.path, content: f.content })),
      bots: [],
    };
    for (const b of bots) {
      const cmds = await db.all('SELECT * FROM commands WHERE bot_id = ?', [b.id]);
      const vars = await db.all("SELECT scope, target_key, name, value, kind FROM variables WHERE bot_id = ? AND scope = 'global'", [b.id]);
      out.bots.push({ name: b.name, settings: parseJson(b.settings, {}), presence: parseJson(b.presence, {}), hosting: parseJson(b.hosting, {}), commands: cmds.map(publicCommand), globalVariables: vars });
    }
    res.setHeader('Content-Disposition', `attachment; filename="botiva-${project.name.replace(/[^a-z0-9_-]/gi, '_')}.json"`);
    res.json(out);
  });

  app.post('/api/projects/import', requireAuth, async (req, res) => {
    const body = req.body;
    if (!body || body.format !== 'botiva.project' || !body.project?.name) return res.status(400).json({ error: 'invalid_format', message: 'Not a BOTIVA project export.' });
    const plan = await resolvePlan(req.user!.id);
    const usage = await countPlanUsage(req.user!.id);
    if (!plan.unlimited && usage.projects >= plan.maxProjects) return planLimitError(res, 'projects', usage.projects, plan.maxProjects, 'premium');
    const botsIn = Array.isArray(body.bots) ? body.bots.slice(0, 20) : [];
    if (!plan.unlimited && usage.bots + botsIn.length > plan.maxBots) return planLimitError(res, 'bots', usage.bots, plan.maxBots, 'premium');
    const db = await getDb();
    const now = Date.now();
    const projectId = newId();
    await db.run('INSERT INTO projects (id, user_id, name, description, icon, color, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)',
      [projectId, req.user!.id, pickString(body.project.name, 60) || 'Imported project', pickString(body.project.description, 300), pickString(body.project.icon, 8) || '📦', pickString(body.project.color, 9) || '#8B5CF6', now, now]);
    for (const f of Array.isArray(body.files) ? body.files.slice(0, 200) : []) {
      if (!f?.path) continue;
      await db.run('INSERT INTO project_files (id, project_id, path, content, created_at, updated_at) VALUES (?,?,?,?,?,?)',
        [newId(), projectId, pickString(f.path, 200), String(f.content ?? '').slice(0, 200_000), now, now]);
    }
    for (const b of botsIn) {
      const botId = newId();
      await db.run('INSERT INTO bots (id, project_id, user_id, name, settings, presence, hosting, status, desired_state, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
        [botId, projectId, req.user!.id, pickString(b.name, 60) || 'Imported bot', JSON.stringify(b.settings || {}), JSON.stringify(b.presence || {}), JSON.stringify(b.hosting || {}), 'stopped', 'stopped', now, now]);
      for (const c of Array.isArray(b.commands) ? b.commands.slice(0, 300) : []) {
        await db.run('INSERT INTO commands (id, bot_id, kind, name, description, type, event_key, aliases, code, options, enabled, cooldown, permissions, category, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
          [newId(), botId, c.kind === 'event' ? 'event' : 'command', pickString(c.name, 64), pickString(c.description, 300), pickString(c.type, 12), c.eventKey || c.event_key || null, JSON.stringify(c.aliases || []), String(c.code || '').slice(0, 100_000), JSON.stringify(c.options || []), c.enabled === false ? 0 : 1, Number(c.cooldown || 0), JSON.stringify(c.permissions || []), pickString(c.category, 40) || 'general', now, now]);
      }
      for (const v of Array.isArray(b.globalVariables) ? b.globalVariables.slice(0, 200) : []) {
        await db.run('INSERT INTO variables (id, bot_id, scope, target_key, name, value, kind, updated_at) VALUES (?,?,?,?,?,?,?,?)',
          [newId(), botId, 'global', 'global', pickString(v.name, 64), String(v.value ?? ''), pickString(v.kind, 12) || 'text', now]);
      }
    }
    await audit(db, req.user!.id, 'project.import', projectId, { bots: botsIn.length }, req.ip);
    res.status(201).json({ projectId });
  });

  // ---------------------------------------------------------------- BOTS
  app.get('/api/bots', requireAuth, async (req, res) => {
    const db = await getDb();
    const rows = await db.all(
      `SELECT b.*, p.name AS project_name,
              (SELECT COUNT(*) FROM commands c WHERE c.bot_id = b.id) AS command_count,
              (SELECT COUNT(*) FROM commands c WHERE c.bot_id = b.id AND c.kind = 'event') AS event_count,
              (SELECT COUNT(*) FROM commands c WHERE c.bot_id = b.id AND c.type = 'slash' AND c.enabled = 1 AND c.kind = 'command') AS slash_count
       FROM bots b LEFT JOIN projects p ON p.id = b.project_id WHERE b.user_id = ? ORDER BY b.created_at DESC`, [req.user!.id]);
    const ids = rows.map((r: any) => r.id);
    const insts = ids.length ? await db.all(`SELECT * FROM runtime_instances WHERE bot_id IN (${ids.map(() => '?').join(',')})`, ids) : [];
    const byBot = new Map(insts.map((i: any) => [i.bot_id, i]));
    res.json({
      bots: rows.map((b: any) => ({
        ...publicBot(b), projectName: b.project_name || null,
        commandCount: Number(b.command_count || 0), eventCount: Number(b.event_count || 0), slashCount: Number(b.slash_count || 0),
        runtime: runtimePublic(byBot.get(b.id) || null),
      })),
    });
  });

  app.post('/api/bots', requireAuth, async (req, res) => {
    const name = pickString(req.body?.name, 60).trim();
    if (name.length < 2) return res.status(400).json({ error: 'invalid_name', message: 'Bot name must be at least 2 characters.' });
    const plan = await resolvePlan(req.user!.id);
    const usage = await countPlanUsage(req.user!.id);
    if (!plan.unlimited && usage.bots >= plan.maxBots) return planLimitError(res, 'bots', usage.bots, plan.maxBots, 'premium');
    const db = await getDb();
    const now = Date.now();

    let projectId = pickString(req.body?.projectId, 40) || '';
    if (projectId) {
      const p = await ownedProject(req.user!.id, projectId);
      if (!p) return res.status(404).json({ error: 'project_not_found' });
    } else {
      if (!plan.unlimited && usage.projects >= plan.maxProjects) return planLimitError(res, 'projects', usage.projects, plan.maxProjects, 'premium');
      projectId = newId();
      await db.run('INSERT INTO projects (id, user_id, name, description, icon, color, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)',
        [projectId, req.user!.id, name, '', '🤖', '#8B5CF6', now, now]);
    }

    let discord: { id: string; username: string; avatar: string | null } | null = null;
    let tokenEnc: string | null = null;
    let hint: string | null = null;
    const rawToken = typeof req.body?.token === 'string' && req.body.token.trim() ? req.body.token.trim() : '';
    if (rawToken) {
      const check = await validateDiscordToken(rawToken);
      if (!check.ok) return res.status(400).json({ error: 'invalid_token', reason: check.error, message: 'Discord rejected this bot token. Check that it is a Bot token from the Developer Portal.' });
      discord = check.user;
      tokenEnc = await encryptToken(rawToken);
      hint = tokenHint(rawToken);
    }

    const botId = newId();
    await db.run(
      `INSERT INTO bots (id, project_id, user_id, name, token_enc, token_hint, discord_bot_id, client_id, avatar, presence, status, desired_state, settings, hosting, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [botId, projectId, req.user!.id, name, tokenEnc, hint, discord?.id ?? null, discord?.id ?? pickString(req.body?.clientId, 30) || null,
        discord?.avatar ? `https://cdn.discordapp.com/avatars/${discord.id}/${discord.avatar}.png?size=128` : null,
        JSON.stringify({ status: 'online', activityType: 'Playing', activityText: 'BOTIVA' }),
        'stopped', 'stopped', JSON.stringify({ prefix: '!', language: 'en' }), JSON.stringify({ autoRestart: true, maxRestarts: 5 }), now, now],
    );
    await db.run('UPDATE projects SET updated_at = ? WHERE id = ?', [now, projectId]);
    await audit(db, req.user!.id, 'bot.create', botId, { name, hasToken: !!tokenEnc }, req.ip);
    const bot = await db.get('SELECT * FROM bots WHERE id = ?', [botId]);

    // Optional starter example (clearly labelled as an example, fully editable).
    if (asBool(req.body?.starter)) {
      await db.run(
        `INSERT INTO commands (id, bot_id, kind, name, description, type, aliases, code, options, enabled, cooldown, permissions, category, created_at, updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        [newId(), botId, 'command', 'ping', 'Example ping command', 'prefix', JSON.stringify([]),
          '$sendMessage[🏓 Pong! Latency: $botLatency ms]', '[]', 1, 3, '[]', 'general', now, now],
      );
      await db.run(
        `INSERT INTO commands (id, bot_id, kind, name, description, type, event_key, aliases, code, options, enabled, cooldown, permissions, category, created_at, updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        [newId(), botId, 'event', 'OnMemberJoin', 'Welcome new members', 'event', 'guildMemberAdd', JSON.stringify([]),
          '$setEmbedTitle[Welcome to $serverName!]\n$setEmbedDescription[Hello $userMention, enjoy your stay!]\n$setEmbedColor[#8B5CF6]\n$sendMessage[]', '[]', 1, 0, '[]', 'member', now, now],
      );
    }
    res.status(201).json({ bot: publicBot(bot), projectId });
  });

  app.get('/api/bots/:id', requireAuth, async (req, res) => {
    const bot = await ownedBotWithProject(req.user!.id, req.params.id);
    if (!bot) return res.status(404).json({ error: 'not_found' });
    const db = await getDb();
    const [inst, commands, plan, varsCount, logs, deployments] = await Promise.all([
      db.get('SELECT * FROM runtime_instances WHERE bot_id = ?', [bot.id]),
      db.all('SELECT * FROM commands WHERE bot_id = ? ORDER BY created_at ASC', [bot.id]),
      resolvePlan(req.user!.id, { projectId: bot.project_id, botId: bot.id }),
      db.get('SELECT COUNT(*) AS n FROM variables WHERE bot_id = ?', [bot.id]),
      db.all('SELECT * FROM runtime_logs WHERE bot_id = ? ORDER BY created_at DESC LIMIT 80', [bot.id]),
      db.all('SELECT * FROM deployments WHERE bot_id = ? ORDER BY created_at DESC LIMIT 20', [bot.id]),
    ]);
    res.json({
      bot: { ...publicBot(bot), projectName: bot.project_name || null },
      runtime: runtimePublic(inst || null),
      commands: commands.map(publicCommand),
      plan: { id: plan.id, name: plan.name, tier: plan.tier, features: [...plan.features], limits: interpreterLimits(plan), expiresAt: plan.expiresAt, unlimited: plan.unlimited },
      variableCount: Number((varsCount as any)?.n || 0),
      logs: logs.map((l: any) => ({ id: l.id, level: l.level, message: scrub(l.message), createdAt: Number(l.created_at) })).reverse(),
      deployments: deployments.map((d: any) => ({ id: d.id, action: d.action, status: d.status, message: d.message || '', createdAt: Number(d.created_at) })),
      inviteUrl: bot.discord_bot_id || bot.client_id ? botInviteUrl(bot.discord_bot_id || bot.client_id) : null,
    });
  });

  app.patch('/api/bots/:id', requireAuth, async (req, res) => {
    const bot = await ownedBot(req.user!.id, req.params.id);
    if (!bot) return res.status(404).json({ error: 'not_found' });
    const db = await getDb();
    const b = req.body || {};
    const name = b.name != null ? pickString(b.name, 60).trim() : bot.name;
    if (name.length < 2) return res.status(400).json({ error: 'invalid_name' });
    const settings = { ...parseJson(bot.settings, {}), ...(b.settings && typeof b.settings === 'object' ? b.settings : {}) };
    if (settings.prefix != null) {
      settings.prefix = String(settings.prefix).slice(0, 4);
      if (!settings.prefix.trim()) settings.prefix = '!';
    }
    if (settings.language != null) settings.language = settings.language === 'ar' ? 'ar' : 'en';
    const presence = { ...parseJson(bot.presence, {}), ...(b.presence && typeof b.presence === 'object' ? b.presence : {}) };
    if (presence.activityType && !['Playing', 'Watching', 'Listening', 'Competing'].includes(presence.activityType)) presence.activityType = 'Playing';
    if (presence.status && !['online', 'idle', 'dnd', 'invisible'].includes(presence.status)) presence.status = 'online';
    presence.activityText = pickString(presence.activityText, 120);
    const hosting = { ...parseJson(bot.hosting, {}), ...(b.hosting && typeof b.hosting === 'object' ? b.hosting : {}) };
    hosting.autoRestart = hosting.autoRestart !== false;
    hosting.maxRestarts = Math.max(0, Math.min(20, Number(hosting.maxRestarts ?? 5)));
    const applyRunning = !!b.applyChanges;
    await db.run('UPDATE bots SET name = ?, avatar = ?, settings = ?, presence = ?, hosting = ?, updated_at = ? WHERE id = ?', [
      name, b.avatar != null ? pickString(b.avatar, 400) || null : bot.avatar, JSON.stringify(settings), JSON.stringify(presence), JSON.stringify(hosting), Date.now(), bot.id,
    ]);
    if (applyRunning && (bot.status === 'running' || bot.desired_state === 'running')) {
      await restartBot(bot.id, req.user!.id);
      await recordDeployment(bot.id, 'reload', 'success', 'Configuration changes applied; bot restarted.', req.user!.id);
    }
    res.json({ ok: true });
  });

  app.post('/api/bots/:id/token', requireAuth, async (req, res) => {
    const bot = await ownedBot(req.user!.id, req.params.id);
    if (!bot) return res.status(404).json({ error: 'not_found' });
    const token = String(req.body?.token || '').trim();
    const check = await validateDiscordToken(token);
    if (!check.ok) return res.status(400).json({ error: 'invalid_token', reason: check.error, message: 'Discord rejected this bot token.' });
    const db = await getDb();
    await db.run('UPDATE bots SET token_enc = ?, token_hint = ?, discord_bot_id = ?, client_id = ?, avatar = ?, updated_at = ? WHERE id = ?', [
      await encryptToken(token), tokenHint(token), check.user.id, check.user.id,
      check.user.avatar ? `https://cdn.discordapp.com/avatars/${check.user.id}/${check.user.avatar}.png?size=128` : bot.avatar, Date.now(), bot.id,
    ]);
    await audit(db, req.user!.id, 'bot.token.update', bot.id, {}, req.ip);
    res.json({ ok: true, discordBotId: check.user.id, username: check.user.username, inviteUrl: botInviteUrl(check.user.id) });
  });

  app.delete('/api/bots/:id/token', requireAuth, async (req, res) => {
    const bot = await ownedBot(req.user!.id, req.params.id);
    if (!bot) return res.status(404).json({ error: 'not_found' });
    await stopBot(bot.id, req.user!.id, 'token_removed');
    const db = await getDb();
    await db.run('UPDATE bots SET token_enc = NULL, token_hint = NULL, updated_at = ? WHERE id = ?', [Date.now(), bot.id]);
    await audit(db, req.user!.id, 'bot.token.remove', bot.id, {}, req.ip);
    res.json({ ok: true });
  });

  app.post('/api/bots/:id/duplicate', requireAuth, async (req, res) => {
    const bot = await ownedBot(req.user!.id, req.params.id);
    if (!bot) return res.status(404).json({ error: 'not_found' });
    const plan = await resolvePlan(req.user!.id);
    const usage = await countPlanUsage(req.user!.id);
    if (!plan.unlimited && usage.bots >= plan.maxBots) return planLimitError(res, 'bots', usage.bots, plan.maxBots, 'premium');
    const db = await getDb();
    const now = Date.now();
    const newBotId = newId();
    await db.run(
      `INSERT INTO bots (id, project_id, user_id, name, avatar, presence, status, desired_state, settings, hosting, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
      [newBotId, bot.project_id, req.user!.id, `${bot.name} copy`.slice(0, 60), bot.avatar, bot.presence, 'stopped', 'stopped', bot.settings, bot.hosting, now, now],
    );
    const cmds = await db.all('SELECT * FROM commands WHERE bot_id = ?', [bot.id]);
    for (const c of cmds) {
      await db.run(
        `INSERT INTO commands (id, bot_id, kind, name, description, type, event_key, aliases, code, options, enabled, cooldown, permissions, category, created_at, updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        [newId(), newBotId, c.kind, c.name, c.description, c.type, c.event_key, c.aliases, c.code, c.options, c.enabled, c.cooldown, c.permissions, c.category, now, now],
      );
    }
    const vars = await db.all("SELECT scope, target_key, name, value, kind FROM variables WHERE bot_id = ? AND scope = 'global'", [bot.id]);
    for (const v of vars) {
      await db.run('INSERT INTO variables (id, bot_id, scope, target_key, name, value, kind, updated_at) VALUES (?,?,?,?,?,?,?,?)',
        [newId(), newBotId, 'global', 'global', v.name, v.value, v.kind, now]);
    }
    await audit(db, req.user!.id, 'bot.duplicate', newBotId, { from: bot.id }, req.ip);
    res.status(201).json({ bot: publicBot(await db.get('SELECT * FROM bots WHERE id = ?', [newBotId])) });
  });

  app.delete('/api/bots/:id', requireAuth, async (req, res) => {
    const bot = await ownedBot(req.user!.id, req.params.id);
    if (!bot) return res.status(404).json({ error: 'not_found' });
    await stopBot(bot.id, req.user!.id, 'delete');
    await killBotProcess(bot.id);
    const db = await getDb();
    for (const t of ['commands', 'variables', 'runtime_instances', 'runtime_logs', 'bot_stats', 'deployments', 'notifications?']) {
      if (t.endsWith('?')) continue;
      await db.run(`DELETE FROM ${t} WHERE bot_id = ?`, [bot.id]);
    }
    await db.run('DELETE FROM bots WHERE id = ?', [bot.id]);
    await audit(db, req.user!.id, 'bot.delete', bot.id, { name: bot.name }, req.ip);
    res.json({ ok: true });
  });

  app.get('/api/bots/:id/invite', requireAuth, async (req, res) => {
    const bot = await ownedBot(req.user!.id, req.params.id);
    if (!bot) return res.status(404).json({ error: 'not_found' });
    const clientId = bot.discord_bot_id || bot.client_id;
    if (!clientId) return res.status(400).json({ error: 'missing_client_id', message: 'Add a bot token first so BOTIVA knows the application ID.' });
    res.json({ url: botInviteUrl(clientId) });
  });

  // ---------------------------------------------------------------- COMMANDS & EVENTS
  app.get('/api/bots/:id/commands', requireAuth, async (req, res) => {
    const bot = await ownedBot(req.user!.id, req.params.id);
    if (!bot) return res.status(404).json({ error: 'not_found' });
    const db = await getDb();
    const rows = await db.all('SELECT * FROM commands WHERE bot_id = ? ORDER BY created_at ASC', [bot.id]);
    res.json({ commands: rows.map(publicCommand) });
  });

  async function upsertCommandCore(req: express.Request, res: express.Response, existing: any | null) {
    const bot = await ownedBot(req.user!.id, existing ? existing.bot_id : req.params.id);
    if (!bot) return res.status(404).json({ error: 'not_found' });
    const plan = await resolvePlan(req.user!.id, { projectId: bot.project_id, botId: bot.id });
    const body = req.body || {};
    const kind: 'command' | 'event' = (body.kind ?? existing?.kind ?? (body.type === 'event' ? 'event' : 'command')) === 'event' ? 'event' : 'command';
    const eventDef = kind === 'event' ? findEvent(body.eventKey || body.event_key || existing?.event_key || body.name || existing?.name || '') : null;
    const name = kind === 'event' ? (existing?.name || eventDef?.name || pickString(body.name, 64)) : pickString(body.name ?? existing?.name, 64).trim();
    const type = kind === 'event' ? 'event' : pickString(body.type ?? existing?.type ?? 'prefix', 12);
    const code = String(body.code ?? existing?.code ?? '').slice(0, 100_000);
    const check = validateCommandInput(plan, { kind, name, type, eventKey: eventDef?.key ?? null, code });
    if (check.errors.length && body.allowInvalid !== true) {
      return res.status(422).json({ error: 'invalid_script', message: check.errors[0], errors: check.errors, diagnostics: check.diagnostics });
    }
    const db = await getDb();
    const now = Date.now();
    let id = existing?.id;
    const fields = [
      name || 'unnamed', pickString(body.description ?? existing?.description, 300), type, eventDef?.key ?? null,
      JSON.stringify(Array.isArray(body.aliases) ? body.aliases.map((a: any) => pickString(a, 32)).slice(0, 10) : parseJson(existing?.aliases, [])),
      code, JSON.stringify(Array.isArray(body.options) ? body.options.slice(0, 25) : parseJson(existing?.options, [])),
      (body.enabled ?? existing?.enabled ?? 1) ? 1 : 0, Math.max(0, Math.min(86400, Number(body.cooldown ?? existing?.cooldown ?? 0) || 0)),
      JSON.stringify(Array.isArray(body.permissions) ? body.permissions.map((p: any) => pickString(p, 40)).slice(0, 20) : parseJson(existing?.permissions, [])),
      pickString(body.category ?? existing?.category ?? (kind === 'event' ? eventDef?.category : 'general'), 40) || 'general',
    ];
    if (existing) {
      await db.run(
        'UPDATE commands SET name=?, description=?, type=?, event_key=?, aliases=?, code=?, options=?, enabled=?, cooldown=?, permissions=?, category=?, updated_at=? WHERE id=?',
        [...fields, now, existing.id],
      );
    } else {
      id = newId();
      await db.run(
        'INSERT INTO commands (id, bot_id, kind, name, description, type, event_key, aliases, code, options, enabled, cooldown, permissions, category, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
        [id, bot.id, kind, ...fields, now, now],
      );
    }
    await db.run('UPDATE bots SET updated_at = ? WHERE id = ?', [now, bot.id]);
    const row = await db.get('SELECT * FROM commands WHERE id = ?', [id]);
    return res.status(existing ? 200 : 201).json({ command: publicCommand(row), diagnostics: check.diagnostics });
  }

  app.post('/api/bots/:id/commands', requireAuth, async (req, res) => { await upsertCommandCore(req, res, null); });
  app.patch('/api/commands/:id', requireAuth, async (req, res) => {
    const db = await getDb();
    const existing = await db.get('SELECT c.* FROM commands c JOIN bots b ON b.id = c.bot_id WHERE c.id = ? AND b.user_id = ?', [req.params.id, req.user!.id]);
    if (!existing) return res.status(404).json({ error: 'not_found' });
    await upsertCommandCore(req, res, existing);
  });
  app.delete('/api/commands/:id', requireAuth, async (req, res) => {
    const db = await getDb();
    const existing = await db.get('SELECT c.* FROM commands c JOIN bots b ON b.id = c.bot_id WHERE c.id = ? AND b.user_id = ?', [req.params.id, req.user!.id]);
    if (!existing) return res.status(404).json({ error: 'not_found' });
    await db.run('DELETE FROM commands WHERE id = ?', [existing.id]);
    res.json({ ok: true });
  });
  app.post('/api/commands/:id/duplicate', requireAuth, async (req, res) => {
    const db = await getDb();
    const existing = await db.get('SELECT c.* FROM commands c JOIN bots b ON b.id = c.bot_id WHERE c.id = ? AND b.user_id = ?', [req.params.id, req.user!.id]);
    if (!existing) return res.status(404).json({ error: 'not_found' });
    const now = Date.now();
    const id = newId();
    const name = existing.kind === 'event' ? existing.name : `${existing.name}-copy`.slice(0, 32);
    await db.run(
      'INSERT INTO commands (id, bot_id, kind, name, description, type, event_key, aliases, code, options, enabled, cooldown, permissions, category, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      [id, existing.bot_id, existing.kind, name, existing.description, existing.type, existing.event_key, '[]', existing.code, existing.options, 0, existing.cooldown, existing.permissions, existing.category, now, now],
    );
    res.status(201).json({ command: publicCommand(await db.get('SELECT * FROM commands WHERE id = ?', [id])) });
  });

  // ---------------------------------------------------------------- VARIABLES
  app.get('/api/bots/:id/variables', requireAuth, async (req, res) => {
    const bot = await ownedBot(req.user!.id, req.params.id);
    if (!bot) return res.status(404).json({ error: 'not_found' });
    const db = await getDb();
    const rows = await db.all('SELECT * FROM variables WHERE bot_id = ? ORDER BY scope, target_key, name', [bot.id]);
    res.json({ variables: rows.map((v: any) => ({ id: v.id, scope: v.scope, targetKey: v.target_key, name: v.name, value: v.value, kind: v.kind, updatedAt: Number(v.updated_at) })) });
  });

  app.put('/api/bots/:id/variables', requireAuth, async (req, res) => {
    const bot = await ownedBot(req.user!.id, req.params.id);
    if (!bot) return res.status(404).json({ error: 'not_found' });
    const scope = ['global', 'server', 'user', 'project'].includes(req.body?.scope) ? req.body.scope : 'global';
    const name = pickString(req.body?.name, 64).trim();
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(name)) return res.status(400).json({ error: 'invalid_name', message: 'Variable names: 1-64 letters, digits, "_" or "-".' });
    const targetKey = scope === 'global' ? 'global' : pickString(req.body?.targetKey, 40).trim();
    if (scope !== 'global' && !/^\d{5,25}$/.test(targetKey)) return res.status(400).json({ error: 'invalid_target', message: scope === 'server' ? 'Server variables need a Discord server (guild) ID.' : 'User variables need a Discord user ID.' });
    const value = String(req.body?.value ?? '').slice(0, 20_000);
    const kind = ['text', 'number', 'json', 'boolean'].includes(req.body?.kind) ? req.body.kind : 'text';
    const db = await getDb();
    const existing = await db.get('SELECT id FROM variables WHERE bot_id = ? AND scope = ? AND target_key = ? AND name = ?', [bot.id, scope, targetKey, name]);
    if (existing) await db.run('UPDATE variables SET value = ?, kind = ?, updated_at = ? WHERE id = ?', [value, kind, Date.now(), existing.id]);
    else await db.run('INSERT INTO variables (id, bot_id, scope, target_key, name, value, kind, updated_at) VALUES (?,?,?,?,?,?,?,?)', [newId(), bot.id, scope, targetKey, name, value, kind, Date.now()]);
    res.json({ ok: true });
  });

  app.delete('/api/bots/:id/variables/:varId', requireAuth, async (req, res) => {
    const bot = await ownedBot(req.user!.id, req.params.id);
    if (!bot) return res.status(404).json({ error: 'not_found' });
    const db = await getDb();
    await db.run('DELETE FROM variables WHERE id = ? AND bot_id = ?', [req.params.varId, bot.id]);
    res.json({ ok: true });
  });

  // ---------------------------------------------------------------- PROJECT FILES
  app.get('/api/projects/:id/files', requireAuth, async (req, res) => {
    const project = await ownedProject(req.user!.id, req.params.id);
    if (!project) return res.status(404).json({ error: 'not_found' });
    const db = await getDb();
    const rows = await db.all('SELECT * FROM project_files WHERE project_id = ? ORDER BY path', [project.id]);
    res.json({ files: rows.map((f: any) => ({ id: f.id, path: f.path, content: f.content, updatedAt: Number(f.updated_at) })) });
  });

  app.put('/api/projects/:id/files', requireAuth, async (req, res) => {
    const project = await ownedProject(req.user!.id, req.params.id);
    if (!project) return res.status(404).json({ error: 'not_found' });
    const filePath = pickString(req.body?.path, 200).trim().replace(/\\/g, '/').replace(/\.\.+/g, '').replace(/^\/+/, '');
    if (!filePath) return res.status(400).json({ error: 'invalid_path' });
    const content = String(req.body?.content ?? '').slice(0, 200_000);
    const db = await getDb();
    const existing = await db.get("SELECT id FROM project_files WHERE project_id = ? AND path = ?", [project.id, filePath]);
    if (existing) await db.run('UPDATE project_files SET content = ?, updated_at = ? WHERE id = ?', [content, Date.now(), existing.id]);
    else await db.run('INSERT INTO project_files (id, project_id, path, content, created_at, updated_at) VALUES (?,?,?,?,?,?)', [newId(), project.id, filePath, content, Date.now(), Date.now()]);
    res.json({ ok: true });
  });

  app.delete('/api/projects/:id/files', requireAuth, async (req, res) => {
    const project = await ownedProject(req.user!.id, req.params.id);
    if (!project) return res.status(404).json({ error: 'not_found' });
    const db = await getDb();
    await db.run('DELETE FROM project_files WHERE project_id = ? AND path = ?', [project.id, pickString(req.query.path, 200)]);
    res.json({ ok: true });
  });

  // ---------------------------------------------------------------- EDITOR TEST RUNNER (simulated Discord)
  app.post('/api/bots/:id/run', requireAuth, async (req, res) => {
    const bot = await ownedBot(req.user!.id, req.params.id);
    if (!bot) return res.status(404).json({ error: 'not_found' });
    const db = await getDb();
    const plan = await resolvePlan(req.user!.id, { projectId: bot.project_id, botId: bot.id });
    const day = dayKey();
    const used = await db.get("SELECT id, count FROM usage_counters WHERE user_id = ? AND kind = 'run' AND day = ?", [req.user!.id, day]);
    const limit = 500;
    if (Number(used?.count || 0) >= limit) return res.status(429).json({ error: 'rate_limited', message: 'Daily test-run limit reached. Try again tomorrow.', limit });
    if (used) await db.run('UPDATE usage_counters SET count = count + 1 WHERE id = ?', [used.id]);
    else await db.run("INSERT INTO usage_counters (id, user_id, kind, day, count) VALUES (?,?,?,?,1)", [newId(), req.user!.id, 'run', day]);

    let source = typeof req.body?.code === 'string' ? req.body.code : '';
    let commandName = pickString(req.body?.commandName, 64) || undefined;
    let eventKey = pickString(req.body?.eventKey, 64) || '';
    if (req.body?.commandId) {
      const c = await db.get('SELECT * FROM commands WHERE id = ? AND bot_id = ?', [req.body.commandId, bot.id]);
      if (!c) return res.status(404).json({ error: 'command_not_found' });
      if (!source) source = c.code || '';
      commandName = commandName || (c.kind === 'command' ? c.name : undefined);
      eventKey = eventKey || c.event_key || '';
    }
    if (!source.trim()) return res.status(400).json({ error: 'empty_code', message: 'Nothing to run — the script is empty.' });
    if (source.length > 100_000) return res.status(413).json({ error: 'too_large' });

    const ev = findEvent(eventKey || 'messageCreate');
    const sim = createSimState({ username: pickString(req.body?.username, 32) || undefined, guildName: pickString(req.body?.guildName, 64) || undefined, channelName: pickString(req.body?.channelName, 64) || undefined });
    const rawArgs = Array.isArray(req.body?.args) ? req.body.args.map((a: any) => pickString(a, 200)).slice(0, 30) : String(req.body?.args || '').split(/\s+/).filter(Boolean).slice(0, 30);
    if (rawArgs.length) sim.message.content = rawArgs.join(' ');
    const sent: SentMessage[] = [];
    const port = createDryRunPort(sim, sent);
    const settings = parseJson(bot.settings, { prefix: '!', language: 'en' });
    const store = memoryStore();
    const ctx: ExecCtx = emptyContext({
      event: ev?.key || 'messageCreate', commandName, args: rawArgs, author: sim.author, guild: sim.guild, channel: sim.channel,
      message: sim.message, mentions: rawArgs.length ? [sim.author] : [], mentionedRoles: [sim.roles[1]], mentionedChannels: [sim.channel],
      port, store, projectId: bot.project_id, botId: bot.id,
      plan: { tier: plan.tier, features: plan.features, name: plan.name },
      limits: interpreterLimits(plan), output: emptyOutput(), log: () => {}, fetchHttp: undefined,
      botInfo: { ping: 42, uptimeMs: 3_600_000, guildCount: 1, userCount: sim.guild.memberCount, latency: 42 },
      botPermissions: ['SEND_MESSAGES', 'VIEW_CHANNEL', 'MANAGE_MESSAGES', 'BAN_MEMBERS', 'KICK_MEMBERS'], random: Math.random,
      prefix: settings.prefix || '!', userKey: sim.author.id, serverKey: sim.guild.id, language: settings.language || 'en',
      variables: undefined as any,
    } as any) as ExecCtx;
    const startedAt = Date.now();
    const result = await runScript(source, ctx);
    const durationMs = result.durationMs ?? Date.now() - startedAt;
    res.json({
      ok: result.ok,
      simulated: true,
      output: sent,
      steps: result.steps ?? 0,
      durationMs,
      error: result.error ? { code: result.error.code, message: result.error.message, line: result.error.line ?? null, stack: result.error.stack ?? null } : null,
      diagnostics: result.diagnostics || [],
      logs: result.logs || [],
      context: { event: ctx.event, commandName: ctx.commandName || null, args: rawArgs, guild: sim.guild.name, channel: sim.channel.name, author: sim.author.username },
    });
  });
}

function runtimePublic(i: any) {
  if (!i) return { status: 'stopped', pid: null, startedAt: null, uptimeMs: 0, ping: null, guildCount: 0, userCount: 0, cpu: 0, ramMb: 0, errors: 0, heartbeatAt: null };
  const now = Date.now();
  const hb = Number(i.heartbeat || 0);
  const alive = hb > 0 && now - hb < 60_000;
  return {
    status: i.status, pid: i.pid || null, startedAt: i.started_at ? Number(i.started_at) : null,
    uptimeMs: alive && i.started_at ? Math.max(0, now - Number(i.started_at)) : 0,
    ping: i.ping != null ? Number(i.ping) : null, guildCount: Number(i.guild_count || 0), userCount: Number(i.user_count || 0),
    cpu: Number(i.cpu || 0), ramMb: Number(i.ram_mb || 0), errors: Number(i.errors || 0), heartbeatAt: hb || null,
  };
}
