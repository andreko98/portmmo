// Canvas 2D scene of one zone channel. Everything here is cosmetic and drawn in code (original art,
// no image files): the server only sends who is present and their emotes; each client animates the
// characters and monsters itself.
//
// Hunting (P2) is COSMETIC AND APPROXIMATE: in a hunting zone every character walks to a monster,
// swings at it and rests, with the timings of the shared kill formula (fightPlan in
// src/shared/progress.ts: search, one swing per hit, rest), so the screen roughly matches what a
// claim pays. Each client runs its own fights from the presence data (level, weapon, armor); nothing
// is sent or stored, and the real rewards come only from the server's claim. A killed monster
// respawns a moment later at least RESPAWN_MIN_DISTANCE away and not on top of a player.
// With prefers-reduced-motion nobody moves: the fight shows as a still ring on the target and a sword
// mark, and the monster disappears and reappears without animation.
import type { PublicPlayer } from '../shared/api';
import { PALETTE, ZONES, type Monster } from '../shared/content';
import { fightPlan, stats, type FightPlan } from '../shared/progress';
import { ARMOR_ART, WEAPON_ART } from './gear';

const BUBBLE_MS = 4000;
const WORLD_W = 800;
const WORLD_H = 360;
/** Where characters and monsters can stand (world units). */
const GROUND = { x0: 60, x1: 740, y0: 205, y1: 340 };
const WALK_PER_MS = 0.09;
const WANDER_PER_MS = 0.036;
const CRITTER_PER_MS = 0.05;
/** A frame never advances the scene by more than this (e.g. after the tab was hidden). */
const MAX_STEP_MS = 50;
const REACH = 30;
const SWING_MS = 260;
const FLASH_MS = 160;
const DEATH_MS = 500;
const RESPAWN_MS = 2000;
const FADE_IN_MS = 400;
const FLOAT_MS = 800;
export const RESPAWN_MIN_DISTANCE = 150;
const PHONE_WIDTH = 600;
const PHONE_ZOOM = 1.5;
export const PLAYER_CLEARANCE = 40;

type Kind = 'hopper' | 'mole' | 'wisp';
const KIND: Record<string, Kind> = { moss_hopper: 'hopper', cinder_mole: 'mole', ash_wisp: 'wisp' };

/** What the e2e test hook sees (dev server only, see main.ts). */
export type SceneEvent =
  | {
      t: 'attack';
      zone: string;
      pid: string;
      monster: number;
      hit: number;
      of: number;
      /** The weapon drawn in this swing (the equipped one). */
      weapon: string | null;
      at: number;
    }
  | { t: 'death'; zone: string; pid: string; monster: number; x: number; y: number; at: number }
  | {
      t: 'respawn';
      zone: string;
      monster: number;
      x: number;
      y: number;
      from: { x: number; y: number };
      nearestPlayer: number;
      at: number;
    };

interface Fight {
  phase: 'search' | 'attack' | 'rest';
  since: number;
  plan: FightPlan | null;
  target: Critter | null;
  hit: number;
}

interface Actor {
  player: PublicPlayer;
  self: boolean;
  label: string;
  labelWidth: number;
  x: number;
  y: number;
  tx: number;
  ty: number;
  waitUntil: number;
  face: 1 | -1;
  moving: boolean;
  swingUntil: number;
  fight: Fight | null;
  bubble: { text: string; until: number } | null;
}

interface Critter {
  id: number;
  monster: Monster;
  kind: Kind;
  x: number;
  y: number;
  tx: number;
  ty: number;
  waitUntil: number;
  hop: number;
  hp: number;
  alive: boolean;
  bornAt: number;
  diedAt: number;
  respawnAt: number;
  flashUntil: number;
  targetedBy: string | null;
}

interface Float {
  x: number;
  y: number;
  text: string;
  color: string;
  born: number;
}

/** Small deterministic PRNG so a player's starting spot is the same on every client. */
function seeded(text: string): () => number {
  let h = 2166136261;
  for (const c of text) h = Math.imul(h ^ c.charCodeAt(0), 16777619);
  return () => {
    h = Math.imul(h ^ (h >>> 15), 2246822507) ^ Math.imul(h ^ (h >>> 13), 3266489909);
    return ((h ^= h >>> 16) >>> 0) / 4294967296;
  };
}

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
const distance = (a: { x: number; y: number }, b: { x: number; y: number }) =>
  Math.hypot(a.x - b.x, a.y - b.y);

