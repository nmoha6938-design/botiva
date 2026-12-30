// Template marketplace: publish, browse, review, favorite and install templates.
// Installing a template creates a real project with real bots, commands and events.

import express from 'express';
import { getDb, newId, audit, notify } from '../../../../packages/db/src/index';
import { requireAuth } from '../auth';
import { resolvePlan } from '../plan-engine';
import { gateFeature, planLimitError, parseJson, pickString } from '../util';

function publicTemplate(t: any, extras: { favorite?: boolean; installed?: boolean } = {}) {
  return {
    id: t.id, authorId: t.author_id, authorName: t.author_name || 'BOTIVA user', authorAvatar: t.author_avatar || null,
    name: t.name, description: t.description || '', category: t.category || 'general', icon: t.icon || '📦',
    tags: parseJson(t.tags, [] as string[]), status: t.status || 'published', plan: t.plan === 'premium' ? 'premium' : 'free',
    installs: Number(t.installs || 0), ratingCount: Number(t.rating_count || 0),
    ratingAvg: Number(t.rating_count || 0) > 0 ? Math.round((Number(t.rating_sum || 0) / Number(t.rating_count)) * 10) / 10 : 0,
    createdAt: Number(t.created_at || 0),
    botCount: parseJson(t.content, { bots: [] })?.bots?.length || 0,
    favorite: !!extras.favorite, installed: !!extras.installed,
  };
}

function validateTemplateContent(content: any): { ok: boolean; error?: string; bots: any[] } {
  if (!content || typeof content !== 'object' || !Array.isArray(content.bots)) return { ok: false, error: 'Template content must contain a "bots" array.', bots: [] };
  if (content.bots.length === 0) return { ok: false, error: 'A template must contain at least one bot.', bots: [] };
  if (content.bots.length > 10) return { ok: false, error: 'A template can contain at most 10 bots.', bots: [] };
  for (const b of content.bots) {
    if (!b || typeof b.name !== 'string' || b.name.trim().length < 1) return { ok: false, error: 'Every bot needs a name.', bots: [] };
    if (!Array.isArray(b.commands) || b.commands.length > 100) return { ok: false, error: 'Every bot needs a commands array (max 100).', bots: [] };
    for (const c of b.commands) {
      if (!c || typeof c.name !== 'string' || typeof c.code !== 'string') return { ok: false, error: 'Every command needs a name and code.', bots: [] };
    }
  }
  return { ok: true, bots: content.bots };
}

