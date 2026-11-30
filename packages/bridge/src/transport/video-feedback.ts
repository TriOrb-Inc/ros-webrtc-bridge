/** Video feedback normalized at the transport boundary, independent of PeerConnection internals. */
export type VideoFeedback =
  | { readonly kind: 'loss'; readonly sequence: number; readonly fraction: number }
  | { readonly kind: 'bandwidth'; readonly bitrate: number };

interface Report {
  readonly ssrc?: number;
  readonly highestSequence?: number;
  readonly fractionLost?: number;
}

interface RtcpFeedback {
  readonly type: number;
  readonly reports?: readonly Report[];
  readonly feedback?: { readonly uniqueID?: string; readonly bitrate?: bigint; readonly ssrcFeedbacks?: readonly number[] };
}

/** Compare extended RTCP highest-sequence values across 32-bit rollover. */
export function newerRtcpSequence(sequence: number, previous: number): boolean {
  const advance = (sequence - previous) >>> 0;
  return advance !== 0 && advance < 0x8000_0000;
}

/** Get this sender's RTCP Receiver Report and REMB feedback. Other SSRCs and packet types are ignored. */
export function videoFeedback(packet: RtcpFeedback, ssrc: number): VideoFeedback[] {
  if (packet.type === 200 || packet.type === 201) {
    return (packet.reports ?? []).flatMap(report => {
      const { ssrc: reported, highestSequence, fractionLost } = report;
      if (reported !== ssrc || highestSequence === undefined || !Number.isInteger(highestSequence) ||
        highestSequence < 0 || highestSequence > 0xffff_ffff ||
        fractionLost === undefined || !Number.isInteger(fractionLost) || fractionLost < 0 || fractionLost > 255) return [];
      return [{ kind: 'loss', sequence: highestSequence, fraction: fractionLost / 256 }];
    });
  }
  const feedback = packet.feedback;
  if (packet.type !== 206 || feedback?.uniqueID !== 'REMB' || feedback.ssrcFeedbacks?.length !== 1 || feedback.ssrcFeedbacks[0] !== ssrc) return [];
  const bitrate = Number(feedback.bitrate);
  return Number.isSafeInteger(bitrate) && bitrate > 0 ? [{ kind: 'bandwidth', bitrate }] : [];
}

export type { RtcpFeedback };
