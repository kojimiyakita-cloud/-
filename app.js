import { db } from './db.js';

// ---------- 定数・状態 ----------
const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
const SPEAKER_COLORS = 6;
const CLAUDE_MODEL = 'claude-opus-5-5';

const state = {
  notes: [],
  currentId: null,
  currentSpeaker: 0,
  search: '',
  inNoteSearch: '',
  rec: null, // 録音中のセッション
  fileJob: null, // ファイル文字起こしの処理中ジョブ
  starting: false, // マイク許可待ちなど、録音の開始処理中
};

const settings = {
  get lang() { return localStorage.getItem('koenote.lang') || 'ja-JP'; },
  set lang(v) { localStorage.setItem('koenote.lang', v); },
  get apiKey() { return localStorage.getItem('koenote.apiKey') || ''; },
  set apiKey(v) { v ? localStorage.setItem('koenote.apiKey', v) : localStorage.removeItem('koenote.apiKey'); },
  get model() { return localStorage.getItem('koenote.model') || 'onnx-community/whisper-small'; },
  set model(v) { localStorage.setItem('koenote.model', v); },
};

const $ = (id) => document.getElementById(id);
const el = {
  sidebar: $('sidebar'), noteList: $('noteList'), searchInput: $('searchInput'),
  emptyState: $('emptyState'), noteView: $('noteView'), supportHint: $('supportHint'),
  noteTitle: $('noteTitle'), noteMeta: $('noteMeta'),
  recBtn: $('recBtn'), pauseBtn: $('pauseBtn'), recTimer: $('recTimer'), recDot: $('recDot'),
  speakerButtons: $('speakerButtons'), addSpeakerBtn: $('addSpeakerBtn'), speakerControls: $('speakerControls'),
  inNoteSearch: $('inNoteSearch'), summaryBtn: $('summaryBtn'), exportBtn: $('exportBtn'), exportMenu: $('exportMenu'),
  deleteBtn: $('deleteBtn'), transcript: $('transcript'), summaryPanel: $('summaryPanel'), summaryBody: $('summaryBody'),
  closeSummary: $('closeSummary'), player: $('player'), audio: $('audio'), rateSelect: $('rateSelect'),
  settingsDialog: $('settingsDialog'), langSelect: $('langSelect'), apiKeyInput: $('apiKeyInput'), toast: $('toast'),
  modelSelect: $('modelSelect'), fileInput: $('fileInput'),
  fileProgress: $('fileProgress'), fileProgressText: $('fileProgressText'), fileProgressBar: $('fileProgressBar'),
  cancelFileBtn: $('cancelFileBtn'),
};

// ---------- ユーティリティ ----------
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);

