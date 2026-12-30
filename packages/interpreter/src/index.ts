// BotivaScript (BVS) interpreter. Walks the AST produced by the compiler, applies
// scopes, budgets (steps / loops / recursion / timeout), plan gating and error stacks.

import { validateScript, type BvsDiagnostic, type CallNode, type Node, type ValidationOptions } from '../../compiler/src/index';
import { KNOWN_FUNCTION_NAMES, FUNCTION_MAP, SIGNATURES } from '../../function-registry/src/index';
import { evalCondition } from '../../function-registry/src/functions/logic';
import { BvsRuntimeError, type ExecCtx, type OutputBuffer } from '../../function-registry/src/context';

export interface BvsErrorInfo {
  code: string;
  message: string;
  line?: number;
  column?: number;
  stack: string[];
}

export interface RunResult {
  ok: boolean;
  error?: BvsErrorInfo;
  diagnostics?: BvsDiagnostic[];
  output: OutputBuffer;
  steps: number;
  durationMs: number;
  logs: { level: string; message: string }[];
}

export function validateBvs(src: string, opts?: Partial<ValidationOptions>) {
  return validateScript(src, {
    knownFunctions: opts?.knownFunctions ?? KNOWN_FUNCTION_NAMES,
    signatures: opts?.signatures ?? SIGNATURES,
    customFunctions: opts?.customFunctions,
    planTier: opts?.planTier,
    featureAllowed: opts?.featureAllowed,
  });
}

class Runner {
  constructor(private ctx: ExecCtx) {}

  private budget(): void {
    const st = this.ctx.state;
    st.steps++;
    if (st.steps > this.ctx.limits.maxSteps) {
      throw new BvsRuntimeError('BVS103', `Step limit exceeded (${this.ctx.limits.maxSteps} steps).`);
    }
    if (Date.now() > st.deadline) {
      throw new BvsRuntimeError('BVS103', `Execution timeout exceeded (${this.ctx.limits.timeoutMs} ms).`);
    }
  }

  async evalSeq(nodes: Node[]): Promise<string> {
    let out = '';
    for (const n of nodes) {
      if (this.ctx.state.stopped || this.ctx.state.returned) break;
      out += await this.evalNode(n);
    }
    return out;
  }

  async evalNode(node: Node): Promise<string> {
    this.budget();
    const ctx = this.ctx;
    switch (node.type) {
      case 'text':
        return node.value;
      case 'call':
        return this.callFunction(node);
      case 'if': {
        for (const branch of node.branches) {
          if (ctx.state.stopped || ctx.state.returned) return '';
          const condText = await this.evalSeq(branch.cond);
          if (evalCondition(condText, ctx)) {
            return await this.evalSeq(branch.body);
          }
        }
        if (node.elseBody) return await this.evalSeq(node.elseBody);
        return '';
      }
      case 'loop': {
        const countText = await this.evalSeq(node.count);
        const n = Number(countText);
        if (!Number.isFinite(n) || n < 0) throw new BvsRuntimeError('BVS104', '$loop count must be a non-negative number.');
        const total = Math.floor(n);
        const prevIndex = ctx.vars.get('__index');
        try {
          for (let i = 1; i <= total; i++) {
            if (ctx.state.stopped || ctx.state.returned) break;
            ctx.state.loops++;
            if (ctx.state.loops > ctx.limits.maxLoops) throw new BvsRuntimeError('BVS103', `Loop limit exceeded (${ctx.limits.maxLoops} iterations).`);
            ctx.vars.set('__index', String(i));
            await this.evalSeq(node.body);
          }
        } finally {
          if (prevIndex === undefined) ctx.vars.delete('__index'); else ctx.vars.set('__index', prevIndex);
        }
        return '';
      }
      case 'while': {
        const prevIndex = ctx.vars.get('__index');
        let i = 0;
        try {
          while (true) {
            if (ctx.state.stopped || ctx.state.returned) break;
            ctx.state.loops++;
            if (ctx.state.loops > ctx.limits.maxLoops) throw new BvsRuntimeError('BVS103', `Loop limit exceeded (${ctx.limits.maxLoops} iterations).`);
            const condText = await this.evalSeq(node.cond);
            if (!evalCondition(condText, ctx)) break;
            i++;
            ctx.vars.set('__index', String(i));
            await this.evalSeq(node.body);
          }
        } finally {
          if (prevIndex === undefined) ctx.vars.delete('__index'); else ctx.vars.set('__index', prevIndex);
        }
        return '';
      }
      case 'define': {
        ctx.customFunctions.set(node.name, { name: node.name, params: node.params, body: node.body });
        return '';
      }
      default:
        return '';
    }
  }

