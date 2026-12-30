import { DEFAULT_OWNER_DISCORD_ID } from '../../../packages/shared/src/index';

const port = Number(process.env.PORT || 3000);

export const config = {
  port,
  appUrl: (process.env.APP_URL || `http://localhost:${port}`).replace(/\/$/, ''),
  isProd: process.env.NODE_ENV === 'production',
  sessionSecret: process.env.SESSION_SECRET || '',
  tokenKey: process.env.TOKEN_ENCRYPTION_KEY || '',
  discordClientId: process.env.DISCORD_CLIENT_ID || '',
  discordClientSecret: process.env.DISCORD_CLIENT_SECRET || '',
  discordRedirectUri: process.env.DISCORD_REDIRECT_URI || '',
  botToken: process.env.DISCORD_BOT_TOKEN || '',
  ownerId: process.env.OWNER_ID || DEFAULT_OWNER_DISCORD_ID,
  aiKey: process.env.AI_API_KEY || '',
  aiBaseUrl: (process.env.AI_BASE_URL || 'https://api.openai.com/v1').replace(/\/$/, ''),
  aiModel: process.env.AI_MODEL || 'gpt-4o-mini',
  allowDevLogin: process.env.ALLOW_DEV_LOGIN === '1' && process.env.NODE_ENV !== 'production',
  sessionTtlMs: 7 * 86400_000,
  appVersion: '1.0.0',
};

export function ownerDiscordId(): string {
  return config.ownerId;
}

export function oauthConfigured(): boolean {
  return !!(config.discordClientId && config.discordClientSecret);
}

export function callbackUrl(): string {
  if (config.discordRedirectUri) return config.discordRedirectUri;
  return `${config.appUrl}/auth/callback`;
}

export function envReport() {
  return {
    oauth: oauthConfigured(),
    mainBot: !!config.botToken,
    ai: !!config.aiKey,
    database: process.env.DATABASE_URL ? 'postgres' : 'sqlite',
    ownerId: config.ownerId,
    devLogin: config.allowDevLogin,
  };
}
