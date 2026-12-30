// Owner dashboard (/owner) and Admin dashboard (/admin) APIs.
// Every endpoint re-checks the owner Discord ID or admin permission on the server.

import express from 'express';
import { getDb, newId, audit, notify, dayKey } from '../../../../packages/db/src/index';
import { FEATURE_MAP, FEATURES } from '../../../../packages/shared/src/index';
import { requireAuth, requireOwner, requireAdmin, ADMIN_PERMISSIONS } from '../auth';
const ADMIN_PERM_LIST = ADMIN_PERMISSIONS;
import { config } from '../config';
import { resolvePlan } from '../plan-engine';
import { parseJson, pickString, scrub } from '../util';

const ADMIN_KEYS = new Set(ADMIN_PERMISSIONS);

async function getSettings(db: any): Promise<Record<string, any>> {
  const rows = await db.all('SELECT key, value FROM owner_settings');
  const out: Record<string, any> = {};
  for (const r of rows) out[r.key] = parseJson(r.value, r.value);
  return out;
}

async function setSetting(db: any, key: string, value: any) {
  const existing = await db.get('SELECT key FROM owner_settings WHERE key = ?', [key]);
  if (existing) await db.run('UPDATE owner_settings SET value = ? WHERE key = ?', [JSON.stringify(value), key]);
  else await db.run('INSERT INTO owner_settings (key, value) VALUES (?,?)', [key, JSON.stringify(value)]);
}

function publicUser(u: any, extras: any = {}) {
  return {
    id: u.id, discordId: u.discord_id, username: u.username, globalName: u.global_name || null, avatar: u.avatar || null,
    email: u.email || null, banned: !!Number(u.banned || 0), banReason: u.ban_reason || null,
    createdAt: Number(u.created_at || 0), lastLoginAt: u.last_login_at ? Number(u.last_login_at) : null, ...extras,
  };
}

function publicPlanRow(p: any) {
  return {
    id: p.id, name: p.name, nameAr: p.name_ar || '', description: p.description || '', tier: p.tier, isSystem: !!Number(p.is_system || 0),
    icon: p.icon || '⭐', color: p.color || '#8B5CF6', features: parseJson(p.features, [] as string[]),
    maxBots: Number(p.max_bots ?? 1), maxProjects: Number(p.max_projects ?? 1), cpu: Number(p.cpu_limit ?? 0.25), ramMb: Number(p.ram_mb ?? 256),
    storageMb: Number(p.storage_mb ?? 64), aiLimit: Number(p.ai_limit ?? 5), durationDays: p.duration_days == null ? null : Number(p.duration_days),
    unlimited: !!Number(p.unlimited || 0), createdAt: Number(p.created_at || 0),
  };
}

