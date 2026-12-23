/** A core build that this version does not know: no timer code of it runs, and the log says so once. */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { apply } from '../runtime-v030/clock-loader.js';
import { CORE_53, installWithSchedule } from './core-53-install.mjs';

for (const [name, changed, cause] of [
  ['compiled schedule file', 'index', 'Unsupported installed dependency artifact: @deepseek-ai/dsh-schedule'],
  ['generated Remote face', 'face', 'Unsupported native schedule Remote face'],
]) test('an unknown ' + name + ' stops the clock with one clear error', async t => {
  const root = mkdtempSync(join(tmpdir(), 'clock-unknown-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const unknown = join(root, 'unknown.js');
  writeFileSync(unknown, readFileSync(CORE_53[changed], 'utf8') + '\n');
  const errors = [], used = [];
  const ctx = {
    profileContext: { installAnchor: installWithSchedule({ ...CORE_53, [changed]: unknown }) },
    logger: { error: message => errors.push(message) },
    typert: { register: () => used.push('typert') },
    effect: () => used.push('effect'),
    plugin: () => used.push('plugin'),
  };
  await assert.rejects(apply(ctx), new RegExp(cause));
  assert.deepEqual(used, []);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /^NO SCHEDULED TASK RUNS ON THIS HOST: /);
  assert.ok(errors[0].endsWith('Cause: ' + cause), errors[0]);
});
