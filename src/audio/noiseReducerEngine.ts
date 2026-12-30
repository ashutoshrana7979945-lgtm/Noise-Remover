import { Rnnoise } from '@shiguredo/rnnoise-wasm';
import { fftInPlace, getFftWorkspace } from './fft';

export type HumFrequency = 'off' | '50' | '60';

export type NoisePresetId = 'balanced' | 'podcast' | 'outdoor' | 'room_hum' | 'aggressive';

export interface NoiseReductionSettings {
  preset: NoisePresetId;
  /** 0 to 100 (controls wet/dry blend of RNNoise neural denoiser + residual gating) */
  strength: number;
  /** 0 to 100 (controls VAD pause-gate gentleness to avoid clipping soft words) */
  speechPreservation: number;
  /** High-pass cutoff frequency in Hz (20 to 220) */
  lowCutHz: number;
  /** Electrical AC hum notch filter */
  humRemoval: HumFrequency;
  /** 0 to 100 presence + loudness polish */
  voiceClarity: number;
  /** Optional user-selected time range [startSec, endSec] for acoustic spectral display / fine trim */
  noiseSampleRange: [number, number] | null;
}

export const NOISE_PRESETS: Record<
  NoisePresetId,
  {
    label: string;
    summary: string;
    settings: Omit<NoiseReductionSettings, 'preset' | 'noiseSampleRange'>;
  }
> = {
  balanced: {
    label: 'Neural Voice Clean',
    summary: 'RNNoise AI removes traffic, fan & room noise while keeping natural voice',
    settings: {
      strength: 95,
      speechPreservation: 80,
      lowCutHz: 80,
      humRemoval: 'off',
      voiceClarity: 45,
    },
  },
  podcast: {
    label: 'Studio Speech',
    summary: 'Warm studio vocal presence with gentle neural background removal',
    settings: {
      strength: 85,
      speechPreservation: 88,
      lowCutHz: 75,
      humRemoval: 'off',
      voiceClarity: 62,
    },
  },
  outdoor: {
    label: 'Street & Wind',
    summary: 'Heavy neural + high-pass cut for outdoor video, traffic & wind',
    settings: {
      strength: 100,
      speechPreservation: 72,
      lowCutHz: 135,
      humRemoval: 'off',
      voiceClarity: 50,
    },
  },
  room_hum: {
    label: 'Fan & AC Hum',
    summary: 'Neural suppression + 50/60 Hz notch filters for indoor fan & buzz',
    settings: {
      strength: 96,
      speechPreservation: 78,
      lowCutHz: 100,
      humRemoval: '50',
      voiceClarity: 45,
    },
  },
  aggressive: {
    label: 'Max Isolate',
    summary: 'Maximum neural isolation + silence gate between spoken words',
    settings: {
      strength: 100,
      speechPreservation: 58,
      lowCutHz: 120,
      humRemoval: '50',
      voiceClarity: 55,
    },
  },
};

export interface ProcessedAudioResult {
  cleanedBuffer: AudioBuffer;
  waveformBefore: Float32Array;
  waveformAfter: Float32Array;
  /** 32 log-spaced frequency band magnitudes in dB (-90 to 0) */
  spectrumBefore: Float32Array;
  spectrumAfter: Float32Array;
  metrics: {
    noiseFloorBeforeDb: number;
    noiseFloorAfterDb: number;
    noiseReductionDb: number;
    peakBeforeDb: number;
    peakAfterDb: number;
    processingMs: number;
    engineName: string;
  };
}

export interface RawChannelStats {
  waveformBefore: Float32Array;
  waveformAfter: Float32Array;
  spectrumBefore: Float32Array;
  spectrumAfter: Float32Array;
  metrics: ProcessedAudioResult['metrics'];
}

export interface ChunkDenoiseOutput {
  cleaned: Float32Array;
  origActiveEnergy: number;
  cleanActiveEnergy: number;
  activeFrames: number;
}

