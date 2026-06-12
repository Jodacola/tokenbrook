// Frontend for the Tokenbrook Vale installation. Connects to the server's SSE stream,
// applies a snapshot then live deltas, and renders one top-down "office" per
// Claude Code session with characters (subagents) walking in, sitting to work,
// and leaving. Offices get carpet, walls, a cluttered back counter, desks,
// laptops and chairs when the manifest provides an office atlas. Pure PixiJS
// v8 from a CDN; no build step, no deps.
import * as PIXI from 'https://cdn.jsdelivr.net/npm/pixi.js@8/dist/pixi.min.mjs';

// ---- layout constants (world pixels; sprites are drawn at native 32x50) ------
const COLS = 5;            // desk columns per office
const ROWS = 2;            // desk rows per office (capacity = COLS*ROWS desks)
const SEAT_DX = 64;        // cell width: fits a 58px-wide desk with a small gutter
const SEAT_DY = 88;        // cell height: desk + seated character + chair
const ROOM_PAD = 16;
const LANE_W = 28;         // walking lane between each side wall and the desk block
const ROOM_TOP = 148;      // headroom for the back wall + counter, the label,
                           // and the lead's desk and chair
const COUNTER_Y = 26;      // countertop band top; the back wall peeks above it
const DOOR_HALF = 18;      // front-wall gap half-width around the doorway
const ROOM_W = COLS * SEAT_DX + (ROOM_PAD + LANE_W) * 2;
const ROOM_H = ROOM_TOP + ROWS * SEAT_DY + ROOM_PAD;
const PLOT = 96;               // green-space buffer around each office's walls
const OFFICE_GAP = PLOT * 2;   // adjacent plots touch, so paths join up
const WALK_SPEED = 0.055;  // px per ms
const DESK_DY = 34;        // desk bottom edge sits this far above the seat point
const CHAIR_DY = 4;        // chair bottom edge sits this far below the seat point
const SIT_DX = 12;         // chair/laptop/character sit point: tucked this far right
const SIT_DY = -16;        // ...and up against the desk, relative to the cell anchor
const SIT_STAGE_MS = 400;  // duration of each stage of the sit-down sequence
const FADE_MS = 400;       // characters fade in at the door and out on the way off

const DIRS = ['up', 'left', 'down', 'right'];

// ---- boot --------------------------------------------------------------------
const manifest = await fetch('assets/manifest.json').then(r => r.json());
const COUNT = manifest.characters.count;
const WALK_FPS = manifest.characters.poses.walking.fps || 8;

const app = new PIXI.Application();
await app.init({ background: '#468232', resizeTo: window, antialias: false });
document.body.appendChild(app.canvas);

const sheet = await PIXI.Assets.load('assets/' + manifest.characters.atlas);
// Crisp pixel art: never smooth when scaled.
sheet.textureSource.scaleMode = 'nearest';

// Optional office furniture atlas (carpet, desks, laptops, chairs). When the
// manifest has no office entry we fall back to the bare Graphics rooms.
const OFFICE = manifest.office || null;
let officeSheet = null;
if (OFFICE) {
  officeSheet = await PIXI.Assets.load('assets/' + OFFICE.atlas);
  officeSheet.textureSource.scaleMode = 'nearest';
}

const world = new PIXI.Container();
// Offices sit at zIndex 0; the west-bank scenery strip slides under them
// (-10) and its trail-junction corner tiles over them (10). Pixi's sort is
// stable, so equal-z offices keep their insertion order as before.
world.sortableChildren = true;
app.stage.addChild(world);

const hud = {
  offices: document.getElementById('t-offices'),
  chars: document.getElementById('t-chars'),
  conn: document.getElementById('t-conn'),
};

// ---- client world model ------------------------------------------------------
// offices: Map<officeId, Office>; insertion order drives the grid layout.
//   Office = { id, lead, leadSprite, container, chars: Map<charId, Char>,
//              seats: Set<int>, furn: Furniture[], leadFurn: Furniture }
//   Char   = { id, lookIdx, sprite, x, y, path, trail, seat, state, stage,
//              stageT, leaving, fade, fadingOut, animKey }
//   Char.path: queue of waypoints still ahead; Char.trail: waypoints already
//   reached, kept so a mid-walk leaver can retrace their steps to the door.
//   Char.fade: in-flight alpha tween { from, to, t, dur? }; fade-in starts on
//   spawn, fade-out (fadingOut) on the final hop toward the despawn point.
//   Char.state: 'walking' → 'sitting-seq' (timed turn-around) → 'working'
//               → 'leaving-seq' (the reverse turn) → 'walking' (out the door)
//   Overflow chars (Char.upstairs: seat index past the desk count) skip the
//   desks: they walk to the inner stairs, fade out climbing them, and park in
//   state 'upstairs' (invisible, on the unseen upper floor) until they leave,
//   when they fade back in walking down and head out the door.
//   Furniture = { desk, laptop, chair, handle, y } (sprites; only when OFFICE)
const offices = new Map();

function lookToIdx(look) {
  const n = parseInt(look, 10);
  return (Number.isFinite(n) ? n : 0) % COUNT;
}

// A stable-ish hash of an opaque id, so per-office picks survive reloads.
function hashStr(s) {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
  return h;
}
function hashIdx(s) { return hashStr(s) % COUNT; } // lead character look

