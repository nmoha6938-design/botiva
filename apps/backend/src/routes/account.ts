// Account, profile, notifications and support tickets.

import express from 'express';
import { getDb, newId, audit, notify } from '../../../../packages/db/src/index';
import { requireAuth, publicUser } from '../auth';

export function registerAccountRoutes(app: express.Express) {
  // ---------------- Profile / settings ----------------
  app.get('/api/account', requireAuth, async (req, res) => {
    const db = await getDb();
    const user = await db.get('SELECT * FROM users WHERE id = ?', [req.user!.id]);
    const sessions = await db.all('SELECT id, created_at, ip, user_agent FROM sessions WHERE user_id = ? AND expires_at > ? ORDER BY created_at DESC', [req.user!.id, Date.now()]);
    res.json({
      user: publicUser(user),
      sessions: sessions.map((s: any) => ({ id: s.id.slice(0, 8), current: s.id === req.session?.id, createdAt: Number(s.created_at), ip: s.ip, userAgent: s.user_agent })),
    });
  });

  app.patch('/api/account', requireAuth, async (req, res) => {
    const db = await getDb();
    const globalName = String(req.body?.globalName ?? '').trim().slice(0, 48);
    if (globalName.length < 1) return res.status(400).json({ error: 'invalid_name', message: 'Display name is required.' });
    await db.run('UPDATE users SET global_name = ? WHERE id = ?', [globalName, req.user!.id]);
    const user = await db.get('SELECT * FROM users WHERE id = ?', [req.user!.id]);
    await audit(db, req.user!.id, 'account.update', req.user!.id, { globalName }, req.ip || '');
    res.json({ user: publicUser(user) });
  });

  app.post('/api/account/logout-others', requireAuth, async (req, res) => {
    const db = await getDb();
    await db.run('DELETE FROM sessions WHERE user_id = ? AND id <> ?', [req.user!.id, req.session?.id || '']);
    res.json({ ok: true });
  });

  // ---------------- Notifications ----------------
  app.get('/api/notifications', requireAuth, async (req, res) => {
    const db = await getDb();
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 40));
    const items = await db.all('SELECT * FROM notifications WHERE user_id = ? ORDER BY created_at DESC LIMIT ?', [req.user!.id, limit]);
    const unread = await db.get('SELECT COUNT(*) AS c FROM notifications WHERE user_id = ? AND read = 0', [req.user!.id]);
    res.json({
      items: items.map((n: any) => ({ id: n.id, kind: n.kind, title: n.title, body: n.body, link: n.link, read: !!n.read, createdAt: Number(n.created_at) })),
      unread: Number(unread?.c || 0),
    });
  });

  app.post('/api/notifications/:id/read', requireAuth, async (req, res) => {
    const db = await getDb();
    await db.run('UPDATE notifications SET read = 1 WHERE id = ? AND user_id = ?', [req.params.id, req.user!.id]);
    res.json({ ok: true });
  });

  app.post('/api/notifications/read-all', requireAuth, async (req, res) => {
    const db = await getDb();
    await db.run('UPDATE notifications SET read = 1 WHERE user_id = ?', [req.user!.id]);
    res.json({ ok: true });
  });

  // ---------------- Support tickets ----------------
  const CATEGORIES = ['general', 'hosting', 'botiva-script', 'billing', 'bug', 'abuse'];

  app.get('/api/support/tickets', requireAuth, async (req, res) => {
    const db = await getDb();
    const rows = await db.all('SELECT * FROM support_tickets WHERE user_id = ? ORDER BY updated_at DESC', [req.user!.id]);
    const counts = await db.all('SELECT ticket_id, COUNT(*) AS c FROM ticket_messages WHERE ticket_id IN (SELECT id FROM support_tickets WHERE user_id = ?) GROUP BY ticket_id', [req.user!.id]);
    const map = Object.fromEntries(counts.map((c: any) => [c.ticket_id, Number(c.c)]));
    res.json({ tickets: rows.map((t: any) => ({ id: t.id, subject: t.subject, category: t.category, status: t.status, priority: t.priority, projectId: t.project_id, botId: t.bot_id, createdAt: Number(t.created_at), updatedAt: Number(t.updated_at), messages: map[t.id] || 0 })) });
  });

  app.post('/api/support/tickets', requireAuth, async (req, res) => {
    const db = await getDb();
    const subject = String(req.body?.subject || '').trim().slice(0, 140);
    const category = CATEGORIES.includes(req.body?.category) ? req.body.category : 'general';
    const body = String(req.body?.body || '').trim().slice(0, 4000);
    const priority = ['low', 'normal', 'high', 'urgent'].includes(req.body?.priority) ? req.body.priority : 'normal';
    const projectId = req.body?.projectId ? String(req.body.projectId) : null;
    const botId = req.body?.botId ? String(req.body.botId) : null;
    if (subject.length < 3 || body.length < 5) return res.status(400).json({ error: 'invalid_ticket', message: 'Subject and message are required.' });
    if (projectId) {
      const p = await db.get('SELECT id FROM projects WHERE id = ? AND user_id = ?', [projectId, req.user!.id]);
      if (!p) return res.status(404).json({ error: 'not_found' });
    }
    if (botId) {
      const b = await db.get('SELECT id FROM bots WHERE id = ? AND user_id = ?', [botId, req.user!.id]);
      if (!b) return res.status(404).json({ error: 'not_found' });
    }
    const id = newId();
    const now = Date.now();
    await db.run('INSERT INTO support_tickets (id, user_id, subject, category, status, priority, project_id, bot_id, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)',
      [id, req.user!.id, subject, category, 'open', priority, projectId, botId, now, now]);
    await db.run('INSERT INTO ticket_messages (id, ticket_id, author_id, is_admin, body, created_at) VALUES (?,?,?,?,?,?)',
      [newId(), id, req.user!.id, 0, body, now]);
    await audit(db, req.user!.id, 'support.create', id, { category, priority }, req.ip || '');
    res.status(201).json({ ticket: { id, subject, category, status: 'open', priority, createdAt: now, updatedAt: now } });
  });

  app.get('/api/support/tickets/:id', requireAuth, async (req, res) => {
    const db = await getDb();
    const t = await db.get('SELECT * FROM support_tickets WHERE id = ? AND user_id = ?', [req.params.id, req.user!.id]);
    if (!t) return res.status(404).json({ error: 'not_found' });
    const msgs = await db.all('SELECT m.*, u.username, u.global_name, u.avatar FROM ticket_messages m LEFT JOIN users u ON u.id = m.author_id WHERE m.ticket_id = ? ORDER BY m.created_at ASC', [t.id]);
    res.json({
      ticket: { id: t.id, subject: t.subject, category: t.category, status: t.status, priority: t.priority, projectId: t.project_id, botId: t.bot_id, createdAt: Number(t.created_at), updatedAt: Number(t.updated_at) },
      messages: msgs.map((m: any) => ({ id: m.id, body: m.body, isAdmin: !!m.is_admin, author: m.global_name || m.username || 'User', authorId: m.author_id, createdAt: Number(m.created_at) })),
    });
  });

  app.post('/api/support/tickets/:id/messages', requireAuth, async (req, res) => {
    const db = await getDb();
    const t = await db.get('SELECT * FROM support_tickets WHERE id = ? AND user_id = ?', [req.params.id, req.user!.id]);
    if (!t) return res.status(404).json({ error: 'not_found' });
    if (t.status === 'closed') return res.status(400).json({ error: 'ticket_closed', message: 'Reopen the ticket before sending a message.' });
    const body = String(req.body?.body || '').trim().slice(0, 4000);
    if (body.length < 1) return res.status(400).json({ error: 'empty_message' });
    const now = Date.now();
    await db.run('INSERT INTO ticket_messages (id, ticket_id, author_id, is_admin, body, created_at) VALUES (?,?,?,?,?,?)', [newId(), t.id, req.user!.id, 0, body, now]);
    await db.run('UPDATE support_tickets SET updated_at = ?, status = ? WHERE id = ?', [now, 'open', t.id]);
    const owner = await db.get('SELECT id FROM users WHERE discord_id = ?', [(await import('../config')).config.ownerId]);
    if (owner) await notify(db, owner.id, 'support_reply', `New reply on ticket: ${t.subject}`, body.slice(0, 160), '/owner/support');
    res.status(201).json({ ok: true });
  });

  app.post('/api/support/tickets/:id/close', requireAuth, async (req, res) => {
    const db = await getDb();
    const t = await db.get('SELECT * FROM support_tickets WHERE id = ? AND user_id = ?', [req.params.id, req.user!.id]);
    if (!t) return res.status(404).json({ error: 'not_found' });
    await db.run('UPDATE support_tickets SET status = ?, updated_at = ? WHERE id = ?', ['closed', Date.now(), t.id]);
    res.json({ ok: true });
  });

  app.post('/api/support/tickets/:id/reopen', requireAuth, async (req, res) => {
    const db = await getDb();
    const t = await db.get('SELECT * FROM support_tickets WHERE id = ? AND user_id = ?', [req.params.id, req.user!.id]);
    if (!t) return res.status(404).json({ error: 'not_found' });
    await db.run('UPDATE support_tickets SET status = ?, updated_at = ? WHERE id = ?', ['open', Date.now(), t.id]);
    res.json({ ok: true });
  });
}
