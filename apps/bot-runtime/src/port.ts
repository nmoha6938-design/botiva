// Bridges BotivaScript's DiscordPort onto a live discord.js client.

import type {
  Client, Message, Interaction, Guild, GuildMember, Role, Channel, User, TextBasedChannel,
} from 'discord.js';
import type {
  DiscordPort, EmbedState, ComponentSpec, UserSnapshot, RoleSnapshot, ChannelSnapshot,
  GuildSnapshot, MessageSnapshot, ModalSpec,
} from '../../../packages/function-registry/src/context';
import { BvsRuntimeError } from '../../../packages/function-registry/src/context';

export function embedPayload(e?: EmbedState | null): any | undefined {
  if (!e) return undefined;
  const out: any = {};
  if (e.title) out.title = e.title.slice(0, 256);
  if (e.description) out.description = e.description.slice(0, 4096);
  if (e.color) out.color = parseInt(String(e.color).replace('#', ''), 16) || 0x8b5cf6;
  if (e.url) out.url = e.url;
  if ((e as any).timestamp) out.timestamp = new Date().toISOString();
  if (e.footer) out.footer = { text: e.footer.slice(0, 2048), icon_url: e.footerIcon || undefined };
  if (e.author) out.author = { name: e.author.slice(0, 256), icon_url: e.authorIcon || undefined };
  if (e.thumbnail) out.thumbnail = { url: e.thumbnail };
  if (e.image) out.image = { url: e.image };
  if (e.fields?.length) out.fields = e.fields.slice(0, 25).map((f) => ({ name: f.name.slice(0, 256), value: String(f.value).slice(0, 1024), inline: !!f.inline }));
  return out;
}

export function componentsPayload(comps?: ComponentSpec[]): any[] {
  if (!comps?.length) return [];
  const rows: any[] = [];
  let btnRow: any[] = [];
  const flush = () => { if (btnRow.length) { rows.push({ type: 1, components: btnRow }); btnRow = []; } };
  for (const c of comps) {
    if (c.kind === 'button') {
      const b: any = { type: 2, style: c.style, custom_id: c.customId, label: (c.label || 'Button').slice(0, 80), disabled: !!c.disabled };
      if (c.url) { b.style = 5; b.url = c.url; }
      btnRow.push(b);
      if (btnRow.length === 5) flush();
    } else if (c.kind === 'select') {
      flush();
      rows.push({
        type: 1,
        components: [{
          type: 3, custom_id: c.customId, placeholder: (c.placeholder || 'Select...').slice(0, 150),
          options: c.options.slice(0, 25).map((o) => ({
            label: o.label.slice(0, 100), value: o.value.slice(0, 100),
            description: o.description ? o.description.slice(0, 100) : undefined,
          })),
        }],
      });
    }
  }
  flush();
  return rows.slice(0, 5);
}

export function modalPayload(m: ModalSpec): any {
  return {
    title: m.title.slice(0, 45),
    custom_id: m.customId.slice(0, 100),
    components: m.inputs.slice(0, 5).map((i) => ({
      type: 1,
      components: [{
        type: 4, custom_id: i.customId.slice(0, 100), label: i.label.slice(0, 45),
        style: i.style === 2 ? 2 : 1, required: !!i.required,
      }],
    })),
  };
}

export function userSnapshot(u: User | GuildMember | null | undefined): UserSnapshot {
  if (!u) return { id: '0', username: 'Unknown', globalName: null, displayName: 'Unknown', bot: false, avatarUrl: null, bannerUrl: null, createdAt: Date.now(), joinedAt: null, status: 'offline', roles: [], highestRole: null, isOwner: false };
  const member = u as GuildMember;
  const user = (member.user ?? u) as User;
  const roles = member.roles?.cache?.filter((r) => r.id !== (member.guild?.id ?? '')).map((r) => ({ id: r.id, name: r.name, color: r.color ? `#${r.color.toString(16).padStart(6, '0')}` : '#99aab5', position: r.position, members: 0, mentionable: r.mentionable, permissions: [] })) ?? [];
  const highest = member.roles?.highest ?? null;
  return {
    id: user.id, username: user.username, globalName: (user as any).globalName ?? null,
    displayName: member.displayName ?? user.username, bot: !!user.bot,
    avatarUrl: user.displayAvatarURL?.({ size: 256 }) ?? null, bannerUrl: null,
    createdAt: user.createdTimestamp ?? Date.now(), joinedAt: member.joinedTimestamp ?? null,
    status: (member.presence as any)?.status ?? 'offline',
    roles,
    highestRole: highest ? { id: highest.id, name: highest.name, color: highest.color ? `#${highest.color.toString(16).padStart(6, '0')}` : '#99aab5', position: highest.position, members: 0, mentionable: highest.mentionable, permissions: [] } : null,
    isOwner: member.guild?.ownerId === user.id,
  };
}

