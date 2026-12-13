"""Turning a YouTube id into a plain HTTPS audio URL for the router."""

from __future__ import annotations

import math
import re
import time
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass

import yt_dlp

FORMAT = "bestaudio[ext=m4a][vcodec=none]"

STORABLE_TYPES = (
    "audio/mpeg",
    "audio/mp3",
    "audio/wav",
    "audio/x-wav",
    "audio/wave",
    "audio/ogg",
    "application/ogg",
    "audio/vorbis",
    "audio/flac",
    "audio/x-flac",
    "audio/mp4",
    "audio/m4a",
    "audio/x-m4a",
)

COOLDOWN_S = 10 * 60
PROBE_TIMEOUT_S = 10
DEFAULT_TTL_S = 30 * 60
_REFUSAL_TYPES = ("text/", "application/json", "application/xml", "text/xml")


class ResolveError(Exception):
    """A failure with a code the caller can act on rather than only report."""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


class Unavailable(ResolveError):
    """The upstream has no audio for this id and no alternative. Do not retry."""

    def __init__(self, message: str) -> None:
        super().__init__("unavailable", message)


class NeedsAccount(ResolveError):
    """This record plays only to a signed-in account: age-gated, members-only, Premium-only."""

    def __init__(self, message: str) -> None:
        super().__init__("needs-account", message)


_NEEDS_ACCOUNT = ("confirm your age", "age-restricted", "inappropriate for some users", "members-only", "music premium")
_BOT_CHECK = "not a bot"


@dataclass(frozen=True)
class Resolved:
    """Where a record's bytes are, and until when."""

    url: str
    expires_at_ms: int
    mime_type: str
    itag: str
    duration_ms: int | None
    filesize: int | None


class _Cooldowns:
    """Formats that refused us recently, and when to try them again."""

    def __init__(self) -> None:
        self._until: dict[str, float] = {}

    def penalise(self, itag: str, *, now: float | None = None) -> None:
        self._until[itag] = (now if now is not None else time.time()) + COOLDOWN_S

    def resting(self, itag: str, *, now: float | None = None) -> bool:
        until = self._until.get(itag)
        if until is None:
            return False
        if (now if now is not None else time.time()) >= until:
            del self._until[itag]
            return False
        return True

    def clear(self) -> None:
        self._until.clear()


cooldowns = _Cooldowns()


def expiry_of(url: str, *, now: float | None = None) -> int:
    """The URL's own expiry, in unix epoch milliseconds."""
    seconds = urllib.parse.parse_qs(urllib.parse.urlparse(url).query).get("expire")
    if seconds:
        try:
            return int(seconds[0]) * 1000
        except ValueError:
            pass
    return int(((now if now is not None else time.time()) + DEFAULT_TTL_S) * 1000)


@dataclass(frozen=True)
class Probe:
    """What one byte of the URL said about the rest of it."""

    content_type: str
    total_bytes: int | None


def _total_of(content_range: str | None) -> int | None:
    if not content_range or "/" not in content_range:
        return None
    total = content_range.rsplit("/", 1)[1].strip()
    return int(total) if total.isdigit() and int(total) > 0 else None


def whole_range(url: str, total_bytes: int) -> str:
    """Append range=0-<last> in the query so googlevideo serves at full speed."""
    last = f"0-{total_bytes - 1}"
    if "range=" in url:
        return re.sub(r"([?&])range=[^&]*", lambda m: f"{m.group(1)}range={last}", url, count=1)
    return f"{url}{'&' if '?' in url else '?'}range={last}"


