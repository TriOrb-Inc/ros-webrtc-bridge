import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';

const directory = resolve(process.argv[2] || '');
const fixedReference = process.argv[3] ? resolve(process.argv[3]) : directory;
const json = async (name, root = directory) => JSON.parse(await readFile(join(root, name), 'utf8'));
const lines = async (name, root = directory) => (await readFile(join(root, name), 'utf8'))
  .split(/\r?\n/).filter(Boolean).flatMap(line => {
    try { return [JSON.parse(line)]; } catch { return []; }
  });
const conditions = await json('conditions.json');
const checks = [];
const treatments = {};
function check(name, passed, detail) { checks.push({ name, passed: Boolean(passed), detail }); }
function rate(samples, counter) {
  const usable = samples.filter(sample => Number.isFinite(counter(sample)));
  if (usable.length < 2) return null;
  const first = usable[0], last = usable.at(-1);
  return (counter(last) - counter(first)) * 8000 / (last.epochMs - first.epochMs);
}
async function clockCorrectionAt(root) {
  const clocks = await json('clock-observations.json', root);
  return clocks.source.offsetMs - clocks.browser.offsetMs;
}
const adaptiveClockCorrection = await clockCorrectionAt(directory);
const referenceConditions = await json('conditions.json', fixedReference);
assert.equal(conditions.shapingDirection ?? 'down', referenceConditions.shapingDirection ?? 'down', 'Reference shaping direction differs');
assert.equal(conditions.commandHz ?? 0, referenceConditions.commandHz ?? 0, 'Reference command workload differs');
// The fixed configuration has no adaptive floor, so its unused metadata may name a different minimum.
const fixedConfig = await json('fixed-config.json', fixedReference);
assert.equal(fixedConfig.video_tracks.front.encoder.adaptive, undefined, 'Reference must disable adaptation');
for (const key of ['width', 'height', 'fps', 'bitrate', 'weakKbps', 'warmupMs',
  'cleanMs', 'weakMs', 'recoveryMs', 'backend', 'browserImage']) {
  assert.deepEqual(conditions[key], referenceConditions[key], 'Reference condition differs: ' + key);
}
for (const treatment of ['fixed', 'adaptive']) {
  const evidenceRoot = treatment === 'fixed' ? fixedReference : directory;
  const clockCorrection = await clockCorrectionAt(evidenceRoot);
  const phases = await json(treatment + '-phases.json', evidenceRoot);
  const sender = (await lines(treatment + '-sender.jsonl', evidenceRoot))
    .filter(sample => sample.event === 'adaptive_sender_sample')
    .map(sample => ({ ...sample, epochMs: sample.epochMs - clockCorrection }));
  const peers = {};
  for (const peer of ['healthy', 'weak']) {
    const session = await json(treatment + '-' + peer + '-session.json', evidenceRoot);
    check(treatment + '/' + peer + '/no application feedback',
      session.applicationRateFeedback === false && session.feedbackTransport === 'native RTCP' &&
      session.outboundOps.every(op => ['hello', 'video.subscribe', 'subscribe', 'ready', 'advertise'].includes(op)), session);
    peers[peer] = await lines(treatment + '-' + peer + '-samples.jsonl', evidenceRoot);
  }
  const result = { phases: {}, senderSamples: sender.length };
  const windows = phases.slice(0, -1).map((p, i) => ({ phase: p.phase,
    start: p.epochMs + 2000, end: phases[i + 1].epochMs - 1000 }));
  const weakStart = phases.find(p => p.phase === 'weak').epochMs;
  const recoveryStart = phases.find(p => p.phase === 'recovery').epochMs;
  const ended = phases.find(p => p.phase === 'end').epochMs;
  windows.push({ phase: 'weak_tail', start: Math.max(weakStart + 2000, recoveryStart - 8000), end: recoveryStart - 1000 });
  windows.push({ phase: 'recovery_first20', start: recoveryStart + 2000, end: Math.min(ended - 1000, recoveryStart + 20000) });
  windows.push({ phase: 'recovery_tail', start: Math.max(recoveryStart + 2000, ended - 8000), end: ended - 1000 });
  for (const window of windows) {
    const { phase, start, end } = window;
    // Two-second edge trimming exceeds observed SSH clock uncertainty and feedback handover timing.
    const select = samples => samples.filter(sample => sample.epochMs >= start && sample.epochMs <= end);
    const selectedSender = select(sender);
    const targets = selectedSender.map(s => s.tracks[0]?.targetBitrate ?? s.tracks[0]?.encoderStats?.bitrate).filter(Number.isFinite);
    const accepted = selectedSender.map(s => s.tracks[0]?.encoderStats?.bitrate).filter(Number.isFinite);
    const encoded = rate(selectedSender, s => s.tracks[0]?.encoderStats?.rtpBytes);
    const values = {
      targetMin: targets.length ? Math.min(...targets) : null,
      targetMax: targets.length ? Math.max(...targets) : null,
      acceptedMin: accepted.length ? Math.min(...accepted) : null,
      acceptedMax: accepted.length ? Math.max(...accepted) : null,
      emittedRtpBps: encoded,
      nominalEncoderFramerates: [...new Set(selectedSender.map(s => s.tracks[0]?.encoderStats?.targetFramerate).filter(Number.isFinite))],
      inputFramesDelta: selectedSender.at(-1)?.tracks[0]?.encoderStats?.inputFrames - selectedSender[0]?.tracks[0]?.encoderStats?.inputFrames,
      throttledFramesDelta: selectedSender.at(-1)?.tracks[0]?.encoderStats?.throttledFrames - selectedSender[0]?.tracks[0]?.encoderStats?.throttledFrames,
      lossReports: selectedSender.at(-1)?.tracks[0]?.lossReports ?? null,
      bandwidthReports: selectedSender.at(-1)?.tracks[0]?.bandwidthReports ?? null,
      adaptiveFeedback: selectedSender.at(-1)?.tracks[0]?.adaptiveFeedback ?? null,
      viewers: [...new Set(selectedSender.map(s => s.tracks[0]?.viewers))],
      peers: {},
    };
    check(treatment + '/' + phase + '/two active viewers',
      selectedSender.length > 2 && selectedSender.every(s => s.tracks[0]?.viewers === 2), values.viewers);
    for (const peer of ['healthy', 'weak']) {
      const selected = select(peers[peer]);
      const first = selected[0], last = selected.at(-1);
      const decoded = first && last ? last.framesDecoded - first.framesDecoded : 0;
      const seconds = first && last ? (last.epochMs - first.epochMs) / 1000 : 0;
      const displayTimes = selected.flatMap(s => s.displayTimesEpochMs || []).filter(t => t >= start && t <= end);
      const displayBoundaries = [start, ...displayTimes, end];
      values.peers[peer] = {
        decodedFrames: decoded, decodedFps: seconds ? decoded / seconds : 0,
        displayedFrames: first && last ? last.displayed - first.displayed : 0,
        displayedFps: first && last && seconds ? (last.displayed - first.displayed) / seconds : 0,
        maximumDisplayedGapMs: selected.some(s => Array.isArray(s.displayTimesEpochMs))
          ? Math.max(...displayBoundaries.slice(1).map((t, i) => t - displayBoundaries[i])) : null,
        receivedRtpBps: rate(selected, s => s.bytesReceived),
        packetLossDelta: first && last ? last.packetsLost - first.packetsLost : null,
        width: last?.width, height: last?.height,
      };
      if (treatment === 'adaptive' || phase === 'clean' || peer === 'healthy') {
        check(treatment + '/' + phase + '/' + peer + '/decoded frames', decoded > 0, decoded);
        check(treatment + '/' + phase + '/' + peer + '/displayed frames',
          values.peers[peer].displayedFrames > 0, values.peers[peer].displayedFrames);
      }
      const knownProtocols = selected.map(s => s.protocol).filter(Boolean);
      values.peers[peer].iceSamplesKnown = knownProtocols.length;
      values.peers[peer].iceSamplesUnknown = selected.length - knownProtocols.length;
      check(treatment + '/' + phase + '/' + peer + '/resolved ICE uses UDP',
        knownProtocols.length > 0 && knownProtocols.every(protocol => protocol === 'udp'), knownProtocols);
    }
    result.phases[phase] = values;
  }
  treatments[treatment] = result;
}
const fixed = treatments.fixed.phases;
const adaptive = treatments.adaptive.phases;
check('fixed/target constant', Object.values(fixed).every(p =>
  p.acceptedMin === conditions.bitrate && p.acceptedMax === conditions.bitrate), fixed);
