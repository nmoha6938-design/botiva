import express from 'express';
import { getDb, newId, audit } from '../../../packages/db/src/index';
import { config, oauthConfigured, callbackUrl } from './config';
import { randomToken } from './crypto';

export const ADMIN_PERMISSIONS = [
  'users', 'projects', 'bots', 'logs', 'plan_requests', 'templates', 'reports', 'support', 'deployments',
];

const SESSION_COOKIE = 'botiva_session';
const STATE_COOKIE = 'botiva_oauth_state';

function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    try { out[k] = decodeURIComponent(v); } catch { out[k] = v; }
  }
  return out;
}

function setCookie(res: express.Response, name: string, value: string, opts: { maxAge?: number; httpOnly?: boolean } = {}) {
  const parts = [`${name}=${encodeURIComponent(value)}`, 'Path=/', 'SameSite=Lax'];
  if (opts.httpOnly !== false) parts.push('HttpOnly');
  if (opts.maxAge) parts.push(`Max-Age=${Math.floor(opts.maxAge / 1000)}`);
  if (config.isProd) parts.push('Secure');
  res.append('Set-Cookie', parts.join('; '));
}

function clearCookie(res: express.Response, name: string) {
  res.append('Set-Cookie', `${name}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax${config.isProd ? '; Secure' : ''}`);
}

export async function createSession(userId: string, req: express.Request, res: express.Response): Promise<string> {
  const db = await getDb();
  const id = randomToken(32);
  const csrf = randomToken(24);
  const now = Date.now();
  await db.run(
    'INSERT INTO sessions (id, user_id, csrf, created_at, expires_at, ip, user_agent) VALUES (?,?,?,?,?,?,?)',
    [id, userId, csrf, now, now + config.sessionTtlMs, req.ip || '', String(req.headers['user-agent'] || '').slice(0, 250)],
  );
  setCookie(res, SESSION_COOKIE, id, { maxAge: config.sessionTtlMs });
  return csrf;
}

export async function attachUser(req: express.Request, _res: express.Response, next: express.NextFunction) {
  try {
    const cookies = parseCookies(req.headers.cookie);
    const sid = cookies[SESSION_COOKIE];
    if (sid) {
      const db = await getDb();
      const s = await db.get('SELECT * FROM sessions WHERE id = ?', [sid]);
      if (s && Number(s.expires_at) > Date.now()) {
        const u = await db.get('SELECT * FROM users WHERE id = ?', [s.user_id]);
        if (u && !u.banned) {
          req.session = s;
          req.user = u;
          req.isOwner = String(u.discord_id) === String(config.ownerId);
          const admin = await db.get('SELECT * FROM admins WHERE user_id = ?', [u.id]);
          req.isAdmin = req.isOwner || !!admin;
          req.adminPerms = req.isOwner
            ? ['*']
            : admin
              ? (() => { try { return JSON.parse(admin.permissions || '[]'); } catch { return []; } })()
              : [];
        } else if (u && u.banned) {
          req.user = undefined;
          req.bannedUser = u;
        }
      }
    }
  } catch (e: any) {
    console.error('[auth] attachUser error:', e.message);
  }
  next();
}

export function requireAuth(req: express.Request, res: express.Response, next: express.NextFunction) {
  if (!req.user) return res.status(401).json({ error: 'unauthenticated', message: 'Sign in with Discord to continue.' });
  next();
}

export function requireOwner(req: express.Request, res: express.Response, next: express.NextFunction) {
  if (!req.user) return res.status(401).json({ error: 'unauthenticated' });
  if (!req.isOwner) return res.status(403).json({ error: 'forbidden', message: 'Owner access only.' });
  next();
}

export function requireAdmin(permission?: string) {
  return (req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (!req.user) return res.status(401).json({ error: 'unauthenticated' });
    if (!req.isAdmin) return res.status(403).json({ error: 'forbidden', message: 'Admin access only.' });
    if (permission && !req.isOwner && !(req.adminPerms || []).includes(permission)) {
      return res.status(403).json({ error: 'forbidden', message: `Missing admin permission: ${permission}` });
    }
    next();
  };
}

// CSRF protection: every state-changing API request must echo the session CSRF token.
export function csrfProtection(req: express.Request, res: express.Response, next: express.NextFunction) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  if (!req.session) return next(); // login endpoints (state check protects OAuth)
  const token = String(req.headers['x-csrf-token'] || '');
  if (!token || token !== req.session.csrf) {
    return res.status(403).json({ error: 'csrf_mismatch', message: 'Invalid CSRF token.' });
  }
  next();
}

export function publicUser(u: any) {
  return {
    id: u.id,
    discordId: u.discord_id,
    username: u.username,
    globalName: u.global_name,
    avatar: u.avatar ? `https://cdn.discordapp.com/avatars/${u.discord_id}/${u.avatar}.png?size=128` : null,
    email: u.email || null,
    createdAt: Number(u.created_at || 0),
  };
}

