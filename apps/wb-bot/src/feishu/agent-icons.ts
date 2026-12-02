import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Logger } from 'pino';

/** Formats im.v1.image.create accepts that make sense for a logo. */
const ICON_EXTENSIONS = ['.png', '.jpg', '.jpeg', '.webp'];
const ICON_MAX_BYTES = 1024 * 1024;
const CACHE_FILE = 'agent-icons.json';

export type UploadImage = (content: Buffer) => Promise<string>;

/** `<dir>/<agentId>.<ext>`, first extension that exists wins. */
export function findAgentIconFile(dir: string, agentId: string): string | null {
  for (const ext of ICON_EXTENSIONS) {
    const path = join(dir, `${agentId}${ext}`);
    if (existsSync(path)) return path;
  }
  return null;
}

function readCache(path: string): Record<string, string> {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return Object.fromEntries(Object.entries(parsed).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
  }
  return {};
}

/**
 * Uploads the logo of each agent found in `dir` and returns agentId → image_key for the card
 * header icon. An image_key only works for the app that uploaded it, so the cache in `dataDir`
 * is keyed by app id and file hash, and a changed logo is uploaded again. A missing, oversized
 * or failed logo is skipped and that agent keeps its emoji.
 */
export async function loadAgentIcons(opts: {
  dir: string;
  agentIds: string[];
  appId: string;
  dataDir: string;
  upload: UploadImage;
  logger: Pick<Logger, 'info' | 'warn'>;
}): Promise<Record<string, string>> {
  const { dir, agentIds, appId, dataDir, upload, logger } = opts;
  if (!existsSync(dir)) return {};
  const cachePath = join(dataDir, CACHE_FILE);
  const cache = readCache(cachePath);
  const icons: Record<string, string> = {};
  let cacheChanged = false;
  for (const agentId of agentIds) {
    const path = findAgentIconFile(dir, agentId);
    if (!path) continue;
    const content = readFileSync(path);
    if (content.length > ICON_MAX_BYTES) {
      logger.warn({ agentId, path, bytes: content.length }, 'agent icon is larger than 1 MB, keeping the emoji');
      continue;
    }
    const key = `${appId}:${createHash('sha256').update(content).digest('hex')}`;
    const cached = cache[key];
    if (cached) {
      icons[agentId] = cached;
      continue;
    }
    try {
      icons[agentId] = await upload(content);
      cache[key] = icons[agentId];
      cacheChanged = true;
      logger.info({ agentId, path }, 'uploaded agent icon');
    } catch (error) {
      logger.warn({ agentId, path, error: error instanceof Error ? error.message : String(error) }, 'agent icon upload failed, keeping the emoji');
    }
  }
  if (cacheChanged) writeFileSync(cachePath, `${JSON.stringify(cache, null, 2)}\n`, { mode: 0o600 });
  return icons;
}