export function roleSnapshot(r: Role): RoleSnapshot {
  return {
    id: r.id, name: r.name, color: r.color ? `#${r.color.toString(16).padStart(6, '0')}` : '#99aab5',
    position: r.position, members: r.members?.size ?? 0, mentionable: r.mentionable,
    permissions: (r.permissions as any)?.toArray?.() ?? [],
  };
}

export function guildSnapshot(g: Guild): GuildSnapshot {
  return {
    id: g.id, name: g.name, iconUrl: g.iconURL?.({ size: 256 }) ?? null, bannerUrl: g.bannerURL?.({ size: 512 }) ?? null,
    description: g.description ?? null, ownerId: g.ownerId, memberCount: g.memberCount,
    boostCount: g.premiumSubscriptionCount ?? 0, boostLevel: (g.premiumTier as any) ?? 0,
    createdAt: g.createdTimestamp ?? Date.now(), verificationLevel: String((g as any).verificationLevel ?? 0),
    vanityUrl: (g as any).vanityURLCode ?? null,
    roles: g.roles?.cache ? [...g.roles.cache.values()].map(roleSnapshot) : [],
    channels: g.channels?.cache ? [...g.channels.cache.values()].map(channelSnapshot) : [],
  } as GuildSnapshot;
}

export function channelSnapshot(c: Channel | null | undefined): ChannelSnapshot {
  const ch = c as any;
  return {
    id: ch.id, name: ch.name ?? 'unknown', type: ch.type, topic: ch.topic ?? null,
    position: ch.position ?? 0, nsfw: !!ch.nsfw, categoryId: ch.parentId ?? null,
    mention: `<#${ch.id}>`, slowmode: ch.rateLimitPerUser ?? 0,
  } as ChannelSnapshot;
}

export function messageSnapshot(m: Message): MessageSnapshot {
  return {
    id: m.id, content: m.content ?? '', channelId: m.channelId, guildId: m.guildId ?? null,
    authorId: m.author?.id ?? '0', createdAt: m.createdTimestamp ?? Date.now(), attachments: m.attachments?.size ?? 0, url: m.url ?? '',
  } as MessageSnapshot;
}

function wrapError(e: any): BvsRuntimeError {
  if (e instanceof BvsRuntimeError) return e;
  const msg = e?.code === 50013 ? 'Missing Discord permissions.' : (e?.rawError?.message || e?.message || 'Discord API error');
  return new BvsRuntimeError('BVS104', `Discord error: ${String(msg).slice(0, 300)}`);
}

function cleanText(text: string): string | undefined {
  return text && text.length ? text.slice(0, 2000) : undefined;
}

export interface PortSource {
  client: Client;
  message?: Message | null;
  interaction?: Interaction | null;
  botInfo?: () => { ping: number; uptimeMs: number; guildCount: number; userCount: number; latency: number };
}

