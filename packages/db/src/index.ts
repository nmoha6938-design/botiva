// BOTIVA database layer. Uses PostgreSQL when DATABASE_URL is set, otherwise an
// embedded SQLite file (sql.js) so the platform runs anywhere without extra setup.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';

const require_ = createRequire(import.meta.url);

export type Dialect = 'postgres' | 'sqlite';

export interface Db {
  dialect: Dialect;
  all<T = any>(sql: string, params?: any[]): Promise<T[]>;
  get<T = any>(sql: string, params?: any[]): Promise<T | undefined>;
  run(sql: string, params?: any[]): Promise<void>;
  exec(sql: string): Promise<void>;
  withTransaction<T>(fn: (tx: Db) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

export function newId(): string {
  return crypto.randomUUID();
}

function toPg(sql: string): string {
  let i = 0;
  return sql.replace(/\?/g, () => `$${++i}`);
}

function normParams(params: any[] = []): any[] {
  return params.map((p) => (p === undefined ? null : typeof p === 'boolean' ? (p ? 1 : 0) : p));
}

async function createPostgres(url: string): Promise<Db> {
  const { Pool } = require_('pg');
  const pool = new Pool({ connectionString: url, max: 10, ssl: /sslmode=require/.test(url) ? { rejectUnauthorized: false } : undefined });
  pool.on('error', (e: any) => console.error('[db] pool error:', e.message));
  const build = (client: any): Db => ({
    dialect: 'postgres',
    async all(sql, params = []) { const r = await client.query(toPg(sql), normParams(params)); return r.rows as any[]; },
    async get(sql, params = []) { const r = await client.query(toPg(sql), normParams(params)); return r.rows[0]; },
    async run(sql, params = []) { await client.query(toPg(sql), normParams(params)); },
    async exec(sql) { await client.query(sql); },
    async withTransaction(fn) {
      const c = await pool.connect();
      try {
        await c.query('BEGIN');
        const res = await fn(build(c));
        await c.query('COMMIT');
        return res;
      } catch (e) {
        await c.query('ROLLBACK').catch(() => {});
        throw e;
      } finally { c.release(); }
    },
    async close() { await pool.end(); },
  });
  return build(pool);
}

async function createSqlite(file: string): Promise<Db> {
  const initSqlJs = require_('sql.js');
  const wasmPath = path.join(path.dirname(require_.resolve('sql.js/package.json')), 'dist', 'sql-wasm.wasm');
  const SQL = await initSqlJs({ locateFile: () => wasmPath });
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let raw: any = fs.existsSync(file) ? new SQL.Database(fs.readFileSync(file)) : new SQL.Database();

  let chain: Promise<any> = Promise.resolve();
  let saveTimer: any = null;
  const persistNow = () => {
    try { fs.writeFileSync(file, Buffer.from(raw.export())); } catch (e: any) { console.error('[db] sqlite persist failed:', e.message); }
  };
  const schedulePersist = () => { if (saveTimer) return; saveTimer = setTimeout(() => { saveTimer = null; persistNow(); }, 150); };
  const serial = <T>(fn: () => T | Promise<T>): Promise<T> => {
    const next = chain.then(fn, fn);
    chain = next.catch(() => {});
    return next;
  };

  const api: Db = {
    dialect: 'sqlite',
    all<T = any>(sql: string, params: any[] = []): Promise<T[]> {
      return serial(() => {
        const stmt = raw.prepare(sql);
        try {
          stmt.bind(normParams(params));
          const rows: any[] = [];
          while (stmt.step()) rows.push(stmt.getAsObject());
          return rows as T[];
        } finally { stmt.free(); }
      });
    },
    async get<T = any>(sql: string, params: any[] = []) { const rows = await api.all<T>(sql, params); return rows[0]; },
    async run(sql: string, params: any[] = []) {
      return serial(() => { raw.run(sql, normParams(params)); schedulePersist(); });
    },
    async exec(sql: string) {
      return serial(() => { raw.exec(sql); schedulePersist(); });
    },
    async withTransaction(fn) {
      return serial(async () => {
        raw.run('BEGIN');
        try {
          const res = await fn({ ...api, all: (s, p) => api.all(s, p), get: (s, p) => api.get(s, p), run: (s, p) => api.run(s, p), exec: (s) => api.exec(s) });
          raw.run('COMMIT');
          schedulePersist();
          return res;
        } catch (e) {
          try { raw.run('ROLLBACK'); } catch {}
          throw e;
        }
      });
    },
    async close() { await serial(() => {}); if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; } persistNow(); raw.close(); },
  };
  return api;
}

let singleton: Db | null = null;

export async function getDb(): Promise<Db> {
  if (singleton) return singleton;
  const url = process.env.DATABASE_URL;
  if (url && /^postgres(ql)?:\/\//.test(url)) {
    singleton = await createPostgres(url);
  } else {
    const file = process.env.SQLITE_PATH || path.join(process.cwd(), 'data', 'botiva.db');
    singleton = await createSqlite(file);
  }
  return singleton;
}

// All column types below are valid in both PostgreSQL and SQLite.
const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY, discord_id TEXT UNIQUE, username TEXT, global_name TEXT, avatar TEXT, email TEXT,
  banned INTEGER DEFAULT 0, ban_reason TEXT, created_at DOUBLE PRECISION, last_login_at DOUBLE PRECISION
);
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY, user_id TEXT, csrf TEXT, created_at DOUBLE PRECISION, expires_at DOUBLE PRECISION, ip TEXT, user_agent TEXT
);
CREATE TABLE IF NOT EXISTS admins (
  user_id TEXT PRIMARY KEY, permissions TEXT, granted_by TEXT, created_at DOUBLE PRECISION
);
CREATE TABLE IF NOT EXISTS plans (
  id TEXT PRIMARY KEY, name TEXT, name_ar TEXT, description TEXT, tier TEXT, is_system INTEGER DEFAULT 0,
  icon TEXT, color TEXT, features TEXT, max_bots INTEGER DEFAULT 1, max_projects INTEGER DEFAULT 1,
  cpu_limit DOUBLE PRECISION DEFAULT 0.25, ram_mb INTEGER DEFAULT 256, storage_mb INTEGER DEFAULT 64,
  ai_limit INTEGER DEFAULT 5, duration_days INTEGER, unlimited INTEGER DEFAULT 0, fn_tier TEXT DEFAULT 'free',
  event_tier TEXT DEFAULT 'free', created_at DOUBLE PRECISION
);
CREATE TABLE IF NOT EXISTS user_plans (
  id TEXT PRIMARY KEY, user_id TEXT, plan_id TEXT, scope TEXT DEFAULT 'user', target_id TEXT,
  unlimited INTEGER DEFAULT 0, expires_at DOUBLE PRECISION, active INTEGER DEFAULT 1,
  granted_by TEXT, request_id TEXT, created_at DOUBLE PRECISION
);
CREATE TABLE IF NOT EXISTS plan_requests (
  id TEXT PRIMARY KEY, user_id TEXT, plan_id TEXT, project_id TEXT, bot_id TEXT, message TEXT,
  status TEXT DEFAULT 'pending', admin_note TEXT, reviewed_by TEXT, reviewed_at DOUBLE PRECISION,
  resolution TEXT, created_at DOUBLE PRECISION
);
CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY, user_id TEXT, name TEXT, description TEXT, icon TEXT, color TEXT,
  created_at DOUBLE PRECISION, updated_at DOUBLE PRECISION
);
CREATE TABLE IF NOT EXISTS bots (
  id TEXT PRIMARY KEY, project_id TEXT, user_id TEXT, name TEXT, token_enc TEXT, token_hint TEXT,
  discord_bot_id TEXT, client_id TEXT, avatar TEXT, presence TEXT, status TEXT DEFAULT 'stopped',
  desired_state TEXT DEFAULT 'stopped', settings TEXT, hosting TEXT, last_error TEXT,
  created_at DOUBLE PRECISION, updated_at DOUBLE PRECISION, last_started_at DOUBLE PRECISION, restart_count INTEGER DEFAULT 0
);
CREATE TABLE IF NOT EXISTS commands (
  id TEXT PRIMARY KEY, bot_id TEXT, kind TEXT DEFAULT 'command', name TEXT, description TEXT, type TEXT DEFAULT 'prefix',
  event_key TEXT, aliases TEXT, code TEXT, options TEXT, enabled INTEGER DEFAULT 1, cooldown INTEGER DEFAULT 3,
  permissions TEXT, category TEXT, created_at DOUBLE PRECISION, updated_at DOUBLE PRECISION
);
CREATE TABLE IF NOT EXISTS variables (
  id TEXT PRIMARY KEY, bot_id TEXT, scope TEXT, target_key TEXT, name TEXT, value TEXT, kind TEXT DEFAULT 'text',
  updated_at DOUBLE PRECISION, UNIQUE (bot_id, scope, target_key, name)
);
CREATE TABLE IF NOT EXISTS project_files (
  id TEXT PRIMARY KEY, project_id TEXT, path TEXT, content TEXT, created_at DOUBLE PRECISION, updated_at DOUBLE PRECISION
);
CREATE TABLE IF NOT EXISTS deployments (
  id TEXT PRIMARY KEY, bot_id TEXT, action TEXT, status TEXT, message TEXT, created_at DOUBLE PRECISION
);
CREATE TABLE IF NOT EXISTS runtime_logs (
  id TEXT PRIMARY KEY, bot_id TEXT, level TEXT, message TEXT, created_at DOUBLE PRECISION
);
CREATE TABLE IF NOT EXISTS runtime_instances (
  bot_id TEXT PRIMARY KEY, pid INTEGER, status TEXT, started_at DOUBLE PRECISION, heartbeat DOUBLE PRECISION,
  guild_count INTEGER DEFAULT 0, user_count INTEGER DEFAULT 0, ping INTEGER DEFAULT 0, cpu DOUBLE PRECISION DEFAULT 0,
  ram_mb DOUBLE PRECISION DEFAULT 0, uptime_ms DOUBLE PRECISION DEFAULT 0, errors INTEGER DEFAULT 0
);
CREATE TABLE IF NOT EXISTS bot_stats (
  bot_id TEXT, day TEXT, commands INTEGER DEFAULT 0, events INTEGER DEFAULT 0, errors INTEGER DEFAULT 0,
  runtime_ms DOUBLE PRECISION DEFAULT 0, messages INTEGER DEFAULT 0, PRIMARY KEY (bot_id, day)
);
CREATE TABLE IF NOT EXISTS notifications (
  id TEXT PRIMARY KEY, user_id TEXT, kind TEXT, title TEXT, body TEXT, link TEXT, read INTEGER DEFAULT 0, created_at DOUBLE PRECISION
);
CREATE TABLE IF NOT EXISTS templates (
  id TEXT PRIMARY KEY, author_id TEXT, name TEXT, description TEXT, category TEXT, icon TEXT, tags TEXT,
  content TEXT, status TEXT DEFAULT 'published', plan TEXT DEFAULT 'free', installs INTEGER DEFAULT 0,
  rating_sum INTEGER DEFAULT 0, rating_count INTEGER DEFAULT 0, created_at DOUBLE PRECISION
);
CREATE TABLE IF NOT EXISTS template_reviews (
  id TEXT PRIMARY KEY, template_id TEXT, user_id TEXT, rating INTEGER, comment TEXT, created_at DOUBLE PRECISION,
  UNIQUE (template_id, user_id)
);
CREATE TABLE IF NOT EXISTS template_favorites (
  user_id TEXT, template_id TEXT, created_at DOUBLE PRECISION, PRIMARY KEY (user_id, template_id)
);
CREATE TABLE IF NOT EXISTS support_tickets (
  id TEXT PRIMARY KEY, user_id TEXT, subject TEXT, category TEXT, status TEXT DEFAULT 'open', priority TEXT DEFAULT 'normal',
  project_id TEXT, bot_id TEXT, created_at DOUBLE PRECISION, updated_at DOUBLE PRECISION
);
CREATE TABLE IF NOT EXISTS ticket_messages (
  id TEXT PRIMARY KEY, ticket_id TEXT, author_id TEXT, is_admin INTEGER DEFAULT 0, body TEXT, created_at DOUBLE PRECISION
);
CREATE TABLE IF NOT EXISTS audit_logs (
  id TEXT PRIMARY KEY, user_id TEXT, action TEXT, target TEXT, meta TEXT, ip TEXT, created_at DOUBLE PRECISION
);
CREATE TABLE IF NOT EXISTS owner_settings (key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS economy (
  project_id TEXT, user_id TEXT, balance DOUBLE PRECISION DEFAULT 0, last_daily DOUBLE PRECISION DEFAULT 0,
  last_work DOUBLE PRECISION DEFAULT 0, PRIMARY KEY (project_id, user_id)
);
CREATE TABLE IF NOT EXISTS warnings (
  id TEXT PRIMARY KEY, bot_id TEXT, project_id TEXT, target_key TEXT, user_id TEXT, reason TEXT, author_id TEXT, created_at DOUBLE PRECISION
);
CREATE TABLE IF NOT EXISTS usage_counters (
  id TEXT PRIMARY KEY, user_id TEXT, kind TEXT, day TEXT, count INTEGER DEFAULT 0, UNIQUE (user_id, kind, day)
);
CREATE INDEX IF NOT EXISTS idx_bots_user ON bots(user_id);
CREATE INDEX IF NOT EXISTS idx_bots_project ON bots(project_id);
CREATE INDEX IF NOT EXISTS idx_commands_bot ON commands(bot_id);
CREATE INDEX IF NOT EXISTS idx_logs_bot ON runtime_logs(bot_id, created_at);
CREATE INDEX IF NOT EXISTS idx_notifications_user ON notifications(user_id, created_at);
CREATE INDEX IF NOT EXISTS idx_user_plans_user ON user_plans(user_id, active);
CREATE INDEX IF NOT EXISTS idx_plan_requests_status ON plan_requests(status);
`;

export async function ensureSchema(db: Db): Promise<void> {
  await db.exec(SCHEMA);
}

export function dayKey(d = new Date()): string {
  return d.toISOString().slice(0, 10);
}

export async function audit(db: Db, userId: string | null, action: string, target: string, meta: any = null, ip = ''): Promise<void> {
  await db.run('INSERT INTO audit_logs (id, user_id, action, target, meta, ip, created_at) VALUES (?,?,?,?,?,?,?)',
    [newId(), userId, action, target, JSON.stringify(meta), ip, Date.now()]);
}

export async function notify(db: Db, userId: string, kind: string, title: string, body: string, link = ''): Promise<void> {
  await db.run('INSERT INTO notifications (id, user_id, kind, title, body, link, read, created_at) VALUES (?,?,?,?,?,?,0,?)',
    [newId(), userId, kind, title, body, link, Date.now()]);
}

export async function log(botId: string | null, level: string, message: string): Promise<void> {
  try {
    const db = await getDb();
    await db.run('INSERT INTO runtime_logs (id, bot_id, level, message, created_at) VALUES (?,?,?,?,?)',
      [newId(), botId, level, String(message).slice(0, 4000), Date.now()]);
    // Keep the log table bounded.
    await db.run('DELETE FROM runtime_logs WHERE created_at < ?', [Date.now() - 14 * 86400_000]);
  } catch (e: any) { console.error('[log]', e.message); }
}
