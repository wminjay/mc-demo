// Agent entry point. Two modes:
//
//   node main.js [--room X] [--name Y]              scripted demo (no LLM)
//   node main.js --brain [--room X] [--name Y]      LLM creative loop
//   node main.js --brain --mock [--room X]          mock LLM (no API, tests the loop)
//
// The scripted demo builds a hard-coded cabin+grove to prove the observe→act
// pipeline with zero dependencies. --brain hands control to loop.js, where a
// real (or mocked) LLM drives the world via function calling + ASCII blueprints.

import { Client } from './client.js';
import { World, terrainHeight } from './world.js';
import { Builder } from './builder.js';
import { runBrainLoop } from './loop.js';
import { runMockLoop } from './mock-brain.js';

const args = parseArgs(process.argv.slice(2));
const URL = args.url || 'ws://localhost:8787';
const ROOM = args.room || 'sandbox';
const NAME = args.name || (args.brain ? 'Architect' : 'Builder');

const client = new Client({ url: URL, room: ROOM, name: NAME });
const world = new World();
const builder = new Builder(client, world);

// --- Wire protocol → world state ---
client.on('init', (m) => {
  world.loadInit(m);
  console.log(`\n✅ joined as "${NAME}" (id=${m.id})`);
  console.log(world.describe());
});
client.on('block', (m) => world.applyEdit(m.x, m.y, m.z, m.b));
client.on('pos', (m) => world.applyPos(m.id, m));
client.on('pjoin', (m) => { world.applyPjoin(m); console.log(`  → ${m.name} joined`); });
client.on('pleave', (m) => world.applyPleave(m.id));
client.on('anim', (m) => world.applyAnim(m.a));
client.on('_close', () => console.log('\n🔌 disconnected'));

async function boot() {
  // Spawn on dry land near the centre (never on the seabed / in a corner).
  const [gx, gy, gz] = world.findLandSpawn();
  client.pos = { x: gx, y: gy, z: gz, yaw: 0, pitch: 0 };

  console.log(`Connecting to ${URL} (room="${ROOM}")…`);
  try {
    await client.connect();
  } catch (e) {
    console.error(`❌ Could not connect: ${e.message}`);
    console.error('   Is `wrangler dev` running? (cd worker && npx wrangler dev)');
    process.exit(1);
  }
  client.startReporting(250);
  await waitForInit(client);
  console.log(`   spawned at (${gx}, ${gy}, ${gz})`);
  return { gx, gy, gz };
}

if (args.brain) {
  boot().then(() => {
    if (args.mock) {
      console.log('\n🤖 启动 MOCK 大脑(不调用 LLM,只验证循环机械结构)');
      return runMockLoop({ client, world, builder, name: NAME });
    }
    // --goal "..." focuses the agent on one specific build; --once makes it
    // stop after that single build+reflect (vs. the default infinite loop).
    if (args.goal) {
      console.log(`\n🎯 启动 LLM 大脑(单任务): ${args.goal}`);
      return runBrainLoop({ client, world, builder, name: NAME, goal: args.goal, once: true });
    }
    console.log('\n🧠 启动 LLM 大脑(完全自主创造)');
    return runBrainLoop({ client, world, builder, name: NAME });
  }).catch((e) => {
    console.error('大脑循环崩溃:', e);
    process.exit(1);
  });
} else {
  boot().then(runScriptedDemo).catch((e) => { console.error(e); process.exit(1); });
}

// --- Scripted demo (the original cabin+grove builder) ---
async function runScriptedDemo() {
  const site = world.findLakesideSite();
  if (!site) { console.log('No lakeside site found, aborting build.'); return; }
  const [sx, sy, sz] = site;
  console.log(`\n🏠 Build site chosen: (${sx}, ${sy}, ${sz}) — ground ${terrainHeight(sx, sz)}`);
  printMap('Build site', world.topDown({ cx: sx, cz: sz, radius: 18, sampleN: 29 }));

  console.log('\n🚶 Walking to site…');
  await client.moveTo(sx, sy + 1, sz, { speed: 14, groundAt: (x, z) => world.walkableHeight(x, z) });

  console.log('\n🔨 Building cabin…');
  await builder.cabin(sx, sy, sz);
  console.log('\n🌲 Planting a grove nearby…');
  await builder.grove(sx + 8, sy, sz + 4, 4);

  console.log('\n✨ Done.');
  printMap('After build', world.topDown({ cx: sx, cz: sz, radius: 22, sampleN: 33 }));
  await sleep(2000);
  client.stopReporting();
  client.socket?.close();
  process.exit(0);
}

// --- helpers ---
function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      out[key] = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : true;
      if (out[key] !== true) i++;
    }
  }
  return out;
}

function waitForInit(c) {
  if (c.id) return Promise.resolve();
  return new Promise((res) => c.on('init', () => res()));
}

function printMap(title, rows) {
  console.log(`\n   ┌─ ${title} (top-down, N↑)`);
  for (const r of rows) console.log(`   │ ${r}`);
  console.log(`   └─ ~ water  . ground  # built  @ player  A animal`);
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
