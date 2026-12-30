// Small shared helpers for API routes.

import type express from 'express';
import { getDb, type Db } from '../../../packages/db/src/index';
import { FEATURE_MAP, type PlanTier } from '../../../packages/shared/src/index';
import { resolvePlan, type EffectivePlan } from './plan-engine';

export async function ownedBot(userId: string, botId: string) {
  const db = await getDb();
  const bot = await db.get('SELECT * FROM bots WHERE id = ? AND user_id = ?', [botId, userId]);
  return bot || null;
}

export async function ownedProject(userId: string, projectId: string) {
  const db = await getDb();
  const project = await db.get('SELECT * FROM projects WHERE id = ? AND user_id = ?', [projectId, userId]);
  return project || null;
}

export async function ownedBotWithProject(userId: string, botId: string) {
  const db = await getDb();
  return (await db.get('SELECT b.*, p.name AS project_name FROM bots b LEFT JOIN projects p ON p.id = b.project_id WHERE b.id = ? AND b.user_id = ?', [botId, userId])) || null;
}

/** Feature gate used by API endpoints. Returns true when allowed, otherwise sends the plan payload. */
export async function gateFeature(req: express.Request, res: express.Response, userId: string, featureId: string, target?: { projectId?: string | null; botId?: string | null }): Promise<EffectivePlan | null> {
  const plan = await resolvePlan(userId, target);
  if (plan.features.has(featureId) || (plan.tier !== 'free' && FEATURE_MAP[featureId]?.requiredPlan === 'premium')) return plan;
  const def = FEATURE_MAP[featureId];
  res.status(403).json({
    error: 'plan_required',
    feature: featureId,
    featureName: def?.name || featureId,
    featureNameAr: def?.nameAr || featureId,
    requiredPlan: (def?.requiredPlan || 'premium') as PlanTier,
    currentPlan: plan.tier,
    message: `The feature "${def?.name || featureId}" requires the ${def?.requiredPlan || 'premium'} plan.`,
  });
  return null;
}

export function planLimitError(res: express.Response, limit: string, current: number, max: number, requiredPlan: PlanTier = 'premium') {
  return res.status(403).json({
    error: 'plan_limit',
    limit, current, max, requiredPlan,
    message: `You reached the ${limit} limit of your current plan (${current}/${max}). Upgrade to ${requiredPlan} to increase it.`,
  });
}

export function json(data: any) {
  return data;
}

export function parseJson<T>(text: any, fallback: T): T {
  if (text == null) return fallback;
  if (typeof text === 'object') return text as T;
  try { return JSON.parse(String(text)) as T; } catch { return fallback; }
}

export function asBool(v: any): boolean {
  return v === true || v === 1 || v === '1' || v === 'true';
}

export function pickString(v: any, max: number, fallback = ''): string {
  if (v == null) return fallback;
  return String(v).slice(0, max);
}

/** Removes secrets (bot tokens, keys, cookies) from any text before logging or returning it. */
export function scrub(text: string): string {
  return String(text)
    .replace(/[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{20,}/g, '[redacted-token]')
    .replace(/Bot\s+[A-Za-z0-9._-]{20,}/gi, 'Bot [redacted]')
    .replace(/(api[_-]?key|authorization|secret|password|token)("?\s*[:=]\s*"?)[^"\s,}]+/gi, '$1$2[redacted]');
}
