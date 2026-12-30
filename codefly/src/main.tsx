import {createRoot} from 'react-dom/client';
import {registerSW} from 'virtual:pwa-register';
import App from './App.tsx';
import {warmFFmpegCache} from './audio/videoExporter';
import './index.css';

declare global {
  interface Window {
    __pwaDeferredPrompt?: Event | null;
  }
}

// Capture beforeinstallprompt immediately before React mounts so early browser events are never missed
window.__pwaDeferredPrompt = null;
window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  window.__pwaDeferredPrompt = e;
  window.dispatchEvent(new Event('pwa-prompt-ready'));
});

registerSW({immediate: true});

if (typeof window !== 'undefined' && navigator.onLine) {
  window.setTimeout(() => {
    warmFFmpegCache().catch(() => {});
  }, 6000);
}

createRoot(document.getElementById('root')!).render(<App />);
