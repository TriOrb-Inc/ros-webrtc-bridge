import assert from 'node:assert/strict';
import test from 'node:test';
import { retransmissionBudget } from '../../../packages/bridge/src/transport/retransmission-budget.js';
import type { Peer } from '../../../packages/bridge/src/transport/types.js';

test('shares a bounded RTP repair allowance across tracks and isolates peers', () => {
  let now = 0;
  const budget = retransmissionBudget(32, () => now);
  const peer = {} as Peer;
  const firstTrack = budget(peer);
  assert.equal(budget(peer), firstTrack);
  assert.equal(firstTrack(1200), true);
  assert.equal(budget(peer)(1200), true);
  assert.equal(firstTrack(1200), false);
  assert.equal(firstTrack(1200), false);
  assert.equal(budget({} as Peer)(1200), true);
  now = 161;
  assert.equal(firstTrack(1200), true);
  assert.equal(firstTrack(1200), false);
  now = 100000;
  assert.equal(firstTrack(3053), false);
  assert.equal(firstTrack(3052), true);
  assert.equal(firstTrack(1), false);
});
