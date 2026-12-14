// 音声ファイルの文字起こしを行う Web Worker。
// Whisper（transformers.js）をブラウザ内で動かすので、音声は外部に送信されない。
import { pipeline } from 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@4.3.2';

const SAMPLE_RATE = 16000;
// この長さごとに区切って処理し、終わった部分から順に画面へ返す
const WINDOW_S = 120;

let asr = null;
let loadedModel = '';

const post = (msg) => self.postMessage(msg);

async function hasWebGPU() {
  try {
    return !!(self.navigator?.gpu && (await self.navigator.gpu.requestAdapter()));
  } catch {
    return false;
  }
}

async function load(model) {
  if (asr && loadedModel === model) return;
  const progress_callback = (p) => {
    if (p.status === 'progress_total') post({ type: 'load', progress: p.progress / 100 });
  };
  const opts = (device) => ({
    device,
    dtype: device === 'webgpu' ? { encoder_model: 'fp32', decoder_model_merged: 'q4' } : 'q8',
    progress_callback,
  });
  // GPU（WebGPU）が使えれば速い。失敗したら CPU（WASM）でやり直す
  if (await hasWebGPU()) {
    try {
      asr = await pipeline('automatic-speech-recognition', model, opts('webgpu'));
      loadedModel = model;
      return;
    } catch { /* WASM へ */ }
  }
  asr = await pipeline('automatic-speech-recognition', model, opts('wasm'));
  loadedModel = model;
}

self.onmessage = async ({ data }) => {
  const { audio, model, language } = data;
  try {
    post({ type: 'load', progress: 0 });
    await load(model);

    const windowLen = WINDOW_S * SAMPLE_RATE;
    for (let offset = 0; offset < audio.length; offset += windowLen) {
      const slice = audio.subarray(offset, offset + windowLen);
      const base = offset / SAMPLE_RATE;
      const sliceDur = slice.length / SAMPLE_RATE;
      const out = await asr(slice, {
        language,
        task: 'transcribe',
        return_timestamps: true,
        chunk_length_s: 30,
        stride_length_s: 5,
      });
      const chunks = out.chunks?.length ? out.chunks : [{ timestamp: [0, sliceDur], text: out.text || '' }];
      const segments = chunks
        .map((c) => {
          const [s, e] = c.timestamp || [];
          const start = base + (s ?? 0);
          return { start, end: base + (e ?? Math.min(sliceDur, (s ?? 0) + 5)), text: (c.text || '').trim() };
        })
        .filter((s) => s.text);
      post({ type: 'segments', segments, progress: Math.min(1, (offset + slice.length) / audio.length) });
    }
    post({ type: 'done' });
  } catch (err) {
    post({ type: 'error', message: err?.message || String(err) });
  }
};
