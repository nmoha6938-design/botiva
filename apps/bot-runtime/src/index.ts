// BOTIVA bot runtime — one independent worker process per hosted bot.
// Spawned by the hosting engine as: `node dist/bot-runtime.js <botId>`.
// Connects to Discord (discord.js v14), registers slash commands, dispatches
// events/commands to BotivaScript scripts through the real interpreter.

import {
  Client, GatewayIntentBits, Partials, Events, ChannelType,
  PermissionFlagsBits, ApplicationCommandType, MessageFlags, type Guild, type GuildMember, type Message,
} from 'discord.js';
import { getDb, ensureSchema, newId } from '../../../packages/db/src/index';
import { decryptToken, redactText } from '../../backend/src/crypto';
import { effectivePlanForBot, interpreterLimits } from '../../backend/src/plan-engine';
import { runScript, emptyContext } from '../../../packages/interpreter/src/index';
import type { ExecCtx, OutputBuffer, UserSnapshot, GuildSnapshot, ChannelSnapshot, MessageSnapshot, InteractionSnapshot } from '../../../packages/function-registry/src/context';
import { createStore } from './store';
import { makePort, embedPayload, componentsPayload, userSnapshot, guildSnapshot, channelSnapshot, messageSnapshot } from './port';
import { safeFetch } from './http';
import { safeJson } from '../../../packages/shared/src/index';

const botId = process.argv[2] || process.env.BOTIVA_BOT_ID || '';
if (!botId) { console.error('[runtime] missing bot id'); process.exit(2); }

const OUT_EMPTY = (): OutputBuffer => ({
  content: '', embed: null, components: [], modal: null, ephemeral: false, nomention: false, usedReply: false,
  deferKind: null, sent: [], interactionReplied: false, interactionDeferred: false,
});

const PERM_BY_NAME: Record<string, bigint> = {
  ADMINISTRATOR: PermissionFlagsBits.Administrator, MANAGE_GUILD: PermissionFlagsBits.ManageGuild,
  MANAGE_CHANNELS: PermissionFlagsBits.ManageChannels, MANAGE_ROLES: PermissionFlagsBits.ManageRoles,
  MANAGE_MESSAGES: PermissionFlagsBits.ManageMessages, MANAGE_MEMBERS: PermissionFlagsBits.ManageMembers,
  KICK_MEMBERS: PermissionFlagsBits.KickMembers, BAN_MEMBERS: PermissionFlagsBits.BanMembers,
  MODERATE_MEMBERS: PermissionFlagsBits.ModerateMembers, MENTION_EVERYONE: PermissionFlagsBits.MentionEveryone,
  MANAGE_WEBHOOKS: PermissionFlagsBits.ManageWebhooks, VIEW_CHANNEL: PermissionFlagsBits.ViewChannel,
  SEND_MESSAGES: PermissionFlagsBits.SendMessages, EMBED_LINKS: PermissionFlagsBits.EmbedLinks,
  ATTACH_FILES: PermissionFlagsBits.AttachFiles, READ_MESSAGE_HISTORY: PermissionFlagsBits.ReadMessageHistory,
  ADD_REACTIONS: PermissionFlagsBits.AddReactions, CREATE_INSTANT_INVITE: PermissionFlagsBits.CreateInstantInvite,
};

let client: Client | null = null;
let bot: any = null;
let projectId = '';
let settings: any = {};
let plan: any = null;
let commands: any[] = [];
let commandsVersion = '';
const cooldowns = new Map<string, number>();
let stopping = false;

function log(level: string, message: string) {
  const line = `[${new Date().toISOString()}] [${level}] ${redactText(message)}`;
  if (level === 'error') console.error(line); else console.log(line);
  const db = getDbRef;
  if (db) db.run('INSERT INTO runtime_logs (id, bot_id, level, message, created_at) VALUES (?,?,?,?,?)', [newId(), botId, level, redactText(message).slice(0, 4000), Date.now()]).catch(() => {});
}
let getDbRef: any = null;

async function loadCommands() {
  const db = await getDb();
  const rows = await db.all('SELECT * FROM commands WHERE bot_id = ? ORDER BY created_at ASC', [botId]);
  commands = rows.map((r: any) => ({ ...r, enabled: !!Number(r.enabled), aliases: safeJson(r.aliases, []), options: safeJson(r.options, []), permissions: safeJson(r.permissions, []) }));
  commandsVersion = String(rows.reduce((m: number, r: any) => Math.max(m, Number(r.updated_at) || 0), 0));
}

