import React from 'react';
import {
  NOISE_PRESETS,
  type HumFrequency,
  type NoisePresetId,
  type NoiseReductionSettings,
  type ProcessedAudioResult,
} from '../audio/noiseReducerEngine';
import { Sliders, RotateCcw } from 'lucide-react';

interface ControlRackProps {
  settings: NoiseReductionSettings;
  isProcessing: boolean;
  progressPercent: number;
  metrics: ProcessedAudioResult['metrics'] | null;
  onChange: (next: NoiseReductionSettings) => void;
  onReset: () => void;
}

export const ControlRack: React.FC<ControlRackProps> = ({
  settings,
  isProcessing,
  progressPercent,
  metrics,
  onChange,
  onReset,
}) => {
  const applyPreset = (id: NoisePresetId) => {
    const preset = NOISE_PRESETS[id];
    onChange({
      ...settings,
      preset: id,
      ...preset.settings,
    });
  };

  const updateField = <K extends keyof NoiseReductionSettings>(
    key: K,
    value: NoiseReductionSettings[K]
  ) => {
    onChange({
      ...settings,
      [key]: value,
    });
  };

  return (
    <div className="rounded-2xl bg-white border border-slate-200 p-4 sm:p-5 space-y-5 shadow-sm">
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <Sliders className="w-4 h-4 text-blue-600" />
          <h2 className="text-base font-semibold text-slate-900">
            Denoise Controls
            {metrics?.engineName ? (
              <span className="ml-2 text-xs font-normal text-slate-500">
                · {metrics.engineName}
              </span>
            ) : null}
          </h2>
        </div>
        <button
          type="button"
          onClick={onReset}
          className="min-h-[38px] px-3 py-1 rounded-lg text-xs font-medium text-slate-600 hover:text-slate-900 hover:bg-slate-100 inline-flex items-center gap-1.5 transition-colors whitespace-nowrap"
        >
          <RotateCcw className="w-3.5 h-3.5" />
          Reset
        </button>
      </div>

      {/* Measured Acoustic Metrics */}
      {metrics && (
        <div className="grid grid-cols-3 gap-2 py-3 border-y border-slate-100">
          <div>
            <div className="text-[11px] text-slate-500">Noise Floor</div>
            <div className="text-xs sm:text-sm font-mono tabular-nums font-semibold text-slate-900 mt-0.5">
              {metrics.noiseFloorBeforeDb} → {metrics.noiseFloorAfterDb} dB
            </div>
          </div>
          <div>
            <div className="text-[11px] text-slate-500">Noise Dropped</div>
            <div className="text-xs sm:text-sm font-mono tabular-nums font-semibold text-emerald-600 mt-0.5">
              -{metrics.noiseReductionDb.toFixed(1)} dB
            </div>
          </div>
          <div>
            <div className="text-[11px] text-slate-500">Status</div>
            <div className="text-xs sm:text-sm font-mono tabular-nums font-semibold text-slate-700 mt-0.5">
              {isProcessing ? `${progressPercent}%` : `${metrics.processingMs} ms`}
            </div>
          </div>
        </div>
      )}

      {/* Scene Presets */}
      <div>
        <div className="text-xs font-semibold text-slate-700 mb-2">Quick Presets</div>
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-2 gap-2">
          {(Object.keys(NOISE_PRESETS) as NoisePresetId[]).map((id) => {
            const p = NOISE_PRESETS[id];
            const active = settings.preset === id;
            return (
              <button
                key={id}
                type="button"
                onClick={() => applyPreset(id)}
                className={`min-h-[44px] px-3 py-2 rounded-xl text-left border transition-colors ${
                  active
                    ? 'bg-blue-50 border-blue-500 text-blue-900'
                    : 'bg-slate-50 border-slate-200 text-slate-700 hover:border-slate-300'
                }`}
              >
                <div className="text-xs font-semibold truncate">{p.label}</div>
                <div className="text-[11px] text-slate-500 truncate mt-0.5">{p.summary}</div>
              </button>
            );
          })}
        </div>
      </div>

      {/* Primary DSP Controls */}
      <div className="space-y-4">
        <div>
          <div className="flex items-center justify-between text-xs mb-1">
            <label htmlFor="nr-strength" className="font-medium text-slate-700">
              Noise Reduction Strength
            </label>
            <span className="font-mono tabular-nums text-blue-600 font-semibold">
              {settings.strength}%
            </span>
          </div>
          <input
            id="nr-strength"
            type="range"
            min={0}
            max={100}
            step={1}
            value={settings.strength}
            onChange={(e) => updateField('strength', Number(e.target.value))}
            className="studio-slider"
          />
        </div>

        <div>
          <div className="flex items-center justify-between text-xs mb-1">
            <label htmlFor="nr-speech" className="font-medium text-slate-700">
              Speech Detail Preservation
            </label>
            <span className="font-mono tabular-nums text-slate-700">{settings.speechPreservation}%</span>
          </div>
          <input
            id="nr-speech"
            type="range"
            min={0}
            max={100}
            step={1}
            value={settings.speechPreservation}
            onChange={(e) => updateField('speechPreservation', Number(e.target.value))}
            className="studio-slider"
          />
        </div>

        <div>
          <div className="flex items-center justify-between text-xs mb-1">
            <label htmlFor="nr-lowcut" className="font-medium text-slate-700">
              Wind & Rumble High-Pass Cut
            </label>
            <span className="font-mono tabular-nums text-slate-700">{settings.lowCutHz} Hz</span>
          </div>
          <input
            id="nr-lowcut"
            type="range"
            min={20}
            max={220}
            step={5}
            value={settings.lowCutHz}
            onChange={(e) => updateField('lowCutHz', Number(e.target.value))}
            className="studio-slider"
          />
        </div>

        <div>
          <div className="flex items-center justify-between text-xs mb-1">
            <label htmlFor="nr-clarity" className="font-medium text-slate-700">
              Voice Clarity & Loudness
            </label>
            <span className="font-mono tabular-nums text-slate-700">{settings.voiceClarity}%</span>
          </div>
          <input
            id="nr-clarity"
            type="range"
            min={0}
            max={100}
            step={1}
            value={settings.voiceClarity}
            onChange={(e) => updateField('voiceClarity', Number(e.target.value))}
            className="studio-slider"
          />
        </div>

        <div>
          <div className="text-xs font-medium text-slate-700 mb-2">
            Electrical AC Hum Removal
          </div>
          <div className="grid grid-cols-3 gap-1.5 p-1 rounded-xl bg-slate-100 border border-slate-200">
            {(
              [
                { id: 'off', label: 'Off' },
                { id: '50', label: '50 Hz (IN/EU)' },
                { id: '60', label: '60 Hz (US)' },
              ] as Array<{ id: HumFrequency; label: string }>
            ).map((opt) => (
              <button
                key={opt.id}
                type="button"
                onClick={() => updateField('humRemoval', opt.id)}
                className={`min-h-[40px] px-2 rounded-lg text-xs font-medium transition-colors whitespace-nowrap ${
                  settings.humRemoval === opt.id
                    ? 'bg-white text-blue-700 shadow-sm border border-slate-200'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
};
