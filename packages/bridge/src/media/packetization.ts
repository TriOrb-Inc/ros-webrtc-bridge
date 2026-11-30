import type { MediaSourceFactory } from './types.js';

const STAP_A = 24;

/** Locate an RTP payload past the header, any CSRC list and extensions. */
export function payloadBounds(packet: Buffer): [number, number] | undefined {
  if (packet.length < 13 || packet[0] >>> 6 !== 2) return undefined;
  let start = 12 + 4 * (packet[0] & 0xf);
  if (packet[0] & 0x10) {
    if (start + 4 > packet.length) return undefined;
    start += 4 + 4 * packet.readUInt16BE(start + 2);
  }
  const hasPadding = (packet[0] & 0x20) !== 0;
  const padding = hasPadding ? packet[packet.length - 1] : 0;
  if (hasPadding && padding === 0) return undefined;
  const end = packet.length - padding;
  return start < end ? [start, end] : undefined;
}

function splitParameterSets(payload: Buffer): readonly Buffer[] {
  if ((payload[0] & 0x1f) !== STAP_A) return [payload];
  const parameterSets: Buffer[] = [];
  const remaining: Buffer[] = [];
  let offset = 1;
  while (offset + 2 <= payload.length) {
    const size = payload.readUInt16BE(offset);
    const unit = payload.subarray(offset + 2, offset + 2 + size);
    if (size === 0 || unit.length !== size) return [payload];
    const type = unit[0] & 0x1f;
    if (remaining.length === 0 && (type === 7 || type === 8)) parameterSets.push(unit);
    else remaining.push(unit);
    offset += 2 + size;
  }
  if (offset !== payload.length || parameterSets.length === 0) return [payload];
  if (remaining.length === 0) return parameterSets;
  if (remaining.length === 1) return [...parameterSets, remaining[0]];

  const tail = payload.subarray(1 + parameterSets.reduce((bytes, unit) => bytes + 2 + unit.length, 0));
  const nri = remaining.reduce((maximum, unit) => Math.max(maximum, unit[0] & 0x60), 0);
  return [...parameterSets, Buffer.concat([Buffer.from([nri | STAP_A]), tail])];
}

/** Isolate leading parameter sets. VideoSource assigns continuous sequence numbers after splitting. */
export function standaloneParameterSets(sink: (packet: Buffer) => void): (packet: Buffer) => void {
  return packet => {
    const bounds = payloadBounds(packet);
    if (bounds !== undefined) {
      const [start, end] = bounds;
      const payload = packet.subarray(start, end);
      const pieces = splitParameterSets(payload);
      if (pieces.length > 1 || pieces[0] !== payload) {
        pieces.forEach((piece, index) => {
          const next = Buffer.concat([packet.subarray(0, start), piece]);
          next[0] &= ~0x20; // The rebuilt packet has no padding.
          if (index !== pieces.length - 1) next[1] &= ~0x80;
          sink(next);
        });
        return;
      }
    }
    sink(packet);
  };
}

/** Apply the same packetization policy to any live or replay backend. */
export function withStandaloneParameterSets(factory: MediaSourceFactory): MediaSourceFactory {
  return binding => {
    const source = factory(binding);
    return {
      probe: () => source.probe(),
      start: (sink, onFailed) => source.start(standaloneParameterSets(sink), onFailed),
      requestKeyframe: () => source.requestKeyframe(),
      ...(source.setBitrate && { setBitrate: source.setBitrate.bind(source) }),
      ...(source.encoderStats && { encoderStats: source.encoderStats.bind(source) }),
      stop: () => source.stop(),
    };
  };
}
