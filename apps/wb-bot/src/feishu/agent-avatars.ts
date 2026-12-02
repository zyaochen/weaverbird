import { deflateSync } from 'node:zlib';

/**
 * Built-in card header avatars: a pixel-art weaverbird on a round disc, one plumage per agent,
 * encoded to PNG at startup so the package ships no image files. A logo in the icon dir
 * (agent-icons.ts) takes precedence.
 *
 * Legend: `.` transparent, `b` body, `d` wing / tail / crest, `w` eye white, `k` pupil,
 * `y` beak and feet, `r` cheek.
 */
const BIRD = [
  '.........dd.......',
  '........dd........',
  '.......bbbbbb.....',
  '......bbbbbbbb....',
  '.....bbbbbbwwbb...',
  '.....bbbbbbwkbyy..',
  'd....bbbbbbbbbyyy.',
  'dd...bbbbbbbbbyy..',
  'ddd.bbbbbbbbrbb...',
  '.ddddbbbbbbbbbb...',
  '..ddbdddddbbbbb...',
  '...bddddddbbbbb...',
  '...bbddddbbbbbb...',
  '....bbbbbbbbbb....',
  '......bbbbbb......',
  '.......y..y.......',
  '......yy.yy.......',
];

/** Cells per side of the avatar, and where the bird sits on the disc. */
const SIZE = 24;
const BIRD_OFFSET = { x: 3, y: 3 };

/** The disc (`c`) with a ring (`o`) and the bird drawn over it. */
function avatarGrid(): string[] {
  const center = SIZE / 2;
  return Array.from({ length: SIZE }, (_, y) => Array.from({ length: SIZE }, (_, x) => {
    const cell = BIRD[y - BIRD_OFFSET.y]?.[x - BIRD_OFFSET.x];
    if (cell && cell !== '.') return cell;
    const distance = Math.hypot(x + 0.5 - center, y + 0.5 - center);
    if (distance > center) return '.';
    return distance > center - 1.2 ? 'o' : 'c';
  }).join(''));
}

type Rgba = [number, number, number, number];

type Plumage = { disc: Rgba; body: Rgba; wing: Rgba };

const PLUMAGE: Record<string, Plumage> = {
  'claude-code': { disc: [253, 240, 230, 255], body: [217, 119, 87, 255], wing: [168, 78, 52, 255] },
  codex: { disc: [228, 245, 239, 255], body: [16, 163, 127, 255], wing: [10, 104, 82, 255] },
};

/** Plumages for other agents (ACP agents from WB_ACP_AGENTS), picked by a hash of the id. */
const EXTRA_PLUMAGE: readonly Plumage[] = [
  { disc: [229, 239, 253, 255], body: [66, 133, 244, 255], wing: [32, 84, 170, 255] },
  { disc: [240, 233, 252, 255], body: [139, 92, 246, 255], wing: [91, 54, 176, 255] },
  { disc: [224, 244, 248, 255], body: [8, 145, 178, 255], wing: [14, 96, 120, 255] },
  { disc: [253, 232, 238, 255], body: [225, 80, 120, 255], wing: [160, 40, 80, 255] },
  { disc: [234, 237, 241, 255], body: [100, 116, 139, 255], wing: [51, 65, 85, 255] },
];

function plumageFor(agentId: string): Plumage {
  const known = PLUMAGE[agentId];
  if (known) return known;
  let hash = 0;
  for (const char of agentId) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return EXTRA_PLUMAGE[hash % EXTRA_PLUMAGE.length]!;
}

const FIXED: Record<string, Rgba> = {
  '.': [0, 0, 0, 0],
  w: [255, 255, 255, 255],
  k: [33, 33, 38, 255],
  y: [245, 184, 46, 255],
  r: [244, 143, 160, 255],
};

const SCALE = 6;

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function crc32(data: Buffer): number {
  let c = 0xffffffff;
  for (const byte of data) c = CRC_TABLE[(c ^ byte) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
}

/** RGBA PNG of `grid`, each cell drawn as a SCALE×SCALE block. */
export function encodePixelArt(grid: string[], palette: Record<string, Rgba>): Buffer {
  const width = grid[0]!.length * SCALE;
  const height = grid.length * SCALE;
  const raw = Buffer.alloc((width * 4 + 1) * height);
  grid.forEach((row, y) => {
    const line = Buffer.alloc(width * 4);
    [...row].forEach((cell, x) => {
      const color = palette[cell];
      if (!color) throw new Error(`agent-avatars: no colour for ${JSON.stringify(cell)}`);
      for (let i = 0; i < SCALE; i += 1) line.set(color, ((x * SCALE) + i) * 4);
    });
    for (let i = 0; i < SCALE; i += 1) {
      const offset = ((y * SCALE) + i) * (width * 4 + 1);
      raw[offset] = 0;
      line.copy(raw, offset + 1);
    }
  });
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 6, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/** The built-in avatar PNG for `agentId`: its own plumage, or one picked by id for other agents. */
export function defaultAgentAvatar(agentId: string): Buffer {
  const plumage = plumageFor(agentId);
  return encodePixelArt(avatarGrid(), { ...FIXED, c: plumage.disc, o: plumage.wing, b: plumage.body, d: plumage.wing });
}
