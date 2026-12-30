// AI Builder — real provider integration (OpenAI-compatible chat completions).
// Generated code is validated against the real BotivaScript compiler/interpreter before returning.
// Feature gating and daily AI usage limits are enforced server-side.

import express from 'express';
import { getDb, dayKey } from '../../../../packages/db/src/index';
import { KNOWN_FUNCTION_NAMES, SIGNATURES } from '../../../../packages/function-registry/src/index';
import { EVENTS } from '../../../../packages/event-registry/src/index';
import { validateBvs } from '../../../../packages/interpreter/src/index';
import { requireAuth } from '../auth';
import { config } from '../config';
import { resolvePlan, interpreterLimits } from '../plan-engine';
import { gateFeature, pickString } from '../util';

const AI_KIND = 'ai_calls';

const BASE_SYSTEM_PROMPT = [
  'You are the BOTIVA AI Builder, an expert in BotivaScript (BVS), a BDFD-style Discord bot scripting language.',
  'Rules:',
  '- Output ONLY BotivaScript code. No markdown fences, no explanations, no prose, unless the user explicitly requests explanation.',
  '- Functions start with $ and take arguments in square brackets separated by ; e.g. $sendMessage[Hello $username!].',
  '- Example embed command:',
  '  $nomention',
  '  $title[Welcome]',
  '  $description[Hello $username!]',
  '  $color[#8B5CF6]',
  '  $footer[Powered by BOTIVA]',
  '  $sendMessage[Welcome to the server!]',
  '- Conditions: $if[condition] ... $elseif[condition] ... $else ... $endif. Operators: ==, !=, >, <, >=, <=, AND, OR, NOT.',
  '- Local vars: $let[name;value] and $get[name]; persistent: $setVar[name;value], $var[name], $setGlobalVar, $globalVar, $setServerVar, $serverVar, $setUserVar, $userVar.',
  '- Embed functions: $title, $description, $color, $footer, $author, $thumbnail, $image, $field[name;value;inline], $timestamp, $clearEmbed, $sendEmbed.',
  '- Interactions: $addButton[style;customID;label;disabled], $addSelectMenu[customID;placeholder], $addModal[customID;title], $interactionReply[text], $deferReply, $followUp[text], $editReply[text].',
  '- NEVER use functions that are not in the available function list.',
].join('\n');

function functionCatalogLine(): string {
  return 'Available functions (' + KNOWN_FUNCTION_NAMES.length + '): ' + KNOWN_FUNCTION_NAMES.join(', ');
}

function cleanCode(raw: string): string {
  const text = String(raw || '').trim();
  const fenceMatch = text.match(/```[a-z]*\s*([\s\S]*?)```/i);
  if (fenceMatch && fenceMatch[1]) return fenceMatch[1].trim();
  return text.replace(/^```[a-z]*\s*/i, '').replace(/```$/, '').trim();
}

async function callProvider(messages: { role: string; content: string }[], maxTokens = 900): Promise<string> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 45_000);
  try {
    const res = await fetch(config.aiBaseUrl + '/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + config.aiKey },
      body: JSON.stringify({ model: config.aiModel, messages, temperature: 0.3, max_tokens: maxTokens }),
      signal: ctrl.signal,
    });
    const text = await res.text();
    if (!res.ok) {
      let msg = 'Provider returned HTTP ' + res.status;
      try {
        const j = JSON.parse(text);
        if (j && j.error && j.error.message) msg = String(j.error.message).slice(0, 300);
      } catch { /* non-json error body */ }
      const err: any = new Error(msg);
      err.providerStatus = res.status;
      throw err;
    }
    const data = JSON.parse(text);
    const content = data && data.choices && data.choices[0] && data.choices[0].message ? data.choices[0].message.content : null;
    if (typeof content !== 'string' || !content.trim()) throw new Error('Provider returned an empty response.');
    return content.trim();
  } finally {
    clearTimeout(timer);
  }
}

