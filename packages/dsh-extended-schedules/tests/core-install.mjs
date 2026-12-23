import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dshInstallAnchor } from './dsh-install.mjs';

const fixture = name => fileURLToPath(new URL('./fixtures/' + name, import.meta.url));

/** Compiled `@deepseek-ai/dsh-schedule` of core build 53, and its generated Remote face. */
export const CORE_53 = { index: fixture('schedule-core-53.js'), face: fixture('schedule-face-core-53.js') };

/** The same of core build 54. Its Remote face is that of build 53. */
export const CORE_54 = { index: fixture('schedule-core-54.js'), face: CORE_53.face };

/**
 * The real installation with other compiled schedule files; every other package is linked. Removed at process exit.
 */
export function installWithSchedule({ index, face }) {
  const schedule = dirname(createRequire(realpathSync(dshInstallAnchor())).resolve('@deepseek-ai/dsh-schedule/package.json'));
  const modules = dirname(dirname(schedule));
  const root = mkdtempSync(join(tmpdir(), 'clock-schedule-'));
  process.on('exit', () => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, 'package.json'), '{"private":true}');
  const target = join(root, 'node_modules');
  // Copied, because its real path decides where its imports are found.
  cpSync(schedule, join(target, '@deepseek-ai/dsh-schedule'), { recursive: true });
  for (const name of readdirSync(modules)) {
    if (name.startsWith('.')) continue;
    const scoped = name.startsWith('@');
    if (scoped) mkdirSync(join(target, name), { recursive: true });
    for (const entry of scoped ? readdirSync(join(modules, name)).map(child => join(name, child)) : [name]) {
      const at = join(target, entry);
      if (!existsSync(at)) symlinkSync(realpathSync(join(modules, entry)), at, 'dir');
    }
  }
  if (index !== undefined) cpSync(index, join(target, '@deepseek-ai/dsh-schedule/lib/index.js'));
  if (face !== undefined) cpSync(face, join(target, '@deepseek-ai/dsh-schedule/lib/typert.host.js'));
  return join(root, 'package.json');
}
