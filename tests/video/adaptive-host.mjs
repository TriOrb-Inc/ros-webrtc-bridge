import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { resolve, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const execute = promisify(execFile);
const sourceHost = process.env.ADAPTIVE_SOURCE_HOST;
const browserHost = process.env.ADAPTIVE_BROWSER_HOST;
const serverIp = process.env.ADAPTIVE_SERVER_IP;
const bridgeImage = process.env.ADAPTIVE_BRIDGE_IMAGE;
const browserImage = process.env.ADAPTIVE_BROWSER_IMAGE;
const backend = process.env.ADAPTIVE_BACKEND ?? 'openh264';
assert(['openh264', 'l4t_v4l2'].includes(backend), 'Unsupported backend');
const hardware = backend === 'l4t_v4l2'
  ? (await import('../../.runtime/build/tests/video/hardware.js')).hardwareArgs() : [];
for (const host of [sourceHost, browserHost]) assert.match(host || '', /^[A-Za-z0-9_.@-]+$/);
assert.match(serverIp || '', /^\d{1,3}(?:\.\d{1,3}){3}$/);
for (const image of [bridgeImage, browserImage]) assert.match(image || '', /^[A-Za-z0-9_./:@-]+$/);
function integer(name, fallback) {
  const value = Number(process.env[name] || fallback);
  assert(Number.isSafeInteger(value) && value > 0 && value <= 10000000, name);
  return value;
}
const width = integer('ADAPTIVE_WIDTH', 640), height = integer('ADAPTIVE_HEIGHT', 480);
const fps = integer('ADAPTIVE_FPS', 30);
const bitrate = integer('ADAPTIVE_BITRATE', 1200000), minimum = integer('ADAPTIVE_MIN_BITRATE', 150000);
const initialBitrate = process.env.ADAPTIVE_INITIAL_BITRATE ? integer('ADAPTIVE_INITIAL_BITRATE', bitrate) : undefined;
if (initialBitrate !== undefined) {
  assert(initialBitrate >= minimum && initialBitrate <= bitrate, 'Initial bitrate must be within adaptive bounds');
}
const weakKbps = integer('ADAPTIVE_WEAK_KBPS', 400);
const shapingDirection = process.env.ADAPTIVE_DIRECTION ?? 'down';
assert(['down', 'up', 'both'].includes(shapingDirection), 'Invalid shaping direction');
const warmupMs = integer('ADAPTIVE_WARMUP_MS', 5000);
const cleanMs = integer('ADAPTIVE_CLEAN_MS', 12000);
const weakMs = integer('ADAPTIVE_WEAK_MS', 30000);
const recoveryMs = integer('ADAPTIVE_RECOVERY_MS', 45000);
const minimumFps = process.env.ADAPTIVE_MIN_FRAMERATE ? integer('ADAPTIVE_MIN_FRAMERATE', 5) : undefined;
const framerateCurve = process.env.ADAPTIVE_FRAMERATE_CURVE;
assert(!framerateCurve || ['linear', 'proportional'].includes(framerateCurve), 'Invalid framerate curve');
const treatments = (process.env.ADAPTIVE_TREATMENTS ?? 'fixed,adaptive').split(',');
assert(treatments.length > 0 && new Set(treatments).size === treatments.length &&
  treatments.every(value => ['fixed', 'adaptive'].includes(value)), 'Invalid treatment selection');
const runId = randomBytes(5).toString('hex');
const remoteDirectory = '/tmp/adaptive-runtime-' + runId;
const directory = resolve('.runtime', 'adaptive-host-' + runId);
await mkdir(directory, { recursive: true });
const quote = value => "'" + String(value).replaceAll("'", "'\\''") + "'";
async function ssh(host, command, timeout = 120000) {
  const run = () => execute('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=7',
    '-o', 'ServerAliveInterval=5', '-o', 'ServerAliveCountMax=2', host, command],
    { timeout, maxBuffer: 16 * 1024 * 1024 });
  try { return (await run()).stdout.trim(); }
  catch (error) {
    // A failed TCP connection has not executed the remote command, so this retry is safe for mutations too.
    if (error.code !== 255 || !/ssh: connect to host .*Connection timed out/.test(error.stderr || '')) throw error;
    console.warn('Retrying one SSH connection establishment timeout');
    await delay(500);
    return (await run()).stdout.trim();
  }
}
async function upload(host, name, data) {
  const child = (await import('node:child_process')).spawn('ssh',
    ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=7', host,
      'umask 077; cat > ' + quote(remoteDirectory + '/' + name)],
    { stdio: ['pipe', 'pipe', 'pipe'] });
  let error = '';
  child.stderr.on('data', data => { error += data; });
  const complete = new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', code => code === 0 ? resolve() : reject(Error(error || 'Upload failed')));
  });
  child.stdin.end(data);
  await complete;
}
async function persist(name, value) {
  await writeFile(join(directory, name), JSON.stringify(value, null, 2));
}
async function observeClock(host) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const before = Date.now();
      const remote = Number(await ssh(host, 'date +%s%3N', 15000));
      const after = Date.now();
      const sample = { offsetMs: remote - (before + after) / 2,
        uncertaintyMs: (after - before) / 2, before, after, remote };
      assert(Number.isFinite(remote) && sample.uncertaintyMs < 2000, 'Clock observation too uncertain');
      return sample;
    } catch (error) {
      if (attempt) throw error;
      // Clock reads are read-only; one bounded retry cannot repeat a mutation.
      console.warn('Retrying one failed read-only clock observation');
    }
  }
}
const credential = randomBytes(32).toString('hex');
const common = {
  version: 1, robot_id: 'adaptive-test',
  limits: { max_peers: 4, max_message_bytes: 16384, max_peer_queue_bytes: 262144,
    max_channel_buffered_bytes: 65536,
    video: { max_tracks: 1, max_pipelines: 1, max_slots_per_peer: 1,
      max_width: width, max_height: height, max_framerate: fps } },
  topics: Object.fromEntries(['command', 'ack'].map(name => ['/adaptive/' + name, {
    ros_type: 'std_msgs/msg/String', direction: name === 'command' ? 'web_to_ros' : 'ros_to_web',
    ros_qos: { reliability: 'reliable', durability: 'volatile', history: 'keep_last', depth: 100 },
    delivery: 'reliable', max_rate_hz: 100, queue: { policy: 'fifo', max_messages: 100 },
    ...(name === 'command' ? { access: { publish_scope: 'adaptive.command', exclusive_writer: false } } : {}),
  }])),
  video: { start_timeout_ms: 15000, stop_grace_ms: 1000, retry_min_interval_ms: 5000, pli_min_interval_ms: 200 },
  video_tracks: { front: {
    ros_topic: '/adaptive/image_raw', ros_type: 'sensor_msgs/msg/Image',
    ros_qos: { reliability: 'best_effort', durability: 'volatile', history: 'keep_last', depth: 1 },
    input: { encoding: 'rgb8', width, height, framerate: fps },
    encoder: { codec: 'h264', backend, bitrate, keyframe_interval: fps, profile: 'constrained_baseline' },
    access: { subscribe_scope: 'video.front' },
  } },
};
const owned = [];
try {
  for (const host of [sourceHost, browserHost]) await ssh(host, 'mkdir -m 700 ' + quote(remoteDirectory));
  for (const name of ['adaptive-source.py', 'adaptive-launch.mjs']) {
    await upload(sourceHost, name, await readFile(fileURLToPath(new URL(name, import.meta.url))));
  }
  await upload(browserHost, 'adaptive-peer.mjs', await readFile(fileURLToPath(new URL('adaptive-peer.mjs', import.meta.url))));
  for (const host of [sourceHost, browserHost]) await upload(host, 'credential', credential);
  await ssh(sourceHost, 'openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=adaptive-test ' +
    '-addext ' + quote('subjectAltName=IP:' + serverIp) +
    ' -keyout ' + quote(remoteDirectory + '/key.pem') + ' -out ' + quote(remoteDirectory + '/cert.pem') + ' 2>/dev/null');
  await upload(browserHost, 'cert.pem', await ssh(sourceHost, 'cat ' + quote(remoteDirectory + '/cert.pem')));
  await ssh(sourceHost, 'docker run --rm --network none -v ' + quote(remoteDirectory + ':/run/adaptive') +
    ' --entrypoint ffmpeg ' + quote(bridgeImage) +
    ' -nostdin -y -v error -f lavfi -i ' + quote('testsrc2=size=' + width + 'x' + height + ':rate=' + fps) +
    ' -frames:v ' + fps * 4 + ' -pix_fmt rgb24 -f rawvideo /run/adaptive/source.rgb');
  await persist('conditions.json', { source: 'FFmpeg testsrc2 raw RGB, live ROS Image publication',
    width, height, fps, bitrate, minimum, weakKbps, warmupMs, cleanMs, weakMs, recoveryMs,
    bridgeImage, browserImage, backend,
    initialBitrate, minimumFps, framerateCurve, shapingDirection, commandHz: 10,
    feedback: 'native RTCP only; application topic messages carry command echo, not rate feedback' });
  const clocks = {};
  for (const [role, host] of [['source', sourceHost], ['browser', browserHost]]) {
    clocks[role] = await observeClock(host);
  }
  await persist('clock-observations.json', clocks);
  const phaseNow = () => Date.now() + clocks.browser.offsetMs;
  for (const treatment of treatments) {
    const adaptive = treatment !== 'fixed';
    const bridge = 'adaptive-' + runId + '-' + treatment;
    const healthy = bridge + '-healthy', weak = bridge + '-weak';
    const config = structuredClone(common);
    if (adaptive) config.video_tracks.front.encoder.adaptive = { min_bitrate: minimum };
    if (adaptive && initialBitrate !== undefined) config.video_tracks.front.encoder.adaptive.initial_bitrate = initialBitrate;
    if (adaptive && minimumFps) config.video_tracks.front.encoder.adaptive.min_framerate = minimumFps;
    if (adaptive && framerateCurve) config.video_tracks.front.encoder.adaptive.framerate_curve = framerateCurve;
    await upload(sourceHost, 'config.json', JSON.stringify(config));
    await persist(treatment + '-config.json', config);
    const bootstrap = 'source /opt/ros/jazzy/setup.bash; ' +
      'export BRIDGE_CREDENTIAL="$(cat /run/adaptive/credential)"; ' +
      'python3 /run/adaptive/adaptive-source.py > /tmp/adaptive-source.log 2>&1 & ' +
      'publisher=$!; trap \'kill "$publisher" 2>/dev/null || true\' EXIT; ' +
      'node /run/adaptive/adaptive-launch.mjs > /tmp/adaptive-bridge.jsonl 2>&1';
    await ssh(sourceHost, 'docker run --init -d --network host --name ' + bridge +
      ' -v ' + quote(remoteDirectory + ':/run/adaptive:ro') +
      ' -e ROS_AUTOMATIC_DISCOVERY_RANGE=LOCALHOST -e ROS_DOMAIN_ID=91' +
      ' -e BRIDGE_HOST=' + serverIp + ' -e BRIDGE_PORT=7443' +
      ' -e BRIDGE_CONFIG=/run/adaptive/config.json -e BRIDGE_TLS_KEY=/run/adaptive/key.pem' +
      ' -e BRIDGE_TLS_CERT=/run/adaptive/cert.pem -e BRIDGE_VIDEO_SCOPES=video.front -e BRIDGE_PUBLISH_SCOPES=adaptive.command' +
      ' -e BRIDGE_SUBSCRIBE_TOPICS=/adaptive/ack' +
      ' -e BRIDGE_VIDEO_WORKER=/opt/bridge/worker/media_worker.py' +
      ' -e BRIDGE_VIDEO_RTP_AGGREGATION=max-stap -e BRIDGE_VIDEO_RTP_PARAMETER_SETS=standalone' +
      ' -e BRIDGE_ICE_PORT_MIN=40000 -e BRIDGE_ICE_PORT_MAX=40100' +
      ' -e ADAPTIVE_WIDTH=' + width + ' -e ADAPTIVE_HEIGHT=' + height + ' -e ADAPTIVE_FPS=' + fps +
      ' ' + hardware.map(quote).join(' ') +
      ' --entrypoint bash ' + quote(bridgeImage) + ' -lc ' + quote(bootstrap));
    owned.push([sourceHost, bridge]);
    let ready = false;
    for (let i = 0; i < 40; i++) {
      try {
        await ssh(sourceHost, 'curl -fsS --cacert ' + quote(remoteDirectory + '/cert.pem') +
          ' https://' + serverIp + ':7443/health');
        ready = true; break;
      } catch { await delay(500); }
    }
    assert(ready, 'Bridge startup/probe failed');
    for (const name of [healthy, weak]) {
      await ssh(browserHost, 'docker run --init -d --name ' + name +
        ' --shm-size=512m -v ' + quote(remoteDirectory + ':/run/adaptive:ro') +
        ' -e ADAPTIVE_ENDPOINT=https://' + serverIp + ':7443' +
        ' -e ADAPTIVE_DURATION=' + (warmupMs + cleanMs + weakMs + recoveryMs + 30000) +
        ' ' + quote(browserImage) + ' sleep 240');
      owned.push([browserHost, name]);
      await ssh(browserHost, 'docker exec -d ' + name + ' bash -lc ' +
        quote('node /run/adaptive/adaptive-peer.mjs > /tmp/adaptive-peer.log 2>&1'));
    }
    for (const name of [healthy, weak]) {
      let connected = false;
      for (let i = 0; i < 40; i++) {
        try {
          await ssh(browserHost, 'docker exec ' + name + ' test -s /tmp/adaptive-samples.jsonl');
          connected = true; break;
        } catch { await delay(500); }
      }
      assert(connected, 'Browser connection failed');
    }
    await delay(warmupMs);
    const phases = [{ phase: 'clean', epochMs: phaseNow() }];
    await persist(treatment + '-phases.json', phases);
    await delay(cleanMs);
    const peer = await ssh(browserHost, 'index=$(docker exec ' + weak + ' cat /sys/class/net/eth0/iflink); ' +
      'for path in /sys/class/net/veth*/ifindex; do ' +
      '[ "$(cat "$path")" = "$index" ] && basename "$(dirname "$path")" && break; done');
    assert.match(peer, /^veth[a-zA-Z0-9]+$/);
    const pid = await ssh(browserHost, 'docker inspect -f ' + quote('{{.State.Pid}}') + ' ' + weak);
    assert.match(pid, /^\d+$/);
    await ssh(browserHost, [shapingDirection !== 'up' && 'sudo -n tc qdisc add dev ' + peer + ' root netem rate ' + weakKbps + 'kbit limit 40',
      shapingDirection !== 'down' && 'sudo -n nsenter -t ' + pid + ' -n tc qdisc add dev eth0 root netem rate ' + weakKbps + 'kbit limit 40'].filter(Boolean).join(' && '));
    phases.push({ phase: 'weak', epochMs: phaseNow() });
    await persist(treatment + '-phases.json', phases);
    await delay(weakMs);
    const qdisc = await ssh(browserHost, 'sudo -n tc -s qdisc show dev ' + peer);
    const upQdisc = await ssh(browserHost, 'sudo -n nsenter -t ' + pid + ' -n tc -s qdisc show dev eth0');
    await ssh(browserHost, [shapingDirection !== 'up' && 'sudo -n tc qdisc del dev ' + peer + ' root',
      shapingDirection !== 'down' && 'sudo -n nsenter -t ' + pid + ' -n tc qdisc del dev eth0 root'].filter(Boolean).join(' && '));
    phases.push({ phase: 'recovery', epochMs: phaseNow() });
    await persist(treatment + '-phases.json', phases);
    await delay(recoveryMs);
    phases.push({ phase: 'end', epochMs: phaseNow() });
    await persist(treatment + '-phases.json', phases);
    // All end-phase commands must have an equal, complete one-second observation horizon.
    await delay(1100);
    await ssh(sourceHost, 'docker exec ' + bridge + ' bash -lc ' +
      quote('kill -USR1 "$(cat /tmp/adaptive-source.pid)"'));
    await delay(100);
    await writeFile(join(directory, treatment + '-ros-receipts.json'),
      await ssh(sourceHost, 'docker exec ' + bridge + ' cat /tmp/adaptive-ros-receipts.json'));
    await writeFile(join(directory, treatment + '-weak-qdisc.txt'), qdisc);
    await writeFile(join(directory, treatment + '-weak-up-qdisc.txt'), upQdisc);
    for (const [label, name] of [['healthy', healthy], ['weak', weak]]) {
      const raw = await ssh(browserHost, 'docker exec ' + name + ' cat /tmp/adaptive-samples.jsonl');
      await writeFile(join(directory, treatment + '-' + label + '-samples.jsonl'), raw);
      await writeFile(join(directory, treatment + '-' + label + '-session.json'),
        await ssh(browserHost, 'docker exec ' + name + ' cat /tmp/adaptive-session.json'));
      await writeFile(join(directory, treatment + '-' + label + '-commands.jsonl'),
        await ssh(browserHost, 'docker exec ' + name + ' cat /tmp/adaptive-commands.jsonl'));
      await writeFile(join(directory, treatment + '-' + label + '-log.txt'),
        await ssh(browserHost, 'docker exec ' + name + ' cat /tmp/adaptive-peer.log'));
    }
    await writeFile(join(directory, treatment + '-sender.jsonl'),
      await ssh(sourceHost, 'docker exec ' + bridge + ' cat /tmp/adaptive-bridge.jsonl'));
    for (const [host, name] of [[browserHost, healthy], [browserHost, weak], [sourceHost, bridge]]) {
      await ssh(host, 'docker rm -f ' + name);
      owned.splice(owned.findIndex(entry => entry[1] === name), 1);
    }
    console.log(treatment + ' complete ' + directory);
  }
  const endClocks = {};
  for (const [role, host] of [['source', sourceHost], ['browser', browserHost]]) {
    try { endClocks[role] = await observeClock(host); }
    catch (error) { endClocks[role] = { error: String(error), supplementalOnly: true }; }
  }
  await persist('clock-end-observations.json', endClocks);
} finally {
  for (const [host, name] of owned.reverse()) {
    try {
      await writeFile(join(directory, name + '-failure.log'),
        await ssh(host, 'docker logs ' + name + ' 2>&1; ' +
          'for file in adaptive-bridge.jsonl adaptive-peer.log adaptive-samples.jsonl adaptive-session.json; do docker cp ' + name +
          ':/tmp/$file ' + quote(remoteDirectory + '/' + name + '-') +
          '$file >/dev/null 2>&1 || true; cat ' + quote(remoteDirectory + '/' + name + '-') +
          '$file 2>/dev/null || true; done'));
    } catch {}
    await ssh(host, 'docker rm -f ' + name).catch(() => {});
  }
  for (const host of [sourceHost, browserHost]) {
    await ssh(host, 'rm -f ' + quote(remoteDirectory + '/credential') +
      ' ' + quote(remoteDirectory + '/key.pem')).catch(() => {});
  }
}
console.log('Evidence ' + directory);
