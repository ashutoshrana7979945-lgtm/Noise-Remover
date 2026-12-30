import { FFmpeg } from '@ffmpeg/ffmpeg';
import { encodeWav } from './noiseReducerEngine';

/**
 * Exports a video file with its original noisy audio replaced by the cleaned AudioBuffer.
 *
 * Primary path: FFmpeg.wasm stream-copy remuxing (`-c:v copy`), which preserves 100% of
 * the original video FPS (30/60 FPS), resolution, and smoothness with zero re-encoding lag.
 *
 * Fallback path: Direct `video.captureStream()` (or 720p canvas) MediaRecorder if FFmpeg
 * times out, fails WASM load, or encounters an unsupported codec/container.
 */

export interface VideoExportResult {
  blob: Blob;
  mimeType: string;
  extension: string;
}

const FFMPEG_CACHE_NAME = 'ffmpeg-core-cache';
const FFMPEG_WASM_PATH = '/ffmpeg/ffmpeg-core.wasm';

let ffmpegSingleton: FFmpeg | null = null;
let ffmpegLoadPromise: Promise<FFmpeg> | null = null;
let wasmBlobCachePromise: Promise<Blob> | null = null;
const wasmProgressListeners = new Set<(ratio: number) => void>();

function notifyWasmProgress(ratio: number) {
  for (const listener of wasmProgressListeners) {
    try {
      listener(ratio);
    } catch {
      // ignore listener errors
    }
  }
}

async function fetchAndCacheFFmpegWasm(): Promise<Blob> {
  if (typeof window !== 'undefined' && 'caches' in window) {
    try {
      const cache = await caches.open(FFMPEG_CACHE_NAME);
      const cached = await cache.match(FFMPEG_WASM_PATH);
      if (cached) {
        const blob = await cached.blob();
        if (blob.size > 1_000_000) {
          notifyWasmProgress(1);
          return blob;
        }
      }
    } catch {
      // Continue to network fetch if Cache API fails
    }
  }

  const controller = new AbortController();
  const fetchTimeout = window.setTimeout(() => controller.abort(), 35_000);

  try {
    const resp = await fetch(FFMPEG_WASM_PATH, { signal: controller.signal });
    if (!resp.ok) {
      throw new Error(`Failed to fetch FFmpeg core (${resp.status})`);
    }

    const totalHeader = Number(resp.headers.get('content-length') || 0);
    const total = totalHeader > 0 ? totalHeader : 32_232_419;
    let blob: Blob;

    if (resp.body && typeof resp.body.getReader === 'function') {
      const reader = resp.body.getReader();
      const chunks: BlobPart[] = [];
      let received = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          chunks.push(value);
          received += value.byteLength;
          notifyWasmProgress(Math.min(0.98, received / total));
        }
      }
      blob = new Blob(chunks, { type: 'application/wasm' });
    } else {
      blob = await resp.blob();
    }

    notifyWasmProgress(1);

    if (typeof window !== 'undefined' && 'caches' in window && blob.size > 1_000_000) {
      caches
        .open(FFMPEG_CACHE_NAME)
        .then((cache) =>
          cache.put(
            FFMPEG_WASM_PATH,
            new Response(blob, {
              headers: { 'Content-Type': 'application/wasm', 'Content-Length': String(blob.size) },
            })
          )
        )
        .catch(() => {});
    }

    return blob;
  } finally {
    window.clearTimeout(fetchTimeout);
  }
}

async function resolveWasmBlob(onRatio?: (ratio: number) => void): Promise<Blob> {
  if (onRatio) wasmProgressListeners.add(onRatio);
  try {
    if (!wasmBlobCachePromise) {
      wasmBlobCachePromise = fetchAndCacheFFmpegWasm().catch((err) => {
        wasmBlobCachePromise = null;
        throw err;
      });
    }
    return await wasmBlobCachePromise;
  } finally {
    if (onRatio) wasmProgressListeners.delete(onRatio);
  }
}

/**
 * Silently warms the offline cache for FFmpeg assets using the shared download promise
 * so background prefetch never races with an active video export.
 */
export async function warmFFmpegCache(): Promise<void> {
  if (typeof window === 'undefined' || !navigator.onLine) return;
  if ('caches' in window) {
    try {
      const cache = await caches.open(FFMPEG_CACHE_NAME);
      for (const asset of ['/ffmpeg/ffmpeg-worker.js', '/ffmpeg/ffmpeg-core.js']) {
        const hit = await cache.match(asset);
        if (!hit) await cache.add(asset).catch(() => {});
      }
    } catch {
      // ignore
    }
  }
  await resolveWasmBlob().catch(() => {});
}

