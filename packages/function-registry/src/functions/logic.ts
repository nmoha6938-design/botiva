import { buildFn, BvsRuntimeError, ExecCtx, RegisteredFunction } from '../context';
import { asNumber, requireFeature } from '../helpers';

const def = (name: string, meta: Parameters<typeof buildFn>[1], impl: RegisteredFunction['impl']) => buildFn(name, meta, impl);

export function fmtNum(n: number): string {
  if (!Number.isFinite(n)) throw new BvsRuntimeError('BVS104', 'Numeric result is not finite.');
  if (Number.isInteger(n)) return String(n);
  return String(Number(n.toFixed(10)));
}

// ---------------- Condition evaluator ----------------
// Supports: a==b, a!=b, a>b, a<b, a>=b, a<=b (numeric when both sides are numeric), and plain truthiness.
export function evalCondition(expr: string, ctx: ExecCtx): boolean {
  const s = String(expr ?? '').trim();
  if (!s) return false;
  const ops = ['==', '!=', '>=', '<=', '>', '<'];
  let depth = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '[' || ch === '(') depth++;
    else if (ch === ']' || ch === ')') depth--;
    if (depth !== 0) continue;
    for (const op of ops) {
      if (s.startsWith(op, i)) {
        const left = s.slice(0, i).trim();
        const right = s.slice(i + op.length).trim();
        const ln = Number(left); const rn = Number(right);
        const bothNum = left !== '' && right !== '' && Number.isFinite(ln) && Number.isFinite(rn);
        switch (op) {
          case '==': return bothNum ? ln === rn : left === right;
          case '!=': return bothNum ? ln !== rn : left !== right;
          case '>': return bothNum ? ln > rn : left > right;
          case '<': return bothNum ? ln < rn : left < right;
          case '>=': return bothNum ? ln >= rn : left >= right;
          case '<=': return bothNum ? ln <= rn : left <= right;
        }
      }
    }
  }
  const low = s.toLowerCase();
  if (low === 'true') return true;
  if (low === 'false' || low === 'null' || low === 'undefined') return false;
  if (Number.isFinite(Number(s))) return Number(s) !== 0;
  return s.length > 0;
}

function authorHas(ctx: ExecCtx, perm: string): boolean {
  if (ctx.guild && ctx.author.id === ctx.guild.ownerId) return true;
  const p = perm.toUpperCase();
  return ctx.author.permissions.map((x) => x.toUpperCase()).includes('ADMINISTRATOR') || ctx.author.permissions.map((x) => x.toUpperCase()).includes(p);
}

function deny(ctx: ExecCtx, message: string): string {
  ctx.output.sent.push({ kind: 'message', content: message, ephemeral: true, simulated: Boolean(ctx.port) });
  ctx.state.stopped = true;
  return '';
}

