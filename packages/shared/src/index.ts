// BOTIVA shared domain model: plans, features, validation helpers, constants.

export const BOTIVA_VERSION = '1.0.0';
export const DEFAULT_OWNER_DISCORD_ID = '1511502940911833239';

export type PlanTier = 'free' | 'premium' | 'custom';
export type PlanScope = 'user' | 'project' | 'bot';
export type CommandType = 'prefix' | 'slash' | 'user' | 'message';
export type BotStatus = 'stopped' | 'starting' | 'running' | 'error';
export type RequestStatus = 'pending' | 'approved' | 'rejected' | 'cancelled';

export interface FeatureDef {
  id: string;
  name: string;
  nameAr: string;
  description: string;
  category: string;
  requiredPlan: PlanTier;
}

// Central feature catalog. Every restriction in BOTIVA (API, interpreter, runtime, UI) resolves through this.
export const FEATURES: FeatureDef[] = [
  { id: 'hosting.basic', name: 'Basic Bot Hosting', nameAr: 'استضافة أساسية', description: 'Run bots on the managed runtime.', category: 'hosting', requiredPlan: 'free' },
  { id: 'bvs.basic', name: 'Basic BotivaScript', nameAr: 'BotivaScript أساسية', description: 'Core language, conditions, variables and message/embed functions.', category: 'language', requiredPlan: 'free' },
  { id: 'commands.basic', name: 'Basic Commands', nameAr: 'أوامر أساسية', description: 'Prefix and slash commands with arguments and cooldowns.', category: 'commands', requiredPlan: 'free' },
  { id: 'events.basic', name: 'Basic Events', nameAr: 'أحداث أساسية', description: 'Message and member events.', category: 'events', requiredPlan: 'free' },
  { id: 'variables.basic', name: 'Basic Variables', nameAr: 'متغيرات أساسية', description: 'Local and global variables.', category: 'variables', requiredPlan: 'free' },
  { id: 'templates.basic', name: 'Basic Templates', nameAr: 'قوالب أساسية', description: 'Use free marketplace templates.', category: 'marketplace', requiredPlan: 'free' },
  { id: 'logs.basic', name: 'Basic Logs', nameAr: 'سجلات أساسية', description: 'Recent runtime and command logs.', category: 'observability', requiredPlan: 'free' },
  { id: 'hosting.advanced', name: 'Advanced Bot Hosting', nameAr: 'استضافة متقدمة', description: 'Priority runtime slots, auto restart and health checks.', category: 'hosting', requiredPlan: 'premium' },
  { id: 'bots.slots.more', name: 'More Bot Slots', nameAr: 'خانات بوتات إضافية', description: 'Create several bots and projects.', category: 'hosting', requiredPlan: 'premium' },
  { id: 'events.advanced', name: 'Advanced Events', nameAr: 'أحداث متقدمة', description: 'Voice, role, channel, interaction and message-update events.', category: 'events', requiredPlan: 'premium' },
  { id: 'bvs.advanced', name: 'Advanced BotivaScript', nameAr: 'BotivaScript متقدمة', description: 'Loops, custom functions, arrays/objects and recursion.', category: 'language', requiredPlan: 'premium' },
  { id: 'bvs.custom_functions', name: 'Custom Functions', nameAr: 'دوال مخصصة', description: 'Define and call reusable $functions.', category: 'language', requiredPlan: 'premium' },
  { id: 'interactions.advanced', name: 'Advanced Interactions', nameAr: 'تفاعلات متقدمة', description: 'Buttons, select menus and modal forms.', category: 'interactions', requiredPlan: 'premium' },
  { id: 'moderation.advanced', name: 'Advanced Moderation', nameAr: 'إدارة متقدمة', description: 'Ban, timeout, warn and channel lock functions.', category: 'moderation', requiredPlan: 'premium' },
  { id: 'economy', name: 'Economy System', nameAr: 'نظام اقتصاد', description: 'Persistent balances, rewards and leaderboards.', category: 'economy', requiredPlan: 'premium' },
  { id: 'http.advanced', name: 'Advanced HTTP', nameAr: 'طلبات HTTP', description: 'Outbound HTTP requests with SSRF protection.', category: 'utility', requiredPlan: 'premium' },
  { id: 'analytics.advanced', name: 'Advanced Analytics', nameAr: 'تحليلات متقدمة', description: 'Time-series metrics and usage charts.', category: 'observability', requiredPlan: 'premium' },
  { id: 'templates.advanced', name: 'Advanced Templates', nameAr: 'قوالب متقدمة', description: 'Publish and import premium templates.', category: 'marketplace', requiredPlan: 'premium' },
  { id: 'ai.builder', name: 'AI Builder', nameAr: 'مُنشئ الذكاء الاصطناعي', description: 'Generate and fix BotivaScript with AI.', category: 'ai', requiredPlan: 'premium' },
  { id: 'support.priority', name: 'Priority Support', nameAr: 'دعم ذو أولوية', description: 'Priority ticket handling.', category: 'support', requiredPlan: 'premium' },
];

