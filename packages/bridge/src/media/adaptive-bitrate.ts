import { ADAPTIVE_VIDEO_DEFAULTS } from '../config/video.js';
import type { AdaptiveVideoPolicy } from '../config/types.js';
import { newerRtcpSequence, type VideoFeedback } from '../transport/video-feedback.js';

export interface AdaptiveFeedbackSnapshot {
  readonly freshViewers: number;
  readonly lowestRembBps: number | null;
  readonly highestLossFraction: number | null;
  readonly activeHighLoss: boolean;
  readonly recovery: 'loss' | 'no_low_loss' | 'viewer_health' | 'budget' | 'waiting' | 'increase' | 'decrease';
}

interface ViewerState {
  readonly joinedAt: number;
  loss?: { readonly sequence: number; readonly fraction: number; readonly at: number };
  estimate?: { readonly bitrate: number; readonly at: number };
  pendingLoss?: { readonly fraction: number; readonly at: number };
}

/** One bounded bitrate controller for the encoder shared by the track's active viewers. */
export class AdaptiveBitrate<Viewer> {
  private readonly viewers = new Map<Viewer, ViewerState>();
  private healthySince?: number;
  private bitrate: number;
  private lossReports = 0;
  private bandwidthReports = 0;
  private feedbackSnapshot?: AdaptiveFeedbackSnapshot;

  constructor(private readonly minimum: number, private readonly maximum: number,
    private readonly policy: AdaptiveVideoPolicy = ADAPTIVE_VIDEO_DEFAULTS,
    private readonly initial: number = maximum) {
    this.bitrate = initial;
  }

  get tickMs(): number { return this.policy.tickMs; }

  get diagnostics() {
    return { targetBitrate: this.bitrate, lossReports: this.lossReports, bandwidthReports: this.bandwidthReports };
  }

  get feedbackDiagnostics(): AdaptiveFeedbackSnapshot | undefined { return this.feedbackSnapshot; }

  add(viewer: Viewer, now: number): void {
    this.viewers.set(viewer, { joinedAt: now });
    this.healthySince = undefined;
  }

  remove(viewer: Viewer): void {
    this.viewers.delete(viewer);
    this.healthySince = undefined;
  }

  observe(viewer: Viewer, feedback: VideoFeedback, now: number): void {
    const state = this.viewers.get(viewer);
    if (state === undefined) return;
    if (feedback.kind === 'bandwidth') {
      this.bandwidthReports++;
      state.estimate = { bitrate: feedback.bitrate, at: now };
      return;
    }
    if (state.loss && !newerRtcpSequence(feedback.sequence, state.loss.sequence)) return;
    this.lossReports++;
    state.loss = { sequence: feedback.sequence, fraction: feedback.fraction, at: now };
    if (feedback.fraction >= this.policy.highLoss) state.pendingLoss = state.loss;
  }

  tick(now: number): number | undefined {
    let budget = this.maximum;
    let loss = false;
    let freshLowLoss = false;
    let healthy = true;
    let freshViewers = 0;
    let lowestRembBps: number | null = null;
    let highestLossFraction: number | null = null;
    for (const state of this.viewers.values()) {
      const report = state.loss && now - state.loss.at < this.policy.staleMs ? state.loss : undefined;
      const estimate = state.estimate && now - state.estimate.at < this.policy.staleMs ? state.estimate : undefined;
      if (state.pendingLoss && now - state.pendingLoss.at < this.policy.staleMs) loss = true;
      state.pendingLoss = undefined;
      if (report === undefined && estimate === undefined) {
        // A quiet viewer expires. Only a short join grace can delay healthy active peers.
        if (now - state.joinedAt < this.policy.joinGraceMs) healthy = false;
        continue;
      }
      freshViewers++;
      if (report) {
        highestLossFraction = Math.max(highestLossFraction ?? 0, report.fraction);
        if (report.fraction < this.policy.healthyLoss) freshLowLoss = true;
        else healthy = false;
      }
      if (estimate) {
        lowestRembBps = Math.min(lowestRembBps ?? estimate.bitrate, estimate.bitrate);
        budget = Math.min(budget, Math.floor(estimate.bitrate * this.policy.bandwidthMultiplier));
      }
    }

    const snapshot = (recovery: AdaptiveFeedbackSnapshot['recovery']) => {
      this.feedbackSnapshot = { freshViewers, lowestRembBps, highestLossFraction, activeHighLoss: loss, recovery };
    };
    const decrease = loss ? Math.floor(this.bitrate * this.policy.lossMultiplier) : this.bitrate;
    const target = Math.max(this.minimum, Math.min(budget, decrease));
    if (target < this.bitrate) {
      snapshot('decrease');
      this.healthySince = undefined;
      this.bitrate = target;
      return target;
    }
    if (loss || !freshLowLoss || !healthy || budget <= this.bitrate) {
      snapshot(loss ? 'loss' : !freshLowLoss ? 'no_low_loss' : !healthy ? 'viewer_health' : 'budget');
      this.healthySince = undefined;
      return undefined;
    }
    this.healthySince ??= now;
    if (now - this.healthySince < this.policy.recoveryMs) {
      snapshot('waiting');
      return undefined;
    }
    snapshot('increase');
    this.healthySince = now;
    this.bitrate = Math.min(budget, this.maximum, this.bitrate + Math.max(this.policy.minimumIncrease, Math.floor(this.bitrate * this.policy.increaseFraction)));
    return this.bitrate;
  }

  reset(): void {
    this.viewers.clear();
    this.feedbackSnapshot = undefined;
    this.healthySince = undefined;
    this.bitrate = this.initial;
  }
}