const RNNOISE_SAMPLE_RATE = 48000;
let rnnoisePromise: Promise<Rnnoise> | null = null;

export async function getRnnoiseInstance(): Promise<Rnnoise> {
  if (!rnnoisePromise) {
    rnnoisePromise = Rnnoise.load().catch((err) => {
      rnnoisePromise = null;
      throw err;
    });
  }
  return rnnoisePromise;
}

interface BiquadCoeffs {
  b0: number;
  b1: number;
  b2: number;
  a1: number;
  a2: number;
}

function makeHighPassBiquad(freq: number, sampleRate: number, q = Math.SQRT1_2): BiquadCoeffs {
  const clamped = Math.max(15, Math.min(sampleRate * 0.4, freq));
  const w0 = (2 * Math.PI * clamped) / sampleRate;
  const cosW0 = Math.cos(w0);
  const alpha = Math.sin(w0) / (2 * q);
  const a0 = 1 + alpha;
  return {
    b0: (1 + cosW0) / 2 / a0,
    b1: -(1 + cosW0) / a0,
    b2: (1 + cosW0) / 2 / a0,
    a1: (-2 * cosW0) / a0,
    a2: (1 - alpha) / a0,
  };
}

function makeNotchBiquad(freq: number, sampleRate: number, q = 14): BiquadCoeffs {
  const clamped = Math.max(20, Math.min(sampleRate * 0.45, freq));
  const w0 = (2 * Math.PI * clamped) / sampleRate;
  const cosW0 = Math.cos(w0);
  const alpha = Math.sin(w0) / (2 * q);
  const a0 = 1 + alpha;
  return {
    b0: 1 / a0,
    b1: (-2 * cosW0) / a0,
    b2: 1 / a0,
    a1: (-2 * cosW0) / a0,
    a2: (1 - alpha) / a0,
  };
}

function makePeakingBiquad(
  freq: number,
  sampleRate: number,
  gainDb: number,
  q = 0.85
): BiquadCoeffs {
  const clamped = Math.max(60, Math.min(sampleRate * 0.42, freq));
  const A = Math.pow(10, gainDb / 40);
  const w0 = (2 * Math.PI * clamped) / sampleRate;
  const cosW0 = Math.cos(w0);
  const alpha = Math.sin(w0) / (2 * q);
  const a0 = 1 + alpha / A;
  return {
    b0: (1 + alpha * A) / a0,
    b1: (-2 * cosW0) / a0,
    b2: (1 - alpha * A) / a0,
    a1: (-2 * cosW0) / a0,
    a2: (1 - alpha / A) / a0,
  };
}

function applyBiquadInPlace(samples: Float32Array, c: BiquadCoeffs): void {
  let x1 = 0;
  let x2 = 0;
  let y1 = 0;
  let y2 = 0;
  const { b0, b1, b2, a1, a2 } = c;
  for (let i = 0; i < samples.length; i++) {
    const x0 = samples[i];
    const y0 = b0 * x0 + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
    x2 = x1;
    x1 = x0;
    y2 = y1;
    y1 = y0;
    samples[i] = y0;
  }
}

/**
 * Cubic Catmull-Rom resampler so RNNoise always receives exact 48,000 Hz audio
 * regardless of whether the phone video/audio was 44.1 kHz, 32 kHz, or 16 kHz.
 */
