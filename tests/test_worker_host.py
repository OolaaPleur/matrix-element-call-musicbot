"""The bot with the real CallWorkerHost driving a fake Node worker (fakeproj/).

Run from the project root: <venv python> tests/test_worker_host.py
"""
import asyncio
import os
import sys
import tempfile
from pathlib import Path

WORKTREE = Path(__file__).resolve().parent.parent
FAKEPROJ = Path(__file__).resolve().parent / "fakeproj"
sys.path.insert(0, str(WORKTREE))
TMP = Path(tempfile.mkdtemp(prefix="mr-host-"))
(TMP / "audio").mkdir()
cfg = TMP / "config.toml"
cfg.write_text(
    f'''
[paths]
audio_dir = "{TMP / 'audio'}"
[audio]
auto_advance_buffer = 0.5
stream_first_idle = false
[worker]
e2ee = "false"
skip_cooldown_seconds = 0.0
heartbeat_interval_seconds = 1.0
max_calls = 3
leave_when_alone_seconds = 1
''',
    encoding="utf-8",
)
os.environ["CONFIG_FILE"] = str(cfg)
MARKER = TMP / "crashed"
os.environ["FAKE_MARKER"] = str(MARKER)
os.environ["FAKE_FAIL_JOIN"] = "!c:x"
PARTS = TMP / "participants"
PARTS.mkdir()
os.environ["FAKE_PARTICIPANTS_DIR"] = str(PARTS)
IGNORE_STOP = TMP / "ignore-stop"
os.environ["FAKE_IGNORE_STOP_FILE"] = str(IGNORE_STOP)

import logging  # noqa: E402
logging.basicConfig(level=logging.INFO, format="%(asctime)s %(name)s %(message)s")
import config as config_module  # noqa: E402

config_module.load_credentials = lambda: {
    "homeserver": "https://example.invalid", "user_id": "@musicbot:example.invalid", "access_token": "x",
}
import bot as bot_module  # noqa: E402
import call_worker_process as cwp  # noqa: E402

PASS, FAIL = [], []


def check(name, cond, detail=""):
    (PASS if cond else FAIL).append(name)
    print(("ok   " if cond else "FAIL ") + name + (f"  [{detail}]" if detail and not cond else ""))


class Room:
    def __init__(self, room_id):
        self.room_id = room_id
        self.display_name = room_id