async function registerSlashCommands(c: Client) {
  if (!c.application) return;
  try {
    const payload: any[] = [];
    for (const cmd of commands) {
      if (!cmd.enabled || cmd.kind !== 'command') continue;
      if (cmd.type === 'slash') {
        payload.push({
          name: String(cmd.name).toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 32) || 'command',
          description: (cmd.description || 'BOTIVA command').slice(0, 100),
          type: ApplicationCommandType.ChatInput,
          options: (cmd.options || []).slice(0, 25).map((o: any) => ({
            name: String(o.name || 'arg').toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 32) || 'arg',
            description: String(o.description || 'argument').slice(0, 100),
            type: o.type === 'number' || o.type === 10 ? 10 : o.type === 4 || o.type === 'integer' ? 4 : o.type === 'boolean' ? 5 : o.type === 'user' ? 6 : o.type === 'channel' ? 7 : o.type === 'role' ? 8 : 3,
            required: !!o.required,
          })),
        });
      } else if (cmd.type === 'user') {
        payload.push({ name: String(cmd.name).toLowerCase().slice(0, 32), type: ApplicationCommandType.User });
      } else if (cmd.type === 'message') {
        payload.push({ name: String(cmd.name).slice(0, 32), type: ApplicationCommandType.Message });
      }
    }
    await c.application.commands.set(payload);
    await updateInstance({ slash_commands: payload.length });
    if (payload.length) log('info', `Registered ${payload.length} slash command(s) with Discord.`);
  } catch (e: any) {
    log('error', `Slash command registration failed: ${e?.message || e}`);
    await updateInstance({ last_error: redactText(String(e?.message || e)).slice(0, 500) });
  }
}

async function updateInstance(fields: Record<string, any>) {
  const db = await getDb();
  const sets = Object.keys(fields).map((k) => `${k} = ?`).join(', ');
  await db.run(`UPDATE runtime_instances SET ${sets}, heartbeat_at = ? WHERE bot_id = ?`, [...Object.values(fields), Date.now(), botId]);
  if ('status' in fields) await db.run('UPDATE bots SET status = ?, updated_at = ? WHERE id = ?', [fields.status, Date.now(), botId]);
}

// ---------------------------------------------------------------------------
// Context builders
// ---------------------------------------------------------------------------
function authorSnap(member: GuildMember | null, user: any): UserSnapshot {
  const snap = userSnapshot(member ?? user);
  if (member) snap.permissions = (member.permissions as any)?.toArray?.() ?? [];
  return snap;
}

async function makeCtx(opts: {
  event: string; commandName?: string; args?: string[]; guild?: Guild | null; channel?: any;
  member?: GuildMember | null; user?: any; message?: Message | null; interaction?: any;
  mentions?: UserSnapshot[]; mentionedRoles?: any[]; mentionedChannels?: any[]; port?: any; prefix?: string;
}): Promise<ExecCtx> {
  const g: Guild | null = opts.guild ?? null;
  const me: GuildMember | null = g ? g.members.me ?? null : null;
  const author = authorSnap(opts.member ?? null, opts.user ?? opts.interaction?.user ?? { id: '0', username: 'Unknown' });
  const store = createStore(botId, projectId);
  const info = () => ({
    ping: client?.ws.ping ?? 0, uptimeMs: client ? Math.round((client as any).uptime || 0) : 0,
    guildCount: client?.guilds.cache.size ?? 0, userCount: client?.guilds.cache.reduce((a, g2) => a + (g2.memberCount || 0), 0) ?? 0,
    latency: client?.ws.ping ?? 0,
  });
  const port = opts.port ?? makePort({ client: client!, message: opts.message || null, interaction: opts.interaction || null, botInfo: info });
  const ctx = emptyContext({
    event: opts.event, commandName: opts.commandName, prefix: opts.prefix, args: opts.args ?? [],
    author, guild: g ? guildSnapshot(g) : undefined,
    channel: opts.channel ? channelSnapshot(opts.channel) : undefined,
    message: opts.message ? messageSnapshot(opts.message) : undefined,
    mentions: opts.mentions ?? [], mentionedRoles: opts.mentionedRoles ?? [], mentionedChannels: opts.mentionedChannels ?? [],
    interaction: opts.interaction ? interactionSnapshot(opts.interaction) : undefined,
    port, store, projectId, botId,
    plan: { tier: plan?.tier === 'free' ? 'free' : 'premium', features: plan?.features ?? new Set(), name: plan?.name },
    limits: interpreterLimits(plan), log: (lvl, msg) => log(lvl === 'debug' ? 'debug' : lvl, `[${opts.event}${opts.commandName ? ':' + opts.commandName : ''}] ${msg}`),
    fetchHttp: (url, o) => safeFetch(url, o), botInfo: info(),
    botPermissions: me ? (me.permissions as any).toArray() : [],
    random: Math.random, userKey: author.id, serverKey: g?.id ?? 'dm', language: settings.language || 'en',
    output: OUT_EMPTY(),
  } as any) as ExecCtx;
  return ctx;
}

function interactionSnapshot(i: any): InteractionSnapshot {
  const s: any = { type: i.isChatInputCommand?.() ? 'slash' : i.isButton?.() ? 'button' : i.isAnySelectMenu?.() ? 'select' : i.isModalSubmit?.() ? 'modal' : 'other', customId: i.customId ?? i.commandName ?? '', values: [], fields: {}, user: authorSnap(i.member ?? null, i.user), messageId: i.message?.id ?? null, channelId: i.channelId ?? null, guildId: i.guildId ?? null };
  if (i.isAnySelectMenu?.()) s.values = i.values || [];
  if (i.isModalSubmit?.()) { try { s.fields = Object.fromEntries(i.fields.fields.map((f: any) => [f.customId, f.value])); } catch { /* ignore */ } }
  return s as InteractionSnapshot;
}

