// Discord Music Bot
import 'dotenv/config';

export const config = {
  token: process.env.DISCORD_TOKEN?.trim() || '',
  clientId: process.env.DISCORD_CLIENT_ID?.trim() || null,
  guildId: process.env.DISCORD_GUILD_ID?.trim() || null,
  ytdlpPath: process.env.YTDLP_PATH?.trim() || null,
  ytdlpCookies: process.env.YTDLP_COOKIES?.trim() || null,
  ytdlpCookiesFromBrowser: process.env.YTDLP_COOKIES_FROM_BROWSER?.trim() || null,
  autoDeployCommands: process.env.AUTO_DEPLOY_COMMANDS !== 'false',
  disableInstanceLock: process.env.DISABLE_INSTANCE_LOCK === '1'
};

export function assertBotConfig({ requireToken = true, requireClientId = false } = {}) {
  const missing = [];

  if (requireToken && !config.token) missing.push('DISCORD_TOKEN');
  if (requireClientId && !config.clientId) missing.push('DISCORD_CLIENT_ID');

  if (missing.length > 0) {
    throw new Error(`Missing required environment variables: ${missing.join(', ')}`);
  }
}
