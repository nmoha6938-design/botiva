import {
  BvsRuntimeError, ExecCtx, DiscordPort, EmbedState, GuildSnapshot, RoleSnapshot, UserSnapshot,
  ComponentSpec, SentMessage,
} from './context';

export function requirePort<K extends keyof DiscordPort>(ctx: ExecCtx, method: K): NonNullable<DiscordPort[K]> {
  const fn = ctx.port?.[method];
  if (typeof fn !== 'function') {
    throw new BvsRuntimeError('BVS104', `$${String(method)} requires a live Discord context (no ${String(method)} port available).`);
  }
  return fn as NonNullable<DiscordPort[K]>;
}

export function hasPort<K extends keyof DiscordPort>(ctx: ExecCtx, method: K): boolean {
  return typeof ctx.port?.[method] === 'function';
}

export function requireGuild(ctx: ExecCtx): GuildSnapshot {
  if (!ctx.guild) throw new BvsRuntimeError('BVS104', 'This function requires a server (guild) context.');
  return ctx.guild;
}

export function requireChannel(ctx: ExecCtx) {
  if (!ctx.channel) throw new BvsRuntimeError('BVS104', 'This function requires a channel context.');
  return ctx.channel;
}

export function requireFeature(ctx: ExecCtx, featureId: string): void {
  if (!ctx.plan.features.has(featureId)) {
    throw new BvsRuntimeError('BVS105', `This feature requires a higher plan (${featureId}).`);
  }
}

export function asNumber(v: string, label = 'value'): number {
  if (typeof v === 'string' && v.trim() === '') throw new BvsRuntimeError('BVS104', `Invalid number for ${label}: empty.`);
  const n = Number(String(v).trim());
  if (!Number.isFinite(n)) throw new BvsRuntimeError('BVS104', `Invalid number for ${label}: "${v}".`);
  return n;
}

export function asInt(v: string, label = 'value'): number {
  return Math.trunc(asNumber(v, label));
}

export function ensureEmbed(ctx: ExecCtx): EmbedState {
  if (!ctx.output.embed) ctx.output.embed = { fields: [] };
  return ctx.output.embed;
}

export function colorToHex(input: string): string | undefined {
  const v = input.trim();
  if (!v) return undefined;
  if (/^#?[0-9a-fA-F]{6}$/.test(v)) return (v.startsWith('#') ? v : `#${v}`).toUpperCase();
  if (/^[0-9a-fA-F]{3}$/.test(v)) return `#${v.split('').map((c) => c + c).join('')}`.toUpperCase();
  return undefined;
}

export function resolveRole(ctx: ExecCtx, roleId?: string): RoleSnapshot | null {
  const g = ctx.guild;
  if (!g) return null;
  const id = (roleId ?? '').trim();
  if (!id) {
    if (ctx.author.highestRoleId) return g.roles.find((r) => r.id === ctx.author.highestRoleId) ?? null;
    return null;
  }
  return g.roles.find((r) => r.id === id) ?? null;
}

export async function resolveUser(ctx: ExecCtx, userId?: string): Promise<UserSnapshot | null> {
  const id = (userId ?? '').trim() || ctx.author.id;
  if (id === ctx.author.id) return ctx.author;
  if (hasPort(ctx, 'fetchMember')) return await ctx.port!.fetchMember!(id);
  if (hasPort(ctx, 'fetchUser')) return await ctx.port!.fetchUser!(id);
  return ctx.mentions.find((m) => m.id === id) ?? null;
}

export function pushMessage(ctx: ExecCtx, msg: SentMessage): string {
  ctx.output.sent.push(msg);
  return '';
}

export function joinMentions(users: UserSnapshot[]): string {
  return users.map((u) => `<@${u.id}>`).join(' ');
}

export function mapComponentsToPayload(components: ComponentSpec[]) {
  return components.map((c) => (c.kind === 'button'
    ? { kind: 'button', style: c.style, customId: c.customId, label: c.label, disabled: c.disabled, url: c.url }
    : { kind: 'select', customId: c.customId, placeholder: c.placeholder, options: c.options }));
}

export function resolveVarKey(ctx: ExecCtx, scope: 'global' | 'server' | 'user' | 'project'): string {
  if (scope === 'global') return ctx.projectId;
  if (scope === 'project') return ctx.projectId;
  if (scope === 'server') return ctx.serverKey ?? ctx.guild?.id ?? 'dm';
  return ctx.userKey ?? ctx.author.id;
}

export function nowMs(ctx: ExecCtx): number {
  return ctx.random ? Date.now() : Date.now();
}
