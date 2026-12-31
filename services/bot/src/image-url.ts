export function isDiscordImage(value: string): boolean {
  if (value.length > 2048) return false;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.port && !url.username && !url.password && !url.hash &&
      ['cdn.discordapp.com', 'media.discordapp.net'].includes(url.hostname) &&
      /^\/attachments\/\d+\/\d+\/[^/]+$/.test(url.pathname);
  } catch { return false; }
}
