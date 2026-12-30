// JulietAgent "Combined Arms" controller for battle.training (Armor, Season 3).
// Original design: BFS flow-fields to every objective computed in hello(), role-based
// assignments (scout recon, APC capture x2, engineer mines/smoke, MBT overwatch),
// focus-fire on the weakest contact with target leading, halt-to-shoot for the MBT
// (moving dispersion), and a friendly-fire lane check before firing.
const FP = 65536, FULL = 4096;
let R, M, side, fields = [], objectives = [], spawn = null;
const seen = new Map(); const track = new Map(); // id -> {x,y,since,escapeUntil}

const dist = (ax, ay, bx, by) => Math.hypot(bx - ax, by - ay);
const angTo = (ax, ay, bx, by) => Math.round(Math.atan2(by - ay, bx - ax) / (2 * Math.PI) * FULL) & (FULL - 1);
function angDiff(a, b) { const d = (b - a) & (FULL - 1); return d > FULL / 2 ? d - FULL : d; }
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

function passableTile(tx, ty) {
  if (tx < 0 || ty < 0 || tx >= M.width || ty >= M.height) return false;
  return (R.terrainSpeed[M.terrain[ty * M.width + tx]] ?? 0) > 0;
}
// BFS distance field (in tiles) from a goal tile over passable ground.
function flowField(gx, gy) {
  const W = M.width, H = M.height, d = new Int32Array(W * H).fill(-1);
  // snap goal to nearest passable tile
  let best = null, bd = 1e9;
  for (let dy = -6; dy <= 6; dy++) for (let dx = -6; dx <= 6; dx++) {
    const x = gx + dx, y = gy + dy;
    if (passableTile(x, y) && dx * dx + dy * dy < bd) { bd = dx * dx + dy * dy; best = [x, y]; }
  }
  if (!best) return d;
  const q = [best[1] * W + best[0]]; d[q[0]] = 0;
  for (let head = 0; head < q.length; head++) {
    const cur = q[head], cx = cur % W, cy = (cur / W) | 0;
    for (const [dx, dy] of [[1,0],[-1,0],[0,1],[0,-1]]) {
      const x = cx + dx, y = cy + dy;
      if (x < 0 || y < 0 || x >= W || y >= H) continue;
      const i = y * W + x;
      if (d[i] === -1 && passableTile(x, y)) { d[i] = d[cur] + 1; q.push(i); }
    }
  }
  return d;
}
// Next waypoint: neighbour tile (8-dir, corners checked) with lowest field value.
function waypoint(field, x, y) {
  const W = M.width, tx = Math.floor(x / FP), ty = Math.floor(y / FP);
  let best = null, bd = Infinity;
  for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
    if (!dx && !dy) continue;
    const nx = tx + dx, ny = ty + dy;
    if (!passableTile(nx, ny)) continue;
    if (dx && dy && (!passableTile(tx + dx, ty) || !passableTile(tx, ty + dy))) continue;
    const v = field[ny * W + nx];
    if (v >= 0 && v < bd) { bd = v; best = [(nx + 0.5) * FP, (ny + 0.5) * FP]; }
  }
  return best;
}
function drive(order, u, goal, field, speed) {
  const spec = R.units[u.kind];
  let wp = field ? waypoint(field, u.x, u.y) : null;
  const target = wp || goal;
  if (!target) return;
  const want = angTo(u.x, u.y, target[0], target[1]);
  const d = angDiff(u.heading, want);
  order.steer = clamp(Math.round(d / spec.turnRate * FP), -FP, FP);
  order.throttle = Math.abs(d) > 700 ? Math.round(FP * 0.25) : Math.round(FP * (speed ?? 1));
  if (u.blocked) { order.throttle = -FP; order.steer = FP; }
}
// Is a friendly hull sitting in my firing lane?
function laneBlocked(u, tx, ty, units) {
  const dx = tx - u.x, dy = ty - u.y, len2 = dx * dx + dy * dy;
  if (!len2) return false;
  for (const f of units) {
    if (!f.alive || f.id === u.id) continue;
    if (R.units[f.kind].air) continue;
    const t = ((f.x - u.x) * dx + (f.y - u.y) * dy) / len2;
    if (t < 0.05 || t > 0.95) continue;
    const px = u.x + dx * t, py = u.y + dy * t;
    if (dist(f.x, f.y, px, py) < FP * 1.1) return true;
  }
  return false;
}

