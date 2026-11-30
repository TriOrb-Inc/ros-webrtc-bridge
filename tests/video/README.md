# Containerised video verification

Verifies the video plane against a real ROS 2 graph and a real browser decoder, without needing a
GPU, GStreamer or a camera.

```bash
npx playwright-core install chromium   # once
npm run test:video            # behaviour, replay backend - no GPU, no GStreamer
npm run test:video:load       # multi-viewer and soak
npm run test:video:hardware   # real encoder on a Jetson, one command
```

Each run writes an evidence file under `.runtime/`: `video-results.json` for the default run, and
`video-results-<backend>-<mode>.json` otherwise, so a hardware run never overwrites the CI one. A
hardware evidence file also records the host it ran on (architecture, kernel, L4T release, GStreamer
version) - a measurement nobody can attribute is not evidence.

## What runs where

| Component | Where | Why there |
| --- | --- | --- |
| Independent image publisher (`../ros/video_peer.py`) | Container | A real rclpy node, so discovery is exercised rather than stubbed. It shares no code with the bridge |
| Bridge | Container | Started through the colcon-installed `ros2 run` entry point, not from the source tree |
| Browser | Container | A decoder is what is being tested, so it must be a real one. Chromium runs in a third container on the same private network, so it reaches the gateway directly; this process only drives it over CDP, and the host needs no Playwright-supported platform |

All three containers join a `--internal` Docker network with a test-specific `ROS_DOMAIN_ID`, so DDS
discovery cannot reach the host graph or another job. That bridge does not carry multicast, which is
what DDS discovery defaults to, so the containers name each other through `ROS_STATIC_PEERS` and
discover by unicast instead. Giving up the isolation would be the worse trade on a robot, where the
host graph is live.

## What it proves

- The mock's `sensor_msgs/msg/Image` topic is discovered **by the gateway**, not merely by the container publishing it.
- An offer carrying receive-only `m=video` sections is answered `sendonly`, with one answered section
  per offered slot.
- **Nothing decodes before `video.subscribe`** - a negotiated section is a pipe, not a subscription.
- After subscribing, a real Chromium decoder reports `framesDecoded > 0` with a non-zero frame size.
  This is the assertion no unit test can make: it proves the bytes this bridge sends are decodable.
- After `video.unsubscribe` the decoded count stops advancing.
- Resubscribing resumes on the **same** `mid`, without renegotiation.

## What it does not prove

The encoder is the `fixture` backend, which replays a committed recording
(`../fixtures/video/h264-320x240.rtp`). So this does **not** verify encoding, ROS image metadata
validation, QoS negotiation on the image topic, or any GStreamer element - the replay backend creates
no subscription at all, and the mock publisher's frames are not what reaches the browser.
Those need a hardware backend. `../ros/hardware-video.yaml` is the same configuration with
`backend: l4t_v4l2`, for the manual run described below.

## Hardware encoding on a Jetson

This project never bundles GStreamer, so hardware encoding uses the L4T plugins already installed on
the host. Those plugins are built against the host's glibc and GStreamer, so the container has to
match the host release - on an L4T R39 host, a `noble` base. Mounting them into an older base fails
in the loader, not at run time: the encoder plugin itself needs only `GLIBC_2.17`, but it calls glib
2.80 symbols, and that glib needs `GLIBC_2.38`.

`npm run test:video:hardware` does all of this; the table below is what it sets up, and why. With a
matching base the container needs no extra packages - only mounts and environment:

| What | Why |
| --- | --- |
| `libgstnvvideo4linux2.so` and `libgstnvvidconv.so` bind-mounted into `/hostgst`, plus `GST_PLUGIN_PATH=/hostgst` | `nvv4l2h264enc` and `nvvidconv`. Only these two: exposing the host's whole plugin directory makes GStreamer scan hundreds of plugins that cannot load against a different base, which delays startup and buries real failures |
| `LD_LIBRARY_PATH=/usr/lib/aarch64-linux-gnu/nvidia:/usr/lib/aarch64-linux-gnu/tegra` | `libnvbufsurface`, `libnvv4l2` and the rest of the L4T runtime |
| A bind mount for `libcuda.so.1` | The one link-time dependency the runtime does not inject; without it the plugin does not load at all. `libEGL`/`libGLESv2` need no action - `gstreamer1.0-plugins-bad` already brings them in |
| `NVIDIA_VISIBLE_DEVICES=all`, `NVIDIA_DRIVER_CAPABILITIES=all` | The NVIDIA container runtime injects the driver libraries and `/dev/v4l2-nvenc` |