function resampleFloat32(
  input: Float32Array,
  fromRate: number,
  toRate: number
): Float32Array {
  if (fromRate === toRate || input.length === 0) {
    return new Float32Array(input);
  }
  const ratio = fromRate / toRate;
  const outLen = Math.max(1, Math.round(input.length / ratio));
  const out = new Float32Array(outLen);
  const maxIdx = input.length - 1;

  for (let i = 0; i < outLen; i++) {
    const pos = i * ratio;
    const idx = Math.floor(pos);
    const t = pos - idx;

    const s0 = input[Math.max(0, idx - 1)];
    const s1 = input[Math.min(maxIdx, idx)];
    const s2 = input[Math.min(maxIdx, idx + 1)];
    const s3 = input[Math.min(maxIdx, idx + 2)];

    const t2 = t * t;
    const t3 = t2 * t;
    out[i] =
      0.5 *
      (2 * s1 +
        (-s0 + s2) * t +
        (2 * s0 - 5 * s1 + 4 * s2 - s3) * t2 +
        (-s0 + 3 * s1 - 3 * s2 + s3) * t3);
  }
  return out;
}

function toDb(linear: number): number {
  return 20 * Math.log10(Math.max(1e-6, linear));
}

export function computeWaveformPeaks(samples: Float32Array, bins: number): Float32Array {
  const out = new Float32Array(bins);
  if (samples.length === 0) return out;
  const step = samples.length / bins;
  const stride = samples.length > 2_000_000 ? Math.max(1, Math.floor(step / 120)) : 1;
  for (let b = 0; b < bins; b++) {
    const start = Math.floor(b * step);
    const end = Math.min(samples.length, Math.max(start + 1, Math.floor((b + 1) * step)));
    let maxAbs = 0;
    for (let i = start; i < end; i += stride) {
      const a = Math.abs(samples[i]);
      if (a > maxAbs) maxAbs = a;
    }
    out[b] = Math.min(1, maxAbs);
  }
  return out;
}

export function measureAcousticStats(
  samples: Float32Array,
  sampleRate: number
): { noiseFloorDb: number; peakDb: number; spectrum: Float32Array } {
  const frameLen = Math.max(256, Math.round(sampleRate * 0.03));
  const frameRmsList: number[] = [];
  let peak = 0;

  const totalFrames = Math.max(1, Math.floor(samples.length / frameLen));
  const frameStep = Math.max(1, Math.floor(totalFrames / 350));

  for (let f = 0; f < totalFrames; f += frameStep) {
    const start = f * frameLen;
    let sumSq = 0;
    for (let i = 0; i < frameLen; i++) {
      const v = samples[start + i];
      const av = v < 0 ? -v : v;
      if (av > peak) peak = av;
      sumSq += v * v;
    }
    const rms = Math.sqrt(sumSq / frameLen);
    if (rms > 1e-6) frameRmsList.push(rms);
  }

  let noiseFloorLinear = 1e-5;
  if (frameRmsList.length > 0) {
    frameRmsList.sort((a, b) => a - b);
    const pctIdx = Math.min(frameRmsList.length - 1, Math.floor(frameRmsList.length * 0.14));
    noiseFloorLinear = frameRmsList[pctIdx];
  }

  const fftSize = 1024;
  const ws = getFftWorkspace(fftSize);
  const halfBins = fftSize / 2 + 1;
  const avgPower = new Float64Array(halfBins);
  const real = new Float64Array(fftSize);
  const imag = new Float64Array(fftSize);

  const maxWindows = 48;
  const totalAvailable = Math.max(1, Math.floor((samples.length - fftSize) / fftSize));
  const stride = Math.max(1, Math.floor(totalAvailable / maxWindows));
  let winCount = 0;

  for (let w = 0; w < totalAvailable && winCount < maxWindows; w += stride) {
    const offset = w * fftSize;
    if (offset + fftSize > samples.length) break;
    for (let i = 0; i < fftSize; i++) {
      real[i] = samples[offset + i] * ws.hann[i];
      imag[i] = 0;
    }
    fftInPlace(real, imag, ws, false);
    for (let k = 0; k < halfBins; k++) {
      avgPower[k] += real[k] * real[k] + imag[k] * imag[k];
    }
    winCount++;
  }

  const bandCount = 32;
  const spectrum = new Float32Array(bandCount);
  const minFreq = 50;
  const maxFreq = Math.min(16000, sampleRate * 0.48);

  for (let b = 0; b < bandCount; b++) {
    const fLow = minFreq * Math.pow(maxFreq / minFreq, b / bandCount);
    const fHigh = minFreq * Math.pow(maxFreq / minFreq, (b + 1) / bandCount);
    const kLow = Math.max(1, Math.floor((fLow * fftSize) / sampleRate));
    const kHigh = Math.min(halfBins - 1, Math.max(kLow, Math.ceil((fHigh * fftSize) / sampleRate)));
    let bandEnergy = 0;
    for (let k = kLow; k <= kHigh; k++) {
      bandEnergy += avgPower[k] / Math.max(1, winCount);
    }
    bandEnergy /= kHigh - kLow + 1;
    const db = 10 * Math.log10(Math.max(1e-12, bandEnergy / (fftSize * fftSize * 0.125)));
    spectrum[b] = Math.max(-90, Math.min(0, db));
  }

  return {
    noiseFloorDb: Math.max(-90, toDb(noiseFloorLinear)),
    peakDb: Math.max(-90, toDb(peak)),
    spectrum,
  };
}

