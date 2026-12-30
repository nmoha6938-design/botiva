import {
  buildFn, BvsRuntimeError, ExecCtx, RegisteredFunction, ButtonSpec, SelectSpec, ModalInputSpec,
  ComponentSpec, OutputBuffer,
} from '../context';
import { hasPort, pushMessage, requireFeature, requirePort } from '../helpers';

const def = (name: string, meta: Parameters<typeof buildFn>[1], impl: RegisteredFunction['impl']) => buildFn(name, meta, impl);

function buttonStyle(input: string): number {
  const map: Record<string, number> = { primary: 1, '1': 1, blurple: 1, secondary: 2, '2': 2, grey: 2, gray: 2, success: 3, '3': 3, green: 3, danger: 4, '4': 4, red: 4, link: 5, '5': 5 };
  return map[String(input ?? '').trim().toLowerCase()] ?? 2;
}

function takeComponents(ctx: ExecCtx): ComponentSpec[] {
  const comps = ctx.output.components.splice(0);
  return comps;
}

async function respond(ctx: ExecCtx, text: string, update: boolean): Promise<string> {
  const embed = ctx.output.embed;
  const components = takeComponents(ctx);
  const ephemeral = ctx.output.ephemeral;
  if (update) {
    const has = hasPort(ctx, 'interactionUpdate');
    if (has) await requirePort(ctx, 'interactionUpdate')(text, { embed, components });
    pushMessage(ctx, { kind: 'update', content: text, embed, components, ephemeral, simulated: !has });
  } else {
    const has = hasPort(ctx, 'interactionReply');
    if (has) await requirePort(ctx, 'interactionReply')(text, { embed, components, ephemeral });
    pushMessage(ctx, { kind: 'interaction', content: text, embed, components, ephemeral, simulated: !has });
  }
  ctx.output.interactionReplied = true;
  return '';
}