Measured on an L4T R39 Orin with the mock publisher, 320x240 at 15 fps over 30 seconds: 438 frames
decoded by Chromium, 30 keyframes, no PLI - the same frame count as the software backend, at 787
RTP packets against 558.

## Multi-viewer and soak (`npm run test:video:load`)

Two properties a single-viewer run cannot show:

- **Viewers of one track share the source.** Several browsers subscribe to the same track at once and
  all decode. Then half of them leave, and the rest must keep receiving - one peer going away is not
  a reason for the others to lose their picture, and a per-viewer encoder would show up right here.
- **The cycle does not degrade.** Connect, subscribe, watch, unsubscribe, close - repeated. A later
  cycle decoding a fraction of the first is how a leaked encoder, transceiver, socket or timer looks
  from outside the process.

The two run as separate phases so the gateway's resident memory can be sampled between them. An
encoder loads its libraries once; charging that to the cycles reports every hardware run as a leak.
Measured that way, six cycles cost 2.7 MiB on the replay backend and 3.9 MiB on NVENC.

This covers VID-LEAK-01 and the multi-viewer half of VID-LIFE-02 against a real decoder. It runs on
the replay backend by default, so it needs no GPU; set `VIDEO_BACKEND` to soak a real encoder.

## Settings

| Variable | Default | Purpose |
| --- | --- | --- |
| `VIDEO_DISTROS` | `jazzy` | Comma-separated `humble` and/or `jazzy` |
| `VIDEO_PLATFORM` | Host architecture | `linux/amd64` or `linux/arm64` |
| `VIDEO_BUILD_TIMEOUT_MS` | `1200000` | Image build deadline |
| `VIDEO_PEER_WIDTH` / `_HEIGHT` / `_FRAMERATE` / `_ENCODING` | `320` / `240` / `15` / `rgb8` | Mock publisher geometry. Applied to the publisher and to the track configuration together, so the two cannot disagree. The replay backend still sends its recording, so only a real encoder changes what the browser decodes |
| `VIDEO_BACKEND` | `fixture` | `fixture`, `openh264` or `l4t_v4l2`. Anything but `fixture` runs the real media worker |
| `VIDEO_MODE` | `verify` | `load` runs the multi-viewer and soak scenario instead |
| `VIDEO_VIEWERS` / `VIDEO_CYCLES` / `VIDEO_HOLD_MS` | `4` / `6` / `1500` | Load-mode workload |
| `VIDEO_MAX_GROWTH_MIB` | `64` | Gateway resident-memory growth allowed across the load run |
| `VIDEO_LOAD_TIMEOUT_MS` | `600000` | Load-run deadline |
| `VIDEO_HOST_LIBDIR` | `/usr/lib/aarch64-linux-gnu` | Where the host keeps its multiarch libraries, for `l4t_v4l2` |
| `VIDEO_DOCKER_RUNTIME` | `nvidia` | Container runtime for `l4t_v4l2`; named explicitly because the daemon default differs between Jetsons |

Containers, the network and the temporary TLS material are removed on success and on failure.
Results are written to `.runtime/video-results.json` and contain no credentials or connection details.

## Two-host adaptive bitrate experiment

`adaptive-host.mjs` runs a real ROS 2 Jazzy RGB publisher, the production bridge and two Chromium
viewers. One shared encoder serves both viewers. A Linux `netem` queue constrains one browser
container's path during the middle phase. Receiver Reports and REMB travel through native RTCP.
Each viewer also publishes an isolated command string at 10 Hz. A real ROS subscription echoes it
on `/adaptive/ack`; only the returned topic message counts as a command response. Publication
receipts do not count. This command traffic carries no application rate feedback.

Build the source image on the ROS host and the browser image on the browser host from this checkout.
The ROS image uses Ubuntu 24.04, matching the L4T R39 plugins in the hardware experiment.

```sh
docker build -f tests/video/Dockerfile.adaptive -t adaptive-bridge .
docker build -f tests/video/Dockerfile.adaptive-browser -t adaptive-browser .
npm ci --ignore-scripts
npm run build
```