export function computeGlobalPreGain(samples: Float32Array): number {
  let peakIn = 0;
  const step = samples.length > 500_000 ? Math.floor(samples.length / 250_000) : 1;
  for (let i = 0; i < samples.length; i += step) {
    const a = samples[i] < 0 ? -samples[i] : samples[i];
    if (a > peakIn) peakIn = a;
  }
  return peakIn > 0.01 && peakIn < 0.35 ? Math.min(2.8, 0.5 / peakIn) : 1.0;
}

export function isDualMono(left: Float32Array, right: Float32Array): boolean {
  const len = Math.min(left.length, right.length);
  if (len === 0) return true;
  const step = Math.max(1, Math.floor(len / 2000));
  let maxDiff = 0;
  for (let i = 0; i < len; i += step) {
    const d = Math.abs(left[i] - right[i]);
    if (d > maxDiff) maxDiff = d;
    if (maxDiff > 0.018) return false;
  }
  return true;
}

export async function denoiseChunkNeural(
  inputWithPreRoll: Float32Array,
  sampleRate: number,
  settings: NoiseReductionSettings,
  preGain: number,
  trimStartSample: number,
  onProgress?: (ratio: number) => void
): Promise<ChunkDenoiseOutput> {
  onProgress?.(0.02);
  const rnnoise = await getRnnoiseInstance();
  onProgress?.(0.05);
  const work48 = resampleFloat32(inputWithPreRoll, sampleRate, RNNOISE_SAMPLE_RATE);

  if (settings.lowCutHz > 25) {
    applyBiquadInPlace(work48, makeHighPassBiquad(settings.lowCutHz, RNNOISE_SAMPLE_RATE));
  }

  if (settings.humRemoval !== 'off') {
    const baseHz = settings.humRemoval === '50' ? 50 : 60;
    applyBiquadInPlace(work48, makeNotchBiquad(baseHz, RNNOISE_SAMPLE_RATE, 12));
    applyBiquadInPlace(work48, makeNotchBiquad(baseHz * 2, RNNOISE_SAMPLE_RATE, 16));
    applyBiquadInPlace(work48, makeNotchBiquad(baseHz * 3, RNNOISE_SAMPLE_RATE, 18));
  }

  const trimStart48 =
    sampleRate === RNNOISE_SAMPLE_RATE
      ? trimStartSample
      : Math.round((trimStartSample * RNNOISE_SAMPLE_RATE) / sampleRate);

  const frameSize = rnnoise.frameSize;
  const numFrames = Math.max(1, Math.ceil(work48.length / frameSize));
  const frameBuf = new Float32Array(frameSize);

  const speechNorm = Math.max(0, Math.min(1, settings.speechPreservation / 100));
  const dryMix = settings.strength >= 80 ? 0 : ((80 - settings.strength) / 80) * 0.45;
  const neuralMix = 1 - dryMix;

  const extraGateDepth = Math.max(0, (settings.strength - 55) / 45);
  const vadThreshold = 0.1 + (1 - speechNorm) * 0.25;
  const pauseMinGain = Math.max(0.05, (1 - extraGateDepth * 0.85) * (0.4 + speechNorm * 0.6));

  const state = rnnoise.createDenoiseState();
  let smoothGate = 1.0;
  let origActiveEnergy = 0;
  let cleanActiveEnergy = 0;
  let activeFrames = 0;

  const invScale = 1 / (32768 * preGain);
  const scaleIn = preGain * 32768;

  const isMainThread = typeof document !== 'undefined';

  onProgress?.(0.07);

  try {
    for (let f = 0; f < numFrames; f++) {
      if (onProgress && f % 60 === 0) {
        onProgress(0.07 + (f / numFrames) * 0.92);
      }
      if (isMainThread && f > 0 && f % 1800 === 0) {
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
      }

      const start = f * frameSize;
      const validCount = Math.min(frameSize, work48.length - start);

      if (validCount < frameSize) frameBuf.fill(0);
      for (let i = 0; i < validCount; i++) {
        const val = work48[start + i] * scaleIn;
        frameBuf[i] = val > 32767 ? 32767 : val < -32767 ? -32767 : val;
      }

      const vadProb = state.processFrame(frameBuf);

      const targetGate =
        vadProb >= vadThreshold
          ? 1.0
          : pauseMinGain + (1 - pauseMinGain) * (vadProb / Math.max(0.01, vadThreshold));

      smoothGate =
        targetGate > smoothGate
          ? 0.2 * smoothGate + 0.8 * targetGate
          : 0.91 * smoothGate + 0.09 * targetGate;

      const countInTarget = start + validCount > trimStart48;
      let fOrig = 0;
      let fClean = 0;

      for (let i = 0; i < validCount; i++) {
        const neuralSample = frameBuf[i] * invScale * smoothGate;
        const drySample = work48[start + i];
        const mixed = dryMix === 0 ? neuralSample : drySample * dryMix + neuralSample * neuralMix;
        work48[start + i] = mixed;
        if (countInTarget && vadProb > 0.55) {
          fOrig += drySample * drySample;
          fClean += mixed * mixed;
        }
      }

      if (countInTarget && vadProb > 0.55 && fOrig > 1e-8) {
        origActiveEnergy += fOrig;
        cleanActiveEnergy += fClean;
        activeFrames++;
      }
    }
  } finally {
    state.destroy();
  }

  const expectedOutLen = Math.max(0, inputWithPreRoll.length - trimStartSample);
  let trimmedOut: Float32Array;
  if (sampleRate === RNNOISE_SAMPLE_RATE) {
    trimmedOut = work48.slice(trimStartSample, trimStartSample + expectedOutLen);
  } else {
    const trimmed48 = work48.subarray(trimStart48);
    const resampled = resampleFloat32(trimmed48, RNNOISE_SAMPLE_RATE, sampleRate);
    trimmedOut = new Float32Array(expectedOutLen);
    trimmedOut.set(resampled.subarray(0, Math.min(resampled.length, expectedOutLen)));
  }

  if (onProgress) onProgress(1);
  return {
    cleaned: trimmedOut,
    origActiveEnergy,
    cleanActiveEnergy,
    activeFrames,
  };
}