// Small seeded PRNG for the per-office random picks (walls, cabinets,
// clutter); seeding from the office id keeps them stable across reloads.
function mulberry32(seed) {
  return function () {
    seed = (seed + 0x6D2B79F5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function seatPos(i) {
  const col = i % COLS;
  const row = Math.floor(i / COLS) % ROWS;
  return {
    x: ROOM_PAD + LANE_W + SEAT_DX / 2 + col * SEAT_DX,
    y: ROOM_TOP + SEAT_DY / 2 + row * SEAT_DY,
  };
}
// Where a character actually sits: offset toward the desk. Bare rooms (no
// furniture atlas) keep the plain cell center.
function sitPos(i) {
  const p = seatPos(i);
  return OFFICE ? { x: p.x + SIT_DX, y: p.y + SIT_DY } : p;
}

const doorPos = { x: ROOM_W / 2, y: ROOM_H };          // bottom-center doorway
const spawnPos = { x: ROOM_W / 2, y: ROOM_H + 34 };    // just outside the door
const leadPos = { x: ROOM_W / 2, y: 114 };             // below the lead's desk

// Inner-stairs geometry (top-right of the floorplan, anchored bottom-right).
// The art climbs from a foot at its bottom-left to its top-right corner, so
// `foot`/`top` are the two ends of the walkable diagonal. Waypoints flagged
// stairZ pin the walker's zIndex to `z` (just over the stair sprite) so the
// staircase's side wall doesn't hide them as their y rises past its bottom
// edge. The top waypoint's fadeOut makes the climb double as a despawn ramp.
const STAIRS = OFFICE && OFFICE.stairs ? (() => {
  const right = ROOM_W - OFFICE.borders.w;
  const bottom = ROOM_TOP - 48;
  return {
    x: right, y: bottom,
    foot: { x: right - OFFICE.stairs.w + 10, y: bottom - 2, stairZ: true },
    top: { x: right - 8, y: bottom - OFFICE.stairs.h + 20, stairZ: true, fadeOut: true },
    z: bottom + 1,
  };
})() : null;
const CLIMB_MS = STAIRS
  ? Math.hypot(STAIRS.top.x - STAIRS.foot.x, STAIRS.top.y - STAIRS.foot.y) / WALK_SPEED
  : 0;

// ---- walking lanes -------------------------------------------------------------
// Characters never cut diagonally through the furniture. They come in the door,
// follow the walkway behind the front row's chairs, take a side lane up past the
// front row when their seat is in a deeper row, then walk the corridor behind
// their own row's chairs and step up into the seat. Leaving retraces the route.
const LANE_L = (ROOM_PAD + LANE_W) / 2 + 2;  // lane centers: clear of walls and desks
const LANE_R = ROOM_W - LANE_L;
const CORRIDOR_DY = 8;  // a row's corridor runs this far below its cell anchors
function corridorY(row) { return ROOM_TOP + SEAT_DY / 2 + row * SEAT_DY + CORRIDOR_DY; }

function entryPath(seat) {
  const s = sitPos(seat);
  const row = Math.floor(seat / COLS) % ROWS;
  const bottomY = corridorY(ROWS - 1);          // walkway just inside the door
  const pts = [{ x: doorPos.x, y: bottomY }];
  if (row < ROWS - 1) {
    const laneX = s.x < ROOM_W / 2 ? LANE_L : LANE_R; // whichever side is closer
    pts.push({ x: laneX, y: bottomY }, { x: laneX, y: corridorY(row) });
  }
  pts.push({ x: s.x, y: corridorY(row) }, { x: s.x, y: s.y });
  return pts;
}

function exitPath(seat) {
  const pts = entryPath(seat);
  pts.pop();      // they're already at the seat; first hop is down to the corridor
  pts.reverse();
  pts.push({ ...spawnPos });
  return pts;
}

// Overflow characters (no free desk) head for the inner stairs instead: in the
// door, up the right-hand lane past the desk block, then over to the foot of
// the staircase and up its diagonal, fading out across the climb. Leaving
// reverses the route, fading in on the way down.
function upstairsEntryPath() {
  const bottomY = corridorY(ROWS - 1);
  return [
    { x: doorPos.x, y: bottomY },
    { x: LANE_R, y: bottomY },
    { x: LANE_R, y: STAIRS.foot.y + 8 },
    { ...STAIRS.foot },
    { ...STAIRS.top },
  ];
}

function upstairsExitPath() {
  const bottomY = corridorY(ROWS - 1);
  return [
    { ...STAIRS.foot },
    // stepping off the foot, their body still overlaps the staircase art and
    // their feet are above its bottom edge — keep the over-the-stairs pin
    // until this hop lands them clear of it
    { x: LANE_R, y: STAIRS.foot.y + 8, stairZ: true },
    { x: LANE_R, y: bottomY },
    { x: doorPos.x, y: bottomY },
    { ...spawnPos },
  ];
}

function makeSprite(lookIdx, pose, dir) {
  const sp = new PIXI.AnimatedSprite(sheet.animations[`c${lookIdx}_${pose}_${dir}`]);
  sp.anchor.set(0.5, 1);          // feet at the position point
  sp.roundPixels = true;
  return sp;
}

function setAnim(c, pose, dir) {
  const key = `c${c.lookIdx}_${pose}_${dir}`;
  if (c.animKey === key) return;
  c.animKey = key;
  c.sprite.textures = sheet.animations[key];
  if (pose === 'walking') {
    c.sprite.animationSpeed = WALK_FPS / 60;
    c.sprite.play();
  } else {
    c.sprite.gotoAndStop(0);
  }
}

// ---- office furniture ----------------------------------------------------------
// Layering inside an office uses sortableChildren + zIndex ≈ screen y, so things
// lower on screen draw over things above them. Fixed slots: bg -2, carpet -1,
// label 10000; the back wall, counter band and front wall sort at their bottom
// edges like everything else. Per cell: desk/laptop at the desk's bottom y, the chair flips
// between seatY-1 (under the character, who sits at zIndex seatY) and seatY+1
// (over the character) depending on which way they face.

// One carpet pattern per office, stable across reloads (hash of the office id).
function carpetTexture(officeId) {
  const idx = hashStr(officeId) % OFFICE.carpets.count;
  return officeSheet.textures[OFFICE.carpets.prefix + String(idx).padStart(2, '0')];
}

// ---- walls, counter & clutter --------------------------------------------------
// Wall art comes in three parts: a left cap, a tile-able middle, and a right
// cap. One strip = cap + TilingSprite + cap spanning [x0, x1) at height y.
function addWallStrip(container, tex, x0, x1, y, z) {
  const left = new PIXI.Sprite(tex.left);
  const right = new PIXI.Sprite(tex.right);
  const mid = new PIXI.TilingSprite({
    texture: tex.mid,
    width: x1 - x0 - left.width - right.width,
    height: tex.mid.height,
  });
  left.x = x0; mid.x = x0 + left.width; right.x = x1 - right.width;
  for (const sp of [left, mid, right]) {
    sp.y = y; sp.zIndex = z; sp.roundPixels = true;
    container.addChild(sp);
  }
}

function wallTextures(prefix, variant) {
  const t = officeSheet.textures;
  return {
    left: t[`${prefix}${variant}_left`],
    mid: t[`${prefix}${variant}_mid`],
    right: t[`${prefix}${variant}_right`],
  };
}

// Back wall: one random color per office, spanning the full room width.
// The counter band overlaps its lower half.
function addBackWall(container, id) {
  const w = OFFICE.walls;
  const variant = String(hashStr('wall:' + id) % w.count).padStart(2, '0');
  addWallStrip(container, wallTextures(w.prefix, variant), 0, ROOM_W, 0, w.h);
}

// External wall: the building's outer face along the bottom edge, in two
// sections that leave the doorway clear. Drawn over anything inside the room
// (its zIndex is below every walker's despawn point).
function addFrontWall(container, id) {
  const w = OFFICE.extWalls;
  const color = w.colors[hashStr('ewall:' + id) % w.colors.length];
  const tex = wallTextures(w.prefix, color);
  const y = ROOM_H - w.h + 6;  // slight overhang past the floor's bottom edge
  addWallStrip(container, tex, 0, doorPos.x - DOOR_HALF, y, ROOM_H + 6);
  addWallStrip(container, tex, doorPos.x + DOOR_HALF, ROOM_W, y, ROOM_H + 6);
}

// Thin trim capping the walls: a frame around the whole office — across the
// top of the back wall, down the inside of the left/right edges, and along
// the top of the front wall's two sections, breaking at the doorway. Drawn
// over the wall art it caps.
function addBorders(container) {
  const b = OFFICE.borders;
  const z = ROOM_H + 7;  // over every wall; nothing dynamic reaches the edges
  const tex = (name) => officeSheet.textures[b.prefix + name];
  const put = (texture, x, y, w, h) => {
    const sp = (w || h)
      ? new PIXI.TilingSprite({ texture, width: w || texture.width, height: h || texture.height })
      : new PIXI.Sprite(texture);
    sp.x = x; sp.y = y; sp.zIndex = z; sp.roundPixels = true;
    container.addChild(sp);
  };
  const c = b.w;                                 // corner size = trim thickness
  const capW = tex('top-wall-left-cap').width;
  const capH = tex('left-wall-top-cap').height;
  const frontY = ROOM_H - OFFICE.extWalls.h + 6; // front wall's top edge

  // top edge: corner, cap, tiled run, cap, corner
  put(tex('top-left-corner'), 0, 0);
  put(tex('top-wall-left-cap'), c, 0);
  put(tex('top-wall-center-tile'), c + capW, 0, ROOM_W - 2 * (c + capW), 0);
  put(tex('top-wall-right-cap'), ROOM_W - c - capW, 0);
  put(tex('top-right-corner'), ROOM_W - c, 0);

  // left/right edges: cap, tiled run, cap, between the corners
  for (const side of ['left', 'right']) {
    const x = side === 'left' ? 0 : ROOM_W - c;
    put(tex(`${side}-wall-top-cap`), x, c);
    put(tex(`${side}-wall-center-tile`), x, c + capH, 0, frontY - c - 2 * capH);
    put(tex(`${side}-wall-bottom-cap`), x, frontY - capH);
  }

  // bottom edge: two runs matching the front wall, capped at the doorway
  put(tex('bottom-left-corner'), 0, frontY);
  put(tex('bottom-left-cap'), c, frontY);
  put(tex('bottom-center-tile'), c + capW, frontY, doorPos.x - DOOR_HALF - c - 2 * capW, 0);
  put(tex('bottom-right-cap'), doorPos.x - DOOR_HALF - capW, frontY);
  put(tex('bottom-left-cap'), doorPos.x + DOOR_HALF, frontY);
  put(tex('bottom-center-tile'), doorPos.x + DOOR_HALF + capW, frontY,
      ROOM_W - c - 2 * capW - doorPos.x - DOOR_HALF, 0);
  put(tex('bottom-right-cap'), ROOM_W - c - capW, frontY);
  put(tex('bottom-right-corner'), ROOM_W - c, frontY);
}

// Counter along the back wall: a capped countertop strip over a row of
// randomly assorted under-counter units (drawers are one column wide,
// cabinets a left+right door pair).
function addCounter(container, id) {
  const c = OFFICE.counter;
  const t = officeSheet.textures;
  const underY = COUNTER_Y + c.h;
  const z = underY + c.h;  // the whole band sorts at its bottom edge
  const rng = mulberry32(hashStr('counter:' + id));
  const cols = Math.floor(ROOM_W / c.w);
  let col = 0;
  while (col < cols) {
    const cabinet = col + 1 < cols && rng() < 0.5;
    for (const name of cabinet ? [c.cabinetLeft, c.cabinetRight] : [c.drawers]) {
      const sp = new PIXI.Sprite(t[name]);
      sp.x = col * c.w; sp.y = underY;
      sp.zIndex = z; sp.roundPixels = true;
      container.addChild(sp);
      col++;
    }
  }
  if (cols * c.w < ROOM_W) {
    // the row doesn't divide evenly; right-align one more unit over the gap
    const sp = new PIXI.Sprite(t[c.drawers]);
    sp.x = ROOM_W - c.w; sp.y = underY;
    sp.zIndex = z; sp.roundPixels = true;
    container.addChild(sp);
  }
  addWallStrip(container, { left: t[c.left], mid: t[c.tile], right: t[c.right] },
               0, ROOM_W, COUNTER_Y, z);
  if (OFFICE.clutter) addClutter(container, id, z + 1);
}

// 1-4 random props scattered along the countertop.
function addClutter(container, id, z) {
  const rng = mulberry32(hashStr('clutter:' + id));
  const n = 1 + Math.floor(rng() * 4);
  const pool = [...OFFICE.clutter.frames];
  for (let i = 0; i < n && pool.length; i++) {
    const name = pool.splice(Math.floor(rng() * pool.length), 1)[0];
    const sp = new PIXI.Sprite(officeSheet.textures[name]);
    sp.anchor.set(0.5, 1);
    sp.x = Math.round(24 + rng() * (ROOM_W - 48));
    sp.y = COUNTER_Y + 16;  // frames are bbox-trimmed: bottom edge = art bottom
    sp.zIndex = z; sp.roundPixels = true;
    container.addChild(sp);
  }
}

// ---- outdoor plot ----------------------------------------------------------
// Each office owns a PLOT-wide ring of green space around its walls (the map
// background is the same green as the terrain grass, so only the details are
// drawn). A dirt path crosses the plot 64px below the office and a short stub
// climbs from it to the entrance steps. The "dirt-to-grass-{side}" edge tiles
// are mostly grass with a dirt fringe on the named side, so they're laid with
// the fringe facing the path and their grass bodies melt into the background.
function addPlot(container, id) {
  const T = OFFICE.terrain;
  const tile = T.tile;
  const rng = mulberry32(hashStr('plot:' + id));
  const pick = (arr) => arr[Math.floor(rng() * arr.length)];
  const tex = (name) => officeSheet.textures[T.prefix + name];
  const edge = (side) => T.edgePrefix + side;

  const put = (name, x, y, z = -5) => {
    const sp = new PIXI.Sprite(tex(name));
    sp.x = x; sp.y = y; sp.zIndex = z; sp.roundPixels = true;
    container.addChild(sp);
  };
  // Bushes anchor at their bottom-center and y-sort like the walkers do.
  // `clampW` keeps a bush's full width inside [0, clampW] (the wall strip).
  // `yIsCenter` treats y as the bush's center instead of its bottom edge.
  const bush = (name, x, y, clampW, yIsCenter) => {
    const sp = new PIXI.Sprite(tex(name));
    sp.anchor.set(0.5, 1);
    if (clampW) x = Math.min(Math.max(x, sp.width / 2), clampW - sp.width / 2);
    sp.x = Math.round(x);
    sp.y = Math.round(yIsCenter ? y + sp.height / 2 : y);
    sp.zIndex = sp.y; sp.roundPixels = true;
    container.addChild(sp);
  };

  // Path columns align to the door so the stub lands dead-center on it; the
  // row overhangs the plot by a few px, landing on the neighbor's own path.
  const stubX = doorPos.x - tile / 2;
  const cols = [];
  for (let x = stubX; x > -PLOT - tile; x -= tile) cols.push(x);
  for (let x = stubX + tile; x < ROOM_W + PLOT; x += tile) cols.push(x);

  // Stub from the entrance steps down through the bush strip to the path.
  put(pick(T.dirt), stubX, ROOM_H);
  put(edge('right'), stubX - tile, ROOM_H);
  put(edge('left'), stubX + tile, ROOM_H);

  // Path band: edging row, dirt row (its top edge 64px below the office),
  // edging row. The stub punches through the top edging via corner tiles.
  const yEdgeTop = ROOM_H + tile;
  const yDirt = ROOM_H + 2 * tile;
  const yEdgeBot = ROOM_H + 3 * tile;
  for (const x of cols) {
    if (x === stubX) put(pick(T.dirt), x, yEdgeTop);
    else if (x === stubX - tile) put(edge('bottom-right'), x, yEdgeTop);
    else if (x === stubX + tile) put(edge('bottom-left'), x, yEdgeTop);
    else put(edge('bottom'), x, yEdgeTop);
    put(pick(T.dirt), x, yDirt);
    put(edge('top'), x, yEdgeBot);
  }

  // Bushes hugging the strip directly below the front wall (doorway kept
  // clear): centers constrained to the 32px band under the wall, so they
  // read as planted in front of the building rather than climbing it.
  const nBushes = 4 + Math.floor(rng() * 4);
  for (let i = 0; i < nBushes; i++) {
    const x = 16 + rng() * (ROOM_W - 32);
    if (Math.abs(x - doorPos.x) < DOOR_HALF + tile) continue;
    const name = rng() < 0.25 ? pick(T.bigBushes) : pick(T.smallBushes);
    bush(name, x, ROOM_H + rng() * tile, ROOM_W, true);
  }

  // Grass texture + small bushes scattered through the rest of the ring.
  // The top 2 tiles of the plot stay clear: the neighbor above's path edging
  // reaches into them, and these opaque tiles would punch holes in its fringe.
  const nScatter = 24 + Math.floor(rng() * 12);
  const yMin = -PLOT + 2 * tile + 8;
  for (let i = 0; i < nScatter; i++) {
    const x = -PLOT + tile / 2 + rng() * (ROOM_W + 2 * PLOT - tile); // center
    const y = yMin + rng() * (ROOM_H + 2 * PLOT - 2 * tile - 8);     // bottom
    // keep clear of the office + wall strip, and of the path band
    if (x > -24 && x < ROOM_W + 24 && y > -4 && y < ROOM_H + 40) continue;
    if (y > ROOM_H + tile && y < yEdgeBot + 2 * tile) continue;
    if (rng() < 0.35) bush(pick(T.smallBushes), x, y);
    // grass z must sit below every bush's y-sorted zIndex (>= -PLOT)
    else put(pick(T.grass), Math.round(x - tile / 2), Math.round(y - tile), -PLOT - tile);
  }
}

// ---- west bank -----------------------------------------------------------
// Permanent parkland west of the grid (reflow always fills the leftmost
// column first, so every occupied row has an office — and a trail — on this
// edge): a vertical dirt path the horizontal trails tee into, a forest band,
// a brook fed by a waterfall beside the top office row, and a deeper forest
// west of the water. The strip is static; only the trail junctions follow
// the grid (see layJunctions).
const ROW_PITCH = ROOM_H + OFFICE_GAP;  // y distance between office rows
const WB = OFFICE && OFFICE.terrain && OFFICE.terrain.trees?.length ? (() => {
  const tile = OFFICE.terrain.tile;
  // the trails' westmost tile: addPlot marches its columns out from the door
  // stub, so retrace that walk to land on the same 32px grid
  let trailEndX = doorPos.x - tile / 2;
  while (trailEndX - tile > -PLOT - tile) trailEndX -= tile;
  return {
    tile, trailEndX,
    // The path's dirt column sits two tiles west of the trail ends, leaving a
    // bridge column between them (filled per-row by layJunctions) so office
    // plot shrubbery — which reaches to -PLOT — stays clear of the path edge.
    pathX: trailEndX - 2 * tile,
    brookX: trailEndX - 11 * tile,  // the brook's resting (offset-0) west column
    top: -2 * ROW_PITCH,            // scenery reaches ~2 office heights up...
    bottom: 10 * ROW_PITCH,         // ...and ~10 down
  };
})() : null;

const scenery = new PIXI.Container();   // ground, water, trees
scenery.sortableChildren = true;
scenery.zIndex = -10;
const junctions = new PIXI.Container(); // trail-into-path corner tiles
junctions.zIndex = 10;

function addWestBank() {
  const T = OFFICE.terrain;
  const { tile, pathX, brookX, top, bottom } = WB;
  const rng = mulberry32(hashStr('westbank'));
  const pick = (arr) => arr[Math.floor(rng() * arr.length)];
  const tex = (name) => officeSheet.textures[T.prefix + name];
  const edge = (side) => T.edgePrefix + side;
  const water = (side) => T.waterEdgePrefix + side;
  const GROUND = top - 2;  // under every y-sorted tree/bush (their z >= top)

  const put = (name, x, y, z = GROUND) => {
    const sp = new PIXI.Sprite(tex(name));
    sp.x = x; sp.y = y; sp.zIndex = z; sp.roundPixels = true;
    scenery.addChild(sp);
  };

  // Vertical path: a dirt column with rounded grass caps at both ends — a
  // "{bottom,top}" fringe tile over the dirt column, flanked by the convex
  // "grass-to-dirt" corner arcs that close off the side fringes. The east
  // edging tiles get overlaid with junction bridges where office trails tee
  // in (layJunctions).
  const cap = (side) => T.dirtCapPrefix + side;
  put(cap('top-left'), pathX - tile, top);
  put(edge('bottom'), pathX, top);
  put(cap('top-right'), pathX + tile, top);
  let y = top + tile;
  for (; y < bottom; y += tile) {
    put(edge('right'), pathX - tile, y);
    put(pick(T.dirt), pathX, y);
    put(edge('left'), pathX + tile, y);
  }
  put(cap('bottom-left'), pathX - tile, y);
  put(edge('top'), pathX, y);
  put(cap('bottom-right'), pathX + tile, y);

  // Brook: a three-tile ribbon of water that meanders a tile east or west in
  // gentle reaches (a seeded random walk, held straight near the waterfall).
  // At the waterfall it breaks in two: the upper leg terminates in a
  // five-tile pool at the crest, the lower leg starts from a matching plunge
  // pool at the splash, and the falls art bridges the grass gap between them.
  // Each row's tiles are derived from how far the water extends in the rows
  // above and below; right-angle fringe meetings at bends and pool joins use
  // the concave "water-to-grass" elbow tiles.
  const wfY = 16;                                    // waterfall top edge
  const wfElbow = (corner) => T.waterElbowPrefix + corner;
  const N = Math.ceil((bottom - top) / tile);        // brook rows
  const rowY = (i) => top + i * tile;
  const inBand = (i, y0, y1) => rowY(i) >= y0 && rowY(i) < y1;
  const offs = [];
  let o = 0, aim = 0, run = 0, hold = 0;
  for (let i = 0; i < N; i++) {
    if (inBand(i, wfY - 220, wfY + 330)) aim = 0;    // straight past the falls
    else if (run-- <= 0) { aim = Math.floor(rng() * 3) - 1; run = 10 + Math.floor(rng() * 12); }
    // one-tile steps, never on back-to-back rows: a shift's elbow tiles need
    // the adjacent rows straight, or opposite concave corners collide
    if (o !== aim && hold-- <= 0) { o += Math.sign(aim - o); hold = 6; }
    offs.push(o);
  }
  // water extent of row i in tile columns relative to brookX, fringes
  // included; null = no water (off the strip, or the gap behind the falls)
  const ext = (i) => {
    if (i < 0 || i >= N) return null;
    if (inBand(i, wfY + 24, wfY + 72)) return null;            // falling column
    const pool = inBand(i, wfY - 88, wfY + 24)                 // crest pool
              || inBand(i, wfY + 72, wfY + 200);               // plunge pool: up
                                                               // under the splash
    return pool ? [offs[i] - 1, offs[i] + 3] : [offs[i], offs[i] + 2];
  };
  const has = (e, c) => !!e && c >= e[0] && c <= e[1];
  for (let i = 0; i < N; i++) {
    const row = ext(i);
    if (!row) continue;
    const [L, R] = row, up = ext(i - 1), dn = ext(i + 1);
    const ry = rowY(i);
    for (let c = L; c <= R; c++) {
      const n = has(up, c), s = has(dn, c), w = c > L, e = c < R;
      let name;
      if (n && s && w && e) {
        // interior: full water unless a diagonal is grass — then the elbow
        // tile whose grass arc faces that corner (named for its water side)
        if (!has(up, c - 1)) name = wfElbow('bottom-right');
        else if (!has(up, c + 1)) name = wfElbow('bottom-left');
        else if (!has(dn, c - 1)) name = wfElbow('top-right');
        else if (!has(dn, c + 1)) name = wfElbow('top-left');
        else name = T.waterCenter;
      }
      else if (n && s && e) name = water('left');
      else if (n && s && w) name = water('right');
      else if (s && w && e) name = water('top');
      else if (n && w && e) name = water('bottom');
      else if (s && e) name = water('top-left');
      else if (s && w) name = water('top-right');
      else if (n && e) name = water('bottom-left');
      else name = water('bottom-right');
      put(name, brookX + c * tile, ry);
    }
  }

  // Waterfall pouring from the crest pool into the plunge pool, animated;
  // both pools peek out a tile on each side of it.
  const wf = new PIXI.AnimatedSprite(T.waterfall.map((f) => tex(f)));
  wf.x = brookX; wf.y = wfY;
  wf.zIndex = GROUND + 1;  // over the water, under the y-sorted trees
  wf.animationSpeed = 8 / 60;
  wf.roundPixels = true;
  wf.play();
  scenery.addChild(wf);

  // Forest bands flanking the brook, marched top to bottom; trees and bushes
  // anchor bottom-center and y-sort, so southern trees overlap northern ones
  // and canopies hang naturally over the water and path fringes beside them.
  const plant = (name, x, y) => {
    const sp = new PIXI.Sprite(tex(name));
    sp.anchor.set(0.5, 1);
    sp.x = Math.round(x); sp.y = Math.round(y);
    sp.zIndex = sp.y; sp.roundPixels = true;
    scenery.addChild(sp);
  };
  const forest = (x0, x1) => {
    for (let y = top + 60; y < bottom; y += 34 + rng() * 84) {
      // uneven spacing and the odd missing tree keep the line from reading
      // as drawn; undergrowth bushes y-sort, grass tufts lie flat
      if (rng() < 0.85) plant(pick(T.trees), x0 + rng() * (x1 - x0), y + rng() * 20 - 10);
      if (rng() < 0.45) plant(pick(rng() < 0.3 ? T.bigBushes : T.smallBushes),
                              x0 + rng() * (x1 - x0), y + 10 + rng() * 30);
      if (rng() < 0.45) put(pick(T.grass), Math.round(x0 + rng() * (x1 - x0)),
                            Math.round(y + rng() * 40), GROUND + 1);
    }
  };
  // sparse strays scattered around the main lines, so the forest tails off
  // instead of stopping at a ruled edge
  const sprinkle = (x0, x1, gap) => {
    for (let y = top + 30 + rng() * gap; y < bottom; y += gap * (0.5 + rng())) {
      plant(pick(T.trees), x0 + rng() * (x1 - x0), y);
    }
  };
  // trunk bands sit clear of the meander's widest reach on either side
  forest(brookX + 4 * tile + 16, pathX - tile - 28);   // between brook and path
  forest(brookX - 5 * tile - 24, brookX - tile - 24);  // west of the brook
  sprinkle(brookX - 10 * tile, brookX - 5 * tile - 40, 260); // fading west
  sprinkle(brookX + 4 * tile + 16, pathX - tile - 28, 420);  // eastern clumps

  world.addChild(scenery, junctions);
}
if (WB) addWestBank();

// The bridge column tying each occupied row's trail into the vertical path:
// the gap tile between the trail ends (drawn by addPlot in office containers
// that move on reflow) and the path's east fringe gets dirt flanked by
// "dirt-to-grass-{bottom,top}-left" corners, whose fringes wrap from the
// trail's edging onto the path's. Re-laid on every reflow.
function layJunctions(rows) {
  if (!WB) return;
  for (const sp of junctions.removeChildren()) sp.destroy();
  const T = OFFICE.terrain;
  const { tile, trailEndX, bottom } = WB;
  const jx = trailEndX - tile;                   // the gap / bridge column
  const put = (name, y) => {
    const sp = new PIXI.Sprite(officeSheet.textures[T.prefix + name]);
    sp.x = jx; sp.y = y; sp.roundPixels = true;
    junctions.addChild(sp);
  };
  for (let r = 0; r < rows; r++) {
    const yTop = r * ROW_PITCH + ROOM_H + tile;  // trail band's top edging row
    if (yTop + 3 * tile > bottom) break;         // past the path's south end
    put(T.edgePrefix + 'bottom-left', yTop);
    put(T.dirt[r % T.dirt.length], yTop + tile);
    put(T.edgePrefix + 'top-left', yTop + 2 * tile);
  }
}

// Entrance steps bridging the office floor and the outside, centered in the
// doorway gap. They sort just below the door's y so walkers cross over them.
function addEntranceSteps(container) {
  const sp = new PIXI.Sprite(officeSheet.textures[OFFICE.steps.frame]);
  sp.anchor.set(0.5, 0);
  sp.x = doorPos.x; sp.y = ROOM_H - 2;
  sp.zIndex = ROOM_H - 8;
  sp.roundPixels = true;
  container.addChild(sp);
}

// Stairs to the upper floor, tucked into the upper-right of the floorplan
// (drawn over the counter band; the walking lanes stay below it).
function addInnerStairs(container) {
  const sp = new PIXI.Sprite(officeSheet.textures[OFFICE.stairs.frame]);
  sp.anchor.set(1, 1);
  sp.x = STAIRS.x;
  sp.y = STAIRS.y;
  sp.zIndex = sp.y;
  sp.roundPixels = true;
  container.addChild(sp);
}

// Desk above the cell anchor; chair, laptop and the character's sit point are
// tucked SIT_DX/SIT_DY toward the desk. The chair's "handle" is a second
// sprite (the right armrest) only shown mid-turn.
function makeFurniture(container, x, y) {
  const t = officeSheet.textures;
  const deskY = y - DESK_DY;
  const sitX = x + SIT_DX, sitY = y + SIT_DY;
  const desk = new PIXI.Sprite(t[OFFICE.desk.frame]);
  desk.anchor.set(0.5, 1);
  desk.x = x; desk.y = deskY; desk.zIndex = deskY;
  const laptop = new PIXI.Sprite(t[OFFICE.laptop.off]);
  laptop.anchor.set(0.5, 0.5);
  laptop.x = sitX; laptop.y = Math.round(deskY - OFFICE.desk.h / 2) + SIT_DY; laptop.zIndex = deskY + 1;
  const chair = new PIXI.Sprite(t[OFFICE.chair.down]);
  chair.anchor.set(0.5, 1);
  chair.x = sitX; chair.y = sitY + CHAIR_DY; chair.zIndex = sitY - 1;
  const handle = new PIXI.Sprite(t[OFFICE.chair.rightHandle]);
  handle.anchor.set(0.5, 1);
  handle.x = sitX; handle.y = sitY + CHAIR_DY; handle.zIndex = sitY + 1;
  handle.visible = false;
  for (const sp of [desk, laptop, chair, handle]) sp.roundPixels = true;
  container.addChild(desk, laptop, chair, handle);
  return { desk, laptop, chair, handle, y: sitY };
}

// Chair pose: 'down' (front view, also the empty look) sits under the character;
// 'right' splits into seat-under + armrest-over; 'up' (back view) covers them.
function setChair(f, mode) {
  const t = officeSheet.textures;
  f.handle.visible = false;
  if (mode === 'right') {
    f.chair.texture = t[OFFICE.chair.rightChair];
    f.chair.zIndex = f.y - 1;
    f.handle.visible = true;
  } else if (mode === 'up') {
    f.chair.texture = t[OFFICE.chair.up];
    f.chair.zIndex = f.y + 1;
  } else {
    f.chair.texture = t[OFFICE.chair.down];
    f.chair.zIndex = f.y - 1;
  }
}

function setLaptop(f, on) {
  f.laptop.texture = officeSheet.textures[on ? OFFICE.laptop.on : OFFICE.laptop.off];
}

// Seats past capacity only happen when the atlas lacks stairs (overflow chars
// go upstairs otherwise); they wrap onto the same positions (see seatPos), so
// their furniture is shared too.
function seatFurn(o, seat) {
  return o.furn ? o.furn[seat % (COLS * ROWS)] : null;
}

// ---- office lifecycle --------------------------------------------------------
function drawRoom(g) {
  g.clear();
  if (OFFICE) {
    // the wall sprites bound the room; just a base coat under the carpet
    // (the entrance steps mark the doorway, no notch needed)
    g.rect(0, 0, ROOM_W, ROOM_H).fill(0x23262d);
  } else {
    // bare fallback room: outlined floor with desk row guides
    g.roundRect(0, 0, ROOM_W, ROOM_H, 8).fill(0x23262d).stroke({ width: 2, color: 0x363b45 });
    for (let r = 0; r < ROWS; r++) {
      const y = ROOM_TOP + r * SEAT_DY + SEAT_DY - 12;
      g.moveTo(ROOM_PAD, y).lineTo(ROOM_W - ROOM_PAD, y).stroke({ width: 1, color: 0x2c313a });
    }
    // doorway
    g.rect(doorPos.x - 12, ROOM_H - 3, 24, 6).fill(0x14161a);
  }
}

function ensureOffice(id, lead) {
  let o = offices.get(id);
  if (o) {
    if (lead) o.lead = lead;
    applyLead(o);
    return o;
  }
  const container = new PIXI.Container();
  const bg = new PIXI.Graphics();
  drawRoom(bg);
  bg.zIndex = -2;
  container.addChild(bg);

  if (OFFICE) {
    // y-sorted children so walkers pass in front of / behind furniture correctly
    container.sortableChildren = true;
    // carpet fills the whole floor, beneath everything else
    const carpet = new PIXI.TilingSprite({
      texture: carpetTexture(id),
      width: ROOM_W,
      height: ROOM_H,
    });
    carpet.zIndex = -1;
    container.addChild(carpet);
    if (OFFICE.terrain) addPlot(container, id);
    if (OFFICE.walls) addBackWall(container, id);
    if (OFFICE.counter) addCounter(container, id);
    if (OFFICE.stairs) addInnerStairs(container);
    if (OFFICE.extWalls) addFrontWall(container, id);
    if (OFFICE.borders) addBorders(container);
    if (OFFICE.steps) addEntranceSteps(container);
  }

  const label = new PIXI.Text({
    text: '#' + id.slice(0, 6),
    style: { fill: 0x333333, fontFamily: 'monospace', fontSize: 10 },
  });
  label.x = 12; label.y = 11;
  label.zIndex = 10000;
  container.addChild(label);

  // Working-agent tally, right-aligned opposite the id label.
  const countLabel = new PIXI.Text({
    text: '0 working',
    style: { fill: 0x333333, fontFamily: 'monospace', fontSize: 10 },
  });
  countLabel.anchor.set(1, 0);
  countLabel.x = ROOM_W - 12; countLabel.y = 11;
  countLabel.zIndex = 10000;
  container.addChild(countLabel);

  o = { id, lead: lead || 'idle', leadDir: null, leadSeq: null,
        container, label, countLabel, chars: new Map(), seats: new Set() };
  if (OFFICE) {
    // a desk/laptop/chair for every seat, plus the lead's set at the top
    o.furn = [];
    for (let i = 0; i < COLS * ROWS; i++) {
      const p = seatPos(i);
      o.furn.push(makeFurniture(container, p.x, p.y));
    }
    o.leadFurn = makeFurniture(container, leadPos.x, leadPos.y);
  }
  o.leadSprite = makeSprite(hashIdx(id), 'sitting', 'down');
  const leadSit = OFFICE
    ? { x: leadPos.x + SIT_DX, y: leadPos.y + SIT_DY }
    : leadPos;
  o.leadSprite.x = leadSit.x; o.leadSprite.y = leadSit.y;
  o.leadSprite.zIndex = leadSit.y;
  container.addChild(o.leadSprite);

  world.addChild(container);
  offices.set(id, o);
  applyLead(o);
  reflow();
  return o;
}

// Point the lead (and their chair) in one direction, immediately.
function setLeadDir(o, dir) {
  o.leadDir = dir;
  o.leadSprite.textures = sheet.animations[`c${hashIdx(o.id)}_sitting_${dir}`];
  o.leadSprite.gotoAndStop(0);
  o.leadSprite.alpha = 1;
  if (OFFICE) setChair(o.leadFurn, dir);
}

function applyLead(o) {
  // Busy lead faces "up" (heads-down at the desk); idle lead turns toward us.
  // Direction alone signals state — keep the sprite fully opaque so it never
  // looks washed out (offices spend most of their time idle).
  const want = o.lead === 'busy' ? 'up' : 'down';
  if (o.leadDir === want || (o.leadSeq && want === 'down')) return; // settled / already turning
  if (OFFICE && want === 'down' && o.leadDir === 'up') {
    // Done working: same seated turn the characters do — right, then down.
    o.leadSeq = { t: SIT_STAGE_MS };
    setLeadDir(o, 'right');
    setLaptop(o.leadFurn, false);
    return;
  }
  o.leadSeq = null;
  setLeadDir(o, want);
  if (OFFICE) setLaptop(o.leadFurn, o.lead === 'busy');
}

function removeOffice(id) {
  const o = offices.get(id);
  if (!o) return;
  o.container.destroy({ children: true }); // takes its characters' sprites with it
  offices.delete(id);
  reflow();
  updateCharCount(); // those characters are gone too — re-tally "working"
}

function reflow() {
  const n = offices.size;
  const cols = Math.max(1, Math.ceil(Math.sqrt(n)));
  let i = 0;
  for (const o of offices.values()) {
    o.container.x = (i % cols) * (ROOM_W + OFFICE_GAP);
    o.container.y = Math.floor(i / cols) * (ROOM_H + OFFICE_GAP);
    i++;
  }
  layJunctions(Math.ceil(n / cols));
  hud.offices.textContent = n;
}

// ---- characters --------------------------------------------------------------
function freeSeat(o) {
  let i = 0;
  while (o.seats.has(i)) i++;
  o.seats.add(i);
  return i;
}

function addChar(o, id, look, seated) {
  if (o.chars.has(id)) return;
  const lookIdx = lookToIdx(look);
  const seat = freeSeat(o);
  const upstairs = !!(STAIRS && seat >= COLS * ROWS); // no free desk: upstairs
  const dst = upstairs ? STAIRS.top : sitPos(seat);
  const c = {
    id, lookIdx, seat, upstairs,
    sprite: makeSprite(lookIdx, seated && !upstairs ? 'sitting' : 'walking', 'up'),
    x: seated ? dst.x : spawnPos.x,
    y: seated ? dst.y : spawnPos.y,
    path: seated ? null : upstairs ? upstairsEntryPath() : entryPath(seat),
    trail: [],
    // snapshot chars skip the walk: straight to the desk / the upper floor
    state: seated ? (upstairs ? 'upstairs' : 'working') : 'walking',
    stage: 0, stageT: 0,
    leaving: false,
    fade: seated && upstairs ? null : { from: 0, to: 1, t: 0 },
    fadingOut: false,
    animKey: null,
  };
  c.sprite.alpha = 0;
  c.sprite.x = c.x; c.sprite.y = c.y;
  c.sprite.zIndex = c.y;
  if (c.state === 'upstairs') c.sprite.visible = false;
  o.container.addChild(c.sprite);
  o.chars.set(id, c);
  if (c.state === 'working') setAnim(c, 'sitting', 'up');
  else if (c.state === 'walking') setAnim(c, 'walking', 'up');
  if (seated && !upstairs && OFFICE) {
    const f = seatFurn(o, seat);
    setChair(f, 'up');
    setLaptop(f, true);
  }
  updateCharCount();
}

function removeChar(o, id) {
  const c = o.chars.get(id);
  if (!c) return;
  c.leaving = true;
  o.seats.delete(c.seat);
  if (c.state === 'upstairs') {
    // Reappear at the top of the stairs, fading in over the walk down them,
    // then head out the door like everyone else.
    c.state = 'walking';
    c.x = STAIRS.top.x; c.y = STAIRS.top.y;
    c.sprite.x = Math.round(c.x); c.sprite.y = Math.round(c.y);
    c.sprite.zIndex = STAIRS.z;
    c.sprite.visible = true;
    c.path = upstairsExitPath();
    c.trail = [];
    c.fade = { from: 0, to: 1, t: 0, dur: CLIMB_MS };
    setAnim(c, 'walking', 'left');
    return;
  }
  if (OFFICE && (c.state === 'working' || c.state === 'sitting-seq')) {
    // Stand down the way they sat down, reversed: turn right (laptop goes
    // dark), then face us, then get up and head for the door.
    const f = seatFurn(o, c.seat);
    c.state = 'leaving-seq';
    c.stage = 0;
    c.stageT = SIT_STAGE_MS;
    setAnim(c, 'sitting', 'right');
    setChair(f, 'right');
    setLaptop(f, false);
    return;
  }
  if (c.state === 'working') {
    // No furniture atlas: stand straight up and take the lanes back out.
    c.path = exitPath(c.seat);
  } else if (c.fadingOut) {
    // Caught mid-climb: cancel the stair fade, fade back in, and take the
    // proper way down (the retraced trail lacks the over-the-stairs z pin).
    c.path = upstairsExitPath();
    c.trail = [];
    c.fadingOut = false;
    c.fade = { from: c.sprite.alpha, to: 1, t: 0 };
  } else {
    // Caught mid-walk: retrace their steps back out the door.
    c.path = [...c.trail.reverse(), { ...spawnPos }];
    c.trail = [];
  }
  c.state = 'walking';
  if (OFFICE && !c.upstairs) {
    const f = seatFurn(o, c.seat);
    setChair(f, 'down');
    setLaptop(f, false);
  }
}

function updateCharCount() {
  let total = 0;
  for (const o of offices.values()) {
    // a heads-down lead is working too
    const n = o.chars.size + (o.lead === 'busy' ? 1 : 0);
    o.countLabel.text = n + ' working';
    total += n;
  }
  hud.chars.textContent = total;
}

// ---- movement tick -----------------------------------------------------------
app.ticker.add((ticker) => {
  const dt = ticker.deltaMS;
  for (const o of offices.values()) {
    // Lead's turn away from the desk (busy → idle): right now, down after a beat.
    if (o.leadSeq) {
      o.leadSeq.t -= dt;
      if (o.leadSeq.t <= 0) {
        o.leadSeq = null;
        setLeadDir(o, 'down');
      }
    }
    for (const c of [...o.chars.values()]) {
      // Alpha tween: fade in on spawn, fade out approaching the despawn point.
      if (c.fade) {
        c.fade.t += dt;
        const k = Math.min(1, c.fade.t / (c.fade.dur || FADE_MS));
        c.sprite.alpha = c.fade.from + (c.fade.to - c.fade.from) * k;
        if (k >= 1) c.fade = null;
      }

      // Timed sit-down: down → right → up (working), ~SIT_STAGE_MS per stage.
      if (c.state === 'sitting-seq') {
        c.stageT -= dt;
        if (c.stageT > 0) continue;
        c.stage++;
        c.stageT = SIT_STAGE_MS;
        const f = seatFurn(o, c.seat);
        if (c.stage === 1) {
          setAnim(c, 'sitting', 'right');
          setChair(f, 'right');
        } else {
          c.state = 'working';
          setAnim(c, 'sitting', 'up'); // facing the desk, back to viewer
          setChair(f, 'up');
          setLaptop(f, true);
        }
        continue;
      }

      // Timed stand-up (the sit-down reversed): right → down → walk out.
      if (c.state === 'leaving-seq') {
        c.stageT -= dt;
        if (c.stageT > 0) continue;
        c.stage++;
        c.stageT = SIT_STAGE_MS;
        const f = seatFurn(o, c.seat);
        if (c.stage === 1) {
          setAnim(c, 'sitting', 'down');
          setChair(f, 'down');
        } else {
          c.state = 'walking';
          c.path = exitPath(c.seat); // chair stays in its empty 'down' pose
        }
        continue;
      }

      if (c.state !== 'walking' || !c.path || !c.path.length) continue;
      const wp = c.path[0];
      const dx = wp.x - c.x;
      const dy = wp.y - c.y;
      const dist = Math.hypot(dx, dy);
      const step = WALK_SPEED * dt;

      // Climbing the stairs: fade out across the whole hop, bottoming out as
      // they step onto the (unseen) upper floor.
      if (wp.fadeOut && !c.fadingOut) {
        c.fadingOut = true;
        c.fade = { from: c.sprite.alpha, to: 0, t: 0, dur: dist / WALK_SPEED };
      }

      // Start the fade-out so it bottoms out right as they hit the despawn
      // point — i.e. when what's left of the final hop takes ~FADE_MS to walk.
      if (c.leaving && c.path.length === 1 && !c.fadingOut && dist <= FADE_MS * WALK_SPEED) {
        c.fadingOut = true;
        c.fade = { from: c.sprite.alpha, to: 0, t: 0 };
      }

      if (dist <= step) {
        c.x = wp.x; c.y = wp.y;
        c.sprite.x = Math.round(c.x); c.sprite.y = Math.round(c.y);
        c.sprite.zIndex = wp.stairZ ? STAIRS.z : c.y;
        c.trail.push(c.path.shift());
        if (c.path.length) continue; // next waypoint on the next tick
        if (c.leaving) {
          c.sprite.destroy();
          o.chars.delete(c.id);
          updateCharCount();
        } else if (c.upstairs) {
          // Topped the stairs: park on the upper floor until they leave.
          c.state = 'upstairs';
          c.fade = null;
          c.fadingOut = false;
          c.sprite.alpha = 0;
          c.sprite.visible = false;
        } else if (OFFICE) {
          c.state = 'sitting-seq';
          c.stage = 0;
          c.stageT = SIT_STAGE_MS;
          setAnim(c, 'sitting', 'down'); // plop down facing us first
          setChair(seatFurn(o, c.seat), 'down');
        } else {
          c.state = 'working';
          setAnim(c, 'sitting', 'up'); // facing the desk, back to viewer
        }
        continue;
      }

      c.x += (dx / dist) * step;
      c.y += (dy / dist) * step;
      c.sprite.x = Math.round(c.x); c.sprite.y = Math.round(c.y);
      c.sprite.zIndex = wp.stairZ ? STAIRS.z : c.y;
      const dir = Math.abs(dx) > Math.abs(dy)
        ? (dx > 0 ? 'right' : 'left')
        : (dy > 0 ? 'down' : 'up');
      setAnim(c, 'walking', dir);
    }
  }
});

// ---- SSE wiring --------------------------------------------------------------
function applySnapshot(snap) {
  for (const id of [...offices.keys()]) removeOffice(id);
  for (const os of snap.offices) {
    const o = ensureOffice(os.id, os.lead);
    for (const ch of os.chars) addChar(o, ch.id, ch.look, true); // already seated
  }
  updateCharCount();
}

function applyDelta(e) {
  switch (e.type) {
    case 'office_open':  ensureOffice(e.office_id); break;
    case 'office_close': removeOffice(e.office_id); break;
    case 'lead_busy':    { const o = ensureOffice(e.office_id); o.lead = 'busy'; applyLead(o); updateCharCount(); break; }
    case 'lead_idle':    { const o = ensureOffice(e.office_id); o.lead = 'idle'; applyLead(o); updateCharCount(); break; }
    case 'char_enter':   addChar(ensureOffice(e.office_id), e.char_id, e.look, false); break;
    case 'char_leave':   { const o = offices.get(e.office_id); if (o) removeChar(o, e.char_id); break; }
  }
}

function connect() {
  const es = new EventSource('/events');
  es.onopen = () => { hud.conn.textContent = 'live'; };
  es.onerror = () => { hud.conn.textContent = 'reconnecting…'; };
  es.onmessage = (ev) => {
    let msg;
    try { msg = JSON.parse(ev.data); } catch { return; }
    if (msg.type === 'snapshot') applySnapshot(msg);
    else applyDelta(msg);
  };
}
connect();

// ---- pan / zoom (manual; no extra dependency) --------------------------------
let zoom = 2;
function centerView() {
  // Frame the office grid roughly centered in the viewport. Computed from the
  // grid's own extent (plus the west-bank strip's width), not the world's
  // bounds — the strip runs ~10 rows south and would drag the center with it.
  const n = offices.size;
  const cols = Math.max(1, Math.ceil(Math.sqrt(n)));
  const rows = Math.max(1, Math.ceil(n / cols));
  const x0 = WB ? WB.brookX - 6 * WB.tile : -PLOT;
  const x1 = cols * (ROOM_W + OFFICE_GAP) - OFFICE_GAP + PLOT;
  const y0 = -PLOT, y1 = rows * ROW_PITCH - OFFICE_GAP + PLOT;
  world.scale.set(zoom);
  world.x = app.renderer.width / 2 - (x0 + x1) / 2 * zoom;
  world.y = app.renderer.height / 2 - (y0 + y1) / 2 * zoom;
}
world.scale.set(zoom);
// Initial offset: the first office's plot clear of the corner, and — when the
// west-bank strip exists — the brook and waterfall in view beside it.
const westEdge = WB ? WB.brookX - WB.tile : -PLOT;
world.x = -westEdge * zoom + 30; world.y = PLOT * zoom + 30;

// Zoom to `next`, keeping the world point under client coords (cx, cy) fixed.
function zoomAt(next, cx, cy) {
  const r = app.canvas.getBoundingClientRect();
  const mx = cx - r.left, my = cy - r.top;
  const wx = (mx - world.x) / zoom, wy = (my - world.y) / zoom;
  zoom = next;
  world.scale.set(zoom);
  world.x = mx - wx * zoom;
  world.y = my - wy * zoom;
}

app.canvas.addEventListener('wheel', (e) => {
  e.preventDefault();
  const factor = e.deltaY < 0 ? 1.1 : 1 / 1.1;
  zoomAt(Math.min(8, Math.max(0.4, zoom * factor)), e.clientX, e.clientY);
}, { passive: false });

// One pointer drags; two pointers pinch-zoom around their midpoint.
const pointers = new Map();
app.canvas.addEventListener('pointerdown', (e) => {
  pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
  app.canvas.setPointerCapture(e.pointerId);
});
function dropPointer(e) { pointers.delete(e.pointerId); }
window.addEventListener('pointerup', dropPointer);
window.addEventListener('pointercancel', dropPointer);
window.addEventListener('pointermove', (e) => {
  const p = pointers.get(e.pointerId);
  if (!p) return;
  if (pointers.size === 1) {
    world.x += e.clientX - p.x;
    world.y += e.clientY - p.y;
  } else if (pointers.size === 2) {
    const [a, b] = [...pointers.values()];
    const other = p === a ? b : a;
    const prevDist = Math.hypot(p.x - other.x, p.y - other.y);
    const dist = Math.hypot(e.clientX - other.x, e.clientY - other.y);
    const next = Math.min(8, Math.max(0.4, zoom * (dist / (prevDist || dist || 1))));
    zoomAt(next, (p.x + other.x) / 2, (p.y + other.y) / 2);
    // follow the midpoint so a two-finger drag also pans
    world.x += (e.clientX - p.x) / 2;
    world.y += (e.clientY - p.y) / 2;
  }
  p.x = e.clientX; p.y = e.clientY;
});

// Press "f" to re-frame everything.
window.addEventListener('keydown', (e) => { if (e.key === 'f') centerView(); });
