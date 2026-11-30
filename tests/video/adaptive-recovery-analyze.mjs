import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
const root = resolve(process.argv[2]);
const json = async name => JSON.parse(await readFile(join(root, name), 'utf8'));
const lines = async name => (await readFile(join(root, name), 'utf8')).split(/\r?\n/).filter(Boolean).flatMap(line => {
  try { return [JSON.parse(line)]; } catch { return []; }
});
const phases = await json('adaptive-phases.json');
const clock = await json('clock-observations.json');
const correction = clock.source.offsetMs - clock.browser.offsetMs;
const sender = (await lines('adaptive-sender.jsonl')).filter(s => s.event === 'adaptive_sender_sample')
  .map(s => ({ ...s, epochMs: s.epochMs - correction }));
const range = name => {
  const i = phases.findIndex(p => p.phase === name);
  return { start: phases[i].epochMs, end: phases[i + 1].epochMs };
};
const weak = range('weak'), recovery = range('recovery');
function crossing(values, threshold) {
  const eligible = values.filter(v => (v.startEpochMs ?? v.epochMs) >= recovery.start && v.epochMs <= recovery.end);
  const first = eligible.find(v => v.value > threshold);
  // Require three adjacent observations (~2 seconds apart), not one transient crossing.
  const sustained = eligible.find((v, i) => eligible.slice(i, i + 3).length === 3 &&
    eligible.slice(i, i + 3).every(s => s.value > threshold) && eligible[i + 2].epochMs - v.epochMs <= 3500);
  return { firstSeconds: first ? (first.epochMs - recovery.start) / 1000 : null,
    threeSampleSeconds: sustained ? (sustained.epochMs - recovery.start) / 1000 : null };
}
const result = { conditions: await json('conditions.json'), phases, peers: {},
  admissionAbove5: crossing(sender.map(s => ({ epochMs: s.epochMs, value: s.tracks[0]?.encoderStats?.targetFramerate })), 5),
  admissionAbove10: crossing(sender.map(s => ({ epochMs: s.epochMs, value: s.tracks[0]?.encoderStats?.targetFramerate })), 10),
};
for (const name of ['healthy', 'weak']) {
  const samples = await lines('adaptive-' + name + '-samples.jsonl');
  const intervals = samples.slice(1).map((s, i) => ({ epochMs: s.epochMs,
    startEpochMs: samples[i].epochMs,
    value: (s.displayed - samples[i].displayed) * 1000 / (s.epochMs - samples[i].epochMs) }));
  const gap = window => {
    const times = samples.flatMap(s => s.displayTimesEpochMs ?? []).filter(t => t >= window.start && t <= window.end);
    const boundaries = [window.start, ...times, window.end];
    return Math.max(...boundaries.slice(1).map((t, i) => t - boundaries[i]));
  };
  result.peers[name] = { displayedAbove5: crossing(intervals, 5), displayedAbove10: crossing(intervals, 10),
    weakMaximumDisplayGapMs: gap(weak), recoveryMaximumDisplayGapMs: gap(recovery),
    recoveryLast15sDisplayRates: intervals.filter(s => s.epochMs >= recovery.end - 15000 && s.epochMs <= recovery.end),
    connectionStates: [...new Set(samples.map(s => s.connectionState))] };
  const commands = await lines('adaptive-' + name + '-commands.jsonl');
  const sent = commands.filter(c => c.event === 'sent');
  const ack = new Map(commands.filter(c => c.event === 'ack').map(c => [c.id, c]));
  result.peers[name].commandWindows = {};
  for (const [phase, window] of Object.entries({ weak, recovery })) {
    for (const [part, start, end] of [['early0to6s', window.start, window.start + 6000], ['steadyAfter6s', window.start + 6000, window.end]]) {
      const cohort = sent.filter(c => c.sentEpochMs >= start && c.sentEpochMs < end);
      result.peers[name].commandWindows[phase + '/' + part] = { sent: cohort.length,
        echoed: cohort.filter(c => ack.has(c.id)).length,
        within100ms: cohort.filter(c => (ack.get(c.id)?.rttMs ?? Infinity) <= 100).length,
        missingAt1s: cohort.filter(c => (ack.get(c.id)?.rttMs ?? Infinity) > 1000).length };
    }
  }
}
result.senderRecovery = sender.filter(s => s.epochMs >= recovery.start && s.epochMs <= recovery.end).map(s => ({
  seconds: (s.epochMs - recovery.start) / 1000, targetBitrate: s.tracks[0]?.targetBitrate,
  targetFramerate: s.tracks[0]?.encoderStats?.targetFramerate, feedback: s.tracks[0]?.adaptiveFeedback,
  frameProbe: s.tracks[0]?.frameProbe, frameProbeExtra: s.tracks[0]?.encoderStats?.frameProbeExtra,
}));
result.recoveryStability = {
  targetDecreases: result.senderRecovery.slice(1).filter((s, i) => s.targetBitrate < result.senderRecovery[i].targetBitrate).length,
  nominalFramerateDecreases: result.senderRecovery.slice(1).filter((s, i) => s.targetFramerate < result.senderRecovery[i].targetFramerate).length,
  final: result.senderRecovery.at(-1),
};
await writeFile(join(root, 'recovery-analysis.json'), JSON.stringify(result, null, 2));
console.log(JSON.stringify({ admissionAbove5: result.admissionAbove5, admissionAbove10: result.admissionAbove10, peers: result.peers }, null, 2));