export function registerMarketplaceRoutes(app: express.Express) {
  app.get('/api/templates', async (req, res) => {
    const db = await getDb();
    const me = (req as any).user?.id || null;
    const search = String(req.query.search || '').trim().toLowerCase();
    const category = String(req.query.category || '').trim();
    const plan = String(req.query.plan || '').trim();
    const sort = String(req.query.sort || 'popular');
    const includeMine = req.query.mine === '1' && !!me;
    const order = sort === 'recent' ? 't.created_at DESC' : sort === 'rating' ? 'CASE WHEN t.rating_count > 0 THEN t.rating_sum * 1.0 / t.rating_count ELSE 0 END DESC' : 't.installs DESC, t.created_at DESC';
    const where: string[] = [];
    const params: any[] = [];
    if (includeMine) { where.push('t.author_id = ?'); params.push(me); }
    else where.push("t.status = 'published'");
    if (category) { where.push('t.category = ?'); params.push(category); }
    if (plan === 'free' || plan === 'premium') { where.push('t.plan = ?'); params.push(plan); }
    if (search) {
      where.push('(LOWER(t.name) LIKE ? OR LOWER(t.description) LIKE ? OR LOWER(t.tags) LIKE ?)');
      params.push(`%${search}%`, `%${search}%`, `%${search}%`);
    }
    const rows = await db.all(
      `SELECT t.*, u.username AS author_name, u.avatar AS author_avatar FROM templates t LEFT JOIN users u ON u.id = t.author_id
       WHERE ${where.join(' AND ')} ORDER BY ${order} LIMIT 120`,
      params,
    );
    let favIds = new Set<string>();
    let installedIds = new Set<string>();
    if (me) {
      const favs = await db.all('SELECT template_id FROM template_favorites WHERE user_id = ?', [me]);
      favIds = new Set(favs.map((f: any) => f.template_id));
      const inst = await db.all('SELECT template_id FROM usage_counters WHERE user_id = ? AND kind = ?', [me, 'template_install']);
      // usage_counters stores one row per template install id in the day column prefix "tpl:<id>"
      for (const i of inst) if (String(i.day).startsWith('tpl:')) installedIds.add(String(i.day).slice(4));
    }
    const categories = await db.all("SELECT category, COUNT(*) AS n FROM templates WHERE status = 'published' GROUP BY category ORDER BY n DESC");
    res.json({
      templates: rows.map((t: any) => publicTemplate(t, { favorite: favIds.has(t.id), installed: installedIds.has(t.id) })),
      categories: categories.map((c: any) => ({ category: c.category || 'general', count: Number(c.n || 0) })),
    });
  });

  app.get('/api/templates/:id', async (req, res) => {
    const db = await getDb();
    const me = (req as any).user?.id || null;
    const t = await db.get(
      'SELECT t.*, u.username AS author_name, u.avatar AS author_avatar FROM templates t LEFT JOIN users u ON u.id = t.author_id WHERE t.id = ?',
      [req.params.id],
    );
    if (!t) return res.status(404).json({ error: 'not_found' });
    const reviews = await db.all(
      'SELECT r.*, u.username AS author_name, u.avatar AS author_avatar FROM template_reviews r LEFT JOIN users u ON u.id = r.user_id WHERE r.template_id = ? ORDER BY r.created_at DESC LIMIT 50',
      [t.id],
    );
    let favorite = null;
    let installed = false;
    if (me) {
      favorite = await db.get('SELECT 1 AS x FROM template_favorites WHERE user_id = ? AND template_id = ?', [me, t.id]);
      const inst = await db.get('SELECT 1 AS x FROM usage_counters WHERE user_id = ? AND kind = ? AND day = ?', [me, 'template_install', `tpl:${t.id}`]);
      installed = !!inst;
    }
    res.json({
      template: { ...publicTemplate(t, { favorite: !!favorite, installed }), content: parseJson(t.content, { bots: [] }), isOwner: !!me && me === t.author_id },
      reviews: reviews.map((r: any) => ({
        id: r.id, userId: r.user_id, authorName: r.author_name || 'User', authorAvatar: r.author_avatar || null,
        rating: Number(r.rating || 0), comment: r.comment || '', createdAt: Number(r.created_at || 0),
      })),
    });
  });

  app.post('/api/templates', requireAuth, async (req, res) => {
    const plan = await gateFeature(req, res, req.user!.id, 'templates.advanced');
    if (!plan) return;
    const name = pickString(req.body?.name, 80).trim();
    if (name.length < 3) return res.status(400).json({ error: 'invalid_name', message: 'Template name must be at least 3 characters.' });
    const check = validateTemplateContent(req.body?.content);
    if (!check.ok) return res.status(400).json({ error: 'invalid_content', message: check.error });
    const db = await getDb();
    const id = newId();
    const now = Date.now();
    const tags = Array.isArray(req.body?.tags) ? req.body.tags.map((t: any) => pickString(t, 24).toLowerCase()).filter(Boolean).slice(0, 8) : [];
    await db.run(
      `INSERT INTO templates (id, author_id, name, description, category, icon, tags, content, status, plan, installs, rating_sum, rating_count, created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,0,0,0,?)`,
      [id, req.user!.id, name, pickString(req.body?.description, 400), pickString(req.body?.category, 30) || 'general',
        pickString(req.body?.icon, 8) || '📦', JSON.stringify(tags), JSON.stringify({ version: 1, bots: check.bots }),
        'published', req.body?.plan === 'premium' ? 'premium' : 'free', now],
    );
    await audit(db, req.user!.id, 'template.publish', id, { name }, req.ip || '');
    const t = await db.get('SELECT * FROM templates WHERE id = ?', [id]);
    res.status(201).json({ template: publicTemplate(t) });
  });

  app.delete('/api/templates/:id', requireAuth, async (req, res) => {
    const db = await getDb();
    const t = await db.get('SELECT * FROM templates WHERE id = ?', [req.params.id]);
    if (!t) return res.status(404).json({ error: 'not_found' });
    if (t.author_id !== req.user!.id && !(req as any).isAdmin) return res.status(403).json({ error: 'forbidden' });
    await db.run('DELETE FROM template_reviews WHERE template_id = ?', [t.id]);
    await db.run('DELETE FROM template_favorites WHERE template_id = ?', [t.id]);
    await db.run('DELETE FROM templates WHERE id = ?', [t.id]);
    await audit(db, req.user!.id, 'template.delete', t.id, { name: t.name }, req.ip || '');
    res.json({ ok: true });
  });

  app.post('/api/templates/:id/review', requireAuth, async (req, res) => {
    const db = await getDb();
    const t = await db.get('SELECT * FROM templates WHERE id = ?', [req.params.id]);
    if (!t) return res.status(404).json({ error: 'not_found' });
    if (t.author_id === req.user!.id) return res.status(400).json({ error: 'own_template', message: 'You cannot review your own template.' });
    const rating = Math.round(Number(req.body?.rating));
    if (!Number.isFinite(rating) || rating < 1 || rating > 5) return res.status(400).json({ error: 'invalid_rating', message: 'Rating must be between 1 and 5.' });
    const comment = pickString(req.body?.comment, 500);
    const existing = await db.get('SELECT id, rating FROM template_reviews WHERE template_id = ? AND user_id = ?', [t.id, req.user!.id]);
    if (existing) {
      await db.run('UPDATE template_reviews SET rating = ?, comment = ?, created_at = ? WHERE id = ?', [rating, comment, Date.now(), existing.id]);
      await db.run('UPDATE templates SET rating_sum = rating_sum - ? + ? WHERE id = ?', [Number(existing.rating), rating, t.id]);
    } else {
      await db.run('INSERT INTO template_reviews (id, template_id, user_id, rating, comment, created_at) VALUES (?,?,?,?,?,?)',
        [newId(), t.id, req.user!.id, rating, comment, Date.now()]);
      await db.run('UPDATE templates SET rating_sum = rating_sum + ?, rating_count = rating_count + 1 WHERE id = ?', [rating, t.id]);
    }
    const updated = await db.get('SELECT * FROM templates WHERE id = ?', [t.id]);
    res.json({ template: publicTemplate(updated) });
  });

  app.post('/api/templates/:id/favorite', requireAuth, async (req, res) => {
    const db = await getDb();
    const t = await db.get('SELECT id FROM templates WHERE id = ?', [req.params.id]);
    if (!t) return res.status(404).json({ error: 'not_found' });
    const existing = await db.get('SELECT 1 AS x FROM template_favorites WHERE user_id = ? AND template_id = ?', [req.user!.id, t.id]);
    if (existing) {
      await db.run('DELETE FROM template_favorites WHERE user_id = ? AND template_id = ?', [req.user!.id, t.id]);
      return res.json({ favorite: false });
    }
    await db.run('INSERT INTO template_favorites (user_id, template_id, created_at) VALUES (?,?,?)', [req.user!.id, t.id, Date.now()]);
    res.json({ favorite: true });
  });

  app.post('/api/templates/:id/install', requireAuth, async (req, res) => {
    const db = await getDb();
    const t = await db.get('SELECT t.*, u.username AS author_name FROM templates t LEFT JOIN users u ON u.id = t.author_id WHERE t.id = ?', [req.params.id]);
    if (!t) return res.status(404).json({ error: 'not_found' });
    if (t.plan === 'premium') {
      const plan = await gateFeature(req, res, req.user!.id, 'templates.advanced');
      if (!plan) return;
    } else {
      const plan = await gateFeature(req, res, req.user!.id, 'templates.basic');
      if (!plan) return;
    }
    const content = parseJson(t.content, { bots: [] });
    const botsIn: any[] = Array.isArray(content?.bots) ? content.bots : [];
    const plan = await resolvePlan(req.user!.id);
    const usedProjects = Number((await db.get('SELECT COUNT(*) AS n FROM projects WHERE user_id = ?', [req.user!.id]))?.n || 0);
    const usedBots = Number((await db.get('SELECT COUNT(*) AS n FROM bots WHERE user_id = ?', [req.user!.id]))?.n || 0);
    if (!plan.unlimited && usedProjects >= plan.maxProjects) return planLimitError(res, 'projects', usedProjects, plan.maxProjects, 'premium');
    if (!plan.unlimited && usedBots + botsIn.length > plan.maxBots) return planLimitError(res, 'bots', usedBots, plan.maxBots, 'premium');

    const now = Date.now();
    const projectId = newId();
    await db.withTransaction(async (tx) => {
      await tx.run('INSERT INTO projects (id, user_id, name, description, icon, color, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)', [
        projectId, req.user!.id, pickString(req.body?.projectName, 60) || t.name, `Installed from template: ${t.name}`, t.icon || '📦', '#8B5CF6', now, now,
      ]);
      for (const b of botsIn) {
        const botId = newId();
        await tx.run(
          'INSERT INTO bots (id, project_id, user_id, name, presence, status, desired_state, settings, hosting, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
          [botId, projectId, req.user!.id, pickString(b.name, 60) || 'Bot', JSON.stringify(b.presence || { status: 'online', activityType: 'Playing', activityText: 'BOTIVA' }),
            'stopped', 'stopped', JSON.stringify(b.settings || { prefix: '!', language: 'en' }), JSON.stringify(b.hosting || { autoRestart: true, maxRestarts: 5 }), now, now],
        );
        for (const c of Array.isArray(b.commands) ? b.commands.slice(0, 300) : []) {
          await tx.run(
            'INSERT INTO commands (id, bot_id, kind, name, description, type, event_key, aliases, code, options, enabled, cooldown, permissions, category, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
            [newId(), botId, c.kind === 'event' ? 'event' : 'command', pickString(c.name, 64), pickString(c.description, 300), pickString(c.type, 12) || 'prefix',
              c.eventKey || c.event_key || null, JSON.stringify(Array.isArray(c.aliases) ? c.aliases.slice(0, 10) : []), String(c.code || '').slice(0, 100_000),
              JSON.stringify(Array.isArray(c.options) ? c.options.slice(0, 25) : []), c.enabled === false ? 0 : 1, Number(c.cooldown || 0),
              JSON.stringify(Array.isArray(c.permissions) ? c.permissions.slice(0, 20) : []), pickString(c.category, 40) || 'general', now, now],
          );
        }
        for (const v of Array.isArray(b.globalVariables) ? b.globalVariables.slice(0, 200) : []) {
          await tx.run('INSERT INTO variables (id, bot_id, scope, target_key, name, value, kind, updated_at) VALUES (?,?,?,?,?,?,?,?)', [
            newId(), botId, 'global', 'global', pickString(v.name, 64), String(v.value ?? ''), pickString(v.kind, 12) || 'text', now,
          ]);
        }
      }
      await tx.run('UPDATE templates SET installs = installs + 1 WHERE id = ?', [t.id]);
    });

    const inst = await db.get('SELECT 1 AS x FROM usage_counters WHERE user_id = ? AND kind = ? AND day = ?', [req.user!.id, 'template_install', `tpl:${t.id}`]);
    if (!inst) await db.run('INSERT INTO usage_counters (id, user_id, kind, day, count) VALUES (?,?,?,?,1)', [newId(), req.user!.id, 'template_install', `tpl:${t.id}`]);
    await audit(db, req.user!.id, 'template.install', t.id, { projectId }, req.ip || '');
    if (t.author_id && t.author_id !== req.user!.id) {
      await notify(db, t.author_id, 'template_installed', `Your template "${t.name}" was installed`, `by ${req.user!.username || 'a user'}.`, `/marketplace/${t.id}`);
    }
    res.status(201).json({ projectId, botCount: botsIn.length });
  });

  // Export a project in template format (usable to publish it as a template).
  app.get('/api/projects/:id/template-content', requireAuth, async (req, res) => {
    const db = await getDb();
    const project = await db.get('SELECT * FROM projects WHERE id = ? AND user_id = ?', [req.params.id, req.user!.id]);
    if (!project) return res.status(404).json({ error: 'not_found' });
    const bots = await db.all('SELECT * FROM bots WHERE project_id = ?', [project.id]);
    const out = [];
    for (const b of bots) {
      const cmds = await db.all('SELECT * FROM commands WHERE bot_id = ? AND enabled = 1 AND kind = ?', [b.id, 'command']);
      const evs = await db.all('SELECT * FROM commands WHERE bot_id = ? AND enabled = 1 AND kind = ?', [b.id, 'event']);
      const vars = await db.all("SELECT name, value, kind FROM variables WHERE bot_id = ? AND scope = 'global'", [b.id]);
      out.push({
        name: b.name, settings: parseJson(b.settings, {}), presence: parseJson(b.presence, {}), hosting: parseJson(b.hosting, {}),
        commands: [...cmds, ...evs].map((c: any) => ({
          kind: c.kind, name: c.name, description: c.description, type: c.type, eventKey: c.event_key, aliases: parseJson(c.aliases, []),
          code: c.code, options: parseJson(c.options, []), cooldown: c.cooldown, permissions: parseJson(c.permissions, []), category: c.category,
        })),
        globalVariables: vars,
      });
    }
    res.json({ version: 1, bots: out });
  });
}