export function logicFunctions(): RegisteredFunction[] {
  return [
    // ----- Block special forms (handled natively by the interpreter) -----
    def('if', { cat: 'conditions', desc: 'Starts a conditional block. Supports ==, !=, >, <, >=, <= (numeric when both sides are numbers).', params: ['condition:boolean:Condition expression'], special: true, syntax: '$if[condition] ... $endif', example: '$if[$get[balance]>=100]\n$sendMessage[Sufficient!]\n$else\n$sendMessage[Insufficient!]\n$endif', related: ['elseif', 'else', 'endif', 'checkCondition'] }, () => ''),
    def('elseif', { cat: 'conditions', desc: 'Adds another condition branch to an $if block.', params: ['condition:boolean:Condition expression'], special: true, syntax: '$if[...] ... $elseif[condition] ... $endif', related: ['if', 'else', 'endif'] }, () => ''),
    def('else', { cat: 'conditions', desc: 'Executes the following block when no condition matched.', special: true, syntax: '$if[...] ... $else ... $endif', related: ['if', 'elseif', 'endif'] }, () => ''),
    def('endif', { cat: 'conditions', desc: 'Closes an $if block.', special: true, syntax: '$if[...] ... $endif', related: ['if', 'elseif', 'else'] }, () => ''),
    def('loop', { cat: 'core', desc: 'Repeats the block a fixed number of times. Use $index inside the block for the current 1-based iteration.', params: ['count:number:Iteration count'], special: true, plan: 'premium', feature: 'bvs.advanced', syntax: '$loop[count] ... $endloop', example: '$loop[3]\n$sendMessage[Iteration $index]\n$endloop', related: ['endloop', 'while', 'endwhile'] }, () => ''),
    def('endloop', { cat: 'core', desc: 'Closes a $loop block.', special: true, plan: 'premium', feature: 'bvs.advanced', syntax: '$loop[count] ... $endloop' }, () => ''),
    def('while', { cat: 'core', desc: 'Repeats the block while the condition is true (max 10,000 iterations).', params: ['condition:boolean:Condition expression'], special: true, plan: 'premium', feature: 'bvs.advanced', syntax: '$while[condition] ... $endwhile', related: ['endwhile', 'loop', 'endloop'] }, () => ''),
    def('endwhile', { cat: 'core', desc: 'Closes a $while block.', special: true, plan: 'premium', feature: 'bvs.advanced', syntax: '$while[condition] ... $endwhile' }, () => ''),
    def('define', { cat: 'core', desc: 'Defines a custom function that can be called as $name[arg1;arg2].', params: ['name:text:Function name', 'params:text?:Parameter names'], special: true, plan: 'premium', feature: 'bvs.custom_functions', syntax: '$define[name;param1;param2] ... $enddefine', example: '$define[greet;who]\n$sendMessage[Hello $who!]\n$enddefine\n$greet[$username]', related: ['enddefine', 'return'] }, () => ''),
    def('enddefine', { cat: 'core', desc: 'Closes a $define block.', special: true, plan: 'premium', feature: 'bvs.custom_functions', syntax: '$define[name;...] ... $enddefine' }, () => ''),
    def('return', { cat: 'core', desc: 'Returns a value from a custom function and exits it immediately.', params: ['value:text?:Return value'], special: true, plan: 'premium', feature: 'bvs.custom_functions', syntax: '$return[value]', related: ['define', 'enddefine'] }, () => ''),
    def('index', { cat: 'core', desc: 'Holds the current 1-based iteration index inside a $loop or $while block.', special: true, plan: 'premium', feature: 'bvs.advanced', example: 'Iteration $index' }, (_a, ctx) => ctx.vars.get('__index') ?? '0'),

    // ----- Guard / helper condition functions -----
    def('onlyIf', { cat: 'conditions', desc: 'Stops execution and shows an error when the condition is false.', params: ['condition:boolean:Condition to check', 'error:text?:Message shown when false'], example: '$onlyIf[$args[1]!=;Please provide an argument.]' }, (a, ctx) => {
      if (!evalCondition(a[0] ?? '', ctx)) return deny(ctx, a[1] || 'You cannot use this command.');
      return '';
    }),
    def('onlyAdmin', { cat: 'conditions', desc: 'Restricts the script to server administrators.', params: ['error:text?:Message shown when denied'], permission: 'ADMINISTRATOR', example: '$onlyAdmin[Admins only.]' }, (a, ctx) => {
      if (!authorHas(ctx, 'ADMINISTRATOR')) return deny(ctx, a[0] || 'You need Administrator permission to use this.');
      return '';
    }),
    def('onlyPerms', { cat: 'conditions', desc: 'Restricts the script to members with all listed permissions (comma separated).', params: ['permissions:text:Comma separated permissions', 'error:text?:Message shown when denied'], example: '$onlyPerms[MANAGE_MESSAGES;You need Manage Messages.]' }, (a, ctx) => {
      const perms = String(a[0] ?? '').split(',').map((p) => p.trim()).filter(Boolean);
      if (!perms.every((p) => authorHas(ctx, p))) return deny(ctx, a[1] || 'You do not have permission to use this.');
      return '';
    }),
    def('onlyBotPerms', { cat: 'conditions', desc: 'Requires the bot itself to have all listed permissions.', params: ['permissions:text:Comma separated permissions', 'error:text?:Message shown when denied'], example: '$onlyBotPerms[MANAGE_ROLES;I need Manage Roles.]' }, (a, ctx) => {
      const perms = String(a[0] ?? '').split(',').map((p) => p.trim().toUpperCase()).filter(Boolean);
      const botPerms = (ctx.botPermissions ?? []).map((p) => p.toUpperCase());
      if (botPerms.length === 0) return deny(ctx, a[1] || 'Bot permissions are not available in this context.');
      const ok = botPerms.includes('ADMINISTRATOR') || perms.every((p) => botPerms.includes(p));
      if (!ok) return deny(ctx, a[1] || 'The bot is missing required permissions.');
      return '';
    }),
    def('onlyForIDs', { cat: 'conditions', desc: 'Restricts the script to a list of Discord user IDs.', params: ['ids:text:Semicolon separated Discord IDs'], example: '$onlyForIDs[1511502940911833239]' }, (a, ctx) => {
      if (!a.includes(ctx.author.id)) return deny(ctx, 'You are not allowed to use this command.');
      return '';
    }),
    def('checkCondition', { cat: 'conditions', desc: 'Evaluates a condition and returns "true" or "false".', params: ['condition:boolean:Condition expression'], returns: 'true | false', example: '$checkCondition[$get[balance]>=100]' }, (a, ctx) => String(evalCondition(a[0] ?? '', ctx))),
    def('and', { cat: 'conditions', desc: 'Returns true when every condition is true.', params: ['conditions:boolean:Two or more conditions'], returns: 'true | false', example: '$and[$get[balance]>=100;$checkCondition[$args[1]!=]]' }, (a, ctx) => String(a.length > 0 && a.every((x) => evalCondition(x, ctx)))),
    def('or', { cat: 'conditions', desc: 'Returns true when at least one condition is true.', params: ['conditions:boolean:Two or more conditions'], returns: 'true | false', example: '$or[$checkCondition[$userID==$serverOwnerID];$checkCondition[$hasRole[$userID;$roleID[Admin]]==true]]' }, (a, ctx) => String(a.some((x) => evalCondition(x, ctx)))),
    def('not', { cat: 'conditions', desc: 'Inverts a condition.', params: ['condition:boolean:Condition expression'], returns: 'true | false', example: '$not[$checkCondition[$get[balance]>=100]]' }, (a, ctx) => String(!evalCondition(a[0] ?? '', ctx))),

    // ----- Math -----
    def('sum', { cat: 'math', desc: 'Adds two numbers.', params: ['a:number:First number', 'b:number:Second number'], returns: 'number', example: '$sum[5;3]', output: '8' }, (a) => fmtNum(asNumber(a[0], 'a') + asNumber(a[1], 'b'))),
    def('sub', { cat: 'math', desc: 'Subtracts the second number from the first.', params: ['a:number:First number', 'b:number:Second number'], returns: 'number', example: '$sub[10;4]', output: '6' }, (a) => fmtNum(asNumber(a[0], 'a') - asNumber(a[1], 'b'))),
    def('multi', { cat: 'math', desc: 'Multiplies two numbers.', params: ['a:number:First number', 'b:number:Second number'], returns: 'number', example: '$multi[6;7]', output: '42' }, (a) => fmtNum(asNumber(a[0], 'a') * asNumber(a[1], 'b'))),
    def('divide', { cat: 'math', desc: 'Divides the first number by the second (division by zero throws BVS104).', params: ['a:number:Dividend', 'b:number:Divisor'], returns: 'number', example: '$divide[10;4]', output: '2.5', errors: ['BVS104 division by zero'] }, (a) => {
      const b = asNumber(a[1], 'b');
      if (b === 0) throw new BvsRuntimeError('BVS104', 'Division by zero.');
      return fmtNum(asNumber(a[0], 'a') / b);
    }),
    def('round', { cat: 'math', desc: 'Rounds a number to the nearest integer.', params: ['number:number:Number to round'], returns: 'number', example: '$round[2.7]', output: '3' }, (a) => String(Math.round(asNumber(a[0], 'number')))),
    def('floor', { cat: 'math', desc: 'Rounds a number down.', params: ['number:number:Number'], returns: 'number', example: '$floor[2.9]', output: '2' }, (a) => String(Math.floor(asNumber(a[0], 'number')))),
    def('ceil', { cat: 'math', desc: 'Rounds a number up.', params: ['number:number:Number'], returns: 'number', example: '$ceil[2.1]', output: '3' }, (a) => String(Math.ceil(asNumber(a[0], 'number')))),
    def('random', { cat: 'math', desc: 'Returns a random integer between min and max (inclusive).', params: ['min:number:Minimum value', 'max:number?:Maximum value'], returns: 'number', example: '$random[1;100]' }, (a, ctx) => {
      const rnd = ctx.random ? ctx.random() : Math.random();
      if (a.length < 2) return String(Math.floor(rnd * Math.max(1, asNumber(a[0], 'max') + 1)));
      const min = Math.ceil(asNumber(a[0], 'min'));
      const max = Math.floor(asNumber(a[1], 'max'));
      if (max < min) throw new BvsRuntimeError('BVS104', `$random: max (${max}) is lower than min (${min}).`);
      return String(min + Math.floor(rnd * (max - min + 1)));
    }),
    def('max', { cat: 'math', desc: 'Returns the larger of two numbers.', params: ['a:number:First number', 'b:number:Second number'], returns: 'number', example: '$max[4;9]', output: '9' }, (a) => fmtNum(Math.max(asNumber(a[0], 'a'), asNumber(a[1], 'b')))),
    def('min', { cat: 'math', desc: 'Returns the smaller of two numbers.', params: ['a:number:First number', 'b:number:Second number'], returns: 'number', example: '$min[4;9]', output: '4' }, (a) => fmtNum(Math.min(asNumber(a[0], 'a'), asNumber(a[1], 'b')))),
    def('absolute', { cat: 'math', desc: 'Returns the absolute value of a number.', params: ['number:number:Number'], returns: 'number', example: '$absolute[-5]', output: '5' }, (a) => fmtNum(Math.abs(asNumber(a[0], 'number')))),
    def('power', { cat: 'math', desc: 'Raises a number to a power.', params: ['a:number:Base', 'b:number:Exponent'], returns: 'number', example: '$power[2;10]', output: '1024' }, (a) => fmtNum(Math.pow(asNumber(a[0], 'a'), asNumber(a[1], 'b')))),
    def('sqrt', { cat: 'math', desc: 'Returns the square root of a number.', params: ['number:number:Number'], returns: 'number', example: '$sqrt[81]', output: '9', errors: ['BVS104 negative input'] }, (a) => {
      const n = asNumber(a[0], 'number');
      if (n < 0) throw new BvsRuntimeError('BVS104', '$sqrt cannot be applied to a negative number.');
      return fmtNum(Math.sqrt(n));
    }),
    def('mod', { cat: 'math', desc: 'Returns the remainder of a division.', params: ['a:number:Dividend', 'b:number:Divisor'], returns: 'number', example: '$mod[10;3]', output: '1' }, (a) => {
      const b = asNumber(a[1], 'b');
      if (b === 0) throw new BvsRuntimeError('BVS104', 'Division by zero.');
      return fmtNum(asNumber(a[0], 'a') % b);
    }),

    // ----- Text -----
    def('toUpperCase', { cat: 'text', desc: 'Converts text to upper case.', params: ['text:text:Input text'], example: '$toUpperCase[botiva]', output: 'BOTIVA' }, (a) => (a[0] ?? '').toUpperCase()),
    def('toLowerCase', { cat: 'text', desc: 'Converts text to lower case.', params: ['text:text:Input text'], example: '$toLowerCase[BOTIVA]', output: 'botiva' }, (a) => (a[0] ?? '').toLowerCase()),
    def('capitalize', { cat: 'text', desc: 'Capitalizes the first letter of each word.', params: ['text:text:Input text'], example: '$capitalize[hello world]', output: 'Hello World' }, (a) => (a[0] ?? '').replace(/\b\w/g, (c) => c.toUpperCase())),
    def('replaceText', { cat: 'text', desc: 'Replaces every occurrence of a search text.', params: ['text:text:Source text', 'search:text:Text to find', 'replacement:text:Replacement'], example: '$replaceText[$username;_; ]' }, (a) => (a[0] ?? '').split(a[1] ?? '').join(a[2] ?? '')),
    def('splitText', { cat: 'text', desc: 'Splits text by a separator and returns the Nth part (1-based).', params: ['text:text:Source text', 'separator:text:Separator', 'index:number:1-based part index'], example: '$splitText[a,b,c;,;2]', output: 'b' }, (a) => {
      const parts = (a[0] ?? '').split(a[1] ?? '');
      const i = Number(a[2]) - 1;
      if (!Number.isInteger(i) || i < 0) throw new BvsRuntimeError('BVS104', '$splitText index must be a positive integer.');
      return parts[i] ?? '';
    }),
    def('joinText', { cat: 'text', desc: 'Joins values with a separator.', params: ['separator:text:Separator', 'values:text:Values to join'], example: '$joinText[ - ;Hello;World]', output: 'Hello - World' }, (a) => a.slice(1).join(a[0] ?? '')),
    def('textLength', { cat: 'text', desc: 'Returns the number of characters in the text.', params: ['text:text:Input text'], returns: 'number', example: '$textLength[BOTIVA]', output: '6' }, (a) => String((a[0] ?? '').length)),
    def('substring', { cat: 'text', desc: 'Returns a part of the text between start and end (1-based, inclusive).', params: ['text:text:Source text', 'start:number:Start index (1-based)', 'end:number?:End index (1-based, inclusive)'], example: '$substring[BOTIVA;1;3]', output: 'BOT' }, (a) => {
      const text = a[0] ?? '';
      const start = Math.max(1, Number(a[1]) || 1) - 1;
      const end = a[2] ? Number(a[2]) : text.length;
      return text.slice(start, end);
    }),
    def('contains', { cat: 'text', desc: 'Returns true if the text contains the value.', params: ['text:text:Source text', 'value:text:Value to search'], returns: 'true | false', example: '$contains[Hello World;World]', output: 'true' }, (a) => String((a[0] ?? '').includes(a[1] ?? ''))),
    def('startsWith', { cat: 'text', desc: 'Returns true if the text starts with the value.', params: ['text:text:Source text', 'value:text:Prefix'], returns: 'true | false', example: '$startsWith[BotivaScript;Botiva]', output: 'true' }, (a) => String((a[0] ?? '').startsWith(a[1] ?? ''))),
    def('endsWith', { cat: 'text', desc: 'Returns true if the text ends with the value.', params: ['text:text:Source text', 'value:text:Suffix'], returns: 'true | false', example: '$endsWith[BotivaScript;Script]', output: 'true' }, (a) => String((a[0] ?? '').endsWith(a[1] ?? ''))),
    def('trim', { cat: 'text', desc: 'Removes whitespace from both ends of the text.', params: ['text:text:Input text'], example: '$trim[  hello  ]', output: 'hello' }, (a) => (a[0] ?? '').trim()),
    def('randomText', { cat: 'text', desc: 'Returns one random value among the provided options.', params: ['values:text:Two or more options'], example: '$randomText[Heads;Tails]' }, (a, ctx) => {
      if (a.length === 0) throw new BvsRuntimeError('BVS104', '$randomText needs at least one value.');
      const rnd = ctx.random ? ctx.random() : Math.random();
      return a[Math.floor(rnd * a.length)];
    }),

    // ----- Time -----
    def('year', { cat: 'time', desc: 'Returns the current year.', returns: 'number', example: '$year' }, (_a, ctx) => String(new Date(ctx.state.deadline - ctx.limits.timeoutMs).getFullYear() || new Date().getFullYear())),
    def('month', { cat: 'time', desc: 'Returns the current month (1-12).', returns: 'number', example: '$month' }, () => String(new Date().getMonth() + 1)),
    def('day', { cat: 'time', desc: 'Returns the current day of the month (1-31).', returns: 'number', example: '$day' }, () => String(new Date().getDate())),
    def('hour', { cat: 'time', desc: 'Returns the current hour (0-23).', returns: 'number', example: '$hour' }, () => String(new Date().getHours())),
    def('minute', { cat: 'time', desc: 'Returns the current minute (0-59).', returns: 'number', example: '$minute' }, () => String(new Date().getMinutes())),
    def('second', { cat: 'time', desc: 'Returns the current second (0-59).', returns: 'number', example: '$second' }, () => String(new Date().getSeconds())),
    def('unixTimestamp', { cat: 'time', desc: 'Returns the current Unix timestamp in seconds.', returns: 'number', example: '$unixTimestamp' }, () => String(Math.floor(Date.now() / 1000))),
    def('formatDate', { cat: 'time', desc: 'Formats a Unix timestamp (seconds) with YYYY, MM, DD, HH, mm, ss tokens.', params: ['timestamp:number:Unix timestamp in seconds', 'format:text?:Format pattern'], example: '$formatDate[$unixTimestamp;YYYY-MM-DD HH:mm]', output: '2026-01-31 14:05' }, (a) => {
      const ts = asNumber(a[0], 'timestamp');
      const d = new Date(ts * 1000);
      const pad = (n: number) => String(n).padStart(2, '0');
      const map: Record<string, string> = { YYYY: String(d.getUTCFullYear()), MM: pad(d.getUTCMonth() + 1), DD: pad(d.getUTCDate()), HH: pad(d.getUTCHours()), mm: pad(d.getUTCMinutes()), ss: pad(d.getUTCSeconds()) };
      return (a[1] ?? 'YYYY-MM-DD HH:mm:ss').replace(/YYYY|MM|DD|HH|mm|ss/g, (t) => map[t] ?? t);
    }),
    def('duration', { cat: 'time', desc: 'Formats a number of seconds as a human readable duration.', params: ['seconds:number:Duration in seconds'], example: '$duration[90061]', output: '1d 1h 1m 1s' }, (a) => {
      let s = Math.max(0, Math.floor(asNumber(a[0], 'seconds')));
      const d = Math.floor(s / 86400); s %= 86400;
      const h = Math.floor(s / 3600); s %= 3600;
      const m = Math.floor(s / 60); s %= 60;
      const parts: string[] = [];
      if (d) parts.push(`${d}d`); if (h) parts.push(`${h}h`); if (m) parts.push(`${m}m`); if (s || parts.length === 0) parts.push(`${s}s`);
      return parts.join(' ');
    }),
  ];
}

export { requireFeature };
