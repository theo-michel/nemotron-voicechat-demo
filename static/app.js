const WIRE_RATE = 24000; // protocol is PCM16 mono @ 24 kHz in both directions
const FRAME_MS = 80;

const el = (id) => document.getElementById(id);
const ui = {
  connect: el('connect'),
  mute: el('mute'),
  flush: el('flush'),
  status: el('status'),
  orb: el('orb'),
  micBar: el('mic-bar'),
  agentBar: el('agent-bar'),
  turn: el('turn'),
  persona: el('persona'),
  presets: el('presets'),
  transcript: el('transcript'),
  log: el('log'),
  statLatency: el('stat-latency'),
  statBuffer: el('stat-buffer'),
  statSent: el('stat-sent'),
  statRecv: el('stat-recv'),
  upstream: el('upstream'),
};

const state = {
  ws: null,
  ctx: null,
  stream: null,
  capture: null,
  playback: null,
  upsampler: null,
  downsampler: null,
  sending: false,
  muted: false,
  connected: false,
  bubbles: new Map(),
  replyClock: 0,
  sent: 0,
  recv: 0,
};

/* ---------- utilities ---------- */

// Linear resampler that keeps its phase and last sample across buffers, so
// consecutive chunks join without a click.
class Resampler {
  constructor(inRate, outRate) {
    this.ratio = inRate / outRate;
    this.pos = 0;
    this.prev = 0;
  }

  process(x) {
    if (this.ratio === 1) return x;
    const n = x.length;
    if (n === 0) return x;
    const out = [];
    let t = this.pos;
    while (t < n - 1) {
      const i = Math.floor(t);
      const frac = t - i;
      const a = i < 0 ? this.prev : x[i];
      const b = i + 1 < 0 ? this.prev : x[i + 1];
      out.push(a + (b - a) * frac);
      t += this.ratio;
    }
    this.prev = x[n - 1];
    this.pos = t - n;
    return Float32Array.from(out);
  }
}

function b64encode(bytes) {
  let s = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    s += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
  }
  return btoa(s);
}