  private async callCustom(node: CallNode, ctx: ExecCtx): Promise<string> {
    const custom = ctx.customFunctions.get(node.name)!;
    if (ctx.state.recursion + 1 > ctx.limits.maxRecursion) {
      throw new BvsRuntimeError('BVS103', `Recursion limit reached (${ctx.limits.maxRecursion}) while calling $${node.name}.`);
    }
    const argVals: string[] = [];
    for (const a of node.args) argVals.push(await this.evalSeq(a));

    const savedVars = new Map(ctx.vars);
    const savedArgs = ctx.args;
    const savedReturned = ctx.state.returned;
    const savedReturnValue = ctx.state.returnValue;

    ctx.args = argVals;
    ctx.state.returned = false;
    ctx.state.returnValue = null;
    ctx.state.recursion++;
    custom.params.forEach((p, i) => ctx.vars.set(p, argVals[i] ?? ''));
    ctx.vars.set('__args', argVals.join(' '));
    try {
      const out = await this.evalSeq(custom.body);
      return ctx.state.returnValue ?? out;
    } finally {
      ctx.state.recursion--;
      ctx.vars.clear();
      savedVars.forEach((v, k) => ctx.vars.set(k, v));
      ctx.args = savedArgs;
      ctx.state.returned = savedReturned;
      ctx.state.returnValue = savedReturnValue;
    }
  }

  private async callFunction(node: CallNode): Promise<string> {
    const ctx = this.ctx;
    const name = node.name;
    const frame = `$${name} (line ${node.line})`;
    try {
      if (name === 'return') {
        const vals: string[] = [];
        for (const a of node.args) vals.push(await this.evalSeq(a));
        ctx.state.returnValue = vals[0] ?? '';
        ctx.state.returned = true;
        return '';
      }
      if (ctx.customFunctions.has(name)) return await this.callCustom(node, ctx);

      const fn = FUNCTION_MAP[name];
      if (!fn) throw new BvsRuntimeError('BVS004', `Unknown function $${name}.`);

      // Plan / feature gating (server side, never only in the UI).
      const free = ctx.plan.tier === 'free';
      if (free && fn.requiredPlan === 'premium') {
        throw new BvsRuntimeError('BVS101', `$${name} requires the Premium plan.`);
      }
      if (free && fn.feature && !ctx.plan.features.has(fn.feature)) {
        throw new BvsRuntimeError('BVS101', `$${name} requires the Premium plan.`);
      }

      const args: string[] = [];
      for (const a of node.args) args.push(await this.evalSeq(a));

      if (fn.minArgs > 0 && args.length < fn.minArgs) {
        throw new BvsRuntimeError('BVS005', `$${name} expects at least ${fn.minArgs} argument(s) but got ${args.length}.`);
      }
      return await fn.impl(args, ctx);
    } catch (err: any) {
      if (err && typeof err === 'object') {
        if (err.line === undefined) err.line = node.line;
        if (err.column === undefined) err.column = node.column;
        if (Array.isArray(err.stackFrames)) err.stackFrames.push(frame);
        else err.stackFrames = [frame];
      }
      throw err;
    }
  }
}

