/** 单 bot 模式下进程环境里一个飞书凭证都没有: 多半是 npm 全局安装后还没生成配置. */
export const MISSING_CREDENTIALS_HINT = [
  '没有找到飞书凭证 (LARK_APP_ID / LARK_APP_SECRET).',
  '先运行 `wb-bot init` 生成配置, 再用 `wb-bot --bot <id>` 启动;',
  '从源码仓库运行时也可以把凭证写进 apps/wb-bot/.env.',
].join('\n');

export function lacksLarkCredentials(env: NodeJS.ProcessEnv): boolean {
  return !env['LARK_APP_ID']?.trim() && !env['LARK_APP_SECRET']?.trim();
}

/** better-sqlite3 was built for another Node major (switched Node after installing). */
export function nativeModuleHint(error: unknown): string | undefined {
  const message = error instanceof Error ? error.message : String(error);
  if (!/NODE_MODULE_VERSION|compiled against a different Node\.js version/.test(message)) return undefined;
  return `better-sqlite3 是用另一个 Node 主版本编译的 (现在是 ${process.version}). 用现在的 Node 重新安装 weaverbird (npm 全局安装就重新 npm i -g 一次); 源码运行时执行 npm rebuild better-sqlite3.`;
}
