// Discord REST helpers used by the backend (token validation, invite URLs).

const API = 'https://discord.com/api/v10';

export interface DiscordBotIdentity { id: string; username: string; globalName: string | null; avatar: string | null; }

export async function validateDiscordToken(token: string): Promise<{ ok: true; user: DiscordBotIdentity } | { ok: false; error: string; status?: number }> {
  const t = String(token || '').trim();
  if (t.length < 40 || /\s/.test(t)) return { ok: false, error: 'invalid_format' };
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 8000);
    const r = await fetch(`${API}/users/@me`, { headers: { Authorization: `Bot ${t}` }, signal: ctrl.signal });
    clearTimeout(timer);
    if (r.status === 401) return { ok: false, error: 'unauthorized', status: 401 };
    if (!r.ok) return { ok: false, error: `discord_http_${r.status}`, status: r.status };
    const j: any = await r.json();
    if (!j?.id || !j?.username) return { ok: false, error: 'unexpected_response' };
    if (!j.bot) return { ok: false, error: 'not_a_bot_token' };
    return { ok: true, user: { id: String(j.id), username: String(j.username), globalName: j.global_name ?? null, avatar: j.avatar ?? null } };
  } catch (e: any) {
    return { ok: false, error: e?.name === 'AbortError' ? 'timeout' : 'network_error' };
  }
}

export function botInviteUrl(clientId: string) {
  return `https://discord.com/oauth2/authorize?client_id=${encodeURIComponent(clientId)}&scope=bot+applications.commands&permissions=8`;
}
