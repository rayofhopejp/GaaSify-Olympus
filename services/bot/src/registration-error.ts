// Never include raw Discord response bodies/messages: keep credentials and echoed input out of errors.
export async function registrationError(response: Response, app: string, guild: string): Promise<Error> {
  let code: number | null = null;
  try {
    const value: unknown = await response.json();
    if (value && typeof value === 'object' && 'code' in value && Number.isSafeInteger(value.code)) code = value.code as number;
  } catch { /* Non-JSON responses still produce a safe status-only error. */ }
  const prefix = `Discord command registration failed (HTTP ${response.status}${code === null ? '' : `, Discord code ${code}`}).`;
  if (response.status === 401) return new Error(`${prefix} Check that the AWS secret contains the current Bot Token for this application.`);
  if (response.status === 403 && code === 50001) {
    const invite = new URL('https://discord.com/oauth2/authorize');
    invite.search = new URLSearchParams({ client_id: app, scope: 'bot applications.commands', permissions: '3072',
      guild_id: guild, disable_guild_select: 'true' }).toString();
    return new Error(`${prefix} Missing Access: verify the configured Server ID and install the bot in that server with bot + applications.commands scopes. Invite: ${invite}`);
  }
  if (response.status === 403) return new Error(`${prefix} Check the application/token pairing, Server ID and the app's server installation.`);
  return new Error(prefix);
}
