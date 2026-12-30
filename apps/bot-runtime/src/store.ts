// Persistent variable / economy / warning store for the bot runtime (backed by the
// BOTIVA database). Local variables live in memory for the duration of an execution.

import { getDb, newId, dayKey } from '../../../packages/db/src/index';
import type { VariableStore, VarScope, EconomyStore, WarnStore } from '../../../packages/function-registry/src/context';

export function createStore(botId: string, projectId: string): VariableStore & { local: Map<string, string> } {
  const local = new Map<string, string>();

  const keyFor = (scope: VarScope, key: string): string => {
    if (scope === 'user') return `${projectId}:${key}`;
    if (scope === 'server') return `${projectId}:${key}`;
    return projectId;
  };

  const store: VariableStore = {
    async getVar(scope, key, name) {
      if (scope === 'local') return local.has(name) ? local.get(name)! : null;
      const db = await getDb();
      const row = await db.get('SELECT value FROM variables WHERE bot_id = ? AND scope = ? AND target_key = ? AND name = ?',
        [botId, scope, keyFor(scope, key), name]);
      return row ? String(row.value) : null;
    },
    async setVar(scope, key, name, value, kind = 'text') {
      if (scope === 'local') { local.set(name, value); return; }
      const db = await getDb();
      await db.run(
        `INSERT INTO variables (id, bot_id, scope, target_key, name, value, kind, updated_at) VALUES (?,?,?,?,?,?,?,?)
         ON CONFLICT(bot_id, scope, target_key, name) DO UPDATE SET value = excluded.value, kind = excluded.kind, updated_at = excluded.updated_at`,
        [newId(), botId, scope, keyFor(scope, key), name, value, kind, Date.now()],
      );
    },
    async deleteVar(scope, key, name) {
      if (scope === 'local') { local.delete(name); return; }
      const db = await getDb();
      await db.run('DELETE FROM variables WHERE bot_id = ? AND scope = ? AND target_key = ? AND name = ?',
        [botId, scope, keyFor(scope, key), name]);
    },
    async listVars(scope, key) {
      const db = await getDb();
      const rows = await db.all('SELECT name, value FROM variables WHERE bot_id = ? AND scope = ? AND target_key = ? ORDER BY name',
        [botId, scope, keyFor(scope, key)]);
      return rows.map((r: any) => ({ name: String(r.name), value: String(r.value) }));
    },
    economy: makeEconomy(projectId),
    warn: makeWarnings(botId, projectId),
    async addUsage(kind, amount) {
      try {
        const db = await getDb();
        await db.run(
          `INSERT INTO bot_stats (bot_id, day, commands, events, errors, runtime_ms, messages) VALUES (?,?,0,0,0,0,0)
           ON CONFLICT(bot_id, day) DO NOTHING`, [botId, dayKey()]);
        const col = kind === 'commands' ? 'commands' : kind === 'events' ? 'events' : kind === 'messages' ? 'messages' : kind === 'errors' ? 'errors' : null;
        if (col) await db.run(`UPDATE bot_stats SET ${col} = ${col} + ? WHERE bot_id = ? AND day = ?`, [amount, botId, dayKey()]);
      } catch { /* never break execution on metrics */ }
    },
  };
  return { ...store, local };
}

function makeEconomy(projectId: string): EconomyStore {
  const read = async (userId: string) => {
    const db = await getDb();
    const row = await db.get('SELECT * FROM economy WHERE project_id = ? AND user_id = ?', [projectId, userId]);
    return row || { project_id: projectId, user_id: userId, balance: 0, last_daily: 0, last_work: 0 };
  };
  const write = async (userId: string, balance: number, last_daily: number, last_work: number) => {
    const db = await getDb();
    await db.run(
      `INSERT INTO economy (project_id, user_id, balance, last_daily, last_work) VALUES (?,?,?,?,?)
       ON CONFLICT(project_id, user_id) DO UPDATE SET balance = excluded.balance, last_daily = excluded.last_daily, last_work = excluded.last_work`,
      [projectId, userId, balance, last_daily, last_work],
    );
  };
  return {
    async get(_p, userId) { const r = await read(userId); return Number(r.balance) || 0; },
    async set(_p, userId, amount) { const r = await read(userId); const v = Math.max(0, amount); await write(userId, v, Number(r.last_daily) || 0, Number(r.last_work) || 0); return v; },
    async add(_p, userId, delta) { const r = await read(userId); const v = Math.max(0, (Number(r.balance) || 0) + delta); await write(userId, v, Number(r.last_daily) || 0, Number(r.last_work) || 0); return v; },
    async reward(_p, userId, amount, kind, cooldownMs) {
      const r = await read(userId);
      const now = Date.now();
      const field = kind === 'daily' ? 'last_daily' : 'last_work';
      const last = Number(r[field]) || 0;
      if (now - last < cooldownMs) {
        const remaining = Math.ceil((cooldownMs - (now - last)) / 1000);
        const err: any = new Error(`Reward not ready yet (${remaining}s remaining).`);
        err.code = 'BVS104';
        throw err;
      }
      const v = (Number(r.balance) || 0) + amount;
      await write(userId, v, kind === 'daily' ? now : Number(r.last_daily) || 0, kind === 'work' ? now : Number(r.last_work) || 0);
      return v;
    },
    async leaderboard(_p, limit) {
      const db = await getDb();
      const rows = await db.all('SELECT user_id, balance FROM economy WHERE project_id = ? ORDER BY balance DESC LIMIT ?', [projectId, Math.max(1, Math.min(50, limit))]);
      return rows.map((r: any) => ({ userId: String(r.user_id), balance: Number(r.balance) || 0 }));
    },
  };
}

function makeWarnings(botId: string, projectId: string): WarnStore {
  return {
    async add(_p, targetKey, userId, reason, authorId) {
      const db = await getDb();
      await db.run('INSERT INTO warnings (id, bot_id, project_id, target_key, user_id, reason, author_id, created_at) VALUES (?,?,?,?,?,?,?,?)',
        [newId(), botId, projectId, targetKey, userId, reason, authorId, Date.now()]);
      const row = await db.get('SELECT COUNT(*) AS c FROM warnings WHERE bot_id = ? AND target_key = ? AND user_id = ?', [botId, targetKey, userId]);
      return Number(row?.c || 0);
    },
    async count(_p, targetKey, userId) {
      const db = await getDb();
      const row = await db.get('SELECT COUNT(*) AS c FROM warnings WHERE bot_id = ? AND target_key = ? AND user_id = ?', [botId, targetKey, userId]);
      return Number(row?.c || 0);
    },
  };
}