async def main():
    config = config_module.Config()
    b = bot_module.IntegratedBot(config)
    host = cwp.CallWorkerHost(FAKEPROJ, max_restart_attempts=3, heartbeat_interval=1.0, env_overrides=b._worker_env)
    b._worker_host = host
    sent = []

    async def fake_send(room_id, text, *, html_body=None):
        sent.append((room_id, text))

    b._send_message_now = fake_send

    async def fake_download(query):
        f = TMP / "audio" / f"{query}.opus"
        f.write_bytes(b"x")
        return True, {"file": str(f), "title": query, "duration": float(query.split("_")[-1]) / 10,
                      "source_url": f"https://example.invalid/{query}", "non_cacheable": False}

    b.library.download_audio = fake_download
    b._start_message_dispatcher()

    A, B, C = Room("!a:x"), Room("!b:x"), Room("!c:x")

    async def cmd(room, text, wait=0.1):
        await b.handle_command(room, f"!m {text}")
        await asyncio.sleep(wait)
        await b._message_queue.join()

    def msgs(room):
        return [t for r, t in sent if r == room.room_id]

    # 1. two calls, one process
    await cmd(A, "play a1_30")
    pid1 = host._process.pid if host._process else None
    await cmd(B, "play b1_30")
    pa, pb = b._players[A.room_id], b._players[B.room_id]
    check("A and B in call", pa.in_call and pb.in_call, (pa.worker.state, pb.worker.state))
    check("one worker process for both", host._process is not None and host._process.pid == pid1)
    check("both playing", pa.worker.state == "playing" and pb.worker.state == "playing", (pa.worker.state, pb.worker.state))

    # 2. per-room events: A's track ends, A advances, B untouched
    await cmd(A, "play a2_30")
    await asyncio.sleep(3.3)
    check("A advanced on its own play_ended", pa.tracks.current and pa.tracks.current["title"] == "a2_30", pa.tracks.current)
    check("B still on b1 or done", pb.tracks.current is None or pb.tracks.current["title"] == "b1_30")

    # 3. join failure in C doesn't disturb the others
    await cmd(C, "join", wait=0.5)
    check("C join failed with a message", any("nope" in t for t in msgs(C)), msgs(C))
    check("C not counted as a call", not b._players.get(C.room_id) or not b._players[C.room_id].wants_call)
    check("process still up for A", host.process_running and pa.in_call)

    # 3b. B's worker ignores stop twice: B alone is recovered (leave + join), A untouched
    await cmd(B, "play b3_80")
    await asyncio.sleep(0.3)
    a_state_before = pa.worker.state
    IGNORE_STOP.write_text(B.room_id)
    t1 = await pb.worker.stop_playback(wait_for_terminal=True, timeout=0.5)
    t2 = await pb.worker.stop_playback(wait_for_terminal=True, timeout=0.5)
    IGNORE_STOP.unlink()
    await asyncio.sleep(0.3)
    await b._message_queue.join()
    check("stop timeouts reported", t1 is False and t2 is False, (t1, t2))
    check("B recovered and back in call", pb.in_call and pb.worker.state in ("joined", "playing"), pb.worker.state)
    check("B told about recovery", any("recover" in t.lower() for t in msgs(B)), msgs(B)[-3:])
    check("A untouched by B's recovery", pa.in_call and pa.worker.state == a_state_before, (a_state_before, pa.worker.state))
    check("same process after recovery", host._process is not None and host._process.pid == pid1)

    # 4. crash during play: restart, both rooms rejoined and resynced
    await cmd(B, "play b2_50")
    await cmd(A, "play a3_50")
    os.environ["FAKE_CRASH_AFTER_PLAYS"] = "1"  # read at spawn: affects the next process only
    # Force a crash now by killing the process (the env above only matters for respawns).
    os.environ.pop("FAKE_CRASH_AFTER_PLAYS")
    MARKER.write_text("x")
    host._process.kill()
    for _ in range(80):
        await asyncio.sleep(0.1)
        if pa.in_call and pb.in_call and host._process and host._process.pid != pid1:
            break
    await asyncio.sleep(0.5)
    await b._message_queue.join()
    check("process restarted", host._process is not None and host._process.pid != pid1)
    check("A and B back in the call", pa.in_call and pb.in_call, (pa.worker.state, pb.worker.state))
    check("both rooms told", any("reconnected" in t.lower() for t in msgs(A)) and any("reconnected" in t.lower() for t in msgs(B)),
          (msgs(A)[-3:], msgs(B)[-3:]))
    check("A plays again after restart", pa.worker.state == "playing", pa.worker.state)

    # 5. leave A: B stays, process stays; leave B: process stops
    await cmd(A, "stop")
    await cmd(A, "leave", wait=0.3)
    check("A left, B still in", not pa.wants_call and pb.in_call and host.process_running)
    await cmd(B, "stop")
    await cmd(B, "leave", wait=0.5)
    check("last leave stops the process", not host.process_running)

    # 5b. leave when alone: B empty -> left after ~1 s, queue kept; someone back in time -> stays
    await cmd(B, "join", wait=0.5)
    await cmd(B, "play b4_200", wait=0.5)
    await cmd(A, "join", wait=0.5)
    check("A and B in call again", pa.in_call and pb.in_call, (pa.worker.state, pb.worker.state))
    (PARTS / A.room_id).write_text("0")
    await asyncio.sleep(0.5)
    (PARTS / A.room_id).write_text("2")  # someone came back before the timeout
    (PARTS / B.room_id).write_text("0")
    await asyncio.sleep(2.0)
    await b._message_queue.join()
    check("A stays: someone came back in time", pa.in_call, pa.worker.state)
    check("B left when alone", not pb.wants_call, pb.worker.state)
    check("B told why", any("nobody else" in t for t in msgs(B)), msgs(B)[-2:])
    check("B queue kept", pb.tracks.current is not None and pb.tracks.current["title"] == "b4_200", pb.tracks.current)
    check("process stays for A", host.process_running)
    (PARTS / B.room_id).write_text("1")
    await cmd(B, "join", wait=0.8)
    check("B join resumes the kept track", pb.in_call and pb.worker.state == "playing", pb.worker.state)
    await cmd(B, "stop")
    await cmd(B, "leave", wait=0.3)
    await cmd(A, "leave", wait=0.5)
    (PARTS / A.room_id).unlink()
    (PARTS / B.room_id).unlink()

    # 6. join again starts a new process; shutdown stops it
    await cmd(A, "join", wait=0.5)
    check("rejoin starts the process again", host.process_running and pa.in_call)
    await host.shutdown()
    check("shutdown stops the process", not host.process_running and not pa.in_call)

    await b._stop_message_dispatcher()
    print(f"\n{len(PASS)} passed, {len(FAIL)} failed")
    return 1 if FAIL else 0


sys.exit(asyncio.run(asyncio.wait_for(main(), 60)))
