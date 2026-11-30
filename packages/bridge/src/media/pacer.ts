import { payloadBounds } from './packetization.js';
import type { MediaSourceFactory, Schedule } from './types.js';

interface PacingOptions {
  readonly kbps: number;
  readonly queueMs: number;
  readonly clock: () => number;
  readonly schedule: Schedule;
}

const ESTIMATED_NETWORK_OVERHEAD_BYTES = 48;
const MARKER = 0x80;

interface Fragment {
  readonly type: number;
  readonly begins: boolean;
  readonly ends: boolean;
}

function h264Types(packet: Buffer, bounds: [number, number]): number[] | Fragment {
  const [start, end] = bounds;
  const type = packet[start] & 31;
  if (type === 28) {
    if (start + 2 >= end) return [];
    const fragment = packet[start + 1];
    return { type: fragment & 31, begins: (fragment & 0x80) !== 0, ends: (fragment & 0x40) !== 0 };
  }
  if (type !== 24) return [type];

  const types: number[] = [];
  let offset = start + 1;
  while (offset + 2 <= end) {
    const length = packet.readUInt16BE(offset);
    offset += 2;
    if (length === 0 || offset + length > end) return [];
    types.push(packet[offset] & 31);
    offset += length;
  }
  return offset === end ? types : [];
}

interface PendingFrame {
  timestamp: number;
  packets: Buffer[];
  duration: number;
  hasSps: boolean;
  hasPps: boolean;
  fragmentedType?: number;
  hasIdr: boolean;
}

class Pacer {
  private frame?: PendingFrame;
  private readonly packets: Buffer[] = [];
  private pendingMs = 0;
  private nextPacketAt = 0;
  private needsKeyframe = true;
  private discardedTimestamp?: number;
  private cancel?: () => void;

  constructor(private readonly options: PacingOptions,
    private readonly sink: (packet: Buffer) => void) {}

  private packetMs(packet: Buffer): number {
    return Math.ceil((packet.length + ESTIMATED_NETWORK_OVERHEAD_BYTES) * 8 / this.options.kbps);
  }

  private sendNext(): void {
    if (this.cancel || this.packets.length === 0) return;
    const now = this.options.clock();
    if (this.nextPacketAt > now) {
      this.cancel = this.options.schedule(() => {
        this.cancel = undefined;
        this.sendNext();
      }, Math.ceil(this.nextPacketAt - now));
      return;
    }
    const packet = this.packets.shift()!;
    const duration = this.packetMs(packet);
    this.pendingMs = Math.max(0, this.pendingMs - duration);
    this.nextPacketAt = now + duration;
    this.sink(packet);
    this.sendNext();
  }

  receive(packet: Buffer): void {
    const bounds = payloadBounds(packet);
    if (bounds === undefined) return;
    const timestamp = packet.readUInt32BE(4);
    if (this.discardedTimestamp === timestamp) return;
    if (this.frame?.timestamp !== timestamp) {
      if (this.frame !== undefined) this.needsKeyframe = true;
      this.frame = { timestamp, packets: [], duration: 0, hasSps: false, hasPps: false, hasIdr: false };
    }

    const frame = this.frame;
    frame.duration += this.packetMs(packet);
    if (frame.duration > this.options.queueMs) {
      this.frame = undefined;
      this.needsKeyframe = true;
      this.discardedTimestamp = timestamp;
      return;
    }
    const h264 = h264Types(packet, bounds);
    const marker = (packet[1] & MARKER) !== 0;
    const completedTypes = this.addNalTypes(frame, h264);
    if (completedTypes === undefined || (marker && frame.fragmentedType !== undefined)) {
      this.frame = undefined;
      this.needsKeyframe = true;
      this.discardedTimestamp = timestamp;
      return;
    }
    frame.packets.push(packet);
    frame.hasSps ||= completedTypes.includes(7);
    frame.hasPps ||= completedTypes.includes(8);
    frame.hasIdr ||= completedTypes.includes(5);
    if (!marker) return;
    this.frame = undefined;
    if (this.needsKeyframe && !(frame.hasSps && frame.hasPps && frame.hasIdr)) return;
    const queuedMs = Math.max(0, this.nextPacketAt - this.options.clock()) + this.pendingMs;
    if (queuedMs + frame.duration > this.options.queueMs) {
      this.needsKeyframe = true;
      return;
    }
    this.needsKeyframe = false;
    this.pendingMs += frame.duration;
    this.packets.push(...frame.packets);
    this.sendNext();
  }

  private addNalTypes(frame: PendingFrame, nal: number[] | Fragment): number[] | undefined {
    if (Array.isArray(nal)) return nal.length > 0 && frame.fragmentedType === undefined ? nal : undefined;
    if (nal.begins) {
      if (nal.ends || frame.fragmentedType !== undefined) return undefined;
      frame.fragmentedType = nal.type;
      return [];
    }
    if (frame.fragmentedType !== nal.type) return undefined;
    if (!nal.ends) return [];
    frame.fragmentedType = undefined;
    return [nal.type];
  }

  close(): void {
    this.cancel?.();
    this.cancel = undefined;
    this.frame = undefined;
    this.packets.length = 0;
    this.pendingMs = 0;
  }
}

/** Pace video only and suppress dependent frames after rejecting an access unit. */
export function withRtpPacing(factory: MediaSourceFactory, options: PacingOptions): MediaSourceFactory {
  return binding => {
    const source = factory(binding);
    let pacer: Pacer | undefined;
    const clear = () => { pacer?.close(); pacer = undefined; };
    return {
      probe: () => source.probe(),
      async start(sink, onFailed) {
        clear();
        pacer = new Pacer(options, sink);
        await source.start(packet => pacer?.receive(packet), () => { clear(); onFailed(); });
      },
      requestKeyframe: () => source.requestKeyframe(),
      ...(source.setBitrate && { setBitrate: source.setBitrate.bind(source) }),
      ...(source.encoderStats && { encoderStats: source.encoderStats.bind(source) }),
      stop() { clear(); return source.stop(); },
    };
  };
}
