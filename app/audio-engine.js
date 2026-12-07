// app/audio-engine.js
let audioCtx;
let silentAudio = null;

function getSilentAudio() {
  if (silentAudio) return silentAudio;

  const sampleRate = 8000;
  const numSamples = sampleRate; // 1 segundo de silêncio
  const buffer = new ArrayBuffer(44 + numSamples);
  const view = new DataView(buffer);

  const writeStr = (offset, str) => {
    for (let i = 0; i < str.length; i++) view.setUint8(offset + i, str.charCodeAt(i));
  };

  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + numSamples, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate, true);
  view.setUint16(32, 1, true);
  view.setUint16(34, 8, true);
  writeStr(36, 'data');
  view.setUint32(40, numSamples, true);
  for (let i = 44; i < 44 + numSamples; i++) view.setUint8(i, 128);

  const blob = new Blob([buffer], { type: 'audio/wav' });
  silentAudio = new Audio(URL.createObjectURL(blob));
  silentAudio.loop = true;
  return silentAudio;
}
let masterGain, vozGain, playbackGain, metroGain;
let pitchShift; 
let currentTom = 0; 

let isPlaying = false;
let onSongEndCallback = null;

export function setOnSongEnd(callback) {
  onSongEndCallback = callback;
}
let schedulerTimerId = null;
let currentNoteTime = 0;
let currentBeatInBar = 0;

let songDuration = 0;
let startTime = 0;

let vozSource = null;
let playbackSource = null;

let currentSongId = null;
let cachedVozBuf = null;
let cachedPlaybackBuf = null;
let clickAgudoBuf = null;
let clickGraveBuf = null;

const scheduleAheadTime = 0.15;
const lookahead = 25;

function initAudioGraph() {
  if (audioCtx) return;

  audioCtx = Tone.context.rawContext;

  masterGain = audioCtx.createGain();
  masterGain.gain.value = 1.0;
  masterGain.connect(audioCtx.destination);

 // Configuração avançada do PitchShift para evitar a "voz duplicada" (eco)
  pitchShift = new Tone.PitchShift({ 
      pitch: currentTom,
      windowSize: 0.06, 
      wet: 1
  });
  Tone.connect(pitchShift, masterGain);

  vozGain = audioCtx.createGain();
  playbackGain = audioCtx.createGain();
  metroGain = audioCtx.createGain();

  Tone.connect(vozGain, pitchShift);
  Tone.connect(playbackGain, pitchShift);
  
  metroGain.connect(masterGain);
}

async function loadBufferFromUrl(url) {
  const resp = await fetch(url, { mode: 'cors' });
  const buf = await resp.arrayBuffer();
  return await audioCtx.decodeAudioData(buf);
}

function connectAndStartBuffer(buffer, when, gainNode, offset = 0) {
  const src = audioCtx.createBufferSource();
  src.buffer = buffer;
  src.connect(gainNode);
  src.start(when, offset);
  return src;
}

function secondsPerBeat(bpm) { return 60.0 / (Number(bpm) || 120); }

function scheduleClick(time, isAccent) {
  if (!clickAgudoBuf || !clickGraveBuf) return;
  const src = audioCtx.createBufferSource();
  src.buffer = isAccent ? clickAgudoBuf : clickGraveBuf;
  src.connect(metroGain);
  src.start(time);
}

function getSegmentAtTime(song, timeInSong) {
  // A CHAVE AQUI: O 'time' padrão agora é o offset da música, e não mais 0.
  // Isso salva as músicas que têm apenas 1 BPM!
  let activeSegment = { 
    time: Number(song.offset) || 0, 
    bpm: Number(song.bpm) || 120 
  };
  let nextSegment = null;

  if (song.bpmMap && song.bpmMap.length > 0) {
    for (let i = 0; i < song.bpmMap.length; i++) {
      // O + 0.01 é uma margem de segurança para evitar pular de bloco na cabeça do tempo
      if (timeInSong + 0.01 >= song.bpmMap[i].time) {
        activeSegment = song.bpmMap[i];
        nextSegment = song.bpmMap[i + 1] || null;
      } else {
        break;
      }
    }
  }
  return { activeSegment, nextSegment };
}

function scheduler(song, beatsPerBar) {
  let loopSafety = 0; 

  while (currentNoteTime < audioCtx.currentTime + scheduleAheadTime) {
    if (loopSafety++ > 50) break; 

    const isAccent = (currentBeatInBar % beatsPerBar === 0);
    scheduleClick(currentNoteTime, isAccent);

    // AJUSTE AQUI: Usamos o tempo absoluto (sem subtrair o offset de novo)
    const timeInSong = currentNoteTime - startTime; 

    if (timeInSong >= songDuration) break; // <-- ADICIONE ESTA LINHA

    const { activeSegment, nextSegment } = getSegmentAtTime(song, timeInSong);
    const secPerBeat = secondsPerBeat(activeSegment.bpm);

    let nextNoteTimeCandidate = currentNoteTime + secPerBeat;
    let nextTimeInSongCandidate = nextNoteTimeCandidate - startTime;

    if (nextSegment && nextTimeInSongCandidate >= nextSegment.time) {
      currentNoteTime = startTime + nextSegment.time;
      currentBeatInBar = 0; 
    } else {
      currentNoteTime = nextNoteTimeCandidate;
      currentBeatInBar = (currentBeatInBar + 1) % beatsPerBar;
    }
  }
}

