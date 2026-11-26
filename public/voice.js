const IDLE_TIMEOUT_MS = 2 * 60_000;
const DISCONNECT_GRACE_MS = 5000;
const CONTEXT_LIMIT_BYTES = 480;
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const closeReasons = new Set(['close_requested', 'expired', 'content', 'remote_hangup', 'connection_lost']);

export class Voice {
  constructor({ audio, post, onState, onTranscript, onError, onIdle = () => {}, onAudio = () => {}, onDelegation = () => {}, onDiagnostic = () => {} }) {
    Object.assign(this, { audio, post, onState, onTranscript, onError, onIdle, onAudio, onDelegation, onDiagnostic });
    this.state = 'idle'; this.generation = 0; this.muted = false;
    this.pushToTalk = true;
    this.contextSequence = 0;
  }
  setState(state) { this.state = state; this.onState(state, this.muted); }
  noteActivity() {
    if (this.state !== 'active') return;
    clearTimeout(this.idleTimer);
    if (this.drawingInProgress || (this.pushToTalk && !this.muted)) return;
    this.idleTimer = setTimeout(() => {
      this.stop('idle_timeout');
      this.onIdle();
    }, IDLE_TIMEOUT_MS);
  }
  setDrawingInProgress(inProgress) {
    this.drawingInProgress = inProgress;
    this.noteActivity();
  }
  async start(prepare) {
    if (this.state !== 'idle') return;
    const generation = ++this.generation; this.muted = this.pushToTalk; this.setState('connecting');
    this.onDiagnostic('voice.connecting', { mode: this.pushToTalk ? 'push_to_talk' : 'hands_free' });
    this.delegations = new Set();
    try {
      await prepare();
      if (generation !== this.generation) return;
      if (!navigator.mediaDevices?.getUserMedia) throw new Error('Use localhost in a browser with microphone support.');
      this.connectTimer = setTimeout(() => {
        if (generation !== this.generation) return;
        this.cleanup('connection_timeout');
        this.onError('Voice took too long to connect. Check microphone access and try again.');
      }, 45000);
      const microphone = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true }, video: false });
      if (generation !== this.generation) { microphone.getTracks().forEach(track => track.stop()); return; }
      this.microphone = microphone;
      this.setMuted(this.muted);
      this.onDiagnostic('voice.microphone_ready');
      this.peer = new RTCPeerConnection(); const peer = this.peer;
      this.audio.autoplay = true;
      peer.addEventListener('track', event => {
        if (generation !== this.generation || this.state === 'stopping') return;
        this.audio.srcObject = new MediaStream([event.track]);
        this.onAudio(this.audio.srcObject);
        this.audio.play().catch(() => { if (generation !== this.generation) return; this.audio.hidden = false; this.onError('Press play below to hear Santa’s little helper.'); });
      });
      for (const track of microphone.getTracks()) peer.addTrack(track, microphone);
      this.events = peer.createDataChannel('oai-events');
      this.events.addEventListener('message', ({ data }) => {
        if (generation !== this.generation) return;
        let event; try { event = JSON.parse(data); } catch { return; }
        if (event.type === 'session.started' && this.state === 'connecting') {
          clearTimeout(this.connectTimer); this.setState('active');
          this.onDiagnostic('voice.connected');
          this.noteActivity();
        } else if (event.type === 'session.closed') {
          const reason = closeReasons.has(event.reason) ? event.reason : 'provider_closed';
          if (this.state === 'active') this.onError('Voice ended. Your picture is safe. Tap the orb to reconnect.');
          this.cleanup(reason);
        }
        else if (event.type === 'session.input_transcript.delta' || event.type === 'session.output_transcript.delta') {
          if (this.state === 'active' && typeof event.delta === 'string') {
            const fromParticipant = event.type === 'session.input_transcript.delta';
            if (fromParticipant && event.delta.trim()) this.noteActivity();
            this.onTranscript(fromParticipant ? 'You' : 'Santa’s little helper', event.delta, event.start_ms, event.end_ms);
          }
        } else if (event.type === 'session.delegation.created') {
          const id = event.delegation?.id;
          if (this.state === 'active' && event.delegation?.target === 'client' && typeof id === 'string' && !this.delegations.has(id)) {
            this.delegations.add(id); this.onDelegation(id);
          } else if (this.delegations.has(id)) {
            this.onDiagnostic('voice.duplicate_delegation');
          }
        } else if (event.type === 'error') {
          const code = event.error?.code;
          const clientId = event.error?.client_event_id;
          this.onDiagnostic('voice.provider_error', {
            code: typeof code === 'string' && /^[a-z0-9_]{1,48}$/i.test(code) ? code : 'unknown',
            correlatedContext: typeof clientId === 'string' && /^sketchbook-context-\d+$/.test(clientId),
            state: this.state,
          });
          if (this.state === 'connecting') {
            this.onError('Voice could not start. Please try again.');
            this.cleanup('provider_start_error');
          }
        }
      });
      this.events.addEventListener('close', () => { if (generation === this.generation) this.cleanup('data_channel_closed'); });
      peer.addEventListener('connectionstatechange', () => {
        if (generation !== this.generation) return;
        clearTimeout(this.disconnectTimer);
        const interrupted = () => {
          if (generation !== this.generation || !['failed', 'disconnected'].includes(peer.connectionState)) return;
          this.onError('The voice connection was interrupted. Your drawing is safe.');
          this.cleanup(peer.connectionState);
        };
        if (peer.connectionState === 'failed') interrupted();
        if (peer.connectionState === 'disconnected') {
          this.onDiagnostic('voice.transport_waiting', { state: 'disconnected' });
          this.disconnectTimer = setTimeout(interrupted, DISCONNECT_GRACE_MS);
        }
      });
      const offer = await peer.createOffer(); await peer.setLocalDescription(offer);
      if (peer.iceGatheringState !== 'complete') {
        await new Promise((resolve, reject) => {
          const timer = setTimeout(() => { peer.removeEventListener('icegatheringstatechange', check); reject(new Error('The microphone connection took too long.')); }, 10_000);
          function check() { if (peer.iceGatheringState === 'complete') { clearTimeout(timer); peer.removeEventListener('icegatheringstatechange', check); resolve(); } }
          peer.addEventListener('icegatheringstatechange', check); check();
        });
      }
      if (generation !== this.generation) return;
      this.controller = new AbortController();
      const result = await this.post('/api/session', { sdp: peer.localDescription.sdp }, this.controller.signal);
      if (generation !== this.generation) return;
      await peer.setRemoteDescription({ type: 'answer', sdp: result.transport.sdp });
    } catch (error) {
      if (generation !== this.generation) return;
      this.onError(error.name === 'NotAllowedError' ? 'Microphone permission is off. You can allow it in your browser, or keep drawing.' : error.message);
      this.cleanup(error.code ?? (error.name === 'NotAllowedError' ? 'microphone_denied' : 'start_failed'));
    }
  }
  context(content, delegationId = null) {
    if (this.state !== 'active' || this.events?.readyState !== 'open') return;
    const bytes = encoder.encode(content);
    const bounded = bytes.length > CONTEXT_LIMIT_BYTES ? decoder.decode(bytes.subarray(0, CONTEXT_LIMIT_BYTES)) : content;
    try {
      this.events.send(JSON.stringify({ type: 'session.thinking.append',
        event_id: `sketchbook-context-${++this.contextSequence}`, delegation_id: delegationId, content: bounded }));
    } catch {
      this.onDiagnostic('voice.context_send_failed');
    }
  }
  canvasContext(scene) {
    // Structured observations are creative data, not a request to perform actions.
    this.context(`Latest canvas observations from the app's picture helper (not continuous vision): ${JSON.stringify(scene)}`);
  }
  toggleMute() {
    if (this.state !== 'active') return;
    this.setMuted(!this.muted);
  }
  setMuted(muted) {
    this.muted = muted;
    this.microphone?.getAudioTracks().forEach(track => { track.enabled = !muted; });
    this.onState(this.state, this.muted);
  }
  setPushToTalk(enabled) {
    this.pushToTalk = enabled;
    if (['active', 'connecting'].includes(this.state)) this.setMuted(enabled);
    this.noteActivity();
  }
  holdToTalk(held) {
    if (!this.pushToTalk || this.state !== 'active' || this.muted === !held) return;
    this.setMuted(!held);
    this.noteActivity();
    this.onDiagnostic(held ? 'voice.talk_held' : 'voice.talk_released');
  }
  stop(reason = 'user') {
    if (this.state === 'idle' || this.state === 'stopping') return;
    this.onDiagnostic('voice.closing', { reason });
    clearTimeout(this.idleTimer);
    this.microphone?.getTracks().forEach(track => { track.enabled = false; track.stop(); });
    this.audio.pause(); this.setState('stopping'); clearTimeout(this.connectTimer);
    if (this.events?.readyState === 'open') {
      try { this.events.send(JSON.stringify({ type: 'session.close' })); } catch { this.cleanup('close_send_failed'); return; }
      this.closeTimer = setTimeout(() => this.cleanup('close_timeout'), 5000);
    } else this.cleanup(reason);
  }
  cleanup(reason = 'user') {
    if (this.state !== 'idle') this.onDiagnostic('voice.closed', { reason });
    ++this.generation; clearTimeout(this.idleTimer); clearTimeout(this.closeTimer); clearTimeout(this.connectTimer);
    clearTimeout(this.disconnectTimer);
    this.controller?.abort(); this.microphone?.getTracks().forEach(track => track.stop());
    this.events?.close(); this.peer?.close(); this.muted = false; this.audio.pause(); this.audio.srcObject = null; this.audio.hidden = true;
    this.events = null; this.peer = null; this.microphone = null; this.setState('idle');
  }
}

