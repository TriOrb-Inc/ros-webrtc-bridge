import { launch, loadModule } from '/opt/bridge/.runtime/build/packages/bridge/src/app/cli.js';

const sampleRtp = process.env.BENCH_RTP_DIAGNOSTICS === '1';
const peers = new Map();
let nextPeerId = 0;

// Wrap the real peer only in this benchmark launcher. Use transport counters rather than
// packet-level hooks so recording does not change RTP, SCTP, or per-packet scheduling.
async function loadInstrumentedModule(name) {
  const module = await loadModule(name);
  if (name !== '@ros-webrtc/werift-datachannel' || !sampleRtp) return module;
  return {
    ...module,
    RTCPeerConnection: class extends module.RTCPeerConnection {
      constructor(options) {
        super(options);
        const id = ++nextPeerId;
        const channels = new Map();
        peers.set(this, { id, channels });
        this.onDataChannel.subscribe(channel => channels.set(channel.label, channel));
        this.connectionStateChange.subscribe(state => {
          console.log(JSON.stringify({ event: 'bench_peer_state', epochMs: Date.now(), id, state }));
          if (state === 'closed') peers.delete(this);
        });
      }
    },
  };
}

async function samplePeers() {
  return Promise.all([...peers].map(async ([peer, { id, channels }]) => {
    const stats = await peer.getStats();
    const entries = [...stats.values()];
    const transport = entries.find(entry => entry.type === 'transport' && entry.selectedCandidatePairId);
    const pair = stats.get(transport?.selectedCandidatePairId);
    return {
      id,
      state: peer.connectionState,
      iceState: peer.iceConnectionState,
      dtlsState: transport?.dtlsState,
      candidatePair: pair && {
        id: pair.id,
        consentRequestsSent: pair.consentRequestsSent,
        responsesReceived: pair.responsesReceived,
        bytesSent: pair.bytesSent,
        bytesReceived: pair.bytesReceived,
      },
      channels: [...channels.values()].map(channel => ({
        label: channel.label,
        state: channel.readyState,
        bufferedAmount: channel.bufferedAmount,
      })),
      videoSenders: entries.filter(entry => entry.type === 'outbound-rtp' && entry.kind === 'video')
        .map(sample => ({
          ssrc: sample.ssrc,
          packetsSent: sample.packetsSent,
          payloadBytesSent: sample.bytesSent,
          headerBytesSent: sample.headerBytesSent,
          retransmittedPacketsSent: sample.retransmittedPacketsSent ?? 0,
          retransmittedPayloadBytesSent: sample.retransmittedBytesSent ?? 0,
          nackCount: sample.nackCount ?? 0,
          retransmissionsSuppressed: sample.retransmissionsSuppressed ?? 0,
          pliCount: sample.pliCount ?? 0,
        })),
    };
  }));
}

const app = await launch(process.env, loadInstrumentedModule);
const started = performance.now();
let sampling = false;
const timer = setInterval(async () => {
  if (sampling) return;
  sampling = true;
  try {
    console.log(JSON.stringify({
      event: 'adaptive_sender_sample',
      elapsedMs: performance.now() - started, epochMs: Date.now(),
      tracks: app.videoDiagnostics(),
      ...(sampleRtp ? { peers: await samplePeers() } : {}),
    }));
  } catch (error) {
    console.log(JSON.stringify({ event: 'bench_peer_sample_error', epochMs: Date.now(), reason: error.name }));
  } finally {
    sampling = false;
  }
}, 1000);
async function stop() {
  clearInterval(timer);
  await app.close();
}
process.once('SIGTERM', stop);
process.once('SIGINT', stop);