function b64decode(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function floatToPcm16(f32) {
  const pcm = new Int16Array(f32.length);
  for (let i = 0; i < f32.length; i++) {
    const v = Math.max(-1, Math.min(1, f32[i]));
    pcm[i] = v < 0 ? v * 0x8000 : v * 0x7fff;
  }
  return pcm;
}

function pcm16ToFloat(bytes) {
  const pcm = new Int16Array(bytes.buffer, bytes.byteOffset, bytes.byteLength >> 1);
  const f32 = new Float32Array(pcm.length);
  for (let i = 0; i < pcm.length; i++) f32[i] = pcm[i] / 0x8000;
  return f32;
}

const uuid = () =>
  crypto.randomUUID ? crypto.randomUUID() : `evt_${Math.random().toString(36).slice(2)}`;

/* ---------- logging + transcript ---------- */

function log(kind, text) {
  const row = document.createElement('div');
  row.className = `log-row log-${kind}`;
  const time = new Date().toLocaleTimeString('en-GB', { hour12: false });
  row.textContent = `${time}  ${text}`;
  ui.log.appendChild(row);
  while (ui.log.childElementCount > 400) ui.log.removeChild(ui.log.firstChild);
  ui.log.scrollTop = ui.log.scrollHeight;
}

function bubble(key, role) {
  let entry = state.bubbles.get(key);
  if (entry) return entry;

  const wrap = document.createElement('div');
  wrap.className = `bubble ${role}`;
  const who = document.createElement('div');
  who.className = 'who';
  who.textContent = role === 'user' ? 'You' : 'Nemotron';
  const body = document.createElement('div');
  body.className = 'body';
  wrap.append(who, body);
  ui.transcript.appendChild(wrap);
  ui.transcript.scrollTop = ui.transcript.scrollHeight;

  entry = { wrap, body, text: '' };
  state.bubbles.set(key, entry);
  return entry;
}

function appendText(key, role, delta) {
  if (!delta) return;
  const entry = bubble(key, role);
  entry.text += delta;
  entry.body.textContent = entry.text;
  ui.transcript.scrollTop = ui.transcript.scrollHeight;
}

function finishText(key, role, full) {
  const entry = bubble(key, role);
  if (full) {
    entry.text = full;
    entry.body.textContent = full;
  }
  entry.wrap.classList.add('done');
  state.bubbles.delete(key);
  ui.transcript.scrollTop = ui.transcript.scrollHeight;
}

function setStatus(text, cls) {
  ui.status.textContent = text;
  ui.status.className = `pill ${cls}`;
}

function setTurn(text, cls) {
  ui.turn.textContent = text;
  ui.turn.className = `turn ${cls}`;
}

/* ---------- audio ---------- */

async function setupAudio() {
  state.stream = await navigator.mediaDevices.getUserMedia({
    audio: {
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
      channelCount: 1,
    },
  });

  const ctx = new AudioContext({ sampleRate: WIRE_RATE, latencyHint: 'interactive' });
  await ctx.resume();
  state.ctx = ctx;

  await ctx.audioWorklet.addModule('/static/capture-processor.js');
  await ctx.audioWorklet.addModule('/static/playback-processor.js');

  state.downsampler = new Resampler(ctx.sampleRate, WIRE_RATE);
  state.upsampler = new Resampler(WIRE_RATE, ctx.sampleRate);
  if (ctx.sampleRate !== WIRE_RATE) {
    log('warn', `context runs at ${ctx.sampleRate} Hz — resampling to/from ${WIRE_RATE} Hz`);
  }

  const src = ctx.createMediaStreamSource(state.stream);
  state.capture = new AudioWorkletNode(ctx, 'capture-processor', {
    numberOfInputs: 1,
    numberOfOutputs: 0,
    processorOptions: { frameMs: FRAME_MS },
  });
  state.capture.port.onmessage = onCaptureMessage;
  src.connect(state.capture);

  state.playback = new AudioWorkletNode(ctx, 'playback-processor', {
    numberOfInputs: 0,
    numberOfOutputs: 1,
    outputChannelCount: [1],
    processorOptions: { capacitySeconds: 30, maxLagSeconds: 1.0 },
  });
  state.playback.port.onmessage = onPlaybackMessage;
  state.playback.connect(ctx.destination);
}

function onCaptureMessage(e) {
  const d = e.data;
  if (d.type === 'level') {
    ui.micBar.style.transform = `scaleX(${Math.min(1, d.peak * 3.2)})`;
    return;
  }
  if (d.type !== 'audio' || !state.sending) return;

  const wire = state.downsampler.process(d.frame);
  if (!wire.length) return;
  const pcm = floatToPcm16(wire);
  send({
    type: 'input_audio_buffer.append',
    event_id: uuid(),
    audio: b64encode(new Uint8Array(pcm.buffer)),
  });
  state.sent++;
  if ((state.sent & 7) === 0) ui.statSent.textContent = state.sent;
}

function onPlaybackMessage(e) {
  const d = e.data;
  if (d.type !== 'state') return;
  ui.agentBar.style.transform = `scaleX(${Math.min(1, d.peak * 3.2)})`;
  ui.orb.style.setProperty('--level', Math.min(1, d.peak * 2.6).toFixed(3));
  ui.statBuffer.textContent = `${Math.round(d.bufferedMs)} ms`;
}

function playAudio(b64) {
  const f32 = pcm16ToFloat(b64decode(b64));
  const frame = state.upsampler.process(f32);
  if (!frame.length) return;
  const copy = Float32Array.from(frame);
  state.playback.port.postMessage({ type: 'push', frame: copy }, [copy.buffer]);
}

function flushPlayback() {
  state.playback?.port.postMessage({ type: 'flush' });
  ui.statBuffer.textContent = '0 ms';
}

/* ---------- protocol ---------- */

function send(msg) {
  if (state.ws?.readyState === WebSocket.OPEN) state.ws.send(JSON.stringify(msg));
}

function sendSessionUpdate() {
  const instructions = ui.persona.value.trim();
  const session = {
    audio: {
      input: { format: { type: 'audio/pcm', rate: WIRE_RATE } },
      output: { format: { type: 'audio/pcm', rate: WIRE_RATE } },
    },
    tools: [],
  };
  if (instructions) session.instructions = instructions;
  send({ type: 'session.update', event_id: uuid(), session });
  log('tx', 'session.update');
}

function beginSending() {
  if (state.sending) return;
  state.sending = true;
  setStatus('live', 'ok');
  setTurn('listening', 'listen');
  log('info', 'microphone streaming');
}

function handle(evt) {
  const t = evt.type;
  state.recv++;
  if ((state.recv & 7) === 0) ui.statRecv.textContent = state.recv;

  switch (t) {
    // The audio stream is continuous — silence between turns included — so these
    // arrive ~12/s for the whole session and never belong in the log.
    case 'response.output_audio.delta': {
      const b64 = evt.delta ?? evt.audio;
      if (b64) playAudio(b64);
      return;
    }
    case 'response.output_audio_transcript.delta':
      if (state.replyClock) {
        ui.statLatency.textContent = `${Math.round(performance.now() - state.replyClock)} ms`;
        state.replyClock = 0;
      }
      appendText(evt.response_id ?? evt.item_id ?? 'agent', 'agent', evt.delta ?? evt.text);
      return;
    case 'conversation.item.input_audio_transcription.delta':
      appendText(evt.item_id ?? 'user', 'user', evt.delta ?? evt.text);
      return;
    // Mirrors output_audio_transcript; kept off-screen so text is not doubled.
    case 'response.output_text.delta':
    case 'response.output_text.done':
      return;
  }

  log('rx', t);

  switch (t) {
    case 'session.created':
      sendSessionUpdate();
      setTimeout(beginSending, 1200); // fallback if session.updated never lands
      break;
    case 'session.updated':
      beginSending();
      break;
    case 'input_audio_buffer.speech_started':
      setTurn('you are speaking', 'user');
      break;
    case 'input_audio_buffer.speech_stopped':
      state.replyClock = performance.now();
      setTurn('thinking', 'think');
      break;
    case 'response.created':
      setTurn('Nemotron speaking', 'agent');
      break;
    case 'conversation.item.input_audio_transcription.completed':
      finishText(evt.item_id ?? 'user', 'user', evt.transcript);
      break;
    case 'response.output_audio_transcript.done':
      finishText(evt.response_id ?? evt.item_id ?? 'agent', 'agent', evt.transcript);
      break;
    case 'response.done':
      setTurn('listening', 'listen');
      break;
    case 'response.function_call_arguments.done':
      log('warn', `tool call requested: ${evt.name}(${evt.arguments})`);
      break;
    case 'error': {
      const e = evt.error ?? {};
      log('err', `${e.code ?? 'error'}: ${e.message ?? JSON.stringify(evt)}`);
      setStatus(e.code ?? 'error', 'bad');
      break;
    }
    case 'session.end':
      log('info', `session.end ${JSON.stringify(evt).slice(0, 300)}`);
      break;
  }
}

/* ---------- lifecycle ---------- */

function openSocket() {
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  const ws = new WebSocket(`${proto}://${location.host}/ws`);
  state.ws = ws;

  ws.onopen = () => log('info', 'proxy connected');
  ws.onmessage = (e) => {
    if (typeof e.data !== 'string') return;
    let evt;
    try {
      evt = JSON.parse(e.data);
    } catch {
      return log('warn', 'non-JSON frame');
    }
    handle(evt);
  };
  ws.onerror = () => log('err', 'websocket error');
  ws.onclose = (e) => {
    log('info', `socket closed (${e.code})`);
    if (state.connected) stop();
  };
}

async function start() {
  ui.connect.disabled = true;
  setStatus('connecting', 'warn');
  try {
    await setupAudio();
  } catch (err) {
    setStatus('mic denied', 'bad');
    log('err', `microphone: ${err.message}`);
    ui.connect.disabled = false;
    return;
  }
  state.connected = true;
  ui.connect.disabled = false;
  ui.connect.textContent = 'Hang up';
  ui.connect.classList.add('danger');
  ui.mute.disabled = false;
  ui.flush.disabled = false;
  ui.persona.disabled = true;
  ui.presets.disabled = true;
  openSocket();
}

function stop() {
  state.connected = false;
  state.sending = false;
  if (state.ws?.readyState === WebSocket.OPEN) {
    send({ type: 'session.close', event_id: uuid() });
    state.ws.close();
  }
  state.ws = null;
  state.stream?.getTracks().forEach((t) => t.stop());
  state.capture?.disconnect();
  state.playback?.disconnect();
  state.ctx?.close();
  state.ctx = state.capture = state.playback = state.stream = null;

  ui.connect.textContent = 'Start talking';
  ui.connect.classList.remove('danger');
  ui.connect.disabled = false;
  ui.mute.disabled = true;
  ui.flush.disabled = true;
  ui.persona.disabled = false;
  ui.presets.disabled = false;
  ui.micBar.style.transform = 'scaleX(0)';
  ui.agentBar.style.transform = 'scaleX(0)';
  ui.orb.style.setProperty('--level', '0');
  setStatus('idle', '');
  setTurn('not connected', '');
  state.bubbles.clear();
  state.replyClock = 0;
}

ui.connect.addEventListener('click', () => (state.connected ? stop() : start()));

ui.mute.addEventListener('click', () => {
  state.muted = !state.muted;
  state.capture?.port.postMessage({ type: 'mute', value: state.muted });
  ui.mute.textContent = state.muted ? 'Unmute' : 'Mute';
  ui.mute.classList.toggle('active', state.muted);
});

ui.flush.addEventListener('click', () => {
  flushPlayback();
  log('info', 'playback buffer flushed');
});

ui.presets.addEventListener('change', () => {
  if (ui.presets.value) ui.persona.value = ui.presets.value;
});

el('clear-log').addEventListener('click', () => (ui.log.textContent = ''));

fetch('/config')
  .then((r) => r.json())
  .then((c) => {
    ui.upstream.textContent = `${c.model} · ${c.upstream}`;
  })
  .catch(() => {});

window.addEventListener('beforeunload', () => state.connected && stop());
