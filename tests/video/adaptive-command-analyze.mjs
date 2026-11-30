import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
const root = resolve(process.argv[2]);
const read = async name => JSON.parse(await readFile(join(root, name), 'utf8'));
const result = {};
const percentile = (sorted, q) => sorted.length ? sorted[Math.ceil(sorted.length * q) - 1] : null;
for (const arm of ['fixed', 'adaptive']) {
  let phases;
  try { phases = await read(arm + '-phases.json'); } catch { continue; }
  result[arm] = {};
  let rosReceipts;
  try { rosReceipts = new Set((await read(arm + '-ros-receipts.json')).map(r => r.id)); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  for (const peer of ['healthy', 'weak']) {
    const records = (await readFile(join(root, `${arm}-${peer}-commands.jsonl`), 'utf8'))
      .trim().split(/\r?\n/).map(JSON.parse);
    const sent = records.filter(record => record.event === 'sent');
    const acks = new Map(records.filter(record => record.event === 'ack').map(record => [record.id, record]));
    const captureUntilMs = Math.max(...records.map(record => record.ackEpochMs ?? record.sentEpochMs));
    result[arm][peer] = Object.fromEntries(phases.slice(0, -1).map((phase, index) => {
      // Assign commands by send timestamp; delayed echoes can arrive in later phases.
      const cohort = sent.filter(record => record.sentEpochMs >= phase.epochMs && record.sentEpochMs < phases[index + 1].epochMs);
      const rtts = cohort.flatMap(record => acks.has(record.id) ? [acks.get(record.id).rttMs] : []).sort((a, b) => a - b);
      const complete1s = cohort.filter(record => record.sentEpochMs + 1000 <= captureUntilMs);
      return [phase.phase, { durationMs: phases[index + 1].epochMs - phase.epochMs,
        nominal10HzSends: Math.floor((phases[index + 1].epochMs - phase.epochMs) / 100),
        sent: cohort.length, sendErrors: records.filter(record => record.event === 'send_error' && record.sentEpochMs >= phase.epochMs && record.sentEpochMs < phases[index + 1].epochMs).length,
        ...(rosReceipts ? { receivedByRos: cohort.filter(record => rosReceipts.has(record.id)).length,
          receivedByRosWithoutEcho: cohort.filter(record => rosReceipts.has(record.id) && !acks.has(record.id)).length,
          notReceivedByRos: cohort.filter(record => !rosReceipts.has(record.id)).length } : {}),
        echoed: rtts.length, missingAtCapture: cohort.length - rtts.length,
        within100ms: rtts.filter(rtt => rtt <= 100).length, over100ms: rtts.filter(rtt => rtt > 100).length,
        observedFor1s: complete1s.length, censoredAt1s: cohort.length - complete1s.length,
        missingAt1s: complete1s.filter(record => (acks.get(record.id)?.rttMs ?? Infinity) > 1000).length,
        echoedAfterPhaseEnd: cohort.filter(record => (acks.get(record.id)?.ackEpochMs ?? 0) >= phases[index + 1].epochMs).length,
        rttP50Ms: percentile(rtts, .5), rttP95Ms: percentile(rtts, .95), rttMaxMs: rtts.at(-1) ?? null }];
    }));
  }
}
await writeFile(join(root, 'commands-analysis.json'), JSON.stringify(result, null, 2));
console.log(JSON.stringify(result, null, 2));
