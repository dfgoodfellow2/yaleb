#!/usr/bin/env python3
"""Drive a CLI on a real PTY, replying to prompts as they appear.

Reads a JSON config from stdin:
  {"argv": [...], "cwd": "...", "env": {...},
   "expect": [{"prompt": "substring", "reply": "line"}], "timeout": 30}

Writes a JSON report to stdout:
  {"output": "...", "status": <int>, "timed_out": <bool>, "sent": [...]}

Used by the init secrets PTY tests to exercise real readline prompts and
`belay secrets init`'s /dev/tty passphrase prompt. ANSI escapes are stripped
from the captured output so assertions can match plain text.
"""

import json
import os
import pty
import re
import select
import sys
import time

ANSI = re.compile(r"\x1b\[[0-9;?]*[A-Za-z]")


def strip_ansi(data):
    return ANSI.sub("", data.decode("utf-8", "replace"))


def main():
    cfg = json.loads(sys.stdin.read())
    argv = cfg["argv"]
    cwd = cfg.get("cwd")
    env = dict(os.environ)
    env.update(cfg.get("env", {}))
    expect = cfg.get("expect", [])
    timeout = float(cfg.get("timeout", 30))
    deadline = time.monotonic() + timeout

    pid, fd = pty.fork()
    if pid == 0:
        try:
            if cwd:
                os.chdir(cwd)
            os.execvpe(argv[0], argv, env)
        except Exception as exc:
            sys.stderr.write("pty child exec failed: %s\n" % exc)
        os._exit(127)

    chunks = []
    sent = [False] * len(expect)
    status = None
    timed_out = False
    try:
        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                timed_out = True
                os.kill(pid, 9)
                break
            readable, _, _ = select.select([fd], [], [], min(0.1, remaining))
            if not readable:
                wpid, st = os.waitpid(pid, os.WNOHANG)
                if wpid == pid:
                    status = os.waitstatus_to_exitcode(st)
                    break
                continue
            try:
                data = os.read(fd, 4096)
            except OSError:
                break
            if not data:
                break
            chunks.append(data)
            out = strip_ansi(b"".join(chunks))
            for i, step in enumerate(expect):
                if not sent[i] and step["prompt"] in out:
                    os.write(fd, (step["reply"] + "\n").encode("utf-8"))
                    sent[i] = True

        # Drain any output still buffered after the final prompt reply.
        while True:
            readable, _, _ = select.select([fd], [], [], 0.05)
            if not readable:
                break
            try:
                data = os.read(fd, 4096)
            except OSError:
                break
            if not data:
                break
            chunks.append(data)

        if status is None:
            _, st = os.waitpid(pid, 0)
            status = os.waitstatus_to_exitcode(st)
    finally:
        os.close(fd)

    print(
        json.dumps(
            {
                "output": strip_ansi(b"".join(chunks)),
                "status": status,
                "timed_out": timed_out,
                "sent": [step["prompt"] for i, step in enumerate(expect) if sent[i]],
            }
        )
    )


if __name__ == "__main__":
    main()
