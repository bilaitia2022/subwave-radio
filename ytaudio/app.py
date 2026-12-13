"""The audio-url sidecar's HTTP surface for YouTube Music."""

from __future__ import annotations

import asyncio
import os
from concurrent.futures import ThreadPoolExecutor

from fastapi import FastAPI
from fastapi.responses import JSONResponse
from pydantic import BaseModel

from resolve import ResolveError, Unavailable, resolve

app = FastAPI(title="subwave ytaudio", docs_url=None, redoc_url=None)

_WORKERS = int(os.environ.get("YTAUDIO_WORKERS", "4"))
_pool = ThreadPoolExecutor(max_workers=_WORKERS, thread_name_prefix="resolve")


class ResolveBody(BaseModel):
    videoId: str


@app.get("/health")
async def health() -> dict:
    return {"ok": True}


_STATUS = {
    "unavailable": 410,
    "needs-account": 403,
    "refused": 502,
    "cooling": 503,
    "upstream": 502,
}


@app.post("/resolve")
async def post_resolve(body: ResolveBody) -> JSONResponse:
    video_id = body.videoId.strip()
    if not video_id:
        return JSONResponse(status_code=400, content={"code": "config", "message": "videoId is required"})

    loop = asyncio.get_running_loop()
    try:
        found = await loop.run_in_executor(_pool, lambda: resolve(video_id))
    except Unavailable as error:
        return JSONResponse(status_code=410, content={"code": error.code, "message": error.message})
    except ResolveError as error:
        return JSONResponse(status_code=_STATUS.get(error.code, 502), content={"code": error.code, "message": error.message})

    return JSONResponse(
        content={
            "url": found.url,
            "expiresAt": found.expires_at_ms,
            "mimeType": found.mime_type,
            "itag": found.itag,
            "durationMs": found.duration_ms,
            "filesize": found.filesize,
        }
    )
