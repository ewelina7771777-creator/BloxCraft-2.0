'use strict';

const CS = 16;          // розмір чанка по X і Z
const CH = 64;          // висота світу
const SEA = 22;         // рівень моря

const B = { AIR: 0, GRASS: 1, DIRT: 2, STONE: 3, SAND: 4, LOG: 5, LEAVES: 6, PLANKS: 7, COBBLE: 8, GLASS: 9, WATER: 10 };
// [верх, низ, бік] — номери плиток в атласі
const BLOCK_TILES = [null, [0, 2, 1], [2, 2, 2], [3, 3, 3], [4, 4, 4], [6, 6, 5], [7, 7, 7], [8, 8, 8], [9, 9, 9], [10, 10, 10], [11, 11, 11]];
const BLOCK_NAMES = ['Повітря', 'Трава', 'Земля', 'Камінь', 'Пісок', 'Колода', 'Листя', 'Дошки', 'Брук', 'Скло', 'Вода'];

const TRANSP = [true, false, false, false, false, false, true, false, false, true, true];
const FULL_OPAQUE = [false, true, true, true, true, true, false, true, true, false, false];
const AO_BRIGHT = [0.5, 0.68, 0.84, 1.0];

// c — кути грані проти годинникової стрілки (з боку спостерігача), t — яка плитка (0 верх, 1 низ, 2 бік)
const FACES = [
  { d: [1, 0, 0],  c: [[1, 0, 1], [1, 0, 0], [1, 1, 0], [1, 1, 1]], s: 0.8, t: 2, t1: 1, t2: 2 },
  { d: [-1, 0, 0], c: [[0, 0, 0], [0, 0, 1], [0, 1, 1], [0, 1, 0]], s: 0.8, t: 2, t1: 1, t2: 2 },
  { d: [0, 1, 0],  c: [[0, 1, 1], [1, 1, 1], [1, 1, 0], [0, 1, 0]], s: 1.0, t: 0, t1: 0, t2: 2 },
  { d: [0, -1, 0], c: [[0, 0, 0], [1, 0, 0], [1, 0, 1], [0, 0, 1]], s: 0.5, t: 1, t1: 0, t2: 2 },
  { d: [0, 0, 1],  c: [[0, 0, 1], [1, 0, 1], [1, 1, 1], [0, 1, 1]], s: 0.9, t: 2, t1: 0, t2: 1 },
  { d: [0, 0, -1], c: [[1, 0, 0], [0, 0, 0], [0, 1, 0], [1, 1, 0]], s: 0.9, t: 2, t1: 0, t2: 1 }
];

class Chunk {
  constructor(cx, cz) {
    this.cx = cx;
    this.cz = cz;
    this.blocks = new Uint8Array(CS * CS * CH);
    this.dirty = true;
    this.opq = null;   // GL-буфер непрозорих граней
    this.wat = null;   // GL-буфер води
  }
}

class World {
  constructor(seedStr) {
    this.seedStr = seedStr;
    this.seed = hashString(seedStr);
    this.chunks = new Map();
    this.edits = {};          // зміни гравця: "cx,cz" -> { індекс: блок }
  }

  static key(cx, cz) { return (cx + 30000) * 60001 + (cz + 30000); }
  getChunk(cx, cz) { return this.chunks.get(World.key(cx, cz)); }

  heightAt(x, z) {
    const n = fbm(x * 0.006, z * 0.006, this.seed, 5);
    let h = SEA + 6 + (n - 0.5) * 64;
    const m = fbm(x * 0.003 + 50, z * 0.003 - 50, this.seed + 99, 3);
    if (m > 0.58) h += (m - 0.58) * 90;
    return Math.max(2, Math.min(CH - 10, Math.floor(h)));
  }

  hasTree(x, z, h) {
    return h > SEA + 1 && h < CH - 16 && hash2(x, z, this.seed + 7) < 0.012;
  }

  generate(cx, cz) {
    const c = new Chunk(cx, cz);
    const b = c.blocks, S = CS * CS;
    const ox = cx * CS, oz = cz * CS;

    for (let lz = 0; lz < CS; lz++) {
      for (let lx = 0; lx < CS; lx++) {
        const h = this.heightAt(ox + lx, oz + lz);
        const beach = h <= SEA + 1;
        for (let y = 0; y <= h; y++) {
          let id;
          if (y === h) id = beach ? B.SAND : B.GRASS;
          else if (y >= h - 3) id = beach ? B.SAND : B.DIRT;
          else id = B.STONE;
          b[lx + lz * CS + y * S] = id;
        }
        for (let y = h + 1; y <= SEA; y++) b[lx + lz * CS + y * S] = B.WATER;
      }
    }

    const put = (x, y, z, id, onlyAir) => {
      const lx = x - ox, lz = z - oz;
      if (lx < 0 || lx >= CS || lz < 0 || lz >= CS || y < 0 || y >= CH) return;
      const i = lx + lz * CS + y * S;
      if (onlyAir && b[i] !== 0) return;
      b[i] = id;
    };

    // Дерева (дивимось трохи за межі чанка, щоб крони не обрізались)
    for (let tz = -2; tz < CS + 2; tz++) {
      for (let tx = -2; tx < CS + 2; tx++) {
        const wx = ox + tx, wz = oz + tz;
        const h = this.heightAt(wx, wz);
        if (!this.hasTree(wx, wz, h)) continue;
        const trunk = 4 + Math.floor(hash2(wx, wz, this.seed + 11) * 3);
        const top = h + trunk;
        for (let ly = top - 2; ly <= top + 1; ly++) {
          const r = ly >= top ? 1 : 2;
          for (let dz = -r; dz <= r; dz++) {
            for (let dx = -r; dx <= r; dx++) {
              if (r === 2 && Math.abs(dx) === 2 && Math.abs(dz) === 2) continue;
              put(wx + dx, ly, wz + dz, B.LEAVES, true);
            }
          }
        }
        for (let y = h + 1; y <= top; y++) put(wx, y, wz, B.LOG, false);
      }
    }

    const ed = this.edits[cx + ',' + cz];
    if (ed) for (const k in ed) b[+k] = ed[k];

    this.chunks.set(World.key(cx, cz), c);
    return c;
  }

