import { describe, expect, it } from 'vitest';
import { matchApprovalGate } from '../../packages/core/src/approval-gate/matcher.js';

describe('approval gate matcher', () => {
  it('matches writeToMainBranch for git push to main', () => {
    const match = matchApprovalGate('Bash', { command: 'git push origin HEAD:main' });
    expect(match?.anchor).toBe('writeToMainBranch');
    expect(match?.approverPolicy).toBe('owner_and_code_owner');
    expect(match?.timeoutMs).toBe(10 * 60 * 1000);
  });

  it('matches envVarChange for .env writes', () => {
    const match = matchApprovalGate('Edit', { file_path: '/repo/apps/wb-bot/.env' });
    expect(match?.anchor).toBe('envVarChange');
    expect(match?.approverPolicy).toBe('owner');
    expect(match?.timeoutMs).toBe(30 * 60 * 1000);
  });

  it('matches externalDepUpgrade for dependency manifest edits', () => {
    const match = matchApprovalGate('Write', { file_path: '/repo/package.json' });
    expect(match?.anchor).toBe('externalDepUpgrade');
    expect(match?.approverPolicy).toBe('owner');
    expect(match?.timeoutMs).toBe(60 * 60 * 1000);
  });

  it('matches externalDepUpgrade for package manager commands', () => {
    const match = matchApprovalGate('Bash', { command: 'pnpm add zod@latest' });
    expect(match?.anchor).toBe('externalDepUpgrade');
  });

  it('returns null for non-dangerous commands', () => {
    expect(matchApprovalGate('Bash', { command: 'npm test' })).toBeNull();
    expect(matchApprovalGate('Read', { file_path: '/repo/README.md' })).toBeNull();
  });
});

describe('deleteOutsideCwd', () => {
  const ctx = { cwd: '/work/repo', home: '/Users/me' };
  const match = (command: string, context = ctx) => matchApprovalGate('Bash', { command }, context)?.anchor ?? null;

  it('lets rm inside the working directory run', () => {
    expect(match('rm -rf dist build/tmp')).toBeNull();
    expect(match('rm -f /work/repo/a.log ./b.log')).toBeNull();
    expect(match('cd sub && rm -rf node_modules')).toBeNull();
    expect(match('echo rm -rf /')).toBeNull();
    expect(match('git rm --cached secret.txt')).toBeNull();
  });

  it('asks before deleting outside the working directory', () => {
    for (const command of [
      'rm -rf /',
      'rm -rf ~',
      'rm -rf ~/Documents',
      'rm -rf "$HOME/.ssh"',
      'sudo rm -rf /var/lib/x',
      'rm -rf ../other-repo',
      'rm -rf .',
      'rm -rf /work/repo',
      'rm -rf /work/repo-backup',
      'npm test && rm -r -- /etc/hosts',
      'rm -rf $BUILD_DIR',
      'FOO=1 /bin/rm x /tmp/y',
    ]) {
      expect(match(command), command).toBe('deleteOutsideCwd');
    }
  });

  it('is owner-approved with a 10 minute timeout', () => {
    const result = matchApprovalGate('Bash', { command: 'rm -rf ~/x' }, ctx);
    expect(result?.approverPolicy).toBe('owner');
    expect(result?.timeoutMs).toBe(10 * 60 * 1000);
  });

  it('without a cwd only flags absolute, home and parent paths', () => {
    expect(match('rm -rf dist', { home: '/Users/me' } as typeof ctx)).toBeNull();
    expect(match('rm -rf ../x', { home: '/Users/me' } as typeof ctx)).toBe('deleteOutsideCwd');
    expect(match('rm -rf /tmp/x', { home: '/Users/me' } as typeof ctx)).toBe('deleteOutsideCwd');
  });
});
