// Plans, feature catalog, usage and manual plan requests.

import express from 'express';
import { getDb, newId, audit, notify } from '../../../../packages/db/src/index';
import { FEATURES, FEATURE_MAP } from '../../../../packages/shared/src/index';
import { requireAuth } from '../auth';
import { config } from '../config';
import { resolvePlan, publicPlan, countPlanUsage, interpreterLimits } from '../plan-engine';
import { parseJson } from '../util';

function planRowToPublic(row: any) {
  const features: string[] = parseJson(row.features, []);
  return {
    id: row.id, name: row.name, nameAr: row.name_ar || row.name, description: row.description || '',
    icon: row.icon || 'Sparkles', color: row.color || '#8B5CF6', tier: row.tier, isSystem: !!row.is_system,
    isCustom: row.tier === 'custom', maxBots: Number(row.max_bots), maxProjects: Number(row.max_projects),
    cpu: Number(row.cpu_limit), ramMb: Number(row.ram_mb), storageMb: Number(row.storage_mb),
    aiLimitPerDay: Number(row.ai_limit), durationDays: row.duration_days == null ? null : Number(row.duration_days),
    features, requestable: row.tier !== 'free',
    featureDetails: features.map((id) => FEATURE_MAP[id]).filter(Boolean),
  };
}

