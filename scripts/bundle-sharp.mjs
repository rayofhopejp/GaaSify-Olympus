import { cpSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

// Lambda runs on Linux x64. Keep the native bindings next to the JS package.
for (const name of ['sharp', '@img/colour', 'detect-libc', 'semver', '@img/sharp-linux-x64', '@img/sharp-libvips-linux-x64']) {
  const destination = '.build/' + (process.argv[2] ?? 'bot') + '/node_modules/' + name;
  mkdirSync(dirname(destination), { recursive: true });
  cpSync('node_modules/' + name, destination, { recursive: true });
}
