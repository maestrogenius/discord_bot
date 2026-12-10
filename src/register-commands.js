// Discord Music Bot — Slash Command Registration
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { REST, Routes } from 'discord.js';
import { commands } from './commands.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const commandsHashPath = path.resolve(__dirname, '..', 'data', '.commands-hash.json');

function computeCommandsSignature(clientId, guildId) {
  return crypto
    .createHash('sha256')
    .update(JSON.stringify({ clientId, guildId: guildId || 'global', commands }))
    .digest('hex');
}

export async function registerSlashCommands({ token, clientId, guildId = null, silent = false }) {
  if (!token || !clientId) {
    throw new Error('Cannot register slash commands without token and clientId');
  }

  const rest = new REST({ version: '10' }).setToken(token);

  if (guildId) {
    if (!silent) console.log('Clearing global commands to prevent conflicts...');
    await rest.put(Routes.applicationCommands(clientId), { body: [] });
    if (!silent) console.log(`Registering ${commands.length} guild commands for guild ${guildId}...`);
    await rest.put(Routes.applicationGuildCommands(clientId, guildId), { body: commands });
    if (!silent) console.log(`Successfully registered ${commands.length} guild commands.`);
  } else {
    if (!silent) console.log(`Registering ${commands.length} global commands...`);
    await rest.put(Routes.applicationCommands(clientId), { body: commands });
    if (!silent) console.log(`Successfully registered ${commands.length} global commands.`);
  }

  const hash = computeCommandsSignature(clientId, guildId);
  await fs.mkdir(path.dirname(commandsHashPath), { recursive: true });
  await fs.writeFile(commandsHashPath, JSON.stringify({ hash, updatedAt: new Date().toISOString() }), 'utf8');
}

export async function ensureSlashCommandsRegistered({ token, clientId, guildId = null }) {
  if (!token || !clientId) return;

  const targetHash = computeCommandsSignature(clientId, guildId);
  try {
    const raw = await fs.readFile(commandsHashPath, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed?.hash === targetHash) {
      return;
    }
  } catch {
    // No cached hash yet — register now
  }

  await registerSlashCommands({ token, clientId, guildId, silent: true });
  const scopeLabel = guildId ? `guild ${guildId}` : 'global';
  console.log(`[Commands] Registered ${commands.length} slash commands (${scopeLabel}).`);
}
