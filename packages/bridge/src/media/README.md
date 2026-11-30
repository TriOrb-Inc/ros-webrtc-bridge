# Media plane

## Purpose

Serve configured ROS image sources as H.264 WebRTC video tracks, on demand, without letting raw
frames or RTP touch the JSON Topic path.

## Scope

- `index.ts` - `MediaService`: one `VideoSource` per configured track, the startup probe, the
  authorization-filtered catalog, viewer attach/detach and internal diagnostics.
- `source.ts` - `VideoSource`: viewer reference counting, the encoder lifecycle and RTP fan-out.
- `fixture.ts` - the `fixture` backend: replays a recorded RTP stream with no encoder or GPU.
- `types.d.ts` - the backend seam (`MediaSource`), the viewer sink and the injected `Schedule`.

Out of scope: SDP negotiation (`../transport/sdp.ts`), the `video.*` control operations
(`../router/video.ts`), and everything a backend does internally.

## Current state

Implemented and covered by unit tests: lifecycle, fan-out, keyframe rate limiting, the startup probe
and the `fixture` backend. `l4t_v4l2` and `openh264` are provided by the out-of-process media worker
([`worker/`](../../../../worker/README.md)), which this package drives through `createWorkerFactory`.
A host that cannot run the selected backend fails the probe with an actionable message rather than
falling back.

### Worker descriptor contract

The worker is a drop-in replacement point, so the descriptors are part of the contract rather than an
implementation detail:

| Descriptor | Carries |
| --- | --- |
| stdin | NDJSON control, one message per line, from the bridge |
| stdout | NDJSON events, one message per line, to the bridge |
| stderr | Human-readable diagnostics, relayed to the bridge log |
| fd 3 | RTP, RFC 4571 framed as `<uint16 big-endian length><packet>` |

A worker that puts anything else on stdout is broken, and the bridge treats it as such. That is not
hypothetical: L4T encoder elements print progress on stdout, so a worker loading them must claim the
event channel before anything else can write to it. The bundled worker duplicates fd 1 at startup and
points fd 1 at stderr, which makes the rule structural instead of a caution.

## Implementation decisions

**The encoder runs only while somebody watches.** A negotiated `m=video` section is a pipe, not a
subscription: watching starts with an explicit `video.subscribe`. The first viewer starts the
encoder, the last one leaving stops it after `video.stop_grace_ms`, so reconnecting does not restart
the pipeline. All viewers of one source share a single encoded stream.

**RTP is never queued.** A late frame is worth less than the next one, so packets are fanned out
immediately and dropped if a peer cannot take them. Each write is isolated: one failing peer does
not interrupt the others.

**Backends are injected, never discovered.** `MediaOptions.backends` maps a backend id to a factory.
A backend the build does not provide fails at probe time with the same message shape as a missing
GStreamer element. There is no `auto` selection and no fallback to another encoder: measurements on
four Jetson hosts showed that whether hardware encoding works depends on the carrier board's device
tree and on which packages are installed, so only an explicit choice plus a real probe is honest.

**The probe encodes.** `MediaService.probe()` runs before the HTTPS listener opens. Checking that an
element exists is not enough - an element can register and still fail because its device node is
absent - so a backend proves itself by producing output.

**Failure is terminal until somebody asks again.** A source that fails notifies its viewers and
stops. It is retried when a new subscription arrives, never by a hidden retry loop.

**Time is injected.** `Schedule` and the monotonic clock come from outside, so the grace window, the
start deadline and the PLI rate limit are tested at exact boundaries rather than by sleeping.

## Goals

- A GStreamer-backed worker providing `l4t_v4l2` and `openh264` behind the same `MediaSource` seam.
- ROS image metadata validation, which lives in the worker because raw frames never enter this
  process.
- Per-source bandwidth and drop accounting once a real encoder reports it.

## Related resources

- [Media configuration](../config/README.md) - `video`, `video_tracks` and `limits.video`.
- [Video control operations](../router/README.md) - `video.subscribe`, `video.unsubscribe`, `video.state`.
- [Transport](../transport/types.d.ts) - `VideoSlot`, the per-peer sink this plane writes into.
- [Design](../../../../docs/design.md) - negotiated contracts and verified scope.

Set `BRIDGE_VIDEO_RTP_AGGREGATION=zero-latency` to enable H.264 RTP aggregation on the live GStreamer backends. The payloader can combine small NAL units within an access unit up to the RTP MTU without waiting for a later frame. The fixture backend recognizes SPS carried in a STAP-A packet when selecting a join point.

