// Seeds system plans into the database (idempotent, runs at startup).

import { getDb, type Db } from '../../../packages/db/src/index';
import { DEFAULT_PLANS, type PlanDef } from '../../../packages/shared/src/index';

export async function ensureSystemPlans(db: Db) {
  const now = Date.now();
  for (const p of DEFAULT_PLANS as PlanDef[]) {
    const existing = await db.get('SELECT id FROM plans WHERE id = ?', [p.id]);
    const values = [
      p.name, p.name, p.description, p.slug, 1, p.icon, p.color, JSON.stringify(p.features),
      p.maxBots, p.maxProjects, p.cpu, p.ramMb, p.storageMb, p.aiLimitPerDay,
      p.slug === 'premium' ? p.aiLimitPerDay : 5, 0, p.slug === 'premium' ? 'premium' : 'free', p.slug === 'premium' ? 'premium' : 'free',
    ];
    if (!existing) {
      await db.run(
        `INSERT INTO plans (id, name, name_ar, description, tier, is_system, icon, color, features, max_bots, max_projects, cpu_limit, ram_mb, storage_mb, ai_limit, duration_days, unlimited, fn_tier, event_tier, created_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        [p.id, ...values, now],
      );
    }
  }
}

export async function seedAll() {
  const db = await getDb();
  await ensureSystemPlans(db);
}