  getBlock(x, y, z) {
    if (y < 0) return B.STONE;
    if (y >= CH) return B.AIR;
    const c = this.chunks.get(World.key(x >> 4, z >> 4));
    if (!c) return B.AIR;
    return c.blocks[(x & 15) + (z & 15) * CS + y * CS * CS];
  }

  // Повертає список чанків, які треба перемалювати
  setBlock(x, y, z, id) {
    if (y < 0 || y >= CH) return [];
    const cx = x >> 4, cz = z >> 4;
    const c = this.getChunk(cx, cz);
    if (!c) return [];
    const lx = x & 15, lz = z & 15;
    const idx = lx + lz * CS + y * CS * CS;
    c.blocks[idx] = id;
    const k = cx + ',' + cz;
    (this.edits[k] || (this.edits[k] = {}))[idx] = id;

    const list = [c];
    const add = (ax, az) => { const n = this.getChunk(ax, az); if (n) list.push(n); };
    if (lx === 0) add(cx - 1, cz);
    if (lx === CS - 1) add(cx + 1, cz);
    if (lz === 0) add(cx, cz - 1);
    if (lz === CS - 1) add(cx, cz + 1);
    return list;
  }

  // Будує масиви вершин: x,y,z,u,v,світло (6 чисел на вершину)
  buildMesh(chunk) {
    const op = [], wa = [];
    const blocks = chunk.blocks;
    const ox = chunk.cx * CS, oz = chunk.cz * CS;
    const self = this;
    const S = CS * CS;
    const EPS = 0.0008;

    function get(x, y, z) {
      if (y < 0) return B.STONE;
      if (y >= CH) return B.AIR;
      if (x >= 0 && x < CS && z >= 0 && z < CS) return blocks[x + z * CS + y * S];
      return self.getBlock(ox + x, y, oz + z);
    }

    for (let y = 0; y < CH; y++) {
      for (let z = 0; z < CS; z++) {
        for (let x = 0; x < CS; x++) {
          const id = blocks[x + z * CS + y * S];
          if (id === 0) continue;
          const isWater = id === B.WATER;
          const tiles = BLOCK_TILES[id];
          const out = isWater ? wa : op;
          const topH = isWater ? (get(x, y + 1, z) === B.WATER ? 1 : 0.88) : 1;

          for (let f = 0; f < 6; f++) {
            const F = FACES[f];
            const nx = x + F.d[0], ny = y + F.d[1], nz = z + F.d[2];
            const nid = get(nx, ny, nz);
            let draw;
            if (isWater) draw = nid === 0 || nid === B.GLASS || nid === B.LEAVES;
            else draw = nid === 0 || (TRANSP[nid] && nid !== id);
            if (!draw) continue;

            const tile = tiles[F.t];
            const col = tile % ATLAS_COLS, row = (tile / ATLAS_COLS) | 0;
            const u0 = col / ATLAS_COLS + EPS, u1 = (col + 1) / ATLAS_COLS - EPS;
            const v0 = row / ATLAS_COLS + EPS, v1 = (row + 1) / ATLAS_COLS - EPS;
            const U = [u0, u1, u1, u0], V = [v1, v1, v0, v0];

            const ao = [3, 3, 3, 3];
            if (FULL_OPAQUE[id]) {
              for (let k = 0; k < 4; k++) {
                const c = F.c[k];
                const s1 = c[F.t1] * 2 - 1, s2 = c[F.t2] * 2 - 1;
                const a = [nx, ny, nz], b = [nx, ny, nz], cc = [nx, ny, nz];
                a[F.t1] += s1;
                b[F.t2] += s2;
                cc[F.t1] += s1; cc[F.t2] += s2;
                const A = FULL_OPAQUE[get(a[0], a[1], a[2])] ? 1 : 0;
                const Bb = FULL_OPAQUE[get(b[0], b[1], b[2])] ? 1 : 0;
                const C = FULL_OPAQUE[get(cc[0], cc[1], cc[2])] ? 1 : 0;
                ao[k] = (A && Bb) ? 0 : 3 - (A + Bb + C);
              }
            }

            const order = (ao[0] + ao[2] > ao[1] + ao[3]) ? [0, 1, 2, 0, 2, 3] : [1, 2, 3, 1, 3, 0];
            for (let i = 0; i < 6; i++) {
              const k = order[i];
              const c = F.c[k];
              out.push(x + c[0], y + (c[1] ? topH : 0), z + c[2], U[k], V[k], F.s * AO_BRIGHT[ao[k]]);
            }
          }
        }
      }
    }
    return { opaque: op, water: wa };
  }
}

if (typeof module !== 'undefined') module.exports = { World, CS, CH, SEA, B };