const MODE_PROMPTS: Record<string, string> = {
  command: 'Write a complete BotivaScript command script. Use $nomention when appropriate. Respond with code only.',
  event: 'Write a BotivaScript event script for the specified event. Respond with code only.',
  embed: 'Write BotivaScript that builds and sends a rich Discord embed matching the description. Respond with code only.',
  fullscript: 'Write a complete BotivaScript bot script that fully implements the requested behavior. Respond with code only.',
  template: 'Write BotivaScript implementing the requested bot feature/template. Respond with code only.',
  fix: 'Fix the provided BotivaScript so it compiles and runs correctly. Keep the same behavior. Respond with the fixed code only.',
  debug: 'Diagnose and rewrite the provided BotivaScript to resolve the described error. Respond with the fixed code only.',
  explain: 'Explain the BotivaScript or function clearly and concisely in a few sentences.',
};

async function consumeAiQuota(userId: string, limit: number): Promise<{ ok: boolean; used: number }> {
  const db = await getDb();
  const key = dayKey() + '#' + userId;
  const usedRow = await db.get('SELECT value FROM usage_counters WHERE day = ? AND kind = ? AND user_id = ?', [key, AI_KIND, userId]);
  const used = Number(usedRow ? usedRow.value : 0);
  if (used >= limit) return { ok: false, used };
  if (usedRow) await db.run('UPDATE usage_counters SET value = value + 1 WHERE day = ? AND kind = ? AND user_id = ?', [key, AI_KIND, userId]);
  else await db.run('INSERT INTO usage_counters (day, kind, user_id, value) VALUES (?,?,?,1)', [key, AI_KIND, userId]);
  return { ok: true, used: used + 1 };
}

function normalizeDiagnostics(list: any[]): { severity: string; message: string; line: number | null; column: number | null }[] {
  return (Array.isArray(list) ? list : []).map((d: any) => ({
    severity: d.severity || d.level || 'error',
    message: String(d.message || ''),
    line: d.line == null ? null : Number(d.line),
    column: d.column == null ? null : Number(d.column),
  }));
}

