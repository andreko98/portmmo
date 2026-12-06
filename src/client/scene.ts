// Canvas 2D scene of one zone channel. Everything here is cosmetic and drawn in code (original art,
// no image files): the server only sends who is present and their emotes; each client animates the
// characters and monsters itself. With prefers-reduced-motion nothing wanders.
import type { PublicPlayer } from '../shared/api';
import { PALETTE } from '../shared/content';

const BUBBLE_MS = 4000;
const WORLD_W = 800;
const WORLD_H = 360;

interface Actor {
  player: PublicPlayer;
  self: boolean;
  x: number;
  y: number;
  tx: number;
  ty: number;
  waitUntil: number;
  bubble: { text: string; until: number } | null;
}

interface Critter {
  kind: 'hopper' | 'mole' | 'wisp';
  x: number;
  y: number;
  tx: number;
  ty: number;
  waitUntil: number;
  hop: number;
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

export class Scene {
  private actors = new Map<string, Actor>();
  private critters: Critter[] = [];
  private zone = 'town';
  private frame = 0;
  private readonly reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
  private readonly ctx: CanvasRenderingContext2D;

  constructor(private readonly canvas: HTMLCanvasElement) {
    this.ctx = canvas.getContext('2d')!;
    new ResizeObserver(() => this.resize()).observe(canvas);
    this.resize();
  }

  private resize(): void {
    const ratio = window.devicePixelRatio || 1;
    const width = this.canvas.clientWidth || WORLD_W;
    this.canvas.width = Math.round(width * ratio);
    this.canvas.height = Math.round(((width * WORLD_H) / WORLD_W) * ratio);
    this.draw(performance.now());
  }

  setZone(zone: string): void {
    this.zone = zone;
    const random = seeded(zone);
    const kinds: Critter['kind'][] =
      zone === 'meadow'
        ? ['hopper', 'hopper', 'hopper', 'hopper', 'hopper']
        : zone === 'ridge'
          ? ['mole', 'mole', 'mole', 'wisp', 'wisp']
          : [];
    this.critters = kinds.map((kind) => {
      const x = 80 + random() * 640;
      const y = 210 + random() * 120;
      return { kind, x, y, tx: x, ty: y, waitUntil: 0, hop: random() * 6 };
    });
    this.draw(performance.now());
  }

  /** Shows exactly these players; one already shown keeps its place (public ids are stable). */
  setPlayers(players: PublicPlayer[], selfPid: string): void {
    const shown = new Set(players.map((p) => p.pid));
    for (const pid of this.actors.keys()) if (!shown.has(pid)) this.actors.delete(pid);
    for (const player of players) this.add(player, player.pid === selfPid);
  }

  add(player: PublicPlayer, self = false): void {
    const actor = this.actors.get(player.pid);
    if (actor) {
      Object.assign(actor, { player, self });
      return;
    }
    const random = seeded(player.pid);
    const x = 60 + random() * 680;
    const y = 200 + random() * 130;
    this.actors.set(player.pid, { player, self, x, y, tx: x, ty: y, waitUntil: 0, bubble: null });
  }

  remove(pid: string): void {
    this.actors.delete(pid);
  }

  emote(pid: string, text: string): void {
    const actor = this.actors.get(pid);
    if (actor) actor.bubble = { text, until: performance.now() + BUBBLE_MS };
  }

  start(): void {
    const loop = (time: number) => {
      this.update(time);
      this.draw(time);
      this.frame = requestAnimationFrame(loop);
    };
    cancelAnimationFrame(this.frame);
    this.frame = requestAnimationFrame(loop);
  }

  private update(time: number): void {
    if (this.reduced) return;
    const wander = (
      a: { x: number; y: number; tx: number; ty: number; waitUntil: number },
      speed: number,
    ) => {
      const dx = a.tx - a.x;
      const dy = a.ty - a.y;
      const distance = Math.hypot(dx, dy);
      if (distance > 1) {
        a.x += (dx / distance) * Math.min(speed, distance);
        a.y += (dy / distance) * Math.min(speed, distance);
      } else if (time > a.waitUntil) {
        a.tx = Math.max(40, Math.min(WORLD_W - 40, a.x + (Math.random() - 0.5) * 220));
        a.ty = Math.max(190, Math.min(WORLD_H - 20, a.y + (Math.random() - 0.5) * 90));
        a.waitUntil = time + 1500 + Math.random() * 4000;
      }
    };
    for (const actor of this.actors.values()) wander(actor, 0.6);
    for (const critter of this.critters) {
      wander(critter, 0.9);
      critter.hop += 0.12;
    }
  }

  private draw(time: number): void {
    const { ctx, canvas } = this;
    const scale = canvas.width / WORLD_W;
    ctx.setTransform(scale, 0, 0, scale, 0, 0);
    this.drawBackground();
    const drawables: { y: number; draw: () => void }[] = [
      ...this.critters.map((c) => ({
        y: c.y,
        draw: () =>
          c.kind === 'mole'
            ? this.drawMole(c)
            : c.kind === 'wisp'
              ? this.drawWisp(c)
              : this.drawHopper(c),
      })),
      ...[...this.actors.values()].map((a) => ({ y: a.y, draw: () => this.drawActor(a, time) })),
    ];
    for (const d of drawables.sort((a, b) => a.y - b.y)) d.draw();
  }

  private drawBackground(): void {
    const { ctx } = this;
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
    ctx.fillStyle = 'rgba(0,0,0,0.3)';
    ctx.beginPath();
    ctx.ellipse(x, y + 2, 11, 4, 0, 0, Math.PI * 2);
    ctx.fill();
    // legs, tunic (armor tints it darker), head, hair, eyes
    ctx.fillStyle = '#2d2a26';
    ctx.fillRect(x - 6, y - 10, 4, 11);
    ctx.fillRect(x + 2, y - 10, 4, 11);
    ctx.fillStyle = PALETTE.tunic[tunic] ?? PALETTE.tunic[0];
    ctx.fillRect(x - 9, y - 30, 18, 21);
    if (a.player.armor) {
      ctx.fillStyle = 'rgba(40,40,40,0.35)';
      ctx.fillRect(x - 9, y - 30, 18, 9);
    }
    ctx.fillStyle = PALETTE.skin[skin] ?? PALETTE.skin[0];
    ctx.beginPath();
    ctx.arc(x, y - 38, 9, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = PALETTE.hair[hair] ?? PALETTE.hair[0];
    ctx.beginPath();
    ctx.arc(x, y - 41, 9, Math.PI, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = '#1b1b1b';
    ctx.fillRect(x - 4, y - 39, 2, 2);
    ctx.fillRect(x + 2, y - 39, 2, 2);
    if (a.player.weapon) {
      ctx.strokeStyle = '#d9d9d9';
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.moveTo(x + 10, y - 20);
      ctx.lineTo(x + 18, y - 34);
      ctx.stroke();
    }
    // name tag
    ctx.font = '600 12px system-ui, sans-serif';
    ctx.textAlign = 'center';
    const label = `${a.player.name} · ${a.player.level}`;
    const width = ctx.measureText(label).width + 10;
    ctx.fillStyle = a.self ? 'rgba(242,193,78,0.92)' : 'rgba(16,21,31,0.8)';
    ctx.fillRect(x - width / 2, y - 66, width, 16);
    ctx.fillStyle = a.self ? '#10151f' : '#e8edf5';
    ctx.fillText(label, x, y - 54);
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
