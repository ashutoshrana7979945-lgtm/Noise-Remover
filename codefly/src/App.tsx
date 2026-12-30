import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AudioLines,
  Check,
  Download,
  Film,
  Mic,
  Pause,
  Play,
  Sliders,
  Sparkles,
  Upload,
  Volume2,
  X,
} from 'lucide-react';
import {
  applyPostPolishAndReconstruct,
  computeGlobalPreGain,
  createDemoNoisyAudio,
  encodeWav,
  NOISE_PRESETS,
  prepareMidSide,
  processAudioNoiseReduction,
  type NoisePresetId,
  type NoiseReductionSettings,
  type ProcessedAudioResult,
} from './audio/noiseReducerEngine';
import type { ChunkWorkerRequest, ChunkWorkerResponse } from './audio/noiseWorker';
import { exportCleanedVideo, extractAudioFromVideo } from './audio/videoExporter';
import { ControlRack } from './components/ControlRack';
import { MicRecorderModal } from './components/MicRecorderModal';
import { OfflineIndicator } from './components/OfflineIndicator';
import { PWAInstallButton } from './components/PWAInstallButton';
import { WaveformVisualizer } from './components/WaveformVisualizer';

const DEFAULT_SETTINGS: NoiseReductionSettings = {
  preset: 'balanced',
  ...NOISE_PRESETS.balanced.settings,
  noiseSampleRange: null,
};

type StudioTab = 'noise' | 'video' | 'enhance';
type MediaKind = 'audio' | 'video';
type ListenMode = 'cleaned' | 'original';

