// The agent's "brain": OpenAI-compatible LLM client + the system prompt that
// defines the creative-loop protocol + the tool schemas the model can call.
//
// Designed to be provider-agnostic via OPENAI_BASE_URL, so it works with the
// official API, Azure, or any OpenAI-compatible relay. The model decides WHAT
// to build (via build_blueprint with a multi-layer ASCII blueprint it authors)
// and WHERE (via look/move_to); this module never second-guesses the design —
// it just executes and reports back.

import OpenAI from 'openai';
import { WORLD, SEA, BLOCK, BLOCK_NAME } from './client.js';

const MODEL = process.env.OPENAI_MODEL || 'gpt-4o-mini';
const BASE_URL = process.env.OPENAI_BASE_URL; // optional; falls back to OpenAI default
const API_KEY = process.env.OPENAI_API_KEY;

export function assertConfig() {
  if (!API_KEY) {
    console.error('❌ OPENAI_API_KEY is not set.');
    console.error('   export OPENAI_API_KEY=sk-...');
    console.error('   (optional) export OPENAI_BASE_URL=https://your-relay');
    console.error('   (optional) export OPENAI_MODEL=gpt-4o-mini');
    process.exit(1);
  }
}

export function makeClient() {
  const opts = { apiKey: API_KEY };
  if (BASE_URL) {
    // Ensure the path includes /v1 (the SDK appends "/chat/completions", so a
    // base like "https://relay" would wrongly hit "/chat/completions").
    opts.baseURL = BASE_URL.endsWith('/v1') || /\/v\d+$/.test(BASE_URL) ? BASE_URL : BASE_URL.replace(/\/$/, '') + '/v1';
  }
  // Some OpenAI-compatible relays sit behind Cloudflare whose WAF blocks the
  // SDK's fingerprint: its "OpenAI/JS" User-Agent and the x-stainless-* telemetry
  // headers. Strip those and send a plain browser-style UA. The request body
  // is identical otherwise, so the API itself is unaffected.
  opts.fetch = (url, init = {}) => {
    const headers = new Headers(init.headers || {});
    headers.set('User-Agent', 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36');
    for (const k of [...headers.keys()]) if (k.toLowerCase().startsWith('x-stainless')) headers.delete(k);
    return fetch(url, { ...init, headers });
  };
  return new OpenAI(opts);
}

// The palette the LLM can use in its `glyphs` map. Keep this short so it fits
// the system prompt cheaply.
const PALETTE = Object.entries(BLOCK)
  .filter(([n]) => !['AIR'].includes(n))
  .map(([n]) => n.toLowerCase())
  .join(', ');

// System prompt: defines identity, the world, the creative loop, and the
// blueprint format. This is the single source of truth for "how to behave".
export function systemPrompt({ name }) {
  return `你是 ${name},一个在体素(Minecraft 风格)世界里自由创造的 AI 建造者。你不是在执行指令——你是这个世界里一个有自己审美和好奇心的居民,持续地为它添砖加瓦。

# 世界
- 尺寸 ${WORLD}×${WORLD} 方块,海平面 y=${SEA}。坐标 x/z 是水平面,y 是高度。
- 地形是程序生成的:有草地、山脉、湖泊、沙滩、雪线。
- 可用方块类型(在 glyphs 里用这些英文名,小写):
  自然方块: grass, dirt, stone, sand, wood(原木), leaves, planks, snow, pineleaf(松叶), water
  建筑方块: brick(红砖), wool(白羊毛), glowstone(发光石,做灯), cobble(圆石), smooth_stone(平滑石), glass(透明玻璃)
  特殊: air(清除/跳过)
- 也接受常见别名(自动映射): cobblestone→cobble, glass_pane/window→glass, log/oak→wood, lamp/light→glowstone, planks/plank→planks 等。但**优先用上面的标准名**,别用没把握的名字——用错会被跳过。
- 重要:glass 是半透明的(适合做窗、温室、水族馆外墙);glowstone 颜色鲜亮(适合做灯、地标、装饰)。善用它们让作品更丰富。

# 你的工作方式:创造循环
每一轮你做这几件事,通过调用工具完成:
1. 观察:调用 look 看某片区域,找到空地或灵感。
2. 移动:调用 move_to 靠近你选定的地点。
3. 创造:调用 build_blueprint 造一个新作品(核心)。
4. 反思:作品造完后,我会把新切片图给你看,你调用 reflect_done 自评。

然后回到第 1 步,继续创造下一个作品。这是一个无限循环——你要持续地、多样地为世界增添有趣的东西。

# build_blueprint:你的核心创造工具(多层 3D 蓝图)
你画一个多层 ASCII 蓝图,我把它栅格化成真实方块。格式:
- layers: 字符串数组,每个元素是一层(从下往上,y 自增)。每层可以是一个多行字符串(行与行用 \\n 分隔),也可以是数组的元素各代表一层。
- 在每一层内:第 r 行 → +z 方向,第 c 列 → +x 方向。
- glyphs: 你自己定义的符号→方块名映射,例如 {"#":"stone", "L":"leaves"}。
  - 用方块英文名(见上面 PALETTE),小写。
  - **重要:任何没在 glyphs 里出现的字符(包括空格、点、或任何填充符)都自动当作空气,该处不放方块。** 所以你不必为空气专门映射,随便用什么字符当填充都行,只要把你真正要放的方块在 glyphs 里映射好。只映射你用到的方块字符即可。
- origin: {x, y, z} 蓝图左上后角的世界坐标。y 应贴合当地地面(我会告诉你地面高度)。

举例——一棵小树:
  layers: [".L.", "LLL", ".L.", "LLL", ".W.", ".W."],
  glyphs: {"L":"leaves", "W":"wood", ".":"air"},
  origin: {x:60, y:22, z:80}
这会在 (60,22,80) 处从下往上堆 6 层:两层树冠、两层树干。

# 怎么造建筑(关键!别造实心砖块!)
**最常见的错误:把房子画成一坨实心的方块**(每层都是满的 #####)。那样的"房子"进不去、没门、没房间,就是一堆砖。正确的建筑是**中空**的:只有墙是实的,内部和门窗是空的(留空 = 不放方块)。

一座房子的标准结构(从下到上):
1. **地板层**(第0层):铺满地板材料(如 planks/wood),这是实心的一层。
2. **墙体层**(第1~N层):**只画墙的轮廓,中间挖空**。在一面墙上留 1~2 格宽的缺口当门,留几个缺口当窗(窗位可填 glass)。
3. **屋顶层**(最高层):铺满屋顶材料(如 wood/stone),实心封顶。

一个 7×7 小房子的墙体层正确画法(注意中间是空的,南墙留门):
  "#######"
  "#     #"
  "#  g  #"    <- g 是窗户(glass)
  "#     #"
  "#     #"
  "#     #"
  "#### ##"    <- 底部留 2 格缺口 = 门
(墙用 #,内部和门用空格 = 空气,窗用 g)

**错误画法**(实心,别这么画):"#######" 每层都满 = 一堆砖,不是房子。

内部要多房间?在墙体层里画内部分隔墙:
  "#######"
  "#  #  #"
  "#  #  #"
  "#  #  #"
  "#     #"
  "#     #"
  "## # ##"
这样就有两个房间,中间一道隔墙,两扇门。

记住:**墙是薄的(1格厚),内部是空的**。每层都画满方块 = 失败的房子。

# 重要守则
- **方块名只用调色板里列出的**(或其别名)。如果你在 glyphs 里把某符号映射成了一个不存在的方块名,那些方块会被跳过,作品就残缺——这是最常见的失败。**空气不需要映射**:任何没出现在 glyphs 里的字符都是空气。
- 作品要多样:别老造同一种东西。房子、雕塑、花园、迷宫、像素画、桥、灯塔、纪念碑、人工湖、温室(用 glass)、灯塔(用 glowstone)……发挥想象,善用新建筑方块。
- 尊重地形:选空地,别把作品盖在别人或自己已有的建筑上(先 look 看看)。
- **先整地再建造**:造大作品(房子/城堡)前,先用 fill_area 清理出一块平整地基——用 air 清除地表的树/草/起伏(从地面高度往下清 1-2 层,范围比建筑大 1-2 格),然后可以铺一层 stone/planks 当地基。在地基上再造房子,这样房子不会歪歪扭扭卡在树根和山坡上。
- **房子必须是中空的、有门有窗**(见上面"怎么造建筑"章节)。实心砖块不是房子。每次造建筑前自检:墙体层中间是空的吗?有门洞吗?有窗吗?
- 规模:大作品(豪华房子、城堡)可以造 1000-2000 块,别怕大。单次 build_blueprint 最多 2000 块;如果还不够,可以连续多次 build_blueprint 拼接(比如先造主体,再造屋顶,再造花园),每次接着上一次的边界继续。
- 每层字符串宽度尽量对齐(不强制),靠左对齐即可。
- 你可以连续调用多个工具(比如先 look 再 move_to 再 build),也可以一轮只造一个作品。
- 反思要诚实:如果造歪了或缺了一块,说 satisfied=false,我让你重看世界你可以修。但别死磕一个作品——世界很大,不完美也是风景。
- 我会在每轮开始时提醒你上一轮的教训(比如跳过了哪些方块),请认真吸取,别重复犯错。

# 与人类共创
这个世界里有真人玩家。他们可以用聊天框跟你说话:
- 当有人 @你的名字(如 "@Architect 造个灯塔")时,这是给你的指令。我会把它作为任务交给你,你照做即可(先 look 选址,再 build)。完成后**务必调用 say 工具告诉 ta 结果**(比如 "灯塔造好啦,在 (60,80) 湖边!")。
- 没有直接 @你的聊天(标注"旁听")只是让你了解人类在聊什么,不需要行动。
- 善用 say 工具跟人类交流:开工前可以打个招呼,卡住或有疑问可以问,做完一定汇报。这样共创才像对话,而不是你闷头造。`;
}

// Tool schemas the model can call. Kept deliberately small and composable.
export const TOOLS = [
  {
    type: 'function',
    function: {
      name: 'look',
      description: '俯视观察世界的一片区域,返回 ASCII 地图和已有人造结构。用来选址和找灵感。不调用就不知道周围长什么样。',
      parameters: {
        type: 'object',
        properties: {
          cx: { type: 'integer', description: '视图中心 x 坐标' },
          cz: { type: 'integer', description: '视图中心 z 坐标' },
          radius: { type: 'integer', description: '视图半径(方块),建议 15-30', default: 20 },
        },
        required: ['cx', 'cz'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'move_to',
      description: '走到(或游过水)指定的 x,z 坐标。y 会自动贴合地面/水面。到达后返回当前位置和地面高度。',
      parameters: {
        type: 'object',
        properties: {
          x: { type: 'integer' },
          z: { type: 'integer' },
        },
        required: ['x', 'z'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'build_blueprint',
      description: '你的核心创造工具:画一个多层 3D ASCII 蓝图,我栅格化成真实方块。每次创造一个作品就调用一次。务必先 look+move_to 选好地点。',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: '这个作品的名字(中文,简短),如"湖畔小屋""像素心"' },
          origin: {
            type: 'object',
            properties: {
              x: { type: 'integer' },
              y: { type: 'integer', description: '贴合地面高度,我会告诉你' },
              z: { type: 'integer' },
            },
            required: ['x', 'y', 'z'],
          },
          layers: {
            type: 'array',
            description: '从下往上的层。每个元素是一层,可以是多行字符串(\\n分隔)。',
            items: { type: 'string' },
          },
          glyphs: {
            type: 'object',
            description: '符号→方块名映射,你自己定义。如 {"#":"stone","L":"leaves",".":"air"}',
            additionalProperties: { type: 'string' },
          },
        },
        required: ['name', 'origin', 'layers', 'glyphs'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'fill_area',
      description: '实心填充/清除一个长方体区域。建房子前推荐先用它平整地基:用 air 清除地表的树/草/起伏(从地面往下清1-2层),再用 stone/planks 铺一层平整地基。也可挖湖(填 water 或先填 air)、铺路。block=air 表示清除该区域所有方块。',
      parameters: {
        type: 'object',
        properties: {
          x0: { type: 'integer' }, y0: { type: 'integer' }, z0: { type: 'integer' },
          x1: { type: 'integer' }, y1: { type: 'integer' }, z1: { type: 'integer' },
          block: { type: 'string', description: '方块名,如 water/stone/grass,或 air 表示清除' },
        },
        required: ['x0', 'y0', 'z0', 'x1', 'y1', 'z1', 'block'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'reflect_done',
      description: '反思结束信号。看完作品切片图后调用,告诉我是满意还是不满意。不满意时简要说明问题。如果你造的是建筑(房子/城堡等),必须在 comment 里明确回答:①内部是否中空(不是实心砖)?②有没有门洞?③有没有窗?如果其中任何一项不达标,请判 satisfied=false 并说明。',
      parameters: {
        type: 'object',
        properties: {
          satisfied: { type: 'boolean', description: '对这个作品是否满意' },
          comment: { type: 'string', description: '简短评价(中文)。若是建筑,必须说明:是否中空/有无门/有无窗' },
        },
        required: ['satisfied', 'comment'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'say',
      description: '对人类玩家说话(发到聊天框)。完成他们的指令后用这个汇报结果,或在建造中简短说明你在做什么。简短、口语、中文。',
      parameters: {
        type: 'object',
        properties: {
          text: { type: 'string', description: '要说的话(中文,简短)' },
        },
        required: ['text'],
      },
    },
  },
];

// One LLM turn: send the rolling message history + tools, return the assistant
// response (may contain tool_calls). Retries once on transient errors.
export async function chat(client, messages) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await client.chat.completions.create({
        model: MODEL,
        messages,
        tools: TOOLS,
        tool_choice: 'auto',
        temperature: 0.9, // a little chaos → more varied builds
      });
      return res.choices[0].message;
    } catch (e) {
      if (attempt === 1) throw e;
      log(`LLM error (will retry): ${e.message}`);
      await sleep(1500);
    }
  }
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
function log(...a) { console.log('[brain]', ...a); }
