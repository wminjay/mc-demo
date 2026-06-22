// The creative loop: wires the brain (LLM) to the body (client+world+builder)
// and runs observe→think→act→reflect forever.
//
// Each "turn" the model can call several tools in a row (look, move_to,
// build_blueprint, ...). We execute each tool call against the live world,
// feed the result back as a tool message, and loop until the model calls
// reflect_done (ending one creation) — then we breathe and start the next.
// The message window rolls over to bound token usage across the infinite run.

import { SEA } from './client.js';
import { terrainHeight } from './world.js';
import { makeClient, chat, systemPrompt, assertConfig } from './brain.js';
import { resolveBlock } from './builder.js';

// Per-build block caps. A "luxury house" is easily 1000+ blocks, so the old
// 500 limit was capping ambition and pushing the agent to give up on big builds.
// The blueprint cap is high enough for a full house in one shot; fill stays
// lower because big fills are usually terrain (lakes/lawns) and pacing 2000
// blocks at 25ms each = 50s of waiting, which feels dead.
const MAX_BLUEPRINT_BLOCKS = 2000;
const MAX_FILL_BLOCKS = 600;

const MAX_WINDOW = 24;       // keep system + last N messages (token bounding)
const BREATH_MS = 6000;      // pause between creations so humans can admire
const MAX_TOOL_TURNS = 12;   // cap tool-call rounds per creation (anti-loop)

