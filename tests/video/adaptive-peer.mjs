import { createServer } from 'node:http';
import { request } from 'node:https';
import { appendFile, readFile, writeFile } from 'node:fs/promises';
const { chromium } = await import('/opt/benchmark/node_modules/playwright-core/index.mjs');
const directory = '/run/adaptive';
const credential = (await readFile(directory + '/credential', 'utf8')).trim();
const ca = await readFile(directory + '/cert.pem');
const endpoint = process.env.ADAPTIVE_ENDPOINT;
const duration = Number(process.env.ADAPTIVE_DURATION || 75000);
const resultPath = process.env.ADAPTIVE_RESULT || '/tmp/adaptive-peer.json';
const server = createServer((req, res) => {
  if (req.url === '/offer' && req.method === 'POST') {
    const upstream = request(new URL('/offer', endpoint), {
      method: 'POST', ca,
      headers: { 'Content-Type': 'application/json',
        'Content-Length': req.headers['content-length'], Authorization: 'Bearer ' + credential },
    }, response => {
      res.writeHead(response.statusCode, { 'Content-Type': 'application/json' });
      response.pipe(res);
    });
    upstream.on('error', error => res.writeHead(502).end(error.message));
    req.pipe(upstream);
  } else res.writeHead(200, { 'Content-Type': 'text/html' }).end('<video muted autoplay></video>');
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
let browser;
try {
  browser = await chromium.launch({ executablePath: '/usr/bin/chromium' });
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.exposeFunction('recordSession', session => writeFile('/tmp/adaptive-session.json', JSON.stringify(session)));
  await page.exposeFunction('recordSample', sample => appendFile('/tmp/adaptive-samples.jsonl', JSON.stringify(sample) + '\n'));
  await page.exposeFunction('recordCommand', sample => appendFile('/tmp/adaptive-commands.jsonl', JSON.stringify(sample) + '\n'));
  await page.goto('http://127.0.0.1:' + server.address().port);
  const result = await page.evaluate(async duration => {
    const pc = new RTCPeerConnection({ iceServers: [] });
    const transceiver = pc.addTransceiver('video', { direction: 'recvonly' });
    const video = document.querySelector('video');
    pc.ontrack = event => { video.srcObject = new MediaStream([event.track]); };
    const channels = new Map();
    const messages = [];
    const outboundOps = [];
    const commandPrefix = crypto.randomUUID();
    const commands = new Map();
    let commandTimer;
    for (const name of ['ros.control.v1', 'ros.reliable.v1', 'ros.realtime.v1']) {
      const channel = pc.createDataChannel(name, name === 'ros.realtime.v1'
        ? { ordered: false, maxRetransmits: 0 } : { ordered: true });
      channel.binaryType = 'arraybuffer';
      channel.onmessage = event => {
        const message = JSON.parse(typeof event.data === 'string' ? event.data : new TextDecoder().decode(event.data));
        messages.push(message);
        if (message.op === 'message' && typeof message.data?.data === 'string') {
          const command = commands.get(message.data.data);
          if (command && command.ackEpochMs === undefined) {
            command.ackEpochMs = Date.now(); command.rttMs = performance.now() - command.sentMonoMs;
            window.recordCommand({ event: 'ack', ...command });
          }
        }
      };
      channels.set(name, channel);
    }
    const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
    async function until(check, label, timeout = 20000) {
      const deadline = performance.now() + timeout;
      while (!check()) {
        if (performance.now() > deadline) throw Error(label);
        await wait(20);
      }
    }
    const send = message => {
      outboundOps.push(message.op);
      channels.get('ros.control.v1').send(JSON.stringify(message));
    };
    const samples = [];
    try {
      await pc.setLocalDescription(await pc.createOffer());
      await until(() => pc.iceGatheringState === 'complete', 'ICE gather');
      const response = await fetch('/offer', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(pc.localDescription),
      });
      if (!response.ok) throw Error('Offer rejected ' + response.status);
      await pc.setRemoteDescription(await response.json());
      await until(() => [...channels.values()].every(c => c.readyState === 'open'), 'Channels open');
      send({ v: 1, op: 'hello' });
      await until(() => messages.some(m => m.op === 'welcome'), 'Welcome');
      const welcome = messages.find(m => m.op === 'welcome');
      if (!welcome.video?.some(t => t.track === 'front')) throw Error('Missing front track');
      send({ v: 1, op: 'video.subscribe', id: 'video-1', track: 'front' });
      await until(() => messages.some(m => m.op === 'video.subscribed'), 'Video subscribed');
      send({ v: 1, op: 'subscribe', id: 'ack-sub', topic: '/adaptive/ack' });
      await until(() => messages.some(m => m.op === 'subscribed' && m.id === 'ack-sub'), 'ACK subscribed');
      const subscription = messages.find(m => m.op === 'subscribed' && m.id === 'ack-sub');
      send({ v: 1, op: 'ready', stream_id: subscription.stream_id });
      send({ v: 1, op: 'advertise', id: 'command-pub', topic: '/adaptive/command' });
      await until(() => messages.some(m => m.op === 'advertised' && m.id === 'command-pub'), 'Command advertised');
      const advertised = messages.find(m => m.op === 'advertised' && m.id === 'command-pub');
      let sequence = 0;
      commandTimer = setInterval(() => {
        const seq = sequence++;
        const id = commandPrefix + ':' + seq;
        const command = { id, seq, sentEpochMs: Date.now(), sentMonoMs: performance.now() };
        commands.set(id, command);
        window.recordCommand({ event: 'sent', ...command });
        try {
          channels.get('ros.reliable.v1').send(JSON.stringify({ v: 1, op: 'publish', handle: advertised.handle,
            epoch: advertised.epoch, seq: String(seq), data: { data: id } }));
        } catch (error) { window.recordCommand({ event: 'send_error', ...command, error: String(error) }); }
      }, 100);
      await window.recordSession({ outboundOps: [...outboundOps], feedbackTransport: 'native RTCP',
        applicationRateFeedback: false, commandHz: 10, commandTransport: 'reliable',
        roundTrip: 'browser publish -> ROS subscription -> ROS ack publisher -> browser subscription' });
      let displayed = 0;
      const displayTimes = [];
      const displayedFrame = () => {
        displayed++;
        displayTimes.push(Date.now());
        video.requestVideoFrameCallback(displayedFrame);
      };
      video.requestVideoFrameCallback(displayedFrame);
      const started = performance.now();
      while (performance.now() - started < duration) {
        const stats = await pc.getStats();
        const inbound = [...stats.values()].find(s => s.type === 'inbound-rtp' && s.kind === 'video');
        const pair = [...stats.values()].find(s => s.type === 'candidate-pair' && s.state === 'succeeded' && s.nominated);
        const local = pair ? stats.get(pair.localCandidateId) : null;
        const remote = pair ? stats.get(pair.remoteCandidateId) : null;
        const sample = {
          elapsedMs: performance.now() - started,
          epochMs: Date.now(), displayed,
          displayTimesEpochMs: displayTimes.splice(0),
          framesDecoded: inbound?.framesDecoded || 0,
          bytesReceived: inbound?.bytesReceived || 0,
          packetsReceived: inbound?.packetsReceived || 0,
          packetsLost: inbound?.packetsLost || 0,
          jitter: inbound?.jitter || 0,
          width: inbound?.frameWidth || 0, height: inbound?.frameHeight || 0,
          protocol: local?.protocol, localType: local?.candidateType, remoteType: remote?.candidateType,
          connectionState: pc.connectionState,
          channelStates: [...channels.values()].map(c => c.readyState),
        };
        samples.push(sample);
        await window.recordSample(sample);
        await wait(1000);
      }
      return { samples, outboundOps, videoStates: messages.filter(m => m.op === 'video.state').map(m => m.state) };
    } finally { clearInterval(commandTimer); pc.close(); }
  }, duration);
  await writeFile(resultPath, JSON.stringify({ browser: browser.version(), errors, ...result }));
} finally {
  await browser?.close();
  server.close();
}