export function interactionFunctions(): RegisteredFunction[] {
  return [
    def('addButton', { cat: 'interaction', desc: 'Adds a button to the next interaction reply. Styles: primary, secondary, success, danger, link.', params: ['style:text:Button style', 'customID:text:Unique component ID', 'label:text:Button label', 'disabled:boolean?:true to disable'], plan: 'premium', feature: 'interactions.advanced', example: '$addButton[primary;confirm_yes;Confirm]\n$interactionReply[Are you sure?]', related: ['addSelectMenu', 'interactionReply', 'buttonID'] }, (a, ctx) => {
      const spec: ButtonSpec = { kind: 'button', style: buttonStyle(a[0]), customId: a[1] ?? '', label: a[2] ?? '', disabled: String(a[3] ?? '').toLowerCase() === 'true' };
      if (!spec.customId) throw new BvsRuntimeError('BVS104', '$addButton requires a customID.');
      ctx.output.components.push(spec);
      return '';
    }),
    def('addSelectMenu', { cat: 'interaction', desc: 'Adds a string select menu to the next interaction reply.', params: ['customID:text:Unique component ID', 'placeholder:text?:Placeholder text'], plan: 'premium', feature: 'interactions.advanced', example: '$addSelectMenu[ticket_select;Choose a category]\n$addSelectOption[General;general;General support]\n$interactionReply[Select a category]', related: ['addSelectOption', 'selectedValue', 'interactionReply'] }, (a, ctx) => {
      const spec: SelectSpec = { kind: 'select', customId: a[0] ?? '', placeholder: a[1] ?? 'Select an option', options: [] };
      if (!spec.customId) throw new BvsRuntimeError('BVS104', '$addSelectMenu requires a customID.');
      ctx.output.components.push(spec);
      return '';
    }),
    def('addSelectOption', { cat: 'interaction', desc: 'Adds an option to the last select menu created with $addSelectMenu.', params: ['label:text:Option label', 'value:text:Option value', 'description:text?:Option description'], plan: 'premium', feature: 'interactions.advanced', example: '$addSelectMenu[ticket_select]\n$addSelectOption[General;general;General support]\n$addSelectOption[Help;help;Help]\n$interactionReply[Select a category]', related: ['addSelectMenu'] }, (a, ctx) => {
      const last = [...ctx.output.components].reverse().find((c) => c.kind === 'select') as SelectSpec | undefined;
      if (!last) throw new BvsRuntimeError('BVS104', '$addSelectOption must follow $addSelectMenu.');
      last.options.push({ label: a[0] ?? '', value: a[1] ?? a[0] ?? '', description: a[2] ?? '' });
      return '';
    }),
    def('addModal', { cat: 'interaction', desc: 'Creates a modal (shown automatically when the script finishes, if the interaction has not been answered).', params: ['customID:text:Modal ID', 'title:text:Modal title'], plan: 'premium', feature: 'interactions.advanced', example: '$addModal[feedback;Send feedback]\n$addTextInput[message;Your message;paragraph;true]', related: ['addTextInput', 'modalValue'] }, (a, ctx) => {
      ctx.output.modal = { kind: 'modal', customId: a[0] ?? '', title: a[1] ?? 'Modal', inputs: [] };
      return '';
    }),
    def('addTextInput', { cat: 'interaction', desc: 'Adds a text input to the modal. Style is short (default) or paragraph; withModal adds it.', params: ['customID:text:Input ID', 'label:text:Input label', 'style:text?:short | paragraph', 'required:boolean?:default true'], plan: 'premium', feature: 'interactions.advanced', example: '$addModal[feedback;Send feedback]\n$addTextInput[message;Your message;paragraph;true]', related: ['addModal', 'modalValue'] }, (a, ctx) => {
      if (!ctx.output.modal) throw new BvsRuntimeError('BVS104', '$addTextInput must follow $addModal.');
      const styleRaw = String(a[2] ?? 'short').toLowerCase();
      const input: ModalInputSpec = { customId: a[0] ?? '', label: a[1] ?? '', style: styleRaw === 'paragraph' || styleRaw === '2' ? 2 : 1, required: String(a[3] ?? 'true').toLowerCase() !== 'false' };
      ctx.output.modal.inputs.push(input);
      return '';
    }),
    def('interactionReply', { cat: 'interaction', desc: 'Replies to the current interaction (with the pending embed and components).', params: ['text:text:Reply text'], plan: 'premium', feature: 'interactions.advanced', example: '$interactionReply[Done!]', related: ['interactionUpdate', 'followUp', 'editReply', 'deferReply'] }, (a, ctx) => respond(ctx, a[0] ?? '', false)),
    def('interactionUpdate', { cat: 'interaction', desc: 'Edits the message the component belongs to.', params: ['text:text:New content'], plan: 'premium', feature: 'interactions.advanced', example: '$interactionUpdate[Updated!]', related: ['interactionReply'] }, (a, ctx) => respond(ctx, a[0] ?? '', true)),
    def('deferReply', { cat: 'interaction', desc: 'Acknowledges the interaction with a loading state (you have 15 minutes to send the real reply).', plan: 'premium', feature: 'interactions.advanced', example: '$deferReply\n$httpGet[https://example.com]\n$editReply[Done]', related: ['editReply', 'deferUpdate'] }, async (_a, ctx) => {
      if (hasPort(ctx, 'deferReply')) await requirePort(ctx, 'deferReply')();
      ctx.output.interactionDeferred = true; ctx.output.interactionReplied = true;
      return '';
    }),
    def('deferUpdate', { cat: 'interaction', desc: 'Acknowledges a component interaction without changing the message.', plan: 'premium', feature: 'interactions.advanced', example: '$deferUpdate', related: ['deferReply'] }, async (_a, ctx) => {
      if (hasPort(ctx, 'deferUpdate')) await requirePort(ctx, 'deferUpdate')();
      ctx.output.interactionDeferred = true; ctx.output.interactionReplied = true;
      return '';
    }),
    def('followUp', { cat: 'interaction', desc: 'Sends an additional message after the initial interaction reply.', params: ['text:text:Message text'], plan: 'premium', feature: 'interactions.advanced', example: '$followUp[One more thing...]', related: ['interactionReply', 'editReply'] }, async (a, ctx) => {
      const embed = ctx.output.embed; const components = takeComponents(ctx); const ephemeral = ctx.output.ephemeral;
      const has = hasPort(ctx, 'followUp');
      if (has) await requirePort(ctx, 'followUp')(a[0] ?? '', { embed, ephemeral });
      pushMessage(ctx, { kind: 'interaction', content: a[0] ?? '', embed, components, ephemeral, simulated: !has });
      return '';
    }),
    def('editReply', { cat: 'interaction', desc: 'Edits the original interaction reply (after $deferReply).', params: ['text:text:New content'], plan: 'premium', feature: 'interactions.advanced', example: '$editReply[Finished]', related: ['deferReply', 'deleteReply'] }, async (a, ctx) => {
      const embed = ctx.output.embed; const components = takeComponents(ctx);
      const has = hasPort(ctx, 'editReply');
      if (has) await requirePort(ctx, 'editReply')(a[0] ?? '', { embed, components });
      pushMessage(ctx, { kind: 'update', content: a[0] ?? '', embed, components, simulated: !has });
      return '';
    }),
    def('deleteReply', { cat: 'interaction', desc: 'Deletes the original interaction reply.', plan: 'premium', feature: 'interactions.advanced', example: '$deleteReply', related: ['editReply'] }, async (_a, ctx) => {
      if (hasPort(ctx, 'deleteReply')) await requirePort(ctx, 'deleteReply')();
      return '';
    }),
    def('selectedValue', { cat: 'interaction', desc: 'Returns the value chosen in the select menu that triggered OnSelectMenu.', returns: 'text', plan: 'premium', feature: 'interactions.advanced', example: '$selectedValue', related: ['addSelectMenu', 'OnSelectMenu'] }, (_a, ctx) => ctx.interaction?.selectedValue ?? (ctx.interaction?.values ?? [])[0] ?? ''),
    def('buttonID', { cat: 'interaction', desc: 'Returns the custom ID of the button that triggered OnButtonClick.', returns: 'text', plan: 'premium', feature: 'interactions.advanced', example: '$buttonID', related: ['modalValue', 'OnButtonClick'] }, (_a, ctx) => ctx.interaction?.buttonId ?? ctx.interaction?.customId ?? ''),
    def('modalValue', { cat: 'interaction', desc: 'Returns the value typed into a modal text input.', params: ['customID:text:Input ID from $addTextInput'], returns: 'text', plan: 'premium', feature: 'interactions.advanced', example: '$modalValue[message]', related: ['addModal', 'addTextInput', 'OnModalSubmit'] }, (a, ctx) => ctx.interaction?.modalValues?.[a[0] ?? ''] ?? ''),
    def('ephemeral', { cat: 'interaction', desc: 'Makes the next output visible only to the user who triggered it.', plan: 'premium', feature: 'interactions.advanced', example: '$ephemeral\n$sendMessage[Only you can see this]' }, (_a, ctx) => { ctx.output.ephemeral = true; return ''; }),
  ];
}