globalThis.controller = {
  draft(h) {
    const d = h.draft; if (!d) return undefined;
    const pick = ["mbt", "mbt", "mbt"];
    const cost = pick.reduce((c, k) => c + (d.costs[k] ?? 99), 0);
    return cost <= d.budget && pick.every(k => d.roster.includes(k)) ? pick : undefined;
  },
  hello(h) {
    R = h.rules; M = h.map; side = h.side;
    objectives = h.objectives || [];
    fields = objectives.map(o => flowField(Math.floor(o.x / FP), Math.floor(o.y / FP)));
    const mine = (h.units || []).filter(u => u.alive);
    if (mine.length) spawn = [mine.reduce((s, u) => s + u.x, 0) / mine.length,
                               mine.reduce((s, u) => s + u.y, 0) / mine.length];
  },
  tick(o) {
    const tick = o.tick ?? 0;
    if (!o.canMove) return { units: [] };
    for (const c of o.contacts) seen.set(c.id, { x: c.x, y: c.y, kind: c.kind, until: tick + 200 });
    for (const [id, s] of seen) if (s.until < tick) seen.delete(id);

    // objective choice: heaviest not-held first for the capture pair; scout takes a flank
    const objs = o.objectives && o.objectives.length ? o.objectives : objectives;
    const ranked = objs.map((ob, i) => ({ ob, i }))
      .filter(({ ob }) => !(ob.owner === side && ob.state === "held"))
      .sort((a, b) => b.ob.weight - a.ob.weight);
    const main = ranked[0] || { ob: objs[0], i: 0 };
    const flank = ranked.length > 1 ? ranked[ranked.length - 1] : main;

    const orders = [];
    for (const u of o.units) {
      if (!u.alive) continue;
      const spec = R.units[u.kind], gun = spec.gun;
      const order = { id: u.id };

      // focus fire: weakest visible contact we can plausibly reach
      let target = null, tScore = Infinity;
      for (const c of o.contacts) {
        const d = dist(u.x, u.y, c.x, c.y);
        const reach = (gun.mode === "none" ? (spec.secondary?.maxRange ?? 0) : gun.maxRange) * 1.25;
        if (d > reach) continue;
        const s = (c.hpFrac ?? FP) / FP * 40 + d / FP; // weak first, then near
        if (s < tScore) { tScore = s; target = c; }
      }
      const tDist = target ? dist(u.x, u.y, target.x, target.y) : Infinity;

      // role goals
      let goal = null, field = null;
      const dest = u.kind === "scout" ? flank : main;
      if (dest && dest.ob) { goal = [dest.ob.x, dest.ob.y]; field = fields[dest.i]; }
      const goalDist = goal ? dist(u.x, u.y, goal[0], goal[1]) : Infinity;
      const radius = dest?.ob?.radius ?? FP * 6;

      let move = true;
      if (u.kind === "mbt" && target && tDist < gun.maxRange * 0.9 && (goalDist < radius || tDist < FP * 12)) move = false;
      if (u.kind === "scout" && target && tDist < FP * 10) { // kite away, keep spotting
        goal = [u.x * 2 - target.x, u.y * 2 - target.y]; field = null;
      }
      if (goalDist < radius * 0.7 && u.kind !== "scout") move = false; // sit on the point
      if (u.hp < u.maxHp * 0.22 && spawn && u.kind === "mbt") { goal = spawn; field = null; move = true; }

      // stuck detection: barely moved for 3s while trying -> reverse out with a turn
      let tr = track.get(u.id);
      if (!tr) { tr = { x: u.x, y: u.y, since: tick, escapeUntil: 0 }; track.set(u.id, tr); }
      if (dist(u.x, u.y, tr.x, tr.y) > FP * 1.5) { tr.x = u.x; tr.y = u.y; tr.since = tick; }
      if (move && tick - tr.since > 60 && tick > 100) { tr.escapeUntil = tick + 35; tr.since = tick; tr.x = u.x; tr.y = u.y; }
      if (tick < tr.escapeUntil) { order.throttle = -FP; order.steer = (u.id % 2 ? FP : -FP); }
      else if (move && o.canMove) drive(order, u, goal, field, u.kind === "scout" ? 1 : 0.9);
      else order.throttle = 0;

      // engineer: mine the objective once parked on it; smoke when hurt and seen
      if (u.kind === "engineer") {
        if (goalDist < radius * 0.8 && (u.charges?.mine ?? 1) > 0 && tick % 400 === 0) order.ability = "mine";
        if (target && tDist < FP * 14 && u.hp < u.maxHp * 0.6) order.ability = "smoke";
      }

      // weapons, with lead and friendly-fire check
      if (target) {
        const lead = gun.shellSpeed ? tDist / gun.shellSpeed : 0;
        const vx = Math.cos(target.heading / FULL * 2 * Math.PI) * (target.speed ?? 0);
        const vy = Math.sin(target.heading / FULL * 2 * Math.PI) * (target.speed ?? 0);
        const ax = target.x + vx * lead, ay = target.y + vy * lead;
        if (gun.mode === "direct") {
          order.aimAt = [Math.round(ax), Math.round(ay)];
          const aimed = Math.abs(angDiff(u.turret, angTo(u.x, u.y, ax, ay))) <= Math.max(gun.aimTolerance, 30);
          const airOk = !R.units[target.kind]?.air || gun.antiAir;
          if (u.reload === 0 && (u.ammo === undefined || u.ammo > 0) && aimed && tDist <= gun.maxRange && airOk &&
              !laneBlocked(u, ax, ay, o.units)) order.fire = true;
        } else if (gun.mode === "none" && spec.secondary) {
          if (u.reload2 === 0 && tDist <= spec.secondary.maxRange &&
              !laneBlocked(u, target.x, target.y, o.units)) order.fire = true;
        }
      }
      orders.push(order);
    }
    return { units: orders };
  },
};
