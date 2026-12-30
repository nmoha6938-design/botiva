import { buildFn, BvsRuntimeError, ExecCtx, RegisteredFunction } from '../context';
import { asNumber, requirePort, requireFeature } from '../helpers';
import { fmtNum } from './logic';

const def = (name: string, meta: Parameters<typeof buildFn>[1], impl: RegisteredFunction['impl']) => buildFn(name, meta, impl);

function store(ctx: ExecCtx) {
  if (!ctx.store) throw new BvsRuntimeError('BVS104', 'Persistent storage is not available in this context.');
  return ctx.store;
}

async function readVar(ctx: ExecCtx, name: string): Promise<string | undefined> {
  if (ctx.vars.has(name)) return ctx.vars.get(name);
  return store(ctx).getVar('global', ctx.projectId, name);
}

function guardPerm(ctx: ExecCtx, perm: string): void {
  const perms = ctx.author.permissions.map((p) => p.toUpperCase());
  const isOwner = ctx.guild ? ctx.guild.ownerId === ctx.author.id : false;
  if (!isOwner && !perms.includes('ADMINISTRATOR') && !perms.includes(perm.toUpperCase())) {
    throw new BvsRuntimeError('BVS105', `Missing Discord permission: ${perm}.`);
  }
}

function targetUser(ctx: ExecCtx, arg: string | undefined): string {
  return (arg && arg.trim()) || ctx.author.id;
}

