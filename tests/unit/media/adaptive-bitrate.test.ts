import assert from 'node:assert/strict';
import test from 'node:test';
import { AdaptiveBitrate } from '../../../packages/bridge/src/media/adaptive-bitrate.js';
import { videoFeedback } from '../../../packages/bridge/src/transport/video-feedback.js';
import { withStandaloneParameterSets } from '../../../packages/bridge/src/media/packetization.js';
import { withRtpPacing } from '../../../packages/bridge/src/media/pacer.js';
import { MediaService } from '../../../packages/bridge/src/media/index.js';
import { binding, clockwork, rtpPacket, videoConfig, viewer } from './fixtures.js';

const loss = (sequence: number, fraction: number) => ({ kind: 'loss' as const, sequence, fraction });
const bandwidth = (bitrate: number) => ({ kind: 'bandwidth' as const, bitrate });

test('normalizes only the addressed sender reports and single-stream REMB', () => {
  assert.deepEqual(videoFeedback({ type: 201, reports: [
    { ssrc: 41, highestSequence: 4, fractionLost: 32 },
    { ssrc: 42, highestSequence: 9, fractionLost: 16 },
    { ssrc: 42, highestSequence: 9, fractionLost: 300 },
    { ssrc: 42, highestSequence: -1, fractionLost: 16 },
    { ssrc: 42, highestSequence: 0x1_0000_0000, fractionLost: 16 },
    { ssrc: 42, highestSequence: 0.9, fractionLost: 16 },
    { ssrc: 42, highestSequence: 9, fractionLost: -1 },
    { ssrc: 42, highestSequence: 9, fractionLost: 0.3 },
    { ssrc: 42, highestSequence: 9 },
    { ssrc: 42 },
  ] }, 42), [loss(9, 0.0625)]);
  assert.deepEqual(videoFeedback({ type: 200 }, 42), []);
  assert.deepEqual(videoFeedback({ type: 205 }, 42), []);
  assert.deepEqual(videoFeedback({ type: 206 }, 42), []);
  for (const feedback of [
    { uniqueID: 'REMB', bitrate: 0n, ssrcFeedbacks: [42] },
    { uniqueID: 'REMB', bitrate: 1n << 54n, ssrcFeedbacks: [42] },
    { uniqueID: 'REMB', bitrate: 100n, ssrcFeedbacks: [41] },
    { uniqueID: 'REMB', bitrate: 100n, ssrcFeedbacks: [41, 42] },
    { uniqueID: 'REMB', bitrate: 100n },
  ]) assert.deepEqual(videoFeedback({ type: 206, feedback }, 42), []);
  assert.deepEqual(videoFeedback({ type: 206, feedback: {
    uniqueID: 'REMB', bitrate: 240000n, ssrcFeedbacks: [42],
  } }, 42), [bandwidth(240000)]);
});

test('weak viewer dominates, duplicates cannot repeat cuts, persistent loss prevents recovery', () => {
  const controller = new AdaptiveBitrate<string>(64000, 500000);
  controller.add('near', 0);
  controller.add('far', 0);
  controller.observe('unattached', bandwidth(64000), 0);
  controller.observe('near', loss(1, 0), 0);
  controller.observe('far', loss(19, 0.12), 0);
  assert.equal(controller.tick(500), 375000);
  controller.observe('far', loss(19, 0.80), 1000);
  controller.observe('far', loss(18, 0.80), 1100);
  assert.equal(controller.tick(1500), undefined);
  controller.observe('near', loss(2, 0), 3500);
  controller.observe('far', loss(20, 0.03), 3500);
  assert.equal(controller.tick(4000), undefined);
  controller.observe('near', loss(3, 0), 7000);
  controller.observe('far', loss(21, 0.10), 7000);
  assert.equal(controller.tick(7500), 281250);
  assert.deepEqual(controller.diagnostics, { targetBitrate: 281250, lossReports: 6, bandwidthReports: 0 });
});

