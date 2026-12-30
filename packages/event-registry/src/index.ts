// Central BOTIVA event registry. The editor, the Wiki, the bot runtime and the
// main bot (/events) all read event documentation from this registry.

export interface EventDefinition {
  name: string;
  key: string;
  discordEvent: string;
  category: 'lifecycle' | 'message' | 'member' | 'guild' | 'interaction' | 'reaction' | 'voice' | 'role' | 'channel';
  description: string;
  descriptionAr: string;
  context: { guild: boolean; channel: boolean; message: boolean; member: boolean; user: boolean; interaction: boolean };
  params: string[];
  functions: string[];
  example: string;
  implemented: boolean;
}

const C = {
  guildChannel: { guild: true, channel: true, message: false, member: false, user: true, interaction: false },
  guildChannelMessage: { guild: true, channel: true, message: true, member: false, user: true, interaction: false },
  guildMember: { guild: true, channel: false, message: false, member: true, user: true, interaction: false },
  guildOnly: { guild: true, channel: false, message: false, member: false, user: true, interaction: false },
  guildInteraction: { guild: true, channel: true, message: false, member: false, user: true, interaction: true },
  guildMessage: { guild: true, channel: true, message: true, member: false, user: true, interaction: false },
};

export const EVENTS: EventDefinition[] = [
  {
    name: 'OnReady', key: 'ready', discordEvent: 'ready', category: 'lifecycle',
    description: 'Runs once when the bot logs in and is ready.', descriptionAr: 'يعمل مرة واحدة عند جاهزية البوت.',
    context: { guild: false, channel: false, message: false, member: false, user: true, interaction: false },
    params: [], functions: ['sendMessage', 'username', 'userID', 'botUptime', 'botGuildCount', 'setGlobalVar'],
    example: '$sendMessage[BOTIVA is online!]', implemented: true,
  },
  {
    name: 'OnMessage', key: 'messageCreate', discordEvent: 'messageCreate', category: 'message',
    description: 'Runs for every message that is not a bot command handle (prefix commands are matched first).', descriptionAr: 'يعمل عند كل رسالة جديدة.',
    context: C.guildChannelMessage, params: ['message', 'author', 'channel', 'guild'],
    functions: ['messageContent', 'args', 'username', 'userID', 'sendMessage', 'reply', 'username'],
    example: '$if[$messageContent==ping]\n$reply[Pong!]\n$endif', implemented: true,
  },
  {
    name: 'OnMessageDelete', key: 'messageDelete', discordEvent: 'messageDelete', category: 'message',
    description: 'Runs when a message is deleted.', descriptionAr: 'يعمل عند حذف رسالة.',
    context: C.guildChannelMessage, params: ['message', 'author', 'channel'],
    functions: ['messageContent', 'messageID', 'channelID', 'sendEmbed', 'serverVar'],
    example: '$sendEmbed[$channelID;Message deleted;$messageContent[;]#8B5CF6]', implemented: true,
  },
  {
    name: 'OnMessageUpdate', key: 'messageUpdate', discordEvent: 'messageUpdate', category: 'message',
    description: 'Runs when a message is edited.', descriptionAr: 'يعمل عند تعديل رسالة.',
    context: C.guildChannelMessage, params: ['message', 'author', 'channel'],
    functions: ['messageContent', 'messageID', 'channelID', 'sendMessage'],
    example: '$sendMessage[An edited message was detected: $messageContent]', implemented: true,
  },
  {
    name: 'OnGuildJoin', key: 'guildCreate', discordEvent: 'guildCreate', category: 'guild',
    description: 'Runs when the bot joins a new server.', descriptionAr: 'يعمل عند دخول البوت إلى سيرفر جديد.',
    context: C.guildOnly, params: ['guild'],
    functions: ['serverName', 'serverID', 'serverOwnerID', 'serverMemberCount', 'sendDM'],
    example: '$sendDM[$serverOwnerID;Thanks for inviting me to $serverName!]', implemented: true,
  },
  {
    name: 'OnGuildLeave', key: 'guildDelete', discordEvent: 'guildDelete', category: 'guild',
    description: 'Runs when the bot is removed from a server.', descriptionAr: 'يعمل عند خروج البوت من سيرفر.',
    context: C.guildOnly, params: ['guild'],
    functions: ['serverName', 'serverID', 'sendDM'],
    example: '$log[I left $serverName]', implemented: true,
  },
  {
    name: 'OnMemberJoin', key: 'guildMemberAdd', discordEvent: 'guildMemberAdd', category: 'member',
    description: 'Runs when a member joins the server.', descriptionAr: 'يعمل عند انضمام عضو جديد.',
    context: C.guildMember, params: ['member', 'guild'],
    functions: ['username', 'userMention', 'userID', 'userAvatar', 'serverName', 'serverMemberCount', 'sendMessage', 'addRole'],
    example: '$setEmbedDescription[Welcome $userMention to $serverName!]\n$sendMessage[$username]', implemented: true,
  },
  {
    name: 'OnMemberLeave', key: 'guildMemberRemove', discordEvent: 'guildMemberRemove', category: 'member',
    description: 'Runs when a member leaves the server.', descriptionAr: 'يعمل عند مغادرة عضو للسيرفر.',
    context: C.guildMember, params: ['member', 'guild'],
    functions: ['username', 'userID', 'serverMemberCount', 'sendMessage'],
    example: '$sendMessage[Goodbye $username]', implemented: true,
  },
  {
    name: 'OnMemberUpdate', key: 'guildMemberUpdate', discordEvent: 'guildMemberUpdate', category: 'member',
    description: 'Runs when a member is updated (nickname, roles, ...).', descriptionAr: 'يعمل عند تعديل عضو.',
    context: C.guildMember, params: ['member', 'guild'],
    functions: ['username', 'userDisplayName', 'userRoles', 'sendMessage'],
    example: '$sendMessage[Member updated: $username]', implemented: true,
  },
  {
    name: 'OnInteraction', key: 'interactionCreate', discordEvent: 'interactionCreate', category: 'interaction',
    description: 'Runs for every interaction (slash commands, buttons, selects, modals) unless a more specific event handles it.', descriptionAr: 'يعمل عند أي تفاعل.',
    context: C.guildInteraction, params: ['interaction'],
    functions: ['interactionReply', 'deferReply', 'followUp', 'editReply', 'username'],
    example: '$interactionReply[Interaction received]', implemented: true,
  },
  {
    name: 'OnButtonClick', key: 'buttonClick', discordEvent: 'interactionCreate', category: 'interaction',
    description: 'Runs when a button with a matching custom ID is clicked.', descriptionAr: 'يعمل عند الضغط على زر.',
    context: C.guildInteraction, params: ['interaction', 'customId'],
    functions: ['buttonID', 'interactionReply', 'interactionUpdate', 'deferUpdate'],
    example: '$if[$buttonID==confirm_yes]\n$interactionUpdate[Confirmed!]\n$endif', implemented: true,
  },
  {
    name: 'OnSelectMenu', key: 'selectMenu', discordEvent: 'interactionCreate', category: 'interaction',
    description: 'Runs when an option is selected in a select menu.', descriptionAr: 'يعمل عند اختيار عنصر من قائمة.',
    context: C.guildInteraction, params: ['interaction', 'customId'],
    functions: ['selectedValue', 'interactionUpdate', 'interactionReply'],
    example: '$interactionUpdate[You selected $selectedValue]', implemented: true,
  },
  {
    name: 'OnModalSubmit', key: 'modalSubmit', discordEvent: 'interactionCreate', category: 'interaction',
    description: 'Runs when a modal is submitted.', descriptionAr: 'يعمل عند إرسال نموذج Modal.',
    context: C.guildInteraction, params: ['interaction', 'customId'],
    functions: ['modalValue', 'interactionReply', 'followUp'],
    example: '$interactionReply[Thanks: $modalValue[message]]', implemented: true,
  },
  {
    name: 'OnReactionAdd', key: 'messageReactionAdd', discordEvent: 'messageReactionAdd', category: 'reaction',
    description: 'Runs when a reaction is added to a message.', descriptionAr: 'يعمل عند إضافة تفاعل.',
    context: C.guildMessage, params: ['message', 'author', 'reaction'],
    functions: ['messageID', 'channelID', 'username', 'sendMessage', 'hasRole', 'addRole'],
    example: '$if[$messageID==123456789012345678]\n$addRole[$userID;$roleID[Member]]\n$endif', implemented: true,
  },
  {
    name: 'OnReactionRemove', key: 'messageReactionRemove', discordEvent: 'messageReactionRemove', category: 'reaction',
    description: 'Runs when a reaction is removed from a message.', descriptionAr: 'يعمل عند إزالة تفاعل.',
    context: C.guildMessage, params: ['message', 'author', 'reaction'],
    functions: ['messageID', 'channelID', 'username', 'sendMessage', 'removeRole'],
    example: '$removeRole[$userID;$roleID[Member]]', implemented: true,
  },
  {
    name: 'OnVoiceJoin', key: 'voiceJoin', discordEvent: 'voiceStateUpdate', category: 'voice',
    description: 'Runs when a member joins a voice channel.', descriptionAr: 'يعمل عند دخول عضو لقناة صوتية.',
    context: C.guildMember, params: ['member', 'channel'],
    functions: ['username', 'channelName', 'channelID', 'sendMessage'],
    example: '$sendMessage[$username joined $channelName]', implemented: true,
  },
  {
    name: 'OnVoiceLeave', key: 'voiceLeave', discordEvent: 'voiceStateUpdate', category: 'voice',
    description: 'Runs when a member leaves a voice channel.', descriptionAr: 'يعمل عند مغادرة قناة صوتية.',
    context: C.guildMember, params: ['member', 'channel'],
    functions: ['username', 'channelID', 'sendMessage'],
    example: '$sendMessage[$username left the voice channel]', implemented: true,
  },
  {
    name: 'OnRoleCreate', key: 'roleCreate', discordEvent: 'roleCreate', category: 'role',
    description: 'Runs when a role is created in the server.', descriptionAr: 'يعمل عند إنشاء رتبة.',
    context: C.guildOnly, params: ['role'],
    functions: ['roleName', 'roleID', 'sendMessage'],
    example: '$sendMessage[Role created: $roleName]', implemented: true,
  },
  {
    name: 'OnRoleDelete', key: 'roleDelete', discordEvent: 'roleDelete', category: 'role',
    description: 'Runs when a role is deleted.', descriptionAr: 'يعمل عند حذف رتبة.',
    context: C.guildOnly, params: ['role'],
    functions: ['roleID', 'sendMessage'],
    example: '$sendMessage[A role was deleted: $roleID]', implemented: true,
  },
  {
    name: 'OnChannelCreate', key: 'channelCreate', discordEvent: 'channelCreate', category: 'channel',
    description: 'Runs when a channel is created.', descriptionAr: 'يعمل عند إنشاء قناة.',
    context: C.guildOnly, params: ['channel'],
    functions: ['channelName', 'channelID', 'sendMessage'],
    example: '$channelSendMessage[$channelID;Channel created!]', implemented: true,
  },
  {
    name: 'OnChannelDelete', key: 'channelDelete', discordEvent: 'channelDelete', category: 'channel',
    description: 'Runs when a channel is deleted.', descriptionAr: 'يعمل عند حذف قناة.',
    context: C.guildOnly, params: ['channel'],
    functions: ['channelName', 'channelID', 'sendMessage'],
    example: '$sendMessage[Channel deleted: $channelName]', implemented: true,
  },
];

