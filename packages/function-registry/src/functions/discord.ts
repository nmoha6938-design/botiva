import { buildFn, BvsRuntimeError, RegisteredFunction, ExecCtx } from '../context';
import { asInt, requireGuild, requirePort, resolveRole, resolveUser } from '../helpers';

const def = (name: string, meta: Parameters<typeof buildFn>[1], impl: RegisteredFunction['impl']) => buildFn(name, meta, impl);

function fmtUser(u: { id: string; username: string; displayName?: string; globalName?: string | null }): string {
  return `<@${u.id}>`;
}

export function discordFunctions(): RegisteredFunction[] {
  return [
    // ---------------- USER ----------------
    def('username', { cat: 'user', desc: 'Returns the username of the user who triggered the event.', example: 'Hello $username!' }, (_a, ctx) => ctx.author.username),
    def('userID', { cat: 'user', desc: 'Returns the Discord ID of the triggering user.', example: '$userID' }, (_a, ctx) => ctx.author.id),
    def('userAvatar', { cat: 'user', desc: 'Returns the avatar URL of the triggering user.', example: '$thumbnail[$userAvatar]' }, (_a, ctx) => ctx.author.avatarUrl ?? ''),
    def('userMention', { cat: 'user', desc: 'Returns a mention string for the triggering user.', example: 'Welcome $userMention!' }, (_a, ctx) => fmtUser(ctx.author)),
    def('userDiscriminator', { cat: 'user', desc: 'Returns the discriminator of the triggering user (0 for migrated users).', example: '$userDiscriminator' }, (_a, ctx) => ctx.author.discriminator ?? '0'),
    def('userCreatedAt', { cat: 'user', desc: 'Returns the account creation timestamp (ISO 8601) of the triggering user.', example: '$userCreatedAt' }, (_a, ctx) => ctx.author.createdAt ?? ''),
    def('userJoinedAt', { cat: 'user', desc: 'Returns the server join timestamp (ISO 8601) of the triggering user.', example: '$userJoinedAt' }, (_a, ctx) => ctx.author.joinedAt ?? ''),
    def('userDisplayName', { cat: 'user', desc: 'Returns the display name (global or nickname) of the triggering user.', example: '$userDisplayName' }, (_a, ctx) => ctx.author.displayName ?? ctx.author.globalName ?? ctx.author.username),
    def('userBanner', { cat: 'user', desc: 'Returns the banner URL of the triggering user if available.', example: '$userBanner' }, (_a, ctx) => ctx.author.bannerUrl ?? ''),
    def('userStatus', { cat: 'user', desc: 'Returns the presence status of the triggering user.', example: '$userStatus' }, (_a, ctx) => ctx.author.status ?? 'offline'),
    def('userIsBot', { cat: 'user', desc: 'Returns true if the triggering user is a bot.', example: '$userIsBot' }, (_a, ctx) => String(Boolean(ctx.author.bot))),
    def('userRoles', { cat: 'user', desc: 'Returns the role names of the triggering user joined by commas.', example: '$userRoles' }, (_a, ctx) => ctx.author.roles.map((r) => r.name).join(', ')),
    def('userHighestRole', { cat: 'user', desc: 'Returns the name of the highest role of the triggering user.', example: '$userHighestRole' }, (_a, ctx) => {
      const r = resolveRole(ctx, ctx.author.highestRoleId);
      return r?.name ?? ctx.author.roles.sort((a, b) => (b.position ?? 0) - (a.position ?? 0))[0]?.name ?? '';
    }),
    def('userPermissions', { cat: 'user', desc: 'Returns the Discord permissions of the triggering user joined by commas.', example: '$userPermissions' }, (_a, ctx) => ctx.author.permissions.join(', ')),
    def('mentioned', { cat: 'user', desc: 'Returns a mention of the Nth mentioned user (1-based).', params: ['index:number:1-based mention index'], example: '$mentioned[1]' }, (a, ctx) => {
      const i = asInt(a[0], 'index');
      const u = ctx.mentions[i - 1];
      if (!u) throw new BvsRuntimeError('BVS104', `$mentioned[${i}] — only ${ctx.mentions.length} user mention(s) found.`);
      return fmtUser(u);
    }),
    def('mentionedID', { cat: 'user', desc: 'Returns the raw Discord ID of the Nth mentioned user (1-based).', params: ['index:number:1-based mention index'], example: '$mentionedID[1]' }, (a, ctx) => {
      const i = asInt(a[0], 'index');
      const u = ctx.mentions[i - 1];
      if (!u) throw new BvsRuntimeError('BVS104', `$mentionedID[${i}] — only ${ctx.mentions.length} user mention(s) found.`);
      return u.id;
    }),
    def('mentionedCount', { cat: 'user', desc: 'Returns how many users were mentioned in the triggering message.', example: '$mentionedCount' }, (_a, ctx) => String(ctx.mentions.length)),
    def('userInfo', { cat: 'user', desc: 'Fetches a user by ID and returns "username (id)".', params: ['userID:id?:Defaults to triggering user'], example: '$userInfo[$mentionedID[1]]' }, async (a, ctx) => {
      const u = await resolveUser(ctx, a[0]);
      if (!u) return '';
      return `${u.username} (${u.id})`;
    }, ),

    // ---------------- SERVER ----------------
    def('serverName', { cat: 'server', desc: 'Returns the server name.', example: '$serverName' }, (_a, ctx) => requireGuild(ctx).name),
    def('serverID', { cat: 'server', desc: 'Returns the server ID.', example: '$serverID' }, (_a, ctx) => requireGuild(ctx).id),
    def('serverIcon', { cat: 'server', desc: 'Returns the server icon URL.', example: '$thumbnail[$serverIcon]' }, (_a, ctx) => requireGuild(ctx).iconUrl ?? ''),
    def('serverBanner', { cat: 'server', desc: 'Returns the server banner URL.', example: '$serverBanner' }, (_a, ctx) => requireGuild(ctx).bannerUrl ?? ''),
    def('serverDescription', { cat: 'server', desc: 'Returns the server description.', example: '$serverDescription' }, (_a, ctx) => requireGuild(ctx).description ?? ''),
    def('serverOwnerID', { cat: 'server', desc: 'Returns the server owner ID.', example: '$serverOwnerID' }, (_a, ctx) => requireGuild(ctx).ownerId),
    def('serverMemberCount', { cat: 'server', desc: 'Returns the number of members in the server.', example: 'Members: $serverMemberCount' }, (_a, ctx) => String(requireGuild(ctx).memberCount)),
    def('serverBoostCount', { cat: 'server', desc: 'Returns the number of boosts of the server.', example: '$serverBoostCount' }, (_a, ctx) => String(requireGuild(ctx).boostCount)),
    def('serverBoostLevel', { cat: 'server', desc: 'Returns the boost level of the server.', example: '$serverBoostLevel' }, (_a, ctx) => String(requireGuild(ctx).boostLevel ?? 0)),
    def('serverCreatedAt', { cat: 'server', desc: 'Returns the server creation timestamp (ISO 8601).', example: '$serverCreatedAt' }, (_a, ctx) => requireGuild(ctx).createdAt ?? ''),
    def('serverVerificationLevel', { cat: 'server', desc: 'Returns the verification level of the server.', example: '$serverVerificationLevel' }, (_a, ctx) => requireGuild(ctx).verificationLevel ?? 'NONE'),
    def('serverVanityURL', { cat: 'server', desc: 'Returns the vanity URL code of the server if any.', example: 'discord.gg/$serverVanityURL' }, (_a, ctx) => requireGuild(ctx).vanityUrl ?? ''),
    def('serverRoles', { cat: 'server', desc: 'Returns the server role names joined by commas.', example: '$serverRoles' }, (_a, ctx) => requireGuild(ctx).roles.map((r) => r.name).join(', ')),
    def('serverChannels', { cat: 'server', desc: 'Returns the server channels as "#name (id)" joined by commas.', example: '$serverChannels' }, (_a, ctx) => requireGuild(ctx).channels.map((c) => `#${c.name} (${c.id})`).join(', ')),

    // ---------------- CHANNEL ----------------
    def('channelID', { cat: 'channel', desc: 'Returns the current channel ID.', example: '$channelID' }, (_a, ctx) => ctx.channel?.id ?? ''),
    def('channelName', { cat: 'channel', desc: 'Returns the current channel name.', example: '$channelName' }, (_a, ctx) => ctx.channel?.name ?? ''),
    def('channelMention', { cat: 'channel', desc: 'Returns a mention of the current channel.', example: '$channelMention' }, (_a, ctx) => (ctx.channel ? `<#${ctx.channel.id}>` : '')),
    def('channelTopic', { cat: 'channel', desc: 'Returns the topic of the current channel.', example: '$channelTopic' }, (_a, ctx) => ctx.channel?.topic ?? ''),
    def('channelType', { cat: 'channel', desc: 'Returns the type of the current channel (text, voice, category, ...).', example: '$channelType' }, (_a, ctx) => ctx.channel?.type ?? ''),
    def('channelPosition', { cat: 'channel', desc: 'Returns the position of the current channel.', example: '$channelPosition' }, (_a, ctx) => String(ctx.channel?.position ?? 0)),
    def('channelNSFW', { cat: 'channel', desc: 'Returns true if the current channel is age restricted.', example: '$channelNSFW' }, (_a, ctx) => String(Boolean(ctx.channel?.nsfw))),
    def('channelCategoryID', { cat: 'channel', desc: 'Returns the category ID of the current channel.', example: '$channelCategoryID' }, (_a, ctx) => ctx.channel?.categoryId ?? ''),

    // ---------------- ROLE ----------------
    def('roleName', { cat: 'role', desc: 'Returns the name of a role by ID (defaults to the highest role of the author).', params: ['roleID:id?:Role ID'], example: '$roleName[$userHighestRole]' }, (a, ctx) => resolveRole(ctx, a[0])?.name ?? ''),
    def('roleID', { cat: 'role', desc: 'Returns the ID of a role by name or the highest role of the author.', params: ['roleName:text?:Role name'], example: '$roleID[Member]' }, (a, ctx) => {
      const g = ctx.guild;
      if (!a[0]) return ctx.author.highestRoleId ?? ctx.author.roles[0]?.id ?? '';
      const r = g?.roles.find((x) => x.name.toLowerCase() === String(a[0]).toLowerCase());
      return r?.id ?? '';
    }),
    def('roleColor', { cat: 'role', desc: 'Returns the hex color of a role.', params: ['roleID:id?:Role ID'], example: '$roleColor[$userHighestRole]' }, (a, ctx) => {
      const r = resolveRole(ctx, a[0]);
      const c = r?.color ?? 0;
      return `#${c.toString(16).padStart(6, '0').toUpperCase()}`;
    }),
    def('rolePosition', { cat: 'role', desc: 'Returns the position of a role.', params: ['roleID:id?:Role ID'], example: '$rolePosition[$userHighestRole]' }, (a, ctx) => String(resolveRole(ctx, a[0])?.position ?? 0)),
    def('roleMembers', { cat: 'role', desc: 'Returns the mentions of the members that have a role.', params: ['roleID:id:Role ID'], plan: 'premium', example: '$roleMembers[$roleID[Member]]' }, async (a, ctx) => {
      const members = await requirePort(ctx, 'roleMembers')(a[0]);
      return members.map((m) => `<@${m.id}>`).join(' ');
    }),
    def('hasRole', { cat: 'role', desc: 'Checks whether a user has a role. Returns true or false.', params: ['userID:id:User ID', 'roleID:id:Role ID'], example: '$if[$hasRole[$userID;$roleID[Member]]==true]' }, async (a, ctx) => {
      if (a[0] === ctx.author.id && ctx.guild) return String(ctx.author.roles.some((r) => r.id === a[1]));
      if (ctx.port?.hasRole) return String(await ctx.port.hasRole(a[0], a[1]));
      throw new BvsRuntimeError('BVS104', '$hasRole requires a live Discord context for other users.');
    }),
    def('addRole', { cat: 'role', desc: 'Adds a role to a member.', params: ['userID:id:User ID', 'roleID:id:Role ID'], permission: 'MANAGE_ROLES', example: '$addRole[$userID;$roleID[Member]]' }, async (a, ctx) => {
      await requirePort(ctx, 'addRole')(a[0], a[1]);
      return '';
    }),
    def('removeRole', { cat: 'role', desc: 'Removes a role from a member.', params: ['userID:id:User ID', 'roleID:id:Role ID'], permission: 'MANAGE_ROLES', example: '$removeRole[$userID;$roleID[Muted]]' }, async (a, ctx) => {
      await requirePort(ctx, 'removeRole')(a[0], a[1]);
      return '';
    }),
    def('createRole', { cat: 'role', desc: 'Creates a new role in the server and returns its ID.', params: ['name:text:Role name', 'color:hex?:Hex color'], plan: 'premium', permission: 'MANAGE_ROLES', example: '$createRole[VIP;#8B5CF6]' }, async (a, ctx) => {
      const role = await requirePort(ctx, 'createRole')(a[0], a[1] ?? '#000000');
      return role.id;
    }),
    def('deleteRole', { cat: 'role', desc: 'Deletes a role from the server.', params: ['roleID:id:Role ID'], plan: 'premium', permission: 'MANAGE_ROLES', example: '$deleteRole[$roleID[Temp]]' }, async (a, ctx) => {
      await requirePort(ctx, 'deleteRole')(a[0]);
      return '';
    }),
  ];
}
