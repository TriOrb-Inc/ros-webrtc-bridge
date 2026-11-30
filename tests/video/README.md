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
container's receive path during the middle phase. The viewer sends only `hello` and `video.subscribe`
over the required session channels. Receiver Reports and REMB travel through native RTCP.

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
| `ADAPTIVE_WARMUP_MS` | `5000` | Warmup before the clean phase |
| `ADAPTIVE_CLEAN_MS`, `ADAPTIVE_WEAK_MS`, `ADAPTIVE_RECOVERY_MS` | `12000`, `20000`, `20000` | Phase durations |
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
64 kbit/s; their peak-bitrate properties were 64 kbit/s and 1.2 Mbit/s respectively. Excess output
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
