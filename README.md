# Nemotron 3 VoiceChat — browser demo

Talk to `nvidia/nemotron-voicechat` from a web page. It is a full-duplex
speech-to-speech model: it listens while it speaks, so you can interrupt it
mid-sentence and it yields, the way a person does.

```bash
uv run server.py
```

Then open <http://localhost:8777> and press **Start talking**.

`uv` installs `aiohttp` on the fly from the inline script header — there is no
virtualenv to create and nothing to `pip install`.

## Wear headphones

The mic stays open while the agent talks. Browser echo cancellation is on, but on
laptop speakers the model still hears enough of itself to interrupt its own turn.

## How it connects

The hosted model is an **NVCF function**, not a `/v1/models` entry — the gateway
routes on a `function-id` header:

```
wss://grpc.nvcf.nvidia.com/v1/realtime
  Authorization: Bearer $NVIDIA_API_KEY
  function-id:   42c86b5f-545a-4b2f-a83b-90fd71da9912   # ai-nemotron-voicechat
```

A browser's `WebSocket` constructor cannot set headers, so `server.py` is a thin
proxy: it serves the page and pipes frames to NVIDIA, adding auth on the way out.
The API key never reaches the browser. Everything else — `session.update`, audio
framing, transcripts — is spoken by the page itself, so the protocol stays visible
in the **Protocol events** panel.

The key is read from `$NVIDIA_API_KEY`, else `./.env`, else `../innate-os/.env`.

## Audio path

PCM16 mono, 24 kHz, base64, both directions, in ~80 ms frames.

```
mic → AudioWorklet → resample to 24k → Int16 → base64 → input_audio_buffer.append
                                                             ↓
speakers ← AudioWorklet ring ← resample from 24k ← Int16 ← response.output_audio.delta
```

Rate conversion happens on the main thread — one resampler per direction — so the
worklets stay trivial. If the browser honours a 24 kHz `AudioContext` (Chrome and
Firefox do) the resamplers are a pass-through.

## Two things the published API reference does not mention

Both were found by running the endpoint, and both shape the client:

1. **The output audio stream is continuous.** `response.output_audio.delta` arrives
   ~12×/s for the entire session, silence between turns included — not just while
   the agent is talking. So playback is a ring buffer that is always draining, and
   "time to first audio" is not a meaningful latency metric. The stat shown is
   `speech_stopped` → first agent transcript token.

   Because the stream never stops, any lag from a network hiccup would be permanent.
   `playback-processor.js` caps the buffer at 1 s and skips forward past that,
   trading a glitch for bounded conversational delay.

2. **`.done` transcript events carry an empty string.** Both
   `response.output_audio_transcript.done` and `response.output_text.done` arrive
   with `""`, so the transcript has to be accumulated from the `delta` events.
   `response.output_text.*` duplicates `response.output_audio_transcript.*`; the
   page ignores the former to avoid printing everything twice.

## Self-hosting

To point at a local NIM container instead of the hosted function:

```bash
uv run server.py --ws-url ws://localhost:9000/v1/realtime --function-id ""
```

## Files

| File | Role |
|---|---|
| `server.py` | Static server + authenticating WebSocket proxy |
| `static/index.html` | UI |
| `static/app.js` | Protocol, audio plumbing, transcript |
| `static/capture-processor.js` | Mic → 80 ms frames |
| `static/playback-processor.js` | Agent audio jitter buffer with lag cap |