def probe(url: str, *, opener=urllib.request.urlopen) -> Probe:
    """One byte, to verify the resolved URL serves audio rather than an error body."""
    request = urllib.request.Request(url, headers={"Range": "bytes=0-0"}, method="GET")
    try:
        with opener(request, timeout=PROBE_TIMEOUT_S) as response:
            content_type = (response.headers.get("content-type") or "").split(";")[0].strip().lower()
            total_bytes = _total_of(response.headers.get("content-range"))
            status = getattr(response, "status", 200)
    except urllib.error.HTTPError as error:
        if error.code in (403, 410):
            raise ResolveError("refused", f"the upstream refused the url with {error.code}") from error
        raise ResolveError("upstream", f"probing the url answered {error.code}") from error
    except Exception as error:
        raise ResolveError("upstream", f"could not probe the url: {error}") from error

    if status not in (200, 206):
        raise ResolveError("upstream", f"probing the url answered {status}")
    if not content_type:
        raise ResolveError("upstream", "the upstream did not say what it was serving")
    if content_type.startswith(_REFUSAL_TYPES):
        raise ResolveError("refused", f"the upstream answered {content_type} rather than audio")
    if not content_type.startswith("audio/"):
        raise ResolveError("refused", f"the upstream answered {content_type}, which is not audio")
    if content_type not in STORABLE_TYPES:
        raise ResolveError("refused", f"the upstream answered {content_type}, which the station does not store")
    return Probe(content_type=content_type, total_bytes=total_bytes)


def _pick(info: dict) -> dict:
    chosen = info.get("requested_downloads") or []
    formats = chosen or [info]
    for candidate in formats:
        if not candidate.get("url"):
            continue
        if candidate.get("vcodec") not in (None, "none"):
            continue
        if candidate.get("acodec") in (None, "none"):
            continue
        return candidate
    raise Unavailable("no audio-only format was offered for this record")


_NOT_A_RECORD = ("is_live", "is_upcoming", "post_live")


def _refuse_live(info: dict) -> None:
    if info.get("is_live") is True or info.get("live_status") in _NOT_A_RECORD:
        raise Unavailable("a live broadcast is not a record the station can keep")


def _duration_ms(info: dict) -> int | None:
    duration = info.get("duration")
    if isinstance(duration, bool) or not isinstance(duration, (int, float)):
        return None
    if not math.isfinite(duration) or duration <= 0:
        return None
    return int(duration * 1000)


def resolve(video_id: str, *, now: float | None = None) -> Resolved:
    """Resolve a YouTube video id to a plain HTTPS audio URL (signed out)."""
    options = {
        "format": FORMAT,
        "quiet": True,
        "no_warnings": True,
        "noplaylist": True,
        "simulate": True,
        "skip_download": True,
        "extract_flat": False,
    }

    url = f"https://music.youtube.com/watch?v={video_id}"
    try:
        with yt_dlp.YoutubeDL(options) as ydl:
            info = ydl.extract_info(url, download=False)
    except yt_dlp.utils.DownloadError as error:
        text = str(error)
        lowered = text.lower()
        if _BOT_CHECK in lowered:
            raise ResolveError("upstream", text) from error
        if any(phrase in lowered for phrase in _NEEDS_ACCOUNT):
            raise NeedsAccount(text) from error
        if "private" in lowered or "unavailable" in lowered or "removed" in lowered:
            raise Unavailable(text) from error
        raise ResolveError("upstream", text) from error
    except Exception as error:
        raise ResolveError("upstream", str(error)) from error

    if not info:
        raise Unavailable("the upstream returned nothing for this id")

    _refuse_live(info)
    chosen = _pick(info)
    itag = str(chosen.get("format_id") or "unknown")
    if cooldowns.resting(itag, now=now):
        raise ResolveError("cooling", f"format {itag} refused us recently and is resting")

    media_url = chosen["url"]
    try:
        probed = probe(media_url)
    except ResolveError as error:
        if error.code == "refused":
            cooldowns.penalise(itag, now=now)
        raise

    total = probed.total_bytes or chosen.get("filesize")
    fetchable = whole_range(media_url, int(total)) if total else media_url

    return Resolved(
        url=fetchable,
        expires_at_ms=expiry_of(media_url, now=now),
        mime_type=probed.content_type,
        itag=itag,
        duration_ms=_duration_ms(info),
        filesize=total or chosen.get("filesize_approx"),
    )