async function getFFmpeg(
  onLoadRatio?: (ratio: number) => void,
  signal?: AbortSignal
): Promise<FFmpeg> {
  if (signal?.aborted) {
    throw new Error('Video export cancelled.');
  }
  if (ffmpegSingleton && ffmpegSingleton.loaded) {
    onLoadRatio?.(1);
    return ffmpegSingleton;
  }
  if (ffmpegLoadPromise) {
    if (onLoadRatio) wasmProgressListeners.add(onLoadRatio);
    try {
      return await ffmpegLoadPromise;
    } finally {
      if (onLoadRatio) wasmProgressListeners.delete(onLoadRatio);
    }
  }

  ffmpegLoadPromise = (async () => {
    const wasmBlob = await resolveWasmBlob(onLoadRatio);
    if (signal?.aborted) {
      throw new Error('Video export cancelled.');
    }

    const ffmpeg = new FFmpeg();
    const origin = window.location.origin;
    const wasmBlobUrl = URL.createObjectURL(wasmBlob);
    const loadController = new AbortController();

    const onCallerAbort = () => loadController.abort();
    signal?.addEventListener('abort', onCallerAbort, { once: true });

    const timeoutId = window.setTimeout(() => {
      loadController.abort();
    }, 20_000);

    try {
      await Promise.race([
        ffmpeg.load(
          {
            classWorkerURL: `${origin}/ffmpeg/ffmpeg-worker.js`,
            coreURL: `${origin}/ffmpeg/ffmpeg-core.js`,
            wasmURL: wasmBlobUrl,
          },
          { signal: loadController.signal }
        ),
        new Promise<never>((_, reject) => {
          loadController.signal.addEventListener(
            'abort',
            () => reject(new Error(signal?.aborted ? 'Video export cancelled.' : 'FFmpeg initialization timed out.')),
            { once: true }
          );
        }),
      ]);

      ffmpegSingleton = ffmpeg;
      return ffmpeg;
    } catch (err) {
      try {
        ffmpeg.terminate();
      } catch {
        // ignore
      }
      throw err;
    } finally {
      window.clearTimeout(timeoutId);
      signal?.removeEventListener('abort', onCallerAbort);
      URL.revokeObjectURL(wasmBlobUrl);
    }
  })().catch((err) => {
    ffmpegSingleton = null;
    ffmpegLoadPromise = null;
    throw err;
  });

  return ffmpegLoadPromise;
}

function guessInputExt(fileName?: string, mime?: string): string {
  const match = fileName?.match(/\.([a-z0-9]{2,5})$/i);
  if (match) return match[1].toLowerCase();
  if (mime?.includes('webm')) return 'webm';
  if (mime?.includes('quicktime')) return 'mov';
  if (mime?.includes('x-matroska')) return 'mkv';
  return 'mp4';
}

/**
 * Extracts and decodes the audio track from any video/media file into a 48kHz PCM WAV ArrayBuffer
 * via FFmpeg.wasm. Used as a reliable fallback when browser AudioContext.decodeAudioData() fails
 * on MKV, MOV, HEVC/Opus MP4, or large phone video recordings.
 */
export async function extractAudioFromVideo(
  blob: Blob,
  fileName?: string
): Promise<ArrayBuffer> {
  const ffmpeg = await getFFmpeg();
  const inExt = guessInputExt(fileName, blob.type);
  const inName = `probe_in.${inExt}`;
  const outWav = 'probe_audio.wav';

  let rawBytes: Uint8Array | null = new Uint8Array(await blob.arrayBuffer());
  try {
    await ffmpeg.writeFile(inName, rawBytes);
    rawBytes = null;

    const exitCode = await ffmpeg.exec(
      ['-y', '-i', inName, '-vn', '-acodec', 'pcm_s16le', '-ar', '48000', '-ac', '2', outWav],
      25_000
    );

    await ffmpeg.deleteFile(inName).catch(() => {});

    if (exitCode !== 0) {
      await ffmpeg.deleteFile(outWav).catch(() => {});
      throw new Error('Could not find a valid audio track in this video file.');
    }

    const wavData = await ffmpeg.readFile(outWav);
    await ffmpeg.deleteFile(outWav).catch(() => {});
    if (typeof wavData === 'string' || wavData.byteLength <= 44) {
      throw new Error('This video file appears to have a silent or missing audio track.');
    }

    const outCopy = new Uint8Array(wavData.byteLength);
    outCopy.set(wavData);
    return outCopy.buffer;
  } catch (err) {
    rawBytes = null;
    await ffmpeg.deleteFile(inName).catch(() => {});
    await ffmpeg.deleteFile(outWav).catch(() => {});
    try {
      ffmpeg.terminate();
    } catch {
      // ignore
    }
    ffmpegSingleton = null;
    ffmpegLoadPromise = null;
    throw err;
  }
}

