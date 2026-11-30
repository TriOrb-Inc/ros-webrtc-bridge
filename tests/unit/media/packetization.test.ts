import assert from 'node:assert/strict';
import test from 'node:test';
import { payloadBounds, standaloneParameterSets, withStandaloneParameterSets } from '../../../packages/bridge/src/media/packetization.js';
import { VideoSource } from '../../../packages/bridge/src/media/source.js';
import { binding, clockwork, viewer, videoConfig } from './fixtures.js';

const sps = [0x67, 0x42];
const pps = [0x68, 0xa1];
const idr = [0x65, 0x43];
const slice = [0x21, 0x10];
const aggregate = (...units: number[][]) => [0x78, ...units.flatMap(unit => [0, unit.length, ...unit])];

function packet(payload: readonly number[], flags = 0x80, end = true): Buffer {
  const head = Buffer.alloc(12);
  head[0] = flags;
  head[1] = end ? 0xe0 : 96;
  head.writeUInt32BE(42, 4);
  return Buffer.concat([head, Buffer.from(payload)]);
}

function split(input: Buffer): Buffer[] {
  const result: Buffer[] = [];
  standaloneParameterSets(next => result.push(next))(input);
  return result;
}

test('splits parameter sets and retains VCL aggregation with recomputed NRI', () => {
  const input = packet(aggregate(sps, pps, idr, slice));
  const result = split(input);
  assert.deepEqual(result.map(next => [...next.subarray(12)]), [sps, pps, aggregate(idr, slice)]);
  assert.deepEqual(result.map(next => next[1] >> 7), [0, 0, 1]);
  assert.ok(result.every(next => next.length <= input.length && next.readUInt32BE(4) === 42));
  const lowerNri = split(packet(aggregate(sps, slice, slice)));
  assert.equal(lowerNri[1][12], 0x38);
});

test('keeps source RTP headers, strips padding only on rebuilt packets, and handles singleton tails', () => {
  // CSRC list, extension header and one extension word, then a padded STAP-A.
  const metadata = [0, 0, 0, 7, 0xbe, 0xde, 0, 1, 0x10, 0x11, 0, 0];
  const input = packet([...metadata, ...aggregate(sps, idr), 0, 2], 0xb1, false);
  assert.deepEqual(payloadBounds(input), [24, input.length - 2]);
  const result = split(input);
  assert.deepEqual(result.map(next => [...next.subarray(12, 24)]), [metadata, metadata]);
  assert.deepEqual(result.map(next => [next[0], next[1]]), [[0x91, 96], [0x91, 96]]);
  assert.deepEqual(result.map(next => [...next.subarray(24)]), [sps, idr]);
  assert.deepEqual(split(packet(aggregate(sps, pps))).map(next => [...next.subarray(12)]), [sps, pps]);
  assert.deepEqual(split(packet(aggregate(sps))).map(next => [...next.subarray(12)]), [sps]);
});

test('leaves FU-A, unmodified aggregates and malformed packets byte-for-byte intact', () => {
  for (const input of [
    packet([28, 0x85, 2]),
    packet(aggregate(idr, sps)),
    packet([24, 0]),
    packet([24, 0, 0]),
    packet([24, 0, 3, 0x67]),
    packet([1], 0x40),
    packet([1], 0x90),
    packet([1, 0], 0xa0),
    packet([255], 0xa0),
  ]) assert.deepEqual(split(input), [input]);
});

test('a shared source numbers emitted packets continuously and preserves the marker', async () => {
  const time = clockwork();
  const output = viewer();
  let keyframeRequests = 0;
  const source = new VideoSource({
    binding: binding(), settings: videoConfig().settings,
    create: withStandaloneParameterSets(() => ({
      async probe() {},
      async start(sink) {
        sink(packet(aggregate(sps, pps, idr)));
        const next = packet([28, 0x85, 2]);
        next.writeUInt32BE(3042, 4);
        sink(next);
      },
      requestKeyframe() { keyframeRequests++; },
      async stop() {},
    })),
    ...time, onError() {},
  });
  await source.probe();
  source.add(output.sink);
  await Promise.resolve();
  assert.deepEqual(output.packets.map(next => next.readUInt16BE(2)), [0, 1, 2, 3]);
  assert.deepEqual(output.packets.map(next => next[1] >> 7), [0, 0, 1, 1]);
  assert.equal(output.packets[3].readUInt32BE(4) - output.packets[2].readUInt32BE(4), 3000);
  source.requestKeyframe();
  assert.equal(keyframeRequests, 1);
  await source.close();
});
