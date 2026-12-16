/**
 * Baton's twirling ghost: a small 3D model drawn as ASCII, shaded with a brightness ramp,
 * inside an orbiting ring of characters. Pure math with no DOM or Node imports, so the
 * renderer draws it live on the welcome page and scripts/ghost-svg.mjs turns it into the
 * README's animated SVG.
 *
 * The model is Baton's own ghost: a round dome on a straight body, a zigzag hem, two round
 * eyes with pupils and a small round mouth. It spins about its vertical axis, so the face
 * turns away and the plain back comes round.
 */

export interface GhostFrame {
  /** Ghost body, one string per row, spaces where there is nothing. */
  body: string[];
  /** Orbiting ring, same size as body, spaces elsewhere. */
  ring: string[];
}

export interface GhostOptions {
  cols?: number;
  rows?: number;
  /** Cell height divided by cell width. Terminals are about 2. */
  aspect?: number;
}

/** Dark to bright. */
const RING_CHARS = '+=*x=+o=';

/** Seconds for one full turn. */
export const GHOST_PERIOD = 6;

/** Zigzag from 0 to 1 and back, `n` teeth around a full circle. */
function zigzag(theta: number, n: number): number {
  const p = (theta / (2 * Math.PI)) * n;
  const f = p - Math.floor(p);
  return 1 - Math.abs(2 * f - 1);
}

/**
 * One frame at time `t` seconds. Rotation, bob and ring all loop every GHOST_PERIOD
 * seconds, so frames at t and t + GHOST_PERIOD match.
 */
