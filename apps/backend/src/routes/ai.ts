// AI Builder — real provider integration (OpenAI-compatible chat completions).
// Generated code is validated against the real BotivaScript compiler/interpreter before returning.
// Feature gating and daily AI usage limits are enforced server-side.

import express from 'express';
import { getDb, newId, audit, dayKey } from '../../../../packages/db/src/index';
import { KNOWN_FUNCTION_NAMES, SIGNATURES } from '../../../../packages/function-registry/src/index';
import { EVENTS } from '../../../../packages/event-registry/src/index';
import { validateBvs } from '../../../../packages/interpreter/src/index';
import { requireAuth } from '../auth';
import { config } from '../config';
import { resolvePlan, interpreterLimits } from '../plan-engine';
import { gateFeature, ownedBot, pickString } from '../util';

const AI_KIND = 'ai_calls';

const BASE_SYSTEM_PROMPT = `You are the BOTIVA AI Builder, an expert in BotivaScript (BVS), a BDFD-style Discord bot scripting language.
Rules:
- Output ONLY BotivaScript code. No markdown fences, no explanations, no prose, unless the user explicitly requests explanation.
- Functions start with "$" and take arguments in square brackets separated by ";" e.g. $sendMessage[Hello $username!].
- Core example:
$nomention
$title[Welcome]
$description[Hello $username!]
$color[#8B5CF6]
$footer[Powered by BOTIVA]
$sendMessage[Welcome to the server!]
- Conditions: $if[condition] ... $elseif[condition] ... $else ... $endif. Operators: ==, !=, >, <, >=, <=, AND, OR, NOT.
- Local vars: $let[name;value] and $get[name]; persistent: $setVar[name;value], $var[name], $setGlobalVar, $globalVar, $setServerVar, $serverVar, $setUserVar, $userVar.
- Embed functions: $title, $description, $color, $footer, $author, $thumbnail, $image, $field[name;value;inline], $timestamp, $clearEmbed, $sendEmbed.
- Interactions: $addButton[style;customID;label;disabled], $addSelectMenu[customID;placeholder], $addModal[customID;title], $interactionReply[text], $deferReply, $followUp[text], $editReply[text].
- NEVER use functions that are not in the available function list.`;
`;

function functionCatalogLine(): string {
  return `Available functions (${KNOWN_FUNCTION_NAMES.length}): ${KNOWN_FUNCTION_NAMES.join(', ')}`;
}

function cleanCode(raw: string): string {
  let s = String(raw || '').trim();
  const fence = s.match(/```(?:bvs|botivascript|txt|javascript|js)?\s*([\s\S]*?)```/i);
  if (fence) s = fence[1].trim();
  return s.replace(/^```[a-z]*\s*/i, '').replace(/```$/, '').trim();
}

async function callProvider(messages: { role: string; content: string }[], maxTokens = 900): Promise<string> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 45_000);
  try {
    const res = await fetch(`${config.aiBaseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${config.aiKey}` },
      body: JSON.stringify({ model: config.aiModel, messages, temperature: 0.3, max_tokens: maxTokens }),
      signal: ctrl.signal,
    });
    const text = await res.text();
    if (!res.ok) {
      let msg = `Provider returned HTTP ${res.status}`;
      try { const j = JSON.parse(text); if (j?.error?.message) msg = String(j.error.message).slice(0, 300); } catch {}
      const err: any = new Error(msg);
      err.providerStatus = res.status;
      throw err;
    }
    const data = JSON.parse(text);
    const content = data?.choices?.[0]?.message?.content;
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
  fix: 'Fix the provided BotivaScript so it compiles and runs correctly. Keep behavior, respond with fixed code only.',
  debug: 'Diagnose and rewrite the provided BotivaScript to resolve the described error. Respond with fixed code only.',
  explain: 'Explain the BotivaScript or function clearly and concisely in a few sentences.',
};

export function registerAiRoutes(app: express.Express) {
  app.get('/api/ai/status', requireAuth, async (req, res) => {
    const plan = await resolvePlan(req.user!.id);
    const db = await getDb();
    const row = await db.get('SELECT value FROM usage_counters WHERE day = ? AND kind = ? AND user_id = ?', [`${dayKey()}#${req.user!.id}`, AI_KIND, req.user!.id]);
    const limits = interpreterLimits(plan);
    res.json({
      configured: !!config.aiKey, model: config.aiKey ? config.aiModel : null,
      enabled: plan.features.includes('ai.builder'),
      dailyLimit: limits.aiLimit, usedToday: Number(row?.value || 0),
      limits: { steps: limits.steps, timeoutMs: limits.timeoutMs, maxScriptLength: limits.maxScriptLength },
    });
  });

  app.post('/api/ai/generate', requireAuth, async (req, res) => {
    const db = await getDb();
    const plan = await resolvePlan(req.user!.id, { botId: pickString(req.body?.botId, 40) || null });
    const gate = gateFeature(plan, 'ai.builder');
    if (gate) return res.status(403).json(gate);
    if (!config.aiKey) {
      return res.status(503).json({ error: 'ai_not_configured', message: 'The AI Builder needs an AI provider key. Add AI_API_KEY in Settings → Environment variables to enable it.' });
    }

    const limits = interpreterLimits(plan);
    const key = `${dayKey()}#${req.user!.id}`;
    const usedRow = await db.get('SELECT value FROM usage_counters WHERE day = ? AND kind = ? AND user_id = ?', [key, AI_KIND, req.user!.id]);
    const used = Number(usedRow?.value || 0);
    if (used >= limits.aiLimit) {
      return res.status(429).json({ error: 'ai_limit_reached', message: `Daily AI limit reached (${limits.aiLimit}/day). Upgrade your plan for more AI generations.`, used, limit: limits.aiLimit });
    }

    const mode = ['command', 'event', 'embed', 'fullscript', 'template', 'fix', 'debug', 'explain'].includes(req.body?.mode) ? req.body.mode : 'command';
    const prompt = pickString(req.body?.prompt, 4000).trim();
    const code = pickString(req.body?.code, 8000);
    const eventKey = pickString(req.body?.eventKey, 60);
    if (!prompt && !code) return res.status(400).json({ error: 'empty_prompt', message: 'Describe what you want the AI to build.' });

    const language = req.body?.language === 'ar' ? 'Arabic' : 'English';
    const system = `${BASE_SYSTEM_PROMPT}\n${functionCatalogLine()}\nAvailable events: ${EVENTS.map((e) => e.key).join(', ')}\nAnswer in ${language}.`;
    let user = `${MODE_PROMPTS[mode]}\n`;
    if (eventKey) user += `Target event: ${eventKey}\n`;
    if (prompt) user += `Request: ${prompt}\n`;
    if (code) user += `Existing BotivaScript:\n${code}\n`;
    if (mode === 'explain' && pickString(req.body?.functionName, 60)) user += `Function: ${pickString(req.body?.functionName, 60)}\nSignature: ${JSON.stringify((SIGNATURES as any)[pickString(req.body?.functionName, 60)] || null)}\n`;

    let raw: string;
    try {
      raw = await callProvider([
        { role: 'system', content: system },
        { role: 'user', content: user.slice(0, 12000) },
      ]);
    } catch (e: any) {
      const status = e?.name === 'AbortError' ? 504 : 502;
      return res.status(status).json({ error: 'ai_provider_error', message: e?.message || 'AI provider request failed.', fallback: false });
    }

    if (usedRow) await db.run('UPDATE usage_counters SET value = value + 1 WHERE day = ? AND kind = ? AND user_id = ?', [key, AI_KIND, req.user!.id]);
    else await db.run('INSERT INTO usage_counters (day, kind, user_id, value) VALUES (?,?,?,1)', [key, AI_KIND, req.user!.id]);
    await db.run('UPDATE usage_counters SET value = value + 1 WHERE day = ? AND kind = ? AND user_id = ?', [dayKey(), 'ai', '__global__']).catch(() => {});

    if (mode === 'explain') {
      return res.json({ ok: true, mode, code: cleanCode(raw), explanation: raw, diagnostics: [], valid: true, used: used + 1, limit: limits.aiLimit, fallback: false });
    }

    const generated = cleanCode(raw);
    const diagnostics = validateBvs(generated, { maxScriptLength: limits.maxScriptLength, plan, customFunctions: [] });
    res.json({
      ok: true, mode, code: generated, explanation: '',
      diagnostics: diagnostics.map((d: any) => ({ severity: d.severity || d.level || 'error', message: d.message, line: d.line ?? null, column: d.column ?? null, code: d.code || null })),
      valid: diagnostics.every((d: any) => (d.severity || d.level || 'error') !== 'error'),
      used: used + 1, limit: limits.aiLimit, fallback: false,
    });
  });

  // Conversation-style helper used by the AI panel for further refinements.
  app.post('/api/ai/refine', requireAuth, async (req, res) => {
    const db = await getDb();
    const plan = await resolvePlan(req.user!.id);
    const gate = gateFeature(plan, 'ai.builder');
    if (gate) return res.status(403).json(gate);
    if (!config.aiKey) return res.status(503).json({ error: 'ai_not_configured', message: 'Add AI_API_KEY in Settings → Environment variables to enable the AI Builder.' });
    const limits = interpreterLimits(plan);
    const key = `${dayKey()}#${req.user!.id}`;
    const usedRow = await db.get('SELECT value FROM usage_counters WHERE day = ? AND kind = ? AND user_id = ?', [key, AI_KIND, req.user!.id]);
    const used = Number(usedRow?.value || 0);
    if (used >= limits.aiLimit) return res.status(429).json({ error: 'ai_limit_reached', message: `Daily AI limit reached (${limits.aiLimit}/day).`, used, limit: limits.aiLimit });
    const history = Array.isArray(req.body?.history) ? req.body.history.slice(-10) : [];
    const message = pickString(req.body?.message, 3000).trim();
    if (!message) return res.status(400).json({ error: 'empty_prompt' });
    const messages: { role: string; content: string }[] = [{ role: 'system', content: `${BASE_SYSTEM_PROMPT}\n${functionCatalogLine()}` }];
    for (const h of history) {
      if (h && (h.role === 'user' || h.role === 'assistant') && typeof h.content === 'string') messages.push({ role: h.role, content: h.content.slice(0, 4000) });
    }
    messages.push({ role: 'user', content: message });
    let raw: string;
    try { raw = await callProvider(messages); } catch (e: any) { return res.status(e?.name === 'AbortError' ? 504 : 502).json({ error: 'ai_provider_error', message: e?.message || 'AI provider request failed.', fallback: false }); }
    if (usedRow) await db.run('UPDATE usage_counters SET value = value + 1 WHERE day = ? AND kind = ? AND user_id = ?', [key, AI_KIND, req.user!.id]);
    else await db.run('INSERT INTO usage_counters (day, kind, user_id, value) VALUES (?,?,?,1)', [key, AI_KIND, req.user!.id]);
    const cleaned = cleanCode(raw);
    const diagnostics = cleaned.includes('$') ? validateBvs(cleaned, { maxScriptLength: limits.maxScriptLength, plan, customFunctions: [] }) : [];
    res.json({ ok: true, reply: raw, code: cleaned.includes('$') ? cleaned : '', diagnostics, used: used + 1, limit: limits.aiLimit, fallback: false });
  });
}
