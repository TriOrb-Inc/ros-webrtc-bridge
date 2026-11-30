import assert from 'node:assert/strict';
import test from 'node:test';
import { withRtpPacing } from '../../../packages/bridge/src/media/pacer.js';
import { binding, clockwork } from './fixtures.js';

function packet(timestamp: number, sequence: number, payload: number[], marker = true) {
  const header = Buffer.alloc(12);
  header[0] = 0x80;
  header[1] = marker ? 0xe0 : 96;
  header.writeUInt16BE(sequence, 2);
  header.writeUInt32BE(timestamp, 4);
  return Buffer.concat([header, Buffer.from(payload)]);
}

async function trial(queueMs = 250, kbps = 8) {
  const time = clockwork();
  const sent: number[] = [];
  let receive!: (value: Buffer) => void;
  let fail!: () => void;
  const create = withRtpPacing(() => ({
    async probe() {},
    async start(sink, onFailed) { receive = sink; fail = onFailed; },
    requestKeyframe() {},
    async stop() {},
  }), { ...time, kbps, queueMs });
  const source = create(binding());
  await source.start(value => sent.push(value.readUInt16BE(2)), () => {});
  return { time, sent, source, push: receive, fail };
}

const key = [24, 0, 1, 7, 0, 1, 8, 0, 1, 5];
const delta = [1];

test('starts only at a marked keyframe and interleaves RTP packets on timers', async () => {
  const { time, sent, source, push } = await trial(260);
  push(packet(1, 1, delta));
  push(packet(2, 2, [7], false));
  push(packet(2, 3, [8], false));
  assert.deepEqual(sent, []);
  push(packet(2, 4, [28, 0x85, 1], false));
  assert.deepEqual(sent, []);
  push(packet(2, 5, [28, 0x45, 2]));
  assert.deepEqual(sent, [2]);
  time.advance(60);
  assert.deepEqual(sent, [2]);
  time.advance(1);
  assert.deepEqual(sent, [2, 3]);
  time.advance(61);
  assert.deepEqual(sent, [2, 3, 4]);
  time.advance(63);
  assert.deepEqual(sent, [2, 3, 4, 5]);
  await source.stop();
});

test('rejects a whole frame at the queue budget and discards dependent frames until IDR', async () => {
  const { time, sent, source, push } = await trial(140);
  push(packet(1, 1, key));
  push(packet(2, 2, delta, false));
  push(packet(2, 3, delta));
  push(packet(3, 4, delta));
  assert.deepEqual(sent, [1]);
  time.advance(100);
  push(packet(4, 5, delta));
  push(packet(5, 6, key));
  assert.deepEqual(sent, [1, 6]);
  await source.stop();
});

test('rejects oversized and unterminated frames, and cancels queued output on failure', async () => {
  const { time, sent, push, fail } = await trial(150);
  push(packet(0, 1, key));
  time.advance(100);
  push(packet(1, 2, [1, ...Array(100).fill(0)], false));
  push(packet(1, 3, delta));
  push(packet(2, 4, delta, false));
  push(packet(3, 5, delta));
  push(packet(4, 6, key, false));
  push(packet(4, 7, delta));
  assert.deepEqual(sent, [1, 6]);
  fail();
  time.advance(1000);
  assert.deepEqual(sent, [1, 6]);
});

test('does not recover from a truncated FU-A or a keyframe without PPS', async () => {
  const { sent, push, source } = await trial();
  push(packet(0, 1, [7], false));
  push(packet(0, 2, [8], false));
  push(packet(0, 3, [28, 0x85, 1]));
  push(packet(1, 4, [24, 0, 1, 7, 0, 1, 5]));
  push(packet(2, 5, delta));
  assert.deepEqual(sent, []);
  push(packet(3, 6, key));
  assert.deepEqual(sent, [6]);
  await source.stop();
});

test('accounts for whole-millisecond timer intervals at the maximum configured rate', async () => {
  const { time, sent, push, source } = await trial(6, 400);
  // At 400 kbps each small packet fits in 1.22 ms of wire time but takes a 2 ms timer slot.
  push(packet(1, 1, [7], false));
  push(packet(1, 2, [8], false));
  push(packet(1, 3, [5]));
  assert.deepEqual(sent, [1]);
  time.advance(1);
  assert.deepEqual(sent, [1]);
  time.advance(1);
  assert.deepEqual(sent, [1, 2]);
  time.advance(2);
  assert.deepEqual(sent, [1, 2, 3]);
  await source.stop();
});