async function probeAudioStartTime(ffmpeg: FFmpeg, inName: string): Promise<number> {
  const lines: string[] = [];
  const onLog = ({ message }: { message: string }) => {
    lines.push(message);
  };
  ffmpeg.on('log', onLog);
  try {
    await Promise.race([
      ffmpeg.ffprobe([
        '-v',
        'error',
        '-select_streams',
        'a:0',
        '-show_entries',
        'stream=start_time',
        '-of',
        'default=noprint_wrappers=1:nokey=1',
        inName,
      ]),
      new Promise<void>((resolve) => window.setTimeout(resolve, 4000)),
    ]);
    for (const line of lines) {
      const val = parseFloat(line.trim());
      if (Number.isFinite(val) && val > 0.015 && val < 60) {
        return val;
      }
    }
  } catch {
    // Ignore probe errors; default to 0 offset
  } finally {
    ffmpeg.off('log', onLog);
  }
  return 0;
}

async function exportWithFFmpegCopy(
  videoUrl: string,
  cleanedBuffer: AudioBuffer,
  onProgress: (percent: number) => void,
  signal?: AbortSignal,
  fileName?: string
): Promise<VideoExportResult> {
  if (signal?.aborted) throw new Error('Video export cancelled.');

  onProgress(6);
  const ffmpeg = await getFFmpeg((ratio) => {
    onProgress(Math.min(16, Math.round(6 + ratio * 10)));
  }, signal);
  if (signal?.aborted) throw new Error('Video export cancelled.');

  onProgress(18);
  const videoResp = await fetch(videoUrl, { signal });
  const videoBlob = await videoResp.blob();
  let videoBytes: Uint8Array | null = new Uint8Array(await videoBlob.arrayBuffer());
  const wavBlob = encodeWav(cleanedBuffer);
  let wavBytes: Uint8Array | null = new Uint8Array(await wavBlob.arrayBuffer());

  if (signal?.aborted) throw new Error('Video export cancelled.');

  const durationSec = Math.max(0.1, cleanedBuffer.duration);
  const inExt = guessInputExt(fileName, videoBlob.type);
  const isWebm = inExt === 'webm';
  let outExt = isWebm ? 'webm' : 'mp4';
  const inName = `input_video.${inExt}`;
  const wavName = 'cleaned_audio.wav';
  let outName = `output_clean.${outExt}`;

  let lastMuxActivity = Date.now();
  const progressHandler = ({ progress, time }: { progress: number; time?: number }) => {
    lastMuxActivity = Date.now();
    const ratioFromTime =
      typeof time === 'number' && time > 0 ? time / (durationSec * 1_000_000) : 0;
    const ratio = Math.max(0, Math.min(1, ratioFromTime > 0 ? ratioFromTime : progress));
    if (Number.isFinite(ratio)) {
      onProgress(Math.min(96, Math.round(30 + ratio * 65)));
    }
  };
  ffmpeg.on('progress', progressHandler);

  // Guard against silent worker stalls during muxing: if no progress for 25s, abort into MediaRecorder fallback
  const muxController = new AbortController();
  const onCallerAbort = () => muxController.abort();
  signal?.addEventListener('abort', onCallerAbort, { once: true });
  const muxWatchdog = window.setInterval(() => {
    if (Date.now() - lastMuxActivity > 25_000) {
      muxController.abort();
    }
  }, 2000);

  try {
    onProgress(20);
    await ffmpeg.writeFile(inName, videoBytes);
    videoBytes = null;
    onProgress(24);
    await ffmpeg.writeFile(wavName, wavBytes);
    wavBytes = null;
    onProgress(27);

    // Match original audio container start_time so decodeAudioData never shifts lip-sync
    const audioStartOffset = await probeAudioStartTime(ffmpeg, inName);
    const audioInputArgs =
      audioStartOffset > 0.015 ? ['-itsoffset', audioStartOffset.toFixed(4), '-i', wavName] : ['-i', wavName];
    onProgress(30);
    lastMuxActivity = Date.now();

    const buildArgs = (targetExt: string, targetFile: string): string[] => {
      if (targetExt === 'webm') {
        return [
          '-y',
          '-i',
          inName,
          ...audioInputArgs,
          '-map',
          '0:v:0',
          '-map',
          '1:a:0',
          '-c:v',
          'copy',
          '-c:a',
          'libopus',
          '-b:a',
          '128k',
          '-max_muxing_queue_size',
          '1024',
          targetFile,
        ];
      }
      if (targetExt === 'mkv') {
        return [
          '-y',
          '-i',
          inName,
          ...audioInputArgs,
          '-map',
          '0:v:0',
          '-map',
          '1:a:0',
          '-c:v',
          'copy',
          '-c:a',
          'aac',
          '-b:a',
          '128k',
          '-max_muxing_queue_size',
          '1024',
          targetFile,
        ];
      }
      return [
        '-y',
        '-i',
        inName,
        ...audioInputArgs,
        '-map',
        '0:v:0',
        '-map',
        '1:a:0',
        '-c:v',
        'copy',
        '-c:a',
        'aac',
        '-b:a',
        '128k',
        '-movflags',
        '+faststart',
        '-max_muxing_queue_size',
        '1024',
        targetFile,
      ];
    };

    let exitCode = await ffmpeg.exec(buildArgs(outExt, outName), -1, {
      signal: muxController.signal,
    });

    // If MP4/WebM container rejects exotic video codec with -c:v copy, retry MKV stream-copy to keep 100% original FPS
    if (exitCode !== 0 && outExt !== 'mkv' && !muxController.signal.aborted) {
      await ffmpeg.deleteFile(outName).catch(() => {});
      outExt = 'mkv';
      outName = 'output_clean.mkv';
      lastMuxActivity = Date.now();
      exitCode = await ffmpeg.exec(buildArgs('mkv', outName), -1, {
        signal: muxController.signal,
      });
    }

    // Free large input/wav buffers inside WASM MEMFS immediately before reading output
    await ffmpeg.deleteFile(inName).catch(() => {});
    await ffmpeg.deleteFile(wavName).catch(() => {});

    if (exitCode !== 0) {
      throw new Error(`FFmpeg stream-copy exited with status ${exitCode}`);
    }

    const outData = await ffmpeg.readFile(outName);
    await ffmpeg.deleteFile(outName).catch(() => {});
    if (typeof outData === 'string' || outData.byteLength < 1024) {
      throw new Error('FFmpeg produced an empty video file.');
    }

    onProgress(100);
    const outMime =
      outExt === 'webm' ? 'video/webm' : outExt === 'mkv' ? 'video/x-matroska' : 'video/mp4';
    const finalBytes = new Uint8Array(outData.byteLength);
    finalBytes.set(outData);
    return {
      blob: new Blob([finalBytes], { type: outMime }),
      mimeType: outMime,
      extension: outExt,
    };
  } catch (err) {
    ffmpeg.deleteFile(inName).catch(() => {});
    ffmpeg.deleteFile(wavName).catch(() => {});
    ffmpeg.deleteFile(outName).catch(() => {});
    try {
      ffmpeg.terminate();
    } catch {
      // ignore
    }
    ffmpegSingleton = null;
    ffmpegLoadPromise = null;
    if (signal?.aborted) {
      throw new Error('Video export cancelled.');
    }
    throw err;
  } finally {
    window.clearInterval(muxWatchdog);
    signal?.removeEventListener('abort', onCallerAbort);
    ffmpeg.off('progress', progressHandler);
  }
}