// ---------------------------------------------------------------------------
// Script execution
// ---------------------------------------------------------------------------
async function runScriptSafe(code: string, ctx: ExecCtx, meta: { kind: 'command' | 'event'; name: string }) {
  const res = await runScript(code, ctx);
  const db = await getDb();
  if (res.ok) {
    await store8('commands', meta.kind === 'command' ? 1 : 0, meta.kind === 'event' ? 1 : 0, 0, res.durationMs);
    if (res.output.sent.length || res.output.content) await store8('messages', 0, 0, 0, 0, res.output.sent.length || 1);
    if (res.logs.length) log('info', `$${meta.name} ok (${res.steps} steps, ${res.durationMs}ms)`);
    return res;
  }
  const err = res.error!;
  await store8('errors', 0, 0, 1, res.durationMs);
  log('error', `$${meta.name} failed: ${err.code} ${err.message}${err.line ? ` (line ${err.line})` : ''}`);
  await db.run('UPDATE bots SET last_error = ?, updated_at = ? WHERE id = ?', [redactText(`${err.code}: ${err.message}`.slice(0, 500)), Date.now(), botId]).catch(() => {});
  await updateInstance({ last_error: redactText(`${err.code}: ${err.message}`.slice(0, 500)), errors: Number(((await db.get('SELECT errors FROM runtime_instances WHERE bot_id = ?', [botId]))?.errors) || 0) + 1 }).catch(() => {});
  return res;
}

async function store8(kind: string, commandsInc: number, eventsInc: number, errorsInc: number, runtimeMs: number, messagesInc = 0) {
  try {
    const db = await getDb();
    const day = new Date().toISOString().slice(0, 10);
    await db.run('INSERT INTO bot_stats (bot_id, day, commands, events, errors, runtime_ms, messages) VALUES (?,?,0,0,0,0,0) ON CONFLICT(bot_id, day) DO NOTHING', [botId, day]);
    await db.run('UPDATE bot_stats SET commands = commands + ?, events = events + ?, errors = errors + ?, runtime_ms = runtime_ms + ?, messages = messages + ? WHERE bot_id = ? AND day = ?',
      [commandsInc, eventsInc, errorsInc, Math.round(runtimeMs || 0), messagesInc, botId, day]);
  } catch { /* metrics are best-effort */ }
}

function hasCommandPermission(member: GuildMember | null, cmd: any): boolean {
  const perms: string[] = cmd.permissions || [];
  if (!perms.length) return true;
  if (!member) return false;
  const mp = member.permissions as any;
  if (mp?.has?.(PermissionFlagsBits.Administrator)) return true;
  for (const p of perms) { const bit = PERM_BY_NAME[String(p).toUpperCase()]; if (bit && mp?.has?.(bit)) return true; }
  return false;
}

function cooldownOk(cmd: any, userId: string): boolean {
  const sec = Number(cmd.cooldown || 0);
  if (sec <= 0) return true;
  const key = `${cmd.id}:${userId}`;
  const until = cooldowns.get(key) || 0;
  if (Date.now() < until) return false;
  cooldowns.set(key, Date.now() + sec * 1000);
  return true;
}

function parseArgs(text: string): string[] {
  const out: string[] = []; const re = /"([^"]*)"|(\S+)/g; let m: RegExpExecArray | null;
  while ((m = re.exec(text))) out.push(m[1] ?? m[2]);
  return out;
}

async function handleMessage(message: Message) {
  if (!message || message.author?.bot || !message.guild) return;
  const member = message.member as GuildMember | null;
  const content = message.content || '';
  const prefix = String(settings.prefix || '!');
  if (content.startsWith(prefix)) {
    const rest = content.slice(prefix.length).trim();
    const name = rest.split(/\s+/)[0]?.toLowerCase() || '';
    const cmd = commands.find((c) => c.kind === 'command' && c.enabled && (c.type === 'prefix' || c.type === 'custom') && (String(c.name).toLowerCase() === name || (c.aliases || []).map((a: string) => String(a).toLowerCase()).includes(name)));
    if (cmd) {
      if (!hasCommandPermission(member, cmd)) { await message.reply({ content: 'You do not have permission to use this command.', allowedMentions: { parse: [] } }).catch(() => {}); return; }
      if (!cooldownOk(cmd, message.author.id)) return;
      const args = parseArgs(rest.slice(name.length).trim());
      const { ctx } = messageCtx(message, member);
      ctx.event = 'messageCreate'; ctx.commandName = cmd.name; ctx.prefix = prefix; ctx.args = args;
      await runScriptSafe(cmd.code || '', ctx, { kind: 'command', name: cmd.name });
    }
  }
  // Respond to custom "contains"/exact triggers of type custom when they match full content.
  for (const cmd of commands) {
    if (cmd.kind === 'command' && cmd.enabled && cmd.type === 'custom' && cmd.name && content.toLowerCase() === String(cmd.name).toLowerCase() && !content.startsWith(prefix)) {
      if (!hasCommandPermission(member, cmd)) continue;
      const { ctx } = messageCtx(message, member);
      ctx.event = 'messageCreate'; ctx.commandName = cmd.name; ctx.prefix = prefix;
      await runScriptSafe(cmd.code || '', ctx, { kind: 'command', name: cmd.name });
    }
  }
  // OnMessage event scripts.
  await runEventScripts('messageCreate', message, member, { args: content.trim() ? content.trim().split(/\s+/) : [] });
}