export async function runScript(source: string, ctx: ExecCtx): Promise<RunResult> {
  const startedAt = Date.now();
  ctx.state.steps = 0;
  ctx.state.loops = 0;
  ctx.state.recursion = 0;
  ctx.state.stopped = false;
  ctx.state.returned = false;
  ctx.state.returnValue = null;
  ctx.state.stack = [];
  ctx.state.deadline = startedAt + ctx.limits.timeoutMs;

  const logs: { level: string; message: string }[] = [];
  const baseLog = ctx.log;
  ctx.log = (level, message) => {
    logs.push({ level, message });
    if (baseLog && baseLog !== ctx.log) baseLog(level, message);
  };

  const validation = validateBvs(source);
  if (!validation.ok) {
    return {
      ok: false,
      diagnostics: validation.errors,
      error: {
        code: 'BVS000',
        message: validation.errors.find((e) => e.severity === 'error')?.message ?? 'Syntax error.',
        line: validation.errors.find((e) => e.severity === 'error')?.line,
        column: validation.errors.find((e) => e.severity === 'error')?.column,
        stack: [],
      },
      output: ctx.output,
      steps: 0,
      durationMs: Date.now() - startedAt,
      logs,
    };
  }

  const runner = new Runner(ctx);
  let error: BvsErrorInfo | undefined;
  try {
    await runner.evalSeq(validation.ast);
    // A pending modal is sent automatically as the interaction response.
    if (ctx.output.modal && ctx.port?.showModal && !ctx.output.interactionReplied) {
      await ctx.port.showModal(ctx.output.modal);
      ctx.output.interactionReplied = true;
    }
  } catch (err: any) {
    const code = err instanceof BvsRuntimeError ? err.code : 'BVS102';
    const stackFrames: string[] = Array.isArray(err?.stackFrames) ? err.stackFrames : [];
    error = {
      code,
      message: err?.message ? String(err.message) : 'Unexpected interpreter error.',
      line: err?.line,
      column: err?.column,
      stack: [...stackFrames, ...(code === 'BVS102' ? [] : [])].slice(0, 12),
    };
    if (code === 'BVS102') {
      // Surface only the safe message (never stack internals or secrets).
      error.message = err?.message ? String(err.message) : 'Unexpected interpreter error.';
    }
    ctx.state.stack = stackFrames;
  }

  return {
    ok: !error,
    error,
    output: ctx.output,
    steps: ctx.state.steps,
    durationMs: Date.now() - startedAt,
    logs,
  };
}

export function emptyContext(partial: Partial<ExecCtx> & Pick<ExecCtx, 'event' | 'author' | 'output' | 'store' | 'plan' | 'projectId'>): ExecCtx {
  const base: ExecCtx = {
    event: partial.event,
    commandName: partial.commandName,
    prefix: partial.prefix,
    args: partial.args ?? [],
    vars: partial.vars ?? new Map(),
    customFunctions: partial.customFunctions ?? new Map(),
    output: partial.output,
    author: partial.author,
    guild: partial.guild,
    channel: partial.channel,
    message: partial.message,
    mentions: partial.mentions ?? [],
    mentionedRoles: partial.mentionedRoles ?? [],
    mentionedChannels: partial.mentionedChannels ?? [],
    interaction: partial.interaction,
    port: partial.port,
    store: partial.store,
    plan: partial.plan,
    projectId: partial.projectId,
    botId: partial.botId,
    limits: partial.limits ?? { timeoutMs: 2000, maxSteps: 5000, maxLoops: 500, maxRecursion: 12 },
    state: partial.state ?? { steps: 0, loops: 0, recursion: 0, deadline: Date.now() + 2000, stopped: false, returnValue: null, returned: false, stack: [] },
    log: partial.log ?? (() => {}),
    fetchHttp: partial.fetchHttp,
    botInfo: partial.botInfo,
    botPermissions: partial.botPermissions,
    random: partial.random,
    userKey: partial.userKey,
    serverKey: partial.serverKey,
    language: partial.language,
  };
  base.state.deadline = Date.now() + base.limits.timeoutMs;
  return base;
}
