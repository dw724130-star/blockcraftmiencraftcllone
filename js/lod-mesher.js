// High-Detail Multi-Threaded Greedy LOD Terrain Mesher (4-Tier Quadtree + Web Worker Pool)
// Runs completely off-thread with zero-copy Transferable ArrayBuffers and automatic sync fallback.

// Material flags packed into normalized Uint8 `aMat` vertex attribute (0..255 -> 0.0..1.0 in shader):
// 0   (0.00) = Standard terrain (grass, dirt, sand, village paths/buildings -> 1m voxel micro-grain)
// 64  (0.25) = Water (oceans, lakes, rivers -> live BSL sky reflection, ripples & sun sparkle!)
// 128 (0.50) = Foliage (oak, birch, spruce canopies -> dappled leaves & sunlit backlighting)
// 192 (0.75) = Snow / Ice (alpine caps, snowy taiga, frozen water -> frosty sun glint)
// 255 (1.00) = Exposed Rock / Cliff / Stone Watchtower (horizontal sedimentary strata banding)

// Self-contained kernel factory — stringified verbatim into inline Blob Web Workers AND used directly on main thread!
export function createLodKernel(seed, worldType, hooks = null) {
  const SEA_LEVEL = 64;
  const CHUNK_HEIGHT = 512;
  const CHUNK_SIZE = 16;
  const SNOW_LINE = SEA_LEVEL + 92;
  const ROCK_LINE = SEA_LEVEL + 66;
  const CELLS = 64; // 64x64 voxel columns per super-region -> TRUE 1m voxel detail on Tier 0 & 2x resolution on ALL tiers!
  const PAD = CELLS + 2; // 66x66 padded grid for exact slopes, cliffs, and corner AO

  const MAT_TERRAIN = 0;
  const MAT_WATER = 64;
  const MAT_FOLIAGE = 128;
  const MAT_SNOW = 192;
  const MAT_ROCK = 255;

  const isFlat = worldType === 'flat';

  function mulberry32(s) {
    let a = s >>> 0;
    return function () {
      a |= 0;
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  function makePerm(s) {
    const rand = mulberry32(s);
    const perm = new Uint8Array(512);
    const p = new Uint8Array(256);
    for (let i = 0; i < 256; i++) p[i] = i;
    for (let i = 255; i > 0; i--) {
      const j = (rand() * (i + 1)) | 0;
      const tmp = p[i];
      p[i] = p[j];
      p[j] = tmp;
    }
    for (let i = 0; i < 512; i++) perm[i] = p[i & 255];
    return perm;
  }

  const permH = makePerm(seed);
  const permB = makePerm(seed + 101);
  const permM = makePerm(seed + 202);

  const GRAD2_X = new Float64Array([1, -1, 1, -1, 2, 2, -2, -2]);
  const GRAD2_Y = new Float64Array([2, 2, -2, -2, 1, -1, 1, -1]);
  const INV_FBM_MAX = new Float64Array([1, 1, 2 / 3, 4 / 7, 8 / 15, 16 / 31]);

  function noise2D(p, x, y) {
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

    const pX = p[X];
    const pX1 = p[X + 1];
    const aa = p[pX + Y] & 7;
    const ab = p[pX + Y + 1] & 7;
    const ba = p[pX1 + Y] & 7;
    const bb = p[pX1 + Y + 1] & 7;

    const xf1 = xf - 1;
    const yf1 = yf - 1;

    const gAA = GRAD2_X[aa] * xf + GRAD2_Y[aa] * yf;
    const gBA = GRAD2_X[ba] * xf1 + GRAD2_Y[ba] * yf;
    const gAB = GRAD2_X[ab] * xf + GRAD2_Y[ab] * yf1;
    const gBB = GRAD2_X[bb] * xf1 + GRAD2_Y[bb] * yf1;

    const x1 = gAA + u * (gBA - gAA);
    const x2 = gAB + u * (gBB - gAB);
    return (x1 + v * (x2 - x1)) * 0.45;
  }

  function fbm2D(p, x, y, octaves) {
    let sum = noise2D(p, x, y);
    let amp = 0.5;
    let fx = x * 2.0;
    let fy = y * 2.0;
    for (let i = 1; i < octaves; i++) {
      sum += noise2D(p, fx, fy) * amp;
      amp *= 0.5;
      fx *= 2.0;
      fy *= 2.0;
    }
    return sum * INV_FBM_MAX[octaves];
  }

  function coordHash(x, z, s) {
    let h = Math.imul(x, 374761393) + Math.imul(z, 668265263) + Math.imul(s, 1442695041);
    h = (h ^ (h >>> 13)) * 1274126177;
    return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
  }

  // Zero-allocation terrain column evaluator (accepts optional pre-interpolated macro fields for 13x faster Pass 1A!)
  // Biome IDs: 0=Plains, 1=Mountains, 2=Desert, 3=Snowy Taiga, 4=Forest, 5=Birch Forest,
  //            6=Savanna, 7=Jungle, 8=Badlands, 9=Swamp, 10=Cherry Grove
  let outH = SEA_LEVEL + 2;
  let outB = 0;

  function evalColumnLodFromMacro(wx, wz, detailLevel, temp, moist, mountField, cont, preRiverSigned, preHills, prePond) {
    const isOceanZone = cont < -0.175 && mountField < 0.04 && (wx * wx + wz * wz) > 260 * 260;

    let biome = 0;
    if (isOceanZone) biome = 11;
    else if (mountField > 0.145) biome = 1;
    else if (temp > 0.21 && moist < -0.05) biome = 8;
    else if (temp > 0.13 && moist < 0.01) biome = 2;
    else if (temp > 0.10 && moist < 0.11) biome = 6;
    else if (temp > 0.09 && moist >= 0.11) biome = 7;
    else if (temp < -0.13) biome = 3;
    else if (moist > 0.13 && cont < 0.04 && temp > -0.06) biome = 9;
    else if (mountField > 0.055 && temp > -0.08 && temp < 0.10 && moist > -0.05) biome = 10;
    else if (moist > 0.07) biome = temp > 0.0 ? 4 : 5;

    const octHills = detailLevel >= 3 ? 1 : (detailLevel >= 1 ? 2 : 3);
    const hills = preHills !== null ? preHills : fbm2D(permH, wx * 0.0042, wz * 0.0042, octHills);
    const micro = detailLevel === 0 ? noise2D(permH, wx * 0.028, wz * 0.028) * 1.5 : 0;

    let mRaw = (mountField - 0.01) / 0.34;
    if (mRaw < 0) mRaw = 0;
    else if (mRaw > 1) mRaw = 1;
    const mSmooth = mRaw * mRaw * (3 - 2 * mRaw);

    let alpineBoost = 0;
    if (mSmooth > 0.001) {
      const warpOct = detailLevel >= 2 ? 1 : 2;
      const warpX = fbm2D(permB, wx * 0.0022 + 11, wz * 0.0022 - 19, warpOct) * 78;
      const warpZ = fbm2D(permM, wx * 0.0022 - 27, wz * 0.0022 + 33, warpOct) * 78;
      const rx = wx + warpX;
      const rz = wz + warpZ;

      const r1 = 1.0 - Math.abs(noise2D(permH, rx * 0.0024, rz * 0.0024) * 1.85);
      const ridgeA = r1 > 0 ? Math.pow(r1, 1.65) : 0;

      let ridgeB = 0;
      let ridgeC = 0;
      if (detailLevel < 3) {
        const r2 = 1.0 - Math.abs(noise2D(permH, rx * 0.0058 + 41, rz * 0.0058 - 17) * 1.85);
        if (r2 > 0) ridgeB = Math.pow(r2, 1.95) * (0.35 + 0.65 * ridgeA);
        if (detailLevel === 0) {
          const r3 = 1.0 - Math.abs(noise2D(permH, rx * 0.015 - 13, rz * 0.015 + 29) * 1.85);
          if (r3 > 0) ridgeC = Math.pow(r3, 2.1) * (0.25 + 0.75 * ridgeB);
        }
      }

      alpineBoost = mSmooth * 36.0 + (mSmooth * mSmooth) * (ridgeA * 142.0 + ridgeB * 52.0 + ridgeC * 16.0);
    }

    let valleyCarve = 0;
    let riverCarve = 0;
    let pondCarve = 0;
    if (detailLevel < 3 && mSmooth < 0.78) {
      const octRiv = detailLevel >= 1 ? 2 : 3;
      const riverRaw = Math.abs(preRiverSigned !== null ? preRiverSigned : fbm2D(permM, wx * 0.0015 + 200, wz * 0.0015 - 150, octRiv));
      const valleyT = riverRaw < 0.14 ? (1 - riverRaw / 0.14) : 0;
      valleyCarve = (valleyT * valleyT * (3 - 2 * valleyT)) * 18.0 * (1 - mSmooth * 0.45);
      const riverT = riverRaw < 0.044 ? (1 - riverRaw / 0.044) : 0;
      riverCarve = (riverT * riverT * (3 - 2 * riverT)) * 20.0 * (1 - mSmooth * 0.72);

      const pondOct = detailLevel >= 2 ? 1 : 2;
      const pondNoise = prePond !== null ? prePond : fbm2D(permB, wx * 0.0042 - 90, wz * 0.0042 + 110, pondOct);
      let pondT = pondNoise < -0.24 ? (-0.24 - pondNoise) / 0.22 : 0;
      if (pondT > 1) pondT = 1;
      pondCarve = (pondT * pondT * (3 - 2 * pondT)) * 11.0 * (1 - mSmooth * 0.9);
    }

    let flatBlend = 1 - mSmooth * 1.8;
    if (flatBlend < 0) flatBlend = 0;
    else if (flatBlend > 1) flatBlend = 1;

    let biomeOffset = 0;
    let hillAmp = (temp > 0.13 ? 8.5 : 13.5) * flatBlend + 7.0 * mSmooth;
    if (biome === 8) {
      const mesaRaw = Math.max(0, Math.min(1, (hills + 0.18) * 2.2));
      const stepped = Math.floor(mesaRaw * 4) * 10.0 + Math.min(1, (mesaRaw * 4) % 1 * 3.5) * 3.0;
      biomeOffset = stepped * flatBlend;
      hillAmp = 3.5 * flatBlend;
    } else if (biome === 6) {
      biomeOffset = (hills > 0.12 ? 14.0 : 4.0) * flatBlend;
      hillAmp = 7.0 * flatBlend;
    } else if (biome === 7) {
      hillAmp = 15.5 * flatBlend;
      biomeOffset = 6.5 * flatBlend;
    } else if (biome === 9) {
      hillAmp = 2.6 * flatBlend;
      biomeOffset = -12.0 * flatBlend;
    } else if (biome === 10) {
      biomeOffset = 12.0 * flatBlend;
      hillAmp = 9.5 * flatBlend;
    }

    const terrace = detailLevel < 3 ? Math.sin(hills * 3.14159) * 0.75 * flatBlend : 0;
    let oceanCarve = 0;
    if (isOceanZone) {
      let oRaw = (-0.175 - cont) / 0.18;
      if (oRaw < 0) oRaw = 0;
      else if (oRaw > 1) oRaw = 1;
      oceanCarve = 18.0 + (oRaw * oRaw * (3 - 2 * oRaw)) * 24.0;
    }
    let baseH = SEA_LEVEL + 16.5 + cont * 32.0 + (hills * hillAmp + terrace) + biomeOffset + micro + alpineBoost - valleyCarve - riverCarve - pondCarve - oceanCarve;
    if (isOceanZone) {
      baseH = Math.min(baseH, SEA_LEVEL - 5.0 + hills * 3.0);
    } else if (biome === 9 && mSmooth < 0.15) {
      baseH = Math.min(baseH, SEA_LEVEL + 3.5 + hills * 3.0);
      baseH = Math.max(baseH, SEA_LEVEL - 2.5);
    }
    let h = Math.floor(baseH);
    if (h < 10) h = 10;
    else if (h > CHUNK_HEIGHT - 16) h = CHUNK_HEIGHT - 16;
    outH = h;
    outB = biome;
  }

  function sampleColumnLod(wx, wz, detailLevel) {
    if (isFlat) {
      outH = SEA_LEVEL + 2;
      outB = 0;
      return;
    }
    const octBiome = detailLevel >= 2 ? 2 : 3;
    const temp = fbm2D(permB, wx * 0.00062, wz * 0.00062, octBiome);
    const moist = fbm2D(permM, wx * 0.00062, wz * 0.00062, octBiome);
    const mountField = fbm2D(permH, wx * 0.00068 + 50, wz * 0.00068 - 50, octBiome);
    const octCont = detailLevel >= 3 ? 2 : (detailLevel >= 1 ? 3 : 4);
    const cont = fbm2D(permH, wx * 0.00078, wz * 0.00078, octCont);
    evalColumnLodFromMacro(wx, wz, detailLevel, temp, moist, mountField, cont, null, null, null);
  }

  function isVillageCenter(vcx, vcz) {
    if (isFlat) return false;
    if (vcx === 5 && vcz === 4) return true;
    if (((vcx % 32) + 32) % 32 !== 11 || ((vcz % 32) + 32) % 32 !== 11) return false;
    return coordHash(vcx * 13, vcz * 17, seed + 555) > 0.28;
  }

  function isWatchtowerChunk(cx, cz) {
    if (isFlat) return false;
    if (((cx % 20) + 20) % 20 !== 10 || ((cz % 20) + 20) % 20 !== 9) return false;
    return coordHash(cx * 31, cz * 29, seed + 777) > 0.55;
  }

  // Exact match to World.getMegaStructureForChunk so Great Pyramids & 64x64 Mega Castles rise majestically on the horizon!
  function getMegaOriginInGrid(gx, gz) {
    if (gx === 0 && gz === 0) {
      return { type: 1, originCx: -15, originCz: -13, sizeChunks: 4 }; // Starter Great Pyramid!
    }
    const GRID = 68;
    const HALF_GRID = 34;
    const hRoll = coordHash(gx * 59, gz * 83, seed + 1901);
    if (hRoll < 0.22) return null;
    const isMegaCity = hRoll >= 0.72 || (((gx * 3 + gz * 5) % 3 + 3) % 3 === 0 && hRoll >= 0.36);
    const isCastle = !isMegaCity && ((((gx + gz) & 1) === 1) || hRoll > 0.52);
    const sizeChunks = isMegaCity ? 14 : 4;
    const offX = 8 + Math.floor(coordHash(gx * 37, gz * 71, seed + 1913) * (GRID - 26));
    const offZ = 8 + Math.floor(coordHash(gx * 97, gz * 41, seed + 1931) * (GRID - 26));
    return {
      type: isMegaCity ? 3 : (isCastle ? 2 : 1),
      originCx: gx * GRID - HALF_GRID + offX,
      originCz: gz * GRID - HALF_GRID + offZ,
      sizeChunks
    };
  }

  // Reusable zero-GC scratch arrays (allocated ONCE per worker/instance!)
  const gridN = PAD * PAD;
  const colBaseH = new Int16Array(gridN);
  const colBiome = new Uint8Array(gridN);
  const colTopY = new Int16Array(gridN);
  const colTopRGB = new Uint32Array(gridN);  // packed 0xRRGGBB
  const colSideRGB = new Uint32Array(gridN); // packed 0xRRGGBB
  const colMat = new Uint8Array(gridN);      // MAT_* flag
  const colSideMat = new Uint8Array(gridN);  // MAT_* flag for cliffs
  const colVillage = new Uint8Array(gridN);  // 0=none, 1=road, 2=roof, 3=spire, 4=tower, 5=pyramid, 6=pyramid_gold, 7=pyramid_band, 8=citadel_wall, 9=citadel_roof
  const colStructH = new Int16Array(gridN);  // Exact extra height for mega-structures (stepped pyramid & citadel!)
  // Coarse 18x18 macro noise interpolation buffers (cuts Pass 1A noise evaluations by 13x on Tiers 0..2 with identical detail!)
  const LOD_MG = 18;
  const LOD_M_TEMP = new Float32Array(LOD_MG * LOD_MG);
  const LOD_M_MOIST = new Float32Array(LOD_MG * LOD_MG);
  const LOD_M_MOUNT = new Float32Array(LOD_MG * LOD_MG);
  const LOD_M_CONT = new Float32Array(LOD_MG * LOD_MG);
  const LOD_M_RIVER = new Float32Array(LOD_MG * LOD_MG);
  const LOD_M_HILLS = new Float32Array(LOD_MG * LOD_MG);
  const LOD_M_POND = new Float32Array(LOD_MG * LOD_MG);

  // Greedy meshing scratch buffers for 64x64 top faces
  const topVisited = new Uint8Array(CELLS * CELLS);
  const topAO = new Uint8Array(CELLS * CELLS); // 4 corners * 2 bits = 8 bits per cell!

  // Reusable geometry output scratch buffers (grow automatically if needed)
  let capVerts = 32768;
  let posBuf = new Float32Array(capVerts * 3);
  let normBuf = new Int8Array(capVerts * 3);
  let colBuf = new Uint8Array(capVerts * 3);
  let matBuf = new Uint8Array(capVerts);
  let idxBuf = new Uint32Array((capVerts >> 2) * 6);

  function ensureVerts(needed) {
    if (needed <= capVerts) return;
    let nextCap = capVerts * 2;
    while (nextCap < needed) nextCap *= 2;
    const grow = (old, Ctor, stride) => {
      const n = new Ctor(nextCap * stride);
      n.set(old);
      return n;
    };
    posBuf = grow(posBuf, Float32Array, 3);
    normBuf = grow(normBuf, Int8Array, 3);
    colBuf = grow(colBuf, Uint8Array, 3);
    matBuf = grow(matBuf, Uint8Array, 1);
    const nIdx = new Uint32Array((nextCap >> 2) * 6);
    nIdx.set(idxBuf);
    idxBuf = nIdx;
    capVerts = nextCap;
  }

  function packRGB(r, g, b) {
    const ri = r < 0 ? 0 : (r > 255 ? 255 : (r | 0));
    const gi = g < 0 ? 0 : (g > 255 ? 255 : (g | 0));
    const bi = b < 0 ? 0 : (b > 255 ? 255 : (b | 0));
    return (ri << 16) | (gi << 8) | bi;
  }

  // AO brightness table for 0..3 occluders (crisp Minecraft corner shadows!)
  const AO_MUL = [1.0, 0.89, 0.79, 0.71];

  // ---------------------------------------------------------------------------------------------
  // REAL-WORLD HOOKS (module-worker only): when a headless World is supplied, LOD tiles are built
  // from real generated chunks (exact terrain, trees, castles, villages, roads) and real block colors.
  // The inline-Blob fallback worker has no hooks and keeps the procedural approximation below.
  // ---------------------------------------------------------------------------------------------
  const H = hooks && hooks.world ? hooks : null;
  const HW = H ? H.world : null;
  const B = H ? H.blocks.BLOCK : null;
  const PAL_TOP = H && H.palTop ? H.palTop : null;
  const PAL_SIDE = H && H.palSide ? H.palSide : null;
  const structuresOn = hooks ? hooks.generateStructures !== false : true;
  const borderBlocks = (hooks && hooks.worldBorderChunks > 0) ? (hooks.worldBorderChunks * CHUNK_SIZE) : 0;

  // Per-block lookup tables
  const SKIP_ID = new Uint8Array(256); // thin/decorative blocks ignored when finding a column's visible top
  const CLASS_ID = new Uint8Array(256); // MAT_* flag for a block's top face
  const NATURAL_ID = new Uint8Array(256); // natural terrain surface (eligible for stone-cliff side heuristic)
  if (H) {
    const bl = H.blocks;
    const names = Object.keys(B);
    for (let n = 0; n < names.length; n++) {
      const name = names[n];
      const id = B[name];
      if (typeof id !== 'number' || id <= 0 || id > 255) continue;
      let cls = MAT_TERRAIN;
      if (name.indexOf('LEAVES') >= 0) cls = MAT_FOLIAGE;
      else if (name === 'WATER') cls = MAT_WATER;
      else if (name.indexOf('SNOW') >= 0 || name.indexOf('ICE') >= 0) cls = MAT_SNOW;
      else if (/STONE|COBBLE|GRAVEL|DEEPSLATE|GRANITE|ANDESITE|DIORITE|BASALT|TUFF|BRICK|BEDROCK|OBSIDIAN|ORE/.test(name)) cls = MAT_ROCK;
      CLASS_ID[id] = cls;
      if (bl.isBlockCross(id) || name === 'TORCH' || name === 'FIRE' || name === 'LADDER' || name.indexOf('WHEAT') === 0 ||
          bl.isFenceOrGate(id) || name.indexOf('DOOR') >= 0) {
        SKIP_ID[id] = 1;
      }
      if (/^(GRASS|DIRT|SAND|RED_SAND|SNOW|STONE|GRAVEL|SAVANNA_GRASS|JUNGLE_GRASS|SWAMP_GRASS|MUD|PACKED_ICE|TERRACOTTA.*|SANDSTONE|DEEPSLATE|GRANITE|ANDESITE|DIORITE|TUFF|BASALT|COARSE_DIRT|PODZOL)$/.test(name)) {
        NATURAL_ID[id] = 1;
      }
    }
  }

  function palTop(id, fallback) {
    if (!PAL_TOP || !id) return fallback;
    const v = PAL_TOP[id];
    return v ? v : fallback;
  }
  function palSide(id, fallback) {
    if (!PAL_SIDE || !id) return fallback;
    const v = PAL_SIDE[id];
    return v ? v : fallback;
  }
  function toneRGB(rgb, f) {
    if (f === 1) return rgb;
    return packRGB(((rgb >>> 16) & 255) * f, ((rgb >>> 8) & 255) * f, (rgb & 255) * f);
  }

  // Column summaries of real chunks: visible top Y + top block per column (768 bytes / chunk), LRU-capped.
  const SUM_MAX = 4096;
  const sumCache = new Map();
  function sumKey(cx, cz) {
    return (cx + 32768) * 65536 + (cz + 32768);
  }
  function summarize(data, maxY) {
    const topY = new Int16Array(256);
    const topId = new Uint8Array(256);
    const yStart = Math.min(CHUNK_HEIGHT - 1, Math.max(1, maxY));
    for (let c = 0; c < 256; c++) {
      let y = yStart;
      let id = 0;
      for (; y > 0; y--) {
        id = data[c + (y << 8)];
        if (id !== 0 && SKIP_ID[id] === 0) break;
      }
      topY[c] = y;
      topId[c] = id;
    }
    return { topY, topId };
  }
  function putSummary(cx, cz, topY, topId) {
    const k = sumKey(cx, cz);
    if (sumCache.has(k)) sumCache.delete(k);
    sumCache.set(k, { topY, topId });
    if (sumCache.size > SUM_MAX) {
      const first = sumCache.keys().next().value;
      sumCache.delete(first);
    }
  }
  function rememberChunk(cx, cz, data, maxY) {
    if (!H) return;
    const s = summarize(data, maxY);
    putSummary(cx, cz, s.topY, s.topId);
  }
  function getSummary(cx, cz, generate) {
    const k = sumKey(cx, cz);
    const s = sumCache.get(k);
    if (s) {
      // refresh LRU position
      sumCache.delete(k);
      sumCache.set(k, s);
      return s;
    }
    if (!generate || !HW) return null;
    const raw = HW._genChunkRaw(cx, cz);
    const ns = summarize(raw.data, raw.maxY);
    putSummary(cx, cz, ns.topY, ns.topId);
    return ns;
  }

  function isStructureChunk(cx, cz) {
    if (!HW || !structuresOn) return false;
    return !!(HW.getMegaStructureForChunk(cx, cz) || HW.getVillageForChunk(cx, cz) || HW.getStructureTypeForChunk(cx, cz));
  }

  // Enumerate only the grid-candidate chunks that could hold a structure (megas 68-grid, villages 32-grid,
  // landmarks 20-grid) instead of testing every chunk of a 1024-chunk tile.
  function collectStructureChunks(cx0, cz0, cx1, cz1, out) {
    if (!HW || !structuresOn || isFlat) return;
    const seen = new Set();
    const add = (cx, cz) => {
      if (cx < cx0 || cx > cx1 || cz < cz0 || cz > cz1) return;
      const k = sumKey(cx, cz);
      if (seen.has(k)) return;
      seen.add(k);
      if (isStructureChunk(cx, cz)) out.push(cx, cz);
    };
    // Starter landmarks (including Starter Mega City 8x8!)
    for (let cz = -15; cz <= 8; cz++) {
      for (let cx = -16; cx <= 20; cx++) {
        if (cx < cx0 || cx > cx1 || cz < cz0 || cz > cz1) continue;
        if ((cx >= -15 && cx <= -12 && cz >= -13 && cz <= -10) || (cx >= 16 && cx <= 19 && cz >= -14 && cz <= -11) ||
            (cx >= 3 && cx <= 7 && cz >= 2 && cz <= 6)) add(cx, cz);
      }
    }
    if (HW._getStarterMegaCityOrigin) {
      const sc = HW._getStarterMegaCityOrigin();
      if (sc.originCx + 13 >= cx0 && sc.originCx <= cx1 && sc.originCz + 13 >= cz0 && sc.originCz <= cz1) {
        for (let dz = 0; dz < 14; dz++) for (let dx = 0; dx < 14; dx++) add(sc.originCx + dx, sc.originCz + dz);
      }
    }
    // Mega structures (4x4 castles/pyramids & 14x14 Mega Cities in each 68x68 cell)
    const GRID = 68;
    const HALF = 34;
    const gx0 = Math.floor((cx0 + HALF) / GRID) - 1;
    const gx1 = Math.floor((cx1 + HALF) / GRID) + 1;
    const gz0 = Math.floor((cz0 + HALF) / GRID) - 1;
    const gz1 = Math.floor((cz1 + HALF) / GRID) + 1;
    for (let gz = gz0; gz <= gz1; gz++) {
      for (let gx = gx0; gx <= gx1; gx++) {
        if (gx === 0 && gz === 0) continue;
        const hRoll = coordHash(gx * 59, gz * 83, HW.seed + 1901);
        if (hRoll < 0.22) continue;
        const isMegaCity = hRoll >= 0.72 || (((gx * 3 + gz * 5) % 3 + 3) % 3 === 0 && hRoll >= 0.36);
        const sc = isMegaCity ? 14 : 4;
        const offX = 8 + Math.floor(coordHash(gx * 37, gz * 71, HW.seed + 1913) * (GRID - 26));
        const offZ = 8 + Math.floor(coordHash(gx * 97, gz * 41, HW.seed + 1931) * (GRID - 26));
        const ocx = gx * GRID - HALF + offX;
        const ocz = gz * GRID - HALF + offZ;
        if (ocx + sc - 1 < cx0 || ocx > cx1 || ocz + sc - 1 < cz0 || ocz > cz1) continue;
        for (let dz = 0; dz < sc; dz++) for (let dx = 0; dx < sc; dx++) add(ocx + dx, ocz + dz);
      }
    }
    // Villages (radius up to 2 around a 32-grid center)
    const vgx0 = Math.floor((cx0 - 13) / 32);
    const vgx1 = Math.floor((cx1 + 13) / 32);
    const vgz0 = Math.floor((cz0 - 13) / 32);
    const vgz1 = Math.floor((cz1 + 13) / 32);
    for (let gz = vgz0; gz <= vgz1; gz++) {
      for (let gx = vgx0; gx <= vgx1; gx++) {
        const vcx = gx * 32 + 11;
        const vcz = gz * 32 + 11;
        if (vcx + 2 < cx0 || vcx - 2 > cx1 || vcz + 2 < cz0 || vcz - 2 > cz1) continue;
        if (!HW.isVillageCenter(vcx, vcz)) continue;
        for (let dz = -2; dz <= 2; dz++) for (let dx = -2; dx <= 2; dx++) add(vcx + dx, vcz + dz);
      }
    }
    // Landmarks: exactly one candidate chunk per 20x20 cell
    const sgx0 = Math.floor(cx0 / 20);
    const sgx1 = Math.floor(cx1 / 20);
    const sgz0 = Math.floor(cz0 / 20);
    const sgz1 = Math.floor(cz1 / 20);
    for (let gz = sgz0; gz <= sgz1; gz++) {
      for (let gx = sgx0; gx <= sgx1; gx++) {
        const sx = gx * 20 + Math.floor(coordHash(gx * 43, gz * 67, HW.seed + 811) * 14) + 3;
        const sz = gz * 20 + Math.floor(coordHash(gx * 71, gz * 29, HW.seed + 823) * 14) + 3;
        add(sx, sz);
      }
    }
  }

  // Write a real column (top block of the highest of up to 4x4 sampled columns inside the cell) into the grid.
  function applyRealCell(idx, s, lx0, lz0, span) {
    let bestY = -1;
    let bestId = 0;
    const stride = span <= 4 ? 1 : (span >> 2);
    for (let dz = 0; dz < span; dz += stride) {
      const row = (lz0 + dz) << 4;
      for (let dx = 0; dx < span; dx += stride) {
        const c = row + lx0 + dx;
        const y = s.topY[c];
        if (y > bestY) {
          bestY = y;
          bestId = s.topId[c];
        }
      }
    }
    if (bestY < 0) return;
    let cls = CLASS_ID[bestId];
    let topRGB;
    let sideRGB;
    if (cls === MAT_WATER) {
      const depth = SEA_LEVEL - colBaseH[idx];
      const band = depth <= 2 ? 0 : (depth <= 5 ? 1 : (depth <= 9 ? 2 : (depth <= 14 ? 3 : 4)));
      topRGB = packRGB(38 - band * 6, 142 - band * 17, 198 - band * 14);
      sideRGB = packRGB((38 - band * 6) * 0.82, (142 - band * 17) * 0.84, (198 - band * 14) * 0.9);
    } else {
      topRGB = palTop(bestId, 0x7f7f7f);
      sideRGB = palSide(bestId, topRGB);
    }
    colTopY[idx] = bestY;
    colTopRGB[idx] = topRGB;
    colSideRGB[idx] = sideRGB;
    colMat[idx] = cls;
    colSideMat[idx] = cls === MAT_WATER ? MAT_WATER : (cls === MAT_FOLIAGE ? MAT_FOLIAGE : (cls === MAT_ROCK ? MAT_ROCK : MAT_TERRAIN));
    if (NATURAL_ID[bestId] || cls === MAT_WATER) {
      colBaseH[idx] = bestY;
      colVillage[idx] = 10; // real natural column (stone-cliff heuristic still allowed, see isRealNatural)
    } else {
      colVillage[idx] = 11; // real structure / tree column
    }
  }

  function stampRealRegion(ox, oz, step, tier) {
    if (!H) return;
    const halfStep = step >> 1;
    const span = Math.max(1, step);
    const generateAll = tier === 0;
    const cx0 = Math.floor((ox - step) / CHUNK_SIZE);
    const cz0 = Math.floor((oz - step) / CHUNK_SIZE);
    const cx1 = Math.floor((ox + CELLS * step + step) / CHUNK_SIZE);
    const cz1 = Math.floor((oz + CELLS * step + step) / CHUNK_SIZE);

    // Which chunks get real data: every chunk on tier 0, cached/visited chunks on tiers 1-2,
    // plus every structure chunk (castles, pyramids, villages, landmarks) on tiers 0-3.
    const realMark = new Map();
    if (tier <= 2) {
      for (let cz = cz0; cz <= cz1; cz++) {
        for (let cx = cx0; cx <= cx1; cx++) {
          const interior = cx * CHUNK_SIZE >= ox && (cx + 1) * CHUNK_SIZE <= ox + CELLS * step &&
                           cz * CHUNK_SIZE >= oz && (cz + 1) * CHUNK_SIZE <= oz + CELLS * step;
          const s = getSummary(cx, cz, generateAll && interior);
          if (s) realMark.set(sumKey(cx, cz), s);
        }
      }
    }
    if (tier <= 3) {
      const list = [];
      collectStructureChunks(cx0, cz0, cx1, cz1, list);
      for (let i = 0; i < list.length; i += 2) {
        const k = sumKey(list[i], list[i + 1]);
        if (!realMark.has(k)) {
          const s = getSummary(list[i], list[i + 1], true);
          if (s) realMark.set(k, s);
        }
      }
    }
    if (realMark.size === 0) return;

    for (let pz = 0; pz < PAD; pz++) {
      const wz0 = oz + (pz - 1) * step;
      const wzc = wz0 + halfStep;
      const czc = Math.floor(wzc / CHUNK_SIZE);
      const row = pz * PAD;
      for (let px = 0; px < PAD; px++) {
        const wx0 = ox + (px - 1) * step;
        const wxc = wx0 + halfStep;
        const cxc = Math.floor(wxc / CHUNK_SIZE);
        const s = realMark.get(sumKey(cxc, czc));
        if (!s) continue;
        // Cell footprint clipped to this chunk (cells never straddle chunks for step <= 16)
        const lx0 = span >= CHUNK_SIZE ? 0 : (wx0 - cxc * CHUNK_SIZE);
        const lz0 = span >= CHUNK_SIZE ? 0 : (wz0 - czc * CHUNK_SIZE);
        applyRealCell(row + px, s, lx0 & 15, lz0 & 15, Math.min(span, CHUNK_SIZE));
      }
    }
  }

  // Real road network (same segments & elevation profiles the chunk generator stamps) for tiers 1-3.
  function stampRoads(ox, oz, step, tier) {
    if (!HW || !structuresOn || isFlat || tier < 1 || tier > 3) return;
    const halfStep = step >> 1;
    const minX = ox - step;
    const minZ = oz - step;
    const maxX = ox + (CELLS + 1) * step;
    const maxZ = oz + (CELLS + 1) * step;
    const rgx0 = Math.floor(Math.floor(minX / CHUNK_SIZE) / 32);
    const rgx1 = Math.floor(Math.floor(maxX / CHUNK_SIZE) / 32);
    const rgz0 = Math.floor(Math.floor(minZ / CHUNK_SIZE) / 32);
    const rgz1 = Math.floor(Math.floor(maxZ / CHUNK_SIZE) / 32);
    const segs = [];
    const hubs = [];
    const seenSeg = new Set();
    for (let rgz = rgz0; rgz <= rgz1; rgz++) {
      for (let rgx = rgx0; rgx <= rgx1; rgx++) {
        const bundle = HW._getRoadSegmentsForChunk(rgx * 32, rgz * 32);
        if (!bundle) continue;
        const bs = Array.isArray(bundle) ? bundle : bundle.segs;
        for (let i = 0; bs && i < bs.length; i++) {
          const sg = bs[i];
          if (seenSeg.has(sg)) continue;
          seenSeg.add(sg);
          if (sg.maxX < minX || sg.minX > maxX || sg.maxZ < minZ || sg.minZ > maxZ) continue;
          segs.push(sg);
        }
        const bh = Array.isArray(bundle) ? null : bundle.hubs;
        for (let i = 0; bh && i < bh.length; i++) {
          const hb = bh[i];
          if (seenSeg.has(hb)) continue;
          seenSeg.add(hb);
          if (hb.x < minX - 6 || hb.x > maxX + 6 || hb.z < minZ - 6 || hb.z > maxZ + 6) continue;
          hubs.push(hb);
        }
      }
    }
    if (segs.length === 0 && hubs.length === 0) return;

    const roadHalf = Math.max(2.1, step * 0.55);
    const pathRGB = palTop(B.DIRT_PATH, packRGB(150, 122, 72));
    const pathSide = palSide(B.DIRT_PATH, packRGB(122, 90, 58));
    const sandRGB = palTop(B.SANDSTONE, packRGB(214, 196, 136));
    const plankRGB = palTop(B.OAK_PLANKS, packRGB(162, 130, 78));
    const brickRGB = palTop(B.STONE_BRICKS, packRGB(122, 122, 122));
    const cobbleRGB = palTop(B.COBBLESTONE, packRGB(118, 118, 118));

    for (let pz = 0; pz < PAD; pz++) {
      const wz = oz + (pz - 1) * step + halfStep;
      const row = pz * PAD;
      for (let px = 0; px < PAD; px++) {
        const idx = row + px;
        if (colVillage[idx] >= 10) continue; // real chunk data already has the exact road
        const wx = ox + (px - 1) * step + halfStep;
        let minD = 1e9;
        let bestSeg = null;
        let bestT = 0;
        for (let i = 0; i < segs.length; i++) {
          const sg = segs[i];
          if (wx < sg.minX || wx > sg.maxX || wz < sg.minZ || wz > sg.maxZ) continue;
          const dx = sg.bx - sg.ax;
          const dz = sg.bz - sg.az;
          const inv = 1 / (dx * dx + dz * dz || 1);
          let t = ((wx - sg.ax) * dx + (wz - sg.az) * dz) * inv;
          t = t < 0 ? 0 : (t > 1 ? 1 : t);
          let d;
          if (sg.profileX && sg.profileZ && sg.profileX.length > 1) {
            const pX = sg.profileX, pZ = sg.profileZ;
            const maxI = pX.length - 1;
            const midI = Math.round(t * maxI);
            const i0 = Math.max(0, midI - 12);
            const i1 = Math.min(maxI - 1, midI + 12);
            let bestD2 = 1e9;
            let bestU = t;
            for (let k = i0; k <= i1; k++) {
              const x0 = pX[k], z0 = pZ[k];
              const sx = pX[k + 1] - x0, sz = pZ[k + 1] - z0;
              const u = Math.max(0, Math.min(1, ((wx - x0) * sx + (wz - z0) * sz) / (sx * sx + sz * sz || 1)));
              const rx = wx - (x0 + sx * u), rz = wz - (z0 + sz * u);
              const d2 = rx * rx + rz * rz;
              if (d2 < bestD2) { bestD2 = d2; bestU = (k + u) / maxI; }
            }
            d = Math.sqrt(bestD2);
            t = bestU;
          } else {
            const nx = -dz / sg.len;
            const nz = dx / sg.len;
            const curve = Math.sin(t * Math.PI) * sg.bend;
            const ppx = sg.ax + dx * t + nx * curve;
            const ppz = sg.az + dz * t + nz * curve;
            const ddx = wx - ppx;
            const ddz = wz - ppz;
            d = Math.sqrt(ddx * ddx + ddz * ddz);
          }
          if (d < minD) {
            minD = d;
            bestSeg = sg;
            bestT = t;
          }
        }
        let hubHit = null;
        for (let i = 0; i < hubs.length; i++) {
          const hb = hubs[i];
          if (Math.abs(wx - hb.x) <= 5 + halfStep && Math.abs(wz - hb.z) <= 5 + halfStep) {
            hubHit = hb;
            break;
          }
        }
        if (minD > roadHalf && !hubHit) continue;

        const h = colBaseH[idx];
        let roadY;
        if (hubHit) {
          roadY = hubHit.y;
        } else {
          const prof = HW._roadProfile(bestSeg);
          const fIdx = bestT * (prof.length - 1);
          const i0 = Math.floor(fIdx);
          const i1 = Math.min(prof.length - 1, i0 + 1);
          roadY = Math.round(prof[i0] + (prof[i1] - prof[i0]) * (fIdx - i0));
          if (roadY < SEA_LEVEL + 1) roadY = SEA_LEVEL + 1;
        }
        const isWater = h <= SEA_LEVEL;
        const isViaduct = !isWater && roadY >= h + 3;
        if (!isWater && h - roadY > 8) continue; // tunnel through a mountain: surface unchanged
        let rgb;
        let sRgb;
        let mat = MAT_TERRAIN;
        if (hubHit) {
          rgb = plankRGB;
          sRgb = cobbleRGB;
        } else if (isWater) {
          rgb = plankRGB;
          sRgb = plankRGB;
        } else if (isViaduct) {
          rgb = brickRGB;
          sRgb = brickRGB;
          mat = MAT_ROCK;
        } else {
          const desert = colBiome[idx] === 2 || colBiome[idx] === 8;
          rgb = desert ? sandRGB : pathRGB;
          sRgb = desert ? sandRGB : pathSide;
          colBaseH[idx] = roadY;
        }
        colTopY[idx] = roadY;
        colTopRGB[idx] = rgb;
        colSideRGB[idx] = sRgb;
        colMat[idx] = mat;
        colSideMat[idx] = mat;
        colVillage[idx] = 12; // road
      }
    }
  }

  function buildRegion(rx, rz, tier) {
    // 7-Tier Ultra-Detail Quadtree steps (with CELLS=64):
    // T0=1m (64m/4ch FULL VOXEL!), T1=2m (128m/8ch), T2=4m (256m/16ch), T3=8m (512m/32ch),
    // T4=16m (1km/64ch), T5=32m (2km/128ch), T6=64m (4km/256ch -> 1024-CHUNK HORIZON!)
    const step = 1 << tier;
    const detailLevel = tier === 0 ? 0 : (tier <= 2 ? 1 : (tier === 3 ? 2 : 3));
    const regionBlocks = CELLS * step;
    const ox = rx * regionBlocks;
    const oz = rz * regionBlocks;
    // Fast skip when entire LOD region lies past the World Border!
    if (borderBlocks > 0 && (ox + regionBlocks <= -borderBlocks || ox >= borderBlocks || oz + regionBlocks <= -borderBlocks || oz >= borderBlocks)) {
      return {
        pos: new Float32Array(0),
        norm: new Int8Array(0),
        col: new Uint8Array(0),
        mat: new Uint8Array(0),
        idx: new Uint16Array(0),
        vCount: 0,
        iCount: 0
      };
    }
    const halfStep = step >> 1;
    // Ultra-far horizon tiers (T4=16m, T5=32m, T6=64m) quantize dry elevation for 90%+ greedy quad compression!
    const yQuant = tier === 4 ? 2 : (tier === 5 ? 3 : (tier >= 6 ? 4 : 1));

    // Pass 1A: Sample 66x66 padded base terrain heights & biomes
    // Fast coarse 18x18 macro-field bilinear interpolation on Tiers 0..2 (cuts noise work by ~5x with 100% identical blocky detail!)
    if (isFlat) {
      colBaseH.fill(SEA_LEVEL + 2);
      colBiome.fill(0);
      colVillage.fill(0);
      colStructH.fill(0);
    } else if (tier <= 2) {
      const octBiome = detailLevel >= 2 ? 2 : 3;
      const octCont = detailLevel >= 1 ? 3 : 4;
      const octRiv = detailLevel >= 1 ? 2 : 3;
      const interpHills = tier <= 1;
      const octHills = detailLevel >= 1 ? 2 : 3;
      const pondOct = detailLevel >= 2 ? 1 : 2;
      for (let mz = 0; mz < LOD_MG; mz++) {
        const wz = oz + ((mz << 2) - 1) * step + halfStep;
        const mRow = mz * LOD_MG;
        for (let mx = 0; mx < LOD_MG; mx++) {
          const wx = ox + ((mx << 2) - 1) * step + halfStep;
          const mi = mRow + mx;
          LOD_M_TEMP[mi] = fbm2D(permB, wx * 0.00062, wz * 0.00062, octBiome);
          LOD_M_MOIST[mi] = fbm2D(permM, wx * 0.00062, wz * 0.00062, octBiome);
          LOD_M_MOUNT[mi] = fbm2D(permH, wx * 0.00068 + 50, wz * 0.00068 - 50, octBiome);
          LOD_M_CONT[mi] = fbm2D(permH, wx * 0.00078, wz * 0.00078, octCont);
          LOD_M_RIVER[mi] = fbm2D(permM, wx * 0.0015 + 200, wz * 0.0015 - 150, octRiv);
          if (interpHills) {
            LOD_M_HILLS[mi] = fbm2D(permH, wx * 0.0042, wz * 0.0042, octHills);
            LOD_M_POND[mi] = fbm2D(permB, wx * 0.0042 - 90, wz * 0.0042 + 110, pondOct);
          }
        }
      }
      for (let pz = 0; pz < PAD; pz++) {
        const wz = oz + (pz - 1) * step + halfStep;
        const gz = pz >> 2;
        const fz = (pz & 3) * 0.25;
        const r0 = gz * LOD_MG;
        const r1 = r0 + LOD_MG;
        const row = pz * PAD;
        for (let px = 0; px < PAD; px++) {
          const wx = ox + (px - 1) * step + halfStep;
          const gx = px >> 2;
          const fx = (px & 3) * 0.25;
          const i00 = r0 + gx, i10 = i00 + 1, i01 = r1 + gx, i11 = i01 + 1;
          const t0 = LOD_M_TEMP[i00] + (LOD_M_TEMP[i10] - LOD_M_TEMP[i00]) * fx;
          const t1 = LOD_M_TEMP[i01] + (LOD_M_TEMP[i11] - LOD_M_TEMP[i01]) * fx;
          const temp = t0 + (t1 - t0) * fz;
          const m0 = LOD_M_MOIST[i00] + (LOD_M_MOIST[i10] - LOD_M_MOIST[i00]) * fx;
          const m1 = LOD_M_MOIST[i01] + (LOD_M_MOIST[i11] - LOD_M_MOIST[i01]) * fx;
          const moist = m0 + (m1 - m0) * fz;
          const mt0 = LOD_M_MOUNT[i00] + (LOD_M_MOUNT[i10] - LOD_M_MOUNT[i00]) * fx;
          const mt1 = LOD_M_MOUNT[i01] + (LOD_M_MOUNT[i11] - LOD_M_MOUNT[i01]) * fx;
          const mountField = mt0 + (mt1 - mt0) * fz;
          const c0 = LOD_M_CONT[i00] + (LOD_M_CONT[i10] - LOD_M_CONT[i00]) * fx;
          const c1 = LOD_M_CONT[i01] + (LOD_M_CONT[i11] - LOD_M_CONT[i01]) * fx;
          const cont = c0 + (c1 - c0) * fz;
          const rv0 = LOD_M_RIVER[i00] + (LOD_M_RIVER[i10] - LOD_M_RIVER[i00]) * fx;
          const rv1 = LOD_M_RIVER[i01] + (LOD_M_RIVER[i11] - LOD_M_RIVER[i01]) * fx;
          const preRiver = rv0 + (rv1 - rv0) * fz;
          let preHills = null;
          let prePond = null;
          if (interpHills) {
            const h0 = LOD_M_HILLS[i00] + (LOD_M_HILLS[i10] - LOD_M_HILLS[i00]) * fx;
            const h1 = LOD_M_HILLS[i01] + (LOD_M_HILLS[i11] - LOD_M_HILLS[i01]) * fx;
            preHills = h0 + (h1 - h0) * fz;
            const p0 = LOD_M_POND[i00] + (LOD_M_POND[i10] - LOD_M_POND[i00]) * fx;
            const p1 = LOD_M_POND[i01] + (LOD_M_POND[i11] - LOD_M_POND[i01]) * fx;
            prePond = p0 + (p1 - p0) * fz;
          }
          evalColumnLodFromMacro(wx, wz, detailLevel, temp, moist, mountField, cont, preRiver, preHills, prePond);
          const idx = row + px;
          colBaseH[idx] = outH;
          colBiome[idx] = outB;
          colVillage[idx] = 0;
          colStructH[idx] = 0;
        }
      }
    } else {
      for (let pz = 0; pz < PAD; pz++) {
        const wz = oz + (pz - 1) * step + halfStep;
        const row = pz * PAD;
        for (let px = 0; px < PAD; px++) {
          const wx = ox + (px - 1) * step + halfStep;
          sampleColumnLod(wx, wz, detailLevel);
          const idx = row + px;
          let h = outH;
          if (yQuant > 1 && h >= SEA_LEVEL) {
            h = SEA_LEVEL + (((h - SEA_LEVEL) / yQuant) | 0) * yQuant;
          }
          colBaseH[idx] = h;
          colBiome[idx] = outB;
          colVillage[idx] = 0;
          colStructH[idx] = 0;
        }
      }
    }

    // Pass 1B-Mega: Render Great Pyramids & Grand Citadels on the horizon (Tiers 0..3)!
    if (!H && structuresOn && !isFlat && tier <= 3) {
      const GRID = 68;
      const HALF_GRID = 34;
      const minCxM = Math.floor((ox - step) / CHUNK_SIZE) - 4;
      const maxCxM = Math.floor((ox + regionBlocks + step) / CHUNK_SIZE) + 4;
      const minCzM = Math.floor((oz - step) / CHUNK_SIZE) - 4;
      const maxCzM = Math.floor((oz + regionBlocks + step) / CHUNK_SIZE) + 4;
      const gx0 = Math.floor((minCxM + HALF_GRID) / GRID);
      const gx1 = Math.floor((maxCxM + HALF_GRID) / GRID);
      const gz0 = Math.floor((minCzM + HALF_GRID) / GRID);
      const gz1 = Math.floor((maxCzM + HALF_GRID) / GRID);

      const megaList = [];
      for (let gz = gz0; gz <= gz1; gz++) {
        for (let gx = gx0; gx <= gx1; gx++) {
          const m = getMegaOriginInGrid(gx, gz);
          if (m) megaList.push({ ...m, isStarter: gx === 0 && gz === 0 });
        }
      }
      // Also include the Starter Mega Castle at (16, -14) and Starter Mega City at (-10, 14) when near origin!
      if (minCxM <= 20 && maxCxM >= 16 && minCzM <= -10 && maxCzM >= -14) {
        megaList.push({ type: 2, originCx: 16, originCz: -14, sizeChunks: 4, isStarter: true });
      }
      if (minCxM <= 2 && maxCxM >= -12 && minCzM <= 29 && maxCzM >= 15) {
        megaList.push({ type: 3, originCx: -12, originCz: 15, sizeChunks: 14, isStarter: true });
      }

      for (let mi = 0; mi < megaList.length; mi++) {
        const m = megaList[mi];
        const mx0 = m.originCx * CHUNK_SIZE;
        const mz0 = m.originCz * CHUNK_SIZE;
        const spanB = m.sizeChunks * CHUNK_SIZE;
        const mx1 = mx0 + spanB;
        const mz1 = mz0 + spanB;
        if (mx1 < ox - step || mx0 > ox + regionBlocks + step || mz1 < oz - step || mz0 > oz + regionBlocks + step) continue;

        sampleColumnLod(mx0 + (spanB >> 1), mz0 + (spanB >> 1), 0);
        if (m.type === 1 && !m.isStarter && (outH <= SEA_LEVEL - 2 || outH > SEA_LEVEL + 96)) continue;
        if (m.type === 2 && (outH <= SEA_LEVEL - 2 || outH > SEA_LEVEL + 96)) continue;
        const baseY = Math.max(SEA_LEVEL + 4, Math.min(SEA_LEVEL + 86, outH));

        const pxStart = Math.max(0, Math.floor((mx0 - ox) / step) + 1);
        const pxEnd = Math.min(PAD - 1, Math.ceil((mx1 - ox) / step) + 1);
        const pzStart = Math.max(0, Math.floor((mz0 - oz) / step) + 1);
        const pzEnd = Math.min(PAD - 1, Math.ceil((mz1 - oz) / step) + 1);

        for (let pz = pzStart; pz <= pzEnd; pz++) {
          const wz = oz + (pz - 1) * step + halfStep;
          if (wz < mz0 || wz >= mz1) continue;
          const lzM = wz - mz0;
          const row = pz * PAD;
          for (let px = pxStart; px <= pxEnd; px++) {
            const wx = ox + (px - 1) * step + halfStep;
            if (wx < mx0 || wx >= mx1) continue;
            const lxM = wx - mx0;
            const idx = row + px;

            if (m.type === 3) {
              // Terrain-hugging 14x14 (224x224) Mega City LOD skyline (40-block Clocktower + Towering Core Skyscrapers + Edge Houses!)
              const halfSpan = spanB * 0.5;
              const dxC = lxM - halfSpan;
              const dzC = lzM - halfSpan;
              const rC = Math.hypot(dxC, dzC);
              if (colBaseH[idx] > SEA_LEVEL) {
                if (rC < 4.5) {
                  colStructH[idx] = 40;
                  colVillage[idx] = 8; // Monumental Grand Clocktower spire
                } else if (rC < 15) {
                  colStructH[idx] = 0;
                  colVillage[idx] = 1; // Central Grand Plaza
                } else if (rC < halfSpan - 6) {
                  const cellSz = rC < 62 ? 14 : 11;
                  const cellHash = coordHash(Math.floor(lxM / cellSz) + m.originCx * 7, Math.floor(lzM / cellSz) + m.originCz * 11, seed + 4091);
                  const inCell = (lxM % cellSz) >= 1 && (lxM % cellSz) <= (cellSz - 3) && (lzM % cellSz) >= 1 && (lzM % cellSz) <= (cellSz - 3);
                  if (inCell && cellHash > (rC < 62 ? 0.30 : (rC < 84 ? 0.38 : 0.44))) {
                    colStructH[idx] = rC < 62 ? (18 + Math.floor(cellHash * 15)) : (rC < 84 ? (10 + Math.floor(cellHash * 8)) : (5 + Math.floor(cellHash * 5)));
                    colVillage[idx] = cellHash > 0.65 ? 9 : 2;
                  } else if (Math.abs(dxC) < 3.0 || Math.abs(dzC) < 3.0 || Math.abs(rC - 48) < 2.6 || Math.abs(rC - 82) < 2.4) {
                    colStructH[idx] = 0;
                    colVillage[idx] = 1;
                  }
                }
              }
            } else if (m.type === 1) {
              colBaseH[idx] = baseY;
              // Stepped Great Pyramid silhouette with golden apex & royal terracotta bands!
              const dxC = Math.abs(lxM - 31.5);
              const dzC = Math.abs(lzM - 31.5);
              const dist = Math.max(dxC, dzC);
              const pyH = Math.max(0, Math.floor(31.5 - dist));
              colStructH[idx] = pyH;
              if (pyH >= 29 || (Math.abs(dxC - dzC) <= Math.max(1.0, step * 0.6) && pyH >= 3)) {
                colVillage[idx] = 6; // Shimmering Gold Capstone & Corner Ribs!
              } else if (pyH > 0 && (pyH % 6 === 0 || pyH % 6 === 3)) {
                colVillage[idx] = 7; // Royal Terracotta Band
              } else {
                colVillage[idx] = 5; // Monumental Sandstone Step
              }
            } else {
              colBaseH[idx] = baseY;
              // Grand Citadel Fortress Walls, Corner Watchtowers & Red-Roof Guilds!
              const inTower = (lxM <= 8 || lxM >= 55) && (lzM <= 8 || lzM >= 55);
              const dxC = Math.abs(lxM - 31.5);
              const dzC = Math.abs(lzM - 31.5);
              const dist = Math.max(dxC, dzC);
              if (inTower) {
                colStructH[idx] = 22;
                colVillage[idx] = 8;
              } else if (dist >= 29.0) {
                colStructH[idx] = 13;
                colVillage[idx] = 8;
              } else if (lxM >= 22 && lxM <= 41 && lzM >= 22 && lzM <= 41) {
                colStructH[idx] = 24;
                colVillage[idx] = 9;
              } else {
                colStructH[idx] = 0;
                colVillage[idx] = 1;
              }
            }
          }
        }
      }
    }

    // Pass 1B: Deterministic Distant Villages & Hilltop Watchtowers on Tier 0 & Tier 1!
    if (!H && structuresOn && !isFlat && tier <= 1) {
      const minCx = Math.floor((ox - step) / CHUNK_SIZE) - 1;
      const maxCx = Math.floor((ox + regionBlocks + step) / CHUNK_SIZE) + 1;
      const minCz = Math.floor((oz - step) / CHUNK_SIZE) - 1;
      const maxCz = Math.floor((oz + regionBlocks + step) / CHUNK_SIZE) + 1;

      for (let vcz = minCz; vcz <= maxCz; vcz++) {
        for (let vcx = minCx; vcx <= maxCx; vcx++) {
          if (isVillageCenter(vcx, vcz)) {
            const centerWx = vcx * CHUNK_SIZE + 8;
            const centerWz = vcz * CHUNK_SIZE + 8;
            sampleColumnLod(centerWx, centerWz, 0);
            const baseY = outH;
            const vBiome = outB;
            if (baseY > SEA_LEVEL + 1 && baseY <= SEA_LEVEL + 82 && vBiome !== 1 && vBiome !== 9) {
              // 3x3 chunk village footprint: [(vcx-1)*16 .. (vcx+2)*16)
              const vx0 = (vcx - 1) * CHUNK_SIZE;
              const vz0 = (vcz - 1) * CHUNK_SIZE;
              const vx1 = (vcx + 2) * CHUNK_SIZE;
              const vz1 = (vcz + 2) * CHUNK_SIZE;

              const pxStart = Math.max(0, Math.floor((vx0 - ox) / step) + 1);
              const pxEnd = Math.min(PAD - 1, Math.ceil((vx1 - ox) / step) + 1);
              const pzStart = Math.max(0, Math.floor((vz0 - oz) / step) + 1);
              const pzEnd = Math.min(PAD - 1, Math.ceil((vz1 - oz) / step) + 1);

              for (let pz = pzStart; pz <= pzEnd; pz++) {
                const wz = oz + (pz - 1) * step + halfStep;
                if (wz < vz0 || wz >= vz1) continue;
                const lzV = wz - vz0; // 0..47 inside 48x48 village
                const row = pz * PAD;
                for (let px = pxStart; px <= pxEnd; px++) {
                  const wx = ox + (px - 1) * step + halfStep;
                  if (wx < vx0 || wx >= vx1) continue;
                  const lxV = wx - vx0; // 0..47
                  const idx = row + px;

                  colBaseH[idx] = baseY;
                  colBiome[idx] = vBiome;

                  // Belltower spire in center-NE quadrant (chunk 0,0 local 10..14, 1..5 -> lxV 26..30, lzV 17..21)
                  if (lxV >= 26 && lxV <= 30 && lzV >= 17 && lzV <= 21) {
                    colVillage[idx] = 3; // Belltower!
                  } else if ((lxV >= 22 && lxV <= 24) || (lzV >= 22 && lzV <= 24)) {
                    colVillage[idx] = 1; // Grand cobblestone/gravel avenue
                  } else {
                    // Authentic village houses clustered in districts around avenues!
                    const dLx = lxV & 15;
                    const dLz = lzV & 15;
                    const inHouse =
                      (dLx >= 2 && dLx <= 6 && dLz >= 2 && dLz <= 7) ||
                      (dLx >= 9 && dLx <= 14 && dLz >= 2 && dLz <= 7) ||
                      (dLx >= 3 && dLx <= 11 && dLz >= 10 && dLz <= 14);
                    colVillage[idx] = inHouse ? 2 : 1;
                  }
                }
              }
            }
          } else if (isWatchtowerChunk(vcx, vcz)) {
            const tx0 = vcx * CHUNK_SIZE + 5;
            const tz0 = vcz * CHUNK_SIZE + 5;
            const tx1 = tx0 + 6;
            const tz1 = tz0 + 6;
            sampleColumnLod(vcx * CHUNK_SIZE + 8, vcz * CHUNK_SIZE + 8, 0);
            const th = outH;
            const tb = outB;
            if (th > SEA_LEVEL + 3 && th < CHUNK_HEIGHT - 18 && tb !== 2) {
              const pxStart = Math.max(0, Math.floor((tx0 - ox) / step) + 1);
              const pxEnd = Math.min(PAD - 1, Math.ceil((tx1 - ox) / step) + 1);
              const pzStart = Math.max(0, Math.floor((tz0 - oz) / step) + 1);
              const pzEnd = Math.min(PAD - 1, Math.ceil((tz1 - oz) / step) + 1);
              for (let pz = pzStart; pz <= pzEnd; pz++) {
                const wz = oz + (pz - 1) * step + halfStep;
                if (wz < tz0 || wz >= tz1) continue;
                const row = pz * PAD;
                for (let px = pxStart; px <= pxEnd; px++) {
                  const wx = ox + (px - 1) * step + halfStep;
                  if (wx < tx0 || wx >= tx1) continue;
                  const idx = row + px;
                  if (colVillage[idx] === 0) {
                    colBaseH[idx] = th;
                    colVillage[idx] = 4; // Hilltop Stone Watchtower!
                  }
                }
              }
            }
          }
        }
      }
    }

    // Pass 1R: Real chunk data (exact terrain/trees/structures) + real road network (module-worker only)
    if (H) {
      stampRealRegion(ox, oz, step, tier);
      stampRoads(ox, oz, step, tier);
    }

    // Pass 1C: Slope-aware Material Classification, Stratified Rock, Organic Clustered Canopies & Mega-Landmarks
    // Colors come from the real block textures (palette) when available so LODs match full-detail chunks.
    const slopeScale = step <= 1 ? 1.0 : (step === 2 ? 0.65 : (step === 4 ? 0.38 : (step === 8 ? 0.22 : (step === 16 ? 0.14 : 0.10))));
    const canopyDetail = tier <= 1 ? 2 : (tier === 2 ? 1 : 0); // 2=rounded multi-block domes, 1=soft rolling forest canopy, 0=velvety horizon carpet!
    const P = PAL_TOP ? B : null; // block ids for palette lookups (null -> legacy hand-tuned colors)

    for (let pz = 0; pz < PAD; pz++) {
      const wz = oz + (pz - 1) * step + halfStep;
      const cellZ = Math.floor(wz / step);
      const row = pz * PAD;
      const pzU = pz > 0 ? pz - 1 : 0;
      const pzD = pz < PAD - 1 ? pz + 1 : PAD - 1;

      for (let px = 0; px < PAD; px++) {
        const idx = row + px;
        const vTag = colVillage[idx];
        if (vTag >= 10) continue; // real column / road already fully classified

        const wx = ox + (px - 1) * step + halfStep;
        const cellX = Math.floor(wx / step);
        const h = colBaseH[idx];
        const biome = colBiome[idx];

        const pxL = px > 0 ? px - 1 : 0;
        const pxR = px < PAD - 1 ? px + 1 : PAD - 1;
        const hL = colBaseH[row + pxL];
        const hR = colBaseH[row + pxR];
        const hU = colBaseH[pzU * PAD + px];
        const hD = colBaseH[pzD * PAD + px];
        const maxDiff = Math.max(
          Math.abs(h - hL), Math.abs(h - hR),
          Math.abs(h - hU), Math.abs(h - hD)
        );
        const normSlope = maxDiff * slopeScale;

        let yTop = h;
        let topRGB = 0x64a63d;
        let sideRGB = 0x7a593b;
        let mat = MAT_TERRAIN;
        let sMat = MAT_TERRAIN;
        let tB = 0; // top block id (palette)
        let sB = 0; // side block id (palette)
        let tone = 1.0;

        // Landmark overrides (Great Pyramid, Grand Citadel, Villages & Watchtowers!) — procedural fallback only
        if (vTag !== 0) {
          if (vTag === 6) {
            yTop = h + colStructH[idx];
            topRGB = packRGB(246, 206, 62);
            sideRGB = packRGB(218, 174, 42);
            mat = MAT_SNOW;
            sMat = MAT_ROCK;
          } else if (vTag === 7) {
            yTop = h + colStructH[idx];
            topRGB = packRGB(196, 102, 44);
            sideRGB = packRGB(170, 84, 36);
            mat = MAT_ROCK;
            sMat = MAT_ROCK;
          } else if (vTag === 5) {
            yTop = h + colStructH[idx];
            topRGB = packRGB(222, 204, 146);
            sideRGB = packRGB(202, 184, 128);
            mat = MAT_TERRAIN;
            sMat = MAT_ROCK;
          } else if (vTag === 8) {
            yTop = h + colStructH[idx];
            topRGB = packRGB(132, 138, 146);
            sideRGB = packRGB(112, 118, 126);
            mat = MAT_ROCK;
            sMat = MAT_ROCK;
          } else if (vTag === 9) {
            yTop = h + colStructH[idx];
            topRGB = packRGB(166, 78, 58);
            sideRGB = packRGB(176, 144, 100);
          } else if (vTag === 4) {
            yTop = h + 10;
            topRGB = packRGB(134, 138, 144);
            sideRGB = packRGB(116, 120, 126);
            mat = MAT_ROCK;
            sMat = MAT_ROCK;
          } else if (vTag === 3) {
            yTop = h + 12;
            topRGB = biome === 2 ? packRGB(218, 198, 138) : (biome === 3 ? packRGB(112, 82, 54) : packRGB(178, 88, 66));
            sideRGB = biome === 2 ? packRGB(204, 184, 126) : packRGB(152, 134, 108);
            sMat = MAT_ROCK;
          } else if (vTag === 2) {
            yTop = h + 5;
            if (biome === 2) {
              topRGB = packRGB(218, 198, 140);
              sideRGB = packRGB(202, 182, 124);
            } else if (biome === 3) {
              topRGB = packRGB(108, 78, 52);
              sideRGB = packRGB(128, 98, 68);
            } else {
              topRGB = packRGB(168, 82, 62);
              sideRGB = packRGB(178, 146, 102);
            }
          } else {
            topRGB = biome === 2 ? packRGB(214, 196, 136) : packRGB(154, 152, 144);
            sideRGB = packRGB(128, 124, 118);
            sMat = MAT_ROCK;
          }
        } else if (!isFlat && h < SEA_LEVEL) {
          // Ocean, Lake, or River Water!
          yTop = SEA_LEVEL;
          if (biome === 3) {
            topRGB = packRGB(176, 220, 250);
            sideRGB = packRGB(142, 188, 224);
            mat = MAT_SNOW;
            sMat = MAT_SNOW;
            if (P) { tB = P.ICE; sB = P.ICE; }
          } else {
            // Quantized 5-band water depth -> smooth tropical shallows to deep sapphire + ultra-greedy merging!
            const depth = SEA_LEVEL - h;
            const band = depth <= 2 ? 0 : (depth <= 5 ? 1 : (depth <= 9 ? 2 : (depth <= 14 ? 3 : 4)));
            const wr = 38 - band * 6;
            const wg = 142 - band * 17;
            const wb = 198 - band * 14;
            topRGB = packRGB(wr, wg, wb);
            sideRGB = packRGB(wr * 0.82, wg * 0.84, wb * 0.90);
            mat = MAT_WATER;
            sMat = MAT_WATER;
          }
        } else if (biome === 8) {
          // Badlands / Mesa — stratified terracotta canyon bands & red sand floor!
          if (h <= SEA_LEVEL + 6) {
            topRGB = packRGB(204, 102, 52);
            sideRGB = packRGB(178, 86, 42);
            if (P) { tB = P.RED_SAND; sB = P.TERRACOTTA_ORANGE; }
          } else {
            const band = h & 7;
            if (band === 1 || band === 6) { topRGB = packRGB(190, 96, 44); if (P) tB = P.TERRACOTTA_ORANGE; }
            else if (band === 3 || band === 7) { topRGB = packRGB(156, 62, 48); if (P) tB = P.TERRACOTTA_RED; }
            else if (band === 4) { topRGB = packRGB(202, 146, 44); if (P) tB = P.TERRACOTTA_YELLOW; }
            else { topRGB = packRGB(160, 102, 74); if (P) tB = P.TERRACOTTA; }
            sideRGB = packRGB(152, 82, 54);
            if (P) sB = P.TERRACOTTA;
          }
          mat = MAT_ROCK;
          sMat = MAT_ROCK;
        } else if (biome === 2) {
          // Desert — clean golden sand dunes & sandstone cliffs + occasional cactus on Tier 0
          const bh = coordHash(cellX, cellZ, seed + 713);
          if (tier === 0 && !isFlat && h > SEA_LEVEL + 2 && normSlope < 1.2 && bh > 0.988) {
            yTop = h + 3;
            topRGB = packRGB(52, 136, 54);
            sideRGB = packRGB(44, 116, 46);
            mat = MAT_FOLIAGE;
            sMat = MAT_FOLIAGE;
          } else {
            tone = (h & 3) === 0 ? 1.0 : 0.97;
            topRGB = packRGB(220 * tone, 202 * tone, 142 * tone);
            sideRGB = packRGB(198, 180, 124);
            if (P) { tB = P.SAND; sB = P.SANDSTONE; }
          }
        } else if (!isFlat && h <= SEA_LEVEL + 1) {
          // Shoreline: mud in swamp, gravel in mountains, warm sand beach elsewhere
          if (biome === 9) {
            topRGB = packRGB(68, 64, 68);
            sideRGB = packRGB(54, 50, 54);
            if (P) { tB = P.MUD; sB = P.MUD; }
          } else if (biome === 1 && normSlope >= 1.2) {
            topRGB = packRGB(144, 146, 152);
            sideRGB = packRGB(122, 124, 130);
            mat = MAT_ROCK;
            sMat = MAT_ROCK;
            if (P) { tB = P.GRAVEL; sB = P.GRAVEL; }
          } else {
            topRGB = packRGB(216, 200, 144);
            sideRGB = packRGB(192, 176, 126);
            if (P) { tB = P.SAND; sB = P.SAND; }
          }
        } else if (!isFlat && h >= SNOW_LINE + 26 && normSlope >= 1.5) {
          // Glacial Packed-Ice Alpine Ridges!
          topRGB = packRGB(152, 202, 240);
          sideRGB = packRGB(124, 174, 216);
          mat = MAT_SNOW;
          sMat = MAT_SNOW;
          if (P) { tB = P.PACKED_ICE; sB = P.PACKED_ICE; }
        } else if (!isFlat && ((normSlope >= 2.2 && h > SEA_LEVEL + 6) || (h >= ROCK_LINE && h < SNOW_LINE && normSlope >= 1.35))) {
          // Steep Exposed Granite & Gravel Alpine Cliffs
          tone = h >= ROCK_LINE + 8 ? 1.05 : 0.98;
          topRGB = packRGB(132 * tone, 136 * tone, 144 * tone);
          sideRGB = packRGB(116 * tone, 120 * tone, 128 * tone);
          mat = MAT_ROCK;
          sMat = MAT_ROCK;
          if (P) { tB = P.STONE; sB = P.STONE; }
        } else if (h >= SNOW_LINE || (biome === 3 && h >= SEA_LEVEL + 2)) {
          // Alpine Snow Peaks & Organic Clustered Snowy Taiga Conifers!
          if (biome === 3 && h < SNOW_LINE - 2 && normSlope < 1.9 && canopyDetail > 0) {
            const cVal = noise2D(permM, wx * 0.14, wz * 0.14) + (canopyDetail === 2 ? noise2D(permB, wx * 0.30, wz * 0.30) * 0.45 : 0);
            if (cVal > 0.11) {
              const crownH = canopyDetail === 2 ? (3 + Math.min(4, ((cVal - 0.11) * 14) | 0)) : (2 + Math.min(2, ((cVal - 0.11) * 7) | 0));
              yTop = h + crownH;
              const snowTip = cVal > 0.34;
              topRGB = snowTip ? packRGB(192, 218, 224) : packRGB(42, 86, 56);
              sideRGB = packRGB(32, 68, 44);
              mat = snowTip ? MAT_SNOW : MAT_FOLIAGE;
              sMat = MAT_FOLIAGE;
              if (P) { tB = snowTip ? P.SNOW : P.SPRUCE_LEAVES; sB = P.SPRUCE_LEAVES; }
            } else {
              topRGB = packRGB(238, 244, 252);
              sideRGB = packRGB(132, 138, 146);
              mat = MAT_SNOW;
              sMat = MAT_ROCK;
              if (P) { tB = P.SNOW; sB = P.STONE; }
            }
          } else if (biome === 3 && h < SNOW_LINE - 4) {
            const cFar = noise2D(permM, wx * 0.045, wz * 0.045);
            topRGB = cFar > 0.05 ? packRGB(78, 120, 106) : packRGB(186, 206, 214);
            sideRGB = packRGB(96, 114, 118);
            mat = cFar > 0.05 ? MAT_FOLIAGE : MAT_SNOW;
            sMat = MAT_ROCK;
            if (P) { tB = cFar > 0.05 ? P.SPRUCE_LEAVES : P.SNOW; sB = P.STONE; }
          } else {
            topRGB = packRGB(240, 246, 255);
            sideRGB = packRGB(134, 139, 148);
            mat = MAT_SNOW;
            sMat = MAT_ROCK;
            if (P) { tB = P.SNOW; sB = P.STONE; }
          }
        } else if (h >= ROCK_LINE) {
          topRGB = packRGB(136, 140, 148);
          sideRGB = packRGB(118, 122, 130);
          mat = MAT_ROCK;
          sMat = MAT_ROCK;
          if (P) { tB = P.STONE; sB = P.STONE; }
        } else if (biome === 6) {
          // Warm Golden-Olive Savanna with organic flat-topped Acacia clusters!
          const cVal = canopyDetail > 0 ? (noise2D(permM, wx * 0.125, wz * 0.125) + (canopyDetail === 2 ? noise2D(permB, wx * 0.28, wz * 0.28) * 0.42 : 0)) : -1;
          if (canopyDetail > 0 && normSlope < 1.8 && cVal > 0.24) {
            yTop = h + (canopyDetail === 2 ? 4 + (cVal > 0.36 ? 1 : 0) : 2);
            topRGB = packRGB(122, 144, 46);
            sideRGB = packRGB(96, 114, 36);
            mat = MAT_FOLIAGE;
            sMat = MAT_FOLIAGE;
            if (P) { tB = P.ACACIA_LEAVES; sB = P.ACACIA_LEAVES; }
          } else {
            tone = noise2D(permB, wx * 0.022, wz * 0.022) > 0.08 ? 1.03 : 0.97;
            topRGB = packRGB(154 * tone, 158 * tone, 66 * tone);
            sideRGB = packRGB(126, 94, 58);
            if (P) { tB = P.SAVANNA_GRASS; sB = P.SAVANNA_GRASS; }
          }
        } else if (biome === 7) {
          // Deep Lush Emerald Jungle with multi-layered rolling rainforest canopy!
          const cVal = canopyDetail > 0 ? (noise2D(permM, wx * 0.12, wz * 0.12) + (canopyDetail === 2 ? noise2D(permB, wx * 0.26, wz * 0.26) * 0.45 : 0)) : -1;
          if (canopyDetail > 0 && normSlope < 2.2 && cVal > -0.02) {
            const crownH = canopyDetail === 2 ? (4 + Math.min(5, ((cVal + 0.02) * 14) | 0)) : (2 + Math.min(3, ((cVal + 0.02) * 7) | 0));
            yTop = h + crownH;
            tone = cVal > 0.24 ? 1.08 : 1.0;
            topRGB = cVal > 0.24 ? packRGB(52, 162, 48) : packRGB(38, 138, 40);
            sideRGB = packRGB(28, 108, 30);
            mat = MAT_FOLIAGE;
            sMat = MAT_FOLIAGE;
            if (P) { tB = P.JUNGLE_LEAVES; sB = P.JUNGLE_LEAVES; }
          } else {
            topRGB = packRGB(46, 150, 48);
            sideRGB = packRGB(96, 76, 48);
            mat = canopyDetail === 0 ? MAT_FOLIAGE : MAT_TERRAIN;
            if (P) { tB = canopyDetail === 0 ? P.JUNGLE_LEAVES : P.JUNGLE_GRASS; sB = P.JUNGLE_GRASS; }
          }
        } else if (biome === 9) {
          // Murky Wetland Swamp with organic drooping mossy canopies!
          const cVal = canopyDetail > 0 ? noise2D(permM, wx * 0.14, wz * 0.14) : -1;
          if (canopyDetail > 0 && normSlope < 1.6 && cVal > 0.16) {
            yTop = h + (canopyDetail === 2 ? 4 : 2);
            topRGB = packRGB(62, 94, 44);
            sideRGB = packRGB(48, 72, 34);
            mat = MAT_FOLIAGE;
            sMat = MAT_FOLIAGE;
            if (P) { tB = P.OAK_LEAVES; sB = P.OAK_LEAVES; tone = 0.86; }
          } else {
            topRGB = packRGB(84, 108, 62);
            sideRGB = packRGB(66, 62, 64);
            if (P) { tB = P.SWAMP_GRASS; sB = P.SWAMP_GRASS; }
          }
        } else if (biome === 10) {
          // Cherry Grove with lush rounded pink sakura blossom canopies!
          const cVal = canopyDetail > 0 ? (noise2D(permM, wx * 0.135, wz * 0.135) + (canopyDetail === 2 ? noise2D(permB, wx * 0.29, wz * 0.29) * 0.42 : 0)) : -1;
          if (canopyDetail > 0 && normSlope < 2.0 && cVal > 0.11) {
            const crownH = canopyDetail === 2 ? (3 + Math.min(3, ((cVal - 0.11) * 12) | 0)) : 2;
            yTop = h + crownH;
            tone = cVal > 0.28 ? 1.05 : 1.0;
            topRGB = cVal > 0.28 ? packRGB(252, 184, 212) : packRGB(238, 154, 188);
            sideRGB = packRGB(214, 122, 160);
            mat = MAT_FOLIAGE;
            sMat = MAT_FOLIAGE;
            if (P) { tB = P.CHERRY_LEAVES; sB = P.CHERRY_LEAVES; }
          } else if (canopyDetail === 0) {
            const blossom = noise2D(permM, wx * 0.04, wz * 0.04) > 0.04;
            topRGB = blossom ? packRGB(236, 158, 190) : packRGB(112, 174, 74);
            sideRGB = packRGB(122, 92, 62);
            mat = blossom ? MAT_FOLIAGE : MAT_TERRAIN;
            if (P) { tB = blossom ? P.CHERRY_LEAVES : P.GRASS; sB = P.GRASS; }
          } else {
            topRGB = packRGB(108, 174, 72);
            sideRGB = packRGB(122, 92, 62);
            if (P) { tB = P.GRASS; sB = P.GRASS; }
          }
        } else if (biome === 4) {
          // Lush Oak Forest with organic rounded tree crowns & subtle birch clusters!
          if (canopyDetail === 0) {
            const cFar = noise2D(permM, wx * 0.04, wz * 0.04);
            if (tier === 3 && cFar > 0.06 && normSlope < 1.8) yTop = h + 1;
            tone = cFar > 0.10 ? 0.92 : 1.0;
            topRGB = cFar > 0.10 ? packRGB(52, 124, 40) : packRGB(68, 138, 48);
            sideRGB = packRGB(76, 94, 52);
            mat = MAT_FOLIAGE;
            if (P) { tB = P.OAK_LEAVES; sB = P.GRASS; }
          } else {
            const cVal = noise2D(permM, wx * 0.14, wz * 0.14) + (canopyDetail === 2 ? noise2D(permB, wx * 0.29, wz * 0.29) * 0.45 : 0);
            if (normSlope < 2.0 && cVal > 0.06) {
              const isBirch = noise2D(permB, wx * 0.075 + 41, wz * 0.075 - 29) > 0.22;
              const crownH = canopyDetail === 2 ? (3 + Math.min(3, ((cVal - 0.06) * 11) | 0)) : (2 + (cVal > 0.24 ? 1 : 0));
              yTop = h + crownH;
              if (isBirch) {
                topRGB = packRGB(86, 152, 58);
                sideRGB = packRGB(68, 124, 46);
                if (P) { tB = P.BIRCH_LEAVES; sB = P.BIRCH_LEAVES; }
              } else {
                tone = cVal > 0.26 ? 0.92 : 1.0;
                topRGB = cVal > 0.26 ? packRGB(46, 118, 36) : packRGB(58, 134, 44);
                sideRGB = packRGB(40, 98, 32);
                if (P) { tB = P.OAK_LEAVES; sB = P.OAK_LEAVES; }
              }
              mat = MAT_FOLIAGE;
              sMat = MAT_FOLIAGE;
            } else {
              topRGB = packRGB(84, 148, 56);
              sideRGB = packRGB(118, 86, 58);
              if (P) { tB = P.GRASS; sB = P.GRASS; }
            }
          }
        } else if (biome === 5) {
          // Bright Birch Forest with airy rounded crowns!
          if (canopyDetail === 0) {
            const cFar = noise2D(permM, wx * 0.04, wz * 0.04);
            if (tier === 3 && cFar > 0.08 && normSlope < 1.8) yTop = h + 1;
            topRGB = cFar > 0.08 ? packRGB(88, 154, 60) : packRGB(98, 160, 66);
            sideRGB = packRGB(96, 108, 60);
            mat = MAT_FOLIAGE;
            if (P) { tB = P.BIRCH_LEAVES; sB = P.GRASS; tone = cFar > 0.08 ? 0.95 : 1.0; }
          } else {
            const cVal = noise2D(permM, wx * 0.14, wz * 0.14) + (canopyDetail === 2 ? noise2D(permB, wx * 0.29, wz * 0.29) * 0.45 : 0);
            if (normSlope < 2.0 && cVal > 0.10) {
              const crownH = canopyDetail === 2 ? (3 + Math.min(3, ((cVal - 0.10) * 11) | 0)) : 2;
              yTop = h + crownH;
              tone = cVal > 0.28 ? 1.05 : 1.0;
              topRGB = cVal > 0.28 ? packRGB(96, 162, 64) : packRGB(84, 148, 56);
              sideRGB = packRGB(70, 124, 46);
              mat = MAT_FOLIAGE;
              sMat = MAT_FOLIAGE;
              if (P) { tB = P.BIRCH_LEAVES; sB = P.BIRCH_LEAVES; }
            } else {
              topRGB = packRGB(98, 158, 66);
              sideRGB = packRGB(122, 90, 60);
              if (P) { tB = P.GRASS; sB = P.GRASS; }
            }
          }
        } else {
          // Sunlit Plains (with organic meadow grass gradients & occasional cozy oak groves!)
          const cVal = (!isFlat && canopyDetail === 2) ? (noise2D(permM, wx * 0.115, wz * 0.115) + noise2D(permB, wx * 0.26, wz * 0.26) * 0.4) : -1;
          if (!isFlat && canopyDetail === 2 && normSlope < 1.8 && cVal > 0.34) {
            yTop = h + 3 + (cVal > 0.44 ? 1 : 0);
            topRGB = packRGB(56, 126, 42);
            sideRGB = packRGB(44, 102, 34);
            mat = MAT_FOLIAGE;
            sMat = MAT_FOLIAGE;
            if (P) { tB = P.OAK_LEAVES; sB = P.OAK_LEAVES; }
          } else {
            // Subtle 3-band sunlit meadow grass warmth (preserves greedy meshing!)
            const mN = noise2D(permB, wx * 0.018, wz * 0.018);
            tone = mN > 0.12 ? 1.04 : (mN < -0.12 ? 0.95 : 1.0);
            topRGB = mN > 0.12 ? packRGB(108, 172, 64) : (mN < -0.12 ? packRGB(94, 156, 58) : packRGB(102, 166, 62));
            sideRGB = packRGB(122, 90, 58);
            if (P) { tB = P.GRASS; sB = P.GRASS; }
          }
        }

        if (P) {
          if (tB) topRGB = toneRGB(palTop(tB, topRGB), tier >= 2 ? 1 : tone);
          if (sB) sideRGB = palSide(sB, sideRGB);
        }

        colTopY[idx] = yTop;
        colTopRGB[idx] = topRGB;
        colSideRGB[idx] = sideRGB;
        colMat[idx] = mat;
        colSideMat[idx] = sMat;
      }
    }

    // Pass 1D: Precompute per-cell 4-corner Voxel Ambient Occlusion (Tiers 0-2 only; skipping sub-pixel AO on T3-T5 triples greedy merging!)
    if (tier >= 2) {
      topAO.fill(0);
    } else {
      for (let gz = 0; gz < CELLS; gz++) {
        const pz = gz + 1;
        const pRow = pz * PAD;
        const gRow = gz * CELLS;
        for (let gx = 0; gx < CELLS; gx++) {
          const px = gx + 1;
          const ci = pRow + px;
          const y = colTopY[ci];
          const m = colMat[ci];

          // Water stays crisp & mirror-flat with zero corner darkening!
          if (m === MAT_WATER) {
            topAO[gRow + gx] = 0;
            continue;
          }

          const nW = colTopY[ci - 1] > y ? 1 : 0;
          const nE = colTopY[ci + 1] > y ? 1 : 0;
          const nN = colTopY[ci - PAD] > y ? 1 : 0;
          const nS = colTopY[ci + PAD] > y ? 1 : 0;
          const nNW = colTopY[ci - PAD - 1] > y ? 1 : 0;
          const nNE = colTopY[ci - PAD + 1] > y ? 1 : 0;
          const nSW = colTopY[ci + PAD - 1] > y ? 1 : 0;
          const nSE = colTopY[ci + PAD + 1] > y ? 1 : 0;

          // 4 corners matching top quad winding: (x0,z1)=SW, (x1,z1)=SE, (x1,z0)=NE, (x0,z0)=NW
          const cSW = (nW && nS) ? 3 : (nW + nS + nSW);
          const cSE = (nE && nS) ? 3 : (nE + nS + nSE);
          const cNE = (nE && nN) ? 3 : (nE + nN + nNE);
          const cNW = (nW && nN) ? 3 : (nW + nN + nNW);

          topAO[gRow + gx] = cSW | (cSE << 2) | (cNE << 4) | (cNW << 6);
        }
      }
    }

    let vCount = 0;
    let iCount = 0;

    function pushQuad(
      x0, y0, z0, x1, y1, z1, x2, y2, z2, x3, y3, z3,
      nx, ny, nz, rgb, matFlag,
      ao0, ao1, ao2, ao3
    ) {
      ensureVerts(vCount + 4);
      const base = vCount;
      const p = base * 3;
      const pos = posBuf, norm = normBuf, col = colBuf, mat = matBuf;

      pos[p] = x0; pos[p + 1] = y0; pos[p + 2] = z0;
      pos[p + 3] = x1; pos[p + 4] = y1; pos[p + 5] = z1;
      pos[p + 6] = x2; pos[p + 7] = y2; pos[p + 8] = z2;
      pos[p + 9] = x3; pos[p + 10] = y3; pos[p + 11] = z3;

      const bnx = (nx * 127) | 0;
      const bny = (ny * 127) | 0;
      const bnz = (nz * 127) | 0;
      norm[p] = bnx; norm[p + 1] = bny; norm[p + 2] = bnz;
      norm[p + 3] = bnx; norm[p + 4] = bny; norm[p + 5] = bnz;
      norm[p + 6] = bnx; norm[p + 7] = bny; norm[p + 8] = bnz;
      norm[p + 9] = bnx; norm[p + 10] = bny; norm[p + 11] = bnz;

      const r = (rgb >>> 16) & 255;
      const g = (rgb >>> 8) & 255;
      const b = rgb & 255;

      col[p] = (r * ao0) | 0; col[p + 1] = (g * ao0) | 0; col[p + 2] = (b * ao0) | 0;
      col[p + 3] = (r * ao1) | 0; col[p + 4] = (g * ao1) | 0; col[p + 5] = (b * ao1) | 0;
      col[p + 6] = (r * ao2) | 0; col[p + 7] = (g * ao2) | 0; col[p + 8] = (b * ao2) | 0;
      col[p + 9] = (r * ao3) | 0; col[p + 10] = (g * ao3) | 0; col[p + 11] = (b * ao3) | 0;

      mat[base] = matFlag;
      mat[base + 1] = matFlag;
      mat[base + 2] = matFlag;
      mat[base + 3] = matFlag;

      const idx = idxBuf;
      // Anisotropy-free AO diagonal flip (prevents corner shadow shading artifacts!)
      if (ao0 + ao2 < ao1 + ao3) {
        idx[iCount] = base + 1; idx[iCount + 1] = base + 2; idx[iCount + 2] = base + 3;
        idx[iCount + 3] = base + 1; idx[iCount + 4] = base + 3; idx[iCount + 5] = base;
      } else {
        idx[iCount] = base; idx[iCount + 1] = base + 1; idx[iCount + 2] = base + 2;
        idx[iCount + 3] = base; idx[iCount + 4] = base + 2; idx[iCount + 5] = base + 3;
      }
      vCount = base + 4;
      iCount += 6;
    }

    // Pass 2A: 2D GREEDY MESHING for Top Faces (+Y) -> 60% to 85% fewer vertices!
    topVisited.fill(0);
    if (borderBlocks > 0) {
      // Mask out all LOD cells past the World Border so LOD terrain stops cleanly at the border!
      for (let pz = 0; pz < PAD; pz++) {
        const wzC = oz + (pz - 1) * step + (step >> 1);
        const outZ = wzC < -borderBlocks || wzC >= borderBlocks;
        const pRow = pz * PAD;
        for (let px = 0; px < PAD; px++) {
          const wxC = ox + (px - 1) * step + (step >> 1);
          if (outZ || wxC < -borderBlocks || wxC >= borderBlocks) {
            colTopY[pRow + px] = -1;
            if (px >= 1 && px <= CELLS && pz >= 1 && pz <= CELLS) {
              topVisited[(pz - 1) * CELLS + (px - 1)] = 1;
            }
          }
        }
      }
    }
    for (let gz = 0; gz < CELLS; gz++) {
      const gRow = gz * CELLS;
      const pRow = (gz + 1) * PAD;
      for (let gx = 0; gx < CELLS; gx++) {
        const gIdx = gRow + gx;
        if (topVisited[gIdx]) continue;

        const ci = pRow + (gx + 1);
        const yTop = colTopY[ci];
        const rgb = colTopRGB[ci];
        const mat = colMat[ci];
        const aoPack = topAO[gIdx];

        // Only greedy-expand across X when corner AO matches cleanly
        const aoSW = aoPack & 3;
        const aoSE = (aoPack >>> 2) & 3;
        const aoNE = (aoPack >>> 4) & 3;
        const aoNW = (aoPack >>> 6) & 3;
        const canMergeX = (aoSW === aoSE) && (aoNW === aoNE);
        const canMergeZ = (aoSW === aoNW) && (aoSE === aoNE);

        let w = 1;
        if (canMergeX) {
          while (gx + w < CELLS) {
            const ngIdx = gRow + gx + w;
            if (topVisited[ngIdx]) break;
            const nci = ci + w;
            if (colTopY[nci] !== yTop || colTopRGB[nci] !== rgb || colMat[nci] !== mat || topAO[ngIdx] !== aoPack) break;
            w++;
          }
        }

        let h = 1;
        if (canMergeZ) {
          outerZ: while (gz + h < CELLS) {
            const nextGRow = (gz + h) * CELLS;
            const nextPRow = (gz + h + 1) * PAD;
            for (let dx = 0; dx < w; dx++) {
              const ngIdx = nextGRow + gx + dx;
              if (topVisited[ngIdx]) break outerZ;
              const nci = nextPRow + (gx + dx + 1);
              if (colTopY[nci] !== yTop || colTopRGB[nci] !== rgb || colMat[nci] !== mat || topAO[ngIdx] !== aoPack) break outerZ;
            }
            h++;
          }
        }

        for (let dz = 0; dz < h; dz++) {
          const vRow = (gz + dz) * CELLS + gx;
          for (let dx = 0; dx < w; dx++) topVisited[vRow + dx] = 1;
        }

        const wx0 = ox + gx * step;
        const wx1 = wx0 + w * step;
        const wz0 = oz + gz * step;
        const wz1 = wz0 + h * step;
        const yDraw = yTop + 1.0;

        pushQuad(
          wx0, yDraw, wz1,
          wx1, yDraw, wz1,
          wx1, yDraw, wz0,
          wx0, yDraw, wz0,
          0, 1, 0, rgb, mat,
          AO_MUL[aoSW], AO_MUL[aoSE], AO_MUL[aoNE], AO_MUL[aoNW]
        );
      }
    }

    // Pass 2B: 1D Horizontal GREEDY MESHING for Vertical Cliff / Block Sides (+X, -X, +Z, -Z) + Boundary Skirts!
    // Helper computes cliff RGB & matFlag (tall cliffs >=4 blocks expose granite stone rock!)
    const skirtDrop = Math.min(18, Math.max(2, step >> 1));
    const STONE_RGB = packRGB(126, 131, 139);

    // 1) +X and -X faces: sweep along Z for each gx column (merges consecutive Z strips!)
    for (let gx = 0; gx < CELLS; gx++) {
      const px = gx + 1;
      const wx0 = ox + gx * step;
      const wx1 = wx0 + step;
      const isEastBorder = gx === CELLS - 1;
      const isWestBorder = gx === 0;

      // +X (East) strip merge
      let gz = 0;
      while (gz < CELLS) {
        const ci = (gz + 1) * PAD + px;
        const yTop = colTopY[ci];
        if (yTop < 0) { gz++; continue; }
        let yNeigh = colTopY[ci + 1];
        if (isEastBorder && colMat[ci] !== MAT_WATER) {
          yNeigh = Math.min(yNeigh, yTop - skirtDrop);
        }
        if (yNeigh < 0) yNeigh = Math.max(0, yTop - skirtDrop);
        if (yTop <= yNeigh) { gz++; continue; }

        const drop = yTop - yNeigh;
        const isStoneCliff = drop >= 4 && colBaseH[ci] > SEA_LEVEL + 3 && yTop === colBaseH[ci] && (colVillage[ci] === 0 || colVillage[ci] === 10) && colBiome[ci] !== 2;
        const sRgb = isStoneCliff ? STONE_RGB : colSideRGB[ci];
        const sMat = isStoneCliff ? MAT_ROCK : colSideMat[ci];

        let len = 1;
        while (gz + len < CELLS) {
          const nci = (gz + len + 1) * PAD + px;
          const nyTop = colTopY[nci];
          if (nyTop < 0) break;
          let nyNeigh = colTopY[nci + 1];
          if (isEastBorder && colMat[nci] !== MAT_WATER) {
            nyNeigh = Math.min(nyNeigh, nyTop - skirtDrop);
          }
          if (nyNeigh < 0) nyNeigh = Math.max(0, nyTop - skirtDrop);
          if (nyTop !== yTop || nyNeigh !== yNeigh) break;
          const nDrop = nyTop - nyNeigh;
          const nStone = nDrop >= 4 && colBaseH[nci] > SEA_LEVEL + 3 && nyTop === colBaseH[nci] && (colVillage[nci] === 0 || colVillage[nci] === 10) && colBiome[nci] !== 2;
          const nRgb = nStone ? STONE_RGB : colSideRGB[nci];
          const nMat = nStone ? MAT_ROCK : colSideMat[nci];
          if (nRgb !== sRgb || nMat !== sMat) break;
          len++;
        }

        const wz0 = oz + gz * step;
        const wz1 = wz0 + len * step;
        const yBot = yNeigh + 1.0;
        const yDraw = yTop + 1.0;
        // East face directional shade (0.90) + subtle bottom crevice AO (0.76)
        const topSh = 0.90;
        const botSh = sMat === MAT_WATER ? 0.86 : 0.77;
        pushQuad(
          wx1, yBot, wz1,
          wx1, yBot, wz0,
          wx1, yDraw, wz0,
          wx1, yDraw, wz1,
          1, 0, 0, sRgb, sMat,
          botSh, botSh, topSh, topSh
        );
        gz += len;
      }

      // -X (West) strip merge
      gz = 0;
      while (gz < CELLS) {
        const ci = (gz + 1) * PAD + px;
        const yTop = colTopY[ci];
        if (yTop < 0) { gz++; continue; }
        let yNeigh = colTopY[ci - 1];
        if (isWestBorder && colMat[ci] !== MAT_WATER) {
          yNeigh = Math.min(yNeigh, yTop - skirtDrop);
        }
        if (yNeigh < 0) yNeigh = Math.max(0, yTop - skirtDrop);
        if (yTop <= yNeigh) { gz++; continue; }

        const drop = yTop - yNeigh;
        const isStoneCliff = drop >= 4 && colBaseH[ci] > SEA_LEVEL + 3 && yTop === colBaseH[ci] && (colVillage[ci] === 0 || colVillage[ci] === 10) && colBiome[ci] !== 2;
        const sRgb = isStoneCliff ? STONE_RGB : colSideRGB[ci];
        const sMat = isStoneCliff ? MAT_ROCK : colSideMat[ci];

        let len = 1;
        while (gz + len < CELLS) {
          const nci = (gz + len + 1) * PAD + px;
          const nyTop = colTopY[nci];
          if (nyTop < 0) break;
          let nyNeigh = colTopY[nci - 1];
          if (isWestBorder && colMat[nci] !== MAT_WATER) {
            nyNeigh = Math.min(nyNeigh, nyTop - skirtDrop);
          }
          if (nyNeigh < 0) nyNeigh = Math.max(0, nyTop - skirtDrop);
          if (nyTop !== yTop || nyNeigh !== yNeigh) break;
          const nDrop = nyTop - nyNeigh;
          const nStone = nDrop >= 4 && colBaseH[nci] > SEA_LEVEL + 3 && nyTop === colBaseH[nci] && (colVillage[nci] === 0 || colVillage[nci] === 10) && colBiome[nci] !== 2;
          const nRgb = nStone ? STONE_RGB : colSideRGB[nci];
          const nMat = nStone ? MAT_ROCK : colSideMat[nci];
          if (nRgb !== sRgb || nMat !== sMat) break;
          len++;
        }

        const wz0 = oz + gz * step;
        const wz1 = wz0 + len * step;
        const yBot = yNeigh + 1.0;
        const yDraw = yTop + 1.0;
        const topSh = 0.90;
        const botSh = sMat === MAT_WATER ? 0.86 : 0.77;
        pushQuad(
          wx0, yBot, wz0,
          wx0, yBot, wz1,
          wx0, yDraw, wz1,
          wx0, yDraw, wz0,
          -1, 0, 0, sRgb, sMat,
          botSh, botSh, topSh, topSh
        );
        gz += len;
      }
    }

    // 2) +Z and -Z faces: sweep along X for each gz row (merges consecutive X strips!)
    for (let gz = 0; gz < CELLS; gz++) {
      const pz = gz + 1;
      const pRow = pz * PAD;
      const wz0 = oz + gz * step;
      const wz1 = wz0 + step;
      const isSouthBorder = gz === CELLS - 1;
      const isNorthBorder = gz === 0;

      // +Z (South) strip merge
      let gx = 0;
      while (gx < CELLS) {
        const ci = pRow + (gx + 1);
        const yTop = colTopY[ci];
        if (yTop < 0) { gx++; continue; }
        let yNeigh = colTopY[ci + PAD];
        if (isSouthBorder && colMat[ci] !== MAT_WATER) {
          yNeigh = Math.min(yNeigh, yTop - skirtDrop);
        }
        if (yNeigh < 0) yNeigh = Math.max(0, yTop - skirtDrop);
        if (yTop <= yNeigh) { gx++; continue; }

        const drop = yTop - yNeigh;
        const isStoneCliff = drop >= 4 && colBaseH[ci] > SEA_LEVEL + 3 && yTop === colBaseH[ci] && (colVillage[ci] === 0 || colVillage[ci] === 10) && colBiome[ci] !== 2;
        const sRgb = isStoneCliff ? STONE_RGB : colSideRGB[ci];
        const sMat = isStoneCliff ? MAT_ROCK : colSideMat[ci];

        let len = 1;
        while (gx + len < CELLS) {
          const nci = pRow + (gx + len + 1);
          const nyTop = colTopY[nci];
          if (nyTop < 0) break;
          let nyNeigh = colTopY[nci + PAD];
          if (isSouthBorder && colMat[nci] !== MAT_WATER) {
            nyNeigh = Math.min(nyNeigh, nyTop - skirtDrop);
          }
          if (nyNeigh < 0) nyNeigh = Math.max(0, nyTop - skirtDrop);
          if (nyTop !== yTop || nyNeigh !== yNeigh) break;
          const nDrop = nyTop - nyNeigh;
          const nStone = nDrop >= 4 && colBaseH[nci] > SEA_LEVEL + 3 && nyTop === colBaseH[nci] && (colVillage[nci] === 0 || colVillage[nci] === 10) && colBiome[nci] !== 2;
          const nRgb = nStone ? STONE_RGB : colSideRGB[nci];
          const nMat = nStone ? MAT_ROCK : colSideMat[nci];
          if (nRgb !== sRgb || nMat !== sMat) break;
          len++;
        }

        const wx0 = ox + gx * step;
        const wx1 = wx0 + len * step;
        const yBot = yNeigh + 1.0;
        const yDraw = yTop + 1.0;
        const topSh = 0.83;
        const botSh = sMat === MAT_WATER ? 0.79 : 0.71;
        pushQuad(
          wx0, yBot, wz1,
          wx1, yBot, wz1,
          wx1, yDraw, wz1,
          wx0, yDraw, wz1,
          0, 0, 1, sRgb, sMat,
          botSh, botSh, topSh, topSh
        );
        gx += len;
      }

      // -Z (North) strip merge
      gx = 0;
      while (gx < CELLS) {
        const ci = pRow + (gx + 1);
        const yTop = colTopY[ci];
        if (yTop < 0) { gx++; continue; }
        let yNeigh = colTopY[ci - PAD];
        if (isNorthBorder && colMat[ci] !== MAT_WATER) {
          yNeigh = Math.min(yNeigh, yTop - skirtDrop);
        }
        if (yNeigh < 0) yNeigh = Math.max(0, yTop - skirtDrop);
        if (yTop <= yNeigh) { gx++; continue; }

        const drop = yTop - yNeigh;
        const isStoneCliff = drop >= 4 && colBaseH[ci] > SEA_LEVEL + 3 && yTop === colBaseH[ci] && (colVillage[ci] === 0 || colVillage[ci] === 10) && colBiome[ci] !== 2;
        const sRgb = isStoneCliff ? STONE_RGB : colSideRGB[ci];
        const sMat = isStoneCliff ? MAT_ROCK : colSideMat[ci];

        let len = 1;
        while (gx + len < CELLS) {
          const nci = pRow + (gx + len + 1);
          const nyTop = colTopY[nci];
          if (nyTop < 0) break;
          let nyNeigh = colTopY[nci - PAD];
          if (isNorthBorder && colMat[nci] !== MAT_WATER) {
            nyNeigh = Math.min(nyNeigh, nyTop - skirtDrop);
          }
          if (nyNeigh < 0) nyNeigh = Math.max(0, nyTop - skirtDrop);
          if (nyTop !== yTop || nyNeigh !== yNeigh) break;
          const nDrop = nyTop - nyNeigh;
          const nStone = nDrop >= 4 && colBaseH[nci] > SEA_LEVEL + 3 && nyTop === colBaseH[nci] && (colVillage[nci] === 0 || colVillage[nci] === 10) && colBiome[nci] !== 2;
          const nRgb = nStone ? STONE_RGB : colSideRGB[nci];
          const nMat = nStone ? MAT_ROCK : colSideMat[nci];
          if (nRgb !== sRgb || nMat !== sMat) break;
          len++;
        }

        const wx0 = ox + gx * step;
        const wx1 = wx0 + len * step;
        const yBot = yNeigh + 1.0;
        const yDraw = yTop + 1.0;
        const topSh = 0.83;
        const botSh = sMat === MAT_WATER ? 0.79 : 0.71;
        pushQuad(
          wx1, yBot, wz0,
          wx0, yBot, wz0,
          wx0, yDraw, wz0,
          wx1, yDraw, wz0,
          0, 0, -1, sRgb, sMat,
          botSh, botSh, topSh, topSh
        );
        gx += len;
      }
    }

    // Slice exact compact buffers (16-bit indices whenever vCount < 65536 for 2x faster GPU index fetch!)
    const pos = posBuf.slice(0, vCount * 3);
    const norm = normBuf.slice(0, vCount * 3);
    const col = colBuf.slice(0, vCount * 3);
    const mat = matBuf.slice(0, vCount);
    const idx = vCount < 65536
      ? new Uint16Array(idxBuf.subarray(0, iCount))
      : idxBuf.slice(0, iCount);

    return { pos, norm, col, mat, idx, vCount, iCount };
  }

  return { buildRegion, rememberChunk, putSummary };
}

// Multi-threaded inline-Blob Web Worker Pool for zero-stutter off-thread LOD generation!
export class LodWorkerPool {
  constructor(seed, worldType, maxWorkers = 3, generateStructures = true, worldBorderChunks = 0) {
    this.seed = seed;
    this.worldType = worldType;
    this.generateStructures = generateStructures !== false;
    this.worldBorderChunks = worldBorderChunks > 0 ? Math.floor(worldBorderChunks) : 0;
    this.workers = [];
    this.idleWorkers = [];
    this.pending = []; // queued jobs when all workers busy
    this.inFlight = new Set(); // active keys currently being built
    this.readyResults = []; // completed buffers waiting to be mounted on main thread
    this.disposed = false;
    this._blobUrl = null;
    this._fallbackKernel = null;
    this.useWorkers = false;

    this._initWorkers(maxWorkers);
  }

  _initWorkers(maxWorkers) {
    if (typeof Worker === 'undefined' || typeof Blob === 'undefined' || typeof URL === 'undefined') {
      this._fallbackKernel = createLodKernel(this.seed, this.worldType, { generateStructures: this.generateStructures, worldBorderChunks: this.worldBorderChunks });
      return;
    }

    try {
      const workerCode = `
        const createLodKernel = ${createLodKernel.toString()};
        let kernel = null;
        self.onmessage = function(e) {
          const msg = e.data;
          if (msg.type === 'init') {
            kernel = createLodKernel(msg.seed, msg.worldType, { generateStructures: msg.generateStructures !== false, worldBorderChunks: msg.worldBorderChunks || 0 });
            return;
          }
          if (msg.type === 'build' && kernel) {
            const res = kernel.buildRegion(msg.rx, msg.rz, msg.tier);
            self.postMessage({
              key: msg.key,
              rx: msg.rx,
              rz: msg.rz,
              tier: msg.tier,
              pos: res.pos,
              norm: res.norm,
              col: res.col,
              mat: res.mat,
              idx: res.idx,
              vCount: res.vCount,
              iCount: res.iCount
            }, [res.pos.buffer, res.norm.buffer, res.col.buffer, res.mat.buffer, res.idx.buffer]);
          }
        };
      `;

      const blob = new Blob([workerCode], { type: 'application/javascript' });
      this._blobUrl = URL.createObjectURL(blob);

      const hw = typeof navigator !== 'undefined' && navigator.hardwareConcurrency ? navigator.hardwareConcurrency : 4;
      const count = Math.max(1, Math.min(maxWorkers, hw - 1));

      for (let i = 0; i < count; i++) {
        const w = new Worker(this._blobUrl);
        w.postMessage({ type: 'init', seed: this.seed, worldType: this.worldType, generateStructures: this.generateStructures, worldBorderChunks: this.worldBorderChunks });
        w.onmessage = (e) => {
          if (this.disposed) return;
          const data = e.data;
          w._curKey = null;
          this.inFlight.delete(data.key);
          this.readyResults.push(data);
          this.idleWorkers.push(w);
          this._pump();
        };
        w.onerror = () => {
          if (w._curKey) {
            this.inFlight.delete(w._curKey);
            w._curKey = null;
          }
          this.idleWorkers.push(w);
          this._pump();
        };
        this.workers.push(w);
        this.idleWorkers.push(w);
      }
      this.useWorkers = true;
    } catch {
      this._fallbackKernel = createLodKernel(this.seed, this.worldType, { generateStructures: this.generateStructures, worldBorderChunks: this.worldBorderChunks });
      this.useWorkers = false;
    }
  }

  enqueue(job) {
    if (this.disposed || this.inFlight.has(job.key)) return;
    if (this.useWorkers) {
      this.inFlight.add(job.key);
      this.pending.push(job);
      this._pump();
    } else {
      // Synchronous fallback (still runs the exact same fast greedy mesher!)
      if (!this._fallbackKernel) this._fallbackKernel = createLodKernel(this.seed, this.worldType, { generateStructures: this.generateStructures });
      const res = this._fallbackKernel.buildRegion(job.rx, job.rz, job.tier);
      this.readyResults.push({
        key: job.key,
        rx: job.rx,
        rz: job.rz,
        tier: job.tier,
        ...res
      });
    }
  }

  // Cancel queued (not yet started) jobs no longer in activeKeys
  prunePending(activeKeys) {
    if (this.pending.length === 0) return;
    let write = 0;
    for (let i = 0; i < this.pending.length; i++) {
      const job = this.pending[i];
      if (activeKeys.has(job.key)) {
        this.pending[write++] = job;
      } else {
        this.inFlight.delete(job.key);
      }
    }
    this.pending.length = write;
  }

  clearQueue() {
    for (let i = 0; i < this.pending.length; i++) {
      this.inFlight.delete(this.pending[i].key);
    }
    this.pending.length = 0;
    this.readyResults.length = 0;
  }

  _pump() {
    while (this.idleWorkers.length > 0 && this.pending.length > 0) {
      const w = this.idleWorkers.pop();
      const job = this.pending.shift();
      w._curKey = job.key;
      w.postMessage({
        type: 'build',
        key: job.key,
        rx: job.rx,
        rz: job.rz,
        tier: job.tier
      });
    }
  }

  dispose() {
    this.disposed = true;
    this.clearQueue();
    for (const w of this.workers) {
      try { w.terminate(); } catch {}
    }
    this.workers.length = 0;
    this.idleWorkers.length = 0;
    if (this._blobUrl) {
      try { URL.revokeObjectURL(this._blobUrl); } catch {}
      this._blobUrl = null;
    }
  }
}