check('workload exceeds weak link', fixed.clean.emittedRtpBps > conditions.weakKbps * 1000 * 1.10, fixed.clean.emittedRtpBps);
check('adaptive/target bounded', Object.values(adaptive).every(p =>
  p.targetMin >= conditions.minimum && p.targetMax <= conditions.bitrate), adaptive);
check('adaptive/accepted bitrate decreased', adaptive.weak.acceptedMin < adaptive.clean.acceptedMax * 0.8,
  { clean: adaptive.clean.acceptedMax, weak: adaptive.weak.acceptedMin });
check('adaptive/emitted byte rate decreased', adaptive.weak.emittedRtpBps < adaptive.clean.emittedRtpBps * 0.8,
  { clean: adaptive.clean.emittedRtpBps, weak: adaptive.weak.emittedRtpBps });
check('adaptive/native receiver reports observed', adaptive.weak.lossReports > adaptive.clean.lossReports,
  { clean: adaptive.clean.lossReports, weak: adaptive.weak.lossReports });
const recoveryPhase = (await json('adaptive-phases.json')).find(p => p.phase === 'recovery');
const recoverySender = (await lines('adaptive-sender.jsonl'))
    .filter(s => s.event === 'adaptive_sender_sample' && s.epochMs - adaptiveClockCorrection >= recoveryPhase.epochMs + 2000);
const increasing = recoverySender.slice(1).filter((s, i) =>
  s.tracks[0]?.targetBitrate > recoverySender[i].tracks[0]?.targetBitrate);
check('adaptive/recovery target increase after restoration', increasing.length > 0,
  increasing.map(s => ({ epochMs: s.epochMs, target: s.tracks[0].targetBitrate })));
const report = { conditions, clockCorrectionMs: adaptiveClockCorrection, fixedReference,
  treatments, checks, passed: checks.every(c => c.passed) };
await writeFile(join(directory, 'analysis.json'), JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));
if (!report.passed) process.exitCode = 1;