function messageCtx(message: Message, member: GuildMember | null) {
  const guild = message.guild as Guild;
  const mentionedUsers = message.mentions?.users ? [...message.mentions.users.values()].slice(0, 25) : [];
  const mentions = mentionedUsers.map((u) => {
    const m = guild.members.cache.get(u.id) ?? null;
    const s = userSnapshot(m ?? u);
    if (m) s.permissions = (m.permissions as any).toArray();
    return s;
  });
  const mentionedRoles = message.mentions?.roles ? [...message.mentions.roles.values()].slice(0, 25).map((r: any) => ({ id: r.id, name: r.name, color: r.color ? `#${r.color.toString(16).padStart(6, '0')}` : '#99aab5', position: r.position, members: r.members?.size ?? 0, mentionable: r.mentionable, permissions: [] })) : [];
  const mentionedChannels = message.mentions?.channels ? [...message.mentions.channels.values()].slice(0, 25).map((c: any) => channelSnapshot(c)) : [];
  const port = makePort({ client: client!, message, botInfo: () => ({ ping: client?.ws.ping ?? 0, uptimeMs: Math.round((client as any)?.uptime || 0), guildCount: client?.guilds.cache.size ?? 0, userCount: 0, latency: client?.ws.ping ?? 0 }) });
  const ctxPromise = makeCtx({ event: 'messageCreate', guild, channel: message.channel, member, user: message.author, message, mentions, mentionedRoles, mentionedChannels, port, prefix: String(settings.prefix || '!') });
  return { ctxPromise, ctx: null as any as ExecCtx };
}

// Synchronous context builder variant for messages (avoids extra await allocation).
async function buildMessageExecCtx(message: Message, member: GuildMember | null, event = 'messageCreate'): Promise<ExecCtx> {
  const guild = message.guild as Guild;
  const mentionedUsers = message.mentions?.users ? [...message.mentions.users.values()].slice(0, 25) : [];
  const mentions = mentionedUsers.map((u) => { const m = guild.members.cache.get(u.id) ?? null; const s = userSnapshot(m ?? u); if (m) s.permissions = (m.permissions as any).toArray(); return s; });
  const mentionedRoles = message.mentions?.roles ? [...message.mentions.roles.values()].slice(0, 25).map((r: any) => ({ id: r.id, name: r.name, color: r.color ? `#${r.color.toString(16).padStart(6, '0')}` : '#99aab5', position: r.position, members: r.members?.size ?? 0, mentionable: r.mentionable, permissions: [] })) : [];
  const mentionedChannels = message.mentions?.channels ? [...message.mentions.channels.values()].slice(0, 25).map((c: any) => channelSnapshot(c)) : [];
  const port = makePort({ client: client!, message, botInfo: () => ({ ping: client!.ws.ping, uptimeMs: Math.round((client as any).uptime || 0), guildCount: client!.guilds.cache.size, userCount: 0, latency: client!.ws.ping }) });
  const store = createStore(botId, projectId);
  const author = authorSnap(member, message.author); author.permissions = (member?.permissions as any)?.toArray?.() ?? [];
  const me = guild.members.me;
  return emptyContext({
    event, args: [], author, guild: guildSnapshot(guild), channel: channelSnapshot(message.channel), message: messageSnapshot(message),
    mentions, mentionedRoles, mentionedChannels, port, store, projectId, botId,
    plan: { tier: plan?.tier === 'free' ? 'free' : 'premium', features: plan?.features ?? new Set(), name: plan?.name },
    limits: interpreterLimits(plan),
    log: (lvl, msg) => log(lvl, `[${event}${lvl === 'error' ? ' ERROR' : ''}] ${msg}`),
    fetchHttp: (url, o) => safeFetch(url, o),
    botInfo: { ping: client!.ws.ping, uptimeMs: Math.round((client as any).uptime || 0), guildCount: client!.guilds.cache.size, userCount: guild!.memberCount || 0, latency: client!.ws.ping },
    botPermissions: me ? (me.permissions as any).toArray() : [],
    random: Math.random, userKey: message.author.id, serverKey: guild.id, language: settings.language || 'en',
    output: OUT_EMPTY(),
  } as any) as ExecCtx;
}