The controller needs Node.js, SSH access to both Linux hosts, Docker access on both, and
non-interactive `sudo tc` on the browser host. Set the remote image names to images already built
on their respective hosts. Run the controller from the repository root.

```sh
export ADAPTIVE_SOURCE_HOST=user@ros-host
export ADAPTIVE_BROWSER_HOST=user@browser-host
export ADAPTIVE_SERVER_IP=192.0.2.10
export ADAPTIVE_BRIDGE_IMAGE=adaptive-bridge
export ADAPTIVE_BROWSER_IMAGE=adaptive-browser
node tests/video/adaptive-host.mjs
node tests/video/adaptive-analyze.mjs .runtime/adaptive-host-<run-id>
```

The capture command reports infrastructure failures. The analyzer exits nonzero when a feature
criterion fails. It checks the fixed encoder target, actual pre-network RTP bytes, live encoder
readback, two active viewers, native feedback counts, decoded and displayed frames, and a target
increase after restoring the link. Reports retain unknown ICE samples and check resolved protocols.
Clock observations bound phase alignment, with two-second edge trimming for comparisons.

| Variable | Default | Meaning |
| --- | --- | --- |
| `ADAPTIVE_BACKEND` | `openh264` | `openh264` or `l4t_v4l2` |
| `ADAPTIVE_WIDTH`, `ADAPTIVE_HEIGHT`, `ADAPTIVE_FPS` | `640`, `480`, `30` | Live ROS input geometry and rate |
| `ADAPTIVE_BITRATE`, `ADAPTIVE_MIN_BITRATE` | `1200000`, `150000` | Encoder ceiling and adaptive floor, in bits per second |
| `ADAPTIVE_WEAK_KBPS` | `400` | Receive cap on the weak viewer, with a 40-packet queue |
| `ADAPTIVE_DIRECTION` | `down` | `down`, `up` or `both`; up is container `eth0` egress, down is its host veth egress. Defaults preserve the original receive-only experiment |
| `ADAPTIVE_WARMUP_MS` | `5000` | Warmup before the clean phase |
| `ADAPTIVE_CLEAN_MS`, `ADAPTIVE_WEAK_MS`, `ADAPTIVE_RECOVERY_MS` | `12000`, `30000`, `45000` | Requested phase durations; actual boundaries include setup/removal overhead and are recorded |
| `ADAPTIVE_MIN_FRAMERATE` | unset | Optional adaptive encoder admission-rate floor; omit for the bitrate-only reference |
| `ADAPTIVE_FRAMERATE_CURVE` | unset | Optional `linear` or `proportional` frame admission curve; unset preserves the production default |
| `ADAPTIVE_TREATMENTS` | `fixed,adaptive` | Run both arms, or select one arm for a bounded follow-up |

For NVENC, use `ADAPTIVE_BACKEND=l4t_v4l2`. The harness reuses `hardwareArgs()` from
`hardware.ts`, including the NVIDIA runtime and host GStreamer/CUDA mounts. Verify the device
node and a successful native encoder probe on that host. The harness performs no device-tree or
boot changes. Encoder target readback and emitted RTP rate are reported separately, since output
can exceed the requested target on detailed input.

An adaptive-only follow-up can reuse an earlier fixed reference with the same input, network and
phase durations. Supply that evidence directory as the analyzer's second argument. A different
adaptive floor is allowed because the reference configuration disables adaptation.

```sh
ADAPTIVE_TREATMENTS=adaptive ADAPTIVE_MIN_BITRATE=64000 ADAPTIVE_RECOVERY_MS=45000 \
  node tests/video/adaptive-host.mjs
node tests/video/adaptive-analyze.mjs .runtime/adaptive-host-<new-id> .runtime/adaptive-host-<fixed-reference-id>
```

For the command and frame-admission comparison use `ADAPTIVE_DIRECTION=both`,
`ADAPTIVE_MIN_BITRATE=64000`, `ADAPTIVE_MIN_FRAMERATE=5`, `ADAPTIVE_WEAK_MS=30000` and
`ADAPTIVE_RECOVERY_MS=45000`. Run fixed and adaptive together, then run an adaptive-only arm
with `ADAPTIVE_MIN_FRAMERATE` unset to preserve the bitrate-only baseline. The analyzer refuses
fixed references with a different direction or command workload. To reproduce the original
video-only timing, set 20000 for both weak and recovery durations; historical video-only artifacts
remain separate from the newer command-traffic experiment.

