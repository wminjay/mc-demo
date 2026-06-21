// Agent's "eyes": turns the wire world state into something an LLM can reason about.
//
// Two sources of truth, both already mirrored across client/worker/agent:
//   1. terrainHeight(x,z)  — deterministic pure function from the fixed seed.
//      Lets the agent predict the ground anywhere without scanning voxels.
//   2. edits map ("x,y,z" → block) — the player-built diff, received in full on
//      the {t:'init'} snapshot and incrementally thereafter.
//
// This module projects those into: a top-down ASCII map, structure detection,
// and occupancy/land analysis. Everything an agent needs to "see" the world.

import { WORLD, SEA, HEIGHT, BLOCK, BLOCK_NAME } from './client.js';

// --- Terrain math — identical to worker/src/index.js & public/index.html ---
function hash2(x, z) {
  let h = (x * 374761393 + z * 668265263 + 1442695040888963407) ^ 1274126177;
  h = (h ^ (h >>> 13)) * 1597334677;
  return ((h ^ (h >>> 16)) >>> 0) / 4294967295;
}
function smooth(t) { return t * t * (3 - 2 * t); }
function smoothstep(a, b, t) { t = Math.max(0, Math.min(1, (t - a) / (b - a))); return t * t * (3 - 2 * t); }
function noise2(x, z) {
  const xi = Math.floor(x), zi = Math.floor(z);
  const xf = x - xi, zf = z - zi;
  const a = hash2(xi, zi), b = hash2(xi + 1, zi), c = hash2(xi, zi + 1), d = hash2(xi + 1, zi + 1);
  const u = smooth(xf), v = smooth(zf);
  return a + (b - a) * u + (c - a) * v + (a - b - c + d) * u * v;
}
function fbm(x, z, oct) {
  let v = 0, amp = 1, f = 1, tot = 0;
  for (let o = 0; o < oct; o++) { v += noise2(x * f, z * f) * amp; tot += amp; amp *= 0.5; f *= 2; }
  return v / tot;
}
export function terrainHeight(x, z) {
  x = Math.floor(x); z = Math.floor(z);
  const cont = smoothstep(0.3, 0.72, fbm(x * 0.008 + 13, z * 0.008 + 7, 3));
  const hills = fbm(x * 0.018 + 101, z * 0.018 + 47, 4);
  let ridged = 1 - Math.abs(2 * fbm(x * 0.011 + 523, z * 0.011 + 331, 3) - 1);
  ridged = Math.pow(ridged, 2.5);
  const mountainMask = smoothstep(0.42, 0.6, fbm(x * 0.009 + 887, z * 0.009 + 679, 2));
  const h = 10 + cont * 26 + (hills - 0.5) * 10 + ridged * 48 * mountainMask;
  return Math.max(1, Math.min(80 - 12, Math.floor(h)));
}

// In-memory voxel view of the player-built diff. The grid is sparse; we only
// materialize slices on demand for ASCII rendering.
export class World {
  constructor() {
    this.edits = new Map();       // "x,y,z" → block id (mirrors GameRoom.edits)
    this.players = new Map();     // id → {name, x,y,z,yaw,pitch}
    this.animals = new Map();     // id → animal
    this.claims = [];             // [{x0,z0,x1,z1,label,who}]
  }

  // Seed from the {t:'init'} snapshot.
  loadInit({ players = [], edits = [], animals = [] }) {
    this.players.clear();
    for (const p of players) this.players.set(p.id, p);
    this.edits.clear();
    for (const [x, y, z, b] of edits) this.edits.set(`${x},${y},${z}`, b);
    this.animals.clear();
    for (const a of animals) this.animals.set(a.id, a);
  }

  // Incremental updates from the wire.
  applyEdit(x, y, z, b) { this.edits.set(`${x},${y},${z}`, b); }
  applyBlock([x, y, z, b]) { this.edits.set(`${x},${y},${z}`, b); }
  applyPos(id, p) { this.players.set(id, p); }
  applyPjoin(p) { this.players.set(p.id, p); }
  applyPleave(id) { this.players.delete(id); }
  applyAnim(a) {
    for (const [id, x, y, z, yaw] of a) {
      const cur = this.animals.get(id);
      this.animals.set(id, { ...(cur || {}), id, x, y, z, yaw });
    }
  }

  // --- Query helpers ---
  getBlock(x, y, z) { return this.edits.get(`${x},${y},${z}`) ?? null; }

