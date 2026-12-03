import { dshInstallAnchor } from './dsh-install.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { NATIVE_VERSION, isNativeVersion } from '../build-clock.mjs';
import { clockModuleSource } from '../clock-loader.js';

const anchor = process.env.CLOCK_INSTALL_ANCHOR || dshInstallAnchor();
const here = new URL('..', import.meta.url);

test('native version admits rc.5 and our 0.2.2-rc.5-workain.N build only', () => {
  for (const version of [NATIVE_VERSION, '0.2.2-rc.5-workain.0', '0.2.2-rc.5-workain.1', '0.2.2-rc.5-workain.42']) assert.equal(isNativeVersion(version), true, version);
  for (const version of ['0.2.2-rc.4', '0.2.2-rc.6', '0.2.2', '0.2.3-alpha.3', '0.2.2-rc.5-workain', '0.2.2-rc.5-workain.01', '0.2.2-rc.5-workain.1.2',
    '0.2.2-rc.5-other.1', '0.2.2-rc.5.workain.1', ' 0.2.2-rc.5', '0.2.2-rc.5\n', undefined, null, 5]) assert.equal(isNativeVersion(version), false, String(version));
});

// The installed manifest is replaced in an overlay whose code still resolves to the real rc.5
// artifacts: only the version string differs, so the fingerprints alone stay decisive.
function withVersion(version, check) {
  const realManifest = createRequire(realpathSync(anchor)).resolve('@deepseek-ai/dsh-schedule/package.json');
  const root = mkdtempSync(join(tmpdir(), 'clock-version-'));
  try {
    const pkg = join(root, 'node_modules/@deepseek-ai/dsh-schedule');
    mkdirSync(pkg, { recursive: true });
    writeFileSync(join(root, 'package.json'), '{"private":true}');
    writeFileSync(join(pkg, 'package.json'), JSON.stringify({ ...JSON.parse(readFileSync(realManifest, 'utf8')), version }));
    symlinkSync(join(dirname(realManifest), 'lib'), join(pkg, 'lib'), 'dir');
    return check(join(root, 'package.json'));
  } finally { rmSync(root, { recursive: true, force: true }); }
}

test('clock loader accepts a workain-versioned rc.5 install and still fingerprints it', () => {
  const expected = clockModuleSource(anchor).length;
  for (const version of [NATIVE_VERSION, '0.2.2-rc.5-workain.3']) withVersion(version, overlay => assert.equal(clockModuleSource(overlay).length, expected, version));
  for (const version of ['0.2.2-rc.6', '0.2.2-rc.5-other.1']) withVersion(version, overlay => assert.throws(() => clockModuleSource(overlay), /Unsupported native schedule version/, version));
});

test('shipped runtime-v030 clock loader is the tested copy', () => {
  for (const file of ['build-clock.mjs', 'clock-loader.js']) {
    assert.equal(readFileSync(new URL('runtime-v030/' + file, here), 'utf8'), readFileSync(new URL(file, here), 'utf8'), file);
  }
});