export const EVENT_MAP: Record<string, EventDefinition> = Object.fromEntries(EVENTS.map((e) => [e.name, e]));
export const EVENT_BY_KEY: Record<string, EventDefinition> = Object.fromEntries(EVENTS.map((e) => [e.key, e]));

export const EVENT_CATEGORIES = [
  { id: 'lifecycle', title: 'Lifecycle', titleAr: 'دورة التشغيل', icon: 'Power' },
  { id: 'message', title: 'Messages', titleAr: 'الرسائل', icon: 'MessageSquare' },
  { id: 'member', title: 'Members', titleAr: 'الأعضاء', icon: 'Users' },
  { id: 'guild', title: 'Server', titleAr: 'السيرفر', icon: 'Server' },
  { id: 'interaction', title: 'Interactions', titleAr: 'التفاعلات', icon: 'MousePointerClick' },
  { id: 'reaction', title: 'Reactions', titleAr: 'التفاعلات الحرفية', icon: 'Smile' },
  { id: 'voice', title: 'Voice', titleAr: 'الصوت', icon: 'Mic' },
  { id: 'role', title: 'Roles', titleAr: 'الرتب', icon: 'Shield' },
  { id: 'channel', title: 'Channels', titleAr: 'القنوات', icon: 'Hash' },
];

export function eventStats() {
  return {
    total: EVENTS.length,
    implemented: EVENTS.filter((e) => e.implemented).length,
    categories: EVENT_CATEGORIES.map((c) => ({ ...c, count: EVENTS.filter((e) => e.category === c.id).length })),
  };
}

export function searchEvents(query: string): EventDefinition[] {
  const q = query.trim().toLowerCase();
  if (!q) return EVENTS;
  return EVENTS.filter((e) => e.name.toLowerCase().includes(q) || e.description.toLowerCase().includes(q) || e.category.includes(q));
}
