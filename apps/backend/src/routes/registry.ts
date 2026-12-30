// Registry-driven public API: functions, events, wiki, error codes, health.
// The Wiki UI reads everything from here — nothing is hardcoded in the frontend.

import express from 'express';
import { getDb, dayKey } from '../../../../packages/db/src/index';
import { BOTIVA_VERSION, ERROR_CODES } from '../../../../packages/shared/src/index';
import {
  CATEGORIES, FUNCTIONS, FUNCTION_MAP, wikiAll, wikiFunction, functionsByCategory, registryStats, searchFunctions,
} from '../../../../packages/function-registry/src/index';
import { EVENTS, EVENT_MAP, EVENT_BY_KEY, EVENT_CATEGORIES, eventStats, searchEvents } from '../../../../packages/event-registry/src/index';
import { config, oauthConfigured } from '../config';

export function registerRegistryRoutes(app: express.Express) {
  app.get('/api/health', async (_req, res) => {
    try {
      const db = await getDb();
      const row = await db.get('SELECT COUNT(*) AS c FROM users');
      res.json({
        ok: true, version: BOTIVA_VERSION, dialect: db.dialect, users: Number(row?.c || 0),
        time: Date.now(), oauthConfigured: oauthConfigured(), day: dayKey(),
      });
    } catch (e: any) {
      res.status(503).json({ ok: false, error: 'database_unavailable', message: 'Database health check failed.' });
    }
  });

  app.get('/api/registry/functions', (req, res) => {
    const q = String(req.query.q || '').trim();
    const category = String(req.query.category || '').trim();
    let list = q ? searchFunctions(q) : wikiAll();
    if (category && category !== 'all') list = list.filter((f) => f.category === category);
    res.json({
      functions: list,
      categories: CATEGORIES.map((c) => ({ ...c, count: FUNCTIONS.filter((f) => f.category === c.id).length })),
      stats: registryStats(),
    });
  });

  app.get('/api/registry/functions/:name', (req, res) => {
    const name = String(req.params.name).replace(/^\$/, '');
    const fn = wikiFunction(name);
    if (!fn) return res.status(404).json({ error: 'not_found', message: `Unknown function: $${name}` });
    const all = wikiAll();
    const idx = all.findIndex((f) => f.name === fn.name);
    res.json({
      fn,
      prev: idx > 0 ? { name: all[idx - 1].name, label: `$${all[idx - 1].name}` } : null,
      next: idx >= 0 && idx < all.length - 1 ? { name: all[idx + 1].name, label: `$${all[idx + 1].name}` } : null,
    });
  });

  app.get('/api/registry/categories', (_req, res) => {
    res.json({ categories: CATEGORIES.map((c) => ({ ...c, count: FUNCTIONS.filter((f) => f.category === c.id).length })) });
  });

  app.get('/api/registry/events', (req, res) => {
    const q = String(req.query.q || '').trim();
    const category = String(req.query.category || '').trim();
    let list = q ? searchEvents(q) : EVENTS;
    if (category && category !== 'all') list = list.filter((e) => e.category === category);
    res.json({
      events: list,
      categories: EVENT_CATEGORIES,
      stats: eventStats(),
    });
  });

  app.get('/api/registry/events/:name', (req, res) => {
    const key = String(req.params.name);
    const ev = EVENT_MAP[key] || EVENT_BY_KEY[key.toLowerCase()] || EVENTS.find((e) => e.name.toLowerCase() === key.toLowerCase());
    if (!ev) return res.status(404).json({ error: 'not_found', message: `Unknown event: ${key}` });
    const idx = EVENTS.findIndex((e) => e.name === ev.name);
    // Documented functions available in this event's context from the real registry.
    const available = (ev.functions || []).filter((n) => FUNCTION_MAP[n]).map((n) => {
      const f = FUNCTION_MAP[n];
      return { name: f.name, cat: f.category, summary: f.desc, params: f.params, requiredPlan: f.requiredPlan };
    });
    res.json({
      event: ev,
      availableFunctions: available,
      prev: idx > 0 ? EVENTS[idx - 1].name : null,
      next: idx >= 0 && idx < EVENTS.length - 1 ? EVENTS[idx + 1].name : null,
    });
  });

  app.get('/api/registry/errors', (_req, res) => {
    res.json({ codes: ERROR_CODES });
  });

  app.get('/api/registry/meta', (_req, res) => {
    res.json({
      version: BOTIVA_VERSION,
      functions: registryStats(),
      events: eventStats(),
      categories: CATEGORIES,
      eventCategories: EVENT_CATEGORIES,
      grouped: functionsByCategory(),
      inviteUrl: config.discordClientId
        ? `https://discord.com/oauth2/authorize?client_id=${config.discordClientId}&scope=bot+applications.commands&permissions=8`
        : null,
    });
  });

  // Public platform status page data.
  app.get('/api/status', async (_req, res) => {
    const db = await getDb();
    const setting = async (key: string, fallback: string) => {
      const row = await db.get('SELECT value FROM owner_settings WHERE key = ?', [key]);
      return row?.value ?? fallback;
    };
    const maintenance = (await setting('maintenance', '0')) === '1';
    const activeBots = await db.get("SELECT COUNT(*) AS c FROM runtime_instances WHERE heartbeat > ? AND status = 'running'", [Date.now() - 45_000]);
    const totalUsers = await db.get('SELECT COUNT(*) AS c FROM users');
    const totalBots = await db.get('SELECT COUNT(*) AS c FROM bots');
    res.json({
      ok: true,
      version: BOTIVA_VERSION,
      maintenance,
      maintenanceMessage: await setting('maintenance_message', 'BOTIVA is undergoing scheduled maintenance.'),
      stats: {
        users: Number(totalUsers?.c || 0),
        bots: Number(totalBots?.c || 0),
        onlineBots: Number(activeBots?.c || 0),
      },
      registry: { functions: registryStats(), events: eventStats() },
      time: Date.now(),
    });
  });
}