```sh
node tests/video/adaptive-command-analyze.mjs .runtime/adaptive-host-<run-id>
```

Command statistics group unique IDs by their send timestamp, use browser monotonic RTT, and
report sent counts, send errors, 100 ms responses, missing responses at one second, and responses
that arrived after the phase ended. One-second counts exclude right-censored sends explicitly.
Capture continues at least 1.1 s after the final boundary. Raw command logs distinguish healthy
and weak viewers; a response for the other viewer cannot satisfy an ID. The fixed and adaptive
arms use the same reliable ROS QoS and ordered reliable DataChannel for commands and echoes.

Each evidence directory contains configurations, phase markers, source diagnostics, per-second
browser statistics, presentation timestamps, and weak-path queue counters. Capture logs remain
under `.runtime`. Temporary credentials are removed after each invocation. The test keeps ROS
discovery on the source host's localhost and publishes synthetic images.

### Measured two-viewer results (2026-11-30)

These are single experimental runs, not a continuity guarantee. The input was moving
640×480 RGB at 30 Hz, with a 1.2 Mbit/s initial/ceiling target. The weak viewer was capped at
400 kbit/s for 20 seconds; the other viewer remained unconstrained. No command echo was
measured. Both viewers used native RTCP feedback without application feedback messages.

| Encoder / adaptive floor | Stable weak-tail emitted RTP | Weak-viewer behavior | Recovery |
| --- | --- | --- | --- |
| OpenH264 / 150 kbit/s | about 281 kbit/s over the weak phase | about 2 decoded fps over the weak phase | Target stayed at 150 kbit/s through the measured 20 s recovery; video resumed at about 21 fps |
| NVENC / 150 kbit/s | 420 kbit/s, despite 150 kbit/s readback | Zero decoded frames during the 20 s impairment | Target increased to 514 kbit/s within 45 s; about 29 decoded fps in the first 20 s |
| NVENC / 64 kbit/s | 395 kbit/s, despite 64 kbit/s readback | 0.60 decoded / 0.40 displayed fps in the last 8 s; longest display gap 16.182 s over the full impairment | Target increased to 343 kbit/s within 45 s; first-20-s decode/display rate 26.69 fps, longest display gap 920 ms |

The NVENC fixed reference emitted approximately 1.2 Mbit/s and also stalled at the weak viewer
during impairment. The adaptive NVENC cases recovered, but neither maintained usable video
through this bottleneck. The 64 kbit/s run's last-eight-second display gap still reached 5.663 s.
Positive frame-count gates in the analyzer do not imply smooth playback; inspect its frame rates
and display gaps. The 150 kbit/s run correctly fails its weak-phase positive-frame checks.

An isolated production-worker probe, with the same raw input, no network and zero keyframe
requests, measured 392,684 bit/s for a static 64 kbit/s target and 396,727 bit/s after a live
1.2 Mbit/s → 64 kbit/s update. Each case used 4 s warmup and 8 s measurement. Both read back
64 kbit/s; their peak-bitrate properties were 64 kbit/s and 1.2 Mbit/s respectively. Using the same 64 kbit/s startup target and sampling every third or sixth
source frame reduced emitted RTP to 155 kbit/s at 10 fps and 92 kbit/s at 5 fps, respectively.
Excess output
therefore existed at startup too; these measurements do not identify a general driver floor.
`adaptive-rate-probe.py` reproduces the worker part when mounted as `/run/probe.py` in the source
image with the same `hardwareArgs()` mounts, no network, and the retained input directory mounted
at `/run/adaptive`. Run `source /opt/ros/jazzy/setup.bash && python3 /run/probe.py` in that container.

Evidence directories were `adaptive-host-3057bf91a7` (OpenH264, production `ca08216`),
`adaptive-host-3ad7e3c411` (NVENC fixed and 150 kbit/s, diagnostics `ebb68c4`), and
`adaptive-host-773cff5850` (NVENC 64 kbit/s, same diagnostics). Diagnostics revision `a9e94ca`
has the same runtime behavior as `ebb68c4`. Hardware was Jetson Orin NX 16 GB with L4T R39.2;
the actual NVIDIA encoder was exercised after the host owner enabled NVENC and rebooted.
Chromium 156.0.8078.114 and Playwright 1.65.1 ran on an x86-64 Linux browser host.