export function applyPostPolishAndReconstruct(
  monoBefore: Float32Array,
  monoClean: Float32Array,
  sideIn: Float32Array | null,
  sampleRate: number,
  settings: NoiseReductionSettings,
  energyStats: { origActiveEnergy: number; cleanActiveEnergy: number; activeFrames: number },
  numChannels: number,
  t0: number
): { channelsOut: Float32Array[]; stats: RawChannelStats } {
  if (energyStats.activeFrames > 3 && energyStats.cleanActiveEnergy > 1e-10) {
    const ratio = Math.sqrt(energyStats.origActiveEnergy / energyStats.cleanActiveEnergy);
    const speechBoost = Math.max(1.0, Math.min(1.75, ratio * 0.92));
    for (let i = 0; i < monoClean.length; i++) {
      monoClean[i] *= speechBoost;
    }
  }

  if (settings.voiceClarity > 2) {
    const boostDb = (settings.voiceClarity / 100) * 3.5;
    applyBiquadInPlace(monoClean, makePeakingBiquad(3100, sampleRate, boostDb, 0.85));
  }

  const makeup = 1 + (settings.voiceClarity / 100) * 0.16;
  for (let i = 0; i < monoClean.length; i++) {
    const s = monoClean[i] * makeup;
    monoClean[i] =
      Math.abs(s) > 0.88
        ? Math.sign(s) * (0.88 + 0.12 * Math.tanh((Math.abs(s) - 0.88) / 0.12))
        : s;
  }

  const channelsOut: Float32Array[] = [];
  if (numChannels <= 1) {
    channelsOut.push(monoClean);
  } else if (!sideIn) {
    channelsOut.push(monoClean);
    for (let ch = 1; ch < numChannels; ch++) {
      channelsOut.push(new Float32Array(monoClean));
    }
  } else {
    if (settings.lowCutHz > 25) {
      applyBiquadInPlace(sideIn, makeHighPassBiquad(settings.lowCutHz, sampleRate));
    }
    const leftOut = new Float32Array(monoClean.length);
    const rightOut = new Float32Array(monoClean.length);
    for (let i = 0; i < monoClean.length; i++) {
      const m = monoClean[i];
      const limit = Math.abs(m) * 0.6;
      const side = Math.max(-limit, Math.min(limit, sideIn[i] * 0.75));
      leftOut[i] = Math.max(-0.99, Math.min(0.99, m + side));
      rightOut[i] = Math.max(-0.99, Math.min(0.99, m - side));
    }
    channelsOut.push(leftOut, rightOut);
    for (let ch = 2; ch < numChannels; ch++) {
      channelsOut.push(new Float32Array(monoClean));
    }
  }

  const waveformBins = 220;
  const waveformBefore = computeWaveformPeaks(monoBefore, waveformBins);
  const waveformAfter = computeWaveformPeaks(monoClean, waveformBins);

  const beforeStats = measureAcousticStats(monoBefore, sampleRate);
  const afterStats = measureAcousticStats(monoClean, sampleRate);

  const noiseReductionDb = Math.max(
    0,
    Number((beforeStats.noiseFloorDb - afterStats.noiseFloorDb).toFixed(1))
  );

  return {
    channelsOut,
    stats: {
      waveformBefore,
      waveformAfter,
      spectrumBefore: beforeStats.spectrum,
      spectrumAfter: afterStats.spectrum,
      metrics: {
        noiseFloorBeforeDb: Number(beforeStats.noiseFloorDb.toFixed(1)),
        noiseFloorAfterDb: Number(afterStats.noiseFloorDb.toFixed(1)),
        noiseReductionDb,
        peakBeforeDb: Number(beforeStats.peakDb.toFixed(1)),
        peakAfterDb: Number(afterStats.peakDb.toFixed(1)),
        processingMs: Math.round(performance.now() - t0),
        engineName: 'RNNoise Neural AI',
      },
    },
  };
}

