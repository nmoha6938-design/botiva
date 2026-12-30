import { buildFn, BvsRuntimeError, RegisteredFunction, ExecCtx } from '../context';
import { ensureEmbed, hasPort, pushMessage, requireFeature, requirePort } from '../helpers';

type FnMap = Record<string, RegisteredFunction>;
const def = (name: string, meta: Parameters<typeof buildFn>[1], impl: RegisteredFunction['impl']) => buildFn(name, meta, impl);

export function messageFunctions(): FnMap {
  const list: RegisteredFunction[] = [
    def('nomention', { cat: 'core', desc: 'Disables pings for the next message sent by the bot.', returns: 'empty', example: '$nomention' }, (_a, ctx) => { ctx.output.nomention = true; return ''; }),
    def('nl', { cat: 'core', desc: 'Inserts a newline into the message text.', returns: 'empty', example: 'Hello$nlWorld' }, (_a, ctx) => { ctx.output.content += '\n'; return '\n'; }),
    def('args', { cat: 'core', desc: 'Returns all command arguments joined by spaces, or one argument by 1-based index.', params: ['index:number?:1-based argument index'], example: '$args[1]' }, (a, ctx) => {
      const i = a[0] ? Number(a[0]) : NaN;
      if (!a[0]) return ctx.args.join(' ');
      if (!Number.isFinite(i) || i < 1) throw new BvsRuntimeError('BVS104', `$args index must be a positive number, got "${a[0]}".`);
      return ctx.args[i - 1] ?? '';
    }),
    def('argCount', { cat: 'core', desc: 'Returns the number of arguments provided to the command.', example: 'Arguments: $argCount' }, (_a, ctx) => String(ctx.args.length)),
    def('prefix', { cat: 'core', desc: 'Returns the command prefix of the project.', example: 'Prefix: $prefix' }, (_a, ctx) => String(ctx.prefix ?? '')),
    def('commandName', { cat: 'core', desc: 'Returns the name of the command being executed.', example: '$commandName' }, (_a, ctx) => String(ctx.commandName ?? '')),
    def('event', { cat: 'core', desc: 'Returns the name of the current event (message, memberJoin, reactionAdd, ...).', example: 'Event: $event' }, (_a, ctx) => String(ctx.event)),

    def('sendMessage', { cat: 'message', desc: 'Sends a message to the current channel immediately.', params: ['text:text:Message content'], example: '$sendMessage[Welcome $username!]' }, async (a, ctx) => {
      if (ctx.output.usedReply) {
        const reply = requirePort(ctx, 'replyMessage');
        await reply(a[0] ?? '', { embed: ctx.output.embed, components: ctx.output.components, mention: !ctx.output.nomention });
      } else {
        const send = requirePort(ctx, 'sendMessage');
        await send(a[0] ?? '', { embed: ctx.output.embed, components: ctx.output.components, mention: !ctx.output.nomention });
      }
      return '';
    }),
    def('reply', { cat: 'message', desc: 'Replies to the triggering user message instead of sending a new message.', params: ['text:text:Reply content'], example: '$reply[Hello $username!]' }, async (a, ctx) => {
      const reply = requirePort(ctx, 'replyMessage');
      await reply(a[0] ?? '', { embed: ctx.output.embed, components: ctx.output.components, mention: !ctx.output.nomention });
      return '';
    }),
    def('editMessage', { cat: 'message', desc: 'Edits a message sent by the bot.', params: ['messageID:id:Message ID', 'text:text:New content'], example: '$editMessage[$messageID;Updated]' }, async (a, ctx) => {
      await requirePort(ctx, 'editMessage')(a[0], a[1] ?? '');
      return '';
    }),
    def('deleteMessage', { cat: 'message', desc: 'Deletes a message by ID.', params: ['messageID:id?:Defaults to the triggering message'], example: '$deleteMessage[$messageID]' }, async (a, ctx) => {
      const id = a[0] || ctx.message?.id || '';
      if (!id) throw new BvsRuntimeError('BVS104', '$deleteMessage requires a message ID in this context.');
      await requirePort(ctx, 'deleteMessage')(id);
      return '';
    }),
    def('clearMessages', { cat: 'message', desc: 'Bulk deletes recent messages in the current channel (1-100).', params: ['amount:number:Number of messages'], plan: 'premium', permission: 'MANAGE_MESSAGES', example: '$clearMessages[10]' }, async (a, ctx) => {
      const amount = Math.max(1, Math.min(100, Number(a[0]) || 1));
      const n = await requirePort(ctx, 'clearMessages')(amount);
      return String(n);
    }),
    def('channelSendMessage', { cat: 'message', desc: 'Sends a message to another channel by ID.', params: ['channelID:id:Target channel ID', 'text:text:Message content'], example: '$channelSendMessage[$channelID;Hello!]' }, async (a, ctx) => {
      await requirePort(ctx, 'channelSendMessage')(a[0], a[1] ?? '');
      return '';
    }),
    def('sendDM', { cat: 'message', desc: 'Sends a direct message to a user.', params: ['userID:id:Target user ID', 'text:text:Message content'], plan: 'premium', example: '$sendDM[$userID;You have a warning]' }, async (a, ctx) => {
      await requirePort(ctx, 'sendDM')(a[0], a[1] ?? '');
      return '';
    }),
    def('sendEmbed', { cat: 'message', desc: 'Sends an embed to a channel.', params: ['channelID:id:Target channel ID', 'title:text:Embed title', 'description:text:Embed description', 'color:hex:Embed color'], plan: 'premium', example: '$sendEmbed[$channelID;Title;Description;#8B5CF6]' }, async (a, ctx) => {
      await requirePort(ctx, 'channelSendMessage')(a[0], '', { title: a[1] ?? '', description: a[2] ?? '', color: a[3] ?? '#8B5CF6', fields: [] });
      return '';
    }),
    def('addReactions', { cat: 'message', desc: 'Adds one or more reactions to the triggering message.', params: ['emojis:text:Semicolon separated emojis'], plan: 'premium', feature: 'interactions.advanced', example: '$addReactions[✅;❌]' }, async (a, ctx) => {
      await requirePort(ctx, 'addReactions')(a);
      return '';
    }),
    def('removeReaction', { cat: 'message', desc: 'Removes a reaction from a message.', params: ['messageID:id:Message ID', 'emoji:emoji:Emoji to remove'], plan: 'premium', feature: 'interactions.advanced', example: '$removeReaction[$messageID;✅]' }, async (a, ctx) => {
      await requirePort(ctx, 'removeReaction')(a[0], a[1] ?? '');
      return '';
    }),
    def('pinMessage', { cat: 'message', desc: 'Pins a message in the current channel.', params: ['messageID:id?:Defaults to triggering message'], permission: 'MANAGE_MESSAGES', example: '$pinMessage[$messageID]' }, async (a, ctx) => {
      await requirePort(ctx, 'pinMessage')(a[0] || ctx.message?.id || '');
      return '';
    }),
    def('unpinMessage', { cat: 'message', desc: 'Unpins a message in the current channel.', params: ['messageID:id?:Defaults to triggering message'], permission: 'MANAGE_MESSAGES', example: '$unpinMessage[$messageID]' }, async (a, ctx) => {
      await requirePort(ctx, 'unpinMessage')(a[0] || ctx.message?.id || '');
      return '';
    }),
    def('fetchMessage', { cat: 'message', desc: 'Fetches a message and returns its content.', params: ['messageID:id:Message ID'], example: '$fetchMessage[$messageID]' }, async (a, ctx) => {
      const m = await requirePort(ctx, 'fetchMessage')(a[0]);
      return m?.content ?? '';
    }),
    def('messageID', { cat: 'message', desc: 'Returns the ID of the triggering message.', example: '$messageID' }, (_a, ctx) => ctx.message?.id ?? ''),
    def('messageContent', { cat: 'message', desc: 'Returns the raw content of the triggering message.', example: '$messageContent' }, (_a, ctx) => ctx.message?.content ?? ''),

    // ---- Embed builder ----
    def('title', { cat: 'embed', desc: 'Sets the title of the embed being built.', params: ['text:text:Embed title'], example: '$title[Welcome to BOTIVA]' }, (a, ctx) => { ensureEmbed(ctx).title = a[0] ?? ''; return ''; }),
    def('description', { cat: 'embed', desc: 'Sets the description of the embed being built.', params: ['text:text:Embed description'], example: '$description[Hello $username!]' }, (a, ctx) => { ensureEmbed(ctx).description = a[0] ?? ''; return ''; }),
    def('color', { cat: 'embed', desc: 'Sets the embed color (hex).', params: ['hex:hex:Hex color like #8B5CF6'], example: '$color[#8B5CF6]' }, (a, ctx) => { ensureEmbed(ctx).color = a[0] ?? '#8B5CF6'; return ''; }),
    def('footer', { cat: 'embed', desc: 'Sets the embed footer text.', params: ['text:text:Footer text'], example: '$footer[Powered by BOTIVA]' }, (a, ctx) => { ensureEmbed(ctx).footer = a[0] ?? ''; return ''; }),
    def('footerIcon', { cat: 'embed', desc: 'Sets the embed footer icon URL.', params: ['url:url:Image URL'], example: '$footerIcon[https://example.com/icon.png]' }, (a, ctx) => { ensureEmbed(ctx).footerIcon = a[0] ?? ''; return ''; }),
    def('author', { cat: 'embed', desc: 'Sets the embed author name.', params: ['text:text:Author name'], example: '$author[BOTIVA]' }, (a, ctx) => { ensureEmbed(ctx).author = a[0] ?? ''; return ''; }),
    def('authorIcon', { cat: 'embed', desc: 'Sets the embed author icon URL.', params: ['url:url:Image URL'], example: '$authorIcon[$userAvatar]' }, (a, ctx) => { ensureEmbed(ctx).authorIcon = a[0] ?? ''; return ''; }),
    def('thumbnail', { cat: 'embed', desc: 'Sets the embed thumbnail URL.', params: ['url:url:Image URL'], example: '$thumbnail[$userAvatar]' }, (a, ctx) => { ensureEmbed(ctx).thumbnail = a[0] ?? ''; return ''; }),
    def('image', { cat: 'embed', desc: 'Sets the embed image URL.', params: ['url:url:Image URL'], example: '$image[https://example.com/banner.png]' }, (a, ctx) => { ensureEmbed(ctx).image = a[0] ?? ''; return ''; }),
    def('field', { cat: 'embed', desc: 'Adds a field to the embed.', params: ['name:text:Field name', 'value:text:Field value', 'inline:boolean?:true or false'], example: '$field[Balance;$get[balance];true]' }, (a, ctx) => {
      const e = ensureEmbed(ctx);
      if (e.fields.length >= 25) throw new BvsRuntimeError('BVS104', 'An embed can contain at most 25 fields.');
      e.fields.push({ name: a[0] ?? '', value: a[1] ?? '', inline: String(a[2]).toLowerCase() === 'true' });
      return '';
    }),
    def('addField', { cat: 'embed', desc: 'Alias of $field — adds a field to the embed.', params: ['name:text:Field name', 'value:text:Field value', 'inline:boolean?:true or false'], example: '$addField[Status;Online;true]' }, (a, ctx) => {
      const e = ensureEmbed(ctx);
      if (e.fields.length >= 25) throw new BvsRuntimeError('BVS104', 'An embed can contain at most 25 fields.');
      e.fields.push({ name: a[0] ?? '', value: a[1] ?? '', inline: String(a[2]).toLowerCase() === 'true' });
      return '';
    }),
    def('timestamp', { cat: 'embed', desc: 'Adds the current timestamp to the embed.', example: '$timestamp' }, (_a, ctx) => { ensureEmbed(ctx).timestamp = true; return ''; }),
    def('setEmbedURL', { cat: 'embed', desc: 'Sets the URL of the embed title.', params: ['url:url:Embed URL'], example: '$setEmbedURL[https://botiva.example.com]' }, (a, ctx) => { ensureEmbed(ctx).url = a[0] ?? ''; return ''; }),
    def('clearEmbed', { cat: 'embed', desc: 'Clears the embed currently being built.', example: '$clearEmbed' }, (_a, ctx) => { ctx.output.embed = null; return ''; }),
  ];

  // avoid unused import warnings
  void requireFeature; void hasPort; void pushMessage;
  const map: FnMap = {};
  for (const f of list) map[f.name] = f;
  return map;
}
