// Cloudflare Worker + Durable Object backend for the voxel multiplayer demo.
//
// One GameRoom Durable Object per room (default room: "main").
// Clients connect via WebSocket to /ws?room=<name> and exchange small JSON messages:
//
//   client -> server
//     { t:'join',  name, x,y,z,yaw,pitch }
//     { t:'pos',   x,y,z,yaw,pitch }
//     { t:'block', x,y,z,b }            // b = block id, 0 = air (break)
//     { t:'chat',  text }               // chat message (broadcast to room)
//
//   server -> client
//     { t:'init',  id, players:[{id,name,x,y,z,yaw,pitch}], edits:[[x,y,z,b],...] }
//     { t:'pjoin', id, name, x,y,z,yaw,pitch }
//     { t:'pleave', id }
//     { t:'pos',   id, x,y,z,yaw,pitch }
//     { t:'block', x,y,z,b }
//     { t:'chat',  id, name, text }
//
// The world itself is procedurally generated client-side from a fixed seed, so the
// room only has to store the diff (player block edits), which it persists in
// Durable Object storage — the world survives restarts and hibernation.

// --- Terrain math mirrored from the client (public/index.html) — keep in sync. ---
// The world is deterministic from these functions, so the server can run
// terrain-aware animal AI without ever storing the voxel grid.
const WORLD = 192, SEA = 18;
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
function terrainHeight(x, z) {
  x = Math.floor(x); z = Math.floor(z);
  const cont = smoothstep(0.3, 0.72, fbm(x * 0.008 + 13, z * 0.008 + 7, 3));
  const hills = fbm(x * 0.018 + 101, z * 0.018 + 47, 4);
  let ridged = 1 - Math.abs(2 * fbm(x * 0.011 + 523, z * 0.011 + 331, 3) - 1);
  ridged = Math.pow(ridged, 2.5);
  const mountainMask = smoothstep(0.42, 0.6, fbm(x * 0.009 + 887, z * 0.009 + 679, 2));
  const h = 10 + cont * 26 + (hills - 0.5) * 10 + ridged * 48 * mountainMask;
  return Math.max(1, Math.min(80 - 12, Math.floor(h)));
}

// --- Animals: herd spawning + wandering AI (mirrored on the client for offline play) ---
const ANIMAL_TYPES = ['sheep', 'cow', 'pig', 'chicken'];
const HERDS = 7;

function spawnAnimals() {
  const animals = new Map();
  let id = 0;
  for (let h = 0; h < HERDS; h++) {
    let cx, cz, ch, tries = 0;
    do {
      cx = 8 + Math.random() * (WORLD - 16);
      cz = 8 + Math.random() * (WORLD - 16);
      ch = terrainHeight(cx, cz);
    } while ((ch <= SEA + 1 || ch > 42) && ++tries < 200);
    if (tries >= 200) continue;
    const type = ANIMAL_TYPES[h % ANIMAL_TYPES.length];
    const count = 3 + Math.floor(Math.random() * 3);
    for (let i = 0; i < count; i++) {
      const x = cx + (Math.random() - 0.5) * 10;
      const z = cz + (Math.random() - 0.5) * 10;
      const g = terrainHeight(x, z);
      if (g <= SEA + 1 || g > 45) continue;
      const aid = 'a' + (++id);
      animals.set(aid, {
        id: aid, type, x, y: g + 1, z,
        yaw: Math.random() * Math.PI * 2, t: 0, walking: false,
      });
    }
  }
  return animals;
}

// One wander step. Returns true if the animal's broadcast state changed.
function stepAnimal(a, dt, groundAt) {
  a.t -= dt;
  let changed = false;
  if (a.t <= 0) {
    a.walking = Math.random() < 0.6;
    a.yaw = Math.random() * Math.PI * 2;
    a.t = 1 + Math.random() * 3;
    changed = true;
  }
  if (!a.walking) return changed;
  const speed = a.type === 'chicken' ? 0.8 : 0.6;
  const nx = a.x - Math.sin(a.yaw) * speed * dt;
  const nz = a.z - Math.cos(a.yaw) * speed * dt;
  if (nx < 2 || nz < 2 || nx > WORLD - 2 || nz > WORLD - 2) { a.yaw += Math.PI; return true; }
  const g = groundAt(nx, nz);
  if (g <= SEA || Math.abs(g + 1 - a.y) > 1.2) { // avoid water and steep drops
    a.yaw += Math.PI / 2 + Math.random() * Math.PI;
    return true;
  }
  a.x = nx; a.z = nz; a.y = g + 1;
  return true;
}

