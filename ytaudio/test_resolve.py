import urllib.error

import pytest

from resolve import (
    COOLDOWN_S,
    FORMAT,
    STORABLE_TYPES,
    ResolveError,
    Unavailable,
    _duration_ms,
    _pick,
    _refuse_live,
    _total_of,
    cooldowns,
    expiry_of,
    probe,
    whole_range,
)


class _Response:
    def __init__(self, content_type, status=206, content_range=None):
        self.headers = {"content-type": content_type}
        if content_range:
            self.headers["content-range"] = content_range
        self.status = status

    def __enter__(self):
        return self

    def __exit__(self, *_):
        return False


def _opener(content_type, status=206, content_range=None):
    return lambda _request, timeout=None: _Response(content_type, status, content_range)


@pytest.fixture(autouse=True)
def _clear_cooldowns():
    cooldowns.clear()
    yield
    cooldowns.clear()


class TestExpiry:
    def test_honours_the_urls_own_expire(self):
        assert expiry_of("https://x/y?expire=1789703389&other=1") == 1789703389000

    def test_falls_back_when_the_url_states_none(self):
        assert expiry_of("https://x/y", now=0) == 30 * 60 * 1000

    def test_falls_back_when_the_expire_is_not_a_number(self):
        assert expiry_of("https://x/y?expire=soon", now=0) == 30 * 60 * 1000


class TestProbe:
    def test_accepts_audio_the_station_stores(self):
        assert probe("https://x/y", opener=_opener("audio/mp4")).content_type == "audio/mp4"

    def test_reads_the_whole_size_off_the_one_byte_it_asked_for(self):
        probed = probe("https://x/y", opener=_opener("audio/mp4", content_range="bytes 0-0/7552326"))
        assert probed.total_bytes == 7552326

    def test_reports_no_size_rather_than_guessing_one(self):
        assert probe("https://x/y", opener=_opener("audio/mp4")).total_bytes is None

    def test_refuses_webm_because_the_station_will_not_keep_it(self):
        with pytest.raises(ResolveError) as raised:
            probe("https://x/y", opener=_opener("audio/webm"))
        assert raised.value.code == "refused"
        assert "does not store" in raised.value.message

    def test_refuses_json_served_as_200(self):
        with pytest.raises(ResolveError) as raised:
            probe("https://x/y", opener=_opener("application/json", status=200))
        assert raised.value.code == "refused"

    def test_refuses_html(self):
        with pytest.raises(ResolveError) as raised:
            probe("https://x/y", opener=_opener("text/html", status=200))
        assert raised.value.code == "refused"

    def test_refuses_video_even_though_it_is_media(self):
        with pytest.raises(ResolveError) as raised:
            probe("https://x/y", opener=_opener("video/mp4"))
        assert raised.value.code == "refused"

    def test_refuses_an_upstream_that_says_nothing(self):
        with pytest.raises(ResolveError):
            probe("https://x/y", opener=_opener(""))

    def test_treats_403_as_a_refusal_rather_than_a_transport_fault(self):
        def opener(_request, timeout=None):
            raise urllib.error.HTTPError("https://x/y", 403, "Forbidden", {}, None)

        with pytest.raises(ResolveError) as raised:
            probe("https://x/y", opener=opener)
        assert raised.value.code == "refused"


class TestPick:
    def test_takes_an_audio_only_format(self):
        chosen = _pick({"requested_downloads": [{"url": "https://x", "vcodec": "none", "acodec": "opus"}]})
        assert chosen["acodec"] == "opus"

    def test_refuses_a_premuxed_stream_that_merely_carries_audio(self):
        with pytest.raises(Unavailable):
            _pick({"requested_downloads": [{"url": "https://x", "vcodec": "avc1", "acodec": "mp4a"}]})

    def test_refuses_a_format_with_no_audio(self):
        with pytest.raises(Unavailable):
            _pick({"requested_downloads": [{"url": "https://x", "vcodec": "none", "acodec": "none"}]})

    def test_refuses_a_format_with_no_url(self):
        with pytest.raises(Unavailable):
            _pick({"requested_downloads": [{"vcodec": "none", "acodec": "opus"}]})


class TestOnlyAFinishedRecord:
    @pytest.mark.parametrize(
        "info",
        [
            {"is_live": True},
            {"live_status": "is_live"},
            {"live_status": "is_upcoming"},
            {"live_status": "post_live"},
        ],
    )
    def test_a_broadcast_is_written_off(self, info):
        with pytest.raises(Unavailable):
            _refuse_live(info)

    @pytest.mark.parametrize("info", [{}, {"live_status": "not_live"}, {"live_status": "was_live"}, {"is_live": False}])
    def test_a_finished_file_passes(self, info):
        _refuse_live(info)


class TestDuration:
    def test_a_length_is_reported_in_milliseconds(self):
        assert _duration_ms({"duration": 212.5}) == 212500

    @pytest.mark.parametrize("duration", [None, "212", float("nan"), float("inf"), True, 0, -3])
    def test_an_unusable_length_is_unknown_rather_than_a_failure(self, duration):
        assert _duration_ms({"duration": duration}) is None


class TestCooldowns:
    def test_a_refused_format_rests(self):
        cooldowns.penalise("251", now=0)
        assert cooldowns.resting("251", now=1)

    def test_it_is_per_format_not_per_track(self):
        cooldowns.penalise("251", now=0)
        assert not cooldowns.resting("140", now=1)

    def test_it_expires(self):
        cooldowns.penalise("251", now=0)
        assert not cooldowns.resting("251", now=COOLDOWN_S + 1)


class TestTheStoreContract:
    def test_webm_is_not_storable(self):
        assert "audio/webm" not in STORABLE_TYPES

    def test_the_format_asks_for_a_storable_container(self):
        assert "ext=m4a" in FORMAT and "vcodec=none" in FORMAT


class TestWholeRange:
    def test_asks_for_the_whole_file_as_a_range(self):
        assert whole_range("https://h/videoplayback?itag=140&sig=AB%3D", 7552326) == "https://h/videoplayback?itag=140&sig=AB%3D&range=0-7552325"

    def test_leaves_the_signed_query_byte_for_byte(self):
        url = "https://h/videoplayback?expire=1&sig=A%2FB%3D%3D&lsig=x%3D"
        assert whole_range(url, 10).startswith(url)

    def test_replaces_a_range_rather_than_adding_a_second(self):
        assert whole_range("https://h/v?range=0-9&itag=140", 100) == "https://h/v?range=0-99&itag=140"

    def test_works_on_a_url_with_no_query(self):
        assert whole_range("https://h/v", 1) == "https://h/v?range=0-0"

    def test_parses_only_a_usable_total(self):
        assert _total_of("bytes 0-0/7552326") == 7552326
        assert _total_of("bytes 0-0/*") is None
        assert _total_of(None) is None
        assert _total_of("garbage") is None