export function dataFunctions(): RegisteredFunction[] {
  return [
    // ---------------- VARIABLES ----------------
    def('var', { cat: 'variables', desc: 'Returns the value of a variable (local scope first, then global project scope).', params: ['name:text:Variable name'], returns: 'text', example: '$setVar[count;5]\n$var[count]', output: '5', related: ['get', 'setVar', 'let'] }, async (a, ctx) => (await readVar(ctx, a[0] ?? '')) ?? ''),
    def('get', { cat: 'variables', desc: 'Reads a variable: local variables first, then stored project variables.', params: ['name:text:Variable name'], returns: 'text | undefined', example: '$let[balance;150]\n$get[balance]', output: '150', related: ['var', 'let', 'set'] }, async (a, ctx) => (await readVar(ctx, a[0] ?? '')) ?? ''),
    def('let', { cat: 'variables', desc: 'Creates or updates a local variable for the current execution only.', params: ['name:text:Variable name', 'value:text:Value'], example: '$let[user;$username]', related: ['get', 'setVar'] }, (a, ctx) => {
      const name = a[0] ?? '';
      if (!name) throw new BvsRuntimeError('BVS104', '$let requires a variable name.');
      ctx.vars.set(name, a[1] ?? '');
      return '';
    }),
    def('setVar', { cat: 'variables', desc: 'Stores a global (project) variable persisted in the database.', params: ['name:text:Variable name', 'value:text:Value'], example: '$setVar[count;5]', related: ['get', 'deleteVar', 'globalVar'] }, async (a, ctx) => {
      const name = a[0] ?? '';
      if (!name) throw new BvsRuntimeError('BVS104', '$setVar requires a variable name.');
      await store(ctx).setVar('global', ctx.projectId, name, a[1] ?? '');
      return '';
    }),
    def('set', { cat: 'variables', desc: 'Alias of $setVar: stores a global (project) variable.', params: ['name:text:Variable name', 'value:text:Value'], example: '$set[prefix;!]', related: ['setVar', 'get'] }, async (a, ctx) => {
      const name = a[0] ?? '';
      if (!name) throw new BvsRuntimeError('BVS104', '$set requires a variable name.');
      await store(ctx).setVar('global', ctx.projectId, name, a[1] ?? '');
      return '';
    }),
    def('deleteVar', { cat: 'variables', desc: 'Deletes a local and global variable.', params: ['name:text:Variable name'], example: '$deleteVar[count]', related: ['resetVar', 'setVar'] }, async (a, ctx) => {
      const name = a[0] ?? '';
      ctx.vars.delete(name);
      await store(ctx).deleteVar('global', ctx.projectId, name);
      return '';
    }),
    def('resetVar', { cat: 'variables', desc: 'Alias of $deleteVar: removes the variable from local and global scope.', params: ['name:text:Variable name'], related: ['deleteVar'] }, async (a, ctx) => {
      ctx.vars.delete(a[0] ?? '');
      await store(ctx).deleteVar('global', ctx.projectId, a[0] ?? '');
      return '';
    }),
    def('globalVar', { cat: 'variables', desc: 'Reads a variable shared by every server where the bot runs.', params: ['name:text:Variable name'], returns: 'text', example: '$globalVar[announcement]', related: ['setGlobalVar', 'serverVar'] }, async (a, ctx) => (await store(ctx).getVar('global', ctx.projectId, a[0] ?? '')) ?? ''),
    def('setGlobalVar', { cat: 'variables', desc: 'Writes a variable shared by every server where the bot runs.', params: ['name:text:Variable name', 'value:text:Value'], example: '$setGlobalVar[announcement;Maintenance tonight]', related: ['globalVar'] }, async (a, ctx) => { await store(ctx).setVar('global', ctx.projectId, a[0] ?? '', a[1] ?? ''); return ''; }),
    def('serverVar', { cat: 'variables', desc: 'Reads a variable scoped to the current Discord server.', params: ['name:text:Variable name'], returns: 'text', example: '$serverVar[welcomeChannel]', related: ['setServerVar', 'userVar'] }, async (a, ctx) => {
      if (!ctx.guild) throw new BvsRuntimeError('BVS104', '$serverVar requires a server context.');
      return (await store(ctx).getVar('server', ctx.guild.id, a[0] ?? '')) ?? '';
    }),
    def('setServerVar', { cat: 'variables', desc: 'Writes a variable scoped to the current Discord server.', params: ['name:text:Variable name', 'value:text:Value'], example: '$setServerVar[welcomeChannel;$channelID]', related: ['serverVar'] }, async (a, ctx) => {
      if (!ctx.guild) throw new BvsRuntimeError('BVS104', '$setServerVar requires a server context.');
      await store(ctx).setVar('server', ctx.guild.id, a[0] ?? '', a[1] ?? '');
      return '';
    }),
    def('userVar', { cat: 'variables', desc: 'Reads a variable scoped to a user (defaults to the command author).', params: ['name:text:Variable name', 'userID:snowflake?:Target user ID'], returns: 'text', example: '$userVar[points]', related: ['setUserVar', 'serverVar'] }, async (a, ctx) => (await store(ctx).getVar('user', `${ctx.projectId}:${targetUser(ctx, a[1])}`, a[0] ?? '')) ?? ''),
    def('setUserVar', { cat: 'variables', desc: 'Writes a variable scoped to a user (defaults to the command author).', params: ['name:text:Variable name', 'value:text:Value', 'userID:snowflake?:Target user ID'], example: '$setUserVar[points;10]', related: ['userVar'] }, async (a, ctx) => { await store(ctx).setVar('user', `${ctx.projectId}:${targetUser(ctx, a[2])}`, a[0] ?? '', a[1] ?? ''); return ''; }),
    def('incrementVar', { cat: 'variables', desc: 'Adds an amount to a numeric variable (local or global).', params: ['name:text:Variable name', 'amount:number?:Amount to add (default 1)'], returns: 'number', example: '$setVar[count;0]\n$incrementVar[count;5]\n$get[count]', output: '5', related: ['decrementVar', 'get'] }, async (a, ctx) => {
      const name = a[0] ?? '';
      const cur = Number((await readVar(ctx, name)) ?? '0') || 0;
      const next = fmtNum(cur + (a.length > 1 ? asNumber(a[1], 'amount') : 1));
      if (ctx.vars.has(name)) ctx.vars.set(name, next); else await store(ctx).setVar('global', ctx.projectId, name, next);
      return next;
    }),
    def('decrementVar', { cat: 'variables', desc: 'Subtracts an amount from a numeric variable (local or global).', params: ['name:text:Variable name', 'amount:number?:Amount to subtract (default 1)'], returns: 'number', example: '$setVar[count;5]\n$decrementVar[count;2]', output: '3', related: ['incrementVar'] }, async (a, ctx) => {
      const name = a[0] ?? '';
      const cur = Number((await readVar(ctx, name)) ?? '0') || 0;
      const next = fmtNum(cur - (a.length > 1 ? asNumber(a[1], 'amount') : 1));
      if (ctx.vars.has(name)) ctx.vars.set(name, next); else await store(ctx).setVar('global', ctx.projectId, name, next);
      return next;
    }),

    // ----- Arrays / objects (stored as JSON text; values are handled by the AST/JSON) -----
    def('array', { cat: 'variables', desc: 'Creates an array from the given values and returns it as JSON text.', params: ['values:text:Array items'], returns: 'array', plan: 'premium', feature: 'bvs.advanced', example: '$setVar[list;$array[apple;banana;cherry]]\n$arrayGet[$get[list];2]', output: 'banana', related: ['arrayGet', 'arrayLength', 'arrayPush', 'jsonParse'] }, (a) => JSON.stringify(a)),
    def('arrayGet', { cat: 'variables', desc: 'Returns the Nth item (1-based) of an array stored as JSON text.', params: ['array:array:Array value', 'index:number:1-based position'], returns: 'text', plan: 'premium', feature: 'bvs.advanced', example: '$arrayGet[$get[list];1]', related: ['array', 'arrayLength'] }, (a) => {
      const arr = JSON.parse(a[0] || '[]') as unknown[];
      const i = Number(a[1]) - 1;
      if (!Number.isInteger(i) || i < 0 || i >= arr.length) throw new BvsRuntimeError('BVS104', '$arrayGet index out of range.');
      return typeof arr[i] === 'string' ? (arr[i] as string) : JSON.stringify(arr[i]);
    }),
    def('arrayLength', { cat: 'variables', desc: 'Returns the number of items in an array stored as JSON text.', params: ['array:array:Array value'], returns: 'number', plan: 'premium', feature: 'bvs.advanced', example: '$arrayLength[$get[list]]', related: ['array', 'arrayGet'] }, (a) => {
      const arr = JSON.parse(a[0] || '[]') as unknown[];
      return String(arr.length);
    }),
    def('arrayPush', { cat: 'variables', desc: 'Appends a value to an array stored as JSON text and returns the new array.', params: ['array:array:Array value', 'value:text:Value to append'], returns: 'array', plan: 'premium', feature: 'bvs.advanced', example: '$setVar[list;$arrayPush[$get[list];date]]', related: ['array', 'arrayGet'] }, (a) => {
      const arr = JSON.parse(a[0] || '[]') as unknown[];
      arr.push(a[1] ?? '');
      return JSON.stringify(arr);
    }),

    // ---------------- ECONOMY ----------------
    def('balance', { cat: 'economy', desc: 'Returns the balance of a user (defaults to the command author).', params: ['userID:snowflake?:User ID'], returns: 'number', plan: 'premium', feature: 'economy.advanced', example: '$balance', related: ['addBalance', 'setBalance', 'leaderboard'] }, async (a, ctx) => {
      const eco = store(ctx).economy;
      if (!eco) throw new BvsRuntimeError('BVS104', 'Economy storage is not available in this context.');
      return String(await eco.get(ctx.projectId, targetUser(ctx, a[0])));
    }),
    def('addBalance', { cat: 'economy', desc: 'Adds an amount to a user balance.', params: ['userID:snowflake:User ID', 'amount:number:Amount to add'], returns: 'number', plan: 'premium', feature: 'economy.advanced', example: '$addBalance[$userID;50]', related: ['removeBalance', 'balance'] }, async (a, ctx) => {
      const eco = store(ctx).economy;
      if (!eco) throw new BvsRuntimeError('BVS104', 'Economy storage is not available in this context.');
      const amount = asNumber(a[1], 'amount');
      if (amount < 0) throw new BvsRuntimeError('BVS104', '$addBalance amount cannot be negative.');
      return String(await eco.add(ctx.projectId, targetUser(ctx, a[0]), amount));
    }),
    def('removeBalance', { cat: 'economy', desc: 'Removes an amount from a user balance (never goes negative).', params: ['userID:snowflake:User ID', 'amount:number:Amount to remove'], returns: 'number', plan: 'premium', feature: 'economy.advanced', example: '$removeBalance[$userID;20]', related: ['addBalance', 'balance'] }, async (a, ctx) => {
      const eco = store(ctx).economy;
      if (!eco) throw new BvsRuntimeError('BVS104', 'Economy storage is not available in this context.');
      const amount = asNumber(a[1], 'amount');
      if (amount < 0) throw new BvsRuntimeError('BVS104', '$removeBalance amount cannot be negative.');
      return String(await eco.add(ctx.projectId, targetUser(ctx, a[0]), -amount));
    }),
    def('setBalance', { cat: 'economy', desc: 'Sets a user balance to an exact value.', params: ['userID:snowflake:User ID', 'amount:number:New balance'], returns: 'number', plan: 'premium', feature: 'economy.advanced', example: '$setBalance[$userID;100]', related: ['balance', 'addBalance'] }, async (a, ctx) => {
      const eco = store(ctx).economy;
      if (!eco) throw new BvsRuntimeError('BVS104', 'Economy storage is not available in this context.');
      return String(await eco.set(ctx.projectId, targetUser(ctx, a[0]), asNumber(a[1], 'amount')));
    }),
    def('dailyReward', { cat: 'economy', desc: 'Grants a daily reward once per 24h. Returns the granted amount, or 0 if already claimed today.', params: ['userID:snowflake:User ID', 'amount:number:Reward amount'], returns: 'number', plan: 'premium', feature: 'economy.advanced', example: '$if[$dailyReward[$userID;100]>0]\n$sendMessage[You received 100 coins!]\n$else\n$sendMessage[Already claimed today.]\n$endif', related: ['workReward', 'balance'] }, async (a, ctx) => {
      const eco = store(ctx).economy;
      if (!eco) throw new BvsRuntimeError('BVS104', 'Economy storage is not available in this context.');
      return String(await eco.reward(ctx.projectId, targetUser(ctx, a[0]), asNumber(a[1], 'amount'), 'daily', 86_400_000));
    }),
    def('workReward', { cat: 'economy', desc: 'Grants a work reward with a 1-hour cooldown. Returns the granted amount, or 0 if on cooldown.', params: ['userID:snowflake:User ID', 'amount:number:Reward amount'], returns: 'number', plan: 'premium', feature: 'economy.advanced', example: '$workReward[$userID;25]', related: ['dailyReward', 'balance'] }, async (a, ctx) => {
      const eco = store(ctx).economy;
      if (!eco) throw new BvsRuntimeError('BVS104', 'Economy storage is not available in this context.');
      return String(await eco.reward(ctx.projectId, targetUser(ctx, a[0]), asNumber(a[1], 'amount'), 'work', 3_600_000));
    }),
    def('leaderboard', { cat: 'economy', desc: 'Returns the top balances as "userID: amount" lines.', params: ['limit:number?:Number of entries (default 10)'], returns: 'text', plan: 'premium', feature: 'economy.advanced', example: '$setVar[top;$leaderboard[5]]', related: ['balance'] }, async (a, ctx) => {
      const eco = store(ctx).economy;
      if (!eco) throw new BvsRuntimeError('BVS104', 'Economy storage is not available in this context.');
      const rows = await eco.leaderboard(ctx.projectId, Math.min(50, Math.max(1, Number(a[0]) || 10)));
      return rows.map((r, i) => `${i + 1}. <@${r.userId}> — ${r.balance}`).join('\n');
    }),

    // ---------------- MODERATION ----------------
    def('ban', { cat: 'moderation', desc: 'Bans a member from the server.', params: ['userID:snowflake:User ID', 'reason:text?:Reason'], permission: 'BAN_MEMBERS', plan: 'premium', feature: 'moderation.advanced', example: '$ban[$mentioned[1];$args[2]]', related: ['unban', 'kick', 'timeout'] }, async (a, ctx) => { guardPerm(ctx, 'BAN_MEMBERS'); await requirePort(ctx, 'ban')(a[0], a[1] ?? ''); return ''; }),
    def('unban', { cat: 'moderation', desc: 'Removes a ban from a user ID.', params: ['userID:snowflake:User ID', 'reason:text?:Reason'], permission: 'BAN_MEMBERS', plan: 'premium', feature: 'moderation.advanced', example: '$unban[123456789012345678]', related: ['ban'] }, async (a, ctx) => { guardPerm(ctx, 'BAN_MEMBERS'); await requirePort(ctx, 'unban')(a[0], a[1] ?? ''); return ''; }),
    def('kick', { cat: 'moderation', desc: 'Kicks a member from the server.', params: ['userID:snowflake:User ID', 'reason:text?:Reason'], permission: 'KICK_MEMBERS', plan: 'premium', feature: 'moderation.advanced', example: '$kick[$mentioned[1];Breaking rules]', related: ['ban', 'timeout'] }, async (a, ctx) => { guardPerm(ctx, 'KICK_MEMBERS'); await requirePort(ctx, 'kick')(a[0], a[1] ?? ''); return ''; }),
    def('timeout', { cat: 'moderation', desc: 'Times out a member. Duration accepts seconds or values like 10m / 2h / 1d (max 28d).', params: ['userID:snowflake:User ID', 'duration:text:Duration in seconds or with unit', 'reason:text?:Reason'], permission: 'MODERATE_MEMBERS', plan: 'premium', feature: 'moderation.advanced', example: '$timeout[$mentioned[1];10m;Spam]', related: ['untimeout', 'mute', 'ban'] }, async (a, ctx) => {
      guardPerm(ctx, 'MODERATE_MEMBERS');
      const m = String(a[1] ?? '').match(/^(\d+)\s*(s|m|h|d)?$/i);
      if (!m) throw new BvsRuntimeError('BVS104', '$timeout duration is invalid. Use seconds or 10m / 2h / 1d.');
      const mult = { s: 1, m: 60, h: 3600, d: 86400 }[(m[2] || 's').toLowerCase()] ?? 1;
      const secs = Math.min(2_419_200, Math.max(1, Number(m[1]) * mult));
      await requirePort(ctx, 'timeout')(a[0], secs * 1000, a[2] ?? '');
      return '';
    }),
    def('untimeout', { cat: 'moderation', desc: 'Removes a timeout from a member.', params: ['userID:snowflake:User ID', 'reason:text?:Reason'], permission: 'MODERATE_MEMBERS', plan: 'premium', feature: 'moderation.advanced', example: '$untimeout[$mentioned[1]]', related: ['timeout'] }, async (a, ctx) => { guardPerm(ctx, 'MODERATE_MEMBERS'); await requirePort(ctx, 'untimeout')(a[0], a[1] ?? ''); return ''; }),
    def('mute', { cat: 'moderation', desc: 'Mutes a member in the current server (timeout-based; requires Moderate Members).', params: ['userID:snowflake:User ID', 'reason:text?:Reason'], permission: 'MODERATE_MEMBERS', plan: 'premium', feature: 'moderation.advanced', example: '$mute[$mentioned[1];Muted]', related: ['unmute', 'timeout'] }, async (a, ctx) => { guardPerm(ctx, 'MODERATE_MEMBERS'); await requirePort(ctx, 'timeout')(a[0], 7 * 86400_000, a[1] || 'Muted'); return ''; }),
    def('unmute', { cat: 'moderation', desc: 'Unmutes a member.', params: ['userID:snowflake:User ID', 'reason:text?:Reason'], permission: 'MODERATE_MEMBERS', plan: 'premium', feature: 'moderation.advanced', example: '$unmute[$mentioned[1]]', related: ['mute'] }, async (a, ctx) => { guardPerm(ctx, 'MODERATE_MEMBERS'); await requirePort(ctx, 'untimeout')(a[0], a[1] || 'Unmuted'); return ''; }),
    def('warn', { cat: 'moderation', desc: 'Stores a warning for a member and logs it to the execution output.', params: ['userID:snowflake:User ID', 'reason:text?:Reason'], returns: 'number', permission: 'MODERATE_MEMBERS', plan: 'premium', feature: 'moderation.advanced', example: '$warn[$mentioned[1];Do not advertise]', related: ['timeout', 'ban'] }, async (a, ctx) => {
      guardPerm(ctx, 'MODERATE_MEMBERS');
      const w = store(ctx).warn;
      if (!w) throw new BvsRuntimeError('BVS104', 'Warning storage is not available in this context.');
      const count = await w.add(ctx.projectId, ctx.guild?.id ?? 'global', a[0], a[1] ?? '', ctx.author.id);
      ctx.state.warnings = count;
      return String(count);
    }),
    def('purge', { cat: 'moderation', desc: 'Deletes up to 100 recent messages in the channel. Returns the number deleted.', params: ['amount:number:Number of messages (1-100)'], returns: 'number', permission: 'MANAGE_MESSAGES', plan: 'premium', feature: 'moderation.advanced', example: '$purge[50]', related: ['clearMessages'] }, async (a, ctx) => {
      guardPerm(ctx, 'MANAGE_MESSAGES');
      const n = Math.min(100, Math.max(1, Number(a[0]) || 0));
      const deleted = await requirePort(ctx, 'purge')(n);
      return String(deleted);
    }),
    def('lockChannel', { cat: 'moderation', desc: 'Disables Send Messages for members in the current channel.', permission: 'MANAGE_CHANNELS', plan: 'premium', feature: 'moderation.advanced', example: '$lockChannel', related: ['unlockChannel'] }, async (_a, ctx) => { guardPerm(ctx, 'MANAGE_CHANNELS'); await requirePort(ctx, 'lockChannel')(); return ''; }),
    def('unlockChannel', { cat: 'moderation', desc: 'Restores Send Messages for members in the current channel.', permission: 'MANAGE_CHANNELS', plan: 'premium', feature: 'moderation.advanced', example: '$unlockChannel', related: ['lockChannel'] }, async (_a, ctx) => { guardPerm(ctx, 'MANAGE_CHANNELS'); await requirePort(ctx, 'unlockChannel')(); return ''; }),
  ];
}

export { requireFeature };