function fmtTime(sec, withMs = false) {
  sec = Math.max(0, sec || 0);
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = Math.floor(sec % 60);
  const pad = (n, l = 2) => String(n).padStart(l, '0');
  if (withMs) return `${pad(h)}:${pad(m)}:${pad(s)},${pad(Math.floor((sec % 1) * 1000), 3)}`;
  return h ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

function fmtDate(ts) {
  const d = new Date(ts);
  return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function escapeHtml(s) {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function highlight(text, q) {
  const safe = escapeHtml(text);
  if (!q) return safe;
  const re = new RegExp(escapeHtml(q).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi');
  return safe.replace(re, (m) => `<mark>${m}</mark>`);
}

let toastTimer;
function toast(msg) {
  el.toast.textContent = msg;
  el.toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (el.toast.hidden = true), 3200);
}

function download(filename, content, type = 'text/plain;charset=utf-8') {
  const blob = content instanceof Blob ? content : new Blob([content], { type });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

const current = () => state.notes.find((n) => n.id === state.currentId);
const speakerName = (note, i) => note.speakers[i] ?? `話者${i + 1}`;
const save = (note) => { note.updatedAt = Date.now(); return db.putNote(note); };

// ---------- ノート一覧 ----------
function renderList() {
  const q = state.search.trim().toLowerCase();
  const notes = [...state.notes]
    .sort((a, b) => b.createdAt - a.createdAt)
    .filter((n) => !q || n.title.toLowerCase().includes(q) || n.segments.some((s) => s.text.toLowerCase().includes(q)));

  el.noteList.innerHTML = notes.length
    ? notes.map((n) => `
      <li data-id="${n.id}" class="${n.id === state.currentId ? 'active' : ''}">
        <div class="t">${escapeHtml(n.title)}</div>
        <div class="m">${fmtDate(n.createdAt)} ・ ${fmtTime(n.duration)}${n.transcribing ? ' ・ 文字起こし中' : n.summary ? ' ・ 要約あり' : ''}</div>
      </li>`).join('')
    : `<li class="empty-list">${q ? '一致するノートはありません' : 'まだノートはありません'}</li>`;
}

el.noteList.addEventListener('click', (e) => {
  const li = e.target.closest('li[data-id]');
  if (!li) return;
  if (state.rec || state.starting) return toast('録音中は他のノートを開けません');
  openNote(li.dataset.id);
  el.sidebar.classList.remove('open');
});

el.searchInput.addEventListener('input', () => { state.search = el.searchInput.value; renderList(); });

// ---------- ノート表示 ----------
async function openNote(id) {
  state.currentId = id;
  state.currentSpeaker = 0;
  state.inNoteSearch = '';
  el.inNoteSearch.value = '';
  const note = current();
  el.emptyState.hidden = true;
  el.noteView.hidden = false;
  el.noteTitle.value = note.title;
  el.summaryPanel.hidden = !note.summary || window.innerWidth <= 820;
  if (note.summary) renderSummary(note.summary);
  await loadAudio(note);
  renderNote();
  renderList();
}

async function loadAudio(note) {
  if (el.audio.src) URL.revokeObjectURL(el.audio.src);
  el.audio.removeAttribute('src');
  el.player.hidden = true;
  if (!note.hasAudio) return;
  const blob = await db.getAudio(note.id);
  if (blob) {
    el.audio.src = URL.createObjectURL(blob);
    el.audio.playbackRate = Number(el.rateSelect.value);
    el.player.hidden = false;
  }
}

function renderNote() {
  const note = current();
  if (!note) return;
  const recording = !!state.rec;
  el.noteMeta.textContent = `${fmtDate(note.createdAt)} ・ ${fmtTime(note.duration)} ・ ${note.segments.length}件`;
  el.recBtn.hidden = note.hasAudio && !recording;
  el.recBtn.textContent = recording ? '■ 停止' : '● 録音開始';
  el.recBtn.classList.toggle('recording', recording);
  el.pauseBtn.hidden = !recording;
  el.pauseBtn.textContent = state.rec?.paused ? '再開' : '一時停止';
  el.recDot.hidden = !recording || state.rec?.paused;
  el.recTimer.hidden = !recording && !note.hasAudio && !note.segments.length;
  if (!recording) el.recTimer.textContent = fmtTime(note.duration);
  [el.summaryBtn, el.exportBtn, el.deleteBtn].forEach((b) => (b.disabled = recording));
  const job = state.fileJob?.noteId === note.id;
  el.fileProgress.hidden = !job;
  if (job) {
    el.summaryBtn.disabled = el.deleteBtn.disabled = true;
    el.fileProgressText.textContent = state.fileJob.label;
    el.fileProgressBar.value = state.fileJob.progress;
  }
  renderSpeakers();
  renderTranscript();
}

function renderSpeakers() {
  const note = current();
  el.speakerButtons.innerHTML = note.speakers.map((name, i) => `
    <button class="sp-btn ${i === state.currentSpeaker ? 'active' : ''}" data-i="${i}"
      style="border-color: var(--sp-${i % SPEAKER_COLORS}); ${i === state.currentSpeaker ? `background: var(--sp-${i % SPEAKER_COLORS});` : ''}"
      title="クリックで選択／ダブルクリックで名前を変更">${escapeHtml(name)}</button>`).join('');
}

el.speakerButtons.addEventListener('click', (e) => {
  const b = e.target.closest('.sp-btn');
  if (!b) return;
  state.currentSpeaker = Number(b.dataset.i);
  renderSpeakers();
});

el.speakerButtons.addEventListener('dblclick', async (e) => {
  const b = e.target.closest('.sp-btn');
  if (!b) return;
  const note = current();
  const i = Number(b.dataset.i);
  const name = prompt('話者の名前', speakerName(note, i));
  if (name && name.trim()) {
    note.speakers[i] = name.trim();
    await save(note);
    renderNote();
  }
});

el.addSpeakerBtn.addEventListener('click', async () => {
  const note = current();
  if (note.speakers.length >= 10) return;
  note.speakers.push(`話者${note.speakers.length + 1}`);
  state.currentSpeaker = note.speakers.length - 1;
  await save(note);
  renderSpeakers();
});

function renderTranscript() {
  const note = current();
  const q = state.inNoteSearch.trim();
  const segs = note.segments;
  const interim = state.rec?.interimText;

  if (!segs.length && !interim) {
    el.transcript.innerHTML = `<div class="placeholder">${state.fileJob?.noteId === note.id
      ? '文字起こしが終わった部分から、ここに順に表示されます。'
      : state.rec
      ? '話し始めてください…'
      : '「● 録音開始」を押して話すと、ここに文字起こしが表示されます。<br>話者ボタンで「いま話している人」を切り替えられます。'}</div>`;
    return;
  }

  const visible = q ? segs.filter((s) => s.text.toLowerCase().includes(q.toLowerCase())) : segs;
  let html = visible.map((s) => segHtml(note, s, q)).join('');
  if (interim) {
    html += segHtml(note, { id: 'interim', start: state.rec.segStart ?? elapsed(), speaker: state.currentSpeaker, text: interim }, '', true);
  }
  if (q && !visible.length) html = '<div class="placeholder">一致する発言はありません</div>';
  const nearBottom = el.transcript.scrollHeight - el.transcript.scrollTop - el.transcript.clientHeight < 80;
  el.transcript.innerHTML = html;
  if (state.rec && nearBottom) el.transcript.scrollTop = el.transcript.scrollHeight;
}

function segHtml(note, s, q, interim = false) {
  const c = `var(--sp-${s.speaker % SPEAKER_COLORS})`;
  return `
    <div class="seg ${interim ? 'interim' : ''}" data-id="${s.id}" data-start="${s.start}">
      <div class="seg-side">
        <button class="seg-speaker" style="color:${c}" title="クリックで話者を切り替え" ${interim ? 'disabled' : ''}>${escapeHtml(speakerName(note, s.speaker))}</button>
        <button class="seg-time" title="ここから再生">${fmtTime(s.start)}</button>
      </div>
      <div class="seg-text" ${interim ? '' : 'contenteditable="true" spellcheck="false"'}>${highlight(s.text, q)}</div>
    </div>`;
}

el.transcript.addEventListener('click', async (e) => {
  const seg = e.target.closest('.seg');
  if (!seg || seg.classList.contains('interim')) return;
  const note = current();
  if (e.target.closest('.seg-time')) {
    if (!el.audio.src) return;
    el.audio.currentTime = Number(seg.dataset.start);
    el.audio.play();
  } else if (e.target.closest('.seg-speaker')) {
    const s = note.segments.find((x) => x.id === seg.dataset.id);
    s.speaker = (s.speaker + 1) % note.speakers.length;
    await save(note);
    renderTranscript();
  }
});

// 編集：フォーカス時は生テキスト、離れたら保存
el.transcript.addEventListener('focusin', (e) => {
  const t = e.target.closest('.seg-text');
  if (!t) return;
  const s = current().segments.find((x) => x.id === t.parentElement.dataset.id);
  if (s) t.textContent = s.text;
});

el.transcript.addEventListener('focusout', async (e) => {
  const t = e.target.closest('.seg-text');
  if (!t) return;
  const note = current();
  const idx = note.segments.findIndex((x) => x.id === t.parentElement.dataset.id);
  if (idx < 0) return;
  const text = t.textContent.trim();
  if (text === note.segments[idx].text) return renderTranscript();
  if (text) note.segments[idx].text = text;
  else note.segments.splice(idx, 1);
  await save(note);
  renderNote();
  renderList();
});

el.transcript.addEventListener('keydown', (e) => {
  if (e.target.closest('.seg-text') && e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    e.target.blur();
  }
});

el.inNoteSearch.addEventListener('input', () => { state.inNoteSearch = el.inNoteSearch.value; renderTranscript(); });

el.noteTitle.addEventListener('change', async () => {
  const note = current();
  note.title = el.noteTitle.value.trim() || note.title;
  el.noteTitle.value = note.title;
  await save(note);
  renderList();
});

// 再生位置に合わせて発言をハイライト
el.audio.addEventListener('timeupdate', () => {
  const t = el.audio.currentTime;
  const segs = current()?.segments || [];
  let active = null;
  for (const s of segs) if (s.start <= t + 0.2) active = s.id;
  el.transcript.querySelectorAll('.seg.playing').forEach((n) => n.classList.remove('playing'));
  if (active && !el.audio.paused) {
    const node = el.transcript.querySelector(`.seg[data-id="${active}"]`);
    if (node) {
      node.classList.add('playing');
      if (!node.contains(document.activeElement)) node.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }
  }
});
el.rateSelect.addEventListener('change', () => (el.audio.playbackRate = Number(el.rateSelect.value)));

// ---------- 新規ノート ----------
async function newNote() {
  if (state.rec || state.starting) return toast('録音中です');
  const now = Date.now();
  const note = {
    id: uid(),
    title: `${fmtDate(now)} の録音`,
    createdAt: now,
    updatedAt: now,
    duration: 0,
    lang: settings.lang,
    speakers: ['話者1', '話者2'],
    segments: [],
    summary: '',
    hasAudio: false,
  };
  state.notes.push(note);
  await save(note);
  await openNote(note.id);
  el.sidebar.classList.remove('open');
  return note;
}

$('newNoteBtn').addEventListener('click', async () => { if (await newNote()) startRecording(); });
$('emptyNewBtn').addEventListener('click', async () => { if (await newNote()) startRecording(); });

// ---------- 録音とリアルタイム文字起こし ----------
function elapsed() {
  const r = state.rec;
  if (!r) return 0;
  const now = r.endTs ?? Date.now();
  const pausedNow = r.paused ? now - r.pauseStart : 0;
  return (now - r.startTs - r.pausedTotal - pausedNow) / 1000;
}

function pickMime() {
  const types = ['audio/webm;codecs=opus', 'audio/mp4', 'audio/webm', 'audio/ogg;codecs=opus'];
  return types.find((t) => window.MediaRecorder && MediaRecorder.isTypeSupported(t)) || '';
}

async function startRecording() {
  if (state.rec || state.starting) return;
  state.starting = true;
  el.recBtn.disabled = true;
  try {
    await beginRecording();
  } finally {
    state.starting = false;
    el.recBtn.disabled = false;
  }
}

async function beginRecording() {
  if (!SpeechRecognition) {
    toast('このブラウザはリアルタイム文字起こしに対応していません（Chrome / Edge / Safari を使ってください）');
    return;
  }
  const note = current();
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
  } catch {
    toast('マイクを使えませんでした。ブラウザのマイク許可を確認してください');
    return;
  }

  const mime = pickMime();
  const recorder = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
  const chunks = [];
  recorder.ondataavailable = (e) => e.data.size && chunks.push(e.data);
  recorder.start(1000);

  const recognition = new SpeechRecognition();
  recognition.lang = note.lang || settings.lang;
  recognition.continuous = true;
  recognition.interimResults = true;
  recognition.maxAlternatives = 1;

  const r = {
    note, stream, recorder, chunks, recognition, mime: recorder.mimeType || mime,
    startTs: Date.now(), pausedTotal: 0, pauseStart: 0, paused: false, stopping: false,
    segStart: null, interimText: '', timer: null,
  };
  state.rec = r;

  recognition.onresult = (event) => {
    if (state.rec !== r) return;
    let interim = '';
    for (let i = event.resultIndex; i < event.results.length; i++) {
      const res = event.results[i];
      const text = res[0].transcript.trim();
      if (r.segStart === null) r.segStart = Math.max(0, elapsed() - 1);
      if (res.isFinal) {
        if (text) {
          note.segments.push({ id: uid(), start: r.segStart, end: elapsed(), speaker: state.currentSpeaker, text });
          note.duration = elapsed();
          save(note);
        }
        r.segStart = null;
      } else {
        interim += text;
      }
    }
    r.interimText = interim;
    if (state.currentId === note.id) renderNote();
  };

  recognition.onerror = (e) => {
    if (e.error === 'not-allowed' || e.error === 'service-not-allowed') {
      toast('音声認識が許可されていません');
      stopRecording();
    } else if (e.error === 'network') {
      toast('音声認識サーバーに接続できません（ネットワークを確認してください）');
    }
  };

  // 音声認識は無音などで自動終了するので、録音中は再開し続ける
  recognition.onend = () => {
    if (r.stopping) return r.onStopped?.();
    if (state.rec === r && !r.paused) {
      try { recognition.start(); } catch { /* すでに開始済み */ }
    }
  };

  try { recognition.start(); } catch { /* ignore */ }

  r.timer = setInterval(() => { el.recTimer.textContent = fmtTime(elapsed()); }, 250);
  renderNote();
}

function pauseRecording() {
  const r = state.rec;
  if (!r) return;
  if (!r.paused) {
    r.paused = true;
    r.pauseStart = Date.now();
    r.recorder.pause();
    r.recognition.stop();
  } else {
    r.pausedTotal += Date.now() - r.pauseStart;
    r.paused = false;
    r.recorder.resume();
    try { r.recognition.start(); } catch { /* ignore */ }
  }
  renderNote();
}

async function stopRecording() {
  const r = state.rec;
  if (!r || r.stopping) return;
  r.stopping = true;
  el.recBtn.disabled = true;
  const { note } = r;
  const wasPaused = r.paused;
  if (r.paused) { r.pausedTotal += Date.now() - r.pauseStart; r.paused = false; }
  r.endTs = Date.now(); // 録音時間をここで確定

  // 音声認識が残りの確定結果を返し終えるのを待つ（最大2秒。一時停止中なら停止済み）
  if (!wasPaused) await new Promise((resolve) => {
    r.onStopped = resolve;
    setTimeout(resolve, 2000);
    try { r.recognition.stop(); } catch { resolve(); }
  });
  // それでも確定しなかった途中テキストは残す
  if (r.interimText.trim()) {
    note.segments.push({ id: uid(), start: r.segStart ?? elapsed(), end: elapsed(), speaker: state.currentSpeaker, text: r.interimText.trim() });
  }
  note.duration = elapsed();
  clearInterval(r.timer);

  await new Promise((resolve) => {
    r.recorder.onstop = resolve;
    r.recorder.stop();
  });
  r.stream.getTracks().forEach((t) => t.stop());

  const blob = new Blob(r.chunks, { type: r.mime || 'audio/webm' });
  if (blob.size) {
    await db.putAudio(note.id, blob);
    note.hasAudio = true;
    note.audioType = blob.type;
  }
  state.rec = null;
  el.recBtn.disabled = false;
  await save(note);
  await loadAudio(note);
  renderNote();
  renderList();
  toast('録音を保存しました');
}

el.recBtn.addEventListener('click', () => (state.rec ? stopRecording() : startRecording()));
el.pauseBtn.addEventListener('click', pauseRecording);

window.addEventListener('beforeunload', (e) => {
  if (state.rec || state.fileJob) { e.preventDefault(); e.returnValue = ''; }
});

// ---------- 音声・動画ファイルの文字起こし（ブラウザ内 Whisper） ----------
const WHISPER_LANG = { 'ja-JP': 'japanese', 'en-US': 'english', 'zh-CN': 'chinese', 'ko-KR': 'korean' };

// ファイルを 16kHz・モノラルの波形に変換する（Whisper の入力形式）
async function decodeTo16kMono(file) {
  const buf = await file.arrayBuffer();
  const ctx = new (window.AudioContext || window.webkitAudioContext)({ sampleRate: 16000 });
  try {
    const audio = await ctx.decodeAudioData(buf);
    if (audio.numberOfChannels === 1) return { pcm: audio.getChannelData(0), duration: audio.duration };
    const pcm = new Float32Array(audio.length);
    for (let ch = 0; ch < audio.numberOfChannels; ch++) {
      const d = audio.getChannelData(ch);
      for (let i = 0; i < d.length; i++) pcm[i] += d[i] / audio.numberOfChannels;
    }
    return { pcm, duration: audio.duration };
  } finally {
    ctx.close();
  }
}

function setJob(job, patch) {
  if (state.fileJob !== job) return; // 中止・完了済み
  Object.assign(job, patch);
  if (state.currentId === job.noteId) renderNote();
}

async function importFile(file) {
  if (state.fileJob) return toast('いま別のファイルを文字起こししています。終わってからお試しください');
  if (state.rec || state.starting) return toast('録音中です');
  if (!/^(audio|video)\//.test(file.type) && !/\.(mp3|m4a|wav|aac|ogg|oga|opus|flac|webm|mp4|mov|mkv)$/i.test(file.name)) {
    return toast('音声または動画のファイルを選んでください');
  }

  const now = Date.now();
  const note = {
    id: uid(),
    title: file.name.replace(/\.[^.]+$/, '') || `${fmtDate(now)} のファイル`,
    createdAt: now,
    updatedAt: now,
    duration: 0,
    lang: settings.lang,
    speakers: ['話者1', '話者2'],
    segments: [],
    summary: '',
    hasAudio: false,
    source: 'file',
    transcribing: true,
  };
  const job = { noteId: note.id, worker: null, label: '音声を読み込んでいます…', progress: 0, cancelled: false };
  state.fileJob = job;

  // 失敗したときはノートごと取り消す
  const rollback = async (message) => {
    if (state.fileJob === job) state.fileJob = null;
    state.notes = state.notes.filter((n) => n.id !== note.id);
    await db.deleteNote(note.id).catch(() => {});
    await db.deleteAudio(note.id).catch(() => {});
    if (state.currentId === note.id) {
      state.currentId = null;
      el.noteView.hidden = true;
      el.emptyState.hidden = false;
    }
    renderList();
    toast(message);
  };

  try {
    await db.putAudio(note.id, file);
    note.hasAudio = true;
    note.audioType = file.type;
    note.audioName = file.name;
    state.notes.push(note);
    await save(note);
  } catch {
    return rollback('ファイルを保存できませんでした（ブラウザの保存容量が足りない可能性があります）');
  }
  await openNote(note.id);
  el.sidebar.classList.remove('open');

  let decoded;
  try {
    decoded = await decodeTo16kMono(file);
  } catch {
    // 読み込み中に中止されていたら、ノートはそのまま残す
    if (state.fileJob !== job) return;
    return rollback('このファイルの音声を読み込めませんでした（形式に未対応の可能性があります）');
  }
  // 読み込み中に中止・削除されていたら何もしない
  if (state.fileJob !== job) return;
  const { pcm } = decoded;
  note.duration = decoded.duration;
  try {
    await save(note);
  } catch {
    if (state.fileJob !== job) return;
    return rollback('ファイルを保存できませんでした（ブラウザの保存容量が足りない可能性があります）');
  }
  // 保存中に中止されていたら、文字起こしを始めない
  if (state.fileJob !== job) return;
  renderList();

  const worker = new Worker(new URL('./whisper-worker.js', import.meta.url), { type: 'module' });
  job.worker = worker;
  setJob(job, { label: '文字起こしの準備をしています…', progress: 0 });

  worker.onmessage = async ({ data }) => {
    if (state.fileJob !== job) return;
    if (data.type === 'load') {
      setJob(job, {
        label: data.progress < 1
          ? `文字起こしモデルを読み込み中… ${Math.round(data.progress * 100)}%（初回のみ）`
          : '文字起こしを始めます…',
        progress: data.progress < 1 ? data.progress : 0,
      });
    } else if (data.type === 'segments') {
      for (const s of data.segments) {
        note.segments.push({ id: uid(), start: s.start, end: s.end, speaker: 0, text: s.text });
      }
      await save(note);
      setJob(job, { label: `文字起こし中… ${Math.round(data.progress * 100)}%`, progress: data.progress });
    } else if (data.type === 'done') {
      finishJob(note, note.segments.length ? '文字起こしが完了しました' : '音声から言葉を聞き取れませんでした');
    } else if (data.type === 'error') {
      finishJob(note, `文字起こしに失敗しました：${data.message}`);
    }
  };
  worker.onerror = (e) => {
    e.preventDefault?.();
    finishJob(note, '文字起こしを開始できませんでした（ネットワーク接続を確認してください）');
  };
  worker.postMessage(
    { audio: pcm, model: settings.model, language: WHISPER_LANG[note.lang] || 'japanese' },
    [pcm.buffer],
  );
}

async function finishJob(note, message) {
  const job = state.fileJob;
  if (!job || job.noteId !== note.id) return;
  job.worker?.terminate();
  state.fileJob = null;
  note.transcribing = false;
  // 削除済みのノートは保存し直さない
  if (state.notes.includes(note)) await save(note);
  if (state.currentId === note.id) renderNote();
  renderList();
  if (message) toast(message);
}

function chooseFile() {
  el.fileInput.value = '';
  el.fileInput.click();
}
$('importBtn').addEventListener('click', chooseFile);
$('emptyImportBtn').addEventListener('click', chooseFile);
el.fileInput.addEventListener('change', () => {
  const file = el.fileInput.files[0];
  if (file) importFile(file);
});

el.cancelFileBtn.addEventListener('click', () => {
  const note = state.notes.find((n) => n.id === state.fileJob?.noteId);
  if (!note) return;
  state.fileJob.cancelled = true;
  finishJob(note, 'ファイルの文字起こしを中止しました（ここまでの結果は残っています）');
});

// ファイルをドラッグ＆ドロップでも受け付ける
document.addEventListener('dragover', (e) => { if (e.dataTransfer?.types.includes('Files')) e.preventDefault(); });
document.addEventListener('drop', (e) => {
  const file = e.dataTransfer?.files?.[0];
  if (!file) return;
  e.preventDefault();
  importFile(file);
});

// ---------- 書き出し ----------
function transcriptText(note) {
  return note.segments.map((s) => `[${fmtTime(s.start)}] ${speakerName(note, s.speaker)}：${s.text}`).join('\n');
}

function safeName(note) {
  return note.title.replace(/[\\/:*?"<>|]/g, '_').slice(0, 60);
}

el.exportBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  el.exportMenu.hidden = !el.exportMenu.hidden;
});
document.addEventListener('click', () => (el.exportMenu.hidden = true));

el.exportMenu.addEventListener('click', async (e) => {
  const kind = e.target.dataset.export;
  const note = current();
  if (!kind || !note) return;
  const name = safeName(note);
  if (kind === 'copy') {
    await navigator.clipboard.writeText(transcriptText(note));
    toast('クリップボードにコピーしました');
  } else if (kind === 'txt') {
    download(`${name}.txt`, `${note.title}\n${fmtDate(note.createdAt)}\n\n${transcriptText(note)}\n`);
  } else if (kind === 'md') {
    const md = [
      `# ${note.title}`, '', `- 日時：${fmtDate(note.createdAt)}`, `- 長さ：${fmtTime(note.duration)}`, '',
      ...(note.summary ? ['## AI要約', '', note.summary, ''] : []),
      '## 文字起こし', '',
      ...note.segments.map((s) => `**${speakerName(note, s.speaker)}** \`${fmtTime(s.start)}\`  \n${s.text}\n`),
    ].join('\n');
    download(`${name}.md`, md, 'text/markdown;charset=utf-8');
  } else if (kind === 'srt') {
    const srt = note.segments.map((s, i) => {
      const end = Math.max(s.end ?? s.start + 2, s.start + 1);
      return `${i + 1}\n${fmtTime(s.start, true)} --> ${fmtTime(end, true)}\n${speakerName(note, s.speaker)}：${s.text}\n`;
    }).join('\n');
    download(`${name}.srt`, srt);
  } else if (kind === 'audio') {
    const blob = await db.getAudio(note.id);
    if (!blob) return toast('音声がありません');
    const orig = note.audioName?.match(/\.([a-z0-9]{1,5})$/i)?.[1];
    const t = blob.type;
    const ext = orig || (t.includes('mp4') ? 'm4a' : t.includes('ogg') ? 'ogg' : t.includes('mpeg') ? 'mp3'
      : t.includes('wav') ? 'wav' : t.includes('flac') ? 'flac' : 'webm');
    download(`${name}.${ext}`, blob);
  }
  el.exportMenu.hidden = true;
});

// ---------- 削除 ----------
el.deleteBtn.addEventListener('click', async () => {
  const note = current();
  if (!note || !confirm(`「${note.title}」を削除しますか？この操作は取り消せません。`)) return;
  await db.deleteNote(note.id);
  await db.deleteAudio(note.id);
  state.notes = state.notes.filter((n) => n.id !== note.id);
  state.currentId = null;
  el.noteView.hidden = true;
  el.emptyState.hidden = false;
  renderList();
});

// ---------- AI要約（Claude） ----------
function renderSummary(md) {
  const lines = escapeHtml(md).split('\n');
  let html = '';
  let inList = false;
  for (const raw of lines) {
    const line = raw.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
    const li = line.match(/^\s*[-*・]\s+(.*)/);
    if (li) {
      if (!inList) { html += '<ul>'; inList = true; }
      html += `<li>${li[1]}</li>`;
      continue;
    }
    if (inList) { html += '</ul>'; inList = false; }
    const h = line.match(/^#{1,4}\s+(.*)/);
    if (h) html += `<h3>${h[1]}</h3>`;
    else if (line.trim()) html += `<p>${line}</p>`;
  }
  if (inList) html += '</ul>';
  el.summaryBody.innerHTML = html;
}

const SUMMARY_SYSTEM = `あなたは会議・面談・インタビューの議事録作成アシスタントです。
渡された文字起こし（音声認識結果のため誤変換を含むことがあります）を読み、文脈から正しい意味を補って、日本語で次の形式のMarkdownにまとめてください。

## 概要
3〜5行で全体の要点。

## 主なトピック
- 話題ごとに箇条書き（重要な発言者名があれば添える）

## 決定事項
- なければ「特になし」

## ToDo・次のアクション
- 担当者や期限が分かれば添える。なければ「特になし」

文字起こしに書かれていない事実を付け加えないでください。`;

el.summaryBtn.addEventListener('click', async () => {
  const note = current();
  if (!note?.segments.length) return toast('要約する文字起こしがありません');
  if (!settings.apiKey) {
    toast('AI要約には設定で Claude APIキー を入力してください');
    return openSettings();
  }
  el.summaryPanel.hidden = false;
  el.summaryBody.innerHTML = '<p class="loading">要約を作成しています…</p>';
  el.summaryBtn.disabled = true;

  try {
    const { default: Anthropic } = await import('https://esm.sh/@anthropic-ai/sdk');
    const client = new Anthropic({ apiKey: settings.apiKey, dangerouslyAllowBrowser: true });
    const stream = client.beta.messages.stream({
      model: CLAUDE_MODEL,
      max_tokens: 16000,
      output_config: { effort: 'medium' },
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      system: SUMMARY_SYSTEM,
      messages: [{
        role: 'user',
        content: `タイトル：${note.title}\n日時：${fmtDate(note.createdAt)}\n\n<transcript>\n${transcriptText(note)}\n</transcript>`,
      }],
    });

    let text = '';
    const isShown = () => state.currentId === note.id;
    stream.on('text', (delta) => { text += delta; if (isShown()) renderSummary(text); });
    const final = await stream.finalMessage();
    if (final.stop_reason === 'refusal') throw new Error('この内容は要約できませんでした');

    note.summary = text.trim();
    await save(note);
    if (isShown()) renderSummary(note.summary);
    renderList();
  } catch (err) {
    if (state.currentId !== note.id) return toast(`「${note.title}」の要約に失敗しました`);
    const status = err?.status;
    const msg = status === 401 ? 'APIキーが正しくありません'
      : status === 429 ? '利用上限に達しました。しばらくしてからお試しください'
      : err?.message || '要約に失敗しました';
    el.summaryBody.innerHTML = `<p class="loading">⚠ ${escapeHtml(msg)}</p>`;
  } finally {
    el.summaryBtn.disabled = false;
  }
});

el.closeSummary.addEventListener('click', () => (el.summaryPanel.hidden = true));

// ---------- 設定 ----------
function openSettings() {
  el.langSelect.value = settings.lang;
  el.apiKeyInput.value = settings.apiKey;
  el.modelSelect.value = settings.model;
  el.settingsDialog.showModal();
}
$('settingsBtn').addEventListener('click', openSettings);
el.settingsDialog.addEventListener('close', () => {
  if (el.settingsDialog.returnValue !== 'save') return;
  settings.lang = el.langSelect.value;
  settings.apiKey = el.apiKeyInput.value.trim();
  settings.model = el.modelSelect.value;
  const note = current();
  if (note && !note.segments.length && !state.rec) { note.lang = settings.lang; save(note); }
  toast('設定を保存しました');
});

$('menuToggle').addEventListener('click', () => el.sidebar.classList.toggle('open'));
$('emptyMenuBtn').addEventListener('click', () => el.sidebar.classList.toggle('open'));

// ---------- 起動 ----------
(async function init() {
  if (!SpeechRecognition) {
    el.supportHint.textContent = 'このブラウザはリアルタイム文字起こしに対応していません。Chrome・Edge・Safari でお使いください。';
  }
  state.notes = await db.allNotes();
  // 前回、文字起こしの途中でページを閉じたノートは「途中まで」として残す
  for (const n of state.notes.filter((x) => x.transcribing)) { n.transcribing = false; db.putNote(n); }
  renderList();
  const latest = [...state.notes].sort((a, b) => b.createdAt - a.createdAt)[0];
  if (latest && window.innerWidth > 820) openNote(latest.id);
})();