export function ghostFrame(t: number, opts: GhostOptions = {}): GhostFrame {
  const cols = opts.cols ?? 72;
  const rows = opts.rows ?? 38;
  const aspect = opts.aspect ?? 2;
  const phase = (((t % GHOST_PERIOD) + GHOST_PERIOD) % GHOST_PERIOD) / GHOST_PERIOD;
  const turn = phase * 2 * Math.PI;
  // Shimmer ticks, eight a second, wrapping with the loop.
  const tick = Math.floor(phase * GHOST_PERIOD * 8);

  // A twirl that lingers a little on the face: ease the angle but keep one turn per loop.
  const angle = turn - 0.35 * Math.sin(turn);
  const bob = 0.05 * Math.sin(turn * 2);
  const ca = Math.cos(angle);
  const sa = Math.sin(angle);

  // World units: x across, y up. The ghost fills about 60% of the width.
  const halfW = 1.1;
  const unitPerCol = (2 * halfW) / cols;
  const unitPerRow = unitPerCol * aspect;
  const halfH = (rows * unitPerRow) / 2;

  const R = 0.74; // body radius
  const depth = 0.72; // front-to-back squash, so the silhouette breathes as it turns
  const domeY = 0.1 + bob; // centre of the dome
  const hemY = -0.78 + bob; // where the zigzag teeth end
  const toothH = 0.3;
  const teeth = 6;

  // Light from upper left, a little in front.
  const L = norm([-0.55, 0.6, 0.6]);

  const body: string[] = [];
  const ring: string[] = [];
  const solid: boolean[][] = [];

  for (let r = 0; r < rows; r++) {
    const y = halfH - (r + 0.5) * unitPerRow;
    let line = '';
    const solidRow: boolean[] = [];
    const h = Math.max(0, y - domeY);
    const rad2 = R * R - h * h; // squared radius of the cross-section at this height
    for (let c = 0; c < cols; c++) {
      const x = -halfW + (c + 0.5) * unitPerCol;
      solidRow.push(false);
      if (rad2 <= 0 || y < hemY - toothH * 0.05) {
        line += ' ';
        continue;
      }
      // Body frame: bx = x*ca + z*sa, bz = -x*sa + z*ca. Ellipse bx^2 + (bz/depth)^2 = rad2.
      const d2 = depth * depth;
      const A = sa * sa + (ca * ca) / d2;
      const B = 2 * (x * ca * sa - (x * sa * ca) / d2);
      const C = x * x * ca * ca + (x * x * sa * sa) / d2 - rad2;
      const disc = B * B - 4 * A * C;
      if (disc < 0) {
        line += ' ';
        continue;
      }
      const sq = Math.sqrt(disc);
      const hits = [(-B + sq) / (2 * A), (-B - sq) / (2 * A)]; // front (toward viewer, +z) first
      let ch = ' ';
      for (let k = 0; k < 2; k++) {
        const z = hits[k];
        const bx = x * ca + z * sa;
        const bz = -x * sa + z * ca;
        const theta = Math.atan2(bx, bz / depth); // 0 = face
        const hem = hemY + toothH * zigzag(theta + Math.PI / teeth, teeth);
        if (y < hem) break; // between two teeth: empty, so the zigzag reads cleanly
        // Normal in body space, then back to world.
        const nb = [bx, h, bz / d2];
        const n = norm([nb[0] * ca - nb[2] * sa, nb[1], nb[0] * sa + nb[2] * ca]);
        const diffuse = Math.max(0, n[0] * L[0] + n[1] * L[1] + n[2] * L[2]);
        const facing = Math.max(0, n[2]); // 1 faces the viewer, 0 is the silhouette edge
        const face = faceMark(theta * R, y - bob);
        if (face === 'hole') {
          ch = ' ';
          solidRow[c] = true;
          break;
        }
        // A texture stuck to the surface, so it slides round as the ghost turns, plus a
        // shimmer that changes a few cells every tick.
        const u = Math.floor((theta * R) / unitPerCol);
        const grain = hash(u, r, 0);
        const shimmer = hash(u, r, tick + 1);
        if (facing < 0.14) ch = grain < 0.5 ? '\u00b7' : '~';
        else if (face === 'pupil') ch = shimmer < 0.5 ? '@' : '$';
        else if (face === 'rim') ch = pick('%x=+', shimmer);
        else if (y < hem + 0.05) ch = pick('x%o=', shimmer);
        else {
          const lum = 0.5 + 0.5 * diffuse - (facing < 0.3 ? 0.2 : 0);
          if (lum > 0.6) ch = shimmer < 0.05 ? '%' : grain < 0.2 ? '@' : '$';
          else if (lum > 0.46) ch = shimmer < 0.1 ? 'x' : grain < 0.6 ? '@' : '$';
          else if (lum > 0.32) ch = pick('%%@x', shimmer);
          else ch = pick('x=+*', shimmer);
        }
        solidRow[c] = true;
        break;
      }
      line += ch;
    }
    body.push(line);
    solid.push(solidRow);
  }

  // The ring: an elliptical band round the ghost, broken into dashes that travel round it.
  const rx = 1.0;
  const ry = Math.min(halfH - unitPerRow * 0.7, 1.12);
  const grid: string[][] = Array.from({ length: rows }, () => Array.from({ length: cols }, () => ' '));
  for (let r = 0; r < rows; r++) {
    const y = halfH - (r + 0.5) * unitPerRow - bob * 0.5;
    for (let c = 0; c < cols; c++) {
      if (solid[r][c]) continue;
      const x = -halfW + (c + 0.5) * unitPerCol;
      const e = Math.hypot(x / rx, y / ry);
      // Band thickness in cells, so it is about two columns wide at the sides and one row at the top.
      const step = Math.hypot(unitPerCol / rx, 0) * 1.1 + Math.abs(y / ry) * (unitPerRow / ry) * 0.35;
      const off = (e - 1) / step;
      if (off < -1 || off > 1) continue;
      const a = Math.atan2(y / ry, x / rx);
      const outer = off > 0;
      const speed = outer ? 1 : -1;
      const wave = Math.sin(a * (outer ? 5 : 4) - speed * turn * 2);
      if (wave < (outer ? -0.75 : -0.35)) continue;
      // Runs of one character, like ++++==== , that travel with the dashes.
      const seg = Math.floor((a / (2 * Math.PI)) * 40 + speed * phase * 40 + (outer ? 0 : 3));
      grid[r][c] = RING_CHARS[((seg % RING_CHARS.length) + RING_CHARS.length) % RING_CHARS.length];
    }
  }
  for (const g of grid) ring.push(g.join(''));
  return { body, ring };
}

/** Face features in surface coordinates: u along the surface (0 at the face), v up. */
function faceMark(u: number, v: number): 'hole' | 'pupil' | 'rim' | null {
  const eyeV = 0.12;
  for (const eu of [-0.27, 0.27]) {
    const du = u - eu;
    const dv = (v - eyeV) * 0.9;
    const d = Math.hypot(du, dv);
    if (d < 0.075) return 'pupil';
    if (d < 0.165) return 'hole';
    if (d < 0.205) return 'rim';
  }
  // A small round mouth.
  const m = Math.hypot(u / 1.3, v + 0.2);
  if (m < 0.07) return 'hole';
  if (m < 0.11) return 'rim';
  return null;
}

/** A stable pseudo-random number in [0, 1) for a cell and tick. */
function hash(a: number, b: number, c: number): number {
  let h = Math.imul(a | 0, 374761393) ^ Math.imul(b | 0, 668265263) ^ Math.imul(c | 0, 2147483647);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

function pick(chars: string, x: number): string {
  return chars[Math.min(chars.length - 1, Math.floor(x * chars.length))];
}

function norm(v: number[]): number[] {
  const l = Math.hypot(v[0], v[1], v[2]) || 1;
  return [v[0] / l, v[1] / l, v[2] / l];
}