export function registerOwnerRoutes(app: express.Express) {
  // Public runtime config used by the frontend (no secrets).
  app.get('/api/site-config', async (_req, res) => {
    try {
      const db = await getDb();
      const s = await getSettings(db);
      res.json({
        maintenance: !!s.maintenance, maintenanceMessage: s.maintenanceMessage || 'BOTIVA is under maintenance. Please check back soon.',
        announcement: s.announcement || '', ownerDiscordId: config.ownerId, version: config.appVersion,
        flags: s.flags || {},
      });
    } catch {
      res.json({ maintenance: false, maintenanceMessage: '', announcement: '', ownerDiscordId: config.ownerId, version: config.appVersion, flags: {} });
    }
  });

  // ---------------------------------------------------------------- OWNER OVERVIEW
  app.get('/api/owner/overview', requireOwner, async (req, res) => {
    const db = await getDb();
    const now = Date.now();
    const since24 = now - 86400_000;
    const q = async (sql: string, params: any[] = []) => (await db.get(sql, params)) || {};
    const [users, activeUsers, projects, bots, onlineBots, pendingRequests, premiumUsers, deployments, errCount, cpuRam, auditRows, settings] = await Promise.all([
      q('SELECT COUNT(*) AS n FROM users'),
      q('SELECT COUNT(*) AS n FROM users WHERE last_login_at > ?', [since24]),
      q('SELECT COUNT(*) AS n FROM projects'),
      q('SELECT COUNT(*) AS n FROM bots'),
      q("SELECT COUNT(*) AS n FROM runtime_instances WHERE status = 'running' AND heartbeat > ?", [now - 45_000]),
      q("SELECT COUNT(*) AS n FROM plan_requests WHERE status = 'pending'"),
      q("SELECT COUNT(DISTINCT up.user_id, up.plan_id) AS n FROM user_plans up JOIN plans p ON p.id = up.plan_id WHERE up.active = 1 AND p.tier <> 'free' AND (up.expires_at IS NULL OR up.expires_at > ?)", [now]).catch(async () => {
        const r = await db.get("SELECT COUNT(*) AS n FROM user_plans up JOIN plans p ON p.id = up.plan_id WHERE up.active = 1 AND p.tier <> 'free' AND (up.expires_at IS NULL OR up.expires_at > ?)", [now]);
        return r || {};
      }),
      q('SELECT COUNT(*) AS n FROM deployments WHERE created_at > ?', [since24]),
      q("SELECT COUNT(*) AS n FROM runtime_logs WHERE level = 'error' AND created_at > ?", [since24]),
      q("SELECT COALESCE(SUM(cpu),0) AS cpu, COALESCE(SUM(ram_mb),0) AS ram, COUNT(*) AS running FROM runtime_instances WHERE heartbeat > ?", [now - 45_000]),
      db.all('SELECT a.id, a.action, a.target, a.created_at, a.meta, u.username, u.avatar FROM audit_logs a LEFT JOIN users u ON u.id = a.user_id ORDER BY a.created_at DESC LIMIT 25'),
      getSettings(db),
    ]);
    const installs = await db.all("SELECT day, COUNT(*) AS n FROM usage_counters WHERE kind = 'template_install' GROUP BY day");
    res.json({
      stats: {
        totalUsers: Number(users.n || 0), activeUsers: Number(activeUsers.n || 0), totalProjects: Number(projects.n || 0),
        totalBots: Number(bots.n || 0), onlineBots: Number(onlineBots.n || 0), offlineBots: Math.max(0, Number(bots.n || 0) - Number(onlineBots.n || 0)),
        premiumGrants: Number(premiumUsers.n || 0), pendingRequests: Number(pendingRequests.n || 0),
        deployments24h: Number(deployments.n || 0), errors24h: Number(errCount.n || 0),
        cpuPercent: Math.round(Number(cpuRam.cpu || 0) * 1000) / 10, ramMb: Math.round(Number(cpuRam.ram || 0)),
        runningProcesses: Number(cpuRam.running || 0), uptimeMs: Math.round(process.uptime() * 1000),
        templateInstalls: installs.filter((i: any) => String(i.day).startsWith('tpl:')).length,
      },
      recentActivities: auditRows.map((a: any) => ({
        id: a.id, action: a.action, target: a.target, meta: parseJson(a.meta, null), username: a.username || 'system', avatar: a.avatar || null, createdAt: Number(a.created_at),
      })),
      settings: {
        maintenance: !!settings.maintenance, maintenanceMessage: settings.maintenanceMessage || '',
        announcement: settings.announcement || '', flags: settings.flags || {},
      },
    });
  });

  // ---------------------------------------------------------------- USERS MANAGEMENT
  app.get('/api/owner/users', requireOwner, async (req, res) => {
    const db = await getDb();
    const search = String(req.query.search || '').trim().toLowerCase();
    const page = Math.max(1, Number(req.query.page || 1));
    const perPage = 25;
    const params: any[] = [];
    let where = '1=1';
    if (search) {
      where = "(LOWER(u.username) LIKE ? OR LOWER(COALESCE(u.global_name,'')) LIKE ? OR u.discord_id LIKE ? OR u.id = ?)";
      params.push(`%${search}%`, `%${search}%`, `%${search}%`, search);
    }
    const total = await db.get(`SELECT COUNT(*) AS n FROM users u WHERE ${where}`, params);
    const rows = await db.all(
      `SELECT u.*, (SELECT COUNT(*) FROM bots b WHERE b.user_id = u.id) AS bot_count,
              (SELECT COUNT(*) FROM projects p WHERE p.user_id = u.id) AS project_count,
              (SELECT 1 FROM admins a WHERE a.user_id = u.id) AS is_admin
       FROM users u WHERE ${where} ORDER BY u.created_at DESC LIMIT ${perPage} OFFSET ${(page - 1) * perPage}`,
      params,
    );
    const plans = await db.all('SELECT * FROM plans');
    const planMap = new Map(plans.map((p: any) => [p.id, p]));
    const grantsRows = await db.all('SELECT * FROM user_plans WHERE active = 1 ORDER BY created_at DESC LIMIT 500');
    const grantsByUser = new Map<string, any[]>();
    for (const g of grantsRows) {
      const p = planMap.get(g.plan_id);
      if (!p || p.tier === 'free') continue;
      if (g.expires_at != null && Number(g.expires_at) < Date.now()) continue;
      const arr = grantsByUser.get(g.user_id) || [];
      arr.push({ id: g.id, planId: g.plan_id, planName: p.name, tier: p.tier, scope: g.scope, targetId: g.target_id, unlimited: !!Number(g.unlimited), expiresAt: g.expires_at ? Number(g.expires_at) : null });
      grantsByUser.set(g.user_id, arr);
    }
    const adminRows = await db.all('SELECT * FROM admins');
    const adminMap = new Map(adminRows.map((a: any) => [a.user_id, parseJson(a.permissions, [] as string[])]));
    res.json({
      users: rows.map((u: any) => publicUser(u, {
        botCount: Number(u.bot_count || 0), projectCount: Number(u.project_count || 0),
        isOwner: u.discord_id === config.ownerId, isAdmin: !!u.is_admin, adminPermissions: adminMap.get(u.id) || [],
        grants: grantsByUser.get(u.id) || [],
      })),
      total: Number(total?.n || 0), page, perPage,
    });
  });

  app.post('/api/owner/users/:id/ban', requireOwner, async (req, res) => {
    const db = await getDb();
    const u = await db.get('SELECT * FROM users WHERE id = ?', [req.params.id]);
    if (!u) return res.status(404).json({ error: 'not_found' });
    if (u.discord_id === config.ownerId) return res.status(400).json({ error: 'cannot_ban_owner' });
    const reason = pickString(req.body?.reason, 300) || 'Terms of service violation';
    await db.run('UPDATE users SET banned = 1, ban_reason = ? WHERE id = ?', [reason, u.id]);
    await db.run('DELETE FROM sessions WHERE user_id = ?', [u.id]);
    await audit(db, req.user!.id, 'owner.user.ban', u.id, { reason }, req.ip || '');
    res.json({ ok: true });
  });

  app.post('/api/owner/users/:id/unban', requireOwner, async (req, res) => {
    const db = await getDb();
    const u = await db.get('SELECT * FROM users WHERE id = ?', [req.params.id]);
    if (!u) return res.status(404).json({ error: 'not_found' });
    await db.run('UPDATE users SET banned = 0, ban_reason = NULL WHERE id = ?', [u.id]);
    await audit(db, req.user!.id, 'owner.user.unban', u.id, {}, req.ip || '');
    await notify(db, u.id, 'account_unbanned', 'Your account was reinstated', 'Your BOTIVA account has been unbanned.', '/dashboard');
    res.json({ ok: true });
  });

  // ---------------------------------------------------------------- PLANS MANAGEMENT
  app.get('/api/owner/plans', requireOwner, async (req, res) => {
    const db = await getDb();
    const rows = await db.all('SELECT * FROM plans ORDER BY CASE tier WHEN \'free\' THEN 0 WHEN \'premium\' THEN 1 ELSE 2 END, created_at ASC');
    const grants = await db.all('SELECT * FROM user_plans WHERE active = 1 ORDER BY created_at DESC LIMIT 300');
    const users = await db.all('SELECT id, username, discord_id FROM users');
    const userMap = new Map(users.map((u: any) => [u.id, u]));
    const planMap = new Map(rows.map((p: any) => [p.id, p]));
    res.json({
      plans: rows.map(publicPlanRow),
      grants: grants
        .filter((g: any) => planMap.get(g.plan_id)?.tier !== 'free')
        .map((g: any) => ({
          id: g.id, userId: g.user_id, username: userMap.get(g.user_id)?.username || 'Unknown', discordId: userMap.get(g.user_id)?.discord_id || null,
          planId: g.plan_id, planName: planMap.get(g.plan_id)?.name || 'Plan', tier: planMap.get(g.plan_id)?.tier || 'premium',
          scope: g.scope, targetId: g.target_id, unlimited: !!Number(g.unlimited), expiresAt: g.expires_at ? Number(g.expires_at) : null,
          createdAt: Number(g.created_at || 0), requestId: g.request_id || null,
        })),
      features: FEATURES,
    });
  });

  function parsePlanBody(b: any) {
    const name = pickString(b.name, 60).trim();
    if (name.length < 2) return { error: 'Plan name must be at least 2 characters.' };
    const tier = b.tier === 'custom' || b.tier === 'premium' ? b.tier : 'custom';
    const features = Array.isArray(b.features) ? b.features.filter((f: any) => FEATURE_MAP[String(f)]).map(String) : [];
    const maxBots = Math.max(1, Math.min(1000, Math.floor(Number(b.maxBots ?? 5) || 5)));
    const maxProjects = Math.max(1, Math.min(1000, Math.floor(Number(b.maxProjects ?? 5) || 5)));
    const cpu = Math.max(0.05, Math.min(64, Number(b.cpu ?? 0.5) || 0.5));
    const ramMb = Math.max(64, Math.min(131072, Math.floor(Number(b.ramMb ?? 512) || 512)));
    const storageMb = Math.max(8, Math.min(1048576, Math.floor(Number(b.storageMb ?? 256) || 256)));
    const aiLimit = Math.max(0, Math.min(100000, Math.floor(Number(b.aiLimit ?? 50) || 0)));
    const durationDays = b.durationDays == null || b.durationDays === '' || b.durationDays === 0 ? null : Math.max(1, Math.min(3650, Math.floor(Number(b.durationDays))));
    return {
      name, nameAr: pickString(b.nameAr, 60), description: pickString(b.description, 300), tier, features,
      icon: pickString(b.icon, 8) || '⭐', color: /^#[0-9a-fA-F]{3,8}$/.test(String(b.color || '')) ? String(b.color) : '#8B5CF6',
      maxBots, maxProjects, cpu, ramMb, storageMb, aiLimit, durationDays, unlimited: b.unlimited === true || b.unlimited === 1,
    };
  }

  app.post('/api/owner/plans', requireOwner, async (req, res) => {
    const p = parsePlanBody(req.body || {});
    if ('error' in p) return res.status(400).json({ error: 'invalid_plan', message: p.error });
    const db = await getDb();
    const id = newId();
    await db.run(
      `INSERT INTO plans (id, name, name_ar, description, tier, is_system, icon, color, features, max_bots, max_projects, cpu_limit, ram_mb, storage_mb, ai_limit, duration_days, unlimited, fn_tier, event_tier, created_at)
       VALUES (?,?,?,?,?,0,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [id, p.name, p.nameAr, p.description, p.tier, p.icon, p.color, JSON.stringify(p.features), p.maxBots, p.maxProjects, p.cpu, p.ramMb,
        p.storageMb, p.aiLimit, p.durationDays, p.unlimited ? 1 : 0, p.tier === 'custom' ? 'custom' : 'premium', p.tier === 'custom' ? 'custom' : 'premium', Date.now()],
    );
    await audit(db, req.user!.id, 'owner.plan.create', id, { name: p.name, tier: p.tier }, req.ip || '');
    const row = await db.get('SELECT * FROM plans WHERE id = ?', [id]);
    res.status(201).json({ plan: publicPlanRow(row) });
  });

  app.patch('/api/owner/plans/:id', requireOwner, async (req, res) => {
    const db = await getDb();
    const existing = await db.get('SELECT * FROM plans WHERE id = ?', [req.params.id]);
    if (!existing) return res.status(404).json({ error: 'not_found' });
    if (Number(existing.is_system || 0)) return res.status(400).json({ error: 'system_plan', message: 'System plans (Free/Premium) are fixed and cannot be edited.' });
    const merged = { ...publicPlanRow(existing), ...(req.body || {}) };
    const p = parsePlanBody(merged);
    if ('error' in p) return res.status(400).json({ error: 'invalid_plan', message: p.error });
    await db.run(
      `UPDATE plans SET name=?, name_ar=?, description=?, tier=?, icon=?, color=?, features=?, max_bots=?, max_projects=?, cpu_limit=?, ram_mb=?, storage_mb=?, ai_limit=?, duration_days=?, unlimited=? WHERE id=?`,
      [p.name, p.nameAr, p.description, p.tier, p.icon, p.color, JSON.stringify(p.features), p.maxBots, p.maxProjects, p.cpu, p.ramMb, p.storageMb, p.aiLimit, p.durationDays, p.unlimited ? 1 : 0, existing.id],
    );
    await audit(db, req.user!.id, 'owner.plan.update', existing.id, { name: p.name }, req.ip || '');
    res.json({ plan: publicPlanRow(await db.get('SELECT * FROM plans WHERE id = ?', [existing.id])) });
  });

  app.delete('/api/owner/plans/:id', requireOwner, async (req, res) => {
    const db = await getDb();
    const existing = await db.get('SELECT * FROM plans WHERE id = ?', [req.params.id]);
    if (!existing) return res.status(404).json({ error: 'not_found' });
    if (Number(existing.is_system || 0)) return res.status(400).json({ error: 'system_plan', message: 'System plans cannot be deleted.' });
    const used = await db.get('SELECT COUNT(*) AS n FROM user_plans WHERE plan_id = ? AND active = 1', [existing.id]);
    if (Number(used?.n || 0) > 0) return res.status(400).json({ error: 'plan_in_use', message: 'This plan is still assigned to users. Revoke those grants first.' });
    await db.run('DELETE FROM plans WHERE id = ?', [existing.id]);
    await audit(db, req.user!.id, 'owner.plan.delete', existing.id, { name: existing.name }, req.ip || '');
    res.json({ ok: true });
  });

  // ---------------------------------------------------------------- PLAN REQUESTS (approve / reject)
  app.get('/api/owner/plan-requests', requireOwner, async (req, res) => {
    const db = await getDb();
    const status = String(req.query.status || 'pending');
    const params: any[] = [];
    let where = '1=1';
    if (['pending', 'approved', 'rejected', 'cancelled'].includes(status)) { where = 'r.status = ?'; params.push(status); }
    const rows = await db.all(
      `SELECT r.*, u.username, u.global_name, u.discord_id, u.avatar, p.name AS plan_name, p.tier AS plan_tier, p.icon AS plan_icon, p.color AS plan_color,
              p.duration_days AS plan_duration, p.unlimited AS plan_unlimited, p.max_bots AS plan_max_bots,
              pr.name AS project_name, b.name AS bot_name,
              (SELECT COUNT(*) FROM projects x WHERE x.user_id = r.user_id) AS user_projects,
              (SELECT COUNT(*) FROM bots x WHERE x.user_id = r.user_id) AS user_bots
       FROM plan_requests r JOIN plans p ON p.id = r.plan_id JOIN users u ON u.id = r.user_id
       LEFT JOIN projects pr ON pr.id = r.project_id LEFT JOIN bots b ON b.id = r.bot_id
       WHERE ${where} ORDER BY r.created_at DESC LIMIT 200`, params);
    res.json({
      requests: rows.map((r: any) => ({
        id: r.id, userId: r.user_id, username: r.username, globalName: r.global_name || null, discordId: r.discord_id, avatar: r.avatar || null,
        planId: r.plan_id, planName: r.plan_name, planTier: r.plan_tier, planIcon: r.plan_icon, planColor: r.plan_color,
        planDurationDays: r.plan_duration == null ? null : Number(r.plan_duration), planUnlimited: !!Number(r.plan_unlimited || 0),
        projectId: r.project_id, projectName: r.project_name || null, botId: r.bot_id, botName: r.bot_name || null,
        message: r.message || '', status: r.status, adminNote: r.admin_note || '', resolution: parseJson(r.resolution, null),
        userProjects: Number(r.user_projects || 0), userBots: Number(r.user_bots || 0),
        createdAt: Number(r.created_at || 0), reviewedAt: r.reviewed_at ? Number(r.reviewed_at) : null,
      })),
    });
  });

  app.post('/api/owner/plan-requests/:id/approve', requireOwner, async (req, res) => {
    const db = await getDb();
    const r = await db.get('SELECT * FROM plan_requests WHERE id = ?', [req.params.id]);
    if (!r) return res.status(404).json({ error: 'not_found' });
    if (r.status !== 'pending') return res.status(400).json({ error: 'not_pending', message: `This request is already ${r.status}.` });
    const plan = await db.get('SELECT * FROM plans WHERE id = ?', [r.plan_id]);
    if (!plan) return res.status(404).json({ error: 'plan_not_found' });
    if (plan.tier === 'free') return res.status(400).json({ error: 'free_plan' });

    const scopeInput = String(req.body?.scope || 'user');
    const scope = ['user', 'project', 'bot', 'selection'].includes(scopeInput) ? scopeInput : 'user';
    const durationInput = req.body?.durationDays;
    let durationDays: number | null = null;
    if (durationInput !== null && durationInput !== undefined && durationInput !== '' && durationInput !== 'unlimited') {
      const n = Math.floor(Number(durationInput));
      if (!Number.isFinite(n) || n < 1 || n > 3650) return res.status(400).json({ error: 'invalid_duration', message: 'Duration must be between 1 and 3650 days, or unlimited.' });
      durationDays = n;
    } else if (plan.duration_days != null && Number(plan.duration_days) > 0 && !req.body?.unlimited) {
      durationDays = Number(plan.duration_days);
    }
    const unlimited = req.body?.unlimited === true || (!durationDays && (Number(plan.unlimited || 0) === 1 || durationDays === null));
    const expiresAt = unlimited || durationDays === null ? null : Date.now() + durationDays * 86400_000;
    const note = pickString(req.body?.note, 500);

    // Resolve targets for the chosen scope.
    const targets: { scope: 'user' | 'project' | 'bot'; targetId: string | null; label: string }[] = [];
    if (scope === 'user') {
      targets.push({ scope: 'user', targetId: null, label: 'whole account' });
    } else if (scope === 'project') {
      const pid = pickString(req.body?.projectId, 40) || r.project_id || '';
      const p = await db.get('SELECT id, name FROM projects WHERE id = ? AND user_id = ?', [pid, r.user_id]);
      if (!p) return res.status(400).json({ error: 'project_not_found', message: 'Select a project owned by this user.' });
      targets.push({ scope: 'project', targetId: p.id, label: `project "${p.name}"` });
    } else if (scope === 'bot') {
      const bid = pickString(req.body?.botId, 40) || r.bot_id || '';
      const b = await db.get('SELECT id, name FROM bots WHERE id = ? AND user_id = ?', [bid, r.user_id]);
      if (!b) return res.status(400).json({ error: 'bot_not_found', message: 'Select a bot owned by this user.' });
      targets.push({ scope: 'bot', targetId: b.id, label: `bot "${b.name}"` });
    } else {
      const projectIds: string[] = Array.isArray(req.body?.projectIds) ? req.body.projectIds.map((x: any) => String(x)).slice(0, 50) : [];
      const botIds: string[] = Array.isArray(req.body?.botIds) ? req.body.botIds.map((x: any) => String(x)).slice(0, 100) : [];
      for (const pid of projectIds) {
        const p = await db.get('SELECT id, name FROM projects WHERE id = ? AND user_id = ?', [pid, r.user_id]);
        if (p) targets.push({ scope: 'project', targetId: p.id, label: `project "${p.name}"` });
      }
      for (const bid of botIds) {
        const b = await db.get('SELECT id, name FROM bots WHERE id = ? AND user_id = ?', [bid, r.user_id]);
        if (b) targets.push({ scope: 'bot', targetId: b.id, label: `bot "${b.name}"` });
      }
      if (!targets.length) return res.status(400).json({ error: 'no_targets', message: 'Select at least one project or bot to receive this plan.' });
    }

    const resolution = {
      scope, durationDays, unlimited, expiresAt, note,
      targets: targets.map((t) => ({ scope: t.scope, targetId: t.targetId, label: t.label })),
    };

    try {
      await db.withTransaction(async (tx) => {
        const fresh = await tx.get('SELECT status FROM plan_requests WHERE id = ?', [r.id]);
        if (!fresh || fresh.status !== 'pending') throw new Error('not_pending');
        const now = Date.now();
        for (const t of targets) {
          await tx.run(
            'INSERT INTO user_plans (id, user_id, plan_id, scope, target_id, unlimited, expires_at, active, granted_by, request_id, created_at) VALUES (?,?,?,?,?,?,?,1,?,?,?)',
            [newId(), r.user_id, r.plan_id, t.scope, t.targetId, unlimited ? 1 : 0, expiresAt, req.user!.id, r.id, now],
          );
        }
        await tx.run("UPDATE plan_requests SET status = 'approved', admin_note = ?, reviewed_by = ?, reviewed_at = ?, resolution = ? WHERE id = ?",
          [note, req.user!.id, now, JSON.stringify(resolution), r.id]);
        const scopeText = targets.length === 1 ? targets[0].label : `${targets.length} projects/bots`;
        await notify(tx, r.user_id, 'plan_approved', `Plan approved: ${plan.name}`,
          `Your request was approved for ${scopeText}. ${unlimited || !expiresAt ? 'Duration: unlimited.' : `Duration: ${durationDays} days.`}`,
          '/plan-requests');
        await audit(tx, req.user!.id, 'plan_request.approve', r.id, { planId: r.plan_id, scope, targets: targets.length, durationDays, unlimited }, req.ip || '');
      });
    } catch (e: any) {
      if (e.message === 'not_pending') return res.status(409).json({ error: 'not_pending', message: 'This request was already processed.' });
      throw e;
    }
    res.json({ ok: true, resolution });
  });

  app.post('/api/owner/plan-requests/:id/reject', requireOwner, async (req, res) => {
    const db = await getDb();
    const r = await db.get('SELECT * FROM plan_requests WHERE id = ?', [req.params.id]);
    if (!r) return res.status(404).json({ error: 'not_found' });
    if (r.status !== 'pending') return res.status(400).json({ error: 'not_pending', message: `This request is already ${r.status}.` });
    const reason = pickString(req.body?.reason, 500) || 'No reason provided.';
    const plan = await db.get('SELECT name FROM plans WHERE id = ?', [r.plan_id]);
    await db.run("UPDATE plan_requests SET status = 'rejected', admin_note = ?, reviewed_by = ?, reviewed_at = ? WHERE id = ?", [reason, req.user!.id, Date.now(), r.id]);
    await notify(db, r.user_id, 'plan_rejected', `Plan request rejected: ${plan?.name || 'Plan'}`, reason, '/plan-requests');
    await audit(db, req.user!.id, 'plan_request.reject', r.id, { reason }, req.ip || '');
    res.json({ ok: true });
  });

  // Direct grant / revoke (owner only).
  app.post('/api/owner/grants', requireOwner, async (req, res) => {
    const db = await getDb();
    const userId = pickString(req.body?.userId, 40);
    const planId = pickString(req.body?.planId, 40);
    const u = await db.get('SELECT id FROM users WHERE id = ? OR discord_id = ?', [userId, userId]);
    if (!u) return res.status(404).json({ error: 'user_not_found' });
    const plan = await db.get('SELECT * FROM plans WHERE id = ?', [planId]);
    if (!plan) return res.status(404).json({ error: 'plan_not_found' });
    if (plan.tier === 'free') return res.status(400).json({ error: 'free_plan' });
    const scope = ['user', 'project', 'bot'].includes(req.body?.scope) ? req.body.scope : 'user';
    let targetId: string | null = null;
    if (scope !== 'user') {
      targetId = pickString(req.body?.targetId, 40);
      const table = scope === 'project' ? 'projects' : 'bots';
      const row = await db.get(`SELECT id FROM ${table} WHERE id = ? AND user_id = ?`, [targetId, u.id]);
      if (!row) return res.status(404).json({ error: 'target_not_found', message: 'Target project/bot not found for this user.' });
    }
    const durationDays = req.body?.durationDays ? Math.max(1, Math.min(3650, Math.floor(Number(req.body.durationDays)))) : null;
    const unlimited = req.body?.unlimited === true || !durationDays;
    const expiresAt = unlimited ? null : Date.now() + durationDays * 86400_000;
    const id = newId();
    await db.run(
      'INSERT INTO user_plans (id, user_id, plan_id, scope, target_id, unlimited, expires_at, active, granted_by, created_at) VALUES (?,?,?,?,?,?,?,1,?,?)',
      [id, u.id, plan.id, scope, targetId, unlimited ? 1 : 0, expiresAt, req.user!.id, Date.now()],
    );
    await notify(db, u.id, 'plan_granted', `Plan granted: ${plan.name}`, `The owner granted you the ${plan.name} plan${scope === 'user' ? '' : ` for one ${scope}`}.`, '/dashboard');
    await audit(db, req.user!.id, 'owner.grant.create', id, { userId: u.id, planId: plan.id, scope, targetId, durationDays, unlimited }, req.ip || '');
    res.status(201).json({ grantId: id });
  });

  app.delete('/api/owner/grants/:id', requireOwner, async (req, res) => {
    const db = await getDb();
    const g = await db.get('SELECT * FROM user_plans WHERE id = ?', [req.params.id]);
    if (!g) return res.status(404).json({ error: 'not_found' });
    await db.run('UPDATE user_plans SET active = 0 WHERE id = ?', [g.id]);
    await notify(db, g.user_id, 'plan_revoked', 'Plan access updated', 'A plan grant on your account was revoked by the owner.', '/plans');
    await audit(db, req.user!.id, 'owner.grant.revoke', g.id, { userId: g.user_id, planId: g.plan_id }, req.ip || '');
    res.json({ ok: true });
  });

  // ---------------------------------------------------------------- ADMINS (RBAC)
  app.get('/api/owner/admins', requireOwner, async (req, res) => {
    const db = await getDb();
    const rows = await db.all('SELECT a.*, u.username, u.global_name, u.discord_id, u.avatar FROM admins a LEFT JOIN users u ON u.id = a.user_id ORDER BY a.created_at DESC');
    res.json({
      admins: rows.map((a: any) => ({
        userId: a.user_id, username: a.username || 'Unknown', globalName: a.global_name || null, discordId: a.discord_id || null,
        avatar: a.avatar || null, permissions: parseJson(a.permissions, [] as string[]), createdAt: Number(a.created_at || 0),
      })),
      availablePermissions: ADMIN_PERMISSIONS,
    });
  });

  app.post('/api/owner/admins', requireOwner, async (req, res) => {
    const db = await getDb();
    const username = pickString(req.body?.username, 64).trim();
    const discordId = pickString(req.body?.discordId, 30).trim();
    let u: any = null;
    if (discordId) u = await db.get('SELECT * FROM users WHERE discord_id = ?', [discordId]);
    if (!u && username) u = await db.get('SELECT * FROM users WHERE LOWER(username) = ? OR LOWER(global_name) = ?', [username.toLowerCase(), username.toLowerCase()]);
    if (!u) return res.status(404).json({ error: 'user_not_found', message: 'That user has not signed in to BOTIVA yet. They must log in once with Discord first.' });
    if (u.discord_id === config.ownerId) return res.status(400).json({ error: 'is_owner', message: 'The owner account already has full access.' });
    const perms = Array.isArray(req.body?.permissions) ? [...new Set(req.body.permissions.map(String).filter((p: string) => ADMIN_KEYS.has(p)))] : [];
    if (!perms.length) return res.status(400).json({ error: 'no_permissions', message: 'Select at least one permission.' });
    const existing = await db.get('SELECT user_id FROM admins WHERE user_id = ?', [u.id]);
    if (existing) await db.run('UPDATE admins SET permissions = ?, granted_by = ? WHERE user_id = ?', [JSON.stringify(perms), req.user!.id, u.id]);
    else await db.run('INSERT INTO admins (user_id, permissions, granted_by, created_at) VALUES (?,?,?,?)', [u.id, JSON.stringify(perms), req.user!.id, Date.now()]);
    await notify(db, u.id, 'admin_granted', 'You were granted Admin access', `Permissions: ${perms.join(', ')}.`, '/admin');
    await audit(db, req.user!.id, 'owner.admin.grant', u.id, { permissions: perms }, req.ip || '');
    res.json({ ok: true });
  });

  app.patch('/api/owner/admins/:userId', requireOwner, async (req, res) => {
    const db = await getDb();
    const existing = await db.get('SELECT * FROM admins WHERE user_id = ?', [req.params.userId]);
    if (!existing) return res.status(404).json({ error: 'not_found' });
    const perms = Array.isArray(req.body?.permissions) ? [...new Set(req.body.permissions.map(String).filter((p: string) => ADMIN_KEYS.has(p)))] : [];
    if (!perms.length) return res.status(400).json({ error: 'no_permissions' });
    await db.run('UPDATE admins SET permissions = ? WHERE user_id = ?', [JSON.stringify(perms), req.params.userId]);
    await audit(db, req.user!.id, 'owner.admin.update', req.params.userId, { permissions: perms }, req.ip || '');
    res.json({ ok: true });
  });

  app.delete('/api/owner/admins/:userId', requireOwner, async (req, res) => {
    const db = await getDb();
    await db.run('DELETE FROM admins WHERE user_id = ?', [req.params.userId]);
    await audit(db, req.user!.id, 'owner.admin.revoke', req.params.userId, {}, req.ip || '');
    res.json({ ok: true });
  });

  // ---------------------------------------------------------------- SETTINGS / FLAGS / AUDIT
  app.put('/api/owner/settings', requireOwner, async (req, res) => {
    const db = await getDb();
    const b = req.body || {};
    if (b.maintenance !== undefined) await setSetting(db, 'maintenance', !!b.maintenance);
    if (b.maintenanceMessage !== undefined) await setSetting(db, 'maintenanceMessage', pickString(b.maintenanceMessage, 400));
    if (b.announcement !== undefined) await setSetting(db, 'announcement', pickString(b.announcement, 300));
    if (b.flags && typeof b.flags === 'object') {
      const flags: Record<string, boolean> = {};
      for (const [k, v] of Object.entries(b.flags)) if (/^[a-z0-9_.-]{1,40}$/i.test(k)) flags[k] = !!v;
      await setSetting(db, 'flags', flags);
    }
    await audit(db, req.user!.id, 'owner.settings.update', 'settings', b, req.ip || '');
    res.json({ ok: true, settings: await getSettings(db) });
  });

  app.get('/api/owner/audit', requireOwner, async (req, res) => {
    const db = await getDb();
    const search = String(req.query.search || '').trim().toLowerCase();
    const params: any[] = [];
    let where = '1=1';
    if (search) { where = '(LOWER(a.action) LIKE ? OR LOWER(COALESCE(u.username,\'\')) LIKE ?)'; params.push(`%${search}%`, `%${search}%`); }
    const rows = await db.all(
      `SELECT a.*, u.username, u.avatar FROM audit_logs a LEFT JOIN users u ON u.id = a.user_id WHERE ${where} ORDER BY a.created_at DESC LIMIT 300`, params);
    res.json({
      logs: rows.map((a: any) => ({
        id: a.id, userId: a.user_id, username: a.username || 'system', avatar: a.avatar || null, action: a.action, target: a.target,
        meta: parseJson(a.meta, null), ip: a.ip || '', createdAt: Number(a.created_at || 0),
      })),
    });
  });

  app.get('/api/owner/system-errors', requireOwner, async (req, res) => {
    const db = await getDb();
    const rows = await db.all(
      `SELECT l.id, l.bot_id, l.level, l.message, l.created_at, b.name AS bot_name, b.user_id
       FROM runtime_logs l LEFT JOIN bots b ON b.id = l.bot_id WHERE l.level IN ('error','warn') ORDER BY l.created_at DESC LIMIT 100`);
    res.json({ errors: rows.map((l: any) => ({ id: l.id, botId: l.bot_id, botName: l.bot_name || 'system', userId: l.user_id || null, level: l.level, message: scrub(l.message), createdAt: Number(l.created_at) })) });
  });

  // ---------------------------------------------------------------- ADMIN DASHBOARD
  app.get('/api/admin/overview', requireAdmin(), async (req, res) => {
    const db = await getDb();
    const perms: string[] = req.isOwner ? [...ADMIN_PERMISSIONS] : (req.adminPerms || []);
    const can = (p: string) => perms.includes(p);
    const out: any = { permissions: perms, isOwner: !!req.isOwner };
    if (can('users')) {
      const u = await db.get('SELECT COUNT(*) AS n FROM users');
      out.users = { total: Number(u?.n || 0) };
    }
    if (can('projects')) {
      const p = await db.get('SELECT COUNT(*) AS n FROM projects');
      out.projects = { total: Number(p?.n || 0) };
    }
    if (can('bots')) {
      const b = await db.get('SELECT COUNT(*) AS n FROM bots');
      out.bots = { total: Number(b?.n || 0) };
    }
    if (can('plan_requests')) {
      const r = await db.get("SELECT COUNT(*) AS n FROM plan_requests WHERE status = 'pending'");
      out.planRequests = { pending: Number(r?.n || 0) };
    }
    if (can('support')) {
      const t = await db.get("SELECT COUNT(*) AS n FROM support_tickets WHERE status IN ('open','pending')");
      out.support = { open: Number(t?.n || 0) };
    }
    if (can('templates')) {
      const t = await db.get('SELECT COUNT(*) AS n FROM templates');
      out.templates = { total: Number(t?.n || 0) };
    }
    if (can('deployments')) {
      const d = await db.get('SELECT COUNT(*) AS n FROM deployments WHERE created_at > ?', [Date.now() - 86400_000]);
      out.deployments = { last24h: Number(d?.n || 0) };
    }
    if (can('logs')) {
      const e = await db.get("SELECT COUNT(*) AS n FROM runtime_logs WHERE level = 'error' AND created_at > ?", [Date.now() - 86400_000]);
      out.errors24h = Number(e?.n || 0);
    }
    res.json(out);
  });

  app.get('/api/admin/users', requireAdmin('users'), async (req, res) => {
    const db = await getDb();
    const search = String(req.query.search || '').trim().toLowerCase();
    const params: any[] = [];
    let where = '1=1';
    if (search) { where = "(LOWER(u.username) LIKE ? OR u.discord_id LIKE ?)"; params.push(`%${search}%`, `%${search}%`); }
    const rows = await db.all(`SELECT u.*, (SELECT COUNT(*) FROM bots b WHERE b.user_id = u.id) AS bot_count FROM users u WHERE ${where} ORDER BY u.created_at DESC LIMIT 100`, params);
    res.json({ users: rows.map((u: any) => publicUser(u, { botCount: Number(u.bot_count || 0), isOwner: u.discord_id === config.ownerId })) });
  });

  app.get('/api/admin/projects', requireAdmin('projects'), async (_req, res) => {
    const db = await getDb();
    const rows = await db.all(
      `SELECT p.*, u.username, (SELECT COUNT(*) FROM bots b WHERE b.project_id = p.id) AS bot_count FROM projects p LEFT JOIN users u ON u.id = p.user_id ORDER BY p.updated_at DESC LIMIT 200`);
    res.json({ projects: rows.map((p: any) => ({ id: p.id, name: p.name, icon: p.icon || '🤖', color: p.color || '#8B5CF6', ownerName: p.username || 'Unknown', userId: p.user_id, botCount: Number(p.bot_count || 0), updatedAt: Number(p.updated_at || 0) })) });
  });

  app.get('/api/admin/bots', requireAdmin('bots'), async (_req, res) => {
    const db = await getDb();
    const now = Date.now();
    const rows = await db.all(
      `SELECT b.id, b.name, b.status, b.discord_bot_id, b.updated_at, b.last_error, u.username, u.id AS owner_id,
              ri.status AS inst_status, ri.heartbeat, ri.guild_count, ri.ping
       FROM bots b LEFT JOIN users u ON u.id = b.user_id LEFT JOIN runtime_instances ri ON ri.bot_id = b.id
       ORDER BY b.created_at DESC LIMIT 300`);
    res.json({
      bots: rows.map((b: any) => ({
        id: b.id, name: b.name, status: b.status, discordBotId: b.discord_bot_id || null, ownerName: b.username || 'Unknown', ownerId: b.owner_id,
        online: b.inst_status === 'running' && b.heartbeat != null && now - Number(b.heartbeat) < 45_000,
        guilds: Number(b.guild_count || 0), ping: Number(b.ping || 0), lastError: b.last_error || null, updatedAt: Number(b.updated_at || 0),
      })),
    });
  });

  app.get('/api/admin/support', requireAdmin('support'), async (req, res) => {
    const db = await getDb();
    const rows = await db.all(
      `SELECT t.*, u.username, u.avatar, (SELECT COUNT(*) FROM ticket_messages m WHERE m.ticket_id = t.id) AS msg_count
       FROM support_tickets t LEFT JOIN users u ON u.id = t.user_id
       WHERE t.status IN ('open', 'pending') OR t.updated_at > ? ORDER BY CASE t.status WHEN 'open' THEN 0 WHEN 'pending' THEN 1 ELSE 2 END, t.updated_at DESC LIMIT 200`,
      [Date.now() - 30 * 86400_000]);
    res.json({
      tickets: rows.map((t: any) => ({
        id: t.id, subject: t.subject, category: t.category, status: t.status, priority: t.priority, userId: t.user_id,
        username: t.username || 'Unknown', avatar: t.avatar || null, projectId: t.project_id, botId: t.bot_id,
        messageCount: Number(t.msg_count || 0), createdAt: Number(t.created_at || 0), updatedAt: Number(t.updated_at || 0),
      })),
    });
  });

  app.post('/api/admin/support/:id/reply', requireAdmin('support'), async (req, res) => {
    const db = await getDb();
    const t = await db.get('SELECT * FROM support_tickets WHERE id = ?', [req.params.id]);
    if (!t) return res.status(404).json({ error: 'not_found' });
    const body = pickString(req.body?.body, 4000).trim();
    if (body.length < 1) return res.status(400).json({ error: 'empty_message' });
    const now = Date.now();
    await db.run('INSERT INTO ticket_messages (id, ticket_id, author_id, is_admin, body, created_at) VALUES (?,?,?,1,?,?)', [newId(), t.id, req.user!.id, body, now]);
    await db.run("UPDATE support_tickets SET status = CASE WHEN status = 'closed' THEN 'closed' ELSE 'pending' END, updated_at = ? WHERE id = ?", [now, t.id]);
    await notify(db, t.user_id, 'support_reply', `Support replied: ${t.subject}`, body.slice(0, 200), `/support/${t.id}`);
    await audit(db, req.user!.id, 'admin.support.reply', t.id, {}, req.ip || '');
    res.json({ ok: true });
  });

  app.get('/api/admin/plan-requests', requireAdmin('plan_requests'), async (req, res) => {
    const db = await getDb();
    const rows = await db.all(
      `SELECT r.*, u.username, u.discord_id, p.name AS plan_name, p.tier AS plan_tier
       FROM plan_requests r JOIN plans p ON p.id = r.plan_id JOIN users u ON u.id = r.user_id ORDER BY r.created_at DESC LIMIT 200`);
    res.json({
      requests: rows.map((r: any) => ({
        id: r.id, userId: r.user_id, username: r.username, discordId: r.discord_id, planName: r.plan_name, planTier: r.plan_tier,
        message: r.message || '', status: r.status, adminNote: r.admin_note || '', createdAt: Number(r.created_at || 0),
      })),
      note: 'Admins can review plan requests, but only the owner can approve or reject them.',
    });
  });

  app.get('/api/admin/logs', requireAdmin('logs'), async (req, res) => {
    const db = await getDb();
    const rows = await db.all('SELECT a.*, u.username FROM audit_logs a LEFT JOIN users u ON u.id = a.user_id ORDER BY a.created_at DESC LIMIT 200');
    res.json({ logs: rows.map((a: any) => ({ id: a.id, username: a.username || 'system', action: a.action, target: a.target, meta: parseJson(a.meta, null), createdAt: Number(a.created_at || 0) })) });
  });

  app.get('/api/admin/deployments', requireAdmin('deployments'), async (_req, res) => {
    const db = await getDb();
    const rows = await db.all(
      `SELECT d.*, b.name AS bot_name, u.username FROM deployments d LEFT JOIN bots b ON b.id = d.bot_id LEFT JOIN users u ON u.id = b.user_id ORDER BY d.created_at DESC LIMIT 200`);
    res.json({ deployments: rows.map((d: any) => ({ id: d.id, botId: d.bot_id, botName: d.bot_name || 'deleted bot', ownerName: d.username || 'Unknown', action: d.action, status: d.status, message: d.message || '', createdAt: Number(d.created_at || 0) })) });
  });

  app.get('/api/admin/templates', requireAdmin('templates'), async (_req, res) => {
    const db = await getDb();
    const rows = await db.all('SELECT t.*, u.username AS author_name FROM templates t LEFT JOIN users u ON u.id = t.author_id ORDER BY t.created_at DESC LIMIT 200');
    res.json({ templates: rows.map((t: any) => ({ id: t.id, name: t.name, category: t.category, plan: t.plan, installs: Number(t.installs || 0), ratingCount: Number(t.rating_count || 0), authorName: t.author_name || 'Unknown', authorId: t.author_id, createdAt: Number(t.created_at || 0) })) });
  });
}
