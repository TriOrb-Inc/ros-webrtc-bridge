"""Exercise raw row alignment and the actual OpenH264 pipeline with GStreamer installed."""
import importlib.util
import os
from pathlib import Path
import random
import time
from types import SimpleNamespace
import unittest
from unittest.mock import patch

# The worker reserves stdout for its private protocol. Restore it for the test runner.
stdout_fd = os.dup(1)
spec = importlib.util.spec_from_file_location(
    'media_worker', Path(__file__).resolve().parents[2] / 'worker/media_worker.py')
worker = importlib.util.module_from_spec(spec)
try:
    spec.loader.exec_module(worker)
finally:
    os.dup2(stdout_fd, 1)
    os.close(stdout_fd)
worker.Gst.init(None)


def track(width=591, height=480):
    """Return the deployment's packed BGR input and even H.264 output contract."""
    return {
        'input': {'encoding': 'bgr8', 'width': width, 'height': height, 'framerate': 15},
        'output': {'width': (width + 1) & ~1, 'height': (height + 1) & ~1},
        'encoder': {'backend': 'openh264', 'bitrate': 1000000,
                    'keyframe_interval': 15, 'profile': 'constrained_baseline'},
    }


class Source:
    """Capture the appsrc buffer without starting the pipeline."""
    data = None

    def get_property(self, name):
        return 1 if name == 'max-buffers' else 0

    def emit(self, _signal, buffer):
        self.data = buffer.extract_dup(0, buffer.get_size())
        return worker.Gst.FlowReturn.OK


