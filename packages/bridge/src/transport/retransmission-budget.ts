import type { Peer } from './types.js';

const NETWORK_OVERHEAD_BYTES = 48;
const BURST_BYTES = 3100;

/**
 * Create per-peer RTP repair budgets. The rate is in decimal kbps. Each peer can send
 * up to two typical MTU packets immediately, and repeated requests spend tokens like
 * any other repair. Unused allowance cannot grow beyond the initial burst.
 */
export function retransmissionBudget(kbps: number, clock: () => number) {
  const budgets = new WeakMap<Peer, (rtpBytes: number) => boolean>();
  return (peer: Peer) => {
    let allow = budgets.get(peer);
    if (!allow) {
      let timestamp = clock();
      let tokens = BURST_BYTES;
      allow = rtpBytes => {
        const now = clock();
        tokens = Math.min(BURST_BYTES, tokens + (now - timestamp) * kbps / 8);
        timestamp = now;
        const cost = rtpBytes + NETWORK_OVERHEAD_BYTES;
        if (cost > tokens) return false;
        tokens -= cost;
        return true;
      };
      budgets.set(peer, allow);
    }
    return allow;
  };
}