async function runEventScripts(eventKey: string, message: Message | null, member: GuildMember | null, extra: Partial<ExecCtx> & { baseCtx?: ExecCtx } = {}) {
  const scripts = commands.filter((c) => c.kind === 'event' && c.enabled && c.event_key === eventKey);
  if (!scripts.length) return false;
  for (const s of scripts) {
    const base = extra.baseCtx ?? (message ? await buildMessageExecCtx(message, member, eventKey) : null);
    if (!base) continue;
    const ctx = base;
    Object.assign(ctx, extra, { baseCtx: undefined, output: OUT_EMPTY(), args: extra.args ?? ctx.args ?? [] });
    await runScriptSafe(s.code || '', ctx, { kind: 'event', name: s.name || eventKey });
  }
  return true;
}

// ---------------------------------------------------------------------------
// Interaction handling
// ---------------------------------------------------------------------------
async function handleInteraction(interaction: any) {
  try {
    const guild: Guild | null = interaction.guild ?? null;
    const member = interaction.member as GuildMember | null;
    const channel = interaction.channel;
    const port = makePort({ client: client!, interaction, botInfo: () => ({ ping: client!.ws.ping, uptimeMs: Math.round((client as any).uptime || 0), guildCount: client!.guilds.cache.size, userCount: 0, latency: client!.ws.ping }) });
    const ctx = await makeCtx({ event: 'interactionCreate', guild, channel, member, user: interaction.user, interaction, port, args: [] });
    ctx.event = 'interactionCreate';

    const runCmd = async (cmd: any, eventKey: string, args: string[] = []) => {
      if (!hasCommandPermission(member, cmd)) {
        await port.interactionReply?.('You do not have permission to use this command.', { ephemeral: true });
        return;
      }
      ctx.args = args; ctx.commandName = cmd.name; ctx.event = eventKey;
      ctx.interaction = interactionSnapshot(interaction);
      await runScriptSafe(cmd.code || '', ctx, { kind: 'command', name: cmd.name });
    };

    if (interaction.isChatInputCommand?.()) {
      const cmd = commands.find((c) => c.kind === 'command' && c.enabled && c.type === 'slash' && String(c.name).toLowerCase() === String(interaction.commandName).toLowerCase());
      if (cmd) {
        let args: string[] = [];
        try { args = (cmd.options || []).map((o: any) => { const v = interaction.options.get(o.name); return v?.value !== undefined ? String(v.value) : v?.user?.id ?? v?.channel?.id ?? v?.role?.id ?? ''; }); } catch { /* no options */ }
        await runCmd(cmd, 'interactionCreate', args);
      }
      const ran = await runGenericInteractionEvents(eventKeyFromInteraction(interaction), interaction, member, ctx, port);
      if (!cmd && !ran) await port.interactionReply?.('This command is not configured anymore.', { ephemeral: true });
      return;
    }

    if (interaction.isButton?.() || interaction.isAnySelectMenu?.() || interaction.isModalSubmit?.()) {
      const customId: string = interaction.customId || '';
      const typeKey = interaction.isButton?.() ? 'button' : interaction.isAnySelectMenu?.() ? 'select' : 'modal';
      const eventKey = typeKey === 'button' ? 'buttonClick' : typeKey === 'select' ? 'selectMenu' : 'modalSubmit';
      const exact = commands.find((c) => c.kind === 'command' && c.enabled && c.type === typeKey && (String(c.name) === customId || (c.aliases || []).includes(customId)));
      if (exact) { await runCmd(exact, eventKey, interaction.isAnySelectMenu?.() ? interaction.values || [] : []); return; }
      await runGenericInteractionEvents(eventKey, interaction, member, ctx, port);
      return;
    }

    if (interaction.isUserContextMenuCommand?.() || interaction.isMessageContextMenuCommand?.()) {
      const typeKey = interaction.isUserContextMenuCommand?.() ? 'user' : 'message';
      const cmd = commands.find((c) => c.kind === 'command' && c.enabled && c.type === typeKey && String(c.name).toLowerCase() === String(interaction.commandName).toLowerCase());
      if (cmd) await runCmd(cmd, 'interactionCreate', [interaction.targetId || '']);
      return;
    }
  } catch (e: any) {
    log('error', `Interaction handler error: ${e?.message || e}`);
  }
}

function eventKeyFromInteraction(i: any): string {
  if (i.isButton?.()) return 'buttonClick';
  if (i.isAnySelectMenu?.()) return 'selectMenu';
  if (i.isModalSubmit?.()) return 'modalSubmit';
  return 'interactionCreate';
}

async function runGenericInteractionEvents(eventKey: string, interaction: any, member: GuildMember | null, baseCtx: ExecCtx, port: any): Promise<boolean> {
  const scripts = commands.filter((c) => c.kind === 'event' && c.enabled && (c.event_key === eventKey || (eventKey !== 'interactionCreate' && c.event_key === 'interactionCreate' && !commands.some((x) => x.kind === 'event' && x.enabled && x.event_key === eventKey))));
  if (!scripts.length) return false;
  for (const s of scripts) {
    const ctx = baseCtx;
    ctx.output = OUT_EMPTY();
    ctx.event = s.event_key;
    ctx.commandName = undefined;
    ctx.interaction = interactionSnapshot(interaction);
    await runScriptSafe(s.code || '', ctx, { kind: 'event', name: s.name || s.event_key });
  }
  if (!interaction.replied && !interaction.deferred) await interaction.deferUpdate?.().catch(() => {}) ?? interaction.deferReply?.({ ephemeral: true }).catch(() => {});
  return true;
}