export function registerAuthRoutes(app: express.Express) {
  app.get('/api/auth/config', (_req, res) => {
    res.json({
      oauth: oauthConfigured(),
      inviteUrl: config.discordClientId
        ? `https://discord.com/oauth2/authorize?client_id=${config.discordClientId}&scope=bot+applications.commands&permissions=8`
        : null,
      devLogin: config.allowDevLogin,
    });
  });

  app.get('/api/auth/me', async (req, res) => {
    if (!req.user) {
      return res.json({ user: null, csrf: null, isOwner: false, isAdmin: false, adminPerms: [], oauthConfigured: oauthConfigured(), devLogin: config.allowDevLogin, banned: !!req.bannedUser });
    }
    res.json({
      user: publicUser(req.user),
      csrf: req.session?.csrf || null,
      isOwner: !!req.isOwner,
      isAdmin: !!req.isAdmin,
      adminPerms: req.adminPerms || [],
      oauthConfigured: oauthConfigured(),
      devLogin: config.allowDevLogin,
      banned: false,
    });
  });

  app.get('/api/auth/discord', (req, res) => {
    if (!oauthConfigured()) {
      return res.redirect('/login?error=oauth_not_configured');
    }
    const state = randomToken(16);
    setCookie(res, STATE_COOKIE, state, { maxAge: 600_000 });
    const params = new URLSearchParams({
      client_id: config.discordClientId,
      redirect_uri: callbackUrl(),
      response_type: 'code',
      scope: 'identify email',
      state,
      prompt: 'consent',
    });
    res.redirect(`https://discord.com/oauth2/authorize?${params.toString()}`);
  });

  app.get('/auth/callback', async (req, res) => {
    try {
      if (!oauthConfigured()) return res.redirect('/login?error=oauth_not_configured');
      const code = String(req.query.code || '');
      const state = String(req.query.state || '');
      const cookies = parseCookies(req.headers.cookie);
      clearCookie(res, STATE_COOKIE);
      if (!code) return res.redirect('/login?error=access_denied');
      if (!state || state !== cookies[STATE_COOKIE]) return res.redirect('/login?error=invalid_state');

      const tokenRes = await fetch('https://discord.com/api/v10/oauth2/token', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          client_id: config.discordClientId,
          client_secret: config.discordClientSecret,
          grant_type: 'authorization_code',
          code,
          redirect_uri: callbackUrl(),
        }),
      });
      if (!tokenRes.ok) return res.redirect('/login?error=token_exchange_failed');
      const tokenJson: any = await tokenRes.json();
      if (!tokenJson.access_token) return res.redirect('/login?error=token_exchange_failed');

      const meRes = await fetch('https://discord.com/api/v10/users/@me', {
        headers: { authorization: `Bearer ${tokenJson.access_token}` },
      });
      if (!meRes.ok) return res.redirect('/login?error=user_fetch_failed');
      const me: any = await meRes.json();
      if (!me.id) return res.redirect('/login?error=user_fetch_failed');

      const db = await getDb();
      let user = await db.get('SELECT * FROM users WHERE discord_id = ?', [String(me.id)]);
      const now = Date.now();
      const globalName = me.global_name || me.username || '';
      const avatar = me.avatar || null;
      const email = me.email || null;
      if (!user) {
        const id = newId();
        await db.run(
          'INSERT INTO users (id, discord_id, username, global_name, avatar, email, banned, created_at, last_login_at) VALUES (?,?,?,?,?,?,0,?,?)',
          [id, String(me.id), me.username || 'user', globalName, avatar, email, now, now],
        );
        user = await db.get('SELECT * FROM users WHERE id = ?', [id]);
        await audit(db, id, 'user.register', String(me.id), { username: me.username }, req.ip || '');
        await addOwnerNotification(db, 'new_user', `New user: ${me.username}`, `Discord ID ${me.id} joined BOTIVA.`);
      } else {
        if (user.banned) return res.redirect('/login?error=banned');
        await db.run('UPDATE users SET username = ?, global_name = ?, avatar = ?, email = ?, last_login_at = ? WHERE id = ?',
          [me.username || user.username, globalName, avatar, email ?? user.email, now, user.id]);
        user = await db.get('SELECT * FROM users WHERE id = ?', [user.id]);
      }
      await createSession(user.id, req, res);
      await ensureDefaultUserPlan(user.id);
      res.redirect('/dashboard');
    } catch (e: any) {
      console.error('[auth] callback error:', e.message);
      res.redirect('/login?error=oauth_failed');
    }
  });

  // Local-only developer login (disabled in production).
  app.post('/api/auth/dev-login', async (req, res) => {
    if (!config.allowDevLogin) return res.status(404).json({ error: 'not_available' });
    const db = await getDb();
    const discordId = String(req.body?.discordId || config.ownerId);
    const username = String(req.body?.username || (discordId === config.ownerId ? 'BotivaOwner' : 'DevUser'));
    let user = await db.get('SELECT * FROM users WHERE discord_id = ?', [discordId]);
    const now = Date.now();
    if (!user) {
      const id = newId();
      await db.run('INSERT INTO users (id, discord_id, username, global_name, avatar, email, banned, created_at, last_login_at) VALUES (?,?,?,?,?,?,0,?,?)',
        [id, discordId, username, username, null, null, now, now]);
      user = await db.get('SELECT * FROM users WHERE id = ?', [id]);
    }
    if (user.banned) return res.status(403).json({ error: 'banned' });
    const csrf = await createSession(user.id, req, res);
    await ensureDefaultUserPlan(user.id);
    res.json({ user: publicUser(user), csrf });
  });

  app.post('/api/auth/logout', async (req, res) => {
    const cookies = parseCookies(req.headers.cookie);
    const sid = cookies[SESSION_COOKIE];
    if (sid) {
      const db = await getDb();
      await db.run('DELETE FROM sessions WHERE id = ?', [sid]);
    }
    clearCookie(res, SESSION_COOKIE);
    res.json({ ok: true });
  });
}

async function ensureDefaultUserPlan(_userId: string) {
  // The free plan is implicit (resolved in plan-engine); nothing to persist.
}

async function addOwnerNotification(db: any, kind: string, title: string, body: string) {
  const owner = await db.get('SELECT id FROM users WHERE discord_id = ?', [config.ownerId]);
  if (!owner) return;
  await db.run('INSERT INTO notifications (id, user_id, kind, title, body, link, read, created_at) VALUES (?,?,?,?,?,?,0,?)',
    [newId(), owner.id, kind, title, body, '/owner', Date.now()]);
}
