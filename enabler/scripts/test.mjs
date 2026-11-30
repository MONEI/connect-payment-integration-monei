import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// The Connect npm buildpack still supplies Jest's coverage options.
const args = process.argv
  .slice(2)
  .map((arg) =>
    arg
      .replace(/^--collectCoverageFrom(?==|$)/, '--coverage.include')
      .replace(/^--coverageReporters(?==|$)/, '--coverage.reporter'),
  );
const vitest = fileURLToPath(new URL('vitest.mjs', import.meta.resolve('vitest/package.json')));
const result = spawnSync(process.execPath, [vitest, 'run', ...args], { stdio: 'inherit' });
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
