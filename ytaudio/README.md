# ytaudio

Audio-URL resolver sidecar for SUB/WAVE's YouTube Music (`ytmusic`) router source, adapted from `Radio_AI`'s `ytaudio` service.

- `GET /health` → `{"ok": true}`
- `POST /resolve` `{ "videoId": "..." }` → `{ "url", "expiresAt", "mimeType", "itag", "durationMs", "filesize" }`

Every resolve runs signed out with `yt-dlp`; the operator's cookie stays inside the `ytmusic` router plugin for catalog/library/playlist reads.