Set `BRIDGE_VIDEO_RTP_PARAMETER_SETS=standalone` to isolate leading SPS/PPS from STAP-A for both live streams and fixture replay. Subsequent NAL units keep their order and share a packet when possible. Splitting preserves the marker on the final packet only, and the shared video source assigns continuous RTP sequence numbers before fan-out. This option adds packets around keyframes without adding a frame buffer.

Optional RTP pacing limits the rate of initial video sends for each source. It admits complete access units using the remaining serialization budget and spaces accepted RTP packets across the event loop. When a unit exceeds the budget, the source skips it and dependent frames until a marked unit containing SPS, PPS, and IDR fits. Use a budget that accommodates a complete IDR and a video rate below the measured link capacity to leave room for commands, feedback and retransmissions. Frame delivery can be delayed or interrupted by the queue policy. Recovery after a sender-side discard waits for the next periodic keyframe or an independently requested keyframe. Multiple tracks and viewers increase total link demand.

The optional transport repair budget limits RTP packets retransmitted in response
to NACK. It shares a byte allowance across each peer’s video tracks and accounts for
repeated requests independently. When the allowance is exhausted, the sender skips
that repair and continues handling PLI and other RTCP feedback. Original RTP retains
its existing pacing policy. This limit does not cap the link’s aggregate traffic.

## Adaptive target bitrate

For a live encoder, add `adaptive: { min_bitrate: 64000 }` to its `encoder` section. The
configured `bitrate` is the ceiling and the default startup target. Optional
`encoder.adaptive.initial_bitrate` sets an initial integer target in bps between
`min_bitrate` and the ceiling, inclusive. Frame admission uses this target before
the worker encodes its first image. An adaptive track
requires a backend whose bitrate property can be written while PLAYING, which the worker
verifies during startup. The fixture backend has no encoder and does not accept this setting.

Each receiver contributes feedback for its own negotiated video sender. The shared rate
uses the lowest fresh single-stream REMB budget and cuts after a new high-loss Receiver
Report. Repeated and out-of-order reports do not trigger cuts. A low-loss viewer cannot
force an increase while another fresh report indicates loss above the healthy threshold.
Detached viewers lose influence immediately. A silent viewer ages out and recovery still
requires a fresh low-loss report from at least one viewer. REMB alone can cap or lower the
target. The rate holds when all feedback expires.

Optional `min_framerate` adds frame-rate adaptation. The default `framerate_curve: proportional`
scales the input rate by the accepted bitrate divided by its ceiling, rounded up and clamped to
the minimum. Opt in to `framerate_curve: linear` to interpolate between the configured
bitrate/frame-rate floors and the full-rate targets, rounding up to whole frames per second.
This can increase frame admission sooner during recovery at the same bitrate cap. Whole-FPS
quantization may add one frame per second even for a small target increase near the floor. The
controller's receiver budget and loss guards apply to both curves. Frame admission uses a monotonic clock, so the observed rate also depends on
available input and encoder load. It keeps the same input caps, output geometry, RTP track, and
encoder. At reduced rates a GOP can take longer in wall-clock time. Leave the field absent to
use the input rate throughout. The adaptive worker reports `targetFramerate`, `inputFrames`,
and `throttledFrames` independently of invalid input or appsrc queue drops.

Use `encoder.adaptive.policy` to override the following defaults.

| Field | Default | Meaning |
| --- | --- | --- |
| `tick_ms` | 500 | Time between shared-rate decisions |
| `stale_ms` | 5,000 | Feedback expires at this age |
| `join_grace_ms` | 2,000 | Joining peers without feedback briefly hold recovery |
| `recovery_ms` | 3,000 | Minimum healthy interval between increases |
| `high_loss` | 0.05 | A new loss fraction at or above this level triggers a cut |
| `healthy_loss` | 0.02 | Recovery requires fresh loss fractions below this level |
| `loss_multiplier` | 0.75 | Multiply the previous target by this amount after a cut |
| `bandwidth_multiplier` | 0.80 | Remaining target budget as a fraction of single-stream REMB |
| `increase_fraction` | 0.10 | Increase by at least this fraction during recovery |
| `minimum_increase` | 16,000 | Minimum recovery step in bits per second before clipping to the budget |

This is shared live video adaptation driven by observed loss and receiver hints. Multi-SSRC
REMB is ignored because it describes an aggregate budget. The controller does not allocate
total link bandwidth across tracks or viewers and does not alter DataChannel scheduling or
the optional fixed RTP pacing cap. Encoder output can differ from its target, especially
during scene changes and IDRs. Internal diagnostics expose the target, accepted report counts,
and the worker's latest actual bitrate property and cumulative packet bytes when available.
After the first controller tick, adaptiveFeedback records the lowest fresh single-stream
REMB, highest fresh loss fraction, and the latest rate decision or reason for holding.
The worker's bitrate property is a target. Compare packet-byte deltas to quantify actual output.
