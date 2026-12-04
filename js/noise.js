// Seeded PRNG & fast 2D/3D Value/Perlin-style Simplex Noise

export function hashString(str) {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

export function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Precomputed branchless gradient tables for 2D & 3D Perlin noise (bit-identical to original grad2/grad3)
const GRAD2_X = new Float64Array([1, -1, 1, -1, 2, 2, -2, -2]);
const GRAD2_Y = new Float64Array([2, 2, -2, -2, 1, -1, 1, -1]);
const GRAD3_X = new Int8Array([1, -1, 1, -1, 1, -1, 1, -1, 0, 0, 0, 0, 1, 0, -1, 0]);
const GRAD3_Y = new Int8Array([1, 1, -1, -1, 0, 0, 0, 0, 1, -1, 1, -1, 1, -1, 1, -1]);
const GRAD3_Z = new Int8Array([0, 0, 0, 0, 1, 1, -1, -1, 1, 1, -1, -1, 0, 1, 0, -1]);
// Exact 1 / sum(0.5^i) for octaves 0..8 when gain === 0.5
const INV_FBM_MAX = new Float64Array([1, 1, 2 / 3, 4 / 7, 8 / 15, 16 / 31, 32 / 63, 64 / 127, 128 / 255]);

function grad3Fast(hash, x, y, z) {
  const h = hash & 15;
  return GRAD3_X[h] * x + GRAD3_Y[h] * y + GRAD3_Z[h] * z;
}

export class Noise {
  constructor(seed = 1337) {
    const rand = mulberry32(seed);
    this.perm = new Uint8Array(512);
    const p = new Uint8Array(256);
    for (let i = 0; i < 256; i++) p[i] = i;
    for (let i = 255; i > 0; i--) {
      const j = Math.floor(rand() * (i + 1));
      const tmp = p[i];
      p[i] = p[j];
      p[j] = tmp;
    }
    for (let i = 0; i < 512; i++) this.perm[i] = p[i & 255];
  }

  fade(t) {
    return t * t * t * (t * (t * 6 - 15) + 10);
  }

  lerp(a, b, t) {
    return a + t * (b - a);
  }

  grad2(hash, x, y) {
    const h = hash & 7;
    const u = h < 4 ? x : y;
    const v = h < 4 ? y : x;
    return ((h & 1) ? -u : u) + ((h & 2) ? -2.0 * v : 2.0 * v);
  }

  grad3(hash, x, y, z) {
    const h = hash & 15;
    const u = h < 8 ? x : y;
    const v = h < 4 ? y : (h === 12 || h === 14 ? x : z);
    return ((h & 1) ? -u : u) + ((h & 2) ? -v : v);
  }

  noise2D(x, y) {
    let xi = x | 0;
    if (x < xi) xi--;
    let yi = y | 0;
    if (y < yi) yi--;
    const xf = x - xi;
    const yf = y - yi;
    const X = xi & 255;
    const Y = yi & 255;
    const u = xf * xf * xf * (xf * (xf * 6 - 15) + 10);
    const v = yf * yf * yf * (yf * (yf * 6 - 15) + 10);

    const p = this.perm;
    const pX = p[X];
    const pX1 = p[X + 1];
    const aa = p[pX + Y] & 7;
    const ab = p[pX + Y + 1] & 7;
    const ba = p[pX1 + Y] & 7;
    const bb = p[pX1 + Y + 1] & 7;

    const xf1 = xf - 1;
    const yf1 = yf - 1;

    // Branchless LUT grad2 for all 4 corners (zero branches, exact match!)
    const gAA = GRAD2_X[aa] * xf + GRAD2_Y[aa] * yf;
    const gBA = GRAD2_X[ba] * xf1 + GRAD2_Y[ba] * yf;
    const gAB = GRAD2_X[ab] * xf + GRAD2_Y[ab] * yf1;
    const gBB = GRAD2_X[bb] * xf1 + GRAD2_Y[bb] * yf1;

    const x1 = gAA + u * (gBA - gAA);
    const x2 = gAB + u * (gBB - gAB);
    return (x1 + v * (x2 - x1)) * 0.45;
  }

  noise3D(x, y, z) {
    let xi = x | 0;
    if (x < xi) xi--;
    let yi = y | 0;
    if (y < yi) yi--;
    let zi = z | 0;
    if (z < zi) zi--;
    const xf = x - xi;
    const yf = y - yi;
    const zf = z - zi;
    const X = xi & 255;
    const Y = yi & 255;
    const Z = zi & 255;
    const u = xf * xf * xf * (xf * (xf * 6 - 15) + 10);
    const v = yf * yf * yf * (yf * (yf * 6 - 15) + 10);
    const w = zf * zf * zf * (zf * (zf * 6 - 15) + 10);

    const p = this.perm;
    const A = p[X] + Y;
    const AA = p[A] + Z;
    const AB = p[A + 1] + Z;
    const B = p[X + 1] + Y;
    const BA = p[B] + Z;
    const BB = p[B + 1] + Z;

    const xf1 = xf - 1;
    const yf1 = yf - 1;
    const zf1 = zf - 1;

    let h = p[AA] & 15;
    const g000 = GRAD3_X[h] * xf + GRAD3_Y[h] * yf + GRAD3_Z[h] * zf;
    h = p[BA] & 15;
    const g100 = GRAD3_X[h] * xf1 + GRAD3_Y[h] * yf + GRAD3_Z[h] * zf;
    h = p[AB] & 15;
    const g010 = GRAD3_X[h] * xf + GRAD3_Y[h] * yf1 + GRAD3_Z[h] * zf;
    h = p[BB] & 15;
    const g110 = GRAD3_X[h] * xf1 + GRAD3_Y[h] * yf1 + GRAD3_Z[h] * zf;
    const x1 = g000 + u * (g100 - g000);
    const x2 = g010 + u * (g110 - g010);
    const y1 = x1 + v * (x2 - x1);

    h = p[AA + 1] & 15;
    const g001 = GRAD3_X[h] * xf + GRAD3_Y[h] * yf + GRAD3_Z[h] * zf1;
    h = p[BA + 1] & 15;
    const g101 = GRAD3_X[h] * xf1 + GRAD3_Y[h] * yf + GRAD3_Z[h] * zf1;
    h = p[AB + 1] & 15;
    const g011 = GRAD3_X[h] * xf + GRAD3_Y[h] * yf1 + GRAD3_Z[h] * zf1;
    h = p[BB + 1] & 15;
    const g111 = GRAD3_X[h] * xf1 + GRAD3_Y[h] * yf1 + GRAD3_Z[h] * zf1;
    const x3 = g001 + u * (g101 - g001);
    const x4 = g011 + u * (g111 - g011);
    const y2 = x3 + v * (x4 - x3);

    return y1 + w * (y2 - y1);
  }

  fbm2D(x, y, octaves = 4, lacunarity = 2.0, gain = 0.5) {
    if (lacunarity === 2.0 && gain === 0.5 && octaves <= 8) {
      let sum = this.noise2D(x, y);
      let amp = 0.5;
      let fx = x * 2.0;
      let fy = y * 2.0;
      for (let i = 1; i < octaves; i++) {
        sum += this.noise2D(fx, fy) * amp;
        amp *= 0.5;
        fx *= 2.0;
        fy *= 2.0;
      }
      return sum * INV_FBM_MAX[octaves];
    }
    let sum = 0;
    let amp = 1;
    let freq = 1;
    let max = 0;
    for (let i = 0; i < octaves; i++) {
      sum += this.noise2D(x * freq, y * freq) * amp;
      max += amp;
      amp *= gain;
      freq *= lacunarity;
    }
    return sum / max;
  }
}