export class GameRoom {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.players = new Map(); // id -> { name, x, y, z, yaw, pitch }
    this.edits = new Map();   // "x,y,z" -> block id
    this.animals = null;      // id -> animal state; created on first join
    this.tickTimer = null;
    ctx.blockConcurrencyWhile(async () => {
      const stored = await ctx.storage.get('edits');
      if (stored) this.edits = new Map(Object.entries(stored));
      const animals = await ctx.storage.get('animals');
      if (animals) this.animals = new Map(animals.map((a) => [a.id, a]));
      // rebuild the player list after waking from hibernation
      for (const ws of ctx.getWebSockets()) {
        const a = ws.deserializeAttachment();
        if (a) this.players.set(a.id, { name: a.name, x: 0, y: 0, z: 0, yaw: 0, pitch: 0 });
      }
      if (this.ctx.getWebSockets().length > 0) this.startTick();
    });
  }

  ensureAnimals() {
    if (!this.animals) this.animals = spawnAnimals();
  }

  startTick() {
    this.ensureAnimals();
    if (this.tickTimer) return;
    this.tickTimer = setInterval(() => this.tick(), 200);
  }

  stopTick() {
    if (this.tickTimer) { clearInterval(this.tickTimer); this.tickTimer = null; }
    if (this.animals) this.ctx.storage.put('animals', [...this.animals.values()]);
  }

  tick() {
    if (!this.animals) return;
    const out = [];
    for (const a of this.animals.values()) {
      if (stepAnimal(a, 0.2, terrainHeight))
        out.push([a.id, +a.x.toFixed(2), +a.y.toFixed(2), +a.z.toFixed(2), +a.yaw.toFixed(2)]);
    }
    if (out.length) this.broadcast({ t: 'anim', a: out });
  }

  async fetch(request) {
    if (request.headers.get('Upgrade') !== 'websocket')
      return new Response('expected websocket', { status: 426 });
    const pair = new WebSocketPair();
    this.ctx.acceptWebSocket(pair[1]); // hibernation-friendly accept
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  webSocketMessage(ws, raw) {
    let m;
    try { m = JSON.parse(raw); } catch { return; }
    const att = ws.deserializeAttachment();

    if (m.t === 'join' && !att) {
      const id = crypto.randomUUID().replaceAll('-', '').slice(0, 8);
      const name = String(m.name || 'Player').slice(0, 16);
      const p = { name, x: +m.x || 0, y: +m.y || 0, z: +m.z || 0, yaw: +m.yaw || 0, pitch: +m.pitch || 0 };
      ws.serializeAttachment({ id, name });
      this.players.set(id, p);
      this.startTick();
      ws.send(JSON.stringify({
        t: 'init',
        id,
        players: [...this.players].filter(([pid]) => pid !== id)
          .map(([pid, q]) => ({ id: pid, ...q })),
        edits: [...this.edits].map(([k, b]) => [...k.split(',').map(Number), b]),
        animals: [...this.animals.values()].map(({ id: aid, type, x, y, z, yaw }) =>
          ({ id: aid, type, x: +x.toFixed(2), y: +y.toFixed(2), z: +z.toFixed(2), yaw: +yaw.toFixed(2) })),
      }));
      this.broadcast({ t: 'pjoin', id, ...p }, ws);
      return;
    }
    if (!att) return; // must join first

    if (m.t === 'pos') {
      const p = this.players.get(att.id);
      if (!p) return;
      p.x = +m.x || 0; p.y = +m.y || 0; p.z = +m.z || 0;
      p.yaw = +m.yaw || 0; p.pitch = +m.pitch || 0;
      this.broadcast({ t: 'pos', id: att.id, x: p.x, y: p.y, z: p.z, yaw: p.yaw, pitch: p.pitch }, ws);
    } else if (m.t === 'block') {
      const x = m.x | 0, y = m.y | 0, z = m.z | 0, b = m.b | 0;
      if (y < 0 || y > 255 || b < 0 || b > 255) return;
      const key = `${x},${y},${z}`;
      if (b === 0 && !this.edits.has(key)) this.edits.set(key, 0);
      else this.edits.set(key, b);
      this.ctx.storage.put('edits', Object.fromEntries(this.edits));
      this.broadcast({ t: 'block', x, y, z, b }, ws);
    } else if (m.t === 'chat') {
      // Chat line: relay to the whole room (sender excluded, like other
      // broadcasts). Cap length to keep things sane. att carries id+name.
      const text = String(m.text || '').slice(0, 256).trim();
      if (!text) return;
      this.broadcast({ t: 'chat', id: att.id, name: att.name, text }, ws);
    }
  }

  webSocketClose(ws) { this.dropPlayer(ws); }
  webSocketError(ws) { this.dropPlayer(ws); }

  dropPlayer(ws) {
    const att = ws.deserializeAttachment();
    if (att && this.players.has(att.id)) {
      this.players.delete(att.id);
      this.broadcast({ t: 'pleave', id: att.id }, ws);
    }
    // last one out: stop simulating and persist the herd
    if (this.ctx.getWebSockets().filter((s) => s !== ws).length === 0) this.stopTick();
  }

  broadcast(msg, exclude) {
    const s = JSON.stringify(msg);
    for (const ws of this.ctx.getWebSockets()) {
      if (ws === exclude) continue;
      try { ws.send(s); } catch { /* closing socket */ }
    }
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/ws') {
      const room = (url.searchParams.get('room') || 'main').slice(0, 32);
      const stub = env.ROOM.get(env.ROOM.idFromName(room));
      return stub.fetch(request);
    }
    if (url.pathname === '/api/health') return Response.json({ ok: true });
    // anything else falls through to static assets (configured in wrangler.toml)
    return env.ASSETS ? env.ASSETS.fetch(request) : new Response('Not found', { status: 404 });
  },
};