function formatClock(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return '0:00';
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${s.toString().padStart(2, '0')}`;
}

export default function App() {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const origAudioRef = useRef<HTMLAudioElement | null>(null);
  const cleanAudioRef = useRef<HTMLAudioElement | null>(null);
  const studioRef = useRef<HTMLElement | null>(null);
  const howItWorksRef = useRef<HTMLElement | null>(null);

  // Studio Tab & Media State
  const [activeTab, setActiveTab] = useState<StudioTab>('noise');
  const [fileName, setFileName] = useState<string>('');
  const [mediaKind, setMediaKind] = useState<MediaKind>('audio');
  const [videoUrl, setVideoUrl] = useState<string | null>(null);
  const [originalBuffer, setOriginalBuffer] = useState<AudioBuffer | null>(null);
  const [processed, setProcessed] = useState<ProcessedAudioResult | null>(null);
  const [originalWavUrl, setOriginalWavUrl] = useState<string | null>(null);
  const [cleanedWavUrl, setCleanedWavUrl] = useState<string | null>(null);

  // Processing & Controls
  const [settings, setSettings] = useState<NoiseReductionSettings>(DEFAULT_SETTINGS);
  const [listenMode, setListenMode] = useState<ListenMode>('cleaned');
  const [isLoadingMedia, setIsLoadingMedia] = useState(false);
  const [isProcessing, setIsProcessing] = useState(false);
  const [processProgress, setProcessProgress] = useState(0);
  const [showAdvancedControls, setShowAdvancedControls] = useState(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [micModalOpen, setMicModalOpen] = useState(false);
  const [dragOver, setDragOver] = useState(false);

  // Export State
  const [isExportingVideo, setIsExportingVideo] = useState(false);
  const [exportProgress, setExportProgress] = useState(0);
  const exportAbortRef = useRef<AbortController | null>(null);

  // Playback State
  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [volume, setVolume] = useState(1);

  const audioCtxRef = useRef<AudioContext | null>(null);
  const workersRef = useRef<Worker[]>([]);
  const processJobIdRef = useRef<number>(0);
  const rafPlayheadRef = useRef<number>(0);
  const lastUiTimeUpdateRef = useRef<number>(0);
  const isPlayingRef = useRef<boolean>(false);

  useEffect(() => {
    isPlayingRef.current = isPlaying;
  }, [isPlaying]);

  const terminateWorkers = useCallback(() => {
    for (const w of workersRef.current) {
      try {
        w.terminate();
      } catch {
        // ignore
      }
    }
    workersRef.current = [];
  }, []);

  const ensureAudioContext = useCallback((): AudioContext => {
    if (!audioCtxRef.current || audioCtxRef.current.state === 'closed') {
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      audioCtxRef.current = new AudioCtx();
    }
    if (audioCtxRef.current.state === 'suspended') {
      audioCtxRef.current.resume().catch(() => {});
    }
    return audioCtxRef.current;
  }, []);

  const stopPlayback = useCallback((resetToZero = false) => {
    cancelAnimationFrame(rafPlayheadRef.current);
    const oEl = origAudioRef.current;
    const cEl = cleanAudioRef.current;
    const vEl = videoRef.current;

    oEl?.pause();
    cEl?.pause();
    vEl?.pause();
    if (oEl) oEl.playbackRate = 1;
    if (cEl) cEl.playbackRate = 1;

    if (resetToZero) {
      if (oEl) oEl.currentTime = 0;
      if (cEl) cEl.currentTime = 0;
      if (vEl) vEl.currentTime = 0;
      setCurrentTime(0);
    }
    isPlayingRef.current = false;
    setIsPlaying(false);
  }, []);

  const syncPlayheadLoop = useCallback(() => {
    const oEl = origAudioRef.current;
    const cEl = cleanAudioRef.current;
    const vEl = videoRef.current;
    const activeAudio = listenMode === 'cleaned' ? cEl : oEl;
    const inactiveAudio = listenMode === 'cleaned' ? oEl : cEl;

    if (mediaKind === 'video' && vEl) {
      if (vEl.ended || !isPlayingRef.current) return;

      // Video is the hardware master clock: NEVER set vEl.currentTime here (avoids keyframe seek FPS drop!)
      const masterTime = vEl.currentTime;
      const now = performance.now();
      if (now - lastUiTimeUpdateRef.current >= 65) {
        lastUiTimeUpdateRef.current = now;
        setCurrentTime(masterTime);
      }

      if (!vEl.paused && vEl.readyState >= 3) {
        if (activeAudio && activeAudio.paused && isPlayingRef.current) {
          activeAudio.currentTime = masterTime;
          activeAudio.playbackRate = 1;
          activeAudio.play().catch(() => {});
        }
        if (activeAudio && !activeAudio.paused) {
          const drift = masterTime - activeAudio.currentTime;
          if (Math.abs(drift) > 0.12) {
            activeAudio.currentTime = masterTime;
            activeAudio.playbackRate = 1;
          } else if (Math.abs(drift) > 0.02) {
            activeAudio.playbackRate = Math.max(0.92, Math.min(1.08, 1 + drift * 2.0));
          } else if (activeAudio.playbackRate !== 1) {
            activeAudio.playbackRate = 1;
          }
        }
        if (inactiveAudio && !inactiveAudio.paused) {
          if (Math.abs(masterTime - inactiveAudio.currentTime) > 0.15) {
            inactiveAudio.currentTime = masterTime;
          }
        }
      } else if (!vEl.paused && vEl.readyState < 3) {
        // Wait for next decoded video frame rather than letting audio race ahead
        if (activeAudio && !activeAudio.paused) activeAudio.pause();
        if (inactiveAudio && !inactiveAudio.paused) inactiveAudio.pause();
      }

      rafPlayheadRef.current = requestAnimationFrame(syncPlayheadLoop);
      return;
    }

    if (activeAudio && !activeAudio.paused) {
      const t = activeAudio.currentTime;
      const now = performance.now();
      if (now - lastUiTimeUpdateRef.current >= 65) {
        lastUiTimeUpdateRef.current = now;
        setCurrentTime(t);
      }
      if (activeAudio.playbackRate !== 1) activeAudio.playbackRate = 1;
      rafPlayheadRef.current = requestAnimationFrame(syncPlayheadLoop);
    }
  }, [listenMode, mediaKind]);

  useEffect(() => {
    if (isPlaying) {
      rafPlayheadRef.current = requestAnimationFrame(syncPlayheadLoop);
    }
    return () => cancelAnimationFrame(rafPlayheadRef.current);
  }, [isPlaying, syncPlayheadLoop]);

  // Keep muted state, volume, and immediate video alignment synchronized on both native <audio> tracks
  useEffect(() => {
    const oEl = origAudioRef.current;
    const cEl = cleanAudioRef.current;
    const vEl = videoRef.current;
    if (mediaKind === 'video' && vEl && isPlayingRef.current) {
      const vt = vEl.currentTime;
      if (oEl && Math.abs(oEl.currentTime - vt) > 0.04) oEl.currentTime = vt;
      if (cEl && Math.abs(cEl.currentTime - vt) > 0.04) cEl.currentTime = vt;
    }
    if (oEl) {
      oEl.muted = listenMode !== 'original';
      oEl.volume = volume;
    }
    if (cEl) {
      cEl.muted = listenMode !== 'cleaned';
      cEl.volume = volume;
    }
  }, [listenMode, volume, originalWavUrl, cleanedWavUrl, mediaKind]);

  const togglePlayPause = useCallback(() => {
    const oEl = origAudioRef.current;
    const cEl = cleanAudioRef.current;
    const vEl = videoRef.current;
    if (!oEl || !cEl || !originalWavUrl || !cleanedWavUrl) return;

    if (isPlaying) {
      stopPlayback(false);
      return;
    }

    const dur = originalBuffer?.duration ?? oEl.duration ?? 0;
    const startAt = currentTime >= dur - 0.08 ? 0 : currentTime;

    oEl.muted = listenMode !== 'original';
    cEl.muted = listenMode !== 'cleaned';
    oEl.volume = volume;
    cEl.volume = volume;
    oEl.playbackRate = 1;
    cEl.playbackRate = 1;

    if (mediaKind === 'video' && vEl) {
      vEl.muted = true;
      if (Math.abs(vEl.currentTime - startAt) > 0.05) {
        vEl.currentTime = startAt;
      }
      const syncAnchor = vEl.currentTime;
      oEl.currentTime = syncAnchor;
      cEl.currentTime = syncAnchor;

      // Trigger play() synchronously on all elements inside user tap handler so iOS/Android unlocks audio tracks
      isPlayingRef.current = true;
      const vPlay = vEl.play();
      const oPlay = oEl.play().catch(() => {});
      const cPlay = cEl.play().catch(() => {});

      Promise.all([vPlay, oPlay, cPlay])
        .then(() => {
          const master = vEl.currentTime;
          oEl.currentTime = master;
          cEl.currentTime = master;
          setIsPlaying(true);
        })
        .catch((err) => {
          isPlayingRef.current = false;
          vEl.pause();
          oEl.pause();
          cEl.pause();
          setErrorMsg(
            err instanceof Error ? err.message : 'Tap Play again to start video playback.'
          );
        });
      return;
    }

    oEl.currentTime = startAt;
    cEl.currentTime = startAt;

    // Play both local blob <audio> elements synchronously inside user tap handler (bulletproof on iOS/Android)
    Promise.all([oEl.play(), cEl.play()])
      .then(() => {
        isPlayingRef.current = true;
        setIsPlaying(true);
      })
      .catch(() => {
        const active = listenMode === 'cleaned' ? cEl : oEl;
        active
          .play()
          .then(() => {
            isPlayingRef.current = true;
            setIsPlaying(true);
          })
          .catch((err) => {
            setErrorMsg(
              err instanceof Error ? err.message : 'Tap Play again to start audio playback.'
            );
          });
      });
  }, [
    originalWavUrl,
    cleanedWavUrl,
    isPlaying,
    stopPlayback,
    originalBuffer,
    currentTime,
    listenMode,
    volume,
    mediaKind,
  ]);

  const handleSeek = useCallback(
    (sec: number) => {
      const dur = originalBuffer?.duration ?? 0;
      const clamped = Math.max(0, Math.min(dur, sec));
      setCurrentTime(clamped);
      if (origAudioRef.current) {
        origAudioRef.current.currentTime = clamped;
        origAudioRef.current.playbackRate = 1;
      }
      if (cleanAudioRef.current) {
        cleanAudioRef.current.currentTime = clamped;
        cleanAudioRef.current.playbackRate = 1;
      }
      if (videoRef.current) videoRef.current.currentTime = clamped;
    },
    [originalBuffer]
  );

  // Process audio in parallel Web Workers (multi-core for long 1-10m videos) whenever source or settings change
  useEffect(() => {
    if (!originalBuffer) return;

    // Immediately terminate any previous running workers so stale jobs never queue or loop progress
    terminateWorkers();
    const jobId = ++processJobIdRef.current;
    setIsProcessing(true);
    setProcessProgress(5);

    const debounceMs = originalBuffer.duration > 30 ? 350 : 120;
    const timer = window.setTimeout(async () => {
      const t0 = performance.now();
      const numChannels = originalBuffer.numberOfChannels;
      const sampleRate = originalBuffer.sampleRate;
      const length = originalBuffer.length;

      const finishResult = (res: ProcessedAudioResult) => {
        if (jobId !== processJobIdRef.current) return;
        const newWavUrl = URL.createObjectURL(encodeWav(res.cleanedBuffer));
        setCleanedWavUrl((prev) => {
          if (prev) URL.revokeObjectURL(prev);
          return newWavUrl;
        });
        setProcessed(res);
        setProcessProgress(100);
        setIsProcessing(false);
      };

      try {
        if (typeof Worker !== 'undefined') {
          if (jobId === processJobIdRef.current) {
            setProcessProgress((prev) => Math.max(prev, 7));
          }
          const channelsIn: Float32Array[] = [];
          for (let ch = 0; ch < numChannels; ch++) {
            channelsIn.push(originalBuffer.getChannelData(ch));
          }
          const { monoBefore, sideIn } = prepareMidSide(channelsIn);
          const preGain = computeGlobalPreGain(monoBefore);

          const durationSec = length / sampleRate;
          const maxCores =
            typeof navigator !== 'undefined' && navigator.hardwareConcurrency
              ? navigator.hardwareConcurrency
              : 2;
          // Cap at 2 parallel RNNoise WASM workers so mobile devices do not OOM when holding video + audio buffers
          const numChunks =
            durationSec > 25 ? Math.min(2, Math.max(1, maxCores)) : 1;

          const preRollSamples = numChunks > 1 ? Math.round(0.5 * sampleRate) : 0;
          const chunkSize = Math.ceil(length / numChunks);
          const chunkProgress = new Float64Array(numChunks);
          let highestPct = 7;

          const chunkResults = await Promise.all(
            Array.from({ length: numChunks }, (_, chunkIndex) => {
              const startSample = chunkIndex * chunkSize;
              const endSample = Math.min(length, startSample + chunkSize);
              const sliceStart = Math.max(0, startSample - preRollSamples);
              const trimStartSample = startSample - sliceStart;
              const samplesWithPreRoll = monoBefore.slice(sliceStart, endSample);

              return new Promise<{
                chunkIndex: number;
                startSample: number;
                cleaned: Float32Array;
                origActiveEnergy: number;
                cleanActiveEnergy: number;
                activeFrames: number;
              }>((resolve, reject) => {
                const w = new Worker(new URL('./audio/noiseWorker.ts', import.meta.url), {
                  type: 'module',
                });
                workersRef.current.push(w);

                let settled = false;
                let watchdogTimer = window.setTimeout(() => {
                  if (settled) return;
                  settled = true;
                  w.terminate();
                  reject(new Error('Audio worker timed out.'));
                }, 8000);

                const bumpWatchdog = () => {
                  window.clearTimeout(watchdogTimer);
                  watchdogTimer = window.setTimeout(() => {
                    if (settled) return;
                    settled = true;
                    w.terminate();
                    reject(new Error('Audio worker stalled.'));
                  }, 8000);
                };

                const finishError = (message: string) => {
                  if (settled) return;
                  settled = true;
                  window.clearTimeout(watchdogTimer);
                  w.terminate();
                  reject(new Error(message));
                };

                w.onmessage = (ev: MessageEvent<ChunkWorkerResponse>) => {
                  const msg = ev.data;
                  if (msg.id !== jobId) return;

                  if (msg.type === 'progress') {
                    bumpWatchdog();
                    chunkProgress[msg.chunkIndex] = msg.ratio;
                    let sum = 0;
                    for (let i = 0; i < numChunks; i++) sum += chunkProgress[i];
                    const nextPct = Math.max(
                      highestPct,
                      Math.min(97, Math.round(7 + (sum / numChunks) * 90))
                    );
                    if (nextPct > highestPct) {
                      highestPct = nextPct;
                      setProcessProgress(nextPct);
                    }
                  } else if (msg.type === 'done') {
                    if (settled) return;
                    settled = true;
                    window.clearTimeout(watchdogTimer);
                    w.terminate();
                    resolve({
                      chunkIndex: msg.chunkIndex,
                      startSample,
                      cleaned: msg.cleaned,
                      origActiveEnergy: msg.origActiveEnergy,
                      cleanActiveEnergy: msg.cleanActiveEnergy,
                      activeFrames: msg.activeFrames,
                    });
                  } else if (msg.type === 'error') {
                    finishError(msg.message);
                  }
                };

                w.onerror = (errEv) => {
                  finishError(errEv.message || 'Audio worker failed.');
                };

                w.onmessageerror = () => {
                  finishError('Audio worker message serialization failed.');
                };

                const req: ChunkWorkerRequest = {
                  id: jobId,
                  chunkIndex,
                  samplesWithPreRoll,
                  sampleRate,
                  settings,
                  preGain,
                  trimStartSample,
                };
                w.postMessage(req, [samplesWithPreRoll.buffer]);
              });
            })
          );

          terminateWorkers();
          if (jobId !== processJobIdRef.current) return;

          const monoClean = new Float32Array(length);
          let origActiveEnergy = 0;
          let cleanActiveEnergy = 0;
          let activeFrames = 0;

          for (const cr of chunkResults) {
            monoClean.set(cr.cleaned, cr.startSample);
            origActiveEnergy += cr.origActiveEnergy;
            cleanActiveEnergy += cr.cleanActiveEnergy;
            activeFrames += cr.activeFrames;
          }

          const { channelsOut, stats } = applyPostPolishAndReconstruct(
            monoBefore,
            monoClean,
            sideIn,
            sampleRate,
            settings,
            { origActiveEnergy, cleanActiveEnergy, activeFrames },
            numChannels,
            t0
          );

          let cleanedBuffer: AudioBuffer;
          try {
            cleanedBuffer =
              typeof AudioBuffer !== 'undefined'
                ? new AudioBuffer({ numberOfChannels: numChannels, length, sampleRate })
                : ensureAudioContext().createBuffer(numChannels, length, sampleRate);
          } catch {
            cleanedBuffer = ensureAudioContext().createBuffer(numChannels, length, sampleRate);
          }
          for (let ch = 0; ch < numChannels; ch++) {
            cleanedBuffer.getChannelData(ch).set(channelsOut[ch]);
          }

          finishResult({
            cleanedBuffer,
            ...stats,
          });
        } else {
          const res = await processAudioNoiseReduction(originalBuffer, settings, (ratio) => {
            if (jobId === processJobIdRef.current) {
              setProcessProgress((prev) => Math.max(prev, Math.min(97, Math.round(5 + ratio * 92))));
            }
          });
          finishResult(res);
        }
      } catch (err) {
        terminateWorkers();
        if (jobId !== processJobIdRef.current) return;
        try {
          const res = await processAudioNoiseReduction(originalBuffer, settings, (ratio) => {
            if (jobId === processJobIdRef.current) {
              setProcessProgress((prev) => Math.max(prev, Math.min(97, Math.round(5 + ratio * 92))));
            }
          });
          finishResult(res);
        } catch (fallbackErr) {
          if (jobId === processJobIdRef.current) {
            setErrorMsg(
              fallbackErr instanceof Error
                ? fallbackErr.message
                : err instanceof Error
                ? err.message
                : 'Audio processing failed.'
            );
            setIsProcessing(false);
          }
        }
      }
    }, debounceMs);

    return () => {
      window.clearTimeout(timer);
      terminateWorkers();
    };
  }, [originalBuffer, settings, terminateWorkers]);

  // Cleanup URLs and Workers on unmount
  useEffect(() => {
    return () => {
      cancelAnimationFrame(rafPlayheadRef.current);
      exportAbortRef.current?.abort();
      terminateWorkers();
      audioCtxRef.current?.close().catch(() => {});
    };
  }, [terminateWorkers]);

  useEffect(() => {
    return () => {
      if (videoUrl) URL.revokeObjectURL(videoUrl);
    };
  }, [videoUrl]);

  useEffect(() => {
    return () => {
      if (originalWavUrl) URL.revokeObjectURL(originalWavUrl);
    };
  }, [originalWavUrl]);

  useEffect(() => {
    return () => {
      if (cleanedWavUrl) URL.revokeObjectURL(cleanedWavUrl);
    };
  }, [cleanedWavUrl]);

  const loadMediaBlob = useCallback(
    async (blob: Blob, name: string, kindHint?: MediaKind) => {
      stopPlayback(true);
      terminateWorkers();
      setErrorMsg(null);
      setProcessed(null);
      setCleanedWavUrl((prev) => {
        if (prev) URL.revokeObjectURL(prev);
        return null;
      });
      setIsLoadingMedia(true);

      try {
        const ctx = ensureAudioContext();
        const isVideo =
          kindHint === 'video' ||
          blob.type.startsWith('video/') ||
          /\.(mp4|mov|webm|m4v|mkv|avi|3gp)$/i.test(name);

        let decoded: AudioBuffer | null = null;
        try {
          let arrayBuf: ArrayBuffer | null = await blob.arrayBuffer();
          decoded = await ctx.decodeAudioData(arrayBuf);
          arrayBuf = null;
        } catch {
          decoded = null;
        }

        // If native decodeAudioData failed or returned empty (common on MKV, MOV, Opus/HEVC phone videos),
        // extract the audio track cleanly to 48kHz WAV via FFmpeg.wasm and decode that instead.
        if (!decoded || decoded.length === 0 || decoded.numberOfChannels === 0) {
          let extractedWavBuf: ArrayBuffer | null = await extractAudioFromVideo(blob, name);
          decoded = await ctx.decodeAudioData(extractedWavBuf);
          extractedWavBuf = null;
        }

        if (!decoded || decoded.length === 0 || decoded.numberOfChannels === 0) {
          throw new Error('This file has no playable audio track.');
        }

        const nextVideoUrl = isVideo ? URL.createObjectURL(blob) : null;
        const nextOrigWavUrl = URL.createObjectURL(encodeWav(decoded));

        setVideoUrl((prev) => {
          if (prev) URL.revokeObjectURL(prev);
          return nextVideoUrl;
        });
        setOriginalWavUrl((prev) => {
          if (prev) URL.revokeObjectURL(prev);
          return nextOrigWavUrl;
        });

        setMediaKind(isVideo ? 'video' : 'audio');
        if (isVideo) setActiveTab('video');
        setFileName(name);
        setOriginalBuffer(decoded);
        setSettings((prev) => (prev.noiseSampleRange ? { ...prev, noiseSampleRange: null } : prev));
        setCurrentTime(0);
        setListenMode('cleaned');
      } catch (err) {
        setErrorMsg(
          err instanceof Error && err.message
            ? err.message
            : 'Could not decode audio track from this file. Please try MP3, WAV, M4A, MP4, MOV, or WebM.'
        );
      } finally {
        setIsLoadingMedia(false);
      }
    },
    [stopPlayback, terminateWorkers, ensureAudioContext]
  );

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) {
      loadMediaBlob(file, file.name);
    }
    e.target.value = '';
  };

  const handleDrop = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setDragOver(false);
    const file = e.dataTransfer.files?.[0];
    if (file) {
      loadMediaBlob(file, file.name);
    }
  };

  const handleLoadDemo = async () => {
    stopPlayback(true);
    terminateWorkers();
    setErrorMsg(null);
    setProcessed(null);
    setCleanedWavUrl((prev) => {
      if (prev) URL.revokeObjectURL(prev);
      return null;
    });
    setIsLoadingMedia(true);
    try {
      const ctx = ensureAudioContext();
      const demoBuf = createDemoNoisyAudio(ctx);
      const nextOrigWavUrl = URL.createObjectURL(encodeWav(demoBuf));

      setVideoUrl((prev) => {
        if (prev) URL.revokeObjectURL(prev);
        return null;
      });
      setOriginalWavUrl((prev) => {
        if (prev) URL.revokeObjectURL(prev);
        return nextOrigWavUrl;
      });

      setMediaKind('audio');
      setFileName('sample-noisy-voice-fan-60hz.wav');
      setOriginalBuffer(demoBuf);
      setSettings({
        ...DEFAULT_SETTINGS,
        preset: 'room_hum',
        ...NOISE_PRESETS.room_hum.settings,
        humRemoval: '60',
        noiseSampleRange: null,
      });
      setCurrentTime(0);
      setListenMode('cleaned');
    } finally {
      setIsLoadingMedia(false);
    }
  };

  const switchStudioTab = (tab: StudioTab) => {
    setActiveTab(tab);
    const presetMap: Record<StudioTab, NoisePresetId> = {
      noise: 'balanced',
      video: 'outdoor',
      enhance: 'podcast',
    };
    const nextPreset = presetMap[tab];
    setSettings((prev) => ({
      ...prev,
      preset: nextPreset,
      ...NOISE_PRESETS[nextPreset].settings,
    }));
  };

  const handleDownloadWav = () => {
    if (!processed) return;
    const wavBlob = encodeWav(processed.cleanedBuffer);
    const url = URL.createObjectURL(wavBlob);
    const base = fileName.replace(/\.[^.]+$/, '') || 'cleaned-audio';
    const a = document.createElement('a');
    a.href = url;
    a.download = `${base}-denoised.wav`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 4000);
  };

  const handleExportVideo = async () => {
    if (!videoUrl || !processed) return;
    stopPlayback(false);
    setErrorMsg(null);
    setIsExportingVideo(true);
    setExportProgress(0);

    const controller = new AbortController();
    exportAbortRef.current = controller;

    try {
      const result = await exportCleanedVideo(
        videoUrl,
        processed.cleanedBuffer,
        (pct) => setExportProgress(pct),
        controller.signal,
        fileName
      );
      const url = URL.createObjectURL(result.blob);
      const base = fileName.replace(/\.[^.]+$/, '') || 'cleaned-video';
      const a = document.createElement('a');
      a.href = url;
      a.download = `${base}-denoised.${result.extension}`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 5000);
    } catch (err) {
      if (err instanceof Error && err.message !== 'Video export cancelled.') {
        setErrorMsg(err.message);
      }
    } finally {
      setIsExportingVideo(false);
      setExportProgress(0);
      exportAbortRef.current = null;
    }
  };

  const duration = originalBuffer?.duration ?? 0;

  return (
    <div id="top" className="min-h-screen flex flex-col bg-[#F8FAFC] text-slate-900">
      {/* Hidden universal file picker (Phone Gallery, Files, Voice Memos) */}
      <input
        ref={fileInputRef}
        type="file"
        accept="audio/*,video/*"
        onChange={handleFileChange}
        className="hidden"
      />

      {/* Dual synchronized native <audio> elements for 100% reliable mobile playback */}
      <audio
        ref={origAudioRef}
        src={originalWavUrl ?? undefined}
        preload="auto"
        onEnded={() => {
          if (mediaKind === 'audio') stopPlayback(true);
        }}
        className="hidden"
      />
      <audio
        ref={cleanAudioRef}
        src={cleanedWavUrl ?? undefined}
        preload="auto"
        onLoadedData={() => {
          const cEl = cleanAudioRef.current;
          const oEl = origAudioRef.current;
          const vEl = videoRef.current;
          if (!cEl || !oEl) return;
          cEl.muted = listenMode !== 'cleaned';
          cEl.volume = volume;
          if (isPlayingRef.current) {
            const master = mediaKind === 'video' && vEl ? vEl.currentTime : oEl.currentTime;
            cEl.currentTime = master;
            cEl.playbackRate = 1;
            cEl.play().catch(() => {});
          }
        }}
        onEnded={() => {
          if (mediaKind === 'audio') stopPlayback(true);
        }}
        className="hidden"
      />

      {/* 3-Zone Top Navigation Bar (56px height) */}
      <header className="sticky top-0 z-30 h-14 border-b border-slate-200 bg-white/95 backdrop-blur-md">
        <div className="max-w-7xl mx-auto h-full px-4 sm:px-6 flex items-center justify-between gap-8">
          <a
            href="#top"
            className="text-lg font-bold tracking-tight text-slate-900 font-display whitespace-nowrap shrink-0"
          >
            ClearWave
          </a>

          <nav className="hidden md:flex items-center gap-6 text-sm font-medium text-slate-600">
            <button
              type="button"
              onClick={() => {
                switchStudioTab('noise');
                studioRef.current?.scrollIntoView({ behavior: 'smooth' });
              }}
              className="hover:text-slate-900 transition-colors whitespace-nowrap shrink-0"
            >
              Reduce Noise
            </button>
            <button
              type="button"
              onClick={() => {
                switchStudioTab('video');
                studioRef.current?.scrollIntoView({ behavior: 'smooth' });
              }}
              className="hover:text-slate-900 transition-colors whitespace-nowrap shrink-0"
            >
              Video Cleaner
            </button>
            <button
              type="button"
              onClick={() => {
                switchStudioTab('enhance');
                studioRef.current?.scrollIntoView({ behavior: 'smooth' });
              }}
              className="hover:text-slate-900 transition-colors whitespace-nowrap shrink-0"
            >
              Voice Enhancer
            </button>
            <button
              type="button"
              onClick={() => howItWorksRef.current?.scrollIntoView({ behavior: 'smooth' })}
              className="hover:text-slate-900 transition-colors whitespace-nowrap shrink-0"
            >
              How It Works
            </button>
          </nav>

          <div className="flex items-center gap-2 shrink-0">
            <PWAInstallButton variant="header" />
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              className="min-h-[40px] px-3.5 sm:px-4 py-2 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-xs sm:text-sm font-semibold inline-flex items-center gap-2 transition-colors whitespace-nowrap shrink-0"
            >
              <Upload className="w-4 h-4" />
              Upload File
            </button>
          </div>
        </div>
      </header>

      <main
        ref={studioRef}
        className={`flex-1 max-w-7xl w-full mx-auto px-4 sm:px-6 py-6 sm:py-10 ${
          originalBuffer ? 'pb-24 lg:pb-12' : 'pb-14'
        }`}
      >
        {errorMsg && (
          <div className="mb-6 rounded-xl bg-red-50 border border-red-200 px-4 py-3 flex items-center justify-between gap-3 text-sm text-red-800">
            <span>{errorMsg}</span>
            <button
              type="button"
              onClick={() => setErrorMsg(null)}
              className="min-h-[36px] min-w-[36px] flex items-center justify-center rounded-lg hover:bg-red-100"
              aria-label="Dismiss error"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        )}

        {!originalBuffer ? (
          /* Clean Daylight Landing & Instant Studio Upload */
          <div className="space-y-14">
            <section className="max-w-4xl mx-auto text-center space-y-6 pt-2 sm:pt-4">
              <p className="text-xs sm:text-sm font-semibold text-blue-600">
                Audio + Video · 100% Free & On-Device In Your Browser
              </p>

              <h1 className="text-3xl sm:text-5xl font-bold tracking-tight text-slate-900 leading-[1.12] text-balance">
                Noise Remover — Remove Background Noise from Audio & Video
              </h1>

              <p className="text-base sm:text-lg text-slate-600 max-w-2xl mx-auto leading-relaxed">
                Clean wind, traffic, fan drone, electrical hum, and hiss right inside your phone
                or desktop browser. Your files never leave your device.
              </p>

              {/* Mode Selector Tabs */}
              <div className="inline-flex flex-wrap items-center justify-center gap-1 p-1.5 rounded-2xl bg-slate-200/70 border border-slate-200">
                {(
                  [
                    { id: 'noise', label: 'Reduce Noise' },
                    { id: 'video', label: 'Video Cleaner' },
                    { id: 'enhance', label: 'Voice Enhancer' },
                  ] as Array<{ id: StudioTab; label: string }>
                ).map((t) => (
                  <button
                    key={t.id}
                    type="button"
                    onClick={() => switchStudioTab(t.id)}
                    className={`min-h-[40px] px-4 py-2 rounded-xl text-xs sm:text-sm font-semibold transition-colors whitespace-nowrap ${
                      activeTab === t.id
                        ? 'bg-white text-slate-900 shadow-sm'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    {t.label}
                  </button>
                ))}
              </div>

              {/* Primary Upload & Record Drop Card */}
              <div
                onDragOver={(e) => {
                  e.preventDefault();
                  setDragOver(true);
                }}
                onDragLeave={() => setDragOver(false)}
                onDrop={handleDrop}
                className={`rounded-3xl bg-white border-2 border-dashed p-6 sm:p-10 shadow-sm transition-colors ${
                  dragOver ? 'border-blue-500 bg-blue-50/40' : 'border-slate-300'
                }`}
              >
                <div className="flex flex-col sm:flex-row items-center justify-center gap-3">
                  <button
                    type="button"
                    onClick={() => fileInputRef.current?.click()}
                    disabled={isLoadingMedia}
                    className="w-full sm:w-auto min-h-[48px] px-7 py-3.5 rounded-xl bg-blue-600 hover:bg-blue-700 text-white font-semibold text-sm sm:text-base inline-flex items-center justify-center gap-2 transition-colors whitespace-nowrap shadow-sm"
                  >
                    <Upload className="w-4 h-4" />
                    {isLoadingMedia ? 'Loading File…' : 'Upload Audio or Video'}
                  </button>

                  <button
                    type="button"
                    onClick={() => setMicModalOpen(true)}
                    className="w-full sm:w-auto min-h-[48px] px-6 py-3.5 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-900 font-semibold text-sm sm:text-base inline-flex items-center justify-center gap-2 transition-colors whitespace-nowrap"
                  >
                    <Mic className="w-4 h-4 text-blue-600" />
                    Record Audio
                  </button>

                  <button
                    type="button"
                    onClick={handleLoadDemo}
                    className="w-full sm:w-auto min-h-[48px] px-5 py-3.5 rounded-xl bg-white hover:bg-slate-50 border border-slate-200 text-slate-700 font-semibold text-sm inline-flex items-center justify-center gap-2 transition-colors whitespace-nowrap"
                  >
                    <Sparkles className="w-4 h-4 text-amber-500" />
                    Try Demo Sample
                  </button>
                </div>

                <p className="text-xs text-slate-500 mt-4">
                  Supports MP4, MOV, WebM video and MP3, WAV, M4A, AAC audio directly from your
                  phone Gallery or Files.
                </p>
              </div>
            </section>

            {/* Supported Capabilities Grid */}
            <section className="max-w-5xl mx-auto grid grid-cols-1 md:grid-cols-3 gap-5">
              <div className="rounded-2xl bg-white border border-slate-200 p-5 shadow-sm">
                <div className="w-10 h-10 rounded-xl bg-blue-50 text-blue-600 flex items-center justify-center mb-3">
                  <AudioLines className="w-5 h-5" />
                </div>
                <h2 className="text-base font-semibold text-slate-900">Audio Noise Cleaner</h2>
                <p className="text-sm text-slate-600 mt-1.5 leading-relaxed">
                  Removes fan noise, AC drone, background hiss, and 50/60 Hz hum from voice notes,
                  calls, and podcasts.
                </p>
              </div>

              <div className="rounded-2xl bg-white border border-slate-200 p-5 shadow-sm">
                <div className="w-10 h-10 rounded-xl bg-emerald-50 text-emerald-600 flex items-center justify-center mb-3">
                  <Film className="w-5 h-5" />
                </div>
                <h2 className="text-base font-semibold text-slate-900">Video Background Denoiser</h2>
                <p className="text-sm text-slate-600 mt-1.5 leading-relaxed">
                  Upload MP4 or MOV straight from your phone. Watch live Original vs Denoised
                  playback and export clean video.
                </p>
              </div>

              <div className="rounded-2xl bg-white border border-slate-200 p-5 shadow-sm">
                <div className="w-10 h-10 rounded-xl bg-amber-50 text-amber-600 flex items-center justify-center mb-3">
                  <Sliders className="w-5 h-5" />
                </div>
                <h2 className="text-base font-semibold text-slate-900">Custom Noise Profile</h2>
                <p className="text-sm text-slate-600 mt-1.5 leading-relaxed">
                  Automatically isolates noise floor or lets you drag across a quiet section to
                  target specific room sounds.
                </p>
              </div>
            </section>
          </div>
        ) : (
          /* Active Studio Workspace */
          <div className="space-y-5">
            {/* File Context Header */}
            <div className="flex flex-wrap items-center justify-between gap-3 pb-4 border-b border-slate-200">
              <div className="min-w-0">
                <div className="flex items-center gap-2 text-xs text-slate-500">
                  {mediaKind === 'video' ? (
                    <Film className="w-3.5 h-3.5 text-blue-600 shrink-0" />
                  ) : (
                    <AudioLines className="w-3.5 h-3.5 text-blue-600 shrink-0" />
                  )}
                  <span className="font-medium text-slate-700">
                    {mediaKind === 'video' ? 'Video Denoise Studio' : 'Audio Denoise Studio'}
                  </span>
                  <span aria-hidden="true">·</span>
                  <span className="font-mono tabular-nums">{formatClock(duration)}</span>
                  <span aria-hidden="true">·</span>
                  <span className="font-mono tabular-nums">
                    {(originalBuffer.sampleRate / 1000).toFixed(1)} kHz
                  </span>
                </div>
                <h1 className="text-lg sm:text-xl font-semibold text-slate-900 truncate mt-0.5">
                  {fileName}
                </h1>
              </div>

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setMicModalOpen(true)}
                  className="min-h-[40px] px-3.5 py-2 rounded-xl bg-white hover:bg-slate-50 border border-slate-200 text-xs font-semibold text-slate-700 inline-flex items-center gap-1.5 whitespace-nowrap shadow-xs"
                >
                  <Mic className="w-3.5 h-3.5 text-blue-600" />
                  Record New
                </button>
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  className="min-h-[40px] px-3.5 py-2 rounded-xl bg-white hover:bg-slate-50 border border-slate-200 text-xs font-semibold text-slate-700 inline-flex items-center gap-1.5 whitespace-nowrap shadow-xs"
                >
                  <Upload className="w-3.5 h-3.5" />
                  Change File
                </button>
              </div>
            </div>

            {/* Processing Banner while Worker Runs */}
            {isProcessing && (
              <div className="rounded-2xl bg-blue-50 border border-blue-200 px-4 py-3 flex items-center justify-between gap-4">
                <div className="text-xs sm:text-sm font-medium text-blue-900">
                  Removing background noise in browser…
                </div>
                <div className="flex items-center gap-3 w-40 sm:w-56">
                  <div className="flex-1 h-2 rounded-full bg-blue-200 overflow-hidden">
                    <div
                      className="h-full bg-blue-600 transition-all duration-150"
                      style={{ width: `${processProgress}%` }}
                    />
                  </div>
                  <span className="text-xs font-mono tabular-nums font-semibold text-blue-700 w-9 text-right">
                    {processProgress}%
                  </span>
                </div>
              </div>
            )}

            <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
              {/* Left Stage: Video + Before/After Player + Waveforms */}
              <div className="lg:col-span-7 space-y-4">
                {mediaKind === 'video' && videoUrl && (
                  <div className="rounded-2xl bg-white border border-slate-200 overflow-hidden shadow-sm">
                    <div className="relative bg-slate-950 aspect-video flex items-center justify-center">
                      <video
                        ref={videoRef}
                        src={videoUrl}
                        playsInline
                        preload="auto"
                        muted
                        onClick={togglePlayPause}
                        onWaiting={() => {
                          origAudioRef.current?.pause();
                          cleanAudioRef.current?.pause();
                        }}
                        onPlaying={() => {
                          const vEl = videoRef.current;
                          const oEl = origAudioRef.current;
                          const cEl = cleanAudioRef.current;
                          if (!vEl || !isPlayingRef.current) return;
                          const t = vEl.currentTime;
                          if (oEl) {
                            oEl.currentTime = t;
                            oEl.playbackRate = 1;
                            oEl.play().catch(() => {});
                          }
                          if (cEl) {
                            cEl.currentTime = t;
                            cEl.playbackRate = 1;
                            cEl.play().catch(() => {});
                          }
                        }}
                        onEnded={() => stopPlayback(true)}
                        className="w-full h-full object-contain cursor-pointer"
                      />
                      <div className="absolute top-3 left-3 px-2.5 py-1 rounded-md bg-slate-950/75 text-white text-xs font-medium">
                        {listenMode === 'cleaned'
                          ? 'Audio: Denoised'
                          : 'Audio: Original (With Noise)'}
                      </div>
                    </div>
                  </div>
                )}

                {/* Instant Before / After Player Card */}
                <div className="rounded-2xl bg-white border border-slate-200 p-4 sm:p-5 space-y-4 shadow-sm">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="flex items-center gap-3">
                      <button
                        type="button"
                        onClick={togglePlayPause}
                        disabled={!cleanedWavUrl}
                        className="min-h-[48px] px-5 rounded-xl bg-blue-600 hover:bg-blue-700 disabled:opacity-50 text-white font-semibold text-sm inline-flex items-center justify-center gap-2 transition-colors whitespace-nowrap shadow-sm"
                      >
                        {isPlaying ? (
                          <>
                            <Pause className="w-4 h-4 fill-current" />
                            Pause
                          </>
                        ) : (
                          <>
                            <Play className="w-4 h-4 fill-current" />
                            Play
                          </>
                        )}
                      </button>

                      <div className="text-sm font-mono tabular-nums text-slate-700">
                        {formatClock(currentTime)}{' '}
                        <span className="text-slate-400">/ {formatClock(duration)}</span>
                      </div>
                    </div>

                    {/* Instant Original vs Denoised Segmented Toggle */}
                    <div
                      role="group"
                      aria-label="Compare Original and Denoised Audio"
                      className="flex items-center p-1 rounded-xl bg-slate-100 border border-slate-200"
                    >
                      <button
                        type="button"
                        onClick={() => setListenMode('original')}
                        className={`min-h-[40px] px-4 rounded-lg text-xs font-semibold transition-colors whitespace-nowrap ${
                          listenMode === 'original'
                            ? 'bg-amber-500 text-white shadow-xs'
                            : 'text-slate-600 hover:text-slate-900'
                        }`}
                      >
                        Original
                      </button>
                      <button
                        type="button"
                        onClick={() => setListenMode('cleaned')}
                        className={`min-h-[40px] px-4 rounded-lg text-xs font-semibold transition-colors whitespace-nowrap inline-flex items-center gap-1.5 ${
                          listenMode === 'cleaned'
                            ? 'bg-emerald-600 text-white shadow-xs'
                            : 'text-slate-600 hover:text-slate-900'
                        }`}
                      >
                        <Check className="w-3.5 h-3.5" />
                        Denoised
                      </button>
                    </div>
                  </div>

                  {/* Scrub Bar & Volume */}
                  <div className="flex flex-col sm:flex-row sm:items-center gap-3">
                    <input
                      type="range"
                      aria-label="Playback position"
                      min={0}
                      max={Math.max(0.1, duration)}
                      step={0.05}
                      value={currentTime}
                      onChange={(e) => handleSeek(Number(e.target.value))}
                      className="studio-slider flex-1"
                    />
                    <div className="flex items-center gap-2 sm:w-36 shrink-0">
                      <Volume2 className="w-4 h-4 text-slate-500 shrink-0" />
                      <input
                        type="range"
                        aria-label="Playback volume"
                        min={0}
                        max={1}
                        step={0.02}
                        value={volume}
                        onChange={(e) => setVolume(Number(e.target.value))}
                        className="studio-slider"
                      />
                    </div>
                  </div>
                </div>

                {processed && (
                  <WaveformVisualizer
                    waveformBefore={processed.waveformBefore}
                    waveformAfter={processed.waveformAfter}
                    spectrumBefore={processed.spectrumBefore}
                    spectrumAfter={processed.spectrumAfter}
                    duration={duration}
                    currentTime={currentTime}
                    mode={listenMode}
                    noiseSampleRange={settings.noiseSampleRange}
                    onSeek={handleSeek}
                    onSelectNoiseRange={(range) =>
                      setSettings((prev) => ({ ...prev, noiseSampleRange: range }))
                    }
                  />
                )}
              </div>

              {/* Right Column: Export & Fine-Tune Controls */}
              <div className="lg:col-span-5 space-y-4">
                {/* Export Card First on Mobile/Desktop so download is 1 tap away */}
                <div className="rounded-2xl bg-white border border-slate-200 p-4 sm:p-5 space-y-3 shadow-sm">
                  <div className="flex items-center justify-between">
                    <div className="text-base font-semibold text-slate-900">
                      Download Clean File
                    </div>
                    {processed && (
                      <span className="text-xs font-mono tabular-nums font-semibold text-emerald-700">
                        -{processed.metrics.noiseReductionDb.toFixed(1)} dB noise
                      </span>
                    )}
                  </div>
                  <p className="text-xs text-slate-500">
                    Saves directly to your phone or computer with zero upload wait.
                  </p>

                  {isExportingVideo && (
                    <div className="rounded-xl bg-slate-50 border border-blue-200 p-3 space-y-2">
                      <div className="flex items-center justify-between text-xs">
                        <span className="text-slate-800 font-medium">
                          Encoding denoised video…
                        </span>
                        <span className="font-mono tabular-nums text-blue-700 font-semibold">
                          {exportProgress}%
                        </span>
                      </div>
                      <div className="w-full h-2 rounded-full bg-slate-200 overflow-hidden">
                        <div
                          className="h-full bg-blue-600 transition-all duration-150"
                          style={{ width: `${exportProgress}%` }}
                        />
                      </div>
                      <button
                        type="button"
                        onClick={() => exportAbortRef.current?.abort()}
                        className="text-xs text-red-600 hover:text-red-700 font-medium"
                      >
                        Cancel Export
                      </button>
                    </div>
                  )}

                  <div className="grid grid-cols-1 gap-2.5">
                    {mediaKind === 'video' && (
                      <button
                        type="button"
                        onClick={handleExportVideo}
                        disabled={!processed || isExportingVideo || isProcessing}
                        className="min-h-[48px] px-4 py-3 rounded-xl bg-blue-600 hover:bg-blue-700 disabled:opacity-50 text-white font-semibold text-sm flex items-center justify-center gap-2 transition-colors whitespace-nowrap shadow-sm"
                      >
                        <Film className="w-4 h-4" />
                        {isExportingVideo
                          ? `Encoding ${exportProgress}%`
                          : 'Download Clean Video'}
                      </button>
                    )}

                    <button
                      type="button"
                      onClick={handleDownloadWav}
                      disabled={!processed || isProcessing}
                      className={`min-h-[48px] px-4 py-3 rounded-xl font-semibold text-sm flex items-center justify-center gap-2 transition-colors whitespace-nowrap ${
                        mediaKind === 'video'
                          ? 'bg-slate-100 hover:bg-slate-200 text-slate-900'
                          : 'bg-blue-600 hover:bg-blue-700 text-white shadow-sm'
                      }`}
                    >
                      <Download className="w-4 h-4" />
                      Download Clean Audio (.wav)
                    </button>
                  </div>
                </div>

                {/* Toggleable Fine-Tune Studio Rack */}
                <div className="lg:hidden">
                  <button
                    type="button"
                    onClick={() => setShowAdvancedControls((v) => !v)}
                    className="w-full min-h-[44px] px-4 py-2.5 rounded-xl bg-white border border-slate-200 text-xs font-semibold text-slate-700 flex items-center justify-between"
                  >
                    <span>Fine-Tune Noise Controls</span>
                    <span>{showAdvancedControls ? 'Hide' : 'Show'}</span>
                  </button>
                </div>

                {showAdvancedControls && (
                  <ControlRack
                    settings={settings}
                    isProcessing={isProcessing}
                    progressPercent={processProgress}
                    metrics={processed?.metrics ?? null}
                    onChange={setSettings}
                    onReset={() => setSettings(DEFAULT_SETTINGS)}
                  />
                )}
              </div>
            </div>
          </div>
        )}

        {/* Always-available How It Works Section */}
        <section
          ref={howItWorksRef}
          className="max-w-5xl mx-auto mt-14 pt-8 border-t border-slate-200 grid grid-cols-1 md:grid-cols-3 gap-6"
        >
          <div>
            <h3 className="text-sm font-semibold text-slate-900">
              1. Upload or Record on Phone
            </h3>
            <p className="text-sm text-slate-600 mt-1.5 leading-relaxed">
              Pick any audio or video clip from your device, or tap Record Audio to capture
              directly from your microphone.
            </p>
          </div>
          <div>
            <h3 className="text-sm font-semibold text-slate-900">
              2. Compare Original vs Denoised
            </h3>
            <p className="text-sm text-slate-600 mt-1.5 leading-relaxed">
              Our spectral Wiener DSP filter runs in the background and lets you toggle Before /
              After live with zero lag.
            </p>
          </div>
          <div>
            <h3 className="text-sm font-semibold text-slate-900">
              3. Download Clean Audio or Video
            </h3>
            <p className="text-sm text-slate-600 mt-1.5 leading-relaxed">
              Export lossless WAV audio instantly or download your video with the cleaned voice
              track embedded.
            </p>
          </div>
        </section>
      </main>

      {/* Mobile Sticky Thumb Action Bar (56px height, keeps total sticky <=15% on mobile) */}
      {originalBuffer && (
        <div className="lg:hidden fixed bottom-0 left-0 right-0 z-40 h-14 px-3 bg-white/95 backdrop-blur-md border-t border-slate-200 flex items-center justify-between gap-2">
          <button
            type="button"
            onClick={togglePlayPause}
            disabled={!cleanedWavUrl}
            className="min-h-[44px] px-4 rounded-xl bg-blue-600 text-white font-semibold text-xs inline-flex items-center gap-1.5 whitespace-nowrap shrink-0"
          >
            {isPlaying ? (
              <Pause className="w-4 h-4 fill-current" />
            ) : (
              <Play className="w-4 h-4 fill-current" />
            )}
            {isPlaying ? 'Pause' : 'Play'}
          </button>

          <button
            type="button"
            onClick={() => setListenMode((m) => (m === 'cleaned' ? 'original' : 'cleaned'))}
            className={`min-h-[44px] flex-1 rounded-xl text-xs font-semibold border transition-colors whitespace-nowrap truncate px-2 ${
              listenMode === 'cleaned'
                ? 'bg-emerald-50 border-emerald-300 text-emerald-800'
                : 'bg-amber-50 border-amber-300 text-amber-800'
            }`}
          >
            {listenMode === 'cleaned' ? 'Denoised Audio' : 'Original Audio'}
          </button>

          <button
            type="button"
            onClick={mediaKind === 'video' ? handleExportVideo : handleDownloadWav}
            disabled={!processed || isExportingVideo || isProcessing}
            className="min-h-[44px] px-3.5 rounded-xl bg-slate-900 text-white font-semibold text-xs inline-flex items-center gap-1.5 whitespace-nowrap shrink-0"
          >
            <Download className="w-4 h-4" />
            {mediaKind === 'video' ? (isExportingVideo ? `${exportProgress}%` : 'Video') : 'WAV'}
          </button>
        </div>
      )}

      {/* Microphone Recorder Modal */}
      <MicRecorderModal
        isOpen={micModalOpen}
        onClose={() => setMicModalOpen(false)}
        onRecorded={(blob, name) => {
          setMicModalOpen(false);
          loadMediaBlob(blob, name, 'audio');
        }}
      />

      <OfflineIndicator />
    </div>
  );
}
