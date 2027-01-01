import assert from 'node:assert/strict';
import { spawnSync, execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { cleanLintCache } from '../scripts/lib/clean-lint-cache.mjs';

// `--check` is the CI gate for #10189's outbound-deadline work: any fetch()
// call with no signal fails the lint job. The script audits `git ls-files`
// from its cwd, so each case runs it inside a throwaway repository.
const script = fileURLToPath(new URL('../scripts/audit-outbound-calls.mjs', import.meta.url));
const dirs = [];
after(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });

function repoWith(files) {
  const dir = mkdtempSync(join(tmpdir(), 'audit-outbound-'));
  dirs.push(dir);
  execFileSync('git', ['init', '-q'], { cwd: dir });
  for (const [name, body] of Object.entries(files)) writeFileSync(join(dir, name), body);
  execFileSync('git', ['add', '.'], { cwd: dir });
  return dir;
}

function check(dir, checker = script) {
  return spawnSync(process.execPath, [checker, '--check'], { cwd: dir, encoding: 'utf8', env: { ...process.env, CI: '' } });
}

describe('audit-outbound-calls --check', () => {
  it('declines cache reuse and publication when the checker changed during this process', () => {
    const root = repoWith({ 'lint.mjs': '// original' });
    const checker = join(realpathSync(root), 'lint.mjs');
    writeFileSync(checker, '// replacement');
    assert.equal(cleanLintCache(root, pathToFileURL(checker)), null);
  });

  it('declines a checker path redirected to an older module after startup', () => {
    const root = realpathSync(repoWith({ 'audit-outbound-calls.mjs': '// original' }));
    const checker = join(root, 'audit-outbound-calls.mjs');
    rmSync(checker);
    symlinkSync(script, checker);
    assert.equal(cleanLintCache(root, pathToFileURL(checker)), null);
  });

  for (const cwd of ['active/checkout', 'outside']) {
    it(`declines a workspace swap after loading the checker from cwd ${cwd}`, () => {
      const root = realpathSync(repoWith({}));
      const helper = new URL('../scripts/lib/clean-lint-cache.mjs', import.meta.url);
      symlinkSync(new URL('../node_modules', import.meta.url), join(root, 'node_modules'), 'junction');
      for (const dir of ['active', 'prepared']) {
        const scripts = join(root, dir, 'checkout/scripts');
        mkdirSync(join(scripts, 'lib'), { recursive: true });
        copyFileSync(helper, join(scripts, 'lib/clean-lint-cache.mjs'));
        writeFileSync(join(scripts, 'lint.mjs'), `export default '${dir}'`);
      }
      mkdirSync(join(root, 'outside'));
      // The checkout and everything below it keep their original change times.
      execFileSync(process.execPath, ['--input-type=module', '-e', `
        import assert from 'node:assert/strict';
        import { renameSync } from 'node:fs';
        import { pathToFileURL } from 'node:url';
        const root = process.argv[1];
        const checkout = root + '/active/checkout';
        const checker = pathToFileURL(checkout + '/scripts/lint.mjs');
        const { cleanLintCache } = await import(new URL('lib/clean-lint-cache.mjs', checker));
        const loaded = await import(checker);
        assert.equal(loaded.default, 'active');
        renameSync(root + '/active', root + '/old');
        renameSync(root + '/prepared', root + '/active');
        assert.equal(cleanLintCache(checkout, checker), null);
      `, root], { cwd: join(root, cwd), stdio: 'pipe' });
    });
  }

  it('uses cached counts and rejects an altered count with a stale checksum', () => {
    const safe = 'fetch(url, { signal: controller.signal });';
    const root = repoWith({ 'one.ts': safe, 'two.ts': safe });
    // Run inside the fixture. For an external checker, concurrent writes to
    // shared ancestors of the CI checkout correctly disable cache reuse.
    const checker = join(root, 'tests/audit-outbound-calls.mjs');
    mkdirSync(join(root, 'tests/lib'), { recursive: true });
    copyFileSync(script, checker);
    copyFileSync(new URL('../scripts/lib/clean-lint-cache.mjs', import.meta.url), join(root, 'tests/lib/clean-lint-cache.mjs'));
    symlinkSync(new URL('../node_modules', import.meta.url), join(root, 'node_modules'), 'junction');
    const cache = cleanLintCache(root, pathToFileURL(script));
    cache.remember(cache.key('one.ts', safe), 7);
    cache.save();
    const hit = check(root, checker);
    assert.equal(hit.status, 0, hit.stderr);
    assert.match(hit.stdout, /\(8 with a signal\)/);

    const path = join(root, '.git', 'wm-audit-outbound-calls.mjs.json');
    const [checksum, data] = readFileSync(path, 'utf8').split('\n');
    const entries = new Map(JSON.parse(data));
    entries.set(cache.key('one.ts', safe), 9);
    writeFileSync(path, `${checksum}\n${JSON.stringify([...entries])}`);
    const fresh = check(root, checker);
    assert.equal(fresh.status, 0, fresh.stderr);
    assert.match(fresh.stdout, /\(2 with a signal\)/);
  });

  it('rechecks edits and untracked files, including after a malformed cache', () => {
    const safe = 'fetch(url, { signal: controller.signal });';
    const root = repoWith({ 'one.ts': safe, 'two.ts': safe });
    const first = check(root);
    assert.equal(first.status, 0, first.stderr);
    assert.match(first.stdout, /2 with a signal/);
    assert.equal(check(root).stdout, first.stdout);
    writeFileSync(join(root, 'two.ts'), 'fetch(url);');
    writeFileSync(join(root, 'new.ts'), 'window.fetch(url);');
    const failed = check(root);
    assert.equal(failed.status, 1);
    assert.match(failed.stderr, /two\.ts:1/);
    assert.match(failed.stderr, /new\.ts:1/);
    writeFileSync(join(root, '.git', 'wm-audit-outbound-calls.mjs.json'), 'broken');
    assert.equal(check(root).stderr, failed.stderr);
  });

  it('fails and names a fetch with no signal', () => {
    const run = check(repoWith({ 'worker.mjs': "await fetch('https://example.com');\n" }));
    assert.equal(run.status, 1, run.stderr);
    assert.match(run.stderr, /worker\.mjs:1/);
  });

  it('passes when every fetch carries a signal', () => {
    const run = check(repoWith({
      'worker.mjs': "await fetch('https://example.com', { signal: AbortSignal.timeout(5_000) });\n",
    }));
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stdout.includes('"records"'), false, 'check mode prints a summary, not the full inventory');
  });

  it('ignores test files', () => {
    const run = check(repoWith({ 'worker.test.mjs': "await fetch('https://example.com');\n" }));
    assert.equal(run.status, 0, run.stderr);
  });
});
