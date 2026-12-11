"""The Node call worker: one process for all calls, one handle per room.

`CallWorkerHost` runs `call_worker/src/join_call.js` (spawned with the first
call, stopped after the last one), pings it, and restarts it if it dies: every
call that was wanted is joined again and each room is told (`worker_restarted`),
so its player replays the current track. `RoomCallHandle` is one room's view of
it, with the interface RoomPlayer uses (start/stop/play/... and the playback
events of that room only).

Protocol (newline-delimited JSON): commands carry `room_id` (`join`, `leave`,
`play`, `stop`, `set_audio`, `pause`, `resume`) except `ping` and `shutdown`;
the worker answers `ready` once at start, then room events with `room_id`
(`joined`, `join_failed`, `left`, `play_started`, `play_ended`, `play_stopped`,
`play_failed`, `error`, ...) and process events without it (`pong`,
`e2ee_unavailable`, `error`).
"""

import asyncio
import inspect
import json
import logging
import os
from pathlib import Path
from typing import Any, Awaitable, Callable, Optional


logger = logging.getLogger(__name__)

_WORKER_PROBLEM_WORDS = ("error", "fatal", "fail", "warn", "timeout", "exception")
_TERMINAL_EVENTS = {"play_ended", "play_stopped", "play_failed"}
# Only events someone waits for go into a room's queue.
# Join/leave answers go to their own queue: a playback watcher reading the
# terminal events must not swallow the "joined" a rejoin is waiting for.
_CONTROL_EVENTS = {"joined", "join_failed", "left"}
# Process events every room's player hears about.
_BROADCAST_EVENTS = {"e2ee_unavailable"}
LEAVE_TIMEOUT = 15.0

EventHandler = Callable[[dict[str, Any]], Optional[Awaitable[None]]]