// ---------------------------------------------------------------------------
// Other gateway events
// ---------------------------------------------------------------------------
function wireEvents(c: Client) {
  c.on(Events.MessageCreate, (m) => { handleMessage(m).catch((e) => log('error', `messageCreate: ${e?.message || e}`)); });

  c.on(Events.InteractionCreate, (i) => { handleInteraction(i).catch((e) => log('error', `interactionCreate: ${e?.message || e}`)); });

  c.on(Events.MessageDelete, (m) => void handleMessageLike('messageDelete', m).catch((e) => log('error', `messageDelete: ${e?.message || e}`)));
  c.on(Events.MessageUpdate, (oldM, newM) => {
    if ((oldM as any)?.content === (newM as any)?.content) return;
    void handleMessageLike('messageUpdate', (newM as any)?.partial ? oldM : newM).catch((e) => log('error', `messageUpdate: ${e?.message || e}`));
  });
  c.on(Events.MessageReactionAdd, async (reaction, user) => {
    if (user.bot) return;
    const msg = reaction.message;
    const guild = msg.guild; if (!guild) return;
    const member = guild.members.cache.get(user.id) ?? await guild.members.fetch(user.id).catch(() => null);
    if (!member) return;
    const ctx = await buildMessageExecCtx(msg as Message, member, 'messageReactionAdd');
    ctx.args = [reaction.emoji?.name || reaction.emoji?.toString() || ''];
    await runEventScripts('messageReactionAdd', msg as Message, member, { baseCtx: ctx, args: ctx.args });
  });
  c.on(Events.MessageReactionRemove, async (reaction, user) => {
    if (user.bot) return;
    const msg = reaction.message; const guild = msg.guild; if (!guild) return;
    const member = guild.members.cache.get(user.id) ?? await guild.members.fetch(user.id).catch(() => null);
    if (!member) return;
    const ctx = await buildMessageExecCtx(msg as Message, member, 'messageReactionRemove');
    ctx.args = [reaction.emoji?.name || reaction.emoji?.toString() || ''];
    await runEventScripts('messageReactionRemove', msg as Message, member, { baseCtx: ctx, args: ctx.args });
  });

  c.on(Events.GuildCreate, (g) => void runGuildEvent('guildCreate', g).catch((e) => log('error', `guildCreate: ${e?.message || e}`)));
  c.on(Events.GuildDelete, (g) => void runGuildEvent('guildDelete', g).catch((e) => log('error', `guildDelete: ${e?.message || e}`)));

  c.on(Events.GuildMemberAdd, (m) => void runMemberEvent('guildMemberAdd', m).catch((e) => log('error', `guildMemberAdd: ${e?.message || e}`)));
  c.on(Events.GuildMemberRemove, (m) => void runMemberEvent('guildMemberRemove', m).catch((e) => log('error', `guildMemberRemove: ${e?.message || e}`)));
  c.on(Events.GuildMemberUpdate, (o, n) => void runMemberEvent('guildMemberUpdate', n).catch((e) => log('error', `guildMemberUpdate: ${e?.message || e}`)));

  c.on(Events.VoiceStateUpdate, (o, n) => {
    const key = n.channelId && n.channelId !== o.channelId ? 'voiceJoin' : o.channelId && o.channelId !== n.channelId ? 'voiceLeave' : null;
    if (!key) return;
    const member = n.member; if (!member || member.user.bot) return;
    void (async () => {
      const ctx = await makeCtx({ event: key, guild: n.guild, channel: n.channel, member, user: member.user, args: [] });
      await runEventScripts(key, null, member, { baseCtx: ctx, args: [] });
    })().catch((e) => log('error', `${key}: ${e?.message || e}`));
  });

  c.on(Events.RoleCreate, (r) => void runGuildScoped('roleCreate', r.guild, r, [r.id]).catch((e) => log('error', `roleCreate: ${e?.message || e}`)));
  c.on(Events.RoleDelete, (r) => void runGuildScoped('roleDelete', r.guild, r, [r.id]).catch((e) => log('error', `roleDelete: ${e?.message || e}`)));
  c.on(Events.ChannelCreate, (ch) => { if (ch.guild) void runGuildScoped('channelCreate', ch.guild, ch, [ch.id]).catch((e) => log('error', `channelCreate: ${e?.message || e}`)); });
  c.on(Events.ChannelDelete, (ch) => { if (ch.guild) void runGuildScoped('channelDelete', ch.guild, ch, [ch.id]).catch((e) => log('error', `channelDelete: ${e?.message || e}`)); });
}