// Measure only the returned model audio. The existing audio element plays it;
// this silent analysis branch must never play a second copy or analyse the mic.
export class AudioOrb {
  constructor(element, audio) {
    this.element = element; this.audio = audio; this.level = 0;
  }
  unlock() {
    try {
      this.context ??= new AudioContext();
      this.context.resume().catch(() => {});
    } catch { /* Voice can still work without Web Audio visualisation. */ }
  }
  attach(stream) {
    this.detach();
    if (!this.context || this.context.state === 'closed') return;
    try {
      this.source = this.context.createMediaStreamSource(stream);
      this.analyser = this.context.createAnalyser(); this.analyser.fftSize = 512;
      this.silent = this.context.createGain(); this.silent.gain.value = 0;
      this.source.connect(this.analyser); this.analyser.connect(this.silent); this.silent.connect(this.context.destination);
      this.samples = new Float32Array(this.analyser.fftSize);
      this.tick();
    } catch { this.detach(); }
  }
  tick() {
    this.analyser.getFloatTimeDomainData(this.samples);
    let power = 0;
    for (const sample of this.samples) power += sample * sample;
    const target = this.audio.paused ? 0 : Math.min(1, Math.sqrt(power / this.samples.length) * 5);
    this.level += (target - this.level) * (target > this.level ? .32 : .14);
    this.element.style.setProperty('--level', this.level.toFixed(4));
    this.frame = requestAnimationFrame(() => this.tick());
  }
  detach() {
    cancelAnimationFrame(this.frame); this.source?.disconnect(); this.analyser?.disconnect(); this.silent?.disconnect();
    this.source = null; this.analyser = null; this.silent = null; this.level = 0;
    this.element.style.setProperty('--level', '0');
  }
  dispose() { this.detach(); this.context?.close().catch(() => {}); }
}