export const FEATURE_MAP: Record<string, FeatureDef> = Object.fromEntries(FEATURES.map((f) => [f.id, f]));

export interface PlanDef {
  id: string;
  name: string;
  slug: PlanTier;
  description: string;
  icon: string;
  color: string;
  maxBots: number;
  maxProjects: number;
  cpu: number;
  ramMb: number;
  storageMb: number;
  aiLimitPerDay: number;
  durationDays: number | null; // null = unlimited (or owner-chosen)
  isCustom: boolean;
  features: string[];
}

const freeFeatures = FEATURES.filter((f) => f.requiredPlan === 'free').map((f) => f.id);
const premiumFeatures = FEATURES.filter((f) => f.requiredPlan === 'free' || f.requiredPlan === 'premium').map((f) => f.id);

export const FREE_PLAN: PlanDef = {
  id: 'plan_free', name: 'Free', slug: 'free', description: 'Basic bot hosting and BotivaScript essentials.',
  icon: 'Sparkles', color: '#6366F1', maxBots: 1, maxProjects: 1, cpu: 0.25, ramMb: 256, storageMb: 64,
  aiLimitPerDay: 5, durationDays: null, isCustom: false, features: freeFeatures,
};

export const PREMIUM_PLAN: PlanDef = {
  id: 'plan_premium', name: 'Premium', slug: 'premium', description: 'More bots, advanced functions, interactions, economy and AI.',
  icon: 'Crown', color: '#8B5CF6', maxBots: 5, maxProjects: 5, cpu: 0.5, ramMb: 512, storageMb: 256,
  aiLimitPerDay: 100, durationDays: null, isCustom: false, features: premiumFeatures,
};

export const DEFAULT_PLANS: PlanDef[] = [FREE_PLAN, PREMIUM_PLAN];

export function featuresForTier(tier: PlanTier, extra: string[] = []): Set<string> {
  const base = tier === 'premium' || tier === 'custom' ? premiumFeatures : freeFeatures;
  return new Set([...base, ...extra]);
}

// BVS error codes documented in the wiki.
export const ERROR_CODES: { code: string; title: string; description: string }[] = [
  { code: 'BVS001', title: 'Unclosed function', description: 'A function argument bracket [ was opened but never closed.' },
  { code: 'BVS002', title: 'Unexpected token', description: 'A block terminator ($else, $endif, $endloop...) appeared without its opener.' },
  { code: 'BVS003', title: 'Unclosed block', description: '$if / $loop / $while / $define was not closed with its matching $endif / $endloop / $endwhile / $enddefine.' },
  { code: 'BVS004', title: 'Unknown function', description: 'The function name is not registered in the Function Registry and is not a custom function.' },
  { code: 'BVS005', title: 'Missing argument', description: 'A function received fewer arguments than required.' },
  { code: 'BVS101', title: 'Execution timeout', description: 'The script exceeded the maximum execution time.' },
  { code: 'BVS102', title: 'Loop limit reached', description: 'A loop exceeded the maximum number of iterations.' },
  { code: 'BVS103', title: 'Recursion limit reached', description: 'Custom functions recurse deeper than allowed.' },
  { code: 'BVS104', title: 'Runtime error', description: 'A function failed at runtime (invalid number, missing Discord context, ...).' },
  { code: 'BVS105', title: 'Feature not allowed', description: 'The function requires a higher plan or a permission the context does not have.' },
  { code: 'BVS106', title: 'HTTP blocked', description: 'An outbound HTTP request was blocked by SSRF/domain/port policy.' },
];

export function isSnowflake(v: unknown): boolean {
  return typeof v === 'string' && /^\d{15,22}$/.test(v);
}

export function safeJson<T = any>(text: string | null | undefined, fallback: T): T {
  if (!text) return fallback;
  try { return JSON.parse(text) as T; } catch { return fallback; }
}

export function toJson(v: any): string {
  return JSON.stringify(v ?? null);
}

export function slugify(v: string): string {
  return v.toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'item';
}

export function clampNumber(v: number, min: number, max: number): number {
  return Math.min(Math.max(v, min), max);
}

export function nowIso(): string { return new Date().toISOString(); }

export function daysFromNow(days: number | null): string | null {
  if (days === null || days === undefined) return null;
  return new Date(Date.now() + days * 86400_000).toISOString();
}

export function planAllows(plan: { slug: PlanTier; features: string[] }, featureId: string): boolean {
  return plan.features.includes(featureId);
}