async function handleMessageLike(eventKey: string, message: any) {
  const g = message?.guild; if (!g) return;
  const scripts = commands.filter((c) => c.kind === 'event' && c.enabled && c.event_key === eventKey);
  if (!scripts.length) return;
  const authorId = message.author?.id;
  const member = authorId ? g.members.cache.get(authorId) ?? await g.members.fetch(authorId).catch(() => null) : null;
  const user = message.author ?? { id: '0', username: 'Unknown' };
  const ctx = await makeCtx({ event: eventKey, guild: g, channel: message.channel, member: member ?? null, user, message: message.content !== undefined ? message : null });
  ctx.args = [message.content || ''];
  await runEventScripts(eventKey, message, member, { baseCtx: ctx, args: ctx.args });
}

async function runGuildEvent(key: string, g: Guild) {
  if (!commands.some((c) => c.kind === 'event' && c.enabled && c.event_key === key)) return;
  const owner = g.members.me ?? null;
  const ctx = await makeCtx({ event: key, guild: g, channel: g.systemChannel ?? null, member: owner, user: owner?.user ?? { id: '0', username: 'Unknown' } });
  await runEventScripts(key, null, owner, { baseCtx: ctx, args: [g.id] });
}

async function runMemberEvent(key: string, member: GuildMember) {
  if (!commands.some((c) => c.kind === 'event' && c.enabled && c.event_key === key)) return;
  const g = member.guild;
  const ctx = await makeCtx({ event: key, guild: g, channel: g.systemChannel ?? null, member, user: member.user });
  ctx.args = [member.id];
  await runEventScripts(key, null, member, { baseCtx: ctx, args: [member.id] });
}

async function runGuildScoped(key: string, g: Guild, obj: any, args: string[]) {
  if (!commands.some((c) => c.kind === 'event' && c.enabled && c.event_key === key)) return;
  const me = g.members.me ?? null;
  const ctx = await makeCtx({ event: key, guild: g, channel: g.systemChannel ?? null, member: me, user: me?.user ?? { id: '0', username: 'Unknown' }, args });
  await runEventScripts(key, null, me, { baseCtx: ctx, args });
}

// ---------------------------------------------------------------------------
// Heartbeat, control loop, lifecycle
// ---------------------------------------------------------------------------
let cpuPrev = process.cpuUsage();
let lastBeat = 0;

async function heartbeat() {
  if (!client || !client.isReady() || stopping) return;
  try {
    const now = Date.now();
    const db = await getDb();
    const inst = await db.get('SELECT started_at, cpu_seconds FROM runtime_instances WHERE bot_id = ?', [botId]);
    const cu = process.cpuUsage(cpuPrev);
    const cpuNow = (Number(inst?.cpu_seconds) || 0) + (cu.user + cu.system) / 1_000_000;
    cpuPrev = process.cpuUsage();
    const uptimeSec = inst?.started_at ? Math.max(1, (now - Number(inst.started_at)) / 1000) : 1;
    const fields: Record<string, any> = {
      status: 'running', last_ping: client.ws.ping, guild_count: client.guilds.cache.size,
      user_count: client.guilds.cache.reduce((a, g) => a + (g.memberCount || 0), 0),
      ram_mb: Math.round(process.memoryUsage().rss / 1048576), uptime_ms: now - Number(inst?.started_at || now),
      cpu_percent: Math.round(((cu.user + cu.system) / 1_000_000 / Math.min(10, (now - lastBeat) / 1000 || 10)) * 10000) / 100,
      cpu_seconds: cpuNow, pid: process.pid, last_error: null,
    };
    lastBeat = now;
    await updateInstance(fields);
  } catch (e: any) { /* keep running */ }
}

async function controlLoop() {
  if (stopping) return;
  try {
    const db = await getDb();
    const row = await db.get('SELECT desired_state FROM bots WHERE id = ?', [botId]);
    if (!row || row.desired_state === 'stopped') { await shutdown('desired_state=stopped'); return; }
    await loadCommands();
    if (client?.isReady()) await registerSlashCommands(client);
  } catch (e: any) { log('error', `control loop: ${e?.message || e}`); }
  setTimeout(() => void controlLoop(), 5000);
}

async function shutdown(reason: string) {
  if (stopping) return;
  stopping = true;
  log('info', `Shutting down runtime (${reason})`);
  try { await updateInstance({ status: 'stopped', stopped_at: Date.now(), last_error: null }); } catch { /* ignore */ }
  try { client?.destroy(); } catch { /* ignore */ }
  setTimeout(() => process.exit(0), 300);
}

