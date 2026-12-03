import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';

const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const runtime = new URL('../runtime-v031/', import.meta.url);

// A dsh package listed under dependencies is installed into the profile as a second copy, which
// shadows the running dsh's own one (on a 0.2.2-rc.5-workain.N build it disabled the llm row and
// failed startup). Shared dsh packages are peers, resolved from the running installation.
test('dsh packages imported at runtime are peers, never installed copies', () => {
  const imported = new Set();
  for (const file of readdirSync(runtime).filter(name => name.endsWith('.js'))) {
    for (const [, specifier] of readFileSync(new URL(file, runtime), 'utf8').matchAll(/\bfrom\s+['"]([^'"]+)['"]/g)) {
      if (specifier.startsWith('@deepseek-ai/')) imported.add(specifier.split('/').slice(0, 2).join('/'));
    }
  }
  assert.ok(imported.size > 0);
  for (const name of imported) assert.ok(Object.hasOwn(manifest.peerDependencies ?? {}, name), name);
  for (const field of ['dependencies', 'optionalDependencies']) {
    assert.deepEqual(Object.keys(manifest[field] ?? {}).filter(name => name.startsWith('@deepseek-ai/')), [], field);
  }
});
