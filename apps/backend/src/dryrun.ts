// Simulation port used by the editor's "Test command" runner. It never touches
// Discord; every Discord action is captured as a simulated message for preview.

import type {
  DiscordPort, EmbedState, ComponentSpec, UserSnapshot, RoleSnapshot, ChannelSnapshot, GuildSnapshot,
  MessageSnapshot, SentMessage, OutputBuffer, ModalSpec,
} from '../../../packages/function-registry/src/context';

export interface SimState {
  author: UserSnapshot;
  guild: GuildSnapshot;
  channel: ChannelSnapshot;
  message: MessageSnapshot;
  roles: RoleSnapshot[];
  members: UserSnapshot[];
}

export function emptyOutput(): OutputBuffer {
  return {
    content: '', embed: null, components: [], modal: null, ephemeral: false, nomention: false, usedReply: false,
    deferKind: null, sent: [], interactionReplied: false, interactionDeferred: false,
  };
}

export function createSimState(overrides: Partial<{ username: string; userId: string; guildName: string; channelName: string }> = {}): SimState {
  const uid = overrides.userId || '100000000000000001';
  const gid = '200000000000000001';
  const cid = '300000000000000001';
  const author: UserSnapshot = {
    id: uid, username: overrides.username || 'BotivaTester', displayName: overrides.username || 'BotivaTester', discriminator: '0',
    bot: false, avatarUrl: 'https://cdn.discordapp.com/embed/avatars/0.png', bannerUrl: null,
    createdAt: Date.now() - 86_400_000 * 400, status: 'online', roles: ['400000000000000001'],
    highestRole: { id: '400000000000000001', name: 'Member', color: '#8B5CF6', position: 1 },
    joinedAt: Date.now() - 86_400_000 * 30, permissions: ['SEND_MESSAGES', 'VIEW_CHANNEL', 'MANAGE_MESSAGES', 'BAN_MEMBERS'],
  };
  const memberRole: RoleSnapshot = { id: '400000000000000001', name: 'Member', color: '#8B5CF6', position: 1 };
  const adminRole: RoleSnapshot = { id: '400000000000000002', name: 'Admin', color: '#EF4444', position: 2 };
  const guild: GuildSnapshot = {
    id: gid, name: overrides.guildName || 'BOTIVA Test Server', iconUrl: null, bannerUrl: null, description: 'Simulated guild',
    ownerId: '1511502940911833239', memberCount: 128, boostCount: 4, boostLevel: 1, createdAt: Date.now() - 86_400_000 * 900,
    verificationLevel: 1, vanityUrl: null, roles: [memberRole, adminRole],
    channels: [{ id: cid, name: overrides.channelName || 'general', type: 'text', position: 0 }],
  };
  const channel: ChannelSnapshot = {
    id: cid, name: overrides.channelName || 'general', type: 'text', position: 0, topic: 'Simulated channel',
    nsfw: false, categoryId: null, mention: `<#${cid}>`,
  };
  const message: MessageSnapshot = {
    id: '500000000000000001', content: 'hello botiva', authorId: uid, authorName: author.username, channelId: cid,
    guildId: gid, createdAt: Date.now(), attachments: [], embedCount: 0,
  };
  return { author, guild, channel, message, roles: [memberRole, adminRole], members: [author] };
}