export function prepareMidSide(channelsIn: Float32Array[]): {
  monoBefore: Float32Array;
  sideIn: Float32Array | null;
} {
  const numChannels = channelsIn.length;
  const length = channelsIn[0]?.length ?? 0;

  if (numChannels <= 1) {
    return { monoBefore: new Float32Array(channelsIn[0] ?? 0), sideIn: null };
  }

  const L = channelsIn[0];
  const R = channelsIn[1];
  if (isDualMono(L, R)) {
    return { monoBefore: new Float32Array(L), sideIn: null };
  }

  const monoBefore = new Float32Array(length);
  const sideIn = new Float32Array(length);
  for (let i = 0; i < length; i++) {
    const l = L[i];
    const r = R[i];
    monoBefore[i] = 0.5 * (l + r);
    sideIn[i] = 0.5 * (l - r);
  }
  return { monoBefore, sideIn };
}

export async function processChannelsRaw(
  channelsIn: Float32Array[],
  sampleRate: number,
  settings: NoiseReductionSettings,
  onProgress?: (ratio: number) => void
): Promise<{ channelsOut: Float32Array[]; stats: RawChannelStats }> {
  const t0 = performance.now();
  const numChannels = channelsIn.length;
  const { monoBefore, sideIn } = prepareMidSide(channelsIn);
  const preGain = computeGlobalPreGain(monoBefore);

  const chunkResult = await denoiseChunkNeural(
    monoBefore,
    sampleRate,
    settings,
    preGain,
    0,
    onProgress
  );

  return applyPostPolishAndReconstruct(
    monoBefore,
    chunkResult.cleaned,
    sideIn,
    sampleRate,
    settings,
    {
      origActiveEnergy: chunkResult.origActiveEnergy,
      cleanActiveEnergy: chunkResult.cleanActiveEnergy,
      activeFrames: chunkResult.activeFrames,
    },
    numChannels,
    t0
  );
}

