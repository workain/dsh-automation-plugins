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

test('engines.dsh admits our builds of DSH from 0.2.2-rc.5-workain.60 on, not older ones and not 0.2.3 prereleases', () => {
  for (const runtime of ['0.2.2-rc.5-workain.60', '0.2.2-rc.5-workain.61', '0.2.2-rc.5-workain.100']) {
    assert.equal(evaluatePluginCompatibility(manifest, {}, runtime), undefined, runtime);
  }
  for (const runtime of ['0.2.2-rc.4', '0.2.2-rc.5', '0.2.2-rc.5-workain.58', '0.2.2-rc.5-workain.59', '0.2.3-alpha.3', '0.2.3']) {
    assert.ok(evaluatePluginCompatibility(manifest, {}, runtime)?.requirements?.['engines.dsh'], runtime);
  }
});