export function utilityFunctions(): RegisteredFunction[] {
  return [
    def('randomString', { cat: 'utility', desc: 'Returns a random alphanumeric string.', params: ['length:number:Number of characters (1-256)'], returns: 'text', example: '$randomString[8]' }, (a, ctx) => {
      const n = Math.min(256, Math.max(1, Math.floor(Number(a[0]) || 8)));
      const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
      let out = '';
      for (let i = 0; i < n; i++) { const r = ctx.random ? ctx.random() : Math.random(); out += chars[Math.floor(r * chars.length)]; }
      return out;
    }),
    def('randomEmoji', { cat: 'utility', desc: 'Returns a random emoji.', returns: 'text', example: '$randomEmoji' }, (_a, ctx) => {
      const list = ['😀', '🎉', '🔥', '✨', '💜', '🚀', '⚡', '🌙', '💡', '🎯', '🛡️', '🏆', '💎', '🤖', '🌟', '😎'];
      const r = ctx.random ? ctx.random() : Math.random();
      return list[Math.floor(r * list.length)];
    }),
    def('encodeURI', { cat: 'utility', desc: 'URL-encodes text.', params: ['text:text:Text to encode'], returns: 'text', example: '$encodeURI[a b&c]', output: 'a%20b%26c' }, (a) => encodeURIComponent(a[0] ?? '')),
    def('decodeURI', { cat: 'utility', desc: 'Decodes URL-encoded text.', params: ['text:text:Text to decode'], returns: 'text', example: '$decodeURI[a%20b]', output: 'a b', errors: ['BVS104 malformed input'] }, (a) => {
      try { return decodeURIComponent(a[0] ?? ''); } catch { throw new BvsRuntimeError('BVS104', '$decodeURI received malformed percent-encoding.'); }
    }),
    def('base64Encode', { cat: 'utility', desc: 'Encodes text as Base64.', params: ['text:text:Text to encode'], returns: 'text', example: '$base64Encode[BOTIVA]', output: 'Qk9USVZB' }, (a) => Buffer.from(a[0] ?? '', 'utf8').toString('base64')),
    def('base64Decode', { cat: 'utility', desc: 'Decodes Base64 text.', params: ['text:text:Base64 text'], returns: 'text', example: '$base64Decode[Qk9USVZB]', output: 'BOTIVA' }, (a) => Buffer.from(a[0] ?? '', 'base64').toString('utf8')),
    def('jsonParse', { cat: 'utility', desc: 'Parses JSON text and reads a dot/bracket path (e.g. data.items[0].name).', params: ['text:text:JSON text', 'path:text?:Path to read'], returns: 'text', example: '$jsonParse[{"user":{"name":"BOTIVA"}};user.name]', output: 'BOTIVA', errors: ['BVS104 invalid JSON or path'] }, (a) => {
      let data: unknown;
      try { data = JSON.parse(a[0] ?? ''); } catch { throw new BvsRuntimeError('BVS104', '$jsonParse received invalid JSON.'); }
      const path = a[1] ?? '';
      if (!path) return typeof data === 'string' ? data : JSON.stringify(data);
      for (const rawPart of path.split('.')) {
        const parts = rawPart.match(/[^[\]]+/g) ?? [];
        for (const p of parts) {
          if (data === null || data === undefined) return '';
          const key = /^\d+$/.test(p) ? Number(p) : p;
          data = (data as any)[key as any];
        }
      }
      if (data === null || data === undefined) return '';
      return typeof data === 'object' ? JSON.stringify(data) : String(data);
    }),
    def('jsonStringify', { cat: 'utility', desc: 'Returns a compact JSON representation of the value.', params: ['value:text:Value to stringify'], returns: 'text', example: '$jsonStringify[BOTIVA]', output: '"BOTIVA"' }, (a) => JSON.stringify(a[0] ?? '')),
    def('httpGet', { cat: 'utility', desc: 'Performs a GET request (SSRF protected, HTTPS/HTTP, 10s timeout) and returns the response body.', params: ['url:text:Absolute http(s) URL'], returns: 'text', plan: 'premium', feature: 'http.advanced', example: '$httpGet[https://api.example.com/status]', related: ['httpPost'], errors: ['BVS101 Premium required', 'BVS104 blocked domain / HTTP error'] }, async (a, ctx) => {
      requireFeature(ctx, 'http.advanced');
      if (!ctx.fetchHttp) throw new BvsRuntimeError('BVS104', 'HTTP requests are not available in this context.');
      const res = await ctx.fetchHttp(a[0] ?? '', { method: 'GET' });
      if (res.status >= 400) throw new BvsRuntimeError('BVS104', `HTTP request failed with status ${res.status}.`);
      return res.body;
    }),
    def('httpPost', { cat: 'utility', desc: 'Performs a POST request with a text body and returns the response body.', params: ['url:text:Absolute http(s) URL', 'body:text:Request body'], returns: 'text', plan: 'premium', feature: 'http.advanced', example: '$httpPost[https://api.example.com/hook;{"ok":true}]', related: ['httpGet'] }, async (a, ctx) => {
      requireFeature(ctx, 'http.advanced');
      if (!ctx.fetchHttp) throw new BvsRuntimeError('BVS104', 'HTTP requests are not available in this context.');
      const res = await ctx.fetchHttp(a[0] ?? '', { method: 'POST', body: a[1] ?? '', headers: { 'content-type': 'application/json' } });
      if (res.status >= 400) throw new BvsRuntimeError('BVS104', `HTTP request failed with status ${res.status}.`);
      return res.body;
    }),
    def('botPing', { cat: 'utility', desc: 'Returns the Discord gateway ping in milliseconds.', returns: 'number', example: '$botPing' }, (_a, ctx) => String(ctx.botInfo?.ping ?? 0)),
    def('botLatency', { cat: 'utility', desc: 'Returns the API latency in milliseconds.', returns: 'number', example: '$botLatency' }, (_a, ctx) => String(ctx.botInfo?.latency ?? ctx.botInfo?.ping ?? 0)),
    def('botUptime', { cat: 'utility', desc: 'Returns the bot uptime in seconds.', returns: 'number', example: '$botUptime' }, (_a, ctx) => String(Math.floor((ctx.botInfo?.uptimeMs ?? 0) / 1000))),
    def('botGuildCount', { cat: 'utility', desc: 'Returns the number of servers the bot is in.', returns: 'number', example: '$botGuildCount' }, (_a, ctx) => String(ctx.botInfo?.guildCount ?? ctx.guild ? ctx.botInfo?.guildCount ?? 1 : 0)),
    def('botUserCount', { cat: 'utility', desc: 'Returns the number of users the bot can see.', returns: 'number', example: '$botUserCount' }, (_a, ctx) => String(ctx.botInfo?.userCount ?? 0)),
  ];
}

export type { OutputBuffer };
