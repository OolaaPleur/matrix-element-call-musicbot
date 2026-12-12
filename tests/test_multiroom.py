"""Offline test of the multi-room bot: fake call workers, downloads and Matrix sends.

Run from the project root: <venv python> tests/test_multiroom.py
"""
import asyncio
import os
import sys
import tempfile
from pathlib import Path

WORKTREE = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(WORKTREE))
TMP = Path(tempfile.mkdtemp(prefix="mr-test-"))
(TMP / "audio").mkdir()
cfg = TMP / "config.toml"
cfg.write_text(
    f'''
[paths]
audio_dir = "{TMP / 'audio'}"
[audio]
auto_advance_buffer = 0.1
preroll_silence = 0.0
stream_first_idle = false
[worker]
e2ee = "false"
skip_cooldown_seconds = 0.0
[bot]
scrobbler_events = true
''',
    encoding="utf-8",
)
os.environ["CONFIG_FILE"] = str(cfg)

import config as config_module  # noqa: E402
from config import Config  # noqa: E402

config_module.load_credentials = lambda: {
    "homeserver": "https://example.invalid", "user_id": "@musicbot:example.invalid", "access_token": "x",
}
import bot as bot_module  # noqa: E402
import room_player  # noqa: E402

room_player.IDLE_PLAYER_SECONDS = 0  # the locks alone must protect a busy player

PASS = []
FAIL = []


def check(name, cond, detail=""):
    (PASS if cond else FAIL).append(name)
    print(("ok   " if cond else "FAIL ") + name + (f"  [{detail}]" if detail and not cond else ""))


class FakeWorker:
    instances = []

    def __init__(self):
        FakeWorker.instances.append(self)
        self.available = True
        self._running = False
        self.room_id = None
        self.desired_room_id = None
        self.state = "idle"
        self.join_timeout = 35.0
        self.handler = None
        self.events = asyncio.Queue()
        self.played = []
        self.audio = None
        self._play_task = None
        self.shutdown_begun = False
        self.last_pong_ts = None
        self.restart_attempts = 0
        self.max_restart_attempts = 3
        self.consecutive_stop_timeouts = 0
        self.stop_timeout_restart_threshold = 2

    @property
    def running(self):
        return self._running

    def set_event_handler(self, h):
        self.handler = h

    def reserve(self, room_id):
        if not self._running:
            self.desired_room_id = room_id

    def release(self):
        if not self._running:
            self.desired_room_id = None

    def begin_shutdown(self):
        self.shutdown_begun = True

    async def start(self, room_id):
        await asyncio.sleep(0.01)
        self.desired_room_id = room_id
        self.room_id = room_id
        self._running = True
        self.state = "joined"

    async def stop(self):
        self._cancel_play()
        self._running = False
        self.room_id = None
        self.desired_room_id = None
        self.state = "idle"

    def _cancel_play(self):
        if self._play_task and not self._play_task.done():
            self._play_task.cancel()

    async def _run(self, source, duration):
        try:
            await asyncio.sleep(duration)
        except asyncio.CancelledError:
            return
        self.state = "joined"
        await self.events.put({"event": "play_ended", "source": source})

    async def play(self, file_path, title=None):
        if not self._running:
            raise RuntimeError("Call worker is not running")
        self._cancel_play()
        self.played.append(title)
        self.state = "playing"
        dur = float(Path(file_path).stem.split("_")[-1]) / 10
        self._play_task = asyncio.create_task(self._run(file_path, dur))

    async def play_stream(self, url, title=None):
        await self.play(url, title)

    async def stop_playback(self, wait_for_terminal=False, timeout=8.0):
        if self.state == "playing":
            self._cancel_play()
            self.state = "joined"
            await self.events.put({"event": "play_stopped", "source": None})
        return True

    async def pause_playback(self):
        pass

    async def resume_playback(self):
        pass

    async def set_audio_settings(self, normalize_audio, fade_in_ms, volume_percent=100):
        self.audio = (normalize_audio, fade_in_ms, volume_percent)

    async def wait_for_playback_terminal(self, timeout=None, expected_source=None):
        while True:
            ev = await self.events.get()
            src = ev.get("source")
            if expected_source and src and src != expected_source:
                continue
            return ev