export class Scene {
  private actors = new Map<string, Actor>();
  private critters: Critter[] = [];
  private floats: Float[] = [];
  private zone = 'town';
  private frame = 0;
  private frames = 0;
  private last = 0;
  private nextCritterId = 1;
  private background: HTMLCanvasElement | null = null;
  /** Left edge of the camera on small canvases (world units). */
  private viewX = -1;
  private readonly reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
  private readonly ctx: CanvasRenderingContext2D;
  /** Set only on the dev server (e2e hook); read-only observation of the cosmetic fights. */
  onEvent: ((event: SceneEvent) => void) | null = null;

  constructor(private readonly canvas: HTMLCanvasElement) {
    this.ctx = canvas.getContext('2d')!;
    new ResizeObserver(() => this.resize()).observe(canvas);
    this.resize();
    // Hidden tab: stop drawing (browsers also stop animation frames); resume where it was.
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) cancelAnimationFrame(this.frame);
      else if (this.frame) this.start();
    });
  }

  private resize(): void {
    const ratio = window.devicePixelRatio || 1;
    const width = this.canvas.clientWidth || WORLD_W;
    this.canvas.width = Math.round(width * ratio);
    this.canvas.height = Math.round(((width * WORLD_H) / WORLD_W) * ratio);
    this.background = null;
    this.draw(performance.now());
  }

  setZone(zone: string): void {
    this.zone = zone;
    this.background = null;
    this.critters = [];
    this.floats = [];
    for (const actor of this.actors.values()) actor.fight = null;
    const random = seeded(zone);
    const now = performance.now();
    for (let i = 0; i < this.wantedCritters(); i++) {
      this.spawn(GROUND.x0 + 20 + random() * 640, GROUND.y0 + 5 + random() * 120, now - FADE_IN_MS);
    }
    this.draw(now);
  }

  /** Shows exactly these players; one already shown keeps its place (public ids are stable). */
  setPlayers(players: PublicPlayer[], selfPid: string): void {
    const shown = new Set(players.map((p) => p.pid));
    for (const pid of this.actors.keys()) if (!shown.has(pid)) this.remove(pid);
    for (const player of players) this.add(player, player.pid === selfPid);
  }

  add(player: PublicPlayer, self = false): void {
    const label = `${player.name} · ${player.level}`;
    const actor = this.actors.get(player.pid);
    if (actor) {
      Object.assign(actor, { player, self, label, labelWidth: 0 });
      return;
    }
    const random = seeded(player.pid);
    const x = 60 + random() * 680;
    const y = 200 + random() * 130;
    this.actors.set(player.pid, {
      player,
      self,
      label,
      labelWidth: 0,
      x,
      y,
      tx: x,
      ty: y,
      waitUntil: 0,
      face: 1,
      moving: false,
      swingUntil: 0,
      fight: null,
      bubble: null,
    });
  }

  remove(pid: string): void {
    const target = this.actors.get(pid)?.fight?.target;
    if (target?.targetedBy === pid) target.targetedBy = null;
    this.actors.delete(pid);
  }

  emote(pid: string, text: string): void {
    const actor = this.actors.get(pid);
    if (actor) actor.bubble = { text, until: performance.now() + BUBBLE_MS };
  }

  /** Read-only copy of positions and phases for the e2e hook. */
  debug() {
    return {
      zone: this.zone,
      reduced: this.reduced,
      frames: this.frames,
      actors: [...this.actors.values()].map((a) => ({
        pid: a.player.pid,
        self: a.self,
        x: a.x,
        y: a.y,
        phase: a.fight?.phase ?? 'idle',
        level: a.player.level,
        weapon: a.player.weapon,
        armor: a.player.armor,
      })),
      critters: this.critters.map((c) => ({ id: c.id, x: c.x, y: c.y, alive: c.alive })),
    };
  }

  start(): void {
    const loop = (time: number) => {
      const dt = Math.min(MAX_STEP_MS, Math.max(0, time - this.last));
      this.last = time;
      this.update(time, dt);
      this.draw(time);
      this.frames++;
      this.frame = requestAnimationFrame(loop);
    };
    cancelAnimationFrame(this.frame);
    this.last = performance.now();
    this.frame = requestAnimationFrame(loop);
  }

  // ---------------------------------------------------------------- simulation (cosmetic)

  /** About constant: grows a little with the number of characters, so most of them have a fight. */
  private wantedCritters(): number {
    if ((ZONES[this.zone]?.monsters.length ?? 0) === 0) return 0;
    return clamp(3 + Math.ceil(this.actors.size / 2), 5, 12);
  }

  private spawn(x: number, y: number, now: number): Critter {
    const monsters = ZONES[this.zone]!.monsters;
    let roll = Math.random();
    const monster = monsters.find((m) => (roll -= m.weight) < 0) ?? monsters[0]!;
    const critter: Critter = {
      id: this.nextCritterId++,
      monster,
      kind: KIND[monster.id] ?? 'hopper',
      x,
      y,
      tx: x,
      ty: y,
      waitUntil: 0,
      hop: Math.random() * 6,
      hp: monster.hp,
      alive: true,
      bornAt: now,
      diedAt: 0,
      respawnAt: 0,
      flashUntil: 0,
      targetedBy: null,
    };
    this.critters.push(critter);
    return critter;
  }

  /** A free spot at least RESPAWN_MIN_DISTANCE from `from` and PLAYER_CLEARANCE from every player. */
  private respawnSpot(from: { x: number; y: number }): { x: number; y: number } {
    let best = { x: from.x, y: from.y };
    let bestScore = -Infinity;
    for (let i = 0; i < 40; i++) {
      const spot = {
        x: GROUND.x0 + Math.random() * (GROUND.x1 - GROUND.x0),
        y: GROUND.y0 + Math.random() * (GROUND.y1 - GROUND.y0),
      };
      const away = distance(spot, from);
      const clearance = Math.min(
        Infinity,
        ...[...this.actors.values()].map((a) => distance(spot, a)),
      );
      if (away >= RESPAWN_MIN_DISTANCE && clearance >= PLAYER_CLEARANCE) return spot;
      const score = Math.min(away / RESPAWN_MIN_DISTANCE, clearance / PLAYER_CLEARANCE);
      if (score > bestScore) [best, bestScore] = [spot, score];
    }
    return best;
  }

  private emit(event: SceneEvent): void {
    this.onEvent?.(event);
  }

  private update(time: number, dt: number): void {
    const hunting = this.critters.length > 0 || this.wantedCritters() > 0;
    for (const critter of this.critters) this.updateCritter(critter, time, dt);
    if (hunting) {
      const alive = this.critters.filter((c) => c.alive || c.respawnAt > 0).length;
      for (let i = alive; i < this.wantedCritters(); i++) {
        const spot = this.respawnSpot({ x: -1000, y: -1000 });
        this.spawn(spot.x, spot.y, time);
      }
    }
    for (const actor of this.actors.values()) {
      actor.moving = false;
      if (hunting) this.hunt(actor, time, dt);
      else this.wander(actor, time, dt, WANDER_PER_MS);
    }
    this.floats = this.floats.filter((f) => time - f.born < FLOAT_MS);
  }

  private updateCritter(c: Critter, time: number, dt: number): void {
    if (!c.alive) {
      if (c.respawnAt > 0 && time >= c.respawnAt) {
        const from = { x: c.x, y: c.y };
        const spot = this.respawnSpot(from);
        Object.assign(c, {
          ...spot,
          tx: spot.x,
          ty: spot.y,
          hp: c.monster.hp,
          alive: true,
          bornAt: time,
          respawnAt: 0,
          flashUntil: 0,
        });
        const nearest = Math.min(
          Infinity,
          ...[...this.actors.values()].map((a) => distance(spot, a)),
        );
        this.emit({
          t: 'respawn',
          zone: this.zone,
          monster: c.id,
          x: spot.x,
          y: spot.y,
          from,
          nearestPlayer: nearest,
          at: time,
        });
      }
      return;
    }
    if (!c.targetedBy) this.wander(c, time, dt, CRITTER_PER_MS);
    c.hop += dt * 0.0072;
  }

  /** Moves toward (tx, ty); returns true when there. Nobody moves with reduced motion. */
  private step(a: { x: number; y: number }, tx: number, ty: number, dt: number, speed: number) {
    if (this.reduced) return true;
    const dx = tx - a.x;
    const dy = ty - a.y;
    const d = Math.hypot(dx, dy);
    if (d <= 1) return true;
    const move = Math.min(speed * dt, d);
    a.x += (dx / d) * move;
    a.y += (dy / d) * move;
    return false;
  }

  private wander(
    a: { x: number; y: number; tx: number; ty: number; waitUntil: number; moving?: boolean },
    time: number,
    dt: number,
    speed: number,
  ): void {
    if (!this.step(a, a.tx, a.ty, dt, speed)) {
      a.moving = true;
    } else if (time > a.waitUntil) {
      a.tx = clamp(a.x + (Math.random() - 0.5) * 220, GROUND.x0 - 20, GROUND.x1 + 20);
      a.ty = clamp(a.y + (Math.random() - 0.5) * 90, GROUND.y0 - 15, GROUND.y1);
      a.waitUntil = time + 1500 + Math.random() * 4000;
    }
  }

  /** One character's fight loop: search (walk to a free monster), attack (one swing per hit), rest. */
  private hunt(a: Actor, time: number, dt: number): void {
    const f = (a.fight ??= { phase: 'search', since: time, plan: null, target: null, hit: 0 });
    const s = stats(a.player.level, a.player.weapon, a.player.armor);
    if (f.phase === 'search') {
      if (!f.target?.alive || f.target.targetedBy !== a.player.pid) {
        f.target = this.pickTarget(a);
        if (f.target) {
          f.target.targetedBy = a.player.pid;
          f.plan = fightPlan(f.target.monster, s);
        }
      }
      const target = f.target;
      if (!target) {
        this.wander(a, time, dt, WANDER_PER_MS);
        return;
      }
      const side = a.x < target.x ? -1 : 1;
      const there = this.step(a, target.x + side * REACH, target.y, dt, WALK_PER_MS);
      a.moving = !there;
      if (!this.reduced) a.face = side === -1 ? 1 : -1;
      if (there && time - f.since >= f.plan!.searchMs) {
        Object.assign(f, { phase: 'attack', since: time, hit: 0 });
      }
      return;
    }
    if (f.phase === 'attack') {
      const plan = f.plan!;
      const target = f.target!;
      while (f.hit < plan.hits && time >= f.since + f.hit * plan.hitMs) {
        f.hit++;
        a.swingUntil = time + SWING_MS;
        target.flashUntil = time + FLASH_MS;
        const damage = Math.min(target.hp, s.atk);
        target.hp -= damage;
        if (!this.reduced) {
          this.floats.push({
            x: target.x,
            y: target.y - 34,
            text: `-${damage}`,
            color: '#ffffff',
            born: time,
          });
        }
        this.emit({
          t: 'attack',
          zone: this.zone,
          pid: a.player.pid,
          monster: target.id,
          hit: f.hit,
          of: plan.hits,
          weapon: a.player.weapon,
          at: time,
        });
        if (f.hit === plan.hits) {
          Object.assign(target, {
            alive: false,
            hp: 0,
            diedAt: time,
            respawnAt: time + RESPAWN_MS,
            targetedBy: null,
          });
          this.emit({
            t: 'death',
            zone: this.zone,
            pid: a.player.pid,
            monster: target.id,
            x: target.x,
            y: target.y,
            at: time,
          });
        }
      }
      if (time >= f.since + plan.hits * plan.hitMs) {
        Object.assign(f, { phase: 'rest', since: time, target: null });
        if (!this.reduced && plan.restMs > 0) {
          this.floats.push({ x: a.x, y: a.y - 70, text: '+♥', color: '#8fe388', born: time });
        }
      }
      return;
    }
    if (time - f.since >= (f.plan?.restMs ?? 0)) {
      Object.assign(f, { phase: 'search', since: time, plan: null, target: null, hit: 0 });
    }
  }

  private pickTarget(a: Actor): Critter | null {
    let best: Critter | null = null;
    for (const c of this.critters) {
      if (!c.alive || c.targetedBy) continue;
      if (!best || distance(a, c) < distance(a, best)) best = c;
    }
    return best;
  }

  // ---------------------------------------------------------------- drawing

  private draw(time: number): void {
    const { ctx, canvas } = this;
    // Phones: the whole 800x360 world would make a fight tiny, so a narrow canvas shows the ground
    // 1.5x larger and follows the own character (the canvas keeps its size and shape).
    const zoom = canvas.clientWidth > 0 && canvas.clientWidth < PHONE_WIDTH ? PHONE_ZOOM : 1;
    const scale = (canvas.width / WORLD_W) * zoom;
    const viewW = WORLD_W / zoom;
    const viewY = Math.max(0, WORLD_H - WORLD_H / zoom - 10);
    const me = [...this.actors.values()].find((a) => a.self);
    const wantX = clamp((me?.x ?? WORLD_W / 2) - viewW / 2, 0, WORLD_W - viewW);
    this.viewX =
      this.viewX < 0 || this.reduced || zoom === 1
        ? wantX
        : this.viewX + (wantX - this.viewX) * 0.08;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.drawImage(
      this.backgroundImage(scale),
      Math.round(this.viewX * scale),
      Math.round(viewY * scale),
      canvas.width,
      canvas.height,
      0,
      0,
      canvas.width,
      canvas.height,
    );
    ctx.setTransform(scale, 0, 0, scale, -this.viewX * scale, -viewY * scale);
    const drawables: { y: number; draw: () => void }[] = [
      ...this.critters.map((c) => ({ y: c.y, draw: () => this.drawCritter(c, time) })),
      ...[...this.actors.values()].map((a) => ({ y: a.y, draw: () => this.drawActor(a, time) })),
    ];
    for (const d of drawables.sort((a, b) => a.y - b.y)) d.draw();
    for (const f of this.floats) {
      const age = (time - f.born) / FLOAT_MS;
      ctx.globalAlpha = Math.max(0, 1 - age);
      ctx.font = 'bold 15px system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillStyle = 'rgba(16,21,31,0.85)';
      ctx.fillText(f.text, f.x + 1, f.y - age * 22 + 1);
      ctx.fillStyle = f.color;
      ctx.fillText(f.text, f.x, f.y - age * 22);
      ctx.globalAlpha = 1;
    }
  }

  /** The zone's static background, drawn once per zone and size (it does not change per frame). */
  private backgroundImage(scale: number): HTMLCanvasElement {
    const width = Math.round(WORLD_W * scale);
    if (this.background?.width !== width) {
      const image = document.createElement('canvas');
      image.width = width;
      image.height = Math.round(WORLD_H * scale);
      const ctx = image.getContext('2d')!;
      ctx.setTransform(scale, 0, 0, scale, 0, 0);
      this.drawBackground(ctx);
      this.background = image;
    }
    return this.background;
  }

  private drawCritter(c: Critter, time: number): void {
    const { ctx } = this;
    let alpha = 1;
    let size = 1;
    if (!c.alive) {
      if (this.reduced) return;
      const age = (time - c.diedAt) / DEATH_MS;
      if (age >= 1) return;
      alpha = 1 - age;
      size = 1 - age * 0.6;
      // a puff of dust around the dying monster
      ctx.fillStyle = `rgba(230,230,230,${0.5 * (1 - age)})`;
      for (const [dx, dy] of [
        [-14, -8],
        [12, -12],
        [0, -20],
        [-6, 0],
        [10, 2],
      ] as const) {
        ctx.beginPath();
        ctx.arc(c.x + dx * (1 + age), c.y + dy * (1 + age) - 8, 4 + age * 6, 0, Math.PI * 2);
        ctx.fill();
      }
    } else if (!this.reduced) {
      alpha = Math.min(1, (time - c.bornAt) / FADE_IN_MS);
    }
    const flashing = c.alive && time < c.flashUntil;
    const shake = flashing && !this.reduced ? Math.sin(time / 15) * 2 : 0;
    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.translate(c.x + shake, c.y);
    ctx.scale(size, size);
    ctx.translate(-c.x, -c.y);
    if (this.reduced && c.targetedBy) {
      // still alternative to the fight: a ring under the monster that is being fought
      ctx.strokeStyle = '#f2c14e';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.ellipse(c.x, c.y + 2, 20, 7, 0, 0, Math.PI * 2);
      ctx.stroke();
    }
    if (c.kind === 'mole') this.drawMole(c);
    else if (c.kind === 'wisp') this.drawWisp(c);
    else this.drawHopper(c);
    if (flashing) {
      ctx.fillStyle = 'rgba(255,255,255,0.65)';
      ctx.beginPath();
      ctx.ellipse(c.x, c.y - (c.kind === 'wisp' ? 22 : 10), 15, 12, 0, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
  }

  private drawBackground(ctx: CanvasRenderingContext2D): void {
    const town = this.zone === 'town';
    const ridge = this.zone === 'ridge';
    const sky = ctx.createLinearGradient(0, 0, 0, 180);
    sky.addColorStop(0, town ? '#2c3e66' : ridge ? '#3b2f3f' : '#3a6b8c');
    sky.addColorStop(1, town ? '#6d7fa8' : ridge ? '#a2706a' : '#9cc7d6');
    ctx.fillStyle = sky;
    ctx.fillRect(0, 0, WORLD_W, 180);
    ctx.fillStyle = town ? '#6b6157' : ridge ? '#5a4a44' : '#4f8f3a';
    ctx.fillRect(0, 170, WORLD_W, WORLD_H - 170);
    if (ridge) {
      // ash slopes, dark rocks and drifting embers
      ctx.fillStyle = '#463a3a';
      ctx.beginPath();
      ctx.moveTo(0, 175);
      ctx.lineTo(160, 90);
      ctx.lineTo(300, 175);
      ctx.lineTo(420, 110);
      ctx.lineTo(620, 175);
      ctx.lineTo(720, 100);
      ctx.lineTo(WORLD_W, 175);
      ctx.fill();
      const random = seeded('ridge');
      ctx.fillStyle = '#2f2626';
      for (let i = 0; i < 9; i++) {
        const x = random() * WORLD_W;
        const y = 190 + random() * 160;
        const r = 8 + random() * 14;
        ctx.beginPath();
        ctx.moveTo(x - r, y);
        ctx.lineTo(x - r / 3, y - r);
        ctx.lineTo(x + r, y);
        ctx.fill();
      }
      for (let i = 0; i < 40; i++) {
        ctx.fillStyle = i % 2 ? '#f08a3c' : '#ffc070';
        ctx.fillRect(random() * WORLD_W, 180 + random() * 175, 2, 2);
      }
    } else if (town) {
      // houses and the shop stall
      const houses: [number, number, string][] = [
        [60, 90, '#a0522d'],
        [230, 70, '#8b6b3e'],
        [520, 85, '#7a4b6b'],
      ];
      for (const [x, w, roof] of houses) {
        ctx.fillStyle = '#d8c7a5';
        ctx.fillRect(x, 110, w, 70);
        ctx.fillStyle = roof;
        ctx.beginPath();
        ctx.moveTo(x - 10, 112);
        ctx.lineTo(x + w / 2, 70);
        ctx.lineTo(x + w + 10, 112);
        ctx.fill();
        ctx.fillStyle = '#4a3423';
        ctx.fillRect(x + w / 2 - 10, 145, 20, 35);
      }
      ctx.fillStyle = '#c0392b';
      ctx.fillRect(660, 120, 100, 14);
      ctx.fillStyle = '#e8d6b0';
      ctx.fillRect(668, 134, 84, 40);
      ctx.fillStyle = 'rgba(255,255,255,0.08)';
      for (let x = 0; x < WORLD_W; x += 40) ctx.fillRect(x, 190 + ((x / 40) % 2) * 20, 30, 4);
    } else {
      // trees and flowers of the meadow
      for (const [x, s] of [
        [70, 1],
        [180, 0.8],
        [430, 1.1],
        [610, 0.9],
        [740, 1],
      ] as [number, number][]) {
        ctx.fillStyle = '#5b3a1e';
        ctx.fillRect(x - 6 * s, 120, 12 * s, 55);
        ctx.fillStyle = '#2f6b2a';
        ctx.beginPath();
        ctx.arc(x, 110, 34 * s, 0, Math.PI * 2);
        ctx.fill();
      }
      const random = seeded('flowers');
      for (let i = 0; i < 60; i++) {
        ctx.fillStyle = ['#f6d743', '#f28fb1', '#ffffff'][i % 3]!;
        ctx.fillRect(random() * WORLD_W, 180 + random() * 175, 3, 3);
      }
    }
  }

  /** The meadow's monster: a mossy hopping blob drawn for this game. */
  private drawHopper(c: Critter): void {
    const { ctx } = this;
    const lift = this.reduced ? 0 : Math.abs(Math.sin(c.hop)) * 6;
    ctx.fillStyle = 'rgba(0,0,0,0.25)';
    ctx.beginPath();
    ctx.ellipse(c.x, c.y + 2, 12, 4, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = '#7fbf4d';
    ctx.beginPath();
    ctx.ellipse(c.x, c.y - 9 - lift, 13, 10, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = '#4d8a2c';
    ctx.fillRect(c.x - 9, c.y - 17 - lift, 6, 4);
    ctx.fillRect(c.x + 2, c.y - 19 - lift, 7, 4);
    ctx.fillStyle = '#1b1b1b';
    ctx.fillRect(c.x - 5, c.y - 11 - lift, 2, 3);
    ctx.fillRect(c.x + 3, c.y - 11 - lift, 2, 3);
  }

  /** The ridge's burrowing monster: a round ash-grey digger with a pale snout and claws. */
  private drawMole(c: Critter): void {
    const { ctx } = this;
    ctx.fillStyle = 'rgba(0,0,0,0.3)';
    ctx.beginPath();
    ctx.ellipse(c.x, c.y + 2, 15, 4, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = '#7d6a5f';
    ctx.beginPath();
    ctx.ellipse(c.x, c.y - 10, 16, 12, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = '#e3b9a3';
    ctx.beginPath();
    ctx.ellipse(c.x + 12, c.y - 9, 6, 4, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = '#f2e6d8';
    ctx.fillRect(c.x - 12, c.y - 2, 3, 4);
    ctx.fillRect(c.x - 6, c.y - 2, 3, 4);
    ctx.fillRect(c.x + 4, c.y - 2, 3, 4);
    ctx.fillStyle = '#1b1b1b';
    ctx.fillRect(c.x + 5, c.y - 15, 2, 2);
  }

  /** The ridge's floating monster: a small flame-like spirit that bobs in the air. */
  private drawWisp(c: Critter): void {
    const { ctx } = this;
    const bob = this.reduced ? 0 : Math.sin(c.hop) * 4;
    const y = c.y - 22 + bob;
    ctx.fillStyle = 'rgba(0,0,0,0.2)';
    ctx.beginPath();
    ctx.ellipse(c.x, c.y + 2, 9, 3, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = 'rgba(255,160,80,0.35)';
    ctx.beginPath();
    ctx.arc(c.x, y, 15, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = '#ffb35c';
    ctx.beginPath();
    ctx.moveTo(c.x - 9, y + 4);
    ctx.quadraticCurveTo(c.x - 6, y - 14, c.x, y - 18);
    ctx.quadraticCurveTo(c.x + 6, y - 14, c.x + 9, y + 4);
    ctx.quadraticCurveTo(c.x, y + 12, c.x - 9, y + 4);
    ctx.fill();
    ctx.fillStyle = '#3a1d0e';
    ctx.fillRect(c.x - 4, y - 3, 2, 3);
    ctx.fillRect(c.x + 2, y - 3, 2, 3);
  }

  private drawActor(a: Actor, time: number): void {
    const { ctx } = this;
    const [skin = 0, hair = 0, tunic = 0] = a.player.look;
    const x = a.x;
    const y = a.y;
    const swing = time < a.swingUntil ? 1 - (a.swingUntil - time) / SWING_MS : -1;
    ctx.fillStyle = 'rgba(0,0,0,0.3)';
    ctx.beginPath();
    ctx.ellipse(x, y + 2, 11, 4, 0, 0, Math.PI * 2);
    ctx.fill();
    // The body faces its target: draw it mirrored when facing left. It leans in while swinging.
    ctx.save();
    ctx.translate(x + (swing >= 0 ? a.face * 3 : 0), y);
    ctx.scale(a.face, 1);
    const stride = a.moving ? Math.sin(time / 90) * 3 : 0;
    // legs, tunic, armor (src/client/gear.ts), head, hair, eyes
    ctx.fillStyle = '#2d2a26';
    ctx.fillRect(-6, -10 + stride, 4, 11 - stride);
    ctx.fillRect(2, -10 - stride, 4, 11 + stride);
    ctx.fillStyle = PALETTE.tunic[tunic] ?? PALETTE.tunic[0];
    ctx.fillRect(-9, -30, 18, 21);
    if (a.player.armor) {
      const armor = ARMOR_ART[a.player.armor];
      if (armor) armor(ctx);
      else {
        ctx.fillStyle = 'rgba(40,40,40,0.35)';
        ctx.fillRect(-9, -30, 18, 9);
      }
    }
    ctx.fillStyle = PALETTE.skin[skin] ?? PALETTE.skin[0];
    ctx.beginPath();
    ctx.arc(0, -38, 9, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = PALETTE.hair[hair] ?? PALETTE.hair[0];
    ctx.beginPath();
    ctx.arc(0, -41, 9, Math.PI, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = '#1b1b1b';
    ctx.fillRect(1, -39, 2, 2);
    ctx.fillRect(5, -39, 2, 2);
    // the equipped weapon (or the fist): raised, then swung down through the swing
    const angle = swing >= 0 ? -1.3 + swing * 2.2 : -1.1;
    ctx.save();
    ctx.translate(9, -22);
    ctx.rotate(angle);
    if (a.player.weapon) {
      const weapon = WEAPON_ART[a.player.weapon];
      if (weapon) weapon(ctx);
      else {
        ctx.strokeStyle = '#d9d9d9';
        ctx.lineWidth = 3;
        ctx.beginPath();
        ctx.moveTo(0, 0);
        ctx.lineTo(16, 0);
        ctx.stroke();
      }
    }
    ctx.fillStyle = PALETTE.skin[skin] ?? PALETTE.skin[0];
    ctx.fillRect(-2, -2, 5, 5);
    ctx.restore();
    if (swing >= 0) {
      // the swing's arc
      ctx.strokeStyle = `rgba(255,255,255,${0.9 * (1 - swing)})`;
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.arc(9, -22, 24, -1.3, -1.3 + swing * 2.2);
      ctx.stroke();
    }
    ctx.restore();
    if (this.reduced && a.fight?.phase === 'attack') {
      // still alternative: a sword mark while the character fights
      ctx.font = '14px system-ui, "Segoe UI Emoji", sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('⚔️', x + 16, y - 44);
    }
    // name tag
    ctx.font = '600 12px system-ui, sans-serif';
    ctx.textAlign = 'center';
    a.labelWidth ||= ctx.measureText(a.label).width + 10;
    ctx.fillStyle = a.self ? 'rgba(242,193,78,0.92)' : 'rgba(16,21,31,0.8)';
    ctx.fillRect(x - a.labelWidth / 2, y - 66, a.labelWidth, 16);
    ctx.fillStyle = a.self ? '#10151f' : '#e8edf5';
    ctx.fillText(a.label, x, y - 54);
    if (a.bubble && a.bubble.until > time) this.drawBubble(x, y - 72, a.bubble.text);
    else a.bubble = null;
  }

  private drawBubble(x: number, y: number, text: string): void {
    const { ctx } = this;
    ctx.font = '16px system-ui, "Segoe UI Emoji", "Apple Color Emoji", sans-serif';
    const width = ctx.measureText(text).width + 18;
    ctx.fillStyle = '#ffffff';
    ctx.beginPath();
    ctx.roundRect(x - width / 2, y - 28, width, 26, 8);
    ctx.fill();
    ctx.beginPath();
    ctx.moveTo(x - 5, y - 3);
    ctx.lineTo(x, y + 4);
    ctx.lineTo(x + 5, y - 3);
    ctx.fill();
    ctx.fillStyle = '#10151f';
    ctx.textAlign = 'center';
    ctx.fillText(text, x, y - 9);
  }
}
