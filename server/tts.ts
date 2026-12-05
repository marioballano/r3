// Clippy's voice for browsers without speech synthesis (the Meta Quest browser): Kokoro-82M, a small
// neural text-to-speech model, run on the CPU through kokoro-js (transformers.js + onnxruntime-node), so
// it works wherever the server runs. English only, one natural female voice.
//
// The model (~325 MB, full precision: on a CPU it reads ~4x faster than the 8-bit one) is downloaded from
// Hugging Face the first time someone needs the voice, into ~/.cache/r3/models (R3_MODELS), and loaded
// once. Browsers that can speak never ask, so the model isn't touched unless a headset needs it.
import os from 'node:os';
import path from 'node:path';
import { env } from '@huggingface/transformers';
import { KokoroTTS } from 'kokoro-js';

env.cacheDir = process.env.R3_MODELS ?? path.join(os.homedir(), '.cache', 'r3', 'models');

const MODEL = 'onnx-community/Kokoro-82M-v1.0-ONNX';
/** American English, female, the model's best-rated voice */
const VOICE = 'af_heart';
/** one request is a sentence or two: the page asks for the next while the last one plays */
export const TTS_MAX = 1000;

let model: Promise<KokoroTTS> | null = null;
/** generations run one at a time: they already use every core */
let queue: Promise<unknown> = Promise.resolve();

function load() {
  model ??= KokoroTTS.from_pretrained(MODEL, { dtype: 'fp32', device: 'cpu' }).catch((error) => {
    model = null;
    throw error;
  });
  return model;
}

/** what the model should read: no Markdown marks or code blocks, on one line */
export function speakable(text: string) {
  return text
    .replace(/```[^]*?```/g, ' ')
    .replace(/[*_`#>|]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, TTS_MAX);
}

/** A WAV (mono, 24 kHz) of `text` read aloud. */
export async function synthesize(text: string): Promise<ArrayBuffer> {
  const words = speakable(text);
  if (!/[\p{L}\p{N}]/u.test(words)) throw new Error('nothing to say');
  const tts = await load();
  const job = queue.then(async () => (await tts.generate(words, { voice: VOICE })).toWav());
  queue = job.catch(() => {});
  return job;
}
