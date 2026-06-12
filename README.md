# ⛏ Voxel Multiplayer Demo (Three.js + Cloudflare)

A browser-based Minecraft-style voxel game with real-time multiplayer on the
Cloudflare stack.

- **Frontend** — single-file Three.js game (`index.html`): procedural terrain,
  first-person movement, swimming, block place/break, fishing, inventory.
- **Backend** — Cloudflare **Worker** (`worker/`) with a **Durable Object**
  (`GameRoom`) per room, using **WebSockets** (hibernation API) for low-latency
  sync. Block edits are persisted in Durable Object storage, so the shared
  world survives restarts.

The world is generated client-side from a fixed seed, so every player computes
the identical terrain; the server only stores and relays the *diff* (player
block edits) plus live player positions. Single-player still works fully
offline — if no server is reachable, the game shows `⚡ offline` and plays
exactly as before.

## Project layout

```
public/
  index.html        the game (frontend + net layer)
serve.py            offline single-player dev server (no multiplayer)
worker/
  wrangler.toml     Worker config (Durable Object + static assets)
  src/index.js      Worker + GameRoom Durable Object
```

## Local development (multiplayer)

Requires Node 18+.

```sh
cd worker
npx wrangler dev          # serves the game + WebSocket DO at http://localhost:8787
```

Open http://localhost:8787 in two browser windows — you should see each other.

## Deploy

### Option A — one command (recommended)

The Worker serves the frontend as static assets, so a single deploy gives you a
complete public URL:

```sh
cd worker
npx wrangler login        # first time only
npx wrangler deploy
```

Output ends with your URL, e.g. `https://mc-demo.<your-subdomain>.workers.dev`.
Share it — everyone lands in the same shared room.

### Option B — Cloudflare Pages frontend + Worker backend

Deploy the Worker first (it hosts the WebSocket endpoint), then publish the
frontend to Pages:

```sh
cd worker && npx wrangler deploy && cd ..
npx wrangler pages deploy public --project-name=mc-demo
```

Then open the Pages URL with the server override:

```
https://mc-demo.pages.dev/?server=wss://mc-demo.<your-subdomain>.workers.dev
```

(or hardcode your Worker URL in `serverURL()` in `index.html`).

## Rooms

One shared room (`main`) by default. Append `?room=anything` to the URL to get
an isolated world — each room name maps to its own Durable Object with its own
edit history.

## Protocol

JSON over one WebSocket per client (`/ws?room=<name>`):

| direction | message | purpose |
|---|---|---|
| → | `{t:'join', name, x,y,z,yaw,pitch}` | join room |
| ← | `{t:'init', id, players[], edits[], animals[]}` | your id, current players, world diff, animal states |
| → | `{t:'pos', x,y,z,yaw,pitch}` | sent ~12/s while moving |
| ← | `{t:'pos', id, …}` | another player moved |
| ⇄ | `{t:'block', x,y,z,b}` | block placed (`b`>0) or broken (`b`=0) |
| ← | `{t:'pjoin'/'pleave', id, …}` | player joined / left |
| ← | `{t:'anim', a:[[id,x,y,z,yaw],…]}` | animal updates, 5/s while the room is occupied |

## Animals

Passive animals (sheep, cows, pigs, chickens) spawn in small herds on grass.
The **Durable Object simulates them server-side** — the terrain function is
mirrored in the Worker (it's pure math from a fixed seed), so the server does
terrain-aware wandering (avoiding water and steep cliffs) without storing the
voxel grid. The sim ticks at 5 Hz only while players are connected; herd state
is persisted to DO storage when the room empties. Offline, the client runs the
identical AI locally. Known v1 limitation: server-side animals ignore
player-built blocks and tree trunks.

## Crafting & progression

Breaking blocks drops items into the (localStorage-persisted) inventory:
wood, planks, stone, dirt, sand. Press **E** for the inventory + crafting
panel. Recipes: `1 wood → 4 planks`, `2 planks → 4 sticks`,
`3 sticks + 2 planks → fishing rod`. The fishing rod must be crafted before
it can be used — chop one tree log and you have exactly enough. Crafting is
client-side (inventory is local); the single `craft()` entry point and shared
`RECIPES` table are structured so a `{t:'craft', id}` round-trip to the
GameRoom can make it server-authoritative later.

## Roadmap ideas

- Multiple named rooms with a lobby UI (rooms already work via `?room=`)
- Move world saves to **R2** (snapshots) or **D1** (queryable edits) once the
  edit log grows large
- Chat, player skins/models, action animations (mining swing, fishing casts)
- Auth (Cloudflare Access or Turnstile + signed session tokens)
