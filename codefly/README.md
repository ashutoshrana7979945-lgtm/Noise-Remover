# ClearWave Studio — Complete Source Code (`codefly`)

Is `codefly` folder ke andar ClearWave Studio app ka poora latest source code maujood hai (RNNoise Neural AI audio/video denoiser, FFmpeg.wasm lossless stream-copy + audio extractor, lip-sync engine, aur offline PWA assets).

## 1. Web / PWA Run & Build
```bash
npm install
npm run dev      # Local dev server (http://localhost:3000)
npm run build    # Production build -> dist/
```

## 2. Android App (`.apk`) Banane Ke Steps (Capacitor)
Apne PC ya Android Studio environment mein is `codefly` folder ke andar yeh commands run karein:
```bash
npm install
npm run build

npm install @capacitor/core @capacitor/cli @capacitor/android
npx cap init "ClearWave Studio" "com.clearwave.studio" --web-dir dist
npx cap add android
npx cap copy android

cd android
./gradlew assembleDebug
```
Build complete hone par APK yahan milega:
`android/app/build/outputs/apk/debug/app-debug.apk`
