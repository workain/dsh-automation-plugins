/**
 * On each core build this package must run the timer code of that build. If the clock ran the code of another build,
 * every timer would still fire, but build 52 does not record who set it, and build 53 does not record a turn that only
 * reminders started.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { clockHost } from './clock-host.mjs';
import { CORE_53, CORE_54 } from './core-install.mjs';

/** Set one timer in a turn that `source` started, on the given core build, and return the source of the fired message. */
async function firedSource(t, core, source) {
  const { ctx, agent, fired } = await clockHost(t, core, source);
  const delivery = once(fired, 'message');
  await ctx.schedule.create({ title: 'Reminder', prompt: 'Look again', timing: { kind: 'after', after_seconds: 1 },
    target: { kind: 'session', sessionId: agent.session.id } }, agent.session.id);
  const [{ detail }] = await delivery;
  return detail.source;
}

const OWN = { sessionId: 'session-own', turn: 7 };
const OTHER = { sessionId: 'session-other', turn: 2 };

for (const [build, core] of [[53, CORE_53], [54, CORE_54]]) {
  test(`a timer that an agent sets on build ${build} names the turn that set it when it fires`, { timeout: 20_000 }, async t => {
    assert.deepEqual(await firedSource(t, core, { kind: 'user' }), { kind: 'schedule', setBy: [OWN] });
  });
}

test('a timer set in a turn that a reminder started also names that turn on build 54, not on build 53', { timeout: 20_000 }, async t => {
  const reminder = { kind: 'schedule', setBy: [OTHER] };
  assert.deepEqual((await firedSource(t, CORE_53, reminder)).setBy, [OTHER]);
  assert.deepEqual((await firedSource(t, CORE_54, reminder)).setBy, [OTHER, OWN]);
});
