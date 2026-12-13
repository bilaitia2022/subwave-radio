# The audio-url resolver for YouTube Music (`ytmusic`).
# Adapted from Radio_AI's ytaudio sidecar (yt-dlp + FastAPI).
FROM python:3.13-slim

WORKDIR /srv

COPY ytaudio/requirements.txt ./requirements.txt
RUN pip install --no-cache-dir -r requirements.txt

COPY ytaudio/resolve.py ytaudio/app.py ./

RUN useradd --system --uid 10002 ytaudio
USER ytaudio

ENV YTAUDIO_PORT=9322
EXPOSE 9322
CMD ["sh", "-c", "uvicorn app:app --host 0.0.0.0 --port ${YTAUDIO_PORT}"]
