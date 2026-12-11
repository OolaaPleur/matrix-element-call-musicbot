"""Artist/track metadata of a yt-dlp result, for chat messages and scrobbler events."""

import re
from typing import Optional
from urllib.parse import urlparse


def detect_source(url: str) -> str:
    host = (urlparse(url).netloc or "").lower()
    if host == "music.youtube.com":
        return "youtube_music"
    if host in {"youtube.com", "www.youtube.com", "youtu.be", "m.youtube.com"}:
        return "youtube"
    return "other"


_NOISE_RE = re.compile(
    r"\s*[\(\[][^)\]]*"
    r"(?:official|video|audio|lyrics?|hd|4k|"
    r"remaster(?:ed)?|live|music\s*video|mv|"
    r"visualizer|explicit|clean|extended)"
    r"[^)\]]*[\)\]]\s*",
    re.IGNORECASE,
)
_TOPIC_SUFFIX_RE = re.compile(r"\s*-\s*Topic\s*$", re.IGNORECASE)


def _clean_title(title: str) -> str:
    prev = None
    cur = title
    while prev != cur:
        prev = cur
        cur = _NOISE_RE.sub(" ", cur).strip()
    cur = _TOPIC_SUFFIX_RE.sub("", cur).strip()
    return cur.strip(" -")


def extract_metadata(yt_info: dict) -> tuple[str, str, str, str]:
    """Returns (artist, track, album, quality) where quality is 'high' or 'low'."""
    yt_artist = (yt_info.get("artist") or "").strip()
    yt_track  = (yt_info.get("track")  or "").strip()
    yt_album  = (yt_info.get("album")  or "").strip()
    if yt_artist and yt_track:
        return yt_artist, yt_track, yt_album, "high"

    title = (yt_info.get("title") or "").strip()
    if " - " in title:
        left, right = title.split(" - ", 1)
        artist = _TOPIC_SUFFIX_RE.sub("", left).strip()
        track = _clean_title(right)
        if artist and track:
            return artist, track, yt_album, "low"

    channel = (yt_info.get("channel") or yt_info.get("uploader") or "").strip()
    cleaned = _clean_title(title)
    if channel and cleaned:
        channel = _TOPIC_SUFFIX_RE.sub("", channel).strip()
        return channel, cleaned, yt_album, "low"

    return "", "", "", "low"


def display_title(track: Optional[dict]) -> str:
    """'Artist - Track' for chat messages (same metadata the scrobbler gets), else the raw title."""
    if not isinstance(track, dict):
        return ""
    artist, track_name, _album, _quality = extract_metadata(track)
    if artist and track_name:
        return f"{artist} - {track_name}"
    return str(track.get("title") or "")
