import type { Node } from '../../compiler/src/index';
import type { PlanTier } from '../../shared/src/index';

export type FnCategory =
  | 'message' | 'embed' | 'user' | 'server' | 'channel' | 'role' | 'variables'
  | 'conditions' | 'math' | 'text' | 'time' | 'interaction' | 'utility'
  | 'economy' | 'moderation' | 'core';

export interface UserSnapshot {
  id: string;
  username: string;
  globalName?: string | null;
  displayName?: string;
  discriminator?: string;
  bot?: boolean;
  avatarUrl?: string | null;
  bannerUrl?: string | null;
  createdAt?: string | null;
  joinedAt?: string | null;
  status?: string | null;
  roles: RoleSnapshot[];
  permissions: string[];
  highestRoleId?: string | null;
}

export interface RoleSnapshot {
  id: string; name: string; color?: number; position?: number; permissions?: string[];
}

export interface ChannelSnapshot {
  id: string; name?: string; type?: string; topic?: string | null;
  position?: number; nsfw?: boolean; categoryId?: string | null;
}

export interface GuildSnapshot {
  id: string; name: string; iconUrl?: string | null; bannerUrl?: string | null; description?: string | null;
  ownerId: string; memberCount: number; boostCount: number; boostLevel?: number; createdAt?: string | null;
  verificationLevel?: string; vanityUrl?: string | null;
  roles: RoleSnapshot[];
  channels: { id: string; name: string; type: string }[];
}

export interface MessageSnapshot {
  id: string; content: string; authorId: string; channelId: string; authorName?: string;
}

export interface InteractionSnapshot {
  type: string; customId?: string; buttonId?: string; selectedValue?: string; values?: string[];
  modalValues?: Record<string, string>;
}

export interface ButtonSpec { kind: 'button'; style: number; customId: string; label: string; disabled: boolean; url?: string; }
export interface SelectOptionSpec { label: string; value: string; description: string; }
export interface SelectSpec { kind: 'select'; customId: string; placeholder: string; options: SelectOptionSpec[]; }
export interface ModalInputSpec { customId: string; label: string; style: number; required: boolean; }
export interface ModalSpec { kind: 'modal'; customId: string; title: string; inputs: ModalInputSpec[]; }
export type ComponentSpec = ButtonSpec | SelectSpec;
export interface EmbedField { name: string; value: string; inline: boolean; }
export interface EmbedState {
  title?: string; description?: string; color?: string; url?: string; timestamp?: boolean;
  footer?: string; footerIcon?: string; author?: string; authorIcon?: string;
  thumbnail?: string; image?: string; fields: EmbedField[];
}
export interface SentMessage { kind: 'message' | 'reply' | 'edit' | 'dm' | 'interaction' | 'update'; content: string; embed?: EmbedState | null; components?: any[]; ephemeral?: boolean; simulated?: boolean; }

export interface OutputBuffer {
  content: string;
  embed: EmbedState | null;
  components: ComponentSpec[];
  modal: ModalSpec | null;
  ephemeral: boolean;
  nomention: boolean;
  usedReply: boolean;
  deferKind: 'reply' | 'update' | null;
  sent: SentMessage[];
  interactionReplied: boolean;
  interactionDeferred: boolean;
}

