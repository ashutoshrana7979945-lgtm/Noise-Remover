import React, { useEffect, useRef, useState } from 'react';
import { Mic, Square, X } from 'lucide-react';

interface MicRecorderModalProps {
  isOpen: boolean;
  onClose: () => void;
  onRecorded: (blob: Blob, filename: string) => void;
}

export const MicRecorderModal: React.FC<MicRecorderModalProps> = ({
  isOpen,
  onClose,
  onRecorded,
}) => {
  const [recording, setRecording] = useState(false);
  const [elapsedSec, setElapsedSec] = useState(0);
  const [error, setError] = useState<string | null>(null);

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const rafRef = useRef<number>(0);
  const timerRef = useRef<number>(0);
  const chunksRef = useRef<BlobPart[]>([]);

  const cleanupMedia = () => {
    window.clearInterval(timerRef.current);
    cancelAnimationFrame(rafRef.current);
    if (mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive') {
      mediaRecorderRef.current.stop();
    }
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
    audioCtxRef.current?.close().catch(() => {});
    audioCtxRef.current = null;
    setRecording(false);
  };

  useEffect(() => {
    if (!isOpen) {
      cleanupMedia();
      setElapsedSec(0);
      setError(null);
    }
    return () => cleanupMedia();
  }, [isOpen]);

  const startRecording = async () => {
    setError(null);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          noiseSuppression: false,
          echoCancellation: false,
          autoGainControl: false,
        },
      });
      streamRef.current = stream;

      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      const ctx = new AudioCtx();
      audioCtxRef.current = ctx;

      const source = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 256;
      source.connect(analyser);

      const dataArr = new Uint8Array(analyser.frequencyBinCount);
      const drawMeter = () => {
        const canvas = canvasRef.current;
        if (canvas) {
          const c2d = canvas.getContext('2d');
          if (c2d) {
            analyser.getByteTimeDomainData(dataArr);
            c2d.fillStyle = '#F8FAFC';
            c2d.fillRect(0, 0, canvas.width, canvas.height);
            c2d.strokeStyle = '#2563EB';
            c2d.lineWidth = 2;
            c2d.beginPath();
            const sliceW = canvas.width / dataArr.length;
            for (let i = 0; i < dataArr.length; i++) {
              const v = dataArr[i] / 128.0;
              const y = (v * canvas.height) / 2;
              if (i === 0) c2d.moveTo(0, y);
              else c2d.lineTo(i * sliceW, y);
            }
            c2d.stroke();
          }
        }
        rafRef.current = requestAnimationFrame(drawMeter);
      };
      drawMeter();

      chunksRef.current = [];
      const mr = new MediaRecorder(stream);
      mediaRecorderRef.current = mr;

      mr.ondataavailable = (ev) => {
        if (ev.data.size > 0) chunksRef.current.push(ev.data);
      };

      mr.onstop = () => {
        const mime = mr.mimeType || 'audio/webm';
        const ext = mime.includes('mp4') ? 'm4a' : 'webm';
        const blob = new Blob(chunksRef.current, { type: mime });
        stream.getTracks().forEach((t) => t.stop());
        if (blob.size > 0) {
          onRecorded(blob, `mic-recording-${Date.now()}.${ext}`);
        }
      };

      mr.start(200);
      setRecording(true);
      setElapsedSec(0);
      timerRef.current = window.setInterval(() => {
        setElapsedSec((s) => s + 1);
      }, 1000);
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : 'Microphone access denied. Please allow microphone permission in your browser.'
      );
    }
  };

  const stopRecording = () => {
    window.clearInterval(timerRef.current);
    cancelAnimationFrame(rafRef.current);
    if (mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive') {
      mediaRecorderRef.current.stop();
    }
    setRecording(false);
  };

  if (!isOpen) return null;

  const mm = Math.floor(elapsedSec / 60);
  const ss = (elapsedSec % 60).toString().padStart(2, '0');

  return (
    <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-slate-950/50 backdrop-blur-sm p-0 sm:p-4">
      <div className="w-full sm:max-w-md rounded-t-3xl sm:rounded-2xl bg-white border border-slate-200 p-5 space-y-4 shadow-xl">
        <div className="w-10 h-1 rounded-full bg-slate-300 mx-auto sm:hidden" />

        <div className="flex items-center justify-between">
          <div>
            <h3 className="text-base font-semibold text-slate-900">Record Audio</h3>
            <p className="text-xs text-slate-500 mt-0.5">
              Captures raw room microphone audio so you can clean background noise right away
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="min-h-[44px] min-w-[44px] flex items-center justify-center rounded-xl text-slate-500 hover:text-slate-900 hover:bg-slate-100"
            aria-label="Close recorder"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <canvas
          ref={canvasRef}
          width={380}
          height={96}
          className="w-full h-24 rounded-xl bg-slate-50 border border-slate-200"
        />

        <div className="text-center font-mono tabular-nums text-2xl font-semibold text-slate-900">
          {mm}:{ss}
        </div>

        {error && (
          <div className="rounded-xl bg-red-50 border border-red-200 p-3 text-xs text-red-700">
            {error}
          </div>
        )}

        <div className="flex gap-3 pt-1">
          {!recording ? (
            <button
              type="button"
              onClick={startRecording}
              className="w-full min-h-[48px] rounded-xl bg-blue-600 hover:bg-blue-700 text-white font-semibold text-sm flex items-center justify-center gap-2 transition-colors"
            >
              <Mic className="w-4 h-4" />
              Start Recording
            </button>
          ) : (
            <button
              type="button"
              onClick={stopRecording}
              className="w-full min-h-[48px] rounded-xl bg-red-600 hover:bg-red-700 text-white font-semibold text-sm flex items-center justify-center gap-2 transition-colors"
            >
              <Square className="w-4 h-4 fill-current" />
              Stop & Clean Audio
            </button>
          )}
        </div>
      </div>
    </div>
  );
};