export async function processAudioNoiseReduction(
  sourceBuffer: AudioBuffer,
  settings: NoiseReductionSettings,
  onProgress?: (ratio: number) => void
): Promise<ProcessedAudioResult> {
  const sampleRate = sourceBuffer.sampleRate;
  const numChannels = sourceBuffer.numberOfChannels;
  const length = sourceBuffer.length;

  const channelsIn: Float32Array[] = [];
  for (let ch = 0; ch < numChannels; ch++) {
    channelsIn.push(new Float32Array(sourceBuffer.getChannelData(ch)));
  }

  const { channelsOut, stats } = await processChannelsRaw(
    channelsIn,
    sampleRate,
    settings,
    onProgress
  );

  const cleanedBuffer =
    typeof AudioBuffer !== 'undefined'
      ? new AudioBuffer({ numberOfChannels: numChannels, length, sampleRate })
      : new OfflineAudioContext(numChannels, length, sampleRate).createBuffer(
          numChannels,
          length,
          sampleRate
        );
  for (let ch = 0; ch < numChannels; ch++) {
    cleanedBuffer.getChannelData(ch).set(channelsOut[ch]);
  }

  return {
    cleanedBuffer,
    ...stats,
  };
}

/**
 * Encodes an AudioBuffer as a lossless 16-bit PCM WAV Blob.
 */
export function encodeWav(audioBuffer: AudioBuffer): Blob {
  const numChannels = audioBuffer.numberOfChannels;
  const sampleRate = audioBuffer.sampleRate;
  const length = audioBuffer.length;
  const bytesPerSample = 2;
  const blockAlign = numChannels * bytesPerSample;
  const dataSize = length * blockAlign;
  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);

  const writeStr = (offset: number, str: string) => {
    for (let i = 0; i < str.length; i++) {
      view.setUint8(offset + i, str.charCodeAt(i));
    }
  };

  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + dataSize, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * blockAlign, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, dataSize, true);

  const channels: Float32Array[] = [];
  for (let ch = 0; ch < numChannels; ch++) {
    channels.push(audioBuffer.getChannelData(ch));
  }

  const pcm = new Int16Array(buffer, 44);
  if (numChannels === 1) {
    const ch0 = channels[0];
    for (let i = 0; i < length; i++) {
      const s = ch0[i];
      const clamped = s > 1 ? 1 : s < -1 ? -1 : s;
      pcm[i] = clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff;
    }
  } else if (numChannels === 2) {
    const ch0 = channels[0];
    const ch1 = channels[1];
    for (let i = 0, o = 0; i < length; i++, o += 2) {
      const s0 = ch0[i];
      const c0 = s0 > 1 ? 1 : s0 < -1 ? -1 : s0;
      pcm[o] = c0 < 0 ? c0 * 0x8000 : c0 * 0x7fff;

      const s1 = ch1[i];
      const c1 = s1 > 1 ? 1 : s1 < -1 ? -1 : s1;
      pcm[o + 1] = c1 < 0 ? c1 * 0x8000 : c1 * 0x7fff;
    }
  } else {
    let idx = 0;
    for (let i = 0; i < length; i++) {
      for (let ch = 0; ch < numChannels; ch++) {
        const s = channels[ch][i];
        const clamped = s > 1 ? 1 : s < -1 ? -1 : s;
        pcm[idx++] = clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff;
      }
    }
  }

  return new Blob([buffer], { type: 'audio/wav' });
}