export interface DiscordPort {
  sendMessage?(text: string, opts: { embed?: EmbedState | null; components?: ComponentSpec[]; mention: boolean }): Promise<string>;
  replyMessage?(text: string, opts: { embed?: EmbedState | null; components?: ComponentSpec[]; mention: boolean }): Promise<string>;
  editMessage?(messageId: string, text: string): Promise<void>;
  deleteMessage?(messageId: string): Promise<void>;
  clearMessages?(amount: number): Promise<number>;
  channelSendMessage?(channelId: string, text: string, embed?: EmbedState | null): Promise<string>;
  sendDM?(userId: string, text: string, embed?: EmbedState | null): Promise<void>;
  addReactions?(emojis: string[]): Promise<void>;
  removeReaction?(messageId: string, emoji: string): Promise<void>;
  pinMessage?(messageId: string): Promise<void>;
  unpinMessage?(messageId: string): Promise<void>;
  fetchMessage?(messageId: string): Promise<MessageSnapshot | null>;
  fetchUser?(userId: string): Promise<UserSnapshot | null>;
  fetchMember?(userId: string): Promise<UserSnapshot | null>;
  fetchRole?(roleId: string): Promise<RoleSnapshot | null>;
  fetchGuildRoles?(): Promise<RoleSnapshot[]>;
  roleMembers?(roleId: string): Promise<UserSnapshot[]>;
  hasRole?(userId: string, roleId: string): Promise<boolean>;
  addRole?(userId: string, roleId: string): Promise<void>;
  removeRole?(userId: string, roleId: string): Promise<void>;
  createRole?(name: string, color: string): Promise<RoleSnapshot>;
  deleteRole?(roleId: string): Promise<void>;
  ban?(userId: string, reason: string): Promise<void>;
  unban?(userId: string): Promise<void>;
  kick?(userId: string, reason: string): Promise<void>;
  timeout?(userId: string, seconds: number, reason: string): Promise<void>;
  untimeout?(userId: string): Promise<void>;
  lockChannel?(): Promise<void>;
  unlockChannel?(): Promise<void>;
  purge?(amount: number): Promise<number>;
  interactionReply?(text: string, opts: { embed?: EmbedState | null; components?: ComponentSpec[]; ephemeral?: boolean }): Promise<void>;
  interactionUpdate?(text: string, opts: { embed?: EmbedState | null; components?: ComponentSpec[] }): Promise<void>;
  deferReply?(): Promise<void>;
  deferUpdate?(): Promise<void>;
  followUp?(text: string, opts: { embed?: EmbedState | null; ephemeral?: boolean }): Promise<void>;
  editReply?(text: string, opts: { embed?: EmbedState | null; components?: ComponentSpec[] }): Promise<void>;
  deleteReply?(): Promise<void>;
  showModal?(modal: ModalSpec): Promise<void>;
  botInfo?(): { ping: number; uptimeMs: number; guildCount: number; userCount: number; latency: number };
}

export type VarScope = 'local' | 'global' | 'user' | 'server' | 'project';
export type VarKind = 'text' | 'number' | 'json';

export interface EconomyStore {
  get(projectId: string, userId: string): Promise<number>;
  set(projectId: string, userId: string, amount: number): Promise<number>;
  add(projectId: string, userId: string, delta: number): Promise<number>;
  reward(projectId: string, userId: string, amount: number, kind: 'daily' | 'work', cooldownMs: number): Promise<number>;
  leaderboard(projectId: string, limit: number): Promise<{ userId: string; balance: number }[]>;
}

export interface WarnStore {
  add(projectId: string, targetKey: string, userId: string, reason: string, authorId: string): Promise<number>;
  count(projectId: string, targetKey: string, userId: string): Promise<number>;
}

export interface VariableStore {
  getVar(scope: VarScope, key: string, name: string): Promise<string | null>;
  setVar(scope: VarScope, key: string, name: string, value: string, kind?: VarKind): Promise<void>;
  deleteVar(scope: VarScope, key: string, name: string): Promise<void>;
  listVars(scope: VarScope, key: string): Promise<{ name: string; value: string }[]>;
  economy?: EconomyStore;
  warn?: WarnStore;
  addUsage?(kind: string, amount: number): Promise<void>;
}

export interface CustomFunctionDef { name: string; params: string[]; body: Node[]; }

export interface ExecState {
  steps: number;
  loops: number;
  recursion: number;
  deadline: number;
  stopped: boolean;
  returnValue: string | null;
  returned: boolean;
  warnings?: number;
  stack?: string[];
}