test('expires stale constraints, blocks recovery with no feedback and ramps after sustained health', () => {
  const controller = new AdaptiveBitrate<string>(64000, 500000);
  controller.add('low', 0);
  controller.add('high', 0);
  controller.observe('low', bandwidth(125000), 0);
  assert.equal(controller.tick(500), 100000);
  assert.equal(controller.tick(5500), undefined);
  controller.observe('high', loss(1, 0), 6000);
  assert.equal(controller.tick(6500), undefined);
  controller.observe('high', loss(2, 0), 9000);
  assert.equal(controller.tick(9500), 116000);
  controller.add('new', 9500);
  assert.equal(controller.tick(10000), undefined);
  controller.remove('new');
  controller.observe('high', loss(3, 0), 10500);
  assert.equal(controller.tick(10500), undefined);
  assert.equal(controller.tick(13500), 132000);
  controller.reset();
  assert.equal(controller.tick(14000), undefined);
  assert.equal(controller.diagnostics.targetBitrate, 500000);
});

test('starts below ceiling, waits for feedback and resets to configured startup target', () => {
  const controller = new AdaptiveBitrate<string>(64000, 1200000, undefined, 64000);
  assert.equal(controller.diagnostics.targetBitrate, 64000);
  controller.add('one', 0);
  assert.equal(controller.tick(1000), undefined);
  controller.observe('one', loss(1, 0), 1000);
  assert.equal(controller.tick(1000), undefined);
  controller.observe('one', loss(2, 0), 4000);
  assert.equal(controller.tick(4000), 80000);
  controller.reset();
  assert.equal(controller.diagnostics.targetBitrate, 64000);
});

test('clamps targeted hints to the floor, ages expired pending loss, and handles sequence wrap', () => {
  const controller = new AdaptiveBitrate<string>(64000, 500000);
  controller.add('peer', 0);
  controller.observe('peer', loss(0xffffffff, 0.1), 0);
  controller.observe('peer', loss(0, 0), 5100);
  assert.equal(controller.tick(5200), undefined);
  controller.observe('peer', bandwidth(4), 5300);
  assert.equal(controller.tick(5500), 64000);
});

test('the shared service applies one rate to both viewers and stops adaptation with the encoder', async () => {
  const time = clockwork();
  const targets: number[] = [];
  const first = viewer();
  const second = viewer();
  const track = binding();
  const service = new MediaService({
    config: videoConfig([{ ...track, encoder: {
      ...track.encoder, backend: 'openh264', bitrate: 500000, adaptive: { minBitrate: 64000 },
    } }]),
    backends: { openh264: () => ({
      async probe() {},
      async start(sink) { sink(rtpPacket(7)); },
      setBitrate(rate) { targets.push(rate); },
      encoderStats: () => ({ bitrate: targets.at(-1) ?? 500000, rtpBytes: 300 }),
      requestKeyframe() {},
      async stop() {},
    }) },
    ...time, onError() { assert.fail('unexpected media error'); },
  });
  service.attach('front', first.sink);
  service.attach('front', second.sink);
  await Promise.resolve();
  service.feedback('front', first.sink, loss(1, 0));
  service.feedback('front', second.sink, bandwidth(200000));
  time.advance(500);
  assert.deepEqual(targets, [160000]);
  assert.equal(service.diagnostics[0].viewers, 2);
  assert.equal(service.diagnostics[0].targetBitrate, 160000);
  assert.deepEqual(service.diagnostics[0].encoderStats, { bitrate: 160000, rtpBytes: 300 });
  service.detach('front', second.sink);
  service.feedback('front', second.sink, bandwidth(64000));
  time.advance(500);
  time.advance(3000);
  assert.deepEqual(targets, [160000, 176000]);
  await service.close();
  time.advance(10000);
  assert.equal(service.diagnostics[0].targetBitrate, 500000);
  assert.equal(time.armed(), 0);
});