async function main() {
  const db = await getDb();
  getDbRef = db;
  await ensureSchema(db);
  bot = await db.get('SELECT * FROM bots WHERE id = ?', [botId]);
  if (!bot) { console.error(`[runtime] bot ${botId} not found`); process.exit(2); }
  projectId = bot.project_id || '';
  settings = safeJson(bot.settings, {});
  plan = await effectivePlanForBot(bot);
  plan.features = plan.features instanceof Set ? plan.features : new Set(plan.features || []);
  await loadCommands();

  const inst = await db.get('SELECT id FROM runtime_instances WHERE bot_id = ?', [botId]);
  await db.run(
    `INSERT INTO runtime_instances (id, bot_id, project_id, status, pid, started_at, heartbeat_at, restarts)
     VALUES (?,?,?,?,?,?,?,0) ON CONFLICT(bot_id) DO UPDATE SET status='starting', pid=excluded.pid, started_at=excluded.started_at, heartbeat_at=excluded.heartbeat_at, stopped_at=NULL, last_error=NULL, restarts=COALESCE(runtime_instances.restarts,0)+1`,
    [inst?.id || newId(), botId, projectId, 'starting', process.pid, Date.now(), Date.now()],
  );

  let token = '';
  try { token = decryptToken(bot.token_enc || ''); } catch (e: any) {
    log('error', 'Cannot decrypt bot token.');
    await updateInstance({ status: 'error', last_error: 'Token decryption failed — check TOKEN_ENCRYPTION_KEY.' });
    await db.run('UPDATE bots SET status = ?, desired_state = ?, last_error = ? WHERE id = ?', ['error', 'stopped', 'Token decryption failed', botId]);
    setTimeout(() => process.exit(1), 200);
    return;
  }
  if (!token) {
    await updateInstance({ status: 'error', last_error: 'No bot token configured.' });
    await db.run('UPDATE bots SET status = ?, desired_state = ?, last_error = ? WHERE id = ?', ['error', 'stopped', 'No bot token configured', botId]);
    setTimeout(() => process.exit(1), 200);
    return;
  }

  client = new Client({
    intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent, GatewayIntentBits.GuildMessageReactions, GatewayIntentBits.DirectMessages],
    partials: [Partials.Message, Partials.Channel, Partials.Reaction, Partials.User, Partials.GuildMember],
  } as any);

  client.on(Events.Error, (e) => log('error', `Gateway error: ${e?.message || e}`));
  client.on(Events.Warn, (m) => log('warn', `Gateway warning: ${m}`));
  wireEvents(client);

  client.once(Events.ClientReady, async (c) => {
    log('info', `Connected as ${c.user.tag} (${c.guilds.cache.size} guilds)`);
    await updateInstance({ status: 'running', last_error: null, username: c.user.username, guild_count: c.guilds.cache.size });
    try {
      await c.user.setPresence({
        status: settings.status || 'online',
        activities: settings.activity ? [{ name: String(settings.activity).slice(0, 128), type: Number(settings.activityType || 0) }] : [],
      });
    } catch { /* presence optional */ }
    await registerSlashCommands(c);
    lastBeat = Date.now();
    await heartbeat();
    setInterval(() => void heartbeat(), 10_000);
    setTimeout(() => void controlLoop(), 3000);
    const readyScripts = commands.filter((x) => x.kind === 'event' && x.enabled && x.event_key === 'ready');
    for (const s of readyScripts) {
      const me = c.user;
      const ctx = emptyContext({
        event: 'ready', args: [], author: { id: me.id, username: me.username, globalName: null, displayName: me.username, bot: true, avatarUrl: me.displayAvatarURL(), bannerUrl: null, createdAt: me.createdTimestamp, joinedAt: null, status: 'online', roles: [], highestRole: null, isOwner: false, permissions: [] },
        store: createStore(botId, projectId), projectId, botId, plan: { tier: plan.tier === 'free' ? 'free' : 'premium', features: plan.features }, limits: interpreterLimits(plan),
        log: (lvl, msg) => log(lvl, `[ready] ${msg}`), fetchHttp: (u, o) => safeFetch(u, o), output: OUT_EMPTY(),
        botInfo: { ping: c.ws.ping, uptimeMs: Math.round((c as any).uptime || 0), guildCount: c.guilds.cache.size, userCount: 0, latency: c.ws.ping },
      } as any);
      await runScriptSafe(s.code || '', ctx, { kind: 'event', name: s.name || 'ready' });
    }
  });

  client.on(Events.ShardDisconnect, () => log('warn', 'Gateway disconnected — discord.js will reconnect automatically.'));

  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('uncaughtException', (e: any) => log('error', `Uncaught exception: ${e?.stack || e}`));
  process.on('unhandledRejection', (e: any) => log('error', `Unhandled rejection: ${e?.message || e}`));

  try {
    await client.login(token);
  } catch (e: any) {
    const msg = e?.code === 'TokenInvalid' || /invalid|401/i.test(String(e?.message)) ? 'Invalid bot token (Discord rejected login).' : `Login failed: ${String(e?.message || e).slice(0, 200)}`;
    log('error', msg);
    await updateInstance({ status: 'error', last_error: msg });
    await db.run('UPDATE bots SET status = ?, desired_state = ?, last_error = ? WHERE id = ?', ['error', 'stopped', msg, botId]);
    await db.run('INSERT INTO runtime_logs (id, bot_id, level, message, created_at) VALUES (?,?,?,?,?)', [newId(), botId, 'error', msg, Date.now()]);
    setTimeout(() => process.exit(1), 300);
  }
}

main().catch((e) => { console.error('[runtime] fatal:', e); process.exit(1); });