The recorded runs used derived, compiled benchmark images with the required GStreamer/GI
packages; the standalone Dockerfiles above document equivalent preparation and were not
separately rebuilt for these measurements. Raw captures remain under `.runtime` and are not
committed. Failed infrastructure attempts are retained separately and excluded from the table.

### Command echo and selective frame-admission follow-up

Production revision `e490752` was tested with the same detailed 640×480@30 live ROS input,
two simultaneous viewers, 1.2 Mbit/s ceiling, 64 kbit/s adaptive floor, and optional 5 fps
minimum admission rate. Only the weak viewer had both directions capped at 400 kbit/s with
40-packet queues. Requested impairment/recovery durations were 30/45 s; measured impairment
boundaries span about 30.9 s because queue setup/removal is included. Both viewers offered
10 commands/s using the same reliable transport and ROS echo node.

| Weak-viewer command cohort | Sent / echoed | Echoed within 100 ms | Missing at 1 s | RTT p95 among returned echoes |
| --- | --- | --- | --- | --- |
| Fixed, impairment | 309 / 29 | 0 | 302 | 21.147 s |
| Fixed, recovery | 450 / 0 | 0 | 450 | unavailable |
| Adaptive bitrate only, impairment | 308 / 182 | 0 | 308 | 29.304 s |
| Adaptive bitrate only, recovery | 450 / 0 | 0 | 450 | unavailable |
| Adaptive bitrate + frame admission, impairment | 309 / 308 | 253 | 37 | 1.779 s |
| Adaptive bitrate + frame admission, recovery | 450 / 448 | 448 | 2 | 13.2 ms |

The fixed weak peer transitioned through disconnected to failed; its full offered command
denominator is retained. Its healthy viewer returned all 309 impairment commands within
100 ms. The adaptive weak peer stayed connected. Its three unmatched command IDs cluster
around the recovery transition (−73, +27 and +127 ms relative to the marker); the mechanism is
unassigned and alignment uncertainty is a few hundred milliseconds. They remain missing in
the raw counts. Long RTTs and missing responses are not hidden by reporting only a median.

With frame admission, the stable last-eight-second weak tail emitted 86.1 kbit/s pre-network
RTP at a roughly 79 kbit/s target. The weak viewer decoded 4.98 fps, displayed 4.82 fps, and
had a 440 ms maximum display gap in that tail (500 ms over the edge-trimmed full weak phase).
The shared encoder also lowered the healthy viewer's frame rate. Recovery remained limited:
after 45 s the target had reached only 133.4 kbit/s and admission remained 5 fps. These results
show a continuity/command improvement in this single run, with a prolonged quality tradeoff.

The same-input bitrate-only adaptive baseline is retained in
`.runtime/adaptive-host-25e5887ce2`. Its weak phase decoded/displayed only 0.037 fps with a
24.357 s maximum display gap. Its stable weak tail emitted 360 kbit/s pre-network RTP at the
64 kbit/s target. Of its 182 eventually echoed weak commands, 168 returned after the impairment
ended; none returned within one second. Its video recovered to 29.9 fps in the first 20 s, but
its recovery command cohort still had no echoes. This does not establish the mechanism of the
command-path stall. The healthy viewer returned 438/450 recovery commands, 434 within 100 ms,
so this arm also contains some loss outside the constrained peer. No arm was discarded or
repeated to replace an unfavorable observation; these single runs need repetitions before
estimating failure probabilities.

Evidence: `.runtime/adaptive-host-01449bfc88`, including per-ID command records, phase markers,
two directional queue counters, encoder diagnostics, and decoder/presentation samples. The
overall analyzer fails the fixed arm's lost-viewer checks; the adaptive feature checks pass.
The initial fixed/frame-admission collection predates the explicit 1.1 s final wait; the command
analyzer reports two healthy fixed-recovery commands as right-censored for its one-second
metric. Weak-path one-second cohorts are complete. All newer captures apply the final wait.

### Bounded recovery comparison

A fresh proportional baseline and a linear-curve candidate (`01e05a1`) used the same two-host
400 kbit/s symmetric, 30 s impairment / 45 s recovery, 10 Hz command workload above. Only the
admission curve changed; RTCP-controlled bitrate targets and limits were unchanged, with no bandwidth probes
or application rate feedback. The candidate linearly maps accepted bitrate from the 64 kbit/s
floor to the 1.2 Mbit/s ceiling onto 5–30 fps admission.

