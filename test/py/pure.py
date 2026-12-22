# Answers of the Python bot's pure functions for the inputs in stdin (parity.test.ts).
import json, sys, tomllib
from pathlib import Path

root = Path(sys.argv[1])
sys.path.insert(0, str(root))
from audio_queue import AudioQueue
from track_meta import extract_metadata, display_title, detect_source
from i18n import Translations
import spotify
from config import Config

inp = json.load(sys.stdin)
q = AudioQueue
out = {}
out["urls"] = [[q.normalize_media_url(u), q.looks_like_url(q.normalize_media_url(u)),
                q.is_single_video_url(q.normalize_media_url(u))] for u in inp["urls"]]
import hashlib
out["cache"] = [hashlib.md5(q.normalize_media_url(u).encode()).hexdigest()[:8] for u in inp["urls"]]
out["meta"] = [[list(extract_metadata(t)), display_title(t)] for t in inp["tracks"]]
out["source"] = [detect_source(u) for u in inp["urls"]]
tr = Translations(root / "locales")
out["languages"] = tr.languages
out["texts"] = {lang: {key: [tr.text(lang, key, **values) for values in inp["values"]] for key in sorted(tr.catalogs["en"])}
                for lang in tr.languages}
out["toml"] = {p.name: tomllib.loads(p.read_text(encoding="utf-8")) for p in sorted((root / "locales").glob("*.toml"))}
out["toml"]["config.example.toml"] = tomllib.loads((root / "config" / "config.example.toml").read_text(encoding="utf-8"))
out["spotify"] = [[spotify.is_spotify_link(u), spotify.parse_spotify_link(u)] for u in inp["spotify"]]
entities = []
for kind, html in inp["pages"]:
    try:
        item = spotify._parse_entity(kind, html)
        entities.append([item.kind, item.name, [[t.query, t.display] for t in item.tracks]])
    except spotify.SpotifyError as exc:
        entities.append(str(exc))
out["entities"] = entities
out["defaults"] = Config.defaults_text()
print(json.dumps(out))