export async function runBrainLoop({ client, world, builder, name, goal, once }) {
  const maxAttempts = once ? 6 : Infinity; // cap retries in single-task mode
  assertConfig();
  const ai = makeClient();

  // Rolling conversation. We always keep [system, ...recent]. The very first
  // user message seeds the agent with a world overview so it has somewhere to
  // start without an explicit human prompt.
  const messages = [
    { role: 'system', content: systemPrompt({ name }) },
  ];

  let creation = 0;
  let carryOver = null; // reminder injected at the start of the next round

  // Seed: give the agent its starting view + position so turn 1 is productive.
  const [sx, sy, sz] = world.findLandSpawn();
  client.pos = { x: sx, y: sy, z: sz, yaw: 0, pitch: 0 };
  const seedLines = [
    `你刚降生在世界中央的陆地上,位置 (${sx}, ${sy}, ${sz})。`,
    `这是当前世界的概况:\n${world.describe()}`,
  ];
  if (goal) {
    // Single-goal mode: the user asked for one specific thing. Tell the agent
    // to focus on THAT and do it well, rather than free-form creating.
    seedLines.push(`\n🎯 本次任务(用户指定): ${goal}`);
    seedLines.push('请专注完成这个任务:先 look 选个合适地点,然后尽全力把它造好(可以分多次 build_blueprint 拼接,比如先主体后装饰)。造完并反思满意后即可结束,不需要造别的东西。');
  } else {
    seedLines.push('开始你的创造循环吧。先 look 观察一下周围,选个地方,然后造你的第一个作品。');
  }
  messages.push({ role: 'user', content: seedLines.join('\n') });

  // --- Human co-creation: listen for chat ---
  // @mentions are commands: the agent acks immediately ("收到") and queues
  // them to run after the current build finishes. Non-@ chat is still recorded
  // into context so the agent knows what humans are talking about, but it
  // doesn't act on it. This keeps the agent responsive without interrupting
  // a long build mid-stream.
  const pendingInstructions = [];
  client.on('chat', (m) => {
    const text = String(m.text || '');
    const mention = text.includes('@' + name) || /\b@ai\b/i.test(text) || /@\S*bot\b/i.test(text);
    if (mention) {
      // Strip the @name to get the actual instruction.
      const instr = text.replace(new RegExp('@' + name + '\\b', 'g'), '')
                        .replace(/\b@ai\b/gi, '').replace(/@\S*bot\b/gi, '').trim();
      console.log(`  💬 @提及 from ${m.name}: ${instr}`);
      // Ack immediately so the human isn't left waiting.
      client.send({ t: 'chat', text: `收到! "${instr || '(空指令)'}" 我先把手上这个造完就来。` });
      pendingInstructions.push({ who: m.name, text: instr });
    } else {
      console.log(`  💬 (旁听) ${m.name}: ${text}`);
      // Record as side-channel context — the agent sees it but won't act.
      messages.push({ role: 'user', content: `(旁听,无需行动)玩家 ${m.name} 说: ${text}` });
    }
  });

  for (;;) {
    creation++;
    console.log(`\n${'═'.repeat(60)}\n🎨 创作第 ${creation} 轮\n${'═'.repeat(60)}`);

    // If a queued human instruction is waiting, promote it to this round's
    // goal — the agent works on it instead of free-creating.
    if (pendingInstructions.length) {
      const next = pendingInstructions.shift();
      const instrText = next.text || '随便造点东西';
      console.log(`  🎯 执行排队指令(${next.who}): ${instrText}`);
      messages.push({ role: 'user', content: `玩家 ${next.who} 让你: ${instrText}。现在去执行(先 look 选址,再 build)。完成后用 say 工具告诉 ta 结果。` });
    }

    // Carry the previous round's lessons into this one so the agent doesn't
    // repeat the same mistakes (e.g. using block names that don't exist).
    if (carryOver) {
      messages.push({ role: 'user', content: carryOver });
      carryOver = null;
    }

    // Inner loop: one creation = a sequence of tool calls ending in reflect_done.
    let reflected = false;
    let roundSkipped = 0; // total unknown-glyph skips this creation
    let roundReflection = null;
    let roundBuilds = []; // builds this round, so we can tell the agent where they are on retry
    for (let turn = 0; turn < MAX_TOOL_TURNS && !reflected; turn++) {
      rollWindow(messages);
      let reply;
      try {
        reply = await chat(ai, messages);
      } catch (e) {
        console.error(`LLM 调用失败,${BREATH_MS}ms 后重试: ${e.message}`);
        await sleep(BREATH_MS);
        turn--; // don't consume a turn on a failed call
        continue;
      }
      messages.push(reply);

      const toolCalls = reply.tool_calls || [];
      if (!toolCalls.length) {
        // Model spoke in prose with no tool call — nudge it back to work.
        const txt = reply.content?.slice?.(0, 120) || '(空回复)';
        console.log(`  (无工具调用: ${txt})`);
        messages.push({ role: 'user', content: '请通过调用工具继续(create):先 look,然后造一个作品。别只说话。' });
        continue;
      }

      for (const tc of toolCalls) {
        const result = await runTool(tc, { client, world, builder });
        messages.push({
          role: 'tool',
          tool_call_id: tc.id,
          content: result.content,
        });
        console.log(`  🔧 ${tc.function.name} → ${result.summary}`);
        // Accumulate this round's stats for the carry-over reminder.
        if (result.skipped) roundSkipped += result.skipped;
        if (result.reflection) roundReflection = result.reflection;
        if (result.build) roundBuilds.push(result.build);
        if (tc.function.name === 'reflect_done') reflected = true;
      }
    }

    // Build a reminder for the NEXT round from how this one went. The point is
    // to stop the agent from repeating the same failure (e.g. unknown glyphs)
    // round after round — its own reflection + hard numbers from the build.
    // (Skipped in `once` mode, which has its own retry nudge below.)
    if (!once && (roundReflection || roundSkipped > 0)) {
      const bits = ['📝 上一轮回顾,这次请注意:'];
      if (roundSkipped > 0)
        bits.push(`- 上轮有 ${roundSkipped} 个方块因为 glyphs 里映射了不存在的方块名而被跳过!只用调色板里的真实方块名。未映射的字符会自动当空气,不需要为空气做映射。`);
      if (roundReflection && !roundReflection.satisfied)
        bits.push(`- 上轮你自评不满意:"${roundReflection.comment}"。本次针对性地改进。`);
      carryOver = bits.join('\n');
    }

    // `once` mode: stop only once the agent reports a satisfying build. If it
    // wasn't satisfied (or built nothing), push it to try again rather than
    // quitting on a failure — a 0-block "house" isn't a finished task.
    if (once) {
      const ok = roundReflection?.satisfied;
      if (ok) {
        console.log(`\n🏁 任务完成(agent 满意),退出。`);
        await sleep(1500);
        client.stopReporting();
        client.socket?.close();
        process.exit(0);
      }
      if (creation >= maxAttempts) {
        console.log(`\n🏁 达到最大尝试次数 ${maxAttempts},接受当前结果,退出。`);
        await sleep(1500);
        client.stopReporting();
        client.socket?.close();
        process.exit(0);
      }
      console.log(`\n🔁 任务未达标(尝试 ${creation}/${maxAttempts}),继续修改/重建…`);
      // Tell the agent EXACTLY where the previous build is and what state it's
      // in, so it continues/extends that build instead of wandering off and
      // starting something unrelated somewhere else (the failure mode we saw:
      // a 500-capped house → agent gives up → builds a tiny unrelated tower).
      const nudge = ['上一个作品还不行,请在原址继续把它造完整,不要另起炉灶造别的东西!'];
      if (roundBuilds.length) {
        nudge.push('你上轮已经造了:');
        for (const b of roundBuilds) {
          const bb = b.bounds;
          const loc = isFinite(bb.minX)
            ? `边界 (${bb.minX},${bb.minY},${bb.minZ})-(${bb.maxX},${bb.maxY},${bb.maxZ})`
            : '(空)';
          nudge.push(`  - 「${b.name}」${b.placed} 块${b.capped ? '(被截断,没造完)' : ''},${loc}。请 move 到这个位置附近,然后接着造/修补(可以多次 build_blueprint 拼接:比如补屋顶、加窗、加装饰)。`);
        }
      }
      nudge.push('认真检查 glyphs 映射,别再用没定义的符号。记住原址的边界坐标,接着造。');
      messages.push({ role: 'user', content: nudge.join('\n') });
    }

    console.log(`\n⏸  作品完成,休息 ${BREATH_MS / 1000}s 后继续创造…`);
    await sleep(BREATH_MS);
  }
}