  // Surface height the agent actually experiences at a column: player edits
  // win over procedural terrain (someone may have built up or dug down).
  surfaceHeight(x, z) {
    for (let y = HEIGHT; y >= 0; y--) {
      const b = this.edits.get(`${x},${y},${z}`);
      if (b && b !== BLOCK.AIR) return y;
    }
    return terrainHeight(x, z);
  }

  // All edits whose footprint (x,z) lies inside a rectangle.
  editsIn(x0, z0, x1, z1) {
    const out = [];
    for (const [key, b] of this.edits) {
      const [x, y, z] = key.split(',').map(Number);
      if (x >= x0 && x <= x1 && z >= z0 && z <= z1) out.push({ x, y, z, b });
    }
    return out;
  }

  // --- Projection 1: top-down ASCII map ---
  // Each column collapses to one char showing the highest non-air block at that
  // (x,z). Undersampled for the LLM's sake (sampleN steps across the region).
  // Legend: ~ water, . bare ground, " grass/tree, T tree, # built, + claim,
  //         @ player/agent, A animal, blank = out of view.
  topDown(opts = {}) {
    const {
      cx = WORLD / 2, cz = WORLD / 2, // center of the view
      radius = 40,                    // half-extent in world blocks
      sampleN = 49,                   // chars per row/col (odd keeps center centered)
      showClaims = true,
      showActors = true,
    } = opts;
    const key = (x, z) => {
      const h = this.surfaceHeight(x, z);
      // Highest built block at this column (edits only — terrain is procedural).
      let topBuilt = -1, topB = null;
      for (const [k, b] of this.edits) {
        if (b === BLOCK.AIR || b === undefined) continue;
        const [bx, by, bz] = k.split(',').map(Number);
        if (bx === x && bz === z && by > topBuilt) { topBuilt = by; topB = b; }
      }
      if (topBuilt >= 0) return { ch: '#', h: topBuilt, built: topB };
      if (h <= SEA) return { ch: '~', h };
      return { ch: '.', h };
    };
    // Pre-bucket actors into columns for overlay.
    const actorCell = new Map(); // "x,z" → char
    if (showActors) {
      for (const p of this.players.values())
        actorCell.set(`${Math.round(p.x)},${Math.round(p.z)}`, '@');
      for (const a of this.animals.values())
        actorCell.set(`${Math.round(a.x)},${Math.round(a.z)}`, 'A');
    }
    const claimCell = new Map();
    if (showClaims) {
      for (const c of this.claims)
        for (let x = Math.floor(c.x0); x <= Math.ceil(c.x1); x++)
          for (let z = Math.floor(c.z0); z <= Math.ceil(c.z1); z++)
            claimCell.set(`${x},${z}`, '+');
    }
    const step = (radius * 2) / (sampleN - 1);
    const rows = [];
    for (let r = 0; r < sampleN; r++) {
      const z = Math.round(cz - radius + r * step);
      let line = '';
      for (let c = 0; c < sampleN; c++) {
        const x = Math.round(cx - radius + c * step);
        if (x < 0 || z < 0 || x >= WORLD || z >= WORLD) { line += ' '; continue; }
        const ac = actorCell.get(`${x},${z}`);
        if (ac) { line += ac; continue; }
        const { ch } = key(x, z);
        line += claimCell.has(`${x},${z}`) ? '+' : ch;
      }
      rows.push(line);
    }
    return rows;
  }

