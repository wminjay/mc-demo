// Headless WebSocket client for the voxel world.
//
// A thin wrapper around Node 22's global WebSocket that speaks the exact same
// JSON protocol as the browser (worker/src/index.js). No rendering, no Three.js —
// just join → observe → move → build. This is what makes the world
// "agent friendly": anything that can open a socket and emit `{t:'block',...}`
// is a first-class participant, identical to a human player.
//
// Protocol (mirrors public/index.html net layer + worker/src/index.js):
//   → {t:'join',  name, x,y,z,yaw,pitch}
//   ← {t:'init',  id, players[], edits[], animals[]}
//   → {t:'pos',   x,y,z,yaw,pitch}
//   ⇄ {t:'block', x,y,z,b}
//   ← {t:'pjoin'/'pleave', id, ...}
//   ← {t:'pos', id, ...}            (other players)
//   ← {t:'anim', a:[[id,x,y,z,yaw],...]}  (animals, 5 Hz)

// World constants — kept in sync with public/index.html and worker/src/index.js.
export const WORLD = 192, SEA = 18, HEIGHT = 80;

// Resolve a WebSocket that works regardless of Node version. Node 22+ ships a
// global WebSocket (whatwg, addEventListener API); older Node needs the `ws`
// package (EventEmitter API). We normalize both to the same minimal handle so
// the rest of the client doesn't care which one is in use.
async function openSocket(url) {
  if (globalThis.WebSocket) {
    const ws = new globalThis.WebSocket(url);
    return {
      isOpen: () => ws.readyState === 1,
      send: (s) => ws.send(s),
      close: () => ws.close(),
      onOpen: (fn) => ws.addEventListener('open', () => fn()),
      onMessage: (fn) => ws.addEventListener('message', (ev) =>
        fn(typeof ev.data === 'string' ? ev.data : new TextDecoder().decode(ev.data))),
      onClose: (fn) => ws.addEventListener('close', () => fn()),
      onError: (fn) => ws.addEventListener('error', (e) => fn(new Error('websocket error'))),
    };
  }
  let WS;
  try { ({ default: WS } = await import('ws')); }
  catch { throw new Error('No WebSocket available: upgrade to Node 22+ or run `npm install ws` in agent/'); }
  const ws = new WS(url);
  return {
    isOpen: () => ws.readyState === 1,
    send: (s) => ws.send(s),
    close: () => ws.close(),
    onOpen: (fn) => ws.on('open', () => fn()),
    onMessage: (fn) => ws.on('message', (data) => fn(data.toString('utf8'))),
    onClose: (fn) => ws.on('close', () => fn()),
    onError: (fn) => ws.on('error', (err) => fn(err)),
  };
}

// Block ids (same numbering everywhere — keep in sync with public/index.html).
export const BLOCK = {
  AIR: 0, GRASS: 1, DIRT: 2, STONE: 3, SAND: 4, WOOD: 5, LEAVES: 6,
  WATER: 7, PLANKS: 8, SNOW: 9, PINELEAF: 10, TALLGRASS: 11,
  FLOWER_R: 12, FLOWER_Y: 13,
  // Build/decor blocks
  BRICK: 14, WOOL: 15, GLOWSTONE: 16, COBBLE: 17, SMOOTH_STONE: 18, GLASS: 19,
};
export const BLOCK_NAME = Object.fromEntries(
  Object.entries(BLOCK).map(([n, id]) => [id, n.toLowerCase()]),
);

export class Client {
  constructor({ url, room = 'main', name = 'Agent' }) {
    this.url = url;
    this.room = room;
    this.name = name;
    this.id = null;
    this.socket = null;
    this.state = 'disconnected'; // disconnected | connecting | online
    // Listeners keyed by message type, e.g. handlers.set('block', [fn, ...]).
    this.handlers = new Map();
    // Last position we claimed to be at; updated by sendPos. Default to the
    // centre of the world on the surface — NOT (0,0,0), which is below bedrock
    // in a corner. Callers can override before connect().
    this.pos = { x: WORLD / 2, y: 30, z: WORLD / 2, yaw: 0, pitch: 0 };
    this._posTimer = null;
  }

  on(type, fn) {
    if (!this.handlers.has(type)) this.handlers.set(type, []);
    this.handlers.get(type).push(fn);
  }

  async connect() {
    const fullUrl = `${this.url}/ws?room=${encodeURIComponent(this.room)}`;
    this.state = 'connecting';
    const ws = await openSocket(fullUrl);
    this.socket = ws;
    ws.onError((err) => {
      if (this.state === 'connecting') { this.state = 'disconnected'; throw err; }
    });
    ws.onClose(() => {
      this.state = 'disconnected';
      for (const fn of (this.handlers.get('_close') || [])) fn();
    });
    ws.onMessage((raw) => {
      let m; try { m = JSON.parse(raw); } catch { return; }
      if (m.t === 'init') this.id = m.id;
      for (const fn of (this.handlers.get(m.t) || [])) fn(m);
      for (const fn of (this.handlers.get('*') || [])) fn(m);
    });
    return new Promise((resolve, reject) => {
      ws.onError((err) => { if (this.state === 'connecting') { this.state = 'disconnected'; reject(err); } });
      ws.onOpen(() => {
        // Announce presence with a (placeholder) spawn position; the server
        // records it and replies with the full world snapshot.
        this.send({ t: 'join', name: this.name, ...this.pos });
        this.state = 'online';
        resolve();
      });
    });
  }

  send(obj) {
    if (this.socket && this.socket.isOpen())
      this.socket.send(JSON.stringify(obj));
  }

  // Periodically broadcast our position so other participants (human and agent)
  // see us move. The browser sends ~12/s only while moving; agents build
  // slowly, so 4/s is plenty and keeps logs readable.
  startReporting(intervalMs = 250) {
    if (this._posTimer) clearInterval(this._posTimer);
    this._posTimer = setInterval(() => {
      if (this.state === 'online') this.send({ t: 'pos', ...this.pos });
    }, intervalMs);
  }
  stopReporting() { if (this._posTimer) { clearInterval(this._posTimer); this._posTimer = null; } }

  // Walk to a position by updating self.pos; the interval above relays it.
  // Returns once arrived. The stride is clamped to the remaining distance so
  // we never overshoot and oscillate around the target.
  //
  // y follows the terrain at each step: agents don't simulate real physics, but
  // sampling terrainHeight() keeps them on the surface instead of clipping
  // through the ground (the default spawn at 0,0,0 is below bedrock). The
  // optional groundAt(x,z) override lets us account for built-up terrain.
  moveTo(x, y, z, { speed = 8, groundAt } = {}) {
    const surface = (cx, cz) => (groundAt ? groundAt(cx, cz) : undefined);
    return new Promise((resolve) => {
      const stride = speed * 0.1;
      const step = () => {
        const ddx = x - this.pos.x, ddz = z - this.pos.z, d = Math.hypot(ddx, ddz);
        if (d <= stride) { // last step: snap exactly onto target
          this.pos.x = x; this.pos.y = y; this.pos.z = z;
          this.pos.yaw = Math.atan2(ddx, ddz);
          return resolve();
        }
        this.pos.x += (ddx / d) * stride;
        this.pos.z += (ddz / d) * stride;
        // Stick to the ground: y follows the surface as we cross columns.
        const g = surface(this.pos.x, this.pos.z);
        if (g != null) this.pos.y = g + 1;
        this.pos.yaw = Math.atan2(ddx, ddz);
        setTimeout(step, 100);
      };
      step();
    });
  }
}
