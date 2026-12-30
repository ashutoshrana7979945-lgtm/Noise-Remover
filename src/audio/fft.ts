/**
 * In-place Radix-2 Cooley-Tukey FFT & IFFT with cached twiddle factors
 * and Hann window generation for Short-Time Fourier Transform (STFT) audio processing.
 */

export interface FftWorkspace {
  size: number;
  cosTable: Float64Array;
  sinTable: Float64Array;
  bitRev: Uint32Array;
  hann: Float32Array;
}

const workspaceCache = new Map<number, FftWorkspace>();

export function getFftWorkspace(size: number): FftWorkspace {
  const existing = workspaceCache.get(size);
  if (existing) return existing;

  if ((size & (size - 1)) !== 0) {
    throw new Error(`FFT size must be a power of 2 (received ${size})`);
  }

  const bits = Math.round(Math.log2(size));
  const cosTable = new Float64Array(size / 2);
  const sinTable = new Float64Array(size / 2);
  for (let i = 0; i < size / 2; i++) {
    const angle = (2 * Math.PI * i) / size;
    cosTable[i] = Math.cos(angle);
    sinTable[i] = Math.sin(angle);
  }

  const bitRev = new Uint32Array(size);
  for (let i = 0; i < size; i++) {
    let rev = 0;
    let x = i;
    for (let b = 0; b < bits; b++) {
      rev = (rev << 1) | (x & 1);
      x >>= 1;
    }
    bitRev[i] = rev;
  }

  // Periodic Hann window for exact COLA reconstruction at 75% overlap
  const hann = new Float32Array(size);
  for (let i = 0; i < size; i++) {
    hann[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / size));
  }

  const ws: FftWorkspace = { size, cosTable, sinTable, bitRev, hann };
  workspaceCache.set(size, ws);
  return ws;
}

export function fftInPlace(
  real: Float64Array,
  imag: Float64Array,
  ws: FftWorkspace,
  inverse = false
): void {
  const n = ws.size;
  const { bitRev, cosTable, sinTable } = ws;

  for (let i = 0; i < n; i++) {
    const j = bitRev[i];
    if (i < j) {
      const tr = real[i];
      real[i] = real[j];
      real[j] = tr;
      const ti = imag[i];
      imag[i] = imag[j];
      imag[j] = ti;
    }
  }

  const sign = inverse ? 1 : -1;

  for (let len = 2; len <= n; len <<= 1) {
    const half = len >> 1;
    const step = n / len;
    for (let i = 0; i < n; i += len) {
      let tableIdx = 0;
      for (let j = 0; j < half; j++) {
        const cos = cosTable[tableIdx];
        const sin = sign * sinTable[tableIdx];
        tableIdx += step;

        const evenIdx = i + j;
        const oddIdx = evenIdx + half;

        const rOdd = real[oddIdx];
        const iOdd = imag[oddIdx];

        const tReal = rOdd * cos - iOdd * sin;
        const tImag = rOdd * sin + iOdd * cos;

        real[oddIdx] = real[evenIdx] - tReal;
        imag[oddIdx] = imag[evenIdx] - tImag;
        real[evenIdx] += tReal;
        imag[evenIdx] += tImag;
      }
    }
  }

  if (inverse) {
    const invN = 1 / n;
    for (let i = 0; i < n; i++) {
      real[i] *= invN;
      imag[i] *= invN;
    }
  }
}
