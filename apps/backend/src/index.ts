// BOTIVA backend entry: one Node server that serves the built React client and the REST API
// on 0.0.0.0:$PORT. Also boots the bot hosting supervisor.

import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { getDb } from '../../../packages/db/src/index';
import { config, envReport } from './config';
import { attachUser, csrfProtection, registerAuthRoutes } from './auth';
import { seedAll } from './seed';
import { initHosting, stopAllManaged, managedCount } from './hosting';
import { registerAccountRoutes } from './routes/account';
import { registerRegistryRoutes } from './routes/registry';
import { registerPlanRoutes } from './routes/plans';
import { registerHostingRoutes } from './routes/hosting';
import { registerBotRoutes } from './routes/bots';
import { registerMarketplaceRoutes } from './routes/marketplace';
import { registerOwnerRoutes } from './routes/owner';
import { registerAiRoutes } from './routes/ai';

const ROOT = process.cwd();
const CLIENT_DIR = fs.existsSync(path.join(ROOT, 'dist', 'client')) ? path.join(ROOT, 'dist', 'client') : path.join(ROOT, 'apps', 'frontend', 'dist');

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);

app.use(express.json({ limit: '2mb' }));
app.use(express.urlencoded({ extended: false, limit: '256kb' }));

// Security headers.
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  if (req.path.startsWith('/api/')) res.setHeader('Cache-Control', 'no-store');
  next();
});

// Lightweight in-memory rate limiter for /api (per IP).
const buckets = new Map<string, { count: number; resetAt: number }>();
app.use('/api', (req, res, next) => {
  const ip = req.ip || 'unknown';
  const now = Date.now();
  let b = buckets.get(ip);
  if (!b || b.resetAt < now) { b = { count: 0, resetAt: now + 60_000 }; buckets.set(ip, b); }
  b.count += 1;
  const limit = req.path.startsWith('/ai/') ? 60 : 600;
  if (b.count > limit) return res.status(429).json({ error: 'rate_limited', message: 'Too many requests. Please slow down.' });
  next();
});
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of buckets) if (v.resetAt < now) buckets.delete(k);
}, 60_000).unref?.();

app.use(attachUser);

// Health check (always open).
app.get('/api/health', async (_req, res) => {
  let db = 'unknown';
  try {
    const d = await getDb();
    await d.get('SELECT 1 AS ok');
    db = 'ok';
  } catch { db = 'error'; }
  res.json({ status: db === 'ok' ? 'ok' : 'degraded', db, version: config.appVersion, uptimeMs: Math.round(process.uptime() * 1000), managedProcesses: managedCount(), env: envReport() });
});

// CSRF protection for all state-changing API requests with a session.
app.use('/api', (req, res, next) => {
  if (req.path.startsWith('/auth/')) return next();
  return csrfProtection(req, res, next);
});

// Maintenance mode: block non-owner/admin state-changing requests while enabled.
app.use('/api', async (req, res, next) => {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  if (req.path.startsWith('/owner/') || req.path === '/auth/logout' || req.path === '/auth/dev-login') return next();
  try {
    const db = await getDb();
    const row = await db.get("SELECT value FROM owner_settings WHERE key = 'maintenance'");
    if (row && String(row.value).includes('true') && !req.isOwner && !req.isAdmin) {
      return res.status(503).json({ error: 'maintenance', message: 'BOTIVA is currently under maintenance. Please try again shortly.' });
    }
  } catch { /* settings table may not exist yet during boot */ }
  next();
});

registerAuthRoutes(app);
registerAccountRoutes(app);
registerRegistryRoutes(app);
registerPlanRoutes(app);
registerHostingRoutes(app);
registerBotRoutes(app);
registerMarketplaceRoutes(app);
registerOwnerRoutes(app);
registerAiRoutes(app);

app.use('/api', (_req, res) => res.status(404).json({ error: 'not_found' }));

// Serve the built frontend.
if (fs.existsSync(CLIENT_DIR)) {
  app.use(express.static(CLIENT_DIR, { index: false, maxAge: '1h', setHeaders: (res, p) => { if (p.endsWith('index.html')) res.setHeader('Cache-Control', 'no-cache'); } }));
  app.use((req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    if (req.path.startsWith('/api/') || req.path.startsWith('/auth/callback')) return next();
    const indexFile = path.join(CLIENT_DIR, 'index.html');
    if (fs.existsSync(indexFile)) return res.sendFile(indexFile);
    next();
  });
} else {
  app.get('/', (_req, res) => res.status(503).type('text/plain').send('BOTIVA is running. The frontend has not been built yet (run `npm run build:client`).'));
}

app.use((err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  console.error('[botiva] unhandled error:', err?.message || err);
  if (res.headersSent) return;
  res.status(500).json({ error: 'server_error', message: 'Something went wrong on our side.' });
});

async function boot() {
  await getDb();
  await seedAll();
  initHosting();
  const server = app.listen(config.port, '0.0.0.0', () => {
    console.log(`[botiva] listening on http://0.0.0.0:${config.port} — env: ${JSON.stringify(envReport())}`);
  });
  const shutdown = async () => {
    console.log('[botiva] shutting down...');
    try { await stopAllManaged(); } catch { /* ignore */ }
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 5000).unref?.();
  };
  process.on('SIGTERM', () => { void shutdown(); });
  process.on('SIGINT', () => { void shutdown(); });
}

boot().catch((e) => {
  console.error('[botiva] failed to boot:', e);
  process.exit(1);
});