export async function startAll(song) {
  if (isPlaying) return;
  
  await Tone.start();
  initAudioGraph();

  if (currentSongId !== song.id) {
    const baseUrl = "https://res.cloudinary.com/dahzww1gv/video/upload/v1/";
    const urlVoz = `${baseUrl}${song.id}-voz.mp3`;
    const urlPlayback = `${baseUrl}${song.id}-playback.mp3`;

    const [vozBuf, playbackBuf, agudoBuf, graveBuf] = await Promise.all([
      loadBufferFromUrl(urlVoz),
      loadBufferFromUrl(urlPlayback),
      loadBufferFromUrl('click-agudo.mp3'), 
      loadBufferFromUrl('click-grave.mp3')  
    ]);
    
    cachedVozBuf = vozBuf;
    cachedPlaybackBuf = playbackBuf;
    clickAgudoBuf = agudoBuf;
    clickGraveBuf = graveBuf;
    currentSongId = song.id;
  }

  songDuration = cachedPlaybackBuf.duration;

  const startAt = audioCtx.currentTime + 0.25;
  startTime = startAt;

  const beatsPerBar = parseInt(String(song.timeSignature).split('/')[0], 10) || 4;
  const offset = Number(song.offset) || 0;

  vozSource = connectAndStartBuffer(cachedVozBuf, startAt, vozGain);
  playbackSource = connectAndStartBuffer(cachedPlaybackBuf, startAt, playbackGain);

  playbackSource.onended = () => {
    if (isPlaying) {
      stopAll();
      if (typeof onSongEndCallback === 'function') {
        onSongEndCallback();
      }
    }
  };

  currentBeatInBar = 0;
  currentNoteTime = startAt + offset;

  schedulerTimerId = setInterval(() => scheduler(song, beatsPerBar), lookahead);
  isPlaying = true;
  getSilentAudio().play().catch(() => {});
}

export function seekTo(percent, song) {
  if (!isPlaying || !audioCtx) return;

  const offsetTime = (percent / 100) * songDuration;

  if (schedulerTimerId) { clearInterval(schedulerTimerId); schedulerTimerId = null; }
  try { vozSource && vozSource.stop(); } catch(e) {}
  if (playbackSource) playbackSource.onended = null;
  try { playbackSource && playbackSource.stop(); } catch(e) {}

  startTime = audioCtx.currentTime - offsetTime;

  vozSource = connectAndStartBuffer(cachedVozBuf, audioCtx.currentTime, vozGain, offsetTime);
  playbackSource = connectAndStartBuffer(cachedPlaybackBuf, audioCtx.currentTime, playbackGain, offsetTime);

  playbackSource.onended = () => {
    if (isPlaying) {
      stopAll();
      if (typeof onSongEndCallback === 'function') {
        onSongEndCallback();
      }
    }
  };

  const beatsPerBar = parseInt(String(song.timeSignature).split('/')[0], 10) || 4;
  const songOffset = Number(song.offset) || 0;
  
  // O tempo absoluto da música onde o slider parou
  const absoluteTimeInSong = offsetTime;

  if (absoluteTimeInSong >= songOffset) {
    const { activeSegment } = getSegmentAtTime(song, absoluteTimeInSong);
    const secPerBeat = secondsPerBeat(activeSegment.bpm);

    // Quanto tempo passou desde o início deste bloco de BPM
    const timeIntoSegment = absoluteTimeInSong - activeSegment.time;
    const nextBeatNumber = Math.ceil(timeIntoSegment / secPerBeat);
    
    // O próximo clique será no tempo exato do bloco + as batidas necessárias
    const nextBeatAbsoluteTime = activeSegment.time + (nextBeatNumber * secPerBeat);
    
    currentNoteTime = startTime + nextBeatAbsoluteTime;
    currentBeatInBar = nextBeatNumber % beatsPerBar;
    
  } else {
    // Se estiver no silêncio antes do offset, agenda para começar no offset
    currentBeatInBar = 0;
    currentNoteTime = startTime + songOffset;
  }

  schedulerTimerId = setInterval(() => scheduler(song, beatsPerBar), lookahead);
}

export async function togglePause() {
  if (!audioCtx) return "stopped";
  
  if (audioCtx.state === 'running') {
    await audioCtx.suspend(); 
    return "paused";
  } else if (audioCtx.state === 'suspended') {
    await audioCtx.resume(); 
    if (silentAudio) silentAudio.play().catch(() => {});
    return "playing";
  }
}

export function stopAll() {
  if (!audioCtx) return;
  if (schedulerTimerId) { clearInterval(schedulerTimerId); schedulerTimerId = null; }
  if (silentAudio) silentAudio.pause();
  try { vozSource && vozSource.stop(); } catch(e) {}
  if (playbackSource) playbackSource.onended = null;
  try { playbackSource && playbackSource.stop(); } catch(e) {}
  vozSource = null; playbackSource = null;
  isPlaying = false;
}

export function setVozVolume(v){ if (vozGain) vozGain.gain.value = v; }
export function setPlaybackVolume(v){ if (playbackGain) playbackGain.gain.value = v; }
export function setMetroVolume(v){ if (metroGain) metroGain.gain.value = v; }

export function setTom(semitons) {
  currentTom = semitons;
  if (pitchShift) {
    pitchShift.pitch = semitons;
  }
}

export function getDuration() { return songDuration; }
export function getCurrentTime() {
  if (!isPlaying || !audioCtx) return 0;
  const now = audioCtx.currentTime - startTime;
  return Math.max(0, Math.min(now, songDuration));
}

// ==========================================
// A PONTE PARA O IPHONE: Desbloqueio de Áudio
// ==========================================
export function unlockAudio() {
  // 1. Força a inicialização do Tone.js instantaneamente no clique
  if (typeof Tone !== 'undefined') {
      Tone.start();
  }
  
  // 2. Garante que o contexto nativo também acorde, caso já tenha sido criado
  if (audioCtx && audioCtx.state === 'suspended') {
      audioCtx.resume();
  }
}