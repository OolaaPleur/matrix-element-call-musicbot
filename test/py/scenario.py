# Runs a list of chat commands through the Python bot with fake call workers, downloads and searches, and
# prints what it sent and emitted (parity.test.ts does the same with the TypeScript bot).
import asyncio, json, sys
from pathlib import Path

root = Path(sys.argv[1])
sys.path.insert(0, str(root))
import config as config_module
config_module.load_credentials = lambda: {
    "homeserver": "https://example.invalid", "user_id": "@musicbot:example.invalid", "access_token": "x"}
import bot as bot_module
import room_player

inp = json.load(sys.stdin)
audio = Path(inp["audio"])


class FakeWorker:
    def __init__(self):
        self.available, self._running, self.room_id, self.desired_room_id = True, False, None, None
        self.state, self.handler, self.last_pong_ts = "idle", None, None
        self.restart_attempts, self.max_restart_attempts = 0, 3
        self.consecutive_stop_timeouts, self.stop_timeout_restart_threshold = 0, 2
        self.events = asyncio.Queue()

    running = property(lambda self: self._running)
    def set_event_handler(self, h): self.handler = h
    def reserve(self, room_id):
        if not self._running: self.desired_room_id = room_id
    def release(self):
        if not self._running: self.desired_room_id = None
    def begin_shutdown(self): pass
    async def start(self, room_id):
        self.desired_room_id = self.room_id = room_id
        self._running, self.state = True, "joined"
    async def stop(self):
        self._running, self.room_id, self.desired_room_id, self.state = False, None, None, "idle"
    async def play(self, path, title=None):
        if not self._running: raise RuntimeError("Call worker is not running")
        self.state = "playing"
    play_stream = play
    async def stop_playback(self, wait_for_terminal=False, timeout=8.0):
        if self.state == "playing": self.state = "joined"
        return True
    async def pause_playback(self): pass
    async def resume_playback(self): pass
    async def set_audio_settings(self, *a, **k): pass
    async def wait_for_playback_terminal(self, timeout=None, expected_source=None):
        return await self.events.get()


class Room:
    def __init__(self, room_id):
        self.room_id = self.display_name = room_id


async def main():
    b = bot_module.IntegratedBot(config_module.Config())
    b.client.user_id = "@musicbot:example.invalid"
    b._new_worker = lambda room_id: FakeWorker()
    sent, emitted = [], []

    async def fake_send(room_id, text, *, html_body=None):
        sent.append([room_id, text])

    b._send_message_now = fake_send
    b._queue_emit = lambda room_id, event_type, content, details: emitted.append([room_id, event_type, content])

    async def fake_download(query):
        name = query.rsplit("/", 1)[-1]
        if name.startswith("fail"):
            return False, "nope"
        f = audio / f"{name}.opus"
        f.write_bytes(b"x")
        return True, {"file": str(f), "title": f"Artist {name} - Song {name} (Official Video)",
                      "duration": float(name.split("_")[-1]), "source_url": f"https://example.invalid/{name}",
                      "non_cacheable": False, "artist": "", "track": "", "album": "", "channel": "Chan"}

    async def fake_playlist(url):
        if url.endswith("/list"):
            return True, {"is_playlist": True, "title": "My list",
                          "entries": ["https://example.invalid/l%d_300" % i for i in range(1, 15)] + ["https://example.invalid/l1_300"],
                          "info": {"https://example.invalid/l3_300": {"title": "Third - Song", "duration": 300}}}
        return True, {"is_playlist": False, "title": None, "entries": []}

    async def fake_search(query, count):
        if query == "nothing":
            return True, []
        return True, [{"url": f"https://example.invalid/s{i}_100", "title": f"Result {i}", "duration": 100.0 * i,
                       "channel": "C" if i % 2 else ""} for i in range(1, 4)]

    b.library.download_audio = fake_download
    b.library.resolve_playlist_entries = fake_playlist
    b.library.search = fake_search
    b._start_message_dispatcher()

    for step in inp["steps"]:
        if step[0] == "member":
            b._set_call_membership(step[1], step[2], step[3], step[4])
            continue
        room, text = step
        before = len(sent)
        await b.handle_command(Room(room), text)
        for _ in range(5):
            await asyncio.sleep(0.01)
        await b._message_queue.join()
        sent.append([room, "--- " + text])
    print(json.dumps({"sent": sent, "emitted": emitted,
                      "queues": json.loads(Path(inp["queues"]).read_text()),
                      "languages": Path(inp["languages"].replace("{root}", str(root))).read_text()}))


asyncio.run(main())