test('an unavailable or rejecting rate setter fails the active source and cancels its timer', async () => {
  for (const missingSetter of [false, true]) {
    const time = clockwork();
    const watcher = viewer();
    const track = binding();
    let errors = 0;
    const service = new MediaService({
      config: videoConfig([{ ...track, encoder: {
        ...track.encoder, backend: 'openh264', bitrate: 500000, adaptive: { minBitrate: 64000 },
      } }]),
      backends: { openh264: () => ({
        async probe() {},
        async start(sink) { sink(rtpPacket(7)); },
        ...(missingSetter ? {} : { setBitrate() { throw Error('cannot update'); } }),
        requestKeyframe() {},
        async stop() {},
      }) },
      ...time, onError() { errors++; },
    });
    service.attach('front', watcher.sink);
    await Promise.resolve();
    if (!missingSetter) {
      service.feedback('front', watcher.sink, bandwidth(200000));
      time.advance(500);
    }
    assert.equal(errors, 1);
    assert.equal(service.diagnostics[0].state, 'failed');
    assert.equal(time.armed(), 0);
    await service.close();
  }
});

test('combined RTP transforms retain the live encoder controls', () => {
  const time = clockwork();
  let bitrate = 500000;
  const create = withRtpPacing(withStandaloneParameterSets(() => ({
    async probe() {},
    async start() {},
    setBitrate(value) { bitrate = value; },
    encoderStats: () => ({ bitrate, rtpBytes: 0 }),
    requestKeyframe() {},
    async stop() {},
  })), { ...time, kbps: 185, queueMs: 400 });
  const backend = create(binding());
  backend.setBitrate?.(300000);
  assert.deepEqual(backend.encoderStats?.(), { bitrate: 300000, rtpBytes: 0 });
});

test('REMB-only evidence cannot increase video rate', () => {
  const controller = new AdaptiveBitrate<string>(64000, 500000);
  controller.add('peer', 0);
  controller.observe('peer', bandwidth(125000), 0);
  assert.equal(controller.tick(500), 100000);
  controller.observe('peer', bandwidth(500000), 1500);
  assert.equal(controller.tick(1500), undefined);
  assert.equal(controller.tick(4500), undefined);
  controller.observe('peer', loss(1, 0), 5000);
  controller.observe('peer', bandwidth(500000), 5000);
  assert.equal(controller.tick(5000), undefined);
  assert.equal(controller.tick(8000), 116000);
});

test('a pending high-loss sample resets recovery at the floor despite a later healthy report', () => {
  const controller = new AdaptiveBitrate<string>(64000, 500000);
  controller.add('peer', 0);
  controller.observe('peer', bandwidth(64000), 0);
  assert.equal(controller.tick(500), 64000);
  controller.observe('peer', bandwidth(500000), 1500);
  controller.observe('peer', loss(1, 0), 1500);
  assert.equal(controller.tick(1500), undefined);
  controller.observe('peer', loss(2, 0.25), 4500);
  controller.observe('peer', loss(3, 0), 4600);
  assert.equal(controller.tick(4600), undefined);
  assert.equal(controller.tick(5000), undefined);
  assert.equal(controller.tick(8000), 80000);
});

test('diagnostics distinguish a fresh low REMB cap from losses during a rate hold', () => {
  const controller = new AdaptiveBitrate<string>(150000, 1200000);
  controller.add('healthy', 0);
  controller.add('weak', 0);
  controller.observe('healthy', bandwidth(1500000), 0);
  controller.observe('healthy', loss(1, 0), 0);
  controller.observe('weak', bandwidth(175000), 0);
  controller.observe('weak', loss(2, 0), 0);
  assert.equal(controller.tick(500), 150000);
  assert.equal(controller.tick(1000), undefined);
  assert.deepEqual(controller.feedbackDiagnostics, {
    freshViewers: 2, lowestRembBps: 175000, highestLossFraction: 0, activeHighLoss: false, recovery: 'budget',
  });

  controller.observe('weak', loss(3, 0.20), 1500);
  assert.equal(controller.tick(1500), undefined);
  assert.deepEqual(controller.feedbackDiagnostics, {
    freshViewers: 2, lowestRembBps: 175000, highestLossFraction: 0.2, activeHighLoss: true, recovery: 'loss',
  });
  controller.reset();
  assert.equal(controller.feedbackDiagnostics, undefined);
});
