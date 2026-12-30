import React, { useEffect, useRef, useState } from 'react';
import { Scissors, RotateCcw } from 'lucide-react';

interface WaveformVisualizerProps {
  waveformBefore: Float32Array;
  waveformAfter: Float32Array;
  spectrumBefore: Float32Array;
  spectrumAfter: Float32Array;
  duration: number;
  currentTime: number;
  mode: 'cleaned' | 'original';
  noiseSampleRange: [number, number] | null;
  onSeek: (timeSec: number) => void;
  onSelectNoiseRange: (range: [number, number] | null) => void;
}

function formatTime(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return '0:00';
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${s.toString().padStart(2, '0')}`;
}

export const WaveformVisualizer: React.FC<WaveformVisualizerProps> = ({
  waveformBefore,
  waveformAfter,
  spectrumBefore,
  spectrumAfter,
  duration,
  currentTime,
  mode,
  noiseSampleRange,
  onSeek,
  onSelectNoiseRange,
}) => {
  const waveCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const specCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const [samplingMode, setSamplingMode] = useState(false);
  const [dragStartSec, setDragStartSec] = useState<number | null>(null);
  const [dragCurrentSec, setDragCurrentSec] = useState<number | null>(null);
  const [resizeTick, setResizeTick] = useState(0);

  useEffect(() => {
    const el = waveCanvasRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => setResizeTick((t) => t + 1));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    const canvas = waveCanvasRef.current;
    if (!canvas) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const rect = canvas.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return;

    canvas.width = Math.round(rect.width * dpr);
    canvas.height = Math.round(rect.height * dpr);
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    ctx.scale(dpr, dpr);
    const w = rect.width;
    const h = rect.height;
    const midY = h / 2;

    ctx.clearRect(0, 0, w, h);

    ctx.strokeStyle = 'rgba(15, 23, 42, 0.08)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, midY);
    ctx.lineTo(w, midY);
    ctx.stroke();

    const activeRange =
      dragStartSec !== null && dragCurrentSec !== null
        ? [Math.min(dragStartSec, dragCurrentSec), Math.max(dragStartSec, dragCurrentSec)]
        : noiseSampleRange;

    if (activeRange && duration > 0) {
      const x1 = (activeRange[0] / duration) * w;
      const x2 = (activeRange[1] / duration) * w;
      ctx.fillStyle = 'rgba(217, 119, 6, 0.14)';
      ctx.fillRect(x1, 0, Math.max(2, x2 - x1), h);
      ctx.strokeStyle = 'rgba(217, 119, 6, 0.75)';
      ctx.lineWidth = 1.5;
      ctx.strokeRect(x1, 0.5, Math.max(2, x2 - x1), h - 1);
    }

    const bins = waveformBefore.length;
    if (bins > 0) {
      const barStep = w / bins;
      const barWidth = Math.max(1.5, barStep * 0.65);
      const progressRatio = duration > 0 ? Math.min(1, Math.max(0, currentTime / duration)) : 0;

      for (let i = 0; i < bins; i++) {
        const x = i * barStep;
        const binRatio = i / bins;
        const played = binRatio <= progressRatio;

        const ampBefore = Math.max(0.03, waveformBefore[i]);
        const ampAfter = Math.max(0.02, waveformAfter[i]);

        const hBefore = ampBefore * (h * 0.86);
        const hAfter = ampAfter * (h * 0.86);

        // Original signal silhouette
        ctx.fillStyle =
          mode === 'original'
            ? played
              ? '#D97706'
              : 'rgba(217, 119, 6, 0.35)'
            : 'rgba(148, 163, 184, 0.42)';
        ctx.fillRect(x, midY - hBefore / 2, barWidth, hBefore);

        // Denoised foreground
        if (mode === 'cleaned') {
          ctx.fillStyle = played ? '#2563EB' : 'rgba(37, 99, 235, 0.45)';
          ctx.fillRect(x, midY - hAfter / 2, barWidth, hAfter);
        }
      }

      if (duration > 0) {
        const px = progressRatio * w;
        ctx.strokeStyle = '#0F172A';
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(px, 4);
        ctx.lineTo(px, h - 4);
        ctx.stroke();
      }
    }
  }, [waveformBefore, waveformAfter, duration, currentTime, mode, noiseSampleRange, dragStartSec, dragCurrentSec, resizeTick]);

  useEffect(() => {
    const canvas = specCanvasRef.current;
    if (!canvas) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const rect = canvas.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return;

    canvas.width = Math.round(rect.width * dpr);
    canvas.height = Math.round(rect.height * dpr);
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    ctx.scale(dpr, dpr);
    const w = rect.width;
    const h = rect.height;
    ctx.clearRect(0, 0, w, h);

    ctx.strokeStyle = 'rgba(15, 23, 42, 0.06)';
    ctx.lineWidth = 1;
    for (const db of [-20, -40, -60, -80]) {
      const y = ((0 - db) / 90) * h;
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(w, y);
      ctx.stroke();
    }

    const bands = spectrumBefore.length;
    if (bands === 0) return;
    const step = w / bands;
    const barW = Math.max(3, step * 0.62);

    for (let i = 0; i < bands; i++) {
      const x = i * step + (step - barW) / 2;
      const beforeNorm = Math.max(0.02, (spectrumBefore[i] + 90) / 90);
      const afterNorm = Math.max(0.02, (spectrumAfter[i] + 90) / 90);

      const beforeH = beforeNorm * (h - 6);
      const afterH = afterNorm * (h - 6);

      ctx.fillStyle = 'rgba(217, 119, 6, 0.25)';
      ctx.fillRect(x, h - beforeH, barW, beforeH);

      ctx.fillStyle = mode === 'cleaned' ? 'rgba(37, 99, 235, 0.85)' : 'rgba(217, 119, 6, 0.78)';
      ctx.fillRect(x, h - (mode === 'cleaned' ? afterH : beforeH), barW, mode === 'cleaned' ? afterH : beforeH);
    }
  }, [spectrumBefore, spectrumAfter, mode, resizeTick]);

  const clientXToTime = (clientX: number): number => {
    const canvas = waveCanvasRef.current;
    if (!canvas || duration <= 0) return 0;
    const rect = canvas.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    return ratio * duration;
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (duration <= 0) return;
    const t = clientXToTime(e.clientX);
    if (samplingMode) {
      e.currentTarget.setPointerCapture(e.pointerId);
      setDragStartSec(t);
      setDragCurrentSec(t);
    } else {
      onSeek(t);
    }
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!samplingMode || dragStartSec === null) return;
    setDragCurrentSec(clientXToTime(e.clientX));
  };

  const handlePointerUp = () => {
    if (!samplingMode || dragStartSec === null || dragCurrentSec === null) return;
    const start = Math.min(dragStartSec, dragCurrentSec);
    const end = Math.max(dragStartSec, dragCurrentSec);
    if (end - start >= 0.15) {
      onSelectNoiseRange([Number(start.toFixed(2)), Number(end.toFixed(2))]);
    }
    setDragStartSec(null);
    setDragCurrentSec(null);
    setSamplingMode(false);
  };

  return (
    <div className="space-y-4">
      <div className="rounded-2xl bg-white border border-slate-200 p-4 shadow-sm">
        <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
          <div className="flex items-center gap-3 text-xs text-slate-600">
            <span className="font-semibold text-slate-900">Before / After Waveform</span>
            <span aria-hidden="true">·</span>
            <span className="inline-flex items-center gap-1.5">
              <span className="w-2.5 h-2.5 rounded-sm bg-slate-400 inline-block" />
              Original
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span className="w-2.5 h-2.5 rounded-sm bg-blue-600 inline-block" />
              Denoised
            </span>
          </div>

          <div className="flex items-center gap-2">
            {noiseSampleRange && (
              <button
                type="button"
                onClick={() => onSelectNoiseRange(null)}
                className="min-h-[38px] px-3 py-1 rounded-lg text-xs font-medium text-amber-800 bg-amber-50 hover:bg-amber-100 border border-amber-200 inline-flex items-center gap-1.5 transition-colors whitespace-nowrap"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                Auto Profile
              </button>
            )}
            <button
              type="button"
              onClick={() => setSamplingMode((v) => !v)}
              className={`min-h-[38px] px-3 py-1 rounded-lg text-xs font-medium inline-flex items-center gap-1.5 border transition-colors whitespace-nowrap ${
                samplingMode
                  ? 'bg-amber-500 text-white border-amber-500'
                  : 'bg-slate-50 text-slate-700 border-slate-200 hover:bg-slate-100'
              }`}
              title="Drag over a quiet noise-only section to calibrate the filter"
            >
              <Scissors className="w-3.5 h-3.5" />
              {samplingMode ? 'Drag Noise Region…' : 'Sample Noise'}
            </button>
          </div>
        </div>

        <canvas
          ref={waveCanvasRef}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          className={`w-full h-32 sm:h-36 rounded-xl bg-slate-50 border border-slate-100 touch-none select-none ${
            samplingMode ? 'cursor-crosshair' : 'cursor-pointer'
          }`}
        />

        <div className="flex items-center justify-between mt-2 text-xs font-mono tabular-nums text-slate-500">
          <span>{formatTime(currentTime)}</span>
          <span className="text-slate-500 font-sans">
            {noiseSampleRange
              ? `Noise sample: ${noiseSampleRange[0].toFixed(1)}s – ${noiseSampleRange[1].toFixed(1)}s`
              : samplingMode
              ? 'Drag over a quiet background-only section'
              : 'Tap waveform to seek'}
          </span>
          <span>{formatTime(duration)}</span>
        </div>
      </div>

      <div className="rounded-2xl bg-white border border-slate-200 p-4 shadow-sm">
        <div className="flex items-center justify-between gap-2 mb-2.5">
          <span className="text-xs font-semibold text-slate-900">
            Frequency Spectrum (50 Hz – 16 kHz)
          </span>
          <span className="text-xs font-mono tabular-nums text-slate-500">
            {mode === 'cleaned' ? 'Denoised Output' : 'Original Input'}
          </span>
        </div>
        <canvas ref={specCanvasRef} className="w-full h-24 rounded-xl bg-slate-50 border border-slate-100" />
        <div className="flex justify-between mt-1.5 text-[11px] font-mono tabular-nums text-slate-500">
          <span>60 Hz Hum</span>
          <span>300 Hz</span>
          <span>1 kHz Voice</span>
          <span>4 kHz Clarity</span>
          <span>16 kHz Hiss</span>
        </div>
      </div>
    </div>
  );
};