export function registerPlanRoutes(app: express.Express) {
  app.get('/api/plans', async (req, res) => {
    const db = await getDb();
    const rows = await db.all('SELECT * FROM plans WHERE is_system = 1 OR tier = ? ORDER BY CASE WHEN tier = ? THEN 0 WHEN tier = ? THEN 1 ELSE 2 END, created_at ASC', ['custom', 'free', 'premium']);
    let current: any = null;
    let usage: any = null;
    if (req.user) {
      current = publicPlan(await resolvePlan(req.user.id));
      usage = await countPlanUsage(req.user.id);
    }
    res.json({ plans: rows.map(planRowToPublic), current, usage, features: FEATURES });
  });

  app.get('/api/features', (_req, res) => {
    res.json({ features: FEATURES });
  });

  app.get('/api/me/plan', requireAuth, async (req, res) => {
    const db = await getDb();
    const plan = await resolvePlan(req.user.id);
    const usage = await countPlanUsage(req.user.id);
    const limits = interpreterLimits(plan);
    const rows = await db.all(
      `SELECT up.*, p.name AS plan_name, p.tier FROM user_plans up JOIN plans p ON p.id = up.plan_id
        WHERE up.user_id = ? AND up.active = 1 AND (up.expires_at IS NULL OR up.expires_at > ?) ORDER BY up.created_at DESC`,
      [req.user!.id, Date.now()],
    );
    res.json({
      plan: publicPlan(plan), usage, limits,
      grants: rows.map((g: any) => ({
        id: g.id, planId: g.plan_id, planName: g.plan_name, tier: g.tier, scope: g.scope, targetId: g.target_id,
        unlimited: !!g.unlimited, expiresAt: g.expires_at == null ? null : Number(g.expires_at), createdAt: Number(g.created_at),
      })),
    });
  });

  app.get('/api/plans/requests', requireAuth, async (req, res) => {
    const db = await getDb();
    const rows = await db.all(
      `SELECT r.*, p.name AS plan_name, p.icon AS plan_icon, p.color AS plan_color, p.tier AS plan_tier,
              pr.name AS project_name, b.name AS bot_name
         FROM plan_requests r
         LEFT JOIN plans p ON p.id = r.plan_id
         LEFT JOIN projects pr ON pr.id = r.project_id
         LEFT JOIN bots b ON b.id = r.bot_id
        WHERE r.user_id = ? ORDER BY r.created_at DESC`,
      [req.user!.id],
    );
    res.json({
      requests: rows.map((r: any) => ({
        id: r.id, planId: r.plan_id, planName: r.plan_name, planIcon: r.plan_icon, planColor: r.plan_color, planTier: r.plan_tier,
        projectId: r.project_id, projectName: r.project_name, botId: r.bot_id, botName: r.bot_name,
        message: r.message, status: r.status, adminNote: r.admin_note, resolution: parseJson(r.resolution, null),
        createdAt: Number(r.created_at), reviewedAt: r.reviewed_at == null ? null : Number(r.reviewed_at),
      })),
    });
  });

  app.post('/api/plans/requests', requireAuth, async (req, res) => {
    const db = await getDb();
    const planId = String(req.body?.planId || '');
    const plan = await db.get('SELECT * FROM plans WHERE id = ?', [planId]);
    if (!plan) return res.status(404).json({ error: 'plan_not_found', message: 'Plan not found.' });
    if (plan.tier === 'free') return res.status(400).json({ error: 'free_plan', message: 'The Free plan does not need a request.' });
    const projectId = req.body?.projectId ? String(req.body.projectId) : null;
    const botId = req.body?.botId ? String(req.body.botId) : null;
    const message = String(req.body?.message || '').trim().slice(0, 800);
    if (projectId) {
      const p = await db.get('SELECT id FROM projects WHERE id = ? AND user_id = ?', [projectId, req.user!.id]);
      if (!p) return res.status(404).json({ error: 'project_not_found' });
    }
    if (botId) {
      const b = await db.get('SELECT id, project_id FROM bots WHERE id = ? AND user_id = ?', [botId, req.user!.id]);
      if (!b) return res.status(404).json({ error: 'bot_not_found' });
      if (projectId && b.project_id !== projectId) return res.status(400).json({ error: 'bot_project_mismatch', message: 'The selected bot does not belong to the selected project.' });
    }
    const dup = await db.get(
      "SELECT id FROM plan_requests WHERE user_id = ? AND plan_id = ? AND status = 'pending' AND COALESCE(project_id,'') = ? AND COALESCE(bot_id,'') = ?",
      [req.user!.id, planId, projectId || '', botId || ''],
    );
    if (dup) return res.status(409).json({ error: 'already_pending', message: 'You already have a pending request for this plan.', requestId: dup.id });

    const id = newId();
    const now = Date.now();
    await db.run(
      'INSERT INTO plan_requests (id, user_id, plan_id, project_id, bot_id, message, status, created_at) VALUES (?,?,?,?,?,?,?,?)',
      [id, req.user!.id, planId, projectId, botId, message, 'pending', now],
    );
    await audit(db, req.user!.id, 'plan_request.create', id, { planId, projectId, botId }, req.ip || '');
    await notify(db, req.user!.id, 'plan_request_submitted', `Request submitted: ${plan.name}`, 'Your plan request is pending owner review.', '/plan-requests');
    const owner = await db.get('SELECT id FROM users WHERE discord_id = ?', [config.ownerId]);
    if (owner) await notify(db, owner.id, 'new_plan_request', `New plan request: ${plan.name}`, `From ${req.user!.global_name || req.user!.username}.`, '/owner/plan-requests');
    res.status(201).json({ request: { id, planId, projectId, botId, message, status: 'pending', createdAt: now } });
  });

  app.post('/api/plans/requests/:id/cancel', requireAuth, async (req, res) => {
    const db = await getDb();
    const r = await db.get('SELECT * FROM plan_requests WHERE id = ? AND user_id = ?', [req.params.id, req.user!.id]);
    if (!r) return res.status(404).json({ error: 'not_found' });
    if (r.status !== 'pending') return res.status(400).json({ error: 'not_pending', message: 'Only pending requests can be cancelled.' });
    await db.run("UPDATE plan_requests SET status = 'cancelled', reviewed_at = ? WHERE id = ?", [Date.now(), r.id]);
    await audit(db, req.user!.id, 'plan_request.cancel', r.id, {}, req.ip || '');
    res.json({ ok: true });
  });
}
