// Discord Music Bot
import { assertBotConfig, config } from './config.js';
import { registerSlashCommands } from './register-commands.js';

assertBotConfig({ requireToken: true, requireClientId: true });

await registerSlashCommands({
  token: config.token,
  clientId: config.clientId,
  guildId: config.guildId,
  silent: false
});
