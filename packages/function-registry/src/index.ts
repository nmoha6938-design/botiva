// Central BOTIVA function registry. The Wiki, the editor autocomplete, the validator
// and the interpreter all read from this single source of truth.

import type { FnCategory, RegisteredFunction } from './context';
import { messageFunctions } from './functions/message';
import { discordFunctions } from './functions/discord';
import { logicFunctions, evalCondition } from './functions/logic';
import { dataFunctions } from './functions/data';
import { interactionFunctions, utilityFunctions } from './functions/interactions';

export interface CategoryMeta {
  id: FnCategory;
  title: string;
  titleAr: string;
  description: string;
  icon: string;
}
export const CATEGORIES: CategoryMeta[] = [
  { id: 'core', title: 'Core', titleAr: 'الأساسيات', description: 'Script structure, arguments, return values and custom functions.', icon: 'Code2' },
  { id: 'message', title: 'Message', titleAr: 'الرسائل', description: 'Send, reply, edit, delete and DM messages.', icon: 'MessageSquare' },
  { id: 'embed', title: 'Embed', titleAr: 'الإمبيد', description: 'Build rich embeds with title, description, fields and media.', icon: 'LayoutPanelTop' },
  { id: 'user', title: 'User', titleAr: 'المستخدم', description: 'Information about users, mentions and avatars.', icon: 'User' },
  { id: 'server', title: 'Server', titleAr: 'السيرفر', description: 'Information about the Discord server.', icon: 'Server' },
  { id: 'channel', title: 'Channel', titleAr: 'القناة', description: 'Information about channels and threads.', icon: 'Hash' },
  { id: 'role', title: 'Role', titleAr: 'الرتب', description: 'Role information and role management.', icon: 'Shield' },
  { id: 'variables', title: 'Variables', titleAr: 'المتغيرات', description: 'Local, global, server, user variables and arrays persisted in the database.', icon: 'Database' },
  { id: 'conditions', title: 'Conditions', titleAr: 'الشروط', description: 'Conditions, permissions checks and guards.', icon: 'GitBranch' },
  { id: 'math', title: 'Math', titleAr: 'الرياضيات', description: 'Arithmetic and numeric helpers.', icon: 'Calculator' },
  { id: 'text', title: 'Text', titleAr: 'النصوص', description: 'String manipulation and searching.', icon: 'Type' },
  { id: 'time', title: 'Time', titleAr: 'الوقت', description: 'Current date, timestamps and formatting.', icon: 'Clock' },
  { id: 'interaction', title: 'Interactions', titleAr: 'التفاعلات', description: 'Buttons, select menus, modals and replies.', icon: 'MousePointerClick' },
  { id: 'utility', title: 'Utility', titleAr: 'أدوات', description: 'Random values, encoding, JSON, HTTP and bot statistics.', icon: 'Wrench' },
  { id: 'economy', title: 'Economy', titleAr: 'الاقتصاد', description: 'Balances, rewards and leaderboards.', icon: 'Coins' },
  { id: 'moderation', title: 'Moderation', titleAr: 'الإشراف', description: 'Ban, kick, timeout, warnings and channel controls.', icon: 'Gavel' },
];

const ALL: RegisteredFunction[] = [
  ...Object.values(messageFunctions()),
  ...discordFunctions(),
  ...logicFunctions(),
  ...dataFunctions(),
  ...interactionFunctions(),
  ...utilityFunctions(),
];

if (ALL.length !== new Set(ALL.map((f) => f.name)).size) {
  throw new Error('Duplicate function names detected in the BOTIVA registry.');
}

export const FUNCTIONS: RegisteredFunction[] = ALL;
export const FUNCTION_MAP: Record<string, RegisteredFunction> = Object.fromEntries(ALL.map((f) => [f.name, f]));
export const KNOWN_FUNCTION_NAMES: Set<string> = new Set(ALL.map((f) => f.name));
export const SIGNATURES: Map<string, { min: number; max: number; name: string; requiredPlan: string }> = new Map(
  ALL.map((f) => [f.name, { min: f.minArgs, max: f.maxArgs, name: f.name, requiredPlan: f.requiredPlan }]),
);

export type WikiFunction = Omit<RegisteredFunction, 'impl'>;

export function wikiFunction(name: string): WikiFunction | null {
  const fn = FUNCTION_MAP[name];
  if (!fn) return null;
  const { impl: _impl, ...rest } = fn;
  return rest;
}

export function wikiAll(): WikiFunction[] {
  return ALL.map(({ impl: _impl, ...rest }) => rest);
}

export function functionsByCategory(): Record<string, WikiFunction[]> {
  const out: Record<string, WikiFunction[]> = {};
  for (const c of CATEGORIES) out[c.id] = [];
  for (const f of wikiAll()) { (out[f.category] ||= []).push(f); }
  return out;
}

export function registryStats() {
  const byCategory: Record<string, number> = {};
  for (const f of ALL) byCategory[f.category] = (byCategory[f.category] ?? 0) + 1;
  return {
    total: ALL.length,
    categories: CATEGORIES.map((c) => ({ ...c, count: byCategory[c.id] ?? 0 })),
    premium: ALL.filter((f) => f.requiredPlan === 'premium').map((f) => f.name),
    special: ALL.filter((f) => f.special).map((f) => f.name),
  };
}

export function searchFunctions(query: string): WikiFunction[] {
  const q = query.trim().toLowerCase();
  if (!q) return wikiAll();
  return wikiAll().filter((f) =>
    f.name.toLowerCase().includes(q) || f.desc.toLowerCase().includes(q) || f.category.includes(q) ||
    f.params.some((p) => p.name.toLowerCase().includes(q) || p.desc.toLowerCase().includes(q)),
  );
}

export { evalCondition };
export type { RegisteredFunction, FnCategory };
export * from './context';
