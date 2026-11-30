import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

// Group by browser send time. The two one-way legs use different host clocks.
const [directory, arm = 'adaptive'] = process.argv.slice(2);
assert(directory && ['adaptive', 'fixed'].includes(arm), 'Usage: node adaptive-receipt-analyze.mjs RUN [adaptive|fixed]');
const read = name => readFile(join(directory, name), 'utf8');
const json = async name => JSON.parse(await read(name));
const observations = [await json('clock-observations.json')];
try {
  observations.push(await json('clock-end-observations.json'));
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
}
// Cover both endpoint observations when available. Assume no intervening wall-clock jumps.
const bounds = observations.map(({ source, browser }) => {
  const center = source.offsetMs - browser.offsetMs;
  const radius = source.uncertaintyMs + browser.uncertaintyMs + 2; // Millisecond rounding.
  assert(Number.isFinite(center) && Number.isFinite(radius) && radius >= 2);
  return [center - radius, center + radius];
});
const minOffset = Math.min(...bounds.map(b => b[0]));
const maxOffset = Math.max(...bounds.map(b => b[1]));
const offset = (maxOffset + minOffset) / 2;
const uncertainty = (maxOffset - minOffset) / 2;
const phases = await json(arm + '-phases.json');
const receipts = new Map();
for (const record of await json(arm + '-ros-receipts.json')) {
  assert(Number.isFinite(record.receivedEpochMs));
  // First receipt is the earliest evidence that this command reached the ROS subscriber.
  receipts.set(record.id, Math.min(record.receivedEpochMs, receipts.get(record.id) ?? Infinity));
}
const summary = { arm, sourceMinusBrowserMs: offset, alignmentUncertaintyMs: uncertainty, peers: {} };
for (const peer of ['weak', 'healthy']) {
  const records = (await read(arm + '-' + peer + '-commands.jsonl')).trim().split(/\r?\n/).map(JSON.parse);
  const acks = new Map(records.filter(r => r.event === 'ack').map(r => [r.id, r]));
  const sent = records.filter(r => r.event === 'sent');
  assert.equal(new Set(sent.map(r => r.id)).size, sent.length);
  const cohorts = {};
  for (const [i, phase] of phases.slice(0, -1).entries()) {
    const counts = { sent: 0, rosReceived: 0, echoed: 0, receivedWithoutEcho: 0, echoedWithoutReceipt: 0,
      lateEchoes: 0, outboundDefinitelyWithin1s: 0, outboundDefinitelyOver1s: 0, returnDefinitelyOver1s: 0, inconsistentClocks: 0 };
    for (const record of sent.filter(r => r.sentEpochMs >= phase.epochMs && r.sentEpochMs < phases[i + 1].epochMs)) {
      counts.sent++;
      const ack = acks.get(record.id);
      const received = receipts.get(record.id);
      if (ack) {
        counts.echoed++;
        if (ack.rttMs > 1000) counts.lateEchoes++;
      }
      if (received === undefined) {
        if (ack) counts.echoedWithoutReceipt++;
        continue;
      }
      counts.rosReceived++;
      if (!ack) counts.receivedWithoutEcho++;
      // Bound the time to the ROS callback with clock uncertainty and, when available, the whole RTT.
      const outbound = received - offset - record.sentEpochMs;
      const lower = Math.max(0, outbound - uncertainty);
      const upper = Math.min(ack?.rttMs ?? Infinity, outbound + uncertainty);
      if (lower > upper) {
        counts.inconsistentClocks++;
        continue;
      }
      if (upper <= 1000) counts.outboundDefinitelyWithin1s++;
      if (lower > 1000) counts.outboundDefinitelyOver1s++;
      if (ack && ack.rttMs - upper > 1000) counts.returnDefinitelyOver1s++;
    }
    cohorts[phase.phase] = counts;
  }
  summary.peers[peer] = cohorts;
}
const output = JSON.stringify(summary, null, 2) + '\n';
await writeFile(join(directory, arm + '-receipt-analysis.json'), output);
console.log(output.trimEnd());