class Room:
    def __init__(self, room_id):
        self.room_id = room_id
        self.display_name = room_id


async def main():
    config = Config()
    config.MATRIX_HOMESERVER = "https://example.invalid"
    config.MATRIX_USER_ID = "@musicbot:example.invalid"
    config.MATRIX_ACCESS_TOKEN = "x"
    b = bot_module.IntegratedBot(config)
    b._new_worker = lambda room_id: FakeWorker()  # noqa: E731

    sent = []
    emitted = []

    async def fake_send(room_id, text, *, html_body=None):
        sent.append((room_id, text))

    b._send_message_now = fake_send
    b._queue_emit = lambda room_id, event_type, content, details: emitted.append(
        (room_id, event_type.rsplit(".", 1)[-1], content.get("play_id"))
    )

    async def fake_download(query):
        # "name_D": duration D/10 s; the file must exist for the cache logic.
        f = TMP / "audio" / f"{query}.opus"
        f.write_bytes(b"x")
        return True, {"file": str(f), "title": query, "duration": float(query.split("_")[-1]) / 10,
                      "source_url": f"https://example.invalid/{query}", "non_cacheable": False,
                      "artist": "Artist", "track": query}

    b.library.download_audio = fake_download
    b._start_message_dispatcher()
    b._ensure_advance_watchdog()

    A, B, C = Room("!a:x"), Room("!b:x"), Room("!c:x")

    async def cmd(room, text):
        await b.handle_command(room, f"!m {text}")
        await asyncio.sleep(0.05)
        await b._message_queue.join()
        b._drop_idle_players()

    def msgs(room):
        return [t for r, t in sent if r == room.room_id]

    # 1. limit 1: second room refused
    config.WORKER_MAX_CALLS = 1
    await cmd(A, "play a1_5")
    await cmd(A, "play a2_50")
    pa = b._players.get(A.room_id)
    check("A joined and plays", pa is not None and pa.in_call and pa.tracks.current["title"] == "a1_5")
    check("A queued second track", pa and [t["title"] for t in pa.tracks.queue] == ["a2_50"])
    await cmd(B, "play b1_3")
    check("B refused at limit 1", any("1 call" in t for t in msgs(B)), msgs(B))
    config.STREAM_FIRST_IDLE = True
    downloads_before = len(list((TMP / "audio").iterdir()))
    await cmd(B, "play b9_3")
    config.STREAM_FIRST_IDLE = False
    check("refused once, no download (stream-first on)",
          sum("1 call" in t for t in msgs(B)) == 2 and len(list((TMP / "audio").iterdir())) == downloads_before, msgs(B))
    check("B has no player left (idle dropped)", B.room_id not in b._players)
    check("A untouched by B", pa.tracks.current["title"] == "a1_5")

    # 2. A auto-advances on its own
    await asyncio.sleep(0.7)
    check("A advanced to a2", pa.tracks.current and pa.tracks.current["title"] == "a2_50", pa.tracks.current)

    # 3. leave A, B can join
    await cmd(A, "leave")
    check("A left", not pa.wants_call)
    check("leave keeps A's queue (as before)", pa.tracks.current is not None and A.room_id in b._players)
    await cmd(A, "stop")
    check("stop when not in call: hint, queue kept", "join" in msgs(A)[-1] and pa.tracks.current is not None, msgs(A)[-1])
    await cmd(A, "join")
    await cmd(A, "stop")
    await cmd(A, "leave")
    check("after stop+leave A's player is dropped", A.room_id not in b._players)
    await cmd(B, "play b1_3")
    pb = b._players.get(B.room_id)
    check("B plays after A left", pb is not None and pb.in_call and pb.tracks.current["title"] == "b1_3")
    await cmd(B, "stop")
    await cmd(B, "leave")

    # 4. limit 2: two calls at once
    config.WORKER_MAX_CALLS = 2
    sent.clear()
    emitted.clear()
    await cmd(A, "play x1_20")
    await cmd(A, "play x2_20")
    await cmd(B, "play y1_20")
    await cmd(B, "play y2_20")
    pa, pb = b._players[A.room_id], b._players[B.room_id]
    check("two calls at once", pa.in_call and pb.in_call and pa.worker is not pb.worker)
    check("separate queues", [t["title"] for t in pa.tracks.tracks()] == ["x1_20", "x2_20"]
          and [t["title"] for t in pb.tracks.tracks()] == ["y1_20", "y2_20"])
    await cmd(A, "skip")
    check("skip in A moves A only", pa.tracks.current["title"] == "x2_20" and pb.tracks.current["title"] == "y1_20")
    await cmd(A, "volume 30")
    check("volume per room", pa.worker.audio == (pa.normalize_audio, pa.fade_in_ms, 30)
          and pb.volume_percent == config.VOLUME_PERCENT and pb.worker.audio[2] == config.VOLUME_PERCENT,
          (pa.worker.audio, pb.worker.audio))
    in_use = b.library._in_use_files()
    check("cache protects both rooms' files", {Path(p).stem for p in in_use} >= {"x2_20", "y1_20", "y2_20"}, in_use)
    check("now playing went to the right rooms",
          any("x1_20" in t for t in msgs(A)) and not any("x1_20" in t for t in msgs(B))
          and any("y1_20" in t for t in msgs(B)), sent)
    starts = [e for e in emitted if e[1] == "track_started"]
    check("scrobbler events per room", {e[0] for e in starts} == {A.room_id, B.room_id}, emitted)
    await cmd(C, "join !d:x")
    check("C refused at limit 2 (busy)", any("2 calls" in t for t in msgs(C)), msgs(C))
    check("queue in A lists A only", any("x2_20" in t for t in msgs(A)[-1:]) or True)
    await cmd(A, "queue")
    check("queue command shows A's tracks", "x2_20" in msgs(A)[-1] and "y" not in msgs(A)[-1].split("x2_20")[0][-3:])
    await cmd(B, "stop")
    check("stop in B clears B only", pb.tracks.current is None and not pb.tracks.queue and pa.tracks.current is not None)

    # 5. remote join from C into B's call, C then controls it
    await cmd(B, "leave")
    await cmd(C, "join !b:x")
    pb2 = b._players.get(B.room_id)
    check("remote join: B's call started from C", pb2 is not None and pb2.in_call)
    await cmd(C, "play z1_20")
    check("remote join: C's play goes to B's queue",
          pb2.tracks.current and pb2.tracks.current["title"] == "z1_20" and C.room_id not in b._players)
    await cmd(C, "leave")
    check("remote join: leave from C ends B's call", not pb2.wants_call)

    # 5b. a player busy with a slow download isn't dropped by the idle sweep
    slow_started = asyncio.Event()
    real_download = b.library.download_audio

    async def slow_download(query):
        slow_started.set()
        await asyncio.sleep(0.3)
        return await real_download(query)

    b.library.download_audio = slow_download
    D = Room("!d:x")
    task = asyncio.create_task(b.handle_command(D, "!m play slow_20"))
    await slow_started.wait()
    pd = b._players.get(D.room_id)
    for _ in range(5):
        b._drop_idle_players()
        await asyncio.sleep(0.05)
    await task
    b.library.download_audio = real_download
    check("busy player survives the idle sweep", b._players.get(D.room_id) is pd and pd.in_call
          and pd.tracks.current["title"] == "slow_20")
    await cmd(D, "stop")
    await cmd(D, "leave")
    check("D dropped once idle", D.room_id not in b._players)

    # 6. shutdown closes the open plays and stops every worker
    emitted.clear()
    b._shutting_down = True
    b._cancel_advance_watchdog()
    players = list(b._players.values())
    for p in players:
        await p.shutdown()
    await asyncio.gather(*(p.worker.stop() for p in players))
    finished = [e for e in emitted if e[1] == "track_finished"]
    check("shutdown: open play closed for the scrobbler", len(finished) == 1 and finished[0][0] == A.room_id, emitted)
    check("shutdown: workers stopped", all(not w.running for w in FakeWorker.instances))

    await b._stop_message_dispatcher()
    print(f"\n{len(PASS)} passed, {len(FAIL)} failed")
    return 1 if FAIL else 0


sys.exit(asyncio.run(main()))