// Execute one tool call against the live world. Returns { content, summary }
// where content is the string fed back to the LLM and summary is for our log.
export async function runTool(tc, { client, world, builder }) {
  const name = tc.function.name;
  let args = {};
  try { args = JSON.parse(tc.function.arguments || '{}'); }
  catch { return { content: `错误:参数不是合法 JSON: ${tc.function.arguments}`, summary: 'bad json' }; }

  switch (name) {
    case 'look': {
      const radius = clamp(args.radius ?? 20, 5, 45);
      const cx = (args.cx ?? client.pos.x) | 0;
      const cz = (args.cz ?? client.pos.z) | 0;
      const rows = world.topDown({ cx, cz, radius, sampleN: Math.min(41, radius * 2 + 1) });
      const structs = world.structures()
        .filter((s) => s.x0 <= cx + radius && s.x1 >= cx - radius && s.z0 <= cz + radius && s.z1 >= cz - radius)
        .slice(0, 6);
      const structTxt = structs.length
        ? structs.map((s, i) => `  #${i + 1} ${s.width}×${s.depth} ${s.material} 高${s.height} @(${s.x0},${s.z0})-(${s.x1},${s.z1})`).join('\n')
        : '  (这片区域没有人造结构,是空地)';
      const map = rows.join('\n');
      return {
        content: `俯视图 (中心 ${cx},${cz}, 半径 ${radius}; 符号: ~水 .地 #建筑 @玩家 A动物):\n${map}\n\n结构:\n${structTxt}\n\n你的当前位置: (${client.pos.x.toFixed(0)}, ${client.pos.y.toFixed(0)}, ${client.pos.z.toFixed(0)})。提示:造东西时 origin.y 请用你所在位置的"可站立高度"(陆地=地面+1,水面=海平面${SEA})。`,
        summary: `look(${cx},${cz},r${radius})`,
      };
    }
    case 'move_to': {
      const x = args.x | 0, z = args.z | 0;
      if (x < 0 || z < 0 || x >= 192 || z >= 192)
        return { content: `坐标越界 (${x},${z}),世界是 192×192。`, summary: `move OOB` };
      const standY = world.walkableHeight(x, z);
      console.log(`  🚶 走向 (${x},${z})…`);
      await client.moveTo(x, standY, z, { speed: 7, groundAt: (px, pz) => world.walkableHeight(px, pz) });
      const isWater = terrainHeight(x, z) < SEA;
      return {
        content: `已到达 (${x}, ${standY.toFixed(1)}, ${z})。该处${isWater ? `是水面(海平面 ${SEA}),你正在游泳` : `是陆地,地面高度 ${terrainHeight(x, z)}`}。可站立高度 ${standY.toFixed(0)} —— 造东西时 origin.y 用这个值。`,
        summary: `move→(${x},${z})`,
      };
    }
    case 'build_blueprint': {
      const { origin, layers, glyphs, name: buildName } = args;
      if (!origin || !Array.isArray(layers) || !glyphs)
        return { content: '参数缺失:需要 origin, layers(数组), glyphs。', summary: 'build missing args' };
      let ox = origin.x | 0, oy = origin.y | 0, oz = origin.z | 0;
      // Calibrate origin.y so builds don't sink below the surface. The LLM
      // often reads "地面高度" as terrainHeight, which underwater is the
      // lakebed — so a lakeside dock ends up on the lakebed. Snap y to the
      // walkable height (ground+1 on land, just under the surface on water)
      // when the requested y is clearly buried.
      const ground = terrainHeight(ox, oz);
      const standY = world.walkableHeight(ox, oz);
      let yNote = '';
      if (oy < standY - 1) {
        yNote = `\n(注意:你给的 origin.y=${oy} 在地面/水面以下,我已校准到 ${standY.toFixed(0)}。下次请用我告诉你的"可站立高度"。)`;
        oy = Math.round(standY);
      }
      console.log(`  🔨 建造「${buildName || '无名'}」@ (${ox},${oy},${oz}), ${layers.length} 层…`);
      const rep = await builder.blueprint3D(layers, ox, oy, oz, glyphs, { maxBlocks: MAX_BLUEPRINT_BLOCKS });
      const b = rep.bounds;
      const bbox = isFinite(b.minX) ? `(${b.minX},${b.minY},${b.minZ})-(${b.maxX},${b.maxY},${b.maxZ})` : '(空)';
      // rep.skipped now counts only REAL errors: a glyph that IS mapped but to
      // a non-existent block name. (Unmapped chars are treated as air.) Naming
      // the offending mappings lets the LLM fix them precisely.
      let skipNote = '';
      if (rep.skipped > 0) {
        const offenders = (rep.unknown || []).map((s) => `'${s}'`).join(', ');
        skipNote = `\n⚠️ 跳过了 ${rep.skipped} 个方块!这些符号在 glyphs 里映射成了不存在的方块名: ${offenders}。修正:把它们改成调色板里的真实方块名(如 stone/glass/brick),或直接从 glyphs 删掉该符号(未映射的符号会自动当空气)。`;
      }
      return {
        content: `「${buildName || '无名'}」建造完成:放了 ${rep.placed} 块${rep.capped ? `,触及 ${MAX_BLUEPRINT_BLOCKS} 上限被截断(如需更大请分多次 build_blueprint 拼接)` : ''}。边界 ${bbox}。${yNote}${skipNote}\n请调用 reflect_done 自评(我会随后给你看新切片图)。`,
        summary: `build「${buildName}」${rep.placed}块${rep.skipped ? ` 跳${rep.skipped}` : ''}${yNote ? ' [y校准]' : ''}`,
        skipped: rep.skipped || 0,
        build: { name: buildName || '无名', placed: rep.placed, bounds: rep.bounds, capped: !!rep.capped },
      };
    }
    case 'fill_area': {
      const block = resolveBlock(args.block);
      if (block == null && args.block !== 'air')
        return { content: `未知方块: ${args.block}`, summary: `fill bad block ${args.block}` };
      const x0 = args.x0 | 0, y0 = args.y0 | 0, z0 = args.z0 | 0;
      const x1 = args.x1 | 0, y1 = args.y1 | 0, z1 = args.z1 | 0;
      const vol = (Math.abs(x1 - x0) + 1) * (Math.abs(y1 - y0) + 1) * (Math.abs(z1 - z0) + 1);
      if (vol > MAX_FILL_BLOCKS) return { content: `区域太大(${vol} 块,上限 ${MAX_FILL_BLOCKS})。缩小范围。`, summary: `fill too big ${vol}` };
      console.log(`  🧱 fill ${args.block} ${vol}块…`);
      await builder.fill(x0, y0, z0, x1, y1, z1, block ?? 0, { delayMs: 25 });
      return { content: `已填充 ${vol} 块 ${args.block},区域 (${x0},${y0},${z0})-(${x1},${y1},${z1})。`, summary: `fill ${args.block} ${vol}` };
    }
    case 'reflect_done': {
      const satisfied = args.satisfied;
      const comment = args.comment || '';
      console.log(`  💭 反思: ${satisfied ? '✓ 满意' : '✗ 不满意'} — ${comment}`);
      // Reward reflection with a fresh look at what's around for the next creation.
      const cx = client.pos.x | 0, cz = client.pos.z | 0;
      const rows = world.topDown({ cx, cz, radius: 22, sampleN: 29 });
      return {
        content: `已记录你的评价("${comment}", ${satisfied ? '满意' : '不满意'})。\n这是你周围现在的样子,供你选下一个作品的地点:\n${rows.join('\n')}`,
        summary: `reflect ${satisfied ? '✓' : '✗'}`,
        reflection: { satisfied, comment },
      };
    }
    case 'say': {
      // Let the LLM talk back to humans in chat — report progress, ask
      // questions, announce completion. This is what makes co-creation feel
      // like a conversation rather than silent building.
      const text = String(args.text || '').slice(0, 256).trim();
      if (text) client.send({ t: 'chat', text });
      console.log(`  💬 say: ${text}`);
      return { content: `已发送到聊天: "${text}"`, summary: `say` };
    }
    default:
      return { content: `未知工具: ${name}`, summary: `unknown ${name}` };
  }
}

// Keep the message window bounded: always preserve the system prompt + the most
// recent MAX_WINDOW messages. We never drop the system prompt.
function rollWindow(messages) {
  if (messages.length <= MAX_WINDOW + 1) return;
  const sys = messages[0];
  const recent = messages.slice(-(MAX_WINDOW));
  // recent[0] must not be a 'tool' message (orphaned tool result with no
  // preceding assistant tool_calls crashes the API). Drop leading tool msgs.
  while (recent.length && recent[0].role === 'tool') recent.shift();
  messages.length = 0;
  messages.push(sys, ...recent);
}

function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
