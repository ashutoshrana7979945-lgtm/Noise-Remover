import React, { useState } from 'react';
import { createPortal } from 'react-dom';
import {
  Check,
  Copy,
  Download,
  ExternalLink,
  MoreVertical,
  Share,
  Smartphone,
  X,
} from 'lucide-react';
import { usePWAInstall } from '../hooks/usePWAInstall';

interface PWAInstallButtonProps {
  variant?: 'header' | 'card';
}

export const PWAInstallButton: React.FC<PWAInstallButtonProps> = ({ variant = 'header' }) => {
  const { isInstallable, isInstalled, isIOS, isInIframe, install } = usePWAInstall();
  const [showGuideModal, setShowGuideModal] = useState(false);
  const [copiedLink, setCopiedLink] = useState(false);

  if (isInstalled) {
    return null;
  }

  const currentUrl = typeof window !== 'undefined' ? window.location.origin : '';

  const handleClick = async () => {
    if (isInstallable) {
      const accepted = await install();
      if (accepted) return;
    }
    setShowGuideModal(true);
  };

  const handleCopyUrl = async () => {
    try {
      await navigator.clipboard.writeText(currentUrl);
      setCopiedLink(true);
      window.setTimeout(() => setCopiedLink(false), 2500);
    } catch {
      // Fallback for restricted clipboard inside sandboxed iframes
      const input = document.createElement('input');
      input.value = currentUrl;
      document.body.appendChild(input);
      input.select();
      document.execCommand('copy');
      input.remove();
      setCopiedLink(true);
      window.setTimeout(() => setCopiedLink(false), 2500);
    }
  };

  const modalContent =
    showGuideModal && typeof document !== 'undefined'
      ? createPortal(
          <div
            className="fixed inset-0 z-[100] flex items-end sm:items-center justify-center bg-slate-950/60 backdrop-blur-sm p-0 sm:p-4"
            role="dialog"
            aria-modal="true"
            aria-labelledby="pwa-install-title"
            onClick={(e) => {
              if (e.target === e.currentTarget) setShowGuideModal(false);
            }}
          >
            <div className="w-full sm:max-w-md rounded-t-3xl sm:rounded-2xl bg-white border border-slate-200 p-6 shadow-2xl text-left">
              <div className="w-10 h-1 rounded-full bg-slate-300 mx-auto mb-4 sm:hidden" />

              <div className="flex items-start justify-between gap-3">
                <div className="flex items-center gap-3">
                  <img
                    src="/pwa-192x192.png"
                    alt="ClearWave Studio Icon"
                    className="w-11 h-11 rounded-xl shadow-xs shrink-0"
                  />
                  <div>
                    <h3 id="pwa-install-title" className="text-base font-bold text-slate-900">
                      {isIOS
                        ? 'Install ClearWave on iPhone'
                        : isInIframe
                        ? 'Open in Chrome to Install App'
                        : 'Install ClearWave App'}
                    </h3>
                    <p className="text-xs text-slate-500 mt-0.5">
                      ClearWave Studio · Full-screen phone app
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setShowGuideModal(false)}
                  className="min-h-[40px] min-w-[40px] flex items-center justify-center rounded-xl text-slate-500 hover:text-slate-900 hover:bg-slate-100"
                  aria-label="Close install instructions"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>

              {isInIframe ? (
                <div className="mt-4 space-y-4">
                  <div className="rounded-xl bg-amber-50 border border-amber-200 p-3.5 text-xs sm:text-sm text-amber-900 leading-relaxed">
                    Aap abhi <strong>Preview Frame</strong> ke andar hain. Browser security ki wajah
                    se preview box ke andar se app install popup open nahi hota. Niche button se
                    seedha Chrome tab mein kholkar 1-tap install karein:
                  </div>

                  <div className="space-y-2.5">
                    <a
                      href={currentUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="w-full min-h-[48px] px-4 py-3 rounded-xl bg-blue-600 hover:bg-blue-700 text-white font-semibold text-sm flex items-center justify-center gap-2 transition-colors shadow-sm"
                    >
                      <ExternalLink className="w-4 h-4 shrink-0" />
                      Open ClearWave in Chrome Tab
                    </a>

                    <button
                      type="button"
                      onClick={handleCopyUrl}
                      className="w-full min-h-[44px] px-4 py-2.5 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-800 font-semibold text-xs sm:text-sm flex items-center justify-center gap-2 transition-colors"
                    >
                      {copiedLink ? (
                        <>
                          <Check className="w-4 h-4 text-emerald-600 shrink-0" />
                          <span className="text-emerald-700">Link Copied! Chrome mein paste karein</span>
                        </>
                      ) : (
                        <>
                          <Copy className="w-4 h-4 shrink-0" />
                          Copy App Link ({currentUrl.replace(/^https?:\/\//, '').slice(0, 22)}…)
                        </>
                      )}
                    </button>
                  </div>

                  <ol className="space-y-2 text-xs text-slate-600 pt-1 border-t border-slate-100">
                    <li>1. New Chrome tab khulne ke baad upar <strong>Install App</strong> dabayein.</li>
                    <li>
                      2. Ya Chrome ke <strong>⋮ Menu → Add to home screen / Install app</strong> par
                      tap karein.
                    </li>
                  </ol>
                </div>
              ) : isIOS ? (
                <ol className="mt-4 space-y-3 text-sm text-slate-600">
                  <li className="flex items-start gap-2.5">
                    <span className="font-mono text-xs font-bold text-blue-600 mt-0.5">1.</span>
                    <span>
                      Open this link in <strong>Safari</strong> and tap the{' '}
                      <span className="inline-flex items-center gap-1 font-semibold text-slate-900">
                        <Share className="w-3.5 h-3.5 text-blue-600" /> Share
                      </span>{' '}
                      button.
                    </span>
                  </li>
                  <li className="flex items-start gap-2.5">
                    <span className="font-mono text-xs font-bold text-blue-600 mt-0.5">2.</span>
                    <span>
                      Scroll down and tap <strong>Add to Home Screen</strong>.
                    </span>
                  </li>
                  <li className="flex items-start gap-2.5">
                    <span className="font-mono text-xs font-bold text-blue-600 mt-0.5">3.</span>
                    <span>
                      Tap <strong>Add</strong> — ClearWave aapke iPhone Home Screen par install ho
                      jayega.
                    </span>
                  </li>
                </ol>
              ) : (
                <div className="mt-4 space-y-3">
                  <ol className="space-y-2.5 text-sm text-slate-600">
                    <li className="flex items-start gap-2.5">
                      <span className="font-mono text-xs font-bold text-blue-600 mt-0.5">1.</span>
                      <span>
                        Chrome browser ke top-right mein{' '}
                        <span className="inline-flex items-center font-semibold text-slate-900">
                          <MoreVertical className="w-4 h-4 text-slate-800" /> (3 dots)
                        </span>{' '}
                        tap karein.
                      </span>
                    </li>
                    <li className="flex items-start gap-2.5">
                      <span className="font-mono text-xs font-bold text-blue-600 mt-0.5">2.</span>
                      <span>
                        <strong>Install app</strong> ya <strong>Add to Home screen</strong> select
                        karein.
                      </span>
                    </li>
                    <li className="flex items-start gap-2.5">
                      <span className="font-mono text-xs font-bold text-blue-600 mt-0.5">3.</span>
                      <span>
                        <strong>Install</strong> confirm karein — app icon phone drawer mein aa
                        jayega.
                      </span>
                    </li>
                  </ol>
                </div>
              )}

              <button
                type="button"
                onClick={() => setShowGuideModal(false)}
                className="mt-5 w-full min-h-[44px] rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-sm font-semibold transition-colors"
              >
                Close
              </button>
            </div>
          </div>,
          document.body
        )
      : null;

  return (
    <>
      {variant === 'header' ? (
        <button
          type="button"
          onClick={handleClick}
          className={`min-h-[40px] px-3 sm:px-3.5 py-2 rounded-xl text-xs sm:text-sm font-semibold inline-flex items-center gap-1.5 transition-all active:scale-95 whitespace-nowrap shrink-0 shadow-xs ${
            isInstallable
              ? 'bg-emerald-600 hover:bg-emerald-700 text-white'
              : 'bg-slate-900 hover:bg-slate-800 text-white'
          }`}
        >
          {isInstallable ? (
            <Download className="w-4 h-4 shrink-0" />
          ) : (
            <Smartphone className="w-4 h-4 text-blue-300 shrink-0" />
          )}
          <span className="hidden sm:inline">{isInstallable ? 'Install App' : 'Install App'}</span>
          <span className="sm:hidden">Install</span>
        </button>
      ) : (
        <button
          type="button"
          onClick={handleClick}
          className="w-full sm:w-auto min-h-[48px] px-5 py-3.5 rounded-xl bg-slate-900 hover:bg-slate-800 text-white font-semibold text-sm inline-flex items-center justify-center gap-2 transition-all active:scale-95 whitespace-nowrap shadow-sm"
        >
          <Smartphone className="w-4 h-4 text-blue-300 shrink-0" />
          Install Phone App
        </button>
      )}
      {modalContent}
    </>
  );
};
