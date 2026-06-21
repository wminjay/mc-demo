// Semantic build DSL: turns a high-level intent into a stream of block edits
// on the wire. The agent never emits raw `{t:'block'}` itself — it calls
// fill()/wall()/hollowBox()/blueprint(), and this module expands those into the
// primitive edits, paces them, and sends them via the Client.
//
// Why a DSL instead of letting the LLM place blocks one by one?
//   - A "house" is ~300 blocks; an LLM can't meaningfully enumerate each one.
//   - ASCII blueprints are far more expressive than coordinate lists.
//   - Pacing avoids flooding the server and gives humans time to watch the build.

import { BLOCK, BLOCK_NAME } from './client.js';

// Reverse map: lowercase block name → id, so an LLM can write glyphs like
// {"#": "stone", "L": "leaves"} without knowing numeric ids.
export const NAME_TO_BLOCK = Object.fromEntries(
  Object.entries(BLOCK).map(([n, id]) => [n.toLowerCase(), id]),
);

// Common aliases the LLM is likely to use, mapped to real block names. This is
// the "alias fallback" so the agent doesn't get silently dropped blocks when
// it writes "cobblestone" or "glass pane".
export const BLOCK_ALIASES = {
  cobblestone: 'cobble', mossy_cobble: 'cobble', mossycobble: 'cobble',
  smoothstone: 'smooth_stone', smooth: 'smooth_stone', polished_stone: 'smooth_stone',
  glass_pane: 'glass', glasspane: 'glass', window: 'glass',
  log: 'wood', oak: 'wood', oak_log: 'wood', planks: 'planks', plank: 'planks',
  brick_block: 'brick', bricks: 'brick',
  dirt_block: 'dirt', grass_block: 'grass',
  cobblestone_block: 'cobble',
  light: 'glowstone', lamp: 'glowstone', sea_lantern: 'glowstone',
  wool_white: 'wool', white_wool: 'wool', cloth: 'wool', carpet: 'wool',
  // aliases for things we don't have → nearest equivalent (creative fallback)
  concrete: 'wool', terracotta: 'brick', clay: 'smooth_stone',
  obsidian: 'stone', bedrock: 'stone', granite: 'stone', andesite: 'stone', diorite: 'stone',
  iron: 'smooth_stone', gold: 'glowstone', diamond: 'glowstone',
  netherrack: 'stone', sandstone: 'sand', gravel: 'dirt',
};

