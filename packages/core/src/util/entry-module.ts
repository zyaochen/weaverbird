import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/**
 * True when the module is the process entry point. npm installs bins as symlinks, so argv[1]
 * is the symlink while import.meta.url is the resolved file; compare real paths.
 */
export function isEntryModule(importMetaUrl: string, argv1: string | undefined = process.argv[1]): boolean {
  if (argv1 === undefined) return false;
  const self = fileURLToPath(importMetaUrl);
  if (argv1 === self) return true;
  try {
    return realpathSync(argv1) === realpathSync(self);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}