export function makePort(src: PortSource): DiscordPort & { lastMessageId: () => string | null; setLastMessageId: (id: string) => void } {
  const inter = src.interaction as any;
  const msg = src.message as any;
  const channel: any = inter?.channel ?? msg?.channel ?? null;
  const guild: Guild | null = inter?.guild ?? msg?.guild ?? null;
  let lastMsg: any = null;
  let lastId: string | null = null;
  try { lastId = inter?.message?.id ?? msg?.id ?? null; } catch { lastId = null; }

  const remember = (m: any) => { if (m && m.id) { lastMsg = m; lastId = m.id; } return m; };

  const fetchChannel = async (id: string) => {
    const ch = await src.client.channels.fetch(id).catch((e) => { throw wrapError(e); });
    if (!ch) throw new BvsRuntimeError('BVS104', `Channel ${id} not found.`);
    return ch as any;
  };
  const fetchGuild = () => {
    if (!guild) throw new BvsRuntimeError('BVS104', 'This function requires a server context.');
    return guild as any;
  };
  const fetchMember = async (userId: string) => {
    const g = fetchGuild();
    const m = await g.members.fetch(userId).catch((e: any) => { throw wrapError(e); });
    if (!m) throw new BvsRuntimeError('BVS104', `Member ${userId} not found.`);
    return m as any;
  };

  const port: DiscordPort & { lastMessageId: () => string | null; setLastMessageId: (id: string) => void } = {
    lastMessageId: () => lastId,
    setLastMessageId: (id: string) => { lastId = id; },

    async sendMessage(text, opts) {
      if (!channel) throw new BvsRuntimeError('BVS104', 'No channel available to send a message.');
      if (src.interaction && inter && !inter.replied && !inter.deferred) {
        try {
          await inter.reply({ content: cleanText(text), embeds: opts.embed ? [embedPayload(opts.embed)].filter(Boolean) : [], components: componentsPayload(opts.components), ephemeral: false, allowedMentions: opts.mention ? undefined : { parse: [] } });
          remember(inter.message ?? null);
          return String(inter.message?.id ?? inter.id);
        } catch { /* fall through to channel send */ }
      }
      try {
        const sent = await channel.send({
          content: cleanText(text), embeds: opts.embed ? [embedPayload(opts.embed)].filter(Boolean) : [],
          components: componentsPayload(opts.components), allowedMentions: opts.mention ? undefined : { parse: [] },
        });
        remember(sent);
        return String(sent.id);
      } catch (e) { throw wrapError(e); }
    },

    async replyMessage(text, opts) {
      if (msg?.reply) {
        try {
          const sent = await msg.reply({
            content: cleanText(text), embeds: opts.embed ? [embedPayload(opts.embed)].filter(Boolean) : [],
            components: componentsPayload(opts.components), allowedMentions: opts.mention ? undefined : { parse: [] },
          });
          remember(sent);
          return String(sent.id);
        } catch (e) { throw wrapError(e); }
      }
      if (src.interaction && inter) {
        try {
          if (inter.deferred && !inter.replied) { await inter.editReply({ content: cleanText(text), embeds: opts.embed ? [embedPayload(opts.embed)].filter(Boolean) : [], components: componentsPayload(opts.components) }); remember(inter.message ?? null); return String(inter.message?.id ?? inter.id); }
          if (!inter.replied) { await inter.reply({ content: cleanText(text), embeds: opts.embed ? [embedPayload(opts.embed)].filter(Boolean) : [], components: componentsPayload(opts.components), allowedMentions: opts.mention ? undefined : { parse: [] } }); remember(inter.message ?? null); return String(inter.message?.id ?? inter.id); }
        } catch (e) { throw wrapError(e); }
      }
      if (!channel) throw new BvsRuntimeError('BVS104', 'No message to reply to.');
      const sent = await channel.send({ content: cleanText(text), embeds: opts.embed ? [embedPayload(opts.embed)].filter(Boolean) : [], components: componentsPayload(opts.components) }).catch((e: any) => { throw wrapError(e); });
      remember(sent);
      return String(sent.id);
    },

    async editMessage(messageId, text) {
      if (!channel) throw new BvsRuntimeError('BVS104', 'No channel available.');
      try {
        const target = lastMsg?.id === messageId ? lastMsg : await channel.messages.fetch(messageId);
        await target.edit({ content: cleanText(text) ?? '' });
      } catch (e) { throw wrapError(e); }
    },

    async deleteMessage(messageId) {
      if (!channel) throw new BvsRuntimeError('BVS104', 'No channel available.');
      try {
        const target = lastMsg?.id === messageId ? lastMsg : await channel.messages.fetch(messageId);
        await target.delete();
      } catch (e) { throw wrapError(e); }
    },

    async clearMessages(amount) {
      const n = Math.max(1, Math.min(100, Math.floor(amount)));
      if (!channel) throw new BvsRuntimeError('BVS104', 'No channel available.');
      try { const deleted = await channel.bulkDelete(n, true); return deleted?.size ?? 0; } catch (e) { throw wrapError(e); }
    },

    async channelSendMessage(channelId, text, embed) {
      const ch = await fetchChannel(channelId);
      try {
        const sent = await ch.send({ content: cleanText(text), embeds: embed ? [embedPayload(embed)].filter(Boolean) : [], allowedMentions: { parse: [] } });
        return String(sent.id);
      } catch (e) { throw wrapError(e); }
    },

    async sendDM(userId, text, embed) {
      try {
        const user = await src.client.users.fetch(userId);
        await user.send({ content: cleanText(text), embeds: embed ? [embedPayload(embed)].filter(Boolean) : [] });
      } catch (e) { throw wrapError(e); }
    },

    async addReactions(emojis) {
      const target = lastMsg ?? (channel && lastId ? await channel.messages.fetch(lastId).catch(() => null) : null);
      if (!target) throw new BvsRuntimeError('BVS104', 'No message available to react to.');
      for (const e of emojis.slice(0, 20)) {
        try { if (e && e.trim()) await target.react(e.trim()); } catch { /* invalid/blocked emoji ignored */ }
      }
    },

    async removeReaction(messageId, emoji) {
      const target = lastMsg?.id === messageId ? lastMsg : channel ? await channel.messages.fetch(messageId).catch((e: any) => { throw wrapError(e); }) : null;
      if (!target) throw new BvsRuntimeError('BVS104', 'Message not found.');
      try {
        const me = src.client.user?.id;
        const reaction = target.reactions?.cache?.find((r: any) => r.emoji?.name === emoji || r.emoji?.toString() === emoji || `<:${r.emoji?.name}:${r.emoji?.id}>` === emoji);
        if (reaction && me) await reaction.users.remove(me);
      } catch (e) { throw wrapError(e); }
    },

    async pinMessage(messageId) {
      if (!channel) throw new BvsRuntimeError('BVS104', 'No channel available.');
      try { const m = channel.messages ? await channel.messages.fetch(messageId) : null; if (m) await m.pin(); } catch (e) { throw wrapError(e); }
    },

    async unpinMessage(messageId) {
      if (!channel) throw new BvsRuntimeError('BVS104', 'No channel available.');
      try { const m = channel.messages ? await channel.messages.fetch(messageId) : null; if (m) await m.unpin(); } catch (e) { throw wrapError(e); }
    },

    async fetchMessage(messageId) {
      if (!channel) return null;
      try { const m = await channel.messages.fetch(messageId); return m ? messageSnapshot(m) : null; } catch { return null; }
    },

    async fetchUser(userId) {
      try { const u = await src.client.users.fetch(userId); return u ? userSnapshot(u) : null; } catch { return null; }
    },

    async fetchMember(userId) {
      try { const m = await fetchMember(userId); return userSnapshot(m); } catch { return null; }
    },

    async fetchRole(roleId) {
      const g = fetchGuild();
      const r = g.roles.cache.get(roleId) ?? await g.roles.fetch(roleId).catch(() => null);
      return r ? roleSnapshot(r) : null;
    },

    async fetchGuildRoles() {
      const g = fetchGuild();
      try { await g.roles.fetch(); } catch { /* use cache */ }
      return [...g.roles.cache.values()].map(roleSnapshot);
    },

    async roleMembers(roleId) {
      const g = fetchGuild();
      try { const r = g.roles.cache.get(roleId) ?? await g.roles.fetch(roleId); return r ? [...r.members.values()].map(userSnapshot) : []; } catch (e) { throw wrapError(e); }
    },

    async hasRole(userId, roleId) {
      try { const m = await fetchMember(userId); return !!m.roles.cache.has(roleId); } catch { return false; }
    },

    async addRole(userId, roleId) {
      const m = await fetchMember(userId);
      try { await m.roles.add(roleId); } catch (e) { throw wrapError(e); }
    },

    async removeRole(userId, roleId) {
      const m = await fetchMember(userId);
      try { await m.roles.remove(roleId); } catch (e) { throw wrapError(e); }
    },

    async createRole(name, color) {
      const g = fetchGuild();
      try {
        const r = await g.roles.create({ name: name.slice(0, 100), color: parseInt(String(color || '#99aab5').replace('#', ''), 16) || 0 });
        return roleSnapshot(r);
      } catch (e) { throw wrapError(e); }
    },

    async deleteRole(roleId) {
      const g = fetchGuild();
      try { const r = g.roles.cache.get(roleId) ?? await g.roles.fetch(roleId); if (r) await r.delete(); } catch (e) { throw wrapError(e); }
    },

    async ban(userId, reason) {
      const g = fetchGuild();
      try { await g.members.ban(userId, { reason: reason || 'BOTIVA moderation' }); } catch (e) { throw wrapError(e); }
    },
    async unban(userId) {
      const g = fetchGuild();
      try { await g.members.unban(userId, 'BOTIVA moderation'); } catch (e) { throw wrapError(e); }
    },
    async kick(userId, reason) {
      const m = await fetchMember(userId);
      try { await m.kick(reason || 'BOTIVA moderation'); } catch (e) { throw wrapError(e); }
    },
    async timeout(userId, seconds, reason) {
      const m = await fetchMember(userId);
      const ms = Math.max(1000, Math.min(28 * 24 * 3600 * 1000, Math.floor(seconds) * 1000));
      try { await m.timeout(ms, reason || 'BOTIVA moderation'); } catch (e) { throw wrapError(e); }
    },
    async untimeout(userId) {
      const m = await fetchMember(userId);
      try { await m.timeout(null, 'BOTIVA unmute'); } catch (e) { throw wrapError(e); }
    },

    async lockChannel() {
      if (!channel) throw new BvsRuntimeError('BVS104', 'No channel available.');
      try { await channel.permissionOverwrites?.edit(guild?.roles?.everyone ?? channel.guild?.roles?.everyone, { SendMessages: false }, { reason: 'BOTIVA lock' }); } catch (e) { throw wrapError(e); }
    },
    async unlockChannel() {
      if (!channel) throw new BvsRuntimeError('BVS104', 'No channel available.');
      try { await channel.permissionOverwrites?.edit(guild?.roles?.everyone ?? channel.guild?.roles?.everyone, { SendMessages: null }, { reason: 'BOTIVA unlock' }); } catch (e) { throw wrapError(e); }
    },

    async purge(amount) {
      const n = Math.max(1, Math.min(100, Math.floor(amount)));
      if (!channel) throw new BvsRuntimeError('BVS104', 'No channel available.');
      try { const deleted = await channel.bulkDelete(n, true); return deleted?.size ?? 0; } catch (e) { throw wrapError(e); }
    },

    // -------- Interaction responses --------
    async interactionReply(text, opts) {
      if (!inter) throw new BvsRuntimeError('BVS104', '$interactionReply requires an interaction context.');
      const payload = {
        content: cleanText(text), embeds: opts.embed ? [embedPayload(opts.embed)].filter(Boolean) : [],
        components: componentsPayload(opts.components), ephemeral: !!opts.ephemeral,
        allowedMentions: { parse: [] as string[] },
      };
      try {
        if (inter.replied || inter.deferred) await inter.followUp(payload);
        else { await inter.reply(payload); remember(inter.message ?? null); }
      } catch (e) { throw wrapError(e); }
    },

    async interactionUpdate(text, opts) {
      if (!inter) throw new BvsRuntimeError('BVS104', '$interactionUpdate requires an interaction context.');
      const payload = {
        content: cleanText(text), embeds: opts.embed ? [embedPayload(opts.embed)].filter(Boolean) : [],
        components: componentsPayload(opts.components),
      };
      try {
        if (inter.deferred && !inter.replied) await inter.editReply(payload);
        else if (!inter.replied && inter.message?.editable !== false && inter.isMessageComponent?.()) await inter.update(payload);
        else await inter.editReply(payload).catch(async () => { await inter.followUp({ ...payload, ephemeral: false }); });
      } catch (e) { throw wrapError(e); }
    },

    async deferReply() {
      if (!inter) throw new BvsRuntimeError('BVS104', '$deferReply requires an interaction context.');
      try { if (!inter.replied && !inter.deferred) await inter.deferReply(); } catch (e) { throw wrapError(e); }
    },
    async deferUpdate() {
      if (!inter) throw new BvsRuntimeError('BVS104', '$deferUpdate requires an interaction context.');
      try { if (!inter.replied && !inter.deferred) await inter.deferUpdate(); } catch (e) { throw wrapError(e); }
    },
    async followUp(text, opts) {
      if (!inter) throw new BvsRuntimeError('BVS104', '$followUp requires an interaction context.');
      try {
        await inter.followUp({ content: cleanText(text), embeds: opts.embed ? [embedPayload(opts.embed)].filter(Boolean) : [], ephemeral: !!opts.ephemeral });
      } catch (e) { throw wrapError(e); }
    },
    async editReply(text, opts) {
      if (!inter) throw new BvsRuntimeError('BVS104', '$editReply requires an interaction context.');
      try {
        const payload = { content: cleanText(text), embeds: opts.embed ? [embedPayload(opts.embed)].filter(Boolean) : [], components: componentsPayload(opts.components) };
        if (inter.deferred || inter.replied) await inter.editReply(payload);
        else await inter.reply({ ...payload, ephemeral: false });
      } catch (e) { throw wrapError(e); }
    },
    async deleteReply() {
      if (!inter) throw new BvsRuntimeError('BVS104', '$deleteReply requires an interaction context.');
      try { if (inter.deferred || inter.replied) await inter.deleteReply(); } catch (e) { throw wrapError(e); }
    },
    async showModal(modal) {
      if (!inter) throw new BvsRuntimeError('BVS104', '$addModal requires an interaction context.');
      try { await inter.showModal(modalPayload(modal)); } catch (e) { throw wrapError(e); }
    },

    botInfo: src.botInfo,
  };

  return port;
}