class MediaWorkerTest(unittest.TestCase):
    def test_packed_and_padded_ros_rows_match_gstreamer_stride(self):
        encoder = worker.Encoder(track(3, 2), lambda _packet: None)
        source = Source()
        encoder.source = source
        rows = [bytes(range(9)), bytes(range(9, 18))]
        expected = b''.join(row + bytes(3) for row in rows)
        try:
            for step in (9, 11, 12):
                with self.subTest(step=step):
                    # The source padding is not image content; preserve valid existing GST padding.
                    padding = bytes(step - 9)
                    message = SimpleNamespace(encoding='bgr8', width=3, height=2,
                                              is_bigendian=0, step=step,
                                              data=b''.join(row + padding for row in rows))
                    self.assertTrue(encoder.push(message))
                    self.assertEqual(source.data, expected)
        finally:
            encoder.stop()

    def test_overlay_geometry_produces_h264_parameter_set(self):
        result = worker.probe(track())
        self.assertEqual(result['profile_idc'], 66)
        self.assertLessEqual(result['level_idc'], 31)

    def test_frame_admission_scales_and_returns_to_full_rate(self):
        spec = track(4, 2)
        spec['input']['framerate'] = 30
        spec['encoder'].update(min_bitrate=64000, min_framerate=5)
        encoder = worker.Encoder(spec, lambda _packet: None)
        encoder.source = Source()
        message = SimpleNamespace(encoding='bgr8', width=4, height=2,
                                  is_bigendian=0, step=12, data=bytes(24))

        def feed_window(start_us):
            accepted = []
            for index in range(30):
                instant = start_us + index * 1_000_000 // 30
                with patch.object(worker.GLib, 'get_monotonic_time', return_value=instant):
                    if encoder.push(message):
                        accepted.append(instant)
            return accepted

        try:
            encoder.set_bitrate(550000)
            self.assertEqual(encoder.target_framerate, 17)
            normal = feed_window(0)
            self.assertEqual(len(normal), 17)
            self.assertEqual(normal[0], 0)
            self.assertEqual(encoder.frames_throttled, 13)
            encoder.set_bitrate(64000)
            self.assertEqual(encoder.target_framerate, 5)
            limited = feed_window(1_000_000)
            self.assertEqual(len(limited), 5)
            self.assertEqual(limited[0], 1_000_000)
            self.assertEqual(encoder.frames_throttled, 38)
            self.assertEqual(encoder.frames_invalid, 0)
            self.assertEqual(encoder.frames_dropped, 0)
            encoder.set_bitrate(1000000)
            self.assertEqual(encoder.target_framerate, 30)
            full = feed_window(2_000_000)
            self.assertEqual(len(full), 30)
            self.assertEqual(full[0], 2_000_000)
            self.assertEqual(encoder.frames_in, 90)
            self.assertEqual(encoder.frames_throttled, 38)
        finally:
            encoder.stop()

    def test_linear_frame_curve_responds_to_recovery_below_proportional_threshold(self):
        spec = track(4, 2)
        spec['input']['framerate'] = 30
        spec['encoder'].update(bitrate=1200000, min_bitrate=64000, min_framerate=5,
                               framerate_curve='linear')
        encoder = worker.Encoder(spec, lambda _packet: None)
        try:
            for bitrate, expected in [(64000, 5), (64001, 6), (136412, 7),
                                      (200000, 8), (264000, 10), (1200000, 30)]:
                with self.subTest(bitrate=bitrate):
                    encoder.set_bitrate(bitrate)
                    self.assertEqual(encoder.target_framerate, expected)
        finally:
            encoder.stop()

    def test_initial_bitrate_sets_encoder_and_frame_rate_before_first_image(self):
        spec = track(4, 2)
        spec['input']['framerate'] = 30
        spec['encoder'].update(bitrate=1200000, initial_bitrate=64000, min_bitrate=64000,
                               min_framerate=5, framerate_curve='linear')
        encoder = worker.Encoder(spec, lambda _packet: None)
        try:
            self.assertEqual(encoder.element.get_property('bitrate'), 64000)
            self.assertEqual(encoder.target_framerate, 5)
            encoder.set_bitrate(1200000)
            self.assertEqual(encoder.element.get_property('bitrate'), 1200000)
            self.assertEqual(encoder.target_framerate, 30)
        finally:
            encoder.stop()

    def test_initial_bitrate_rejects_invalid_worker_settings(self):
        for settings in ({'initial_bitrate': 64000},
                         {'initial_bitrate': 63999, 'min_bitrate': 64000},
                         {'initial_bitrate': 1000001, 'min_bitrate': 64000},
                         {'initial_bitrate': True, 'min_bitrate': 64000}):
            with self.subTest(settings=settings):
                spec = track(4, 2)
                spec['encoder'].update(settings)
                with self.assertRaisesRegex(RuntimeError, 'initial bitrate requires'):
                    worker.Encoder(spec, lambda _packet: None)

    def test_frame_admission_rejects_invalid_worker_settings(self):
        for settings in ({'min_framerate': 5}, {'min_framerate': True, 'min_bitrate': 64000},
                         {'min_framerate': 15, 'min_bitrate': 64000},
                         {'framerate_curve': 'linear', 'min_bitrate': 64000},
                         {'framerate_curve': 'unknown', 'min_bitrate': 64000, 'min_framerate': 5},
                         {'framerate_curve': 'linear', 'min_bitrate': 1000000, 'min_framerate': 5}):
            with self.subTest(settings=settings):
                spec = track(4, 2)
                spec['encoder'].update(settings)
                with self.assertRaisesRegex(RuntimeError, 'adaptive framerate requires|framerate_curve requires|adaptive bitrate bounds'):
                    worker.Encoder(spec, lambda _packet: None)

    def test_openh264_changes_rate_without_interrupting_rtp(self):
        """Measure the RTP output before and after a live target change on detailed frames."""
        width, height = 320, 240
        spec = track(width, height)
        spec['encoder']['min_bitrate'] = 150000
        packets = []
        encoder = worker.Encoder(spec, packets.append)
        noise = random.Random(825)
        texture = [noise.randbytes((width + 32) * 3) for _ in range(height)]
        message = SimpleNamespace(encoding='bgr8', width=width, height=height,
                                  is_bigendian=0, step=width * 3, data=None)

        def measure():
            """Feed 60 changing frames and return the sizes of RTP packets in the last 30."""
            for i in range(60):
                shift = (i % 32) * 3
                message.data = b''.join(row[shift:shift + message.step] for row in texture)
                self.assertTrue(encoder.push(message))
                time.sleep(1 / 15)
                if i == 29:
                    start = len(packets)
            tail = packets[start:]
            self.assertGreaterEqual(sum(1 for packet in tail if packet[1] & 0x80), 25)
            return sum(map(len, tail))

        try:
            encoder.start()
            with self.assertRaisesRegex(RuntimeError, 'outside the configured bounds'):
                encoder.set_bitrate(149999)
            print('Measuring OpenH264 RTP at 1000000 bps (4 seconds)', flush=True)
            before = measure()
            prior_sequence = int.from_bytes(packets[-1][2:4], 'big')
            start = len(packets)
            encoder.set_bitrate(150000)
            self.assertEqual(encoder.bitrate, 150000)
            print(f'First interval: {before} RTP bytes. Measuring at 150000 bps (4 seconds)', flush=True)
            after = measure()
            print(f'Second interval: {after} RTP bytes', flush=True)
            self.assertEqual(int.from_bytes(packets[start][2:4], 'big'), (prior_sequence + 1) & 0xffff)
            self.assertLess(after, before / 2, (before, after))
        finally:
            encoder.stop()


if __name__ == '__main__':
    unittest.main()
