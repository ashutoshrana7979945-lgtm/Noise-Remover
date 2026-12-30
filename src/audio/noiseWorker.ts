import { denoiseChunkNeural, type NoiseReductionSettings } from './noiseReducerEngine';

export interface ChunkWorkerRequest {
  id: number;
  chunkIndex: number;
  samplesWithPreRoll: Float32Array;
  sampleRate: number;
  settings: NoiseReductionSettings;
  preGain: number;
  trimStartSample: number;
}

export type ChunkWorkerResponse =
  | {
      type: 'progress';
      id: number;
      chunkIndex: number;
      ratio: number;
    }
  | {
      type: 'done';
      id: number;
      chunkIndex: number;
      cleaned: Float32Array;
      origActiveEnergy: number;
      cleanActiveEnergy: number;
      activeFrames: number;
    }
  | {
      type: 'error';
      id: number;
      chunkIndex: number;
      message: string;
    };

self.onmessage = async (event: MessageEvent<ChunkWorkerRequest>) => {
  const { id, chunkIndex, samplesWithPreRoll, sampleRate, settings, preGain, trimStartSample } =
    event.data;
  try {
    let lastPct = -1;
    const result = await denoiseChunkNeural(
      samplesWithPreRoll,
      sampleRate,
      settings,
      preGain,
      trimStartSample,
      (ratio) => {
        const pct = Math.min(99, Math.round(ratio * 100));
        if (pct !== lastPct) {
          lastPct = pct;
          const msg: ChunkWorkerResponse = { type: 'progress', id, chunkIndex, ratio };
          self.postMessage(msg);
        }
      }
    );

    const doneMsg: ChunkWorkerResponse = {
      type: 'done',
      id,
      chunkIndex,
      cleaned: result.cleaned,
      origActiveEnergy: result.origActiveEnergy,
      cleanActiveEnergy: result.cleanActiveEnergy,
      activeFrames: result.activeFrames,
    };

    self.postMessage(doneMsg, { transfer: [result.cleaned.buffer] });
  } catch (err) {
    const errMsg: ChunkWorkerResponse = {
      type: 'error',
      id,
      chunkIndex,
      message: err instanceof Error ? err.message : 'Neural noise processing failed inside worker.',
    };
    self.postMessage(errMsg);
  }
};
