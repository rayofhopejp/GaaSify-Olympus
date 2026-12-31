import { discordCommands } from '../services/bot/src/discord.js';
import { readFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { registrationError } from '../services/bot/src/registration-error.js';
// Explicit opt-in: this script mutates Discord. Never executed by tests/demo/synth/install.
if (!process.argv.includes('--connect')) {
  console.log(JSON.stringify(discordCommands, null, 2));
  console.log('Preview only. After approval: --connect --from-aws uses the deployed stack and its Discord secret.');
  console.log('Alternatively supply DISCORD_APPLICATION_ID, DISCORD_GUILD_ID and a token file with --connect.');
} else {
  let { DISCORD_APPLICATION_ID: app, DISCORD_GUILD_ID: guild } = process.env;
  let token = process.env.DISCORD_BOT_TOKEN;
  const tokenFile = process.argv.slice(process.argv.indexOf('--connect') + 1).find(arg => !arg.startsWith('--'));
  if (process.argv.includes('--from-aws')) {
    if (tokenFile) throw new Error('Choose either --from-aws or a local token file');
    const connection = fromAWS();
    app = connection.app; guild = connection.guild; token = connection.token;
  } else if (tokenFile) {
    try { token = (JSON.parse(await readFile(tokenFile, 'utf8')) as { token?: string }).token; }
    catch { throw new Error('Could not read Discord token file'); }
  }
  if (!token || !app || !guild || !/^\d{17,24}$/.test(app) || !/^\d{17,24}$/.test(guild)) throw new Error('Missing or invalid Discord configuration');
  for (const command of discordCommands) {
    const response = await fetch(`https://discord.com/api/v10/applications/${app}/guilds/${guild}/commands`, {
      method: 'POST', headers: { Authorization: `Bot ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(command), signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) throw await registrationError(response, app, guild);
    if ('options' in command) {
      const registered = await response.json() as { options?: { name: string }[] };
      const names = registered.options?.map(option => option.name).sort();
      if (names?.join(',') !== command.options.map(option => option.name).sort().join(',')) {
        throw new Error('Unexpected /gaasify subcommands');
      }
    }
    console.log(`Registered /${command.name} for the configured guild.`);
  }
}

function fromAWS(): { app: string; guild: string; token: string } {
  const region = process.env.AWS_REGION ?? process.env.AWS_DEFAULT_REGION ?? 'ap-northeast-1';
  function json(args: string[]): Record<string, unknown> {
    try {
      return JSON.parse(execFileSync('aws', [...args, '--region', region, '--output', 'json', '--no-cli-pager'],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 1024 * 1024 })) as Record<string, unknown>;
    } catch { throw new Error('Could not read AWS configuration; check aws login and the GaaSifyBot stack'); }
  }
  const stacks = json(['cloudformation', 'describe-stacks', '--stack-name', 'GaaSifyBot']).Stacks as
    { Parameters?: { ParameterKey: string; ParameterValue: string }[]; Outputs?: { OutputKey: string; OutputValue: string }[] }[] | undefined;
  const stack = stacks?.[0];
  const app = stack?.Parameters?.find(item => item.ParameterKey === 'DiscordApplicationId')?.ParameterValue;
  const guild = stack?.Parameters?.find(item => item.ParameterKey === 'DiscordGuildId')?.ParameterValue;
  const arn = stack?.Outputs?.find(item => item.OutputKey === 'DiscordSecretArn')?.OutputValue;
  if (!app || !guild || !arn) throw new Error('Discord connection parameters are missing from GaaSifyBot');
  const value = json(['secretsmanager', 'get-secret-value', '--secret-id', arn]).SecretString;
  let token: unknown;
  try { token = (JSON.parse(String(value)) as { token?: unknown }).token; }
  catch { throw new Error('Discord secret must contain a JSON token field'); }
  if (typeof token !== 'string' || !token || token === 'REPLACE_ME') throw new Error('Set the token field in the Discord AWS secret first');
  return { app, guild, token };
}
