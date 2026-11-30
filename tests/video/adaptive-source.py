"""Replay detailed RGB frames through a real, localhost-scoped ROS 2 Image publisher."""
import os
import json
import signal
import time
from pathlib import Path
import rclpy
from rclpy.node import Node
from rclpy.qos import QoSProfile, ReliabilityPolicy
from sensor_msgs.msg import Image
from std_msgs.msg import String

rclpy.init()
node = Node('adaptive_image_source')
width, height, fps = (int(os.environ.get(name, default)) for name, default in
                      [('ADAPTIVE_WIDTH', '640'), ('ADAPTIVE_HEIGHT', '480'), ('ADAPTIVE_FPS', '30')])
frames = Path('/run/adaptive/source.rgb').read_bytes()
frame_size = width * height * 3
if not frames or len(frames) % frame_size:
    raise ValueError('Invalid RGB recording size')
publisher = node.create_publisher(Image, '/adaptive/image_raw',
                                 QoSProfile(depth=1, reliability=ReliabilityPolicy.BEST_EFFORT))
index = 0
ack_publisher = node.create_publisher(String, '/adaptive/ack', 100)
receipts = []
Path('/tmp/adaptive-source.pid').write_text(str(os.getpid()))
def drain_receipts(*_):
    temporary = Path('/tmp/adaptive-ros-receipts.tmp')
    temporary.write_text(json.dumps(receipts))
    temporary.replace('/tmp/adaptive-ros-receipts.json')


signal.signal(signal.SIGUSR1, drain_receipts)


def echo(message):
    receipts.append({'id': message.data, 'receivedEpochMs': time.time_ns() / 1000000,
                     'receivedMonoNs': time.monotonic_ns()})
    ack_publisher.publish(message)


command_subscription = node.create_subscription(String, '/adaptive/command',
    echo, 100)

def publish():
    global index
    offset = index % (len(frames) // frame_size) * frame_size
    message = Image()
    message.header.stamp = node.get_clock().now().to_msg()
    message.header.frame_id = str(index)
    message.width, message.height = width, height
    message.encoding, message.step = 'rgb8', width * 3
    message.data = frames[offset:offset + frame_size]
    publisher.publish(message)
    index += 1

node.create_timer(1 / fps, publish)
try:
    rclpy.spin(node)
except KeyboardInterrupt:
    pass
finally:
    node.destroy_node()
    rclpy.try_shutdown()
