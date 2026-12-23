import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Script } from 'node:vm';

const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8');
// Parse source only. Do not execute the loader, React, a renderer, or a fake DOM.
test('plain ModuleLoader JavaScript parses and requires only React', () => {
  assert.doesNotThrow(() => new Script(source, { filename: 'client.js' }));
  assert.match(source, /id: '@local\/dsh-extended-schedules'/);
  assert.deepEqual([...source.matchAll(/\brequire\(['"]([^'"]+)['"]\)/g)].map(match => match[1]), ['react']);
  assert.doesNotMatch(source, /\b(?:import|eval)\s*\(|\brequire\.(?:async|resolve)/);
});

test('manual Remote contribution retains the contract transport', () => {
  assert.match(source, /package: '@local\/dsh-extended-schedules'/);
  assert.match(source, /service: 'extendedSchedules', namespace: 'extendedSchedules', method: 'invoke'/);
  assert.match(source, /invocation: \{ kind: 'direct' \}/);
  assert.match(source, /name: 'payload', wire: 'payload', source: 'json'/);
  assert.match(source, /'~standard': \{ version: 1/);
  assert.match(source, /typeof value === 'string'/);
  assert.match(source, /mode: 'strict'.*create: \(\) => stringSchema/);
  assert.match(source, /result: \{ mode: 'src-json' \}/);
  assert.match(source, /ctx\.remote\.\$mount\(contribution\)/);
  assert.match(source, /ctx\.get\('remote\.extendedSchedules'\)/);
  assert.match(source, /service\.invoke\(text\)/);
  assert.match(source, /JSON\.parse\(envelope\.value\)/);
});

test('receipt readback uses the retained serialized write and does not mint a key', () => {
  const receiptBody = source.slice(source.indexOf('async receipt(first'), source.indexOf('abandon()'));
  assert.match(receiptBody, /await invoke\(retained\.text\)/);
  assert.doesNotMatch(receiptBody, /randomUUID|bridge\.write|JSON\.stringify|expectedRevision\s*:/);
  assert.equal([...source.matchAll(/crypto\.randomUUID\(\)/g)].length, 1);
  assert.match(source, /text: JSON\.stringify\(request\), request, busy: false, locked: true/);
  assert.match(source, /if \(state\.receipt && state\.receipt\.locked\) throw/);
  assert.match(source, /locked: result\.status !== 'completed'/);
  assert.match(source, /result\.status !== 'completed' && result\.status !== 'unknown'/);
});

test('writes preserve CAS and create inactive without client-owned IDs in spec', () => {
  assert.match(source, /mutate\('create', \{ spec: \{ \.\.\.spec, active: false \} \}\)/);
  assert.match(source, /mutate\('edit', \{ id: editing\.id, expectedRevision: editing\.revision, patch: spec \}\)/);
  assert.match(source, /patch: \{ active: !job\.active \}/);
  const spec = source.slice(source.indexOf('function specOf('), source.indexOf('function validateRead('));
  assert.doesNotMatch(spec, /\b(?:ownerSessionId|workspaceId|revision|operationId)\s*:/);
  assert.match(source, /expectedRevision: confirmation\.job\.revision/);
  assert.match(source, /busy \|\| job\.active \|\| Boolean\(job\.activeRunId\)/);
});

test('slot and Remote lifecycles use stable components and explicit cleanup', () => {
  assert.match(source, /inject: \['slots', 'remote', 'locale'\]/);
  assert.match(source, /ctx\.slots\.inject\('settings\.section'/);
  assert.match(source, /name: 'settings\.section', id: 'extended-schedules'.*locale: NS/);
  assert.match(source, /label: \(\) => ctx\.locale\.bind\(NS\)\('title'\)/);
  assert.match(source, /\}, Page\)\)/);
  assert.ok(source.indexOf('function Page(') < source.indexOf('apply(ctx)'));
  assert.match(source, /if \(!alive\) \{ await dispose\(\); return; \}/);
  assert.match(source, /return \(\) => bridge\.dispose\(\)/);
  assert.match(source, /token === generation\.current/);
  assert.match(source, /Promise\.allSettled\(tasks\)/);
});

test('no HTML injection, polling, external resources or custom renderer', () => {
  assert.doesNotMatch(source, /dangerouslySetInnerHTML|innerHTML|document\.|createRoot|ReactDOM|setInterval|setTimeout|\bfetch\s*\(|XMLHttpRequest|localStorage|sessionStorage/);
  const css = source.match(/const styles = `([\s\S]*?)`;/)[1];
  assert.doesNotMatch(css, /#[\da-f]{3,8}\b|rgba?\(|hsla?\(|url\(/i);
  assert.match(css, /var\(--dsw-/);
  assert.match(source, /E\('style', null, styles\)/);
});

test('ru/en dictionaries match and cover literal form fields', () => {
  const block = language => source.match(new RegExp(`const ${language} = \\{([\\s\\S]*?)\\n    \\};`))[1];
  const keys = language => [...block(language).matchAll(/\b(\w+):\s*'/g)].map(match => match[1]).sort();
  assert.deepEqual(keys('ru'), keys('en'));
  const known = new Set(keys('en'));
  for (const match of source.matchAll(/\bt\('([^']+)'\)/g)) assert.ok(known.has(match[1]), match[1]);
  for (const match of source.matchAll(/\binput\('([^']+)'/g)) {
    const label = match[1] === 'contextIds' ? 'context' : match[1] === 'title' ? 'titleField' : match[1];
    assert.ok(known.has(label), label);
  }
  assert.match(block('en'), /may consume paid model tokens/);
  assert.match(block('ru'), /Проверить результат/);
  assert.match(source, /provider: '', model: ''/);
  assert.match(source, /form\.kind === 'existing' \? \{ kind: form\.kind, sessionId:/);
});
