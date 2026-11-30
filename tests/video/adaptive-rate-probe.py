"""Compare a static target with a live target update using the production encoder and identical RGB input."""
import importlib.util
import json
from pathlib import Path
import time
from types import SimpleNamespace

spec = importlib.util.spec_from_file_location('production_worker', '/opt/bridge/worker/media_worker.py')
worker = importlib.util.module_from_spec(spec)
spec.loader.exec_module(worker)
worker.Gst.init(None)
raw = Path('/run/adaptive/source.rgb').read_bytes()
width, height, fps = 640, 480, 30
frame_size = width * height * 3
assert len(raw) % frame_size == 0
results = []
cases = [('static64', 64000, 1), ('runtime64', 1200000, 1),
         ('static64_10fps', 64000, 3), ('static64_5fps', 64000, 6)]
for name, initial, stride in cases:
    settings = {
        'input': {'encoding': 'rgb8', 'width': width, 'height': height, 'framerate': fps},
        'encoder': {'backend': 'l4t_v4l2', 'bitrate': initial, 'min_bitrate': 64000,
                    'keyframe_interval': fps, 'profile': 'constrained_baseline'},
    }
    packets = []
    encoder = worker.Encoder(settings, packets.append)
    encoder.start()
    started = time.monotonic()
    first_bytes = first_time = None
    try:
        for index in range(fps * 12):
            if index == fps * 2 and name == 'runtime64':
                encoder.set_bitrate(64000)
            if index == fps * 4:
                first_bytes, first_time = encoder.rtp_bytes, time.monotonic()
                first_packets = encoder.packets
            offset = index % (len(raw) // frame_size) * frame_size
            image = SimpleNamespace(encoding='rgb8', width=width, height=height, is_bigendian=0,
                                    step=width * 3, data=raw[offset:offset + frame_size])
            if index % stride == 0:
                assert encoder.push(image)
            next_frame = started + (index + 1) / fps
            while time.monotonic() < next_frame:
                worker.GLib.MainContext.default().iteration(False)
                time.sleep(min(0.001, max(0, next_frame - time.monotonic())))
            if encoder.failure:
                raise RuntimeError(encoder.failure)
        elapsed = time.monotonic() - first_time
        properties = {}
        for key in ['bitrate', 'peak-bitrate', 'control-rate', 'ratecontrol-enable', 'vbv-size',
                    'qp-range', 'iframeinterval', 'idrinterval']:
            if encoder.element.find_property(key):
                value = encoder.element.get_property(key)
                properties[key] = value if isinstance(value, (str, int, bool, float)) else str(value)
        results.append({'case': name, 'inputFramesPerSecond': fps / stride, 'measurementSeconds': elapsed,
                        'measuredRtpBytes': encoder.rtp_bytes - first_bytes,
                        'measuredRtpPackets': encoder.packets - first_packets,
                        'actualRtpBps': (encoder.rtp_bytes - first_bytes) * 8 / elapsed,
                        'framesPushed': encoder.frames_in, 'framesDropped': encoder.frames_dropped,
                        'properties': properties, 'keyframeRequests': 0})
    finally:
        encoder.stop()
worker.CONTROL.write(json.dumps({'probe': 'same raw input, 4s warmup + 8s measurement, no network or PLI',
                                'results': results}) + '\n')
worker.CONTROL.flush()