function pickSupportedVideoMime(): { mimeType: string; extension: string } {
  const candidates: Array<{ mimeType: string; extension: string }> = [
    { mimeType: 'video/mp4;codecs=avc1.42E01E,mp4a.40.2', extension: 'mp4' },
    { mimeType: 'video/mp4', extension: 'mp4' },
    { mimeType: 'video/webm;codecs=vp8,opus', extension: 'webm' },
    { mimeType: 'video/webm;codecs=vp9,opus', extension: 'webm' },
    { mimeType: 'video/webm', extension: 'webm' },
  ];

  if (typeof MediaRecorder === 'undefined') {
    throw new Error('Video recording is not supported in this browser. Download Clean WAV Audio instead.');
  }

  for (const c of candidates) {
    if (MediaRecorder.isTypeSupported(c.mimeType)) {
      return c;
    }
  }
  return { mimeType: '', extension: 'webm' };
}

async function exportWithMediaRecorderFallback(
  videoUrl: string,
  cleanedBuffer: AudioBuffer,
  onProgress: (percent: number) => void,
  signal?: AbortSignal
): Promise<VideoExportResult> {
  const { mimeType, extension } = pickSupportedVideoMime();

  const video = document.createElement('video');
  video.src = videoUrl;
  video.muted = true;
  video.playsInline = true;
  video.crossOrigin = 'anonymous';
  // Keep full-sized offscreen (not 2px or opacity:0.001) so Chrome does not throttle decode FPS
  video.style.position = 'fixed';
  video.style.left = '-9999px';
  video.style.top = '0';
  video.style.width = '640px';
  video.style.height = '360px';
  video.style.opacity = '1';
  video.style.pointerEvents = 'none';
  document.body.appendChild(video);

  await new Promise<void>((resolve, reject) => {
    const onLoaded = () => {
      cleanup();
      resolve();
    };
    const onError = () => {
      cleanup();
      video.remove();
      reject(new Error('Could not decode video frames for export.'));
    };
    const cleanup = () => {
      video.removeEventListener('loadedmetadata', onLoaded);
      video.removeEventListener('error', onError);
    };
    video.addEventListener('loadedmetadata', onLoaded);
    video.addEventListener('error', onError);
  });

  const duration = Math.max(0.1, video.duration || cleanedBuffer.duration);
  const AudioCtx =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
  const audioCtx = new AudioCtx({ sampleRate: cleanedBuffer.sampleRate });
  const dest = audioCtx.createMediaStreamDestination();
  const bufferSource = audioCtx.createBufferSource();
  bufferSource.buffer = cleanedBuffer;
  bufferSource.connect(dest);

  type CaptureVideo = HTMLVideoElement & {
    captureStream?: (fps?: number) => MediaStream;
    mozCaptureStream?: (fps?: number) => MediaStream;
    requestVideoFrameCallback?: (cb: () => void) => number;
  };
  const capVideo = video as CaptureVideo;
  const directCapture =
    typeof capVideo.captureStream === 'function'
      ? capVideo.captureStream(60)
      : typeof capVideo.mozCaptureStream === 'function'
      ? capVideo.mozCaptureStream(60)
      : null;

  let videoTracks: MediaStreamTrack[] = [];
  let canvas: HTMLCanvasElement | null = null;
  let ctx2d: CanvasRenderingContext2D | null = null;

  if (directCapture && directCapture.getVideoTracks().length > 0) {
    videoTracks = directCapture.getVideoTracks();
  } else {
    const width = video.videoWidth || 1280;
    const height = video.videoHeight || 720;
    canvas = document.createElement('canvas');
    const scale = Math.min(1, 1280 / Math.max(width, height));
    canvas.width = Math.max(2, Math.round((width * scale) / 2) * 2);
    canvas.height = Math.max(2, Math.round((height * scale) / 2) * 2);
    ctx2d = canvas.getContext('2d', { alpha: false });
    if (!ctx2d || typeof canvas.captureStream !== 'function') {
      video.remove();
      audioCtx.close().catch(() => {});
      throw new Error('Video frame export is not supported in this browser. Download Clean WAV Audio instead.');
    }
    videoTracks = canvas.captureStream(30).getVideoTracks();
  }

  const combinedStream = new MediaStream([...videoTracks, ...dest.stream.getAudioTracks()]);
  const chunks: BlobPart[] = [];
  const recorder = mimeType
    ? new MediaRecorder(combinedStream, { mimeType, videoBitsPerSecond: 6_000_000 })
    : new MediaRecorder(combinedStream);

  recorder.ondataavailable = (ev) => {
    if (ev.data && ev.data.size > 0) chunks.push(ev.data);
  };

  let rafId = 0;
  let aborted = false;
  let startedAudio = false;
  let audioStartCtxTime = 0;
  let audioStartVideoTime = 0;
  let virtualAudioTime = 0;
  let lastCtxTick = 0;

  const stopAll = () => {
    cancelAnimationFrame(rafId);
    try {
      video.pause();
    } catch {
      // ignore
    }
    try {
      if (startedAudio) bufferSource.stop();
    } catch {
      // ignore
    }
    video.remove();
    combinedStream.getTracks().forEach((t) => t.stop());
    audioCtx.close().catch(() => {});
  };

  return new Promise<VideoExportResult>((resolve, reject) => {
    const handleAbort = () => {
      aborted = true;
      if (recorder.state !== 'inactive') recorder.stop();
      stopAll();
      reject(new Error('Video export cancelled.'));
    };

    if (signal) {
      if (signal.aborted) {
        handleAbort();
        return;
      }
      signal.addEventListener('abort', handleAbort, { once: true });
    }

    recorder.onstop = () => {
      signal?.removeEventListener('abort', handleAbort);
      stopAll();
      if (aborted) return;
      onProgress(100);
      const outType = recorder.mimeType || mimeType || 'video/webm';
      const outExt = outType.includes('mp4') ? 'mp4' : extension;
      resolve({
        blob: new Blob(chunks, { type: outType }),
        mimeType: outType,
        extension: outExt,
      });
    };

    recorder.onerror = () => {
      signal?.removeEventListener('abort', handleAbort);
      stopAll();
      reject(new Error('MediaRecorder failed while encoding cleaned video.'));
    };

    const drawLoop = () => {
      if (aborted) return;
      if (ctx2d && canvas) {
        ctx2d.drawImage(video, 0, 0, canvas.width, canvas.height);
      }
      if (startedAudio && !video.paused && !video.ended) {
        const nowCtx = audioCtx.currentTime;
        const dt = Math.max(0, nowCtx - lastCtxTick);
        lastCtxTick = nowCtx;
        virtualAudioTime += dt * bufferSource.playbackRate.value;
        const drift = video.currentTime - virtualAudioTime;
        const nextRate = Math.max(0.85, Math.min(1.18, 1 + drift * 2.0));
        if (Math.abs(drift) < 0.015) {
          bufferSource.playbackRate.value = 1;
        } else {
          bufferSource.playbackRate.value = nextRate;
        }
      }
      const pct = Math.min(99, Math.round((video.currentTime / duration) * 100));
      onProgress(pct);
      if (!video.ended && !video.paused) {
        rafId = requestAnimationFrame(drawLoop);
      }
    };

    video.onended = () => {
      if (ctx2d && canvas) {
        ctx2d.drawImage(video, 0, 0, canvas.width, canvas.height);
      }
      if (recorder.state !== 'inactive') recorder.stop();
    };

    const startSyncCapture = () => {
      if (aborted || startedAudio) return;
      startedAudio = true;
      if (ctx2d && canvas) {
        ctx2d.drawImage(video, 0, 0, canvas.width, canvas.height);
      }
      audioStartVideoTime = Math.max(0, video.currentTime);
      virtualAudioTime = audioStartVideoTime;
      audioStartCtxTime = audioCtx.currentTime;
      lastCtxTick = audioStartCtxTime;
      recorder.start(500);
      bufferSource.start(0, audioStartVideoTime);
      rafId = requestAnimationFrame(drawLoop);
    };

    video.currentTime = 0;
    audioCtx
      .resume()
      .then(() => video.play())
      .then(() => {
        if (typeof capVideo.requestVideoFrameCallback === 'function') {
          capVideo.requestVideoFrameCallback(() => startSyncCapture());
        } else {
          window.setTimeout(startSyncCapture, 60);
        }
      })
      .catch((err) => {
        if (recorder.state !== 'inactive') recorder.stop();
        stopAll();
        reject(err instanceof Error ? err : new Error('Failed to start video playback for export.'));
      });
  });
}

export async function exportCleanedVideo(
  videoUrl: string,
  cleanedBuffer: AudioBuffer,
  onProgress: (percent: number) => void,
  signal?: AbortSignal,
  fileName?: string
): Promise<VideoExportResult> {
  let highestPct = 0;
  const reportMonotonic = (pct: number) => {
    const safe = Math.max(highestPct, Math.min(100, Math.round(pct)));
    if (safe !== highestPct) {
      highestPct = safe;
      onProgress(safe);
    }
  };

  try {
    return await exportWithFFmpegCopy(videoUrl, cleanedBuffer, reportMonotonic, signal, fileName);
  } catch (err) {
    if (err instanceof Error && err.message === 'Video export cancelled.') {
      throw err;
    }
    if (signal?.aborted) {
      throw new Error('Video export cancelled.');
    }
    console.warn('[ClearWave Export] FFmpeg stream-copy failed, falling back to MediaRecorder:', err);
    const startPct = Math.min(40, Math.max(8, highestPct));
    const reportFallback = (pct: number) => {
      reportMonotonic(startPct + (pct / 100) * (100 - startPct));
    };
    return exportWithMediaRecorderFallback(videoUrl, cleanedBuffer, reportFallback, signal);
  }
}