class CallWorkerHost:
    def __init__(
        self,
        project_root: Path,
        *,
        max_restart_attempts: int = 3,
        heartbeat_interval: float = 10.0,
        stop_timeout_restart_threshold: int = 2,
        env_overrides: Optional[dict[str, str]] = None,
    ):
        self._worker_dir = project_root / "call_worker"
        self._script_path = self._worker_dir / "src" / "join_call.js"
        self._process: Optional[asyncio.subprocess.Process] = None
        self._ready = asyncio.Event()
        self._stdout_task: Optional[asyncio.Task] = None
        self._stderr_task: Optional[asyncio.Task] = None
        self._monitor_task: Optional[asyncio.Task] = None
        self._heartbeat_task: Optional[asyncio.Task] = None
        self._write_lock = asyncio.Lock()
        # Spawning, stopping and restarting the process.
        self._lifecycle_lock = asyncio.Lock()
        self._pong_event = asyncio.Event()
        self._rooms: dict[str, "RoomCallHandle"] = {}
        self._intentional_stop = False
        # Set when the bot shuts down: systemd sends SIGTERM to the worker as well,
        # and its exit must not be "recovered" by spawning a new one.
        self._shutting_down = False
        self._restart_attempts = 0
        self._max_restart_attempts = max(0, int(max_restart_attempts))
        self._heartbeat_interval = max(1.0, float(heartbeat_interval))
        self.stop_timeout_restart_threshold = max(1, int(stop_timeout_restart_threshold))
        # Kept by reference: the bot adds MATRIX_DEVICE_ID after its E2EE login.
        self._env_overrides = env_overrides if env_overrides is not None else {}
        # Seconds for a join, including the process start (sync, and with E2EE the
        # device check, rust crypto and cross-signing) when it isn't running yet.
        self.join_timeout = 35.0
        self.last_pong_ts: Optional[float] = None

    # -- state ---------------------------------------------------------------

    @property
    def available(self) -> bool:
        return self._script_path.exists()

    @property
    def process_running(self) -> bool:
        return self._process is not None and self._process.returncode is None

    @property
    def restart_attempts(self) -> int:
        return self._restart_attempts

    @property
    def max_restart_attempts(self) -> int:
        return self._max_restart_attempts

    def handle(self, room_id: str) -> "RoomCallHandle":
        """The handle of `room_id`'s call (one per room, kept)."""
        handle = self._rooms.get(room_id)
        if handle is None:
            handle = RoomCallHandle(self, room_id)
            self._rooms[room_id] = handle
        return handle

    def _wanted(self) -> list["RoomCallHandle"]:
        return [h for h in self._rooms.values() if h.desired_room_id]

    def begin_shutdown(self):
        self._shutting_down = True

    # -- process -------------------------------------------------------------

    async def _ensure_process(self, timeout: float):
        async with self._lifecycle_lock:
            if self.process_running and self._ready.is_set():
                return
            if self._shutting_down:
                raise RuntimeError("Bot is shutting down")
            if not self.process_running:
                await self._spawn_locked()
            await self._wait_ready(timeout)

    async def _wait_ready(self, timeout: float):
        proc = self._process
        ready = asyncio.create_task(self._ready.wait())
        exited = asyncio.create_task(proc.wait()) if proc else None
        try:
            done, _ = await asyncio.wait(
                {t for t in (ready, exited) if t}, timeout=timeout, return_when=asyncio.FIRST_COMPLETED
            )
        finally:
            for task in (ready, exited):
                if task and not task.done():
                    task.cancel()
        if ready in done:
            return
        # Don't keep a half-started worker.
        await self._stop_locked()
        if exited is not None and exited in done:
            raise RuntimeError("Call worker exited during start-up (see call_worker/call_worker.log)")
        raise asyncio.TimeoutError(f"Call worker not ready after {timeout:.0f}s")

    async def _spawn_locked(self):
        env = os.environ.copy()
        env.pop("MATRIX_ROOM_ID", None)
        env.update(self._env_overrides)
        self._ready.clear()
        self._intentional_stop = False
        self._process = await asyncio.create_subprocess_exec(
            "node",
            str(self._script_path),
            cwd=str(self._worker_dir),
            env=env,
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        logger.info("Call worker process started (pid %s)", self._process.pid)
        self._stdout_task = asyncio.create_task(self._pump_stdout(self._process.stdout))
        self._stderr_task = asyncio.create_task(self._pump_stderr(self._process.stderr))
        self._monitor_task = asyncio.create_task(self._monitor_process(self._process))
        self._heartbeat_task = asyncio.create_task(self._heartbeat_loop())

    async def _stop_locked(self):
        self._intentional_stop = True
        self._cancel_heartbeat()
        proc = self._process
        if proc is not None and proc.returncode is None:
            try:
                await self._send({"type": "shutdown"})
                await asyncio.wait_for(proc.wait(), timeout=12)
            except (asyncio.TimeoutError, BrokenPipeError, ConnectionResetError, RuntimeError):
                logger.warning("Call worker did not exit gracefully, terminating")
                proc.terminate()
                try:
                    await asyncio.wait_for(proc.wait(), timeout=4)
                except asyncio.TimeoutError:
                    proc.kill()
                    await proc.wait()
        self._process = None
        self._ready.clear()
        for handle in self._rooms.values():
            handle._process_gone()

    async def shutdown(self):
        """Bot shutdown: leave every call and stop the process."""
        self._shutting_down = True
        async with self._lifecycle_lock:
            for handle in self._rooms.values():
                handle.desired_room_id = None
            await self._stop_locked()

    async def _stop_if_unused(self):
        async with self._lifecycle_lock:
            if self._wanted() or not self.process_running:
                return
            logger.info("No calls left, stopping the call worker process")
            await self._stop_locked()

    async def _monitor_process(self, proc: asyncio.subprocess.Process):
        return_code = await proc.wait()
        async with self._lifecycle_lock:
            if self._process is not proc or self._intentional_stop or self._shutting_down:
                return
            logger.error("Call worker exited unexpectedly with code %s", return_code)
            self._cancel_heartbeat()
            self._process = None
            self._ready.clear()
            wanted = self._wanted()
            for handle in self._rooms.values():
                handle._process_gone(error=True)
            await self._broadcast({"event": "worker_exited", "code": return_code}, wanted)
            if not wanted:
                return
            if self._restart_attempts >= self._max_restart_attempts:
                await self._broadcast({"event": "worker_restart_failed", "reason": "max_restarts"}, wanted)
                for handle in wanted:
                    handle.desired_room_id = None
                return
            self._restart_attempts += 1
            backoff = min(8, 2 ** self._restart_attempts)
            await self._broadcast(
                {"event": "worker_restart_attempt", "attempt": self._restart_attempts, "backoff": backoff}, wanted
            )
            await asyncio.sleep(backoff)
            try:
                await self._spawn_locked()
                await self._wait_ready(self.join_timeout)
            except Exception as exc:
                wanted = self._wanted()
                await self._broadcast({"event": "worker_restart_failed", "reason": _reason(exc)}, wanted)
                for handle in wanted:
                    handle.desired_room_id = None
                return
        # Outside the lifecycle lock: each join checks the process under it.
        # Each room is told as soon as its own call is back, not after the slowest one.
        attempt = self._restart_attempts

        async def rejoin(handle: "RoomCallHandle") -> bool:
            try:
                if not await handle._rejoin():
                    return False
            except Exception as exc:
                handle.desired_room_id = None
                await handle._dispatch({"event": "worker_restart_failed", "reason": _reason(exc)})
                return False
            await handle._dispatch({"event": "worker_restarted", "attempt": attempt})
            return True

        results = await asyncio.gather(*(rejoin(h) for h in self._wanted()))
        if any(results):
            self._restart_attempts = 0

    async def _broadcast(self, event: dict[str, Any], handles: list["RoomCallHandle"]):
        for handle in handles:
            await handle._dispatch(dict(event))

    async def _heartbeat_loop(self):
        try:
            while self.process_running:
                await asyncio.sleep(self._heartbeat_interval)
                if not self._ready.is_set():
                    continue
                self._pong_event.clear()
                await self._send({"type": "ping"})
                try:
                    await asyncio.wait_for(self._pong_event.wait(), timeout=6)
                except asyncio.TimeoutError:
                    logger.warning("Call worker heartbeat timeout")
                    for handle in self._wanted():
                        await handle._dispatch({"event": "worker_heartbeat_timeout"})
                    if self._process and self._process.returncode is None:
                        self._process.terminate()
                    return
        except asyncio.CancelledError:
            pass
        except Exception as exc:
            logger.error("Heartbeat loop error: %s", exc)

    def _cancel_heartbeat(self):
        if self._heartbeat_task and not self._heartbeat_task.done():
            self._heartbeat_task.cancel()
        self._heartbeat_task = None

    async def _send(self, payload: dict[str, Any]):
        proc = self._process
        if proc is None or proc.returncode is not None or proc.stdin is None:
            raise RuntimeError("Call worker is not running")
        message = json.dumps(payload, ensure_ascii=True) + "\n"
        async with self._write_lock:
            proc.stdin.write(message.encode("utf-8"))
            await proc.stdin.drain()

    # -- output --------------------------------------------------------------

    async def _pump_stdout(self, stream: Optional[asyncio.StreamReader]):
        if stream is None:
            return
        try:
            while True:
                line = await stream.readline()
                if not line:
                    break
                text = line.decode("utf-8", errors="replace").rstrip()
                if not text:
                    continue
                try:
                    event = json.loads(text)
                except json.JSONDecodeError:
                    logger.info("[call-worker] %s", text)
                    continue
                if isinstance(event, dict):
                    await self._route(event)
        except asyncio.CancelledError:
            pass

    async def _pump_stderr(self, stream: Optional[asyncio.StreamReader]):
        if stream is None:
            return
        try:
            while True:
                line = await stream.readline()
                if not line:
                    break
                text = line.decode("utf-8", errors="replace").rstrip()
                if not text:
                    continue
                # The worker logs everything to call_worker/call_worker.log too; keep only
                # problems at WARNING here, not heartbeats and progress lines.
                lowered = text.lower()
                if any(word in lowered for word in _WORKER_PROBLEM_WORDS):
                    logger.warning("[call-worker:stderr] %s", text)
                else:
                    logger.debug("[call-worker:stderr] %s", text)
        except asyncio.CancelledError:
            pass

    async def _route(self, event: dict[str, Any]):
        name = event.get("event")
        room_id = event.get("room_id")
        if name == "pong":
            self._pong_event.set()
            self.last_pong_ts = asyncio.get_running_loop().time()
            return
        if name == "ready":
            logger.info("Call worker ready (device %s, e2ee %s)", event.get("device_id"), event.get("e2ee"))
            self._ready.set()
            return
        if room_id:
            handle = self._rooms.get(room_id)
            if handle is not None:
                await handle._dispatch(event)
            else:
                logger.info("[call-worker-event] for unknown room %s: %s", room_id, event)
            return
        if name in _BROADCAST_EVENTS:
            for handle in self._wanted():
                await handle._dispatch(dict(event))
        if name != "shutdown_complete":
            logger.info("[call-worker-event] %s", event)


def _reason(exc: BaseException) -> str:
    """Error text for a room message; TimeoutError() has an empty str()."""
    return str(exc) or type(exc).__name__


class RoomCallHandle:
    """One room's call in the shared worker process (the old CallWorkerProcess interface)."""

    def __init__(self, host: CallWorkerHost, room_id: str):
        self._host = host
        self._call_room = room_id
        self.desired_room_id: Optional[str] = None
        self._joined = False
        self._state = "idle"
        self._events: "asyncio.Queue[dict[str, Any]]" = asyncio.Queue()  # playback terminal events
        self._control: "asyncio.Queue[dict[str, Any]]" = asyncio.Queue()  # joined / join_failed / left
        self._event_handler: Optional[EventHandler] = None
        # Join/leave of this room, one at a time.
        self._lock = asyncio.Lock()
        self.consecutive_stop_timeouts = 0

    # -- what RoomPlayer and the bot read ---------------------------------------

    @property
    def available(self) -> bool:
        return self._host.available

    @property
    def running(self) -> bool:
        return self._joined and self._host.process_running

    @property
    def room_id(self) -> Optional[str]:
        return self._call_room if self.running else None

    @property
    def state(self) -> str:
        return self._state

    @property
    def last_pong_ts(self) -> Optional[float]:
        return self._host.last_pong_ts

    @property
    def restart_attempts(self) -> int:
        return self._host.restart_attempts

    @property
    def max_restart_attempts(self) -> int:
        return self._host.max_restart_attempts

    @property
    def stop_timeout_restart_threshold(self) -> int:
        return self._host.stop_timeout_restart_threshold

    def set_event_handler(self, handler: Optional[EventHandler]):
        self._event_handler = handler

    def begin_shutdown(self):
        self._host.begin_shutdown()

    def reserve(self, room_id: str):
        """Mark the call as wanted before start(), so it counts towards the bot's call limit."""
        if not self.running:
            self.desired_room_id = room_id

    def release(self):
        """Undo reserve() when the call wasn't started after all."""
        if not self.running:
            self.desired_room_id = None

    # -- join / leave --------------------------------------------------------

    async def start(self, room_id: str):
        if room_id != self._call_room:
            raise ValueError(f"handle of {self._call_room} asked to join {room_id}")
        if not self.available:
            raise RuntimeError(f"Call worker script not found: {self._host._script_path}")
        try:
            async with self._lock:
                self.desired_room_id = room_id
                if self.running:
                    return
                try:
                    await self._join_locked()
                except BaseException:
                    self.desired_room_id = None
                    await self._leave_quietly()
                    raise
        except BaseException:
            # The process may go if no other call needs it.
            await self._host._stop_if_unused()
            raise

    async def _join_locked(self):
        loop = asyncio.get_running_loop()
        deadline = loop.time() + self._host.join_timeout
        await self._host._ensure_process(self._host.join_timeout)
        self._drain_events()
        self._state = "joining"
        await self._host._send({"type": "join", "room_id": self._call_room})
        while True:
            remaining = deadline - loop.time()
            if remaining <= 0:
                raise asyncio.TimeoutError(f"No 'joined' from the call worker after {self._host.join_timeout:.0f}s")
            event = await asyncio.wait_for(self._control.get(), timeout=remaining)
            name = event.get("event")
            if name == "joined":
                self._joined = True
                self._state = "joined"
                self.consecutive_stop_timeouts = 0
                logger.info("Call worker joined room %s (%s)", self._call_room, event.get("mode", "unknown"))
                return
            if name == "join_failed":
                self._state = "idle"
                raise RuntimeError(str(event.get("message") or "join failed"))

    async def _leave_quietly(self):
        """Tell the worker to leave this room (after a failed or timed-out join); never raises."""
        self._joined = False
        self._state = "idle"
        if not self._host.process_running:
            return
        try:
            await self._host._send({"type": "leave", "room_id": self._call_room})
        except Exception:
            pass

    async def stop(self):
        async with self._lock:
            self.desired_room_id = None
            await self._leave_locked()
        await self._host._stop_if_unused()

    async def _leave_locked(self):
        was_joined = self._joined
        self._state = "stopping"
        if self._host.process_running:
            self._drain_events()
            try:
                await self._host._send({"type": "leave", "room_id": self._call_room})
                if was_joined:
                    await self._wait_for("left", LEAVE_TIMEOUT)
            except (asyncio.TimeoutError, RuntimeError, BrokenPipeError, ConnectionResetError) as exc:
                logger.warning("Leaving the call in %s: %r", self._call_room, exc)
        self._joined = False
        self._state = "idle"
        self._drain_events()

    async def _rejoin(self) -> bool:
        """After a worker restart: join this room's call again."""
        async with self._lock:
            if not self.desired_room_id:
                return False
            await self._join_locked()
            return True

    async def _recover(self, reason: str):
        """This room's playback stalled: leave and join its call again (other rooms stay)."""
        logger.warning("Recovering the call in %s (reason=%s)", self._call_room, reason)
        await self._dispatch({"event": "worker_recovering", "reason": reason})
        try:
            async with self._lock:
                if not self.desired_room_id:
                    return
                await self._leave_locked()
                await self._join_locked()
        except Exception as exc:
            self._state = "error"
            await self._dispatch({"event": "worker_restart_failed", "reason": _reason(exc)})
            return
        await self._dispatch({"event": "worker_recovered", "reason": reason})

    def _process_gone(self, error: bool = False):
        self._joined = False
        self._state = "error" if error and self.desired_room_id else "idle"
        self._drain_events()

    # -- playback --------------------------------------------------------------

    async def _send_room(self, payload: dict[str, Any]):
        if not self.running:
            raise RuntimeError("Call worker is not running")
        await self._host._send({**payload, "room_id": self._call_room})

    async def play(self, file_path: str, title: Optional[str] = None):
        payload = {"type": "play", "file": file_path}
        if title:
            payload["title"] = title
        await self._send_room(payload)

    async def play_stream(self, stream_url: str, title: Optional[str] = None):
        payload = {"type": "play", "url": stream_url}
        if title:
            payload["title"] = title
        await self._send_room(payload)

    async def pause_playback(self):
        if self.running:
            await self._send_room({"type": "pause"})

    async def resume_playback(self):
        if self.running:
            await self._send_room({"type": "resume"})

    async def set_audio_settings(self, normalize_audio: bool, fade_in_ms: int, volume_percent: int = 100):
        if not self.running:
            return
        await self._send_room({
            "type": "set_audio",
            "normalize_audio": bool(normalize_audio),
            "fade_in_ms": int(max(0, fade_in_ms)),
            "volume_percent": int(max(0, volume_percent)),
        })

    async def stop_playback(self, wait_for_terminal: bool = False, timeout: float = 8.0) -> bool:
        if not self.running:
            return True
        # Nothing playing: the worker sends no terminal event, so waiting would
        # time out and count towards a recovery.
        was_playing = self._state == "playing"
        await self._send_room({"type": "stop"})
        if not wait_for_terminal or not was_playing:
            return True
        try:
            await self.wait_for_playback_terminal(timeout=timeout)
        except RuntimeError:
            pass  # play_failed: playback ended all the same
        except asyncio.TimeoutError:
            self.consecutive_stop_timeouts += 1
            logger.warning(
                "Timed out waiting for playback terminal event after stop in %s (%s/%s)",
                self._call_room, self.consecutive_stop_timeouts, self.stop_timeout_restart_threshold,
            )
            await self._dispatch({
                "event": "worker_stop_timeout",
                "count": self.consecutive_stop_timeouts,
                "threshold": self.stop_timeout_restart_threshold,
            })
            if self.consecutive_stop_timeouts >= self.stop_timeout_restart_threshold:
                self.consecutive_stop_timeouts = 0
                await self._recover("consecutive_stop_timeouts")
            return False
        return True

    async def wait_for_playback_terminal(
        self, timeout: Optional[float] = None, expected_source: Optional[str] = None
    ) -> dict[str, Any]:
        """Next play_ended/play_stopped (returned) or play_failed (raised).

        With expected_source, events of another source are skipped: after a skip the
        old track's play_stopped arrives after the new watcher started. Only
        play_failed is a playback error; other worker errors don't fail the track.
        """
        async def _next() -> dict[str, Any]:
            while True:
                event = await self._events.get()
                event_name = event.get("event")
                if event_name not in _TERMINAL_EVENTS:
                    continue
                source = event.get("source") or event.get("file") or event.get("url")
                if expected_source and source and source != expected_source:
                    logger.info("Skipping %s of another track", event_name)
                    continue
                if event_name == "play_failed":
                    raise RuntimeError(str(event.get("message", "Playback failed")))
                return event

        if timeout is None:
            return await _next()
        return await asyncio.wait_for(_next(), timeout=timeout)

    # -- events --------------------------------------------------------------

    async def _wait_for(self, expected: str, timeout: float) -> dict[str, Any]:
        async def _next():
            while True:
                event = await self._control.get()
                if event.get("event") == expected:
                    return event
        return await asyncio.wait_for(_next(), timeout=timeout)

    def _drain_events(self):
        for queue in (self._events, self._control):
            while True:
                try:
                    queue.get_nowait()
                except asyncio.QueueEmpty:
                    break

    async def _dispatch(self, event: dict[str, Any]):
        name = event.get("event")
        if name == "joined":
            self._state = "joined"
        elif name == "play_started":
            self._state = "playing"
            self.consecutive_stop_timeouts = 0
        elif name in _TERMINAL_EVENTS:
            if self.running:
                self._state = "joined"
            self.consecutive_stop_timeouts = 0
        elif name == "left":
            self._joined = False
            self._state = "idle"
        # "error" doesn't change the state: most are non-fatal (membership manager,
        # a bad command) and the call keeps playing.

        if name in _TERMINAL_EVENTS:
            await self._events.put(event)
        elif name in _CONTROL_EVENTS:
            await self._control.put(event)

        if self._event_handler:
            try:
                result = self._event_handler(event)
                if inspect.isawaitable(result):
                    await result
            except Exception as exc:
                logger.error("Worker event handler failed: %s", exc)

        if name not in {"joined", "left"}:
            logger.info("[call-worker-event %s] %s", self._call_room, event)
