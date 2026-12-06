// Equipment drawn on the character (P3): original art, drawn in code, one look per item. Each
// function draws in the character's own coordinates, facing right (the scene mirrors it):
// - armor: the feet are at (0, 0); the tunic covers x -9..9, y -30..-9; the legs reach y -10..0;
// - weapons: the hand is at (0, 0) and the weapon points along +x (the scene rotates it per swing).
// An item without art here falls back to a plain line or tint; test/unit/gear.test.ts requires art
// for every item in src/shared/content.ts.

/** The part of CanvasRenderingContext2D these drawings use (so unit tests need no DOM). */
export interface Pen {
  fillStyle: unknown;
  strokeStyle: unknown;
  lineWidth: number;
  beginPath(): void;
  closePath(): void;
  moveTo(x: number, y: number): void;
  lineTo(x: number, y: number): void;
  quadraticCurveTo(cpx: number, cpy: number, x: number, y: number): void;
  arc(x: number, y: number, radius: number, start: number, end: number): void;
  ellipse(
    x: number,
    y: number,
    rx: number,
    ry: number,
    rotation: number,
    start: number,
    end: number,
  ): void;
  fill(): void;
  stroke(): void;
  fillRect(x: number, y: number, w: number, h: number): void;
}

type Draw = (ctx: Pen) => void;

function poly(ctx: Pen, fill: string, points: number[]): void {
  ctx.fillStyle = fill;
  ctx.beginPath();
  ctx.moveTo(points[0]!, points[1]!);
  for (let i = 2; i < points.length; i += 2) ctx.lineTo(points[i]!, points[i + 1]!);
  ctx.closePath();
  ctx.fill();
}

function line(ctx: Pen, stroke: string, width: number, points: number[]): void {
  ctx.strokeStyle = stroke;
  ctx.lineWidth = width;
  ctx.beginPath();
  ctx.moveTo(points[0]!, points[1]!);
  for (let i = 2; i < points.length; i += 2) ctx.lineTo(points[i]!, points[i + 1]!);
  ctx.stroke();
}

export const WEAPON_ART: Record<string, Draw> = {
  /** Fang Knife: a short ivory blade, slightly curved, on a dark grip. */
  hopper_fang(ctx) {
    line(ctx, '#5a3a22', 3, [-1, 0, 6, 0]);
    line(ctx, '#3a2414', 2, [6, -3, 6, 3]);
    ctx.fillStyle = '#efe6cf';
    ctx.beginPath();
    ctx.moveTo(6, -2);
    ctx.quadraticCurveTo(13, -4, 19, 1);
    ctx.quadraticCurveTo(12, 2, 6, 2);
    ctx.closePath();
    ctx.fill();
  },
  /** Oak Club: a thick wooden club that widens toward the end, with knots. */
  oak_club(ctx) {
    line(ctx, '#6b4423', 3, [-1, 0, 8, 0]);
    poly(ctx, '#8b5a2b', [7, -2, 21, -4.5, 22, 0, 21, 4.5, 7, 2]);
    ctx.fillStyle = '#5e3a1a';
    ctx.beginPath();
    ctx.arc(15, -1.5, 1.2, 0, Math.PI * 2);
    ctx.arc(18.5, 1.8, 1, 0, Math.PI * 2);
    ctx.fill();
  },
  /** Copper Hatchet: a long wooden handle with a copper blade on one side. */
  copper_hatchet(ctx) {
    line(ctx, '#7a5230', 2.5, [-1, 0, 20, 0]);
    ctx.fillStyle = '#c8733a';
    ctx.beginPath();
    ctx.moveTo(13, -1);
    ctx.lineTo(19, -1);
    ctx.quadraticCurveTo(22, -6, 19, -11);
    ctx.quadraticCurveTo(15, -8, 13, -4);
    ctx.closePath();
    ctx.fill();
    line(ctx, '#f0a868', 1.2, [20.4, -2.5, 20.4, -9]);
  },
  /** Mole Claw: a dark bracer with three curved claws. */
  mole_claw(ctx) {
    poly(ctx, '#4a3b30', [-2, -4, 5, -4, 5, 4, -2, 4]);
    ctx.strokeStyle = '#2b2622';
    ctx.lineWidth = 2;
    for (const dy of [-3, 0, 3]) {
      ctx.beginPath();
      ctx.moveTo(5, dy);
      ctx.quadraticCurveTo(11, dy - 1, 14, dy + 3);
      ctx.stroke();
    }
    ctx.fillStyle = '#d9d2c3';
    for (const dy of [-3, 0, 3]) ctx.fillRect(13, dy + 2, 2, 2);
  },
};

export const ARMOR_ART: Record<string, Draw> = {
  /** Quilted Vest: an open beige vest over the tunic, with quilting seams. */
  quilted_vest(ctx) {
    poly(ctx, '#d8c39a', [-10, -30, -2, -30, -2, -11, -10, -11]);
    poly(ctx, '#d8c39a', [2, -30, 10, -30, 10, -11, 2, -11]);
    ctx.strokeStyle = '#b39a6c';
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (const y of [-25, -19, -14]) {
      ctx.moveTo(-10, y);
      ctx.lineTo(-2, y);
      ctx.moveTo(2, y);
      ctx.lineTo(10, y);
    }
    ctx.stroke();
  },
  /** Riveted Jerkin: brown leather with shoulder pads, rivets and a belt. */
  riveted_jerkin(ctx) {
    poly(ctx, '#7b4a2a', [-10, -30, 10, -30, 10, -10, -10, -10]);
    ctx.fillStyle = '#5c361e';
    ctx.beginPath();
    ctx.ellipse(-8, -29, 5, 3.5, 0, 0, Math.PI * 2);
    ctx.ellipse(8, -29, 5, 3.5, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = '#e2c98f';
    for (const y of [-25, -20, -16]) {
      for (const x of [-5, 0, 5]) ctx.fillRect(x - 0.8, y - 0.8, 1.6, 1.6);
    }
    poly(ctx, '#3b2414', [-10, -14, 10, -14, 10, -11, -10, -11]);
    poly(ctx, '#c9a14a', [-1.5, -14.5, 1.5, -14.5, 1.5, -10.5, -1.5, -10.5]);
  },
  /** Ashweave Coat: a long grey coat to the knees, with an ember-orange trim and a high collar. */
  ashweave_coat(ctx) {
    poly(ctx, '#5d5f66', [-10, -31, 10, -31, 12, -3, -12, -3]);
    line(ctx, '#e0773a', 2, [-12, -3.5, 12, -3.5]);
    line(ctx, '#e0773a', 1.5, [1, -30, 1, -4]);
    poly(ctx, '#474950', [-7, -34, 7, -34, 6, -29, -6, -29]);
    ctx.fillStyle = 'rgba(224,119,58,0.75)';
    for (const [x, y] of [
      [-6, -22],
      [6, -16],
      [-4, -9],
    ] as const) {
      ctx.fillRect(x, y, 1.5, 1.5);
    }
  },
};