// Resolve a block from a name, id, or null. Returns null for unknown/air-ish.
export function resolveBlock(b) {
  if (b == null) return null;
  if (typeof b === 'number') return Number.isFinite(b) ? b : null;
  if (typeof b === 'string') {
    const s = b.trim().toLowerCase();
    if (s === '' || s === 'air' || s === 'none' || s === 'skip') return null;
    if (NAME_TO_BLOCK[s] != null) return NAME_TO_BLOCK[s];
    const alias = BLOCK_ALIASES[s];
    if (alias && NAME_TO_BLOCK[alias] != null) return NAME_TO_BLOCK[alias];
    const n = Number(s);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

// Symbol set used by blueprint(). Anything recognizable maps to a block id.
export const GLYPH = {
  '.': null,        // air / skip
  ' ': null,
  '#': BLOCK.STONE,
  '=': BLOCK.PLANKS,
  'W': BLOCK.WOOD,
  'L': BLOCK.LEAVES,
  'g': BLOCK.GLASS ?? BLOCK.PLANKS,
  'S': BLOCK.SAND,
  'D': BLOCK.DIRT,
  '~': BLOCK.WATER,
  'P': BLOCK.PINELEAF,
};

export class Builder {
  constructor(client, world) {
    this.client = client;
    this.world = world; // local mirror — kept in sync so the agent sees its own edits
    this.defaultDelayMs = 60; // pause between block edits — slow enough to watch
  }

  // Send one block edit and wait a tick. The server stores it and relays to all
  // *other* participants (the sender is excluded from the broadcast — see
  // worker/src/index.js broadcast()), so we also apply it to our local world
  // view directly. Without this, an agent would never "see" what it just built.
  async place(x, y, z, b, delayMs = this.defaultDelayMs) {
    this.client.send({ t: 'block', x: x | 0, y: y | 0, z: z | 0, b: b | 0 });
    this.world?.applyEdit(x | 0, y | 0, z | 0, b | 0);
    if (delayMs > 0) await sleep(delayMs);
  }

  // Solid rectangular prism.
  async fill(x0, y0, z0, x1, y1, z1, b, opts = {}) {
    const delay = opts.delayMs ?? this.defaultDelayMs;
    for (let y = Math.min(y0, y1); y <= Math.max(y0, y1); y++)
      for (let x = Math.min(x0, x1); x <= Math.max(x0, x1); x++)
        for (let z = Math.min(z0, z1); z <= Math.max(z0, z1); z++)
          await this.place(x, y, z, b, delay);
  }

  // Hollow box: floor + four walls. No roof (use fill or roof param). The
  // classic room/cabin shape.
  async hollowBox(x0, y0, z0, x1, y1, z1, wallB, { floor = true, roof = true, roofB } = {}) {
    const xs = Math.min(x0, x1), xe = Math.max(x0, x1);
    const ys = Math.min(y0, y1), ye = Math.max(y0, y1);
    const zs = Math.min(z0, z1), ze = Math.max(z0, z1);
    if (floor) await this.fill(xs, ys, zs, xe, ys, ze, wallB);
    // Walls along the two X-edges.
    await this.fill(xs, ys + 1, zs, xs, ye, zs, wallB);
    await this.fill(xe, ys + 1, ze, xe, ye, ze, wallB);
    // Walls along the two Z-edges.
    await this.fill(xs, ys + 1, zs, xs, ye, ze, wallB);
    await this.fill(xe, ys + 1, zs, xe, ye, ze, wallB);
    if (roof) await this.fill(xs, ye, zs, xe, ye, ze, roofB ?? wallB);
  }

  // Door-sized gap in a wall — carve a 1×2 opening (used for cabin doors).
  async door(x, z, yBase, height = 2) {
    for (let i = 0; i < height; i++) await this.place(x, yBase + 1 + i, z, BLOCK.AIR, 10);
  }

  // Single flat wall of given thickness along an axis-aligned line.
  async wall(x0, y0, z0, dx, dy, dz, b, opts = {}) {
    await this.fill(x0, y0, z0, x0 + dx - 1, y0 + dy - 1, z0 + dz - 1, b, opts);
  }

  // Sphere-ish blob: every block within `r` of center.
  async sphere(cx, cy, cz, r, b, opts = {}) {
    for (let y = -r; y <= r; y++)
      for (let x = -r; x <= r; x++)
        for (let z = -r; z <= r; z++)
          if (x * x + y * y + z * z <= r * r)
            await this.place(cx + x, cy + y, cz + z, b, opts.delayMs ?? this.defaultDelayMs);
  }

  // Clear a region to air (undo / dig).
  async clear(x0, y0, z0, x1, y1, z1, opts = {}) {
    await this.fill(x0, y0, z0, x1, y1, z1, BLOCK.AIR, opts);
  }

  // --- The killer primitive: ASCII blueprint → voxels ---
  // `lines` is an array of equal-length strings (a 2D pattern). We rasterize it
  // into a horizontal slab at y = originY: each glyph at (row r, col c) becomes
  // a block at (originX + c, originY, originZ + r). Glyphs map via GLYPH;
  // unknown chars are skipped. Good for floors, signs, murals.
  async blueprint(lines, originX, originY, originZ, opts = {}) {
    const delay = opts.delayMs ?? this.defaultDelayMs;
    for (let r = 0; r < lines.length; r++) {
      const line = lines[r];
      for (let c = 0; c < line.length; c++) {
        const b = GLYPH[line[c]];
        if (b == null) continue;
        await this.place(originX + c, originY, originZ + r, b, delay);
      }
    }
  }

  // --- Multi-layer 3D blueprint: the LLM's main creative primitive ---
  // `layers` is an array of equal-width strings; each entry is one Y level
  // stacked upward from originY. Within a layer, row r → +z and col c → +x.
  // `glyphs` maps each char to a block NAME (e.g. {"#":"stone","L":"leaves"}),
  // letting the LLM define its own palette per build. Unknown glyphs and
  // explicit air ("air"/"."/" ") are skipped (not cleared — clearing would
  // punch holes through terrain the agent didn't intend to touch).
  // Returns a small report for the reflection step: block count + bounds.
  async blueprint3D(layers, originX, originY, originZ, glyphs, opts = {}) {
    const delay = opts.delayMs ?? this.defaultDelayMs;
    const maxBlocks = opts.maxBlocks ?? 500; // cap to keep a single build bounded
    let placed = 0, skipped = 0;
    const badGlyphs = new Set(); // glyphs mapped to an INVALID block name (real errors)
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity, minZ = Infinity, maxZ = -Infinity;
    for (let y = 0; y < layers.length; y++) {
      const rows = layers[y];
      const rowArr = Array.isArray(rows) ? rows : String(rows).split('\n');
      for (let r = 0; r < rowArr.length; r++) {
        const line = rowArr[r];
        for (let c = 0; c < line.length; c++) {
          const ch = line[c];
          if (ch === undefined) continue;
          // Space, dot, OR any char not listed in glyphs = air (skip). This
          // matches how LLMs naturally draw blueprints — they sprinkle filler
          // chars for empty space without mapping each one. Only count it as a
          // real error when the glyph IS mapped but to a non-existent block.
          const spec = glyphs?.[ch];
          if (spec === undefined) continue; // unmapped char = air
          const b = resolveBlock(spec);
          if (b == null) { skipped++; badGlyphs.add(`${ch}=${spec}`); continue; }
          if (placed >= maxBlocks) {
            log(`blueprint3D: hit ${maxBlocks}-block cap, stopping`);
            return { placed, skipped, unknown: [...badGlyphs], bounds: { minX, maxX, minY, maxY, minZ, maxZ }, capped: true };
          }
          const bx = originX + c, by = originY + y, bz = originZ + r;
          if (bx < minX) minX = bx; if (bx > maxX) maxX = bx;
          if (by < minY) minY = by; if (by > maxY) maxY = by;
          if (bz < minZ) minZ = bz; if (bz > maxZ) maxZ = bz;
          await this.place(bx, by, bz, b, delay);
          placed++;
        }
      }
    }
    return { placed, skipped, unknown: [...badGlyphs], bounds: { minX, maxX, minY, maxY, minZ, maxZ }, capped: false };
  }

  // --- Preset: a small lakeside cabin ---
  // Compact, recognizable, and exercises fill/hollowBox/door. The demo goal:
  // prove an agent can plan and finish a coherent structure.
  async cabin(cx, gy, cz) {
    const W = 7, D = 7, H = 4;            // 7x7 footprint, 4 tall
    const x0 = cx - 3, z0 = cz - 3;
    log(`Cabin: foundation at ground ${gy}`);
    // Foundation pad one block into the ground for stability on slopes.
    await this.fill(x0, gy - 1, z0, x0 + W - 1, gy - 1, z0 + D - 1, BLOCK.STONE, { delayMs: 20 });
    // Walls + floor + roof, plank walls.
    await this.hollowBox(x0, gy, z0, x0 + W - 1, gy + H - 1, z0 + D - 1, BLOCK.PLANKS, { roofB: BLOCK.WOOD });
    // Door in the south wall (facing +Z), centered.
    await this.door(cx, z0 + D - 1, gy, 2);
    // Two windows (air gaps read as openings; glass not in this build set).
    await this.place(x0 + 1, gy + 1, z0 + D - 1, BLOCK.AIR, 5);
    await this.place(x0 + 1, gy + 2, z0 + D - 1, BLOCK.AIR, 5);
    await this.place(x0 + W - 2, gy + 1, z0 + D - 1, BLOCK.AIR, 5);
    await this.place(x0 + W - 2, gy + 2, z0 + D - 1, BLOCK.AIR, 5);
    // A little chimney block on the roof corner.
    await this.place(x0, gy + H, z0, BLOCK.STONE, 10);
    log('Cabin done.');
  }

  // --- Preset: a cluster of trees (landscaping) ---
  async grove(cx, gy, cz, count = 4) {
    for (let i = 0; i < count; i++) {
      const x = cx + Math.round((Math.random() - 0.5) * 8);
      const z = cz + Math.round((Math.random() - 0.5) * 8);
      const h = 3 + Math.floor(Math.random() * 2);
      for (let y = 0; y < h; y++) await this.place(x, gy + y, z, BLOCK.WOOD, 15);
      // Leaf canopy: 3x3 two layers, + a 5x5 bottom.
      await this.fill(x - 2, gy + h - 1, z - 2, x + 2, gy + h - 1, z + 2, BLOCK.LEAVES, { delayMs: 10 });
      await this.fill(x - 1, gy + h, z - 1, x + 1, gy + h + 1, z + 1, BLOCK.LEAVES, { delayMs: 10 });
    }
  }
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
function log(...a) { console.log('[builder]', ...a); }