export interface ExecCtx {
  event: string;
  commandName?: string;
  prefix?: string;
  args: string[];
  vars: Map<string, string>;
  customFunctions: Map<string, CustomFunctionDef>;
  output: OutputBuffer;
  author: UserSnapshot;
  guild?: GuildSnapshot;
  channel?: ChannelSnapshot;
  message?: MessageSnapshot;
  mentions: UserSnapshot[];
  mentionedRoles: RoleSnapshot[];
  mentionedChannels: ChannelSnapshot[];
  interaction?: InteractionSnapshot;
  port?: DiscordPort;
  store: VariableStore;
  plan: { tier: PlanTier; features: Set<string>; name?: string };
  projectId: string;
  botId?: string;
  limits: { timeoutMs: number; maxSteps: number; maxLoops: number; maxRecursion: number };
  state: ExecState;
  log(level: 'debug' | 'info' | 'warn' | 'error', message: string): void;
  fetchHttp?: (url: string, opts?: { method?: string; body?: string; headers?: Record<string, string> }) => Promise<{ status: number; body: string }>;
  botInfo?: { ping: number; uptimeMs: number; guildCount: number; userCount: number; latency: number };
  botPermissions?: string[];
  random?: () => number;
  userKey?: string;
  serverKey?: string;
  language?: string;
}

export class BvsRuntimeError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

export interface ParamSpec { name: string; type: string; required: boolean; desc: string; }

export interface RegisteredFunction {
  name: string;
  category: FnCategory;
  syntax: string;
  desc: string;
  params: ParamSpec[];
  returns: string;
  requiredPlan: PlanTier;
  permission?: string;
  feature?: string;
  special?: boolean;
  example?: string;
  output?: string;
  errors?: string[];
  related?: string[];
  minArgs: number;
  maxArgs: number;
  impl: (args: string[], ctx: ExecCtx) => string | Promise<string>;
}

export interface FnMeta {
  cat: FnCategory;
  desc: string;
  params?: string[];
  returns?: string;
  plan?: PlanTier;
  permission?: string;
  feature?: string;
  special?: boolean;
  syntax?: string;
  example?: string;
  output?: string;
  errors?: string[];
  related?: string[];
}

// Compact param DSL: "name:type:description" or "name:type?:description" (optional)
export function parseParams(specs: string[] = []): ParamSpec[] {
  return specs.map((s) => {
    const [rawName, rawType = 'text', ...rest] = s.split(':');
    const desc = rest.join(':');
    const optional = rawType.endsWith('?');
    return { name: rawName.trim(), type: rawType.replace(/\?$/, '').trim() || 'text', required: !optional, desc: desc.trim() };
  });
}

export function defineFn(meta: FnMeta, impl: RegisteredFunction['impl']): RegisteredFunction {
  const params = parseParams(meta.params);
  const name = '';
  return { name, category: meta.cat, syntax: meta.syntax ?? '', desc: meta.desc, params, returns: meta.returns ?? 'text', requiredPlan: meta.plan ?? 'free', permission: meta.permission, example: meta.example, output: meta.output, errors: meta.errors, related: meta.related, minArgs: params.filter((p) => p.required).length, maxArgs: params.length, impl };
}

export function buildFn(name: string, meta: FnMeta, impl: RegisteredFunction['impl']): RegisteredFunction {
  const params = parseParams(meta.params);
  const syntax = meta.syntax ?? `$${name}${params.length ? `[${params.map((p) => p.required ? p.name : `${p.name}?`).join(';')}]` : ''}`;
  return {
    name, category: meta.cat, syntax, desc: meta.desc, params, returns: meta.returns ?? 'text',
    requiredPlan: meta.plan ?? 'free', permission: meta.permission, feature: meta.feature, special: meta.special, example: meta.example, output: meta.output,
    errors: meta.errors, related: meta.related,
    minArgs: params.filter((p) => p.required).length, maxArgs: params.length, impl,
  };
}
