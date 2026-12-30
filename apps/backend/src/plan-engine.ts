// Feature Permission Engine. Every plan check (API, interpreter, runtime, AI) goes
// through resolvePlan(). The free plan is implicit; grants are stored in user_plans.

import { getDb } from '../../../packages/db/src/index';
import {
  FREE_PLAN, PREMIUM_PLAN, FEATURES, FEATURE_MAP, featuresForTier, type PlanTier,
} from '../../../packages/shared/src/index';

export interface EffectivePlan {
  id: string;
  name: string;
  tier: PlanTier;            // 'free' | 'premium' | 'custom'
  features: Set<string>;
  maxBots: number;
  maxProjects: number;
  cpu: number;
  ramMb: number;
  storageMb: number;
  aiLimitPerDay: number;
  unlimited: boolean;
  expiresAt: number | null;
  source: string;
  planId: string | null;
}

function clamp(n: any, fallback: number): number {
  const v = Number(n);
  return Number.isFinite(v) && v > 0 ? v : fallback;
}

export function planRowToEffective(row: any): EffectivePlan {
  const tier: PlanTier = row.tier === 'premium' ? 'premium' : row.tier === 'custom' ? 'custom' : 'free';
  let extra: string[] = [];
  try { extra = JSON.parse(row.features || '[]'); } catch { extra = []; }
  const features = tier === 'free' ? featuresForTier('free', extra) : featuresForTier('premium', extra);
  return {
    id: row.id,
    name: row.name || 'Plan',
    tier,
    features,
    maxBots: Math.max(1, Math.floor(clamp(row.max_bots, tier === 'free' ? 1 : 5))),
    maxProjects: Math.max(1, Math.floor(clamp(row.max_projects, tier === 'free' ? 1 : 5))),
    cpu: clamp(row.cpu_limit, tier === 'free' ? 0.25 : 0.5),
    ramMb: Math.max(64, Math.floor(clamp(row.ram_mb, tier === 'free' ? 256 : 512))),
    storageMb: Math.max(8, Math.floor(clamp(row.storage_mb, tier === 'free' ? 64 : 256))),
    aiLimitPerDay: Math.max(0, Math.floor(Number(row.ai_limit ?? (tier === 'free' ? 5 : 100)) || 0)),
    unlimited: !!Number(row.unlimited),
    expiresAt: row.expires_at ? Number(row.expires_at) : null,
    source: tier === 'free' ? 'free' : 'grant',
    planId: tier === 'free' ? null : row.id,
  };
}

export function freePlan(): EffectivePlan {
  return {
    id: FREE_PLAN.id,
    name: FREE_PLAN.name,
    tier: 'free',
    features: featuresForTier('free'),
    maxBots: FREE_PLAN.maxBots,
    maxProjects: FREE_PLAN.maxProjects,
    cpu: FREE_PLAN.cpu,
    ramMb: FREE_PLAN.ramMb,
    storageMb: FREE_PLAN.storageMb,
    aiLimitPerDay: FREE_PLAN.aiLimitPerDay,
    unlimited: false,
    expiresAt: null,
    source: 'free',
    planId: null,
  };
}

/**
 * Resolves the effective plan of a user, optionally scoped to a project or bot.
 * Grants with scope 'bot'/'project' matching the target are merged with account-level grants.
 */
