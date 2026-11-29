"""One bounded JSON-RPC stdio connection to a locally owned provider process."""

from collections import deque
from contextlib import contextmanager
import json
import os
import select
import subprocess
import time

from .store import Hold


class Connection:
    def __init__(self, process, timeout, *, jsonrpc):
        self.process = process
        self.deadline = time.monotonic() + timeout
        self.version = {"jsonrpc": "2.0"} if jsonrpc else {}
        self.buffer = b""
        self.notifications = deque()
        self.request_id = 0

    def receive(self):
        while b"\n" not in self.buffer:
            remaining = self.deadline - time.monotonic()
            if remaining <= 0 or not select.select([self.process.stdout], [], [], remaining)[0]:
                raise TimeoutError("Provider protocol timed out")
            chunk = os.read(self.process.stdout.fileno(), 65536)
            if not chunk or len(self.buffer) + len(chunk) > 2_000_000:
                raise Hold("Incomplete or oversized provider protocol response")
            self.buffer += chunk
        line, self.buffer = self.buffer.split(b"\n", 1)
        message = json.loads(line)
        if not isinstance(message, dict):
            raise Hold("Invalid provider protocol message")
        return message

    def send(self, message):
        self.process.stdin.write((json.dumps(self.version | message) + "\n").encode())
        self.process.stdin.flush()

    def notify(self, method):
        self.send({"method": method})

    def call(self, method, params=None):
        self.request_id += 1
        message = {"method": method, "id": self.request_id}
        if params is not None:
            message["params"] = params
        self.send(message)
        while True:
            response = self.receive()
            if response.get("id") == self.request_id and "method" not in response:
                result = response.get("result")
                if not isinstance(result, dict):
                    raise Hold("Provider refused the protocol request")
                return result
            if "id" not in response and "method" in response:
                if len(self.notifications) >= 128:
                    raise Hold("Provider sent too many messages before acknowledgement")
                self.notifications.append(response)

    def next_notification(self):
        if self.notifications:
            return self.notifications.popleft()
        return self.receive()


@contextmanager
def connect(command, cwd, env, timeout, *, jsonrpc=False):
    with subprocess.Popen(command, cwd=cwd, env=env, stdin=subprocess.PIPE,
                          stdout=subprocess.PIPE, stderr=subprocess.DEVNULL) as process:
        try:
            yield Connection(process, timeout, jsonrpc=jsonrpc)
        finally:
            # Reap the dedicated process before admitting any replacement executor.
            process.kill()
