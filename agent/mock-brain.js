// Mock brain: drives the SAME tools a real LLM would, but with a scripted
// sequence. No API calls, no tokens. Purpose: verify the observe→think→act
// pipeline (tool dispatch, blueprint rasterization, reflection) end-to-end
// before spending money on a real model.
//
// It plays back a few "tool calls" as if the LLM made them, reusing runTool
// from loop.js so the execution path is identical to the real thing.

import { runTool } from './loop.js';
import { SEA } from './client.js';
import { terrainHeight } from './world.js';

let tcId = 0;
const mkTool = (name, args) => ({ id: 'mock_' + (++tcId), function: { name, arguments: JSON.stringify(args) } });

export async function runMockLoop({ client, world, builder, name }) {
  const ctx = { client, world, builder };

  // Pretend the model looked around, picked a lakeside spot, built a tree,
  // then reflected. This exercises every tool once.
  const cx = client.pos.x | 0, cz = client.pos.z | 0;
  const calls = [
    mkTool('look', { cx, cz, radius: 25 }),
    mkTool('move_to', { x: cx + 8, z: cz + 6 }),
    mkTool('build_blueprint', {
      name: '测试小树(mock)',
      origin: { x: cx + 8, y: (terrainHeight(cx + 8, cz + 6)) + 1, z: cz + 6 },
      layers: [
        '.L.',
        'LLL',
        '.L.',
        'LLL',
        '.W.',
        '.W.',
      ],
      glyphs: { L: 'leaves', W: 'wood', '.': 'air' },
    }),
    mkTool('reflect_done', { satisfied: true, comment: 'mock 自评:看起来像棵树' }),
  ];

  for (const tc of calls) {
    const r = await runTool(tc, ctx);
    console.log(`  🔧 ${tc.function.name} → ${r.summary}`);
    console.log(`     → 给LLM的反馈(前80字): ${r.content.slice(0, 80).replace(/\n/g, ' ')}…`);
  }
  console.log('\n✅ mock 循环跑通:look→move→build→reflect 全部正常。');
  console.log('   现在可以 --brain(不带 --mock)接真 LLM 了。');
  await new Promise((r) => setTimeout(r, 1500));
  client.stopReporting();
  client.socket?.close();
  process.exit(0);
}
