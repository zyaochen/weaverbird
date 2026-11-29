import { fileURLToPath } from 'node:url';

/**
 * 同一棵目录树里的兄弟入口. 源码运行 (tsx) 时调用方是 .ts, 编译运行 (仓库 dist/ 或 npm 安装) 时是 .js;
 * 子进程入口要跟调用方用同一种扩展名, 否则装好的包里会去找不存在的 .ts.
 */
export function siblingEntry(importMetaUrl: string, relativePathWithoutExt: string): string {
  const ext = importMetaUrl.endsWith('.ts') ? '.ts' : '.js';
  return fileURLToPath(new URL(`${relativePathWithoutExt}${ext}`, importMetaUrl));
}