export async function resolvePlan(userId: string, target?: { projectId?: string | null; botId?: string | null }): Promise<EffectivePlan> {
  const db = await getDb();
  const now = Date.now();
  const rows = await db.all(
    `SELECT up.id AS grant_id, up.scope, up.target_id, up.unlimited, up.expires_at AS grant_expires,
            p.*
       FROM user_plans up JOIN plans p ON p.id = up.plan_id
      WHERE up.user_id = ? AND up.active = 1 AND (up.expires_at IS NULL OR up.expires_at > ?)`,
    [userId, now],
  );

  const matching = rows.filter((r: any) => {
    if (r.scope === 'user') return true;
    if (r.scope === 'project') return !!target?.projectId && r.target_id === target.projectId;
    if (r.scope === 'bot') return !!target?.botId && r.target_id === target.botId;
    return false;
  });

  if (!matching.length) return freePlan();

  const effective: EffectivePlan = {
    ...freePlan(),
    features: new Set(featuresForTier('free')),
  };
  let bestTierRank = 0;
  for (const r of matching) {
    const p = planRowToEffective({ ...r, expires_at: r.grant_expires ?? r.expires_at });
    p.features.forEach((f) => effective.features.add(f));
    effective.maxBots = Math.max(effective.maxBots, p.maxBots);
    effective.maxProjects = Math.max(effective.maxProjects, p.maxProjects);
    effective.cpu = Math.max(effective.cpu, p.cpu);
    effective.ramMb = Math.max(effective.ramMb, p.ramMb);
    effective.storageMb = Math.max(effective.storageMb, p.storageMb);
    effective.aiLimitPerDay = Math.max(effective.aiLimitPerDay, p.aiLimitPerDay);
    const rank = p.tier === 'custom' ? 2 : p.tier === 'premium' ? 1 : 0;
    if (rank > bestTierRank) {
      bestTierRank = rank;
      effective.tier = p.tier;
      effective.id = p.id;
      effective.name = p.name;
      effective.planId = p.planId;
      effective.source = 'grant';
      effective.unlimited = p.unlimited;
      effective.expiresAt = p.expiresAt;
    }
    if (p.unlimited) effective.unlimited = true;
  }
  // Interpreter tier: premium functions are enabled when the plan includes the advanced language features.
  if (effective.features.has('bvs.advanced') || effective.features.has('bvs.custom_functions')) {
    if (effective.tier === 'free') { effective.tier = 'premium'; }
  }
  return effective;
}

export function planAllowsPlan(plan: EffectivePlan, featureId: string): boolean {
  return plan.features.has(featureId);
}

export function featureInfo(featureId: string) {
  const f = FEATURE_MAP[featureId];
  if (!f) return null;
  return { id: f.id, name: f.name, nameAr: f.nameAr, description: f.description, requiredPlan: f.requiredPlan, category: f.category };
}

export function requiredPlanForFeature(featureId: string): 'free' | 'premium' {
  const f = FEATURE_MAP[featureId];
  return f && f.requiredPlan === 'premium' ? 'premium' : 'free';
}

export function interpreterLimits(plan: EffectivePlan) {
  const premium = plan.tier !== 'free';
  return premium
    ? { timeoutMs: 5000, maxSteps: 20000, maxLoops: 2000, maxRecursion: 32 }
    : { timeoutMs: 2000, maxSteps: 3000, maxLoops: 200, maxRecursion: 8 };
}

export async function effectivePlanForBot(bot: any): Promise<EffectivePlan> {
  return resolvePlan(bot.user_id, { projectId: bot.project_id, botId: bot.id });
}

export async function countPlanUsage(userId: string) {
  const db = await getDb();
  const bots = await db.get('SELECT COUNT(*) AS c FROM bots WHERE user_id = ?', [userId]);
  const projects = await db.get('SELECT COUNT(*) AS c FROM projects WHERE user_id = ?', [userId]);
  return { bots: Number(bots?.c || 0), projects: Number(projects?.c || 0) };
}

export function publicPlan(p: EffectivePlan) {
  return {
    id: p.id, name: p.name, tier: p.tier, planId: p.planId,
    maxBots: p.maxBots, maxProjects: p.maxProjects, cpu: p.cpu, ramMb: p.ramMb, storageMb: p.storageMb,
    aiLimitPerDay: p.aiLimitPerDay, unlimited: p.unlimited, expiresAt: p.expiresAt,
    features: Array.from(p.features),
  };
}

export { FEATURES };
