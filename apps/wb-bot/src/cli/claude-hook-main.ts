#!/usr/bin/env node
import { isEntryModule } from '../../../../packages/core/src/util/entry-module.js';
import { runGlobalClaudeHook } from './hooks.js';

/** The hook `wb-bot hooks install` puts in ~/.claude/settings.json; kept apart from main.ts so it starts fast. */
if (isEntryModule(import.meta.url)) {
  runGlobalClaudeHook(process.argv.slice(2));
  process.exit(0);
}