export function registerAiRoutes(app: express.Express) {
  app.get('/api/ai/status', requireAuth, async (req, res) => {
    const plan = await resolvePlan(req.user!.id);
    const db = await getDb();
    const key = dayKey() + '#' + req.user!.id;
    const row = await db.get('SELECT value FROM usage_counters WHERE day = ? AND kind = ? AND user_id = ?', [key, AI_KIND, req.user!.id]);
    const limits = interpreterLimits(plan);
    res.json({
      configured: !!config.aiKey,
      model: config.aiKey ? config.aiModel : null,
      enabled: plan.features.includes('ai.builder'),
      dailyLimit: limits.aiLimit,
      usedToday: Number(row ? row.value : 0),
    });
  });

  app.post('/api/ai/generate', requireAuth, async (req, res) => {
    const plan = await resolvePlan(req.user!.id, { botId: pickString(req.body?.botId, 40) || null });
    const gate = gateFeature(plan, 'ai.builder');
    if (gate) return res.status(403).json(gate);
    if (!config.aiKey) {
      return res.status(503).json({ error: 'ai_not_configured', message: 'The AI Builder needs an AI provider key. Add AI_API_KEY in Settings → Environment variables to enable it.' });
    }

    const limits = interpreterLimits(plan);
    const mode = ['command', 'event', 'embed', 'fullscript', 'template', 'fix', 'debug', 'explain'].includes(req.body?.mode) ? req.body.mode : 'command';
    const prompt = pickString(req.body?.prompt, 4000).trim();
    const code = pickString(req.body?.code, 8000);
    const eventKey = pickString(req.body?.eventKey, 60);
    const fnName = pickString(req.body?.functionName, 60);
    if (!prompt && !code && !fnName) return res.status(400).json({ error: 'empty_prompt', message: 'Describe what you want the AI to build.' });

    const db = await getDb();
    const key = dayKey() + '#' + req.user!.id;
    const usedRow = await db.get('SELECT value FROM usage_counters WHERE day = ? AND kind = ? AND user_id = ?', [key, AI_KIND, req.user!.id]);
    const usedBefore = Number(usedRow ? usedRow.value : 0);
    if (usedBefore >= limits.aiLimit) {
      return res.status(429).json({ error: 'ai_limit_reached', message: 'Daily AI limit reached (' + limits.aiLimit + ' per day). Request a higher plan for more AI generations.', used: usedBefore, limit: limits.aiLimit });
    }

    const language = req.body?.language === 'ar' ? 'Arabic' : 'English';
    const system = BASE_SYSTEM_PROMPT + '\n' + functionCatalogLine() + '\nAvailable events: ' + EVENTS.map((e: any) => e.key).join(', ') + '\nAnswer in ' + language + '.';
    const parts: string[] = [MODE_PROMPTS[mode] || MODE_PROMPTS.command];
    if (eventKey) parts.push('Target event: ' + eventKey);
    if (prompt) parts.push('Request: ' + prompt);
    if (code) parts.push('Existing BotivaScript:\n' + code);
    if (fnName) parts.push('Function: ' + fnName + '\nSignature: ' + JSON.stringify((SIGNATURES as any)[fnName] || null));
    const user = parts.join('\n');

    let raw: string;
    try {
      raw = await callProvider([
        { role: 'system', content: system },
        { role: 'user', content: user.slice(0, 12000) },
      ]);
    } catch (e: any) {
      const status = e && e.name === 'AbortError' ? 504 : 502;
      return res.status(status).json({ error: 'ai_provider_error', message: (e && e.message) || 'AI provider request failed.', fallback: false });
    }

    const quota = await consumeAiQuota(req.user!.id, limits.aiLimit);
    if (!quota.ok) return res.status(429).json({ error: 'ai_limit_reached', message: 'Daily AI limit reached.', used: quota.used, limit: limits.aiLimit });

    if (mode === 'explain') {
      return res.json({ ok: true, mode, code: cleanCode(raw), explanation: raw, diagnostics: [], valid: true, used: quota.used, limit: limits.aiLimit });
    }

    const generated = cleanCode(raw);
    const diagnostics = normalizeDiagnostics(validateBvs(generated, { maxScriptLength: limits.maxScriptLength, plan: plan.tier, customFunctions: [] } as any));
    res.json({
      ok: true, mode, code: generated, explanation: '',
      diagnostics, valid: diagnostics.every((d) => d.severity !== 'error'),
      used: quota.used, limit: limits.aiLimit,
    });
  });

  // Conversation-style helper used by the AI panel for further refinements.
  app.post('/api/ai/refine', requireAuth, async (req, res) => {
    const plan = await resolvePlan(req.user!.id);
    const gate = gateFeature(plan, 'ai.builder');
    if (gate) return res.status(403).json(gate);
    if (!config.aiKey) return res.status(503).json({ error: 'ai_not_configured', message: 'Add AI_API_KEY in Settings → Environment variables to enable the AI Builder.' });
    const limits = interpreterLimits(plan);
    const db = await getDb();
    const key = dayKey() + '#' + req.user!.id;
    const usedRow = await db.get('SELECT value FROM usage_counters WHERE day = ? AND kind = ? AND user_id = ?', [key, AI_KIND, req.user!.id]);
    const usedBefore = Number(usedRow ? usedRow.value : 0);
    if (usedBefore >= limits.aiLimit) return res.status(429).json({ error: 'ai_limit_reached', message: 'Daily AI limit reached (' + limits.aiLimit + ' per day).', used: usedBefore, limit: limits.aiLimit });

    const history = Array.isArray(req.body?.history) ? req.body.history.slice(-10) : [];
    const message = pickString(req.body?.message, 3000).trim();
    if (!message) return res.status(400).json({ error: 'empty_prompt' });
    const messages: { role: string; content: string }[] = [{ role: 'system', content: BASE_SYSTEM_PROMPT + '\n' + functionCatalogLine() }];
    for (const h of history) {
      if (h && (h.role === 'user' || h.role === 'assistant') && typeof h.content === 'string') messages.push({ role: h.role, content: h.content.slice(0, 4000) });
    }
    messages.push({ role: 'user', content: message });

    let raw: string;
    try {
      raw = await callProvider(messages);
    } catch (e: any) {
      return res.status(e && e.name === 'AbortError' ? 504 : 502).json({ error: 'ai_provider_error', message: (e && e.message) || 'AI provider request failed.' });
    }
    const quota = await consumeAiQuota(req.user!.id, limits.aiLimit);
    const cleaned = cleanCode(raw);
    const diagnostics = cleaned.includes('$') ? normalizeDiagnostics(validateBvs(cleaned, { maxScriptLength: limits.maxScriptLength, plan: plan.tier, customFunctions: [] } as any)) : [];
    res.json({ ok: true, reply: raw, code: cleaned.includes('$') ? cleaned : '', diagnostics, used: quota.used, limit: limits.aiLimit });
  });
}