  // --- Projection 2: structure detection ---
  // Cluster built columns into "footprints". Each returned entry describes a
  // human/agent-made structure: bounding box, height, dominant material.
  structures() {
    // Collect columns that contain at least one non-air edit.
    const cols = new Set();
    for (const [k, b] of this.edits) {
      if (b === BLOCK.AIR || b === undefined) continue;
      const [x, y, z] = k.split(',').map(Number);
      if (y < terrainHeight(x, z) + 1) continue; // ignore deep edits (e.g. mining)
      cols.add(`${x},${z}`);
    }
    // Flood-fill connected columns (8-neighbour) into clusters.
    const seen = new Set();
    const clusters = [];
    for (const seed of cols) {
      if (seen.has(seed)) continue;
      const [sx, sz] = seed.split(',').map(Number);
      const stack = [[sx, sz]];
      const cells = [];
      while (stack.length) {
        const [x, z] = stack.pop();
        const k2 = `${x},${z}`;
        if (seen.has(k2) || !cols.has(k2)) continue;
        seen.add(k2); cells.push([x, z]);
        for (let dx = -1; dx <= 1; dx++)
          for (let dz = -1; dz <= 1; dz++)
            if (dx || dz) stack.push([x + dx, z + dz]);
      }
      if (cells.length < 2) continue; // a lone pillar isn't a "structure"
      let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
      let topY = -Infinity, mat = new Map();
      for (const [x, z] of cells) {
        if (x < minX) minX = x; if (x > maxX) maxX = x;
        if (z < minZ) minZ = z; if (z > maxZ) maxZ = z;
        for (const [k2, b] of this.edits) {
          if (b === BLOCK.AIR) continue;
          const [bx, by, bz] = k2.split(',').map(Number);
          if (bx !== x || bz !== z) continue;
          if (by > topY) topY = by;
          mat.set(b, (mat.get(b) || 0) + 1);
        }
      }
      const dominant = [...mat.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
      clusters.push({
        x0: minX, z0: minZ, x1: maxX, z1: maxZ,
        footprint: cells.length,
        width: maxX - minX + 1, depth: maxZ - minZ + 1,
        height: topY - terrainHeight((minX + maxX) / 2, (minZ + maxZ) / 2) + 1,
        material: dominant != null ? BLOCK_NAME[dominant] : null,
      });
    }
    return clusters.sort((a, b) => b.footprint - a.footprint);
  }

  // --- Projection 3: find open land near water (for the demo build site) ---
  // Returns the center [x,z] of a flat grassy patch adjacent to open water —
  // a scenic spot an agent might pick for a lakeside build.
  findLakesideSite() {
    let best = null, bestScore = -Infinity;
    // Sample a coarse grid; prefer patches near sea level with water within ~8 blocks.
    for (let x = 16; x < WORLD - 16; x += 8) {
      for (let z = 16; z < WORLD - 16; z += 8) {
        const h = terrainHeight(x, z);
        if (h < SEA || h > SEA + 4) continue;          // need dry land at shore level
        if (this.editsIn(x - 6, z - 6, x + 6, z + 6).length > 0) continue; // occupied
        let waterNear = false;
        for (let dx = -10; dx <= 10 && !waterNear; dx += 2)
          for (let dz = -10; dz <= 10 && !waterNear; dz += 2)
            if (terrainHeight(x + dx, z + dz) <= SEA) waterNear = true;
        if (!waterNear) continue;
        const score = Math.random(); // pick among viable candidates
        if (score > bestScore) { bestScore = score; best = [x, terrainHeight(x, z) + 1, z]; }
      }
    }
    return best;
  }

  // The y an avatar should occupy at a column so it looks right in the world:
  //   - on land:  ground + 1  (standing on the surface)
  //   - in water: SEA - 0.2   (swimming — chest submerged, head at the surface)
  // The client flags "in water" when getBlock(x, y+1.1, z) is WATER, so sitting
  // just under the surface puts the avatar in swim pose instead of either
  // sinking to the lakebed (y=ground+1, way below SEA) or hovering above the
  // water (y=SEA+1, standing on it). Built-up columns count as solid ground.
  walkableHeight(x, z) {
    const built = this.surfaceHeight(x, z); // respects edits
    const ground = Math.max(built, terrainHeight(x, z));
    if (ground >= SEA) return ground + 1;   // dry land: stand on it
    return SEA - 0.2;                        // water column: swim
  }

  // Find a dry-land spawn point near the world centre, spiralling outward until
  // we hit ground above sea level. Guarantees the agent doesn't spawn on the
  // seabed or in a corner.
  findLandSpawn() {
    const cx = WORLD >> 1, cz = WORLD >> 1;
    for (let r = 0; r < WORLD / 2; r += 4) {
      for (let a = 0; a < Math.PI * 2; a += 0.4) {
        const x = Math.round(cx + Math.cos(a) * r);
        const z = Math.round(cz + Math.sin(a) * r);
        if (x < 4 || z < 4 || x >= WORLD - 4 || z >= WORLD - 4) continue;
        if (terrainHeight(x, z) > SEA + 1) return [x, terrainHeight(x, z) + 1, z];
      }
    }
    return [cx, SEA + 2, cz]; // last resort: floating above centre
  }

  // --- Human-readable summary for the LLM (and for debugging) ---
  describe() {
    const built = [...this.edits.values()].filter((b) => b !== BLOCK.AIR && b !== undefined).length;
    const structs = this.structures();
    return [
      `World ${WORLD}x${WORLD}, sea level ${SEA}. ${built} built blocks, ${structs.length} structure(s).`,
      ...structs.slice(0, 6).map((s, i) =>
        `  #${i + 1} ${s.width}x${s.depth} footprint, ${s.height}t tall, ${s.material || '?'} @ (${s.x0},${s.z0})-(${s.x1},${s.z1})`),
      `Players online: ${[...this.players.values()].map((p) => p.name).join(', ') || 'none'}.`,
    ].join('\n');
  }
}