export function createDryRunPort(sim: SimState, sent: SentMessage[], extras: { onModal?: (m: ModalSpec) => void } = {}): DiscordPort {
  const record = (kind: SentMessage['kind'], text: string, embed?: EmbedState | null, components?: ComponentSpec[], ephemeral?: boolean) => {
    sent.push({ kind, content: text || '', embed: embed ? { ...embed, fields: [...(embed.fields || [])] } : null, components: components || [], ephemeral: !!ephemeral, simulated: true });
  };
  const findMember = (id: string) => sim.members.find((m) => m.id === id) || { ...sim.author, id, username: `user${id.slice(-4)}`, displayName: `user${id.slice(-4)}` };
  const findRole = (id: string) => sim.roles.find((r) => r.id === id) || { id, name: `role-${id.slice(-4)}`, color: '#99AAB5', position: 0 };
  const push = (m: SentMessage) => { sent.push({ ...m, simulated: true }); return m.content; };
  return {
    sendMessage: async (text, opts) => push({ kind: 'message', content: text, embed: opts.embed ?? null, components: opts.components ?? [] }),
    replyMessage: async (text, opts) => push({ kind: 'reply', content: text, embed: opts.embed ?? null, components: opts.components ?? [] }),
    editMessage: async (id, text) => { sent.push({ kind: 'edit', content: text, simulated: true }); },
    deleteMessage: async () => {},
    clearMessages: async (amount) => Math.max(0, Math.min(100, amount)),
    channelSendMessage: async (channelId, text, embed) => push({ kind: 'message', content: `[#${channelId}] ${text}`, embed: embed ?? null }),
    sendDM: async (userId, text, embed) => push({ kind: 'dm', content: `[DM ${userId}] ${text}`, embed: embed ?? null }),
    addReactions: async () => {},
    removeReaction: async () => {},
    pinMessage: async () => {},
    unpinMessage: async () => {},
    fetchMessage: async () => null,
    fetchUser: async (id) => findMember(id),
    fetchMember: async (id) => findMember(id),
    fetchRole: async (id) => findRole(id),
    fetchGuildRoles: async () => sim.roles,
    roleMembers: async (roleId) => (roleId === '400000000000000001' ? sim.members : []),
    hasRole: async (userId, roleId) => (findMember(userId).roles || []).includes(roleId),
    addRole: async (userId, roleId) => { const m = findMember(userId); if (!m.roles.includes(roleId)) m.roles.push(roleId); },
    removeRole: async (userId, roleId) => { const m = findMember(userId); m.roles = (m.roles || []).filter((r) => r !== roleId); },
    createRole: async (name, color) => {
      const r: RoleSnapshot = { id: `4${String(Date.now()).padStart(17, '0')}`, name, color, position: sim.roles.length + 1 };
      sim.roles.push(r);
      sent.push({ kind: 'message', content: `[simulated] Created role ${name} (${color})`, simulated: true });
      return r;
    },
    deleteRole: async (roleId) => { sim.roles = sim.roles.filter((r) => r.id !== roleId); },
    ban: async (userId, reason) => { sent.push({ kind: 'message', content: `[simulated] Banned ${userId}: ${reason}`, simulated: true }); },
    unban: async (userId) => { sent.push({ kind: 'message', content: `[simulated] Unbanned ${userId}`, simulated: true }); },
    kick: async (userId, reason) => { sent.push({ kind: 'message', content: `[simulated] Kicked ${userId}: ${reason}`, simulated: true }); },
    timeout: async (userId, seconds, reason) => { sent.push({ kind: 'message', content: `[simulated] Timed out ${userId} for ${seconds}s: ${reason}`, simulated: true }); },
    untimeout: async (userId) => { sent.push({ kind: 'message', content: `[simulated] Removed timeout from ${userId}`, simulated: true }); },
    lockChannel: async () => { sent.push({ kind: 'message', content: '[simulated] Channel locked', simulated: true }); },
    unlockChannel: async () => { sent.push({ kind: 'message', content: '[simulated] Channel unlocked', simulated: true }); },
    purge: async (amount) => Math.max(0, Math.min(100, amount)),
    interactionReply: async (text, opts) => { sent.push({ kind: 'interaction', content: text, embed: opts.embed ?? null, components: opts.components ?? [], ephemeral: !!opts.ephemeral, simulated: true }); },
    interactionUpdate: async (text, opts) => { sent.push({ kind: 'update', content: text, embed: opts.embed ?? null, components: opts.components ?? [], simulated: true }); },
    deferReply: async () => { sent.push({ kind: 'interaction', content: '[deferred reply]', simulated: true }); },
    deferUpdate: async () => { sent.push({ kind: 'update', content: '[deferred update]', simulated: true }); },
    followUp: async (text, opts) => { sent.push({ kind: 'interaction', content: text, embed: opts.embed ?? null, ephemeral: !!opts.ephemeral, simulated: true }); },
    editReply: async (text, opts) => { sent.push({ kind: 'edit', content: text, embed: opts.embed ?? null, components: opts.components ?? [], simulated: true }); },
    deleteReply: async () => {},
    showModal: async (modal) => { extras.onModal?.(modal); sent.push({ kind: 'interaction', content: `[simulated modal: ${modal.title || modal.customId || 'form'}]`, simulated: true }); },
    botInfo: () => ({ ping: 42, uptimeMs: 3_600_000, guildCount: 1, userCount: sim.guild.memberCount, latency: 42 }),
  };
}