/**
 * Generates a realistic 7.5-second test recording with speech-like harmonic formants,
 * broadband fan hiss, and 60Hz AC hum so users can test the neural noise suppressor immediately.
 */
export function createDemoNoisyAudio(ctx: AudioContext): AudioBuffer {
  const sampleRate = ctx.sampleRate;
  const durationSec = 7.5;
  const length = Math.floor(sampleRate * durationSec);
  const buffer = ctx.createBuffer(1, length, sampleRate);
  const data = buffer.getChannelData(0);

  let b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0;

  const syllables: Array<[number, number, number]> = [
    [1.1, 1.55, 138],
    [1.62, 2.05, 152],
    [2.15, 2.7, 144],
    [3.2, 3.65, 160],
    [3.72, 4.25, 142],
    [4.35, 4.95, 134],
    [5.4, 5.95, 155],
    [6.02, 6.6, 140],
  ];

  for (let i = 0; i < length; i++) {
    const t = i / sampleRate;

    const white = Math.random() * 2 - 1;
    b0 = 0.99886 * b0 + white * 0.0555179;
    b1 = 0.99332 * b1 + white * 0.0750759;
    b2 = 0.96900 * b2 + white * 0.1538520;
    b3 = 0.86650 * b3 + white * 0.3104856;
    b4 = 0.55000 * b4 + white * 0.5329522;
    b5 = -0.7616 * b5 - white * 0.0168980;
    const pink = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + white * 0.5362) * 0.028;
    b6 = white * 0.115926;

    const hiss = white * 0.032;
    const hum = 0.042 * Math.sin(2 * Math.PI * 60 * t) + 0.02 * Math.sin(2 * Math.PI * 120 * t);
    const rumble = 0.035 * Math.sin(2 * Math.PI * 34 * t + 0.4 * Math.sin(2 * Math.PI * 1.1 * t));

    let voice = 0;
    for (const [start, end, f0] of syllables) {
      if (t >= start && t <= end) {
        const local = (t - start) / (end - start);
        const env = Math.sin(Math.PI * local) ** 0.7;
        const vib = f0 + 4 * Math.sin(2 * Math.PI * 5.2 * t);
        const harm =
          0.55 * Math.sin(2 * Math.PI * vib * t) +
          0.42 * Math.sin(2 * Math.PI * vib * 2 * t) +
          0.32 * Math.sin(2 * Math.PI * vib * 3 * t) +
          0.25 * Math.sin(2 * Math.PI * vib * 5 * t) +
          0.18 * Math.sin(2 * Math.PI * vib * 7 * t) +
          0.1 * Math.sin(2 * Math.PI * vib * 11 * t);
        voice += env * 0.3 * harm;
      }
    }

    data[i] = Math.max(-0.98, Math.min(0.98, pink + hiss + hum + rumble + voice));
  }

  return buffer;
}
