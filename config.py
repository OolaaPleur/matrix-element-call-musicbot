import json
import os
import tomllib
from pathlib import Path
from typing import Any, Optional


MIN_AUDIO_CACHE_MAX_BYTES = 200 * 1024 * 1024
SUPPORTED_AUDIO_DOWNLOAD_FORMATS = {"wav", "mp3", "ogg", "m4a", "opus"}


ROOT = Path(__file__).resolve().parent
# The bot's login (homeserver, user_id, device_id, access_token), written by scripts/setup.py.
# Kept in data/ rather than the config: it is a secret, and data/ is the bot's own volume.
CREDENTIALS_FILE = ROOT / "data" / "credentials.json"


def load_credentials() -> dict:
    try:
        data = json.loads(CREDENTIALS_FILE.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}


def save_credentials(data: dict) -> None:
    """Write the login readable by the owner only; the file never exists with wider permissions."""
    CREDENTIALS_FILE.parent.mkdir(parents=True, exist_ok=True)
    tmp = CREDENTIALS_FILE.with_name(CREDENTIALS_FILE.name + ".tmp")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as handle:
        json.dump(data, handle, indent=2)
        handle.flush()
        os.fsync(handle.fileno())
    os.replace(tmp, CREDENTIALS_FILE)


class Config:
    """Runtime configuration loaded from config.toml with env overrides."""

    DEFAULTS: dict[str, Any] = {
        "bot.name": "Music Bot",
        "bot.command_prefix": "!m",
        "bot.language": "en",
        "bot.history_limit": 10,
        "bot.auto_accept_invites": False,
        "bot.scrobbler_events": False,
        "paths.audio_dir": "cache/audio",
        "paths.saved_queues_file": "data/saved_queues.json",
        "audio.auto_advance_buffer": 2.0,
        "audio.preroll_silence": 0.0,
        "audio.normalize_audio": False,
        "audio.fade_in_ms": 120,
        "audio.volume_percent": 100,
        "audio.cache_mode": "size_lru",
        "audio.cache_max_bytes": 1_073_741_824,
        "audio.cache_delete_after_playback": False,
        "audio.cache_delete_on_shutdown": True,
        "audio.search_mode": "fast",
        "audio.search_timeout_seconds": 8.0,
        "audio.extractor_retries": 1,
        "audio.download_format": "opus",
        "audio.audio_quality": "best",
        "audio.stream_first_idle": True,
        "audio.stream_prefetch_current": True,
        "audio.stream_retry_to_file_on_fail": True,
        "audio.proxy": "",
        "worker.max_restart_attempts": 3,
        "worker.heartbeat_interval_seconds": 10.0,
        "worker.skip_cooldown_seconds": 1.0,
        "worker.stop_timeout_restart_threshold": 2,
        "worker.membership_mode": "legacy",
        "worker.stereo": True,
        "worker.audio_bitrate_kbps": 128,
        "worker.e2ee": "auto",
        "worker.max_calls": 1,
        "worker.leave_when_alone": True,
        "worker.leave_when_alone_seconds": 60.0,
        "worker.log_max_bytes": 2_000_000,
        "worker.log_backups": 5,
        "playlist.max_tracks_per_request": 50,
        "playlist.background_load_concurrency": 4,
        "logging.level": "INFO",
        "logging.file": "logs/musicbot.log",
        "logging.clean_enabled": True,
        "logging.clean_file": "logs/musicbot.clean.log",
        "logging.clean_filter_matrixrtc_noise": True,
        "logging.max_bytes": 2_000_000,
        "logging.backups": 5,
        "ui.show_progress_messages": False,
        "ui.rich_formatting": False,
        "ui.quiet_mode": True,
    }

    def __init__(self):
        self.config_file = self._find_config_file()
        self._toml = self._load_toml_file(self.config_file)

        # The login comes from data/credentials.json (scripts/setup.py) only.
        stored = load_credentials()
        self.MATRIX_HOMESERVER = str(stored.get("homeserver") or "").rstrip("/") or None
        self.MATRIX_USER_ID = stored.get("user_id") or None
        self.MATRIX_ACCESS_TOKEN = stored.get("access_token") or None

        self.BOT_NAME = self._get_str("BOT_NAME", "bot", "name", default=self.DEFAULTS["bot.name"])
        # Default language of chat messages; `<prefix> lang` overrides it per room.
        self.BOT_LANGUAGE = (
            self._get_str("BOT_LANGUAGE", "bot", "language", default=self.DEFAULTS["bot.language"])
            or self.DEFAULTS["bot.language"]
        ).strip().lower()
        self.HISTORY_LIMIT = self._get_nonnegative_int(
            "HISTORY_LIMIT", "bot", "history_limit", self.DEFAULTS["bot.history_limit"]
        )
        self.AUTO_ACCEPT_INVITES = self._get_bool(
            "AUTO_ACCEPT_INVITES",
            "bot",
            "auto_accept_invites",
            self.DEFAULTS["bot.auto_accept_invites"],
        )
        self.AUTO_ACCEPT_INVITES_FROM: list[str] = self._get_str_list(
            "AUTO_ACCEPT_INVITES_FROM", "bot", "auto_accept_invites_from"
        )
        if not self.AUTO_ACCEPT_INVITES_FROM and self._toml_get("bot", "auto_accept_invites_from") is None \
                and "AUTO_ACCEPT_INVITES_FROM" not in os.environ:
            # Asked by scripts/setup.py; the config or env override it.
            owners = stored.get("owners")
            self.AUTO_ACCEPT_INVITES_FROM = [str(o) for o in owners] if isinstance(owners, list) else []
        self.COMMAND_PREFIX = (
            self._get_str("COMMAND_PREFIX", "bot", "command_prefix", default=self.DEFAULTS["bot.command_prefix"])
            or self.DEFAULTS["bot.command_prefix"]
        )
        audio_dir = Path(
            self._get_str("AUDIO_DIR", "paths", "audio_dir", default=self.DEFAULTS["paths.audio_dir"])
            or self.DEFAULTS["paths.audio_dir"]
        ).expanduser()
        # Absolute: the call worker (and its ffmpeg) runs in call_worker/, so a
        # relative path would point somewhere else there.
        self.AUDIO_DIR = audio_dir if audio_dir.is_absolute() else ROOT / audio_dir
        self.SAVED_QUEUES_FILE = Path(
            self._get_str("SAVED_QUEUES_FILE", "paths", "saved_queues_file", default=self.DEFAULTS["paths.saved_queues_file"])
            or self.DEFAULTS["paths.saved_queues_file"]
        )

        self.AUTO_ADVANCE_BUFFER = self._get_nonnegative_float(
            "AUTO_ADVANCE_BUFFER", "audio", "auto_advance_buffer", self.DEFAULTS["audio.auto_advance_buffer"]
        )
        self.PREROLL_SILENCE = self._get_nonnegative_float(
            "PREROLL_SILENCE", "audio", "preroll_silence", self.DEFAULTS["audio.preroll_silence"]
        )
        self.NORMALIZE_AUDIO = self._get_bool(
            "NORMALIZE_AUDIO", "audio", "normalize_audio", self.DEFAULTS["audio.normalize_audio"]
        )
        self.FADE_IN_MS = self._get_nonnegative_int("FADE_IN_MS", "audio", "fade_in_ms", self.DEFAULTS["audio.fade_in_ms"])
        self.VOLUME_PERCENT = self._get_nonnegative_int(
            "VOLUME_PERCENT", "audio", "volume_percent", self.DEFAULTS["audio.volume_percent"]
        )
        if self.VOLUME_PERCENT > 200:
            raise ValueError("VOLUME_PERCENT/audio.volume_percent must be between 0 and 200")
        self.AUDIO_CACHE_MODE = (
            self._get_str("AUDIO_CACHE_MODE", "audio", "cache_mode", default=self.DEFAULTS["audio.cache_mode"])
            or self.DEFAULTS["audio.cache_mode"]
        )
        self.AUDIO_CACHE_MAX_BYTES = self._get_nonnegative_int(
            "AUDIO_CACHE_MAX_BYTES", "audio", "cache_max_bytes", self.DEFAULTS["audio.cache_max_bytes"]
        )
        self.AUDIO_CACHE_DELETE_AFTER_PLAYBACK = self._get_bool(
            "AUDIO_CACHE_DELETE_AFTER_PLAYBACK",
            "audio",
            "cache_delete_after_playback",
            self.DEFAULTS["audio.cache_delete_after_playback"],
        )
        self.AUDIO_CACHE_DELETE_ON_SHUTDOWN = self._get_bool(
            "AUDIO_CACHE_DELETE_ON_SHUTDOWN",
            "audio",
            "cache_delete_on_shutdown",
            self.DEFAULTS["audio.cache_delete_on_shutdown"],
        )
        self.AUDIO_CACHE_MODE = self.AUDIO_CACHE_MODE.strip().lower()
        if self.AUDIO_CACHE_MODE not in {"size_lru", "never_delete", "always_delete"}:
            raise ValueError(
                "AUDIO_CACHE_MODE/audio.cache_mode must be one of: size_lru, never_delete, always_delete"
            )
        self.AUDIO_CACHE_MAX_BYTES_RAW = int(self.AUDIO_CACHE_MAX_BYTES)
        self.AUDIO_CACHE_MAX_BYTES_CLAMPED = False
        if self.AUDIO_CACHE_MODE == "size_lru" and self.AUDIO_CACHE_MAX_BYTES < MIN_AUDIO_CACHE_MAX_BYTES:
            self.AUDIO_CACHE_MAX_BYTES = MIN_AUDIO_CACHE_MAX_BYTES
            self.AUDIO_CACHE_MAX_BYTES_CLAMPED = True

        self.LOG_LEVEL = (
            self._get_str("LOG_LEVEL", "logging", "level", default=self.DEFAULTS["logging.level"])
            or self.DEFAULTS["logging.level"]
        ).strip().upper()
        if self.LOG_LEVEL not in {"DEBUG", "INFO", "WARNING", "ERROR"}:
            raise ValueError("LOG_LEVEL/logging.level must be one of: DEBUG, INFO, WARNING, ERROR")
        self.LOG_FILE = Path(
            self._get_str("LOG_FILE", "logging", "file", default=self.DEFAULTS["logging.file"]) or self.DEFAULTS["logging.file"]
        )
        self.CLEAN_LOG_ENABLED = self._get_bool(
            "CLEAN_LOG_ENABLED", "logging", "clean_enabled", self.DEFAULTS["logging.clean_enabled"]
        )
        self.CLEAN_LOG_FILE = Path(
            self._get_str("CLEAN_LOG_FILE", "logging", "clean_file", default=self.DEFAULTS["logging.clean_file"])
            or self.DEFAULTS["logging.clean_file"]
        )
        self.CLEAN_LOG_FILTER_MATRIXRTC_NOISE = self._get_bool(
            "CLEAN_LOG_FILTER_MATRIXRTC_NOISE",
            "logging",
            "clean_filter_matrixrtc_noise",
            self.DEFAULTS["logging.clean_filter_matrixrtc_noise"],
        )
        self.LOG_MAX_BYTES = self._get_nonnegative_int("LOG_MAX_BYTES", "logging", "max_bytes", self.DEFAULTS["logging.max_bytes"])
        self.LOG_BACKUPS = self._get_nonnegative_int("LOG_BACKUPS", "logging", "backups", self.DEFAULTS["logging.backups"])
        self.SHOW_PROGRESS_MESSAGES = self._get_bool(
            "SHOW_PROGRESS_MESSAGES", "ui", "show_progress_messages", self.DEFAULTS["ui.show_progress_messages"]
        )
        self.RICH_FORMATTING = self._get_bool("RICH_FORMATTING", "ui", "rich_formatting", self.DEFAULTS["ui.rich_formatting"])
        self.QUIET_MODE = self._get_bool("QUIET_MODE", "ui", "quiet_mode", self.DEFAULTS["ui.quiet_mode"])

        self.SEARCH_MODE = (
            self._get_str("SEARCH_MODE", "audio", "search_mode", default=self.DEFAULTS["audio.search_mode"])
            or self.DEFAULTS["audio.search_mode"]
        )
        self.SEARCH_MODE = self.SEARCH_MODE.strip().lower()
        if self.SEARCH_MODE not in {"fast", "accurate"}:
            raise ValueError("SEARCH_MODE/audio.search_mode must be one of: fast, accurate")
        self.SEARCH_TIMEOUT_SECONDS = self._get_nonnegative_float(
            "SEARCH_TIMEOUT_SECONDS",
            "audio",
            "search_timeout_seconds",
            self.DEFAULTS["audio.search_timeout_seconds"],
        )
        self.EXTRACTOR_RETRIES = self._get_nonnegative_int(
            "EXTRACTOR_RETRIES",
            "audio",
            "extractor_retries",
            self.DEFAULTS["audio.extractor_retries"],
        )
        self.AUDIO_DOWNLOAD_FORMAT = (
            self._get_str(
                "AUDIO_DOWNLOAD_FORMAT",
                "audio",
                "download_format",
                default=self.DEFAULTS["audio.download_format"],
            )
            or self.DEFAULTS["audio.download_format"]
        )
        self.AUDIO_DOWNLOAD_FORMAT = self.AUDIO_DOWNLOAD_FORMAT.strip().lower()
        if self.AUDIO_DOWNLOAD_FORMAT not in SUPPORTED_AUDIO_DOWNLOAD_FORMATS:
            allowed = ", ".join(sorted(SUPPORTED_AUDIO_DOWNLOAD_FORMATS))
            raise ValueError(
                "AUDIO_DOWNLOAD_FORMAT/audio.download_format must be one of: " + allowed
            )
        self.AUDIO_QUALITY = (
            self._get_str("AUDIO_QUALITY", "audio", "audio_quality", default=self.DEFAULTS["audio.audio_quality"])
            or self.DEFAULTS["audio.audio_quality"]
        )
        self.AUDIO_QUALITY = self.AUDIO_QUALITY.strip().lower()
        if self.AUDIO_QUALITY not in {"best", "medium", "worst"}:
            raise ValueError("AUDIO_QUALITY/audio.audio_quality must be one of: best, medium, worst")
        _cookies = self._get_str("YTDLP_COOKIES_FILE", "audio", "ytdlp_cookies_file", default="") or ""
        self.YTDLP_COOKIES_FILE: Optional[str] = _cookies.strip() or None
        self.STREAM_FIRST_IDLE = self._get_bool(
            "STREAM_FIRST_IDLE",
            "audio",
            "stream_first_idle",
            self.DEFAULTS["audio.stream_first_idle"],
        )
        self.STREAM_PREFETCH_CURRENT = self._get_bool(
            "STREAM_PREFETCH_CURRENT",
            "audio",
            "stream_prefetch_current",
            self.DEFAULTS["audio.stream_prefetch_current"],
        )
        self.STREAM_RETRY_TO_FILE_ON_FAIL = self._get_bool(
            "STREAM_RETRY_TO_FILE_ON_FAIL",
            "audio",
            "stream_retry_to_file_on_fail",
            self.DEFAULTS["audio.stream_retry_to_file_on_fail"],
        )

        self.WORKER_LOG_MAX_BYTES = self._get_nonnegative_int(
            "WORKER_LOG_MAX_BYTES", "worker", "log_max_bytes", self.DEFAULTS["worker.log_max_bytes"]
        )
        self.WORKER_LOG_BACKUPS = self._get_nonnegative_int(
            "WORKER_LOG_BACKUPS", "worker", "log_backups", self.DEFAULTS["worker.log_backups"]
        )
        self.WORKER_MAX_RESTART_ATTEMPTS = self._get_nonnegative_int(
            "WORKER_MAX_RESTART_ATTEMPTS", "worker", "max_restart_attempts", self.DEFAULTS["worker.max_restart_attempts"]
        )
        self.WORKER_HEARTBEAT_INTERVAL = self._get_nonnegative_float(
            "WORKER_HEARTBEAT_INTERVAL",
            "worker",
            "heartbeat_interval_seconds",
            self.DEFAULTS["worker.heartbeat_interval_seconds"],
        )
        self.SKIP_COOLDOWN_SECONDS = self._get_nonnegative_float(
            "SKIP_COOLDOWN_SECONDS", "worker", "skip_cooldown_seconds", self.DEFAULTS["worker.skip_cooldown_seconds"]
        )
        self.WORKER_STOP_TIMEOUT_RESTART_THRESHOLD = self._get_nonnegative_int(
            "WORKER_STOP_TIMEOUT_RESTART_THRESHOLD",
            "worker",
            "stop_timeout_restart_threshold",
            self.DEFAULTS["worker.stop_timeout_restart_threshold"],
        )
        self.WORKER_MEMBERSHIP_MODE = (
            self._get_str(
                "WORKER_MEMBERSHIP_MODE",
                "worker",
                "membership_mode",
                default=self.DEFAULTS["worker.membership_mode"],
            )
            or self.DEFAULTS["worker.membership_mode"]
        )
        self.WORKER_MEMBERSHIP_MODE = self.WORKER_MEMBERSHIP_MODE.strip().lower()
        # Music, not voice: two channels and a fixed Opus bitrate (0 = LiveKit's default).
        self.WORKER_STEREO = self._get_bool("WORKER_STEREO", "worker", "stereo", self.DEFAULTS["worker.stereo"])
        self.WORKER_AUDIO_BITRATE_KBPS = self._get_nonnegative_int(
            "WORKER_AUDIO_BITRATE_KBPS", "worker", "audio_bitrate_kbps", self.DEFAULTS["worker.audio_bitrate_kbps"]
        )
        # auto: on when the worker device exists (scripts/create_worker_device.py),
        # silently off otherwise; true: on, and say in the room when it can't be;
        # false: off even with a worker device. The bot resolves auto at start.
        raw_e2ee = os.environ.get("WORKER_E2EE")
        if raw_e2ee is None:
            raw_e2ee = self._toml_get("worker", "e2ee")
        if raw_e2ee is None:
            raw_e2ee = self.DEFAULTS["worker.e2ee"]
        e2ee_norm = str(raw_e2ee).strip().lower()
        if e2ee_norm == "auto":
            self.WORKER_E2EE_MODE = "auto"
        elif e2ee_norm in {"1", "true", "yes", "on"}:
            self.WORKER_E2EE_MODE = "true"
        elif e2ee_norm in {"0", "false", "no", "off"}:
            self.WORKER_E2EE_MODE = "false"
        else:
            raise ValueError(f"WORKER_E2EE/worker.e2ee must be auto, true or false, got: {raw_e2ee!r}")
        # Calls the bot can be in at the same time, one per room (at least 1).
        self.WORKER_MAX_CALLS = max(1, self._get_nonnegative_int(
            "WORKER_MAX_CALLS", "worker", "max_calls", self.DEFAULTS["worker.max_calls"]
        ))
        # Leave a call nobody else is in after this many seconds (also when nobody
        # came after `join`); the queue stays for the next `join`.
        self.LEAVE_WHEN_ALONE = self._get_bool(
            "LEAVE_WHEN_ALONE", "worker", "leave_when_alone", self.DEFAULTS["worker.leave_when_alone"]
        )
        self.LEAVE_WHEN_ALONE_SECONDS = self._get_nonnegative_float(
            "LEAVE_WHEN_ALONE_SECONDS", "worker", "leave_when_alone_seconds",
            self.DEFAULTS["worker.leave_when_alone_seconds"],
        )
        # track_started/track_finished room events for the companion scrobbler bot.
        # Off by default: two extra sends per track count against the homeserver's
        # rate limit, which delays command replies after a few quick skips.
        self.SCROBBLER_EVENTS = self._get_bool(
            "SCROBBLER_EVENTS", "bot", "scrobbler_events", self.DEFAULTS["bot.scrobbler_events"]
        )
        if self.WORKER_MEMBERSHIP_MODE not in {"matrix2_auto", "matrix2", "legacy"}:
            raise ValueError(
                "WORKER_MEMBERSHIP_MODE/worker.membership_mode must be one of: matrix2_auto, matrix2, legacy"
            )

        self.PLAYLIST_MAX_TRACKS_PER_REQUEST = self._get_nonnegative_int(
            "PLAYLIST_MAX_TRACKS_PER_REQUEST",
            "playlist",
            "max_tracks_per_request",
            self.DEFAULTS["playlist.max_tracks_per_request"],
        )
        if self.PLAYLIST_MAX_TRACKS_PER_REQUEST < 1:
            raise ValueError("PLAYLIST_MAX_TRACKS_PER_REQUEST/playlist.max_tracks_per_request must be >= 1")

        self.PLAYLIST_BACKGROUND_LOAD_CONCURRENCY = self._get_nonnegative_int(
            "PLAYLIST_BACKGROUND_LOAD_CONCURRENCY",
            "playlist",
            "background_load_concurrency",
            self.DEFAULTS["playlist.background_load_concurrency"],
        )
        self.PROXY = self._get_str("PROXY", "audio", "proxy", self.DEFAULTS["audio.proxy"])

        if self.PLAYLIST_BACKGROUND_LOAD_CONCURRENCY < 1:
            raise ValueError(
                "PLAYLIST_BACKGROUND_LOAD_CONCURRENCY/playlist.background_load_concurrency must be >= 1"
            )

        missing = [
            key
            for key, value in [
                ("homeserver", self.MATRIX_HOMESERVER),
                ("user_id", self.MATRIX_USER_ID),
                ("access_token", self.MATRIX_ACCESS_TOKEN),
            ]
            if not value
        ]
        if missing:
            raise ValueError(
                "Missing in data/credentials.json: "
                + ", ".join(missing)
                + ". Run scripts/setup.py first (see the README)."
            )

    @staticmethod
    def _find_config_file() -> Path:
        """CONFIG_FILE, else config.toml, else config/config.toml (relative paths
        against the bot directory); scripts/_matrix.py:config_path uses the same order."""
        env = os.environ.get("CONFIG_FILE")
        if env:
            path = Path(env)
            return path if path.is_absolute() else ROOT / path
        for path in (ROOT / "config.toml", ROOT / "config" / "config.toml"):
            if path.is_file():
                return path
        return ROOT / "config" / "config.toml"

    @staticmethod
    def _load_toml_file(path: Path) -> dict[str, Any]:
        if not path.exists():
            return {}
        with path.open("rb") as handle:
            data = tomllib.load(handle)
        if not isinstance(data, dict):
            return {}
        return data

    def _toml_get(self, *keys: str) -> Optional[Any]:
        cur: Any = self._toml
        for key in keys:
            if not isinstance(cur, dict):
                return None
            cur = cur.get(key)
            if cur is None:
                return None
        return cur

    def _get_str(self, env_name: str, section: str, key: str, default: Optional[str] = None) -> Optional[str]:
        from_env = os.environ.get(env_name)
        if from_env is not None:
            return from_env
        from_toml = self._toml_get(section, key)
        if from_toml is None:
            return default
        return str(from_toml)

    def _get_nonnegative_float(self, env_name: str, section: str, key: str, default: float) -> float:
        raw = os.environ.get(env_name)
        if raw is None:
            from_toml = self._toml_get(section, key)
            raw = str(from_toml) if from_toml is not None else None
        if raw is None:
            return default
        try:
            value = float(raw)
        except ValueError as exc:
            raise ValueError(f"{env_name}/{section}.{key} must be a float, got: {raw!r}") from exc
        if value < 0:
            raise ValueError(f"{env_name}/{section}.{key} must be >= 0, got: {value}")
        return value

    def _get_nonnegative_int(self, env_name: str, section: str, key: str, default: int) -> int:
        raw = os.environ.get(env_name)
        if raw is None:
            from_toml = self._toml_get(section, key)
            raw = str(from_toml) if from_toml is not None else None
        if raw is None:
            return default
        try:
            value = int(raw)
        except ValueError as exc:
            raise ValueError(f"{env_name}/{section}.{key} must be an integer, got: {raw!r}") from exc
        if value < 0:
            raise ValueError(f"{env_name}/{section}.{key} must be >= 0, got: {value}")
        return value

    def _get_bool(self, env_name: str, section: str, key: str, default: bool) -> bool:
        raw = os.environ.get(env_name)
        if raw is None:
            from_toml = self._toml_get(section, key)
            raw = str(from_toml) if from_toml is not None else None
        if raw is None:
            return default
        norm = raw.strip().lower()
        if norm in {"1", "true", "yes", "on"}:
            return True
        if norm in {"0", "false", "no", "off"}:
            return False
        raise ValueError(f"{env_name}/{section}.{key} must be a boolean-like value, got: {raw!r}")

    def _get_str_list(self, env_name: str, section: str, key: str) -> list[str]:
        from_env = os.environ.get(env_name)
        if from_env is not None:
            return [s.strip() for s in from_env.split(",") if s.strip()]
        from_toml = self._toml_get(section, key)
        if from_toml is None:
            return []
        if isinstance(from_toml, list):
            return [str(s) for s in from_toml if str(s).strip()]
        return [s.strip() for s in str(from_toml).split(",") if s.strip()]

    @classmethod
    def defaults_text(cls) -> str:
        lines = [
            "⚙️ Default config values",
            f"bot.name = {cls.DEFAULTS['bot.name']}",
            f"bot.command_prefix = {cls.DEFAULTS['bot.command_prefix']}",
            f"bot.history_limit = {cls.DEFAULTS['bot.history_limit']}",
            f"bot.auto_accept_invites = {str(cls.DEFAULTS['bot.auto_accept_invites']).lower()}",
            f"bot.scrobbler_events = {str(cls.DEFAULTS['bot.scrobbler_events']).lower()}",
            "bot.auto_accept_invites_from = [] (accept all when auto_accept_invites is true)",
            f"paths.audio_dir = {cls.DEFAULTS['paths.audio_dir']}",
            f"paths.saved_queues_file = {cls.DEFAULTS['paths.saved_queues_file']}",
            f"audio.auto_advance_buffer = {cls.DEFAULTS['audio.auto_advance_buffer']}",
            f"audio.preroll_silence = {cls.DEFAULTS['audio.preroll_silence']}",
            f"audio.normalize_audio = {str(cls.DEFAULTS['audio.normalize_audio']).lower()}",
            f"audio.fade_in_ms = {cls.DEFAULTS['audio.fade_in_ms']}",
            f"audio.volume_percent = {cls.DEFAULTS['audio.volume_percent']}",
            "audio.cache_mode = size_lru | always_delete | never_delete",
            f"audio.cache_max_bytes = {cls.DEFAULTS['audio.cache_max_bytes']} (1GB)",
            f"audio.cache_delete_after_playback = {str(cls.DEFAULTS['audio.cache_delete_after_playback']).lower()}",
            f"audio.cache_delete_on_shutdown = {str(cls.DEFAULTS['audio.cache_delete_on_shutdown']).lower()}",
            "audio.search_mode = fast | accurate",
            f"audio.search_timeout_seconds = {cls.DEFAULTS['audio.search_timeout_seconds']}",
            f"audio.extractor_retries = {cls.DEFAULTS['audio.extractor_retries']}",
            f"audio.download_format = {cls.DEFAULTS['audio.download_format']} | wav | mp3 | ogg | m4a",
            "audio.audio_quality = best | medium | worst",
            f"audio.stream_first_idle = {str(cls.DEFAULTS['audio.stream_first_idle']).lower()}",
            f"audio.stream_prefetch_current = {str(cls.DEFAULTS['audio.stream_prefetch_current']).lower()}",
            (
                "audio.stream_retry_to_file_on_fail = "
                f"{str(cls.DEFAULTS['audio.stream_retry_to_file_on_fail']).lower()}"
            ),
            f"audio.proxy = \"\"",
            f"worker.max_restart_attempts = {cls.DEFAULTS['worker.max_restart_attempts']}",
            f"worker.heartbeat_interval_seconds = {cls.DEFAULTS['worker.heartbeat_interval_seconds']}",
            f"worker.skip_cooldown_seconds = {cls.DEFAULTS['worker.skip_cooldown_seconds']}",
            f"worker.stop_timeout_restart_threshold = {cls.DEFAULTS['worker.stop_timeout_restart_threshold']}",
            "worker.membership_mode = matrix2_auto | matrix2 | legacy",
            f"worker.stereo = {str(cls.DEFAULTS['worker.stereo']).lower()} (false = mono)",
            f"worker.audio_bitrate_kbps = {cls.DEFAULTS['worker.audio_bitrate_kbps']} (0 = LiveKit default)",
            f"worker.e2ee = {cls.DEFAULTS['worker.e2ee']} | true | false",
            f"worker.max_calls = {cls.DEFAULTS['worker.max_calls']} (calls at the same time, one per room)",
            f"worker.leave_when_alone = {str(cls.DEFAULTS['worker.leave_when_alone']).lower()}",
            f"worker.leave_when_alone_seconds = {cls.DEFAULTS['worker.leave_when_alone_seconds']}",
            f"worker.log_max_bytes = {cls.DEFAULTS['worker.log_max_bytes']}",
            f"worker.log_backups = {cls.DEFAULTS['worker.log_backups']}",
            f"playlist.max_tracks_per_request = {cls.DEFAULTS['playlist.max_tracks_per_request']}",
            f"playlist.background_load_concurrency = {cls.DEFAULTS['playlist.background_load_concurrency']}",
            f"logging.level = {cls.DEFAULTS['logging.level']} | DEBUG | WARNING | ERROR",
            f"logging.file = {cls.DEFAULTS['logging.file']}",
            f"logging.clean_enabled = {str(cls.DEFAULTS['logging.clean_enabled']).lower()}",
            f"logging.clean_file = {cls.DEFAULTS['logging.clean_file']}",
            (
                "logging.clean_filter_matrixrtc_noise = "
                f"{str(cls.DEFAULTS['logging.clean_filter_matrixrtc_noise']).lower()}"
            ),
            f"logging.max_bytes = {cls.DEFAULTS['logging.max_bytes']}",
            f"logging.backups = {cls.DEFAULTS['logging.backups']}",
            f"ui.show_progress_messages = {str(cls.DEFAULTS['ui.show_progress_messages']).lower()}",
            f"ui.rich_formatting = {str(cls.DEFAULTS['ui.rich_formatting']).lower()}",
            f"ui.quiet_mode = {str(cls.DEFAULTS['ui.quiet_mode']).lower()}",
            f"audio.cache_max_bytes minimum in size_lru mode = {MIN_AUDIO_CACHE_MAX_BYTES} (200MB)",
        ]
        return "\n".join(lines)