| Run | Recovery display above 5 fps, three consecutive samples | Above 10 fps by 45 s | Last-eight-second displayed fps | Weak commands ≤100 ms / sent | Weak commands missing at 1 s |
| --- | --- | --- | --- | --- | --- |
| Fresh proportional baseline | not reached | no | 4.15 | 34 / 309 | 259 |
| Linear candidate, first run | 7.63 s | no | 7.98 | 181 / 309 | 110 |
| Linear candidate, confirmation | 38.68 s | no | 6.14 | 70 / 309 | 219 |

Three consecutive roughly one-second samples span about two seconds; this check rejects a
single fast interval and is not proof of long-term stability. Recovery intervals must start
after queue removal. The first candidate's full weak-phase display gap still reached 2.132 s
(baseline 2.134 s); recovery maximum gaps were 501 ms and 600 ms respectively. The baseline
remained at 5 fps nominal admission; the first candidate ended at 7–8 fps and a 155–188 kbit/s
target. Neither restored the original 30 fps within the measured recovery window.

Transient deadlines remain a limitation. In the first six seconds of impairment, the baseline
missed the one-second echo deadline for 60/60 commands and the first candidate for 59/60.
After six seconds, including the release handover, those counts were 199/249 and 51/249.
Both runs echoed all 450 recovery commands within 100 ms. Performance varied materially
between baseline runs, so these observations are not a failure-probability estimate.

```sh
ADAPTIVE_FRAMERATE_CURVE=linear ADAPTIVE_MIN_FRAMERATE=5 ADAPTIVE_MIN_BITRATE=64000 \
  ADAPTIVE_DIRECTION=both ADAPTIVE_TREATMENTS=adaptive node tests/video/adaptive-host.mjs
node tests/video/adaptive-recovery-analyze.mjs .runtime/adaptive-host-<run-id>
node tests/video/adaptive-receipt-analyze.mjs .runtime/adaptive-host-<run-id> adaptive
```

Candidate captures add ID-keyed ROS receipt epochs and monotonic timestamps. The callback
accumulates in memory and drains only after measurement; echo data and QoS stay identical.
For the first candidate, all 309 weak commands reached ROS within one second after accounting
for a ±338 ms host-clock alignment bound. Of 110 echo RTTs over one second, at least 100 had
more than one second of delay after ROS receipt. This distinguishes post-ROS response delay
without claiming precise sub-100-ms one-way latency. `adaptive-receipt-analyze.mjs` reports the
clock bounds and causal checks, assuming relative host clocks stay stable through the run;
browser RTT itself uses one monotonic clock and needs no cross-host synchronization.

An additional **unshipped** FPS-only probation experiment (`61b6dacc`, local experimental
branch) was evaluated twice without retuning. Its retention gate was fixed before the runs:
both runs had to display more than 10 fps for three consecutive post-release samples within
45 s, keep the whole impairment display gap at most 3 s with no failed connection, and keep
100 ms / one-second command deadline fractions within the observed linear range (at least
70/309 timely at 100 ms, at most 219/309 missing at one second). Adequate 10 Hz offered load
and complete deadline observation were also required.

| Unshipped experiment | Recovery tail displayed fps | Sustained >10 fps by 45 s | Weak ≤100 ms / sent | Weak missing at 1 s | Whole weak maximum display gap |
| --- | --- | --- | --- | --- | --- |
| Run 1 | 8.48 | no | 288 / 309 | 0 | 267 ms |
| Run 2 | 7.65 | no | 160 / 308 | 132 | 1.867 s |

Both runs failed the FPS gate and passed the other gates. Both returned all impairment
commands eventually and all 450 recovery commands within 100 ms. The first run briefly
exceeded 10 displayed fps, but not for three consecutive samples. Recovery bitrate targets
never decreased; nominal admission decreased once in run 1 and never in run 2. These limited
observations do not establish long-term stability. The experiment is not retained in the
published runtime or normal harness configuration; an exact replay harness bundle and raw
captures are retained with the local experimental worktree. The measured linear option
remains available, with its recovery variability and quality limits above.

One failed setup was retained separately: a read-only SSH clock query hung before any trial
container or measurement. The verified query process was stopped and the same candidate
restarted. Clock reads now have a 15 s deadline and one read-only retry; post-measurement
clock observations are supplemental and cannot change a completed trial's media or commands.
