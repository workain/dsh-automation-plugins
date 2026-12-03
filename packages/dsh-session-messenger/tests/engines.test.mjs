import { dshInstallAnchor } from './dsh-install.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

// The installed DSH's own admission check (engines.dsh, semver with prereleases), not a re-implementation.
const boot = createRequire(dshInstallAnchor()).resolve('@deepseek-ai/dsh-app-boot');
const { evaluatePluginCompatibility } = await import(pathToFileURL(boot).href);
const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

test('engines.dsh admits DSH 0.2.2-rc.5 and our 0.2.2-rc.5-workain.N build, not 0.2.3 prereleases', () => {
  for (const runtime of ['0.2.2-rc.5', '0.2.2-rc.5-workain.1', '0.2.2-rc.5-workain.17']) {
    assert.equal(evaluatePluginCompatibility(manifest, {}, runtime), undefined, runtime);
  }
  for (const runtime of ['0.2.2-rc.4', '0.2.3-alpha.3', '0.2.3']) {
    assert.ok(evaluatePluginCompatibility(manifest, {}, runtime)?.requirements?.['engines.dsh'], runtime);
  }
});
