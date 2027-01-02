import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';
import { changedFiles, installFreeManifestScripts, listInventory, main as runSelectMain, nearestWithinBudget, packageJsonInstallFreeScripts, parseCli, relatedTestHops, selectRelatedTests, testDataPatterns } from '../scripts/select-related-tests.mjs';

const dirs = [];
after(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });

function fixture(files) {
  const root = mkdtempSync(join(tmpdir(), 'wm-related-'));
  dirs.push(root);
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), text);
  }
  return root;
}

const FILES = {
  'package.json': JSON.stringify({ scripts: { 'test:data': 'node scripts/run-data-tests.mjs tests/*.test.mjs tests/*.test.mts' } }),
  'src/feature.ts': 'export const feature = 1;\n',
  'api/mcp.ts': "import { registry } from './mcp/registry/index.ts';\nexport default registry;\n",
  'api/mcp/registry/index.ts': "export { tools as registry } from './nlp-tools.ts';\n",
  'api/mcp/registry/nlp-tools.ts': 'export const tools = [];\n',
  'server/helper.js': 'module.exports = 1;\n',
  'scripts/railway-services.json': '{}\n',
  'tests/helpers/deps.mjs': "export { feature } from '../../src/feature.ts';\n",
  'tests/static.test.mjs': "import { feature } from '../src/feature.ts';\n",
  'tests/via-helper.test.mjs': "import { feature } from './helpers/deps.mjs';\n",
  // The import that a name-only selector missed in the 2026-11-09 audit.
  'tests/template.test.mjs': 'const mod = await import(`../api/mcp.ts?verify=${Date.now()}`);\n',
  'tests/require.test.mts': "const helper = require('../server/helper.js');\n",
  'tests/reads-config.test.mjs': "readFileSync('scripts/railway-services.json');\n",
  'tests/unrelated.test.mjs': "import assert from 'node:assert';\n",
};

describe('selectRelatedTests', () => {
  const root = fixture(FILES);
  const inventory = listInventory(root);

  it('draws its inventory from the test:data patterns', () => {
    assert.deepEqual(testDataPatterns(root), ['tests/*.test.mjs', 'tests/*.test.mts']);
    assert.ok(!inventory.includes('tests/helpers/deps.mjs'));
    assert.equal(inventory.length, 6);
  });

  it('follows static imports, including through test helpers', () => {
    assert.deepEqual(selectRelatedTests({ root, inventory, changed: ['src/feature.ts'] }), ['tests/static.test.mjs', 'tests/via-helper.test.mjs']);
  });

  it('follows a template-literal dynamic import with a query string, transitively', () => {
    assert.deepEqual(selectRelatedTests({ root, inventory, changed: ['api/mcp/registry/nlp-tools.ts'] }), ['tests/template.test.mjs']);
  });

  it('follows require()', () => {
    assert.deepEqual(selectRelatedTests({ root, inventory, changed: ['server/helper.js'] }), ['tests/require.test.mts']);
  });

  it('selects a test that names a changed non-code path', () => {
    assert.deepEqual(selectRelatedTests({ root, inventory, changed: ['scripts/railway-services.json'] }), ['tests/reads-config.test.mjs']);
  });

  it('selects tests that import a helper which names a changed path', () => {
    const named = fixture({
      'package.json': FILES['package.json'],
      'scripts/ais-relay.cjs': 'module.exports = {};\n',
      'tests/helpers/reads-by-path.mjs': "readFileSync(new URL('../../scripts/ais-relay.cjs', import.meta.url));\n",
      'tests/helpers/wraps-reader.mjs': "export { replay } from './reads-by-path.mjs';\n",
      'tests/via-path-helper.test.mjs': "import './helpers/reads-by-path.mjs';\n",
      'tests/via-nested-helper.test.mjs': "import './helpers/wraps-reader.mjs';\n",
      'tests/unrelated.test.mjs': "import assert from 'node:assert';\n",
    });
    assert.deepEqual(
      selectRelatedTests({ root: named, inventory: listInventory(named), changed: ['scripts/ais-relay.cjs'] }),
      ['tests/via-nested-helper.test.mjs', 'tests/via-path-helper.test.mjs'],
    );
  });

  it('selects a changed test file itself', () => {
    assert.deepEqual(selectRelatedTests({ root, inventory, changed: ['tests/unrelated.test.mjs'] }), ['tests/unrelated.test.mjs']);
  });

  it('selects every file when the install, TypeScript config or runner changes', () => {
    for (const file of ['package.json', 'package-lock.json', 'tsconfig.api.json', 'scripts/run-data-tests.mjs']) {
      assert.deepEqual(selectRelatedTests({ root, inventory, changed: [file] }), inventory, file);
    }
  });

  it('selects only the tests that name package.json when its change installs nothing', () => {
    const scripts = fixture({
      ...FILES,
      'tests/reads-manifest.test.mjs': "readFileSync('package.json');\n",
      // Runs a script without naming package.json, like product-catalog-freshness.
      'tests/runs-facts.test.mjs': "execFileSync('npm', ['run', 'product:facts']);\n",
    });
    const all = listInventory(scripts);
    assert.deepEqual(selectRelatedTests({ root: scripts, inventory: all, changed: ['package.json'], manifestScripts: [] }), ['tests/reads-manifest.test.mjs']);
    assert.deepEqual(selectRelatedTests({ root: scripts, inventory: all, changed: ['package.json'], manifestScripts: ['product:facts'] }), ['tests/reads-manifest.test.mjs', 'tests/runs-facts.test.mjs']);
    assert.deepEqual(selectRelatedTests({ root: scripts, inventory: all, changed: ['package.json'], manifestScripts: null }), all);
    assert.deepEqual(selectRelatedTests({ root: scripts, inventory: all, changed: ['package.json', 'package-lock.json'], manifestScripts: [] }), all);
  });

  it('selects nothing for a change no test reaches', () => {
    assert.deepEqual(selectRelatedTests({ root, inventory, changed: ['docs/notes.md'] }), []);
  });

  it('selects every entry point into a cycle that reaches a change, whichever test is checked first', () => {
    const cyclic = fixture({
      'package.json': FILES['package.json'],
      'src/a.ts': "import './b.ts';\n",
      'src/b.ts': "import './a.ts';\nimport './changed.ts';\n",
      'src/changed.ts': 'export {};\n',
      'tests/1-enters-at-b.test.mjs': "import '../src/b.ts';\n",
      'tests/2-enters-at-a.test.mjs': "import '../src/a.ts';\n",
    });
    assert.deepEqual(
      selectRelatedTests({ root: cyclic, inventory: listInventory(cyclic), changed: ['src/changed.ts'] }),
      ['tests/1-enters-at-b.test.mjs', 'tests/2-enters-at-a.test.mjs'],
    );
  });

  it('selects tests that import a deleted file, directly or through a helper', () => {
    const deleted = fixture(Object.fromEntries(Object.entries(FILES).filter(([file]) => file !== 'src/feature.ts')));
    assert.deepEqual(
      selectRelatedTests({ root: deleted, inventory: listInventory(deleted), changed: ['src/feature.ts'] }),
      ['tests/static.test.mjs', 'tests/via-helper.test.mjs'],
    );
  });

  it('matches a changed path only at a name boundary', () => {
    const near = fixture({
      'package.json': FILES['package.json'],
      'src/feature.ts': 'export {};\n',
      'tests/longer-name.test.mjs': "readFileSync('src/feature-flags.json');\n",
      'tests/exact-name.test.mjs': "readFileSync('src/feature.ts');\n",
    });
    assert.deepEqual(selectRelatedTests({ root: near, inventory: listInventory(near), changed: ['src/feature.ts'] }), ['tests/exact-name.test.mjs']);
  });

  it('follows tsconfig path aliases, through an aliased module into a relative import', () => {
    const aliased = fixture({
      'package.json': FILES['package.json'],
      // tsconfig allows comments, as the repository's own root config does.
      'tsconfig.json': '{\n  // aliases\n  "compilerOptions": { "paths": { "@/*": ["./src/*"] } }\n}\n',
      'src/services/auth-state.ts': "import { initClerk } from './clerk';\n",
      'src/services/clerk.ts': 'export const initClerk = () => {};\n',
      'tests/auth-state.test.mts': "import { getAuthState } from '@/services/auth-state';\n",
      'tests/unrelated.test.mjs': "import assert from 'node:assert';\n",
    });
    assert.deepEqual(
      selectRelatedTests({ root: aliased, inventory: listInventory(aliased), changed: ['src/services/clerk.ts'] }),
      ['tests/auth-state.test.mts'],
    );
  });

  it('selects every file when tsconfig aliases cannot be read with certainty', () => {
    const configs = {
      'an unparseable config': '{ "compilerOptions": { /* block comment */ "paths": { "@/*": ["./src/*"] } } }\n',
      'paths that may come from an extended config': '{ "extends": "./tsconfig.base.json" }\n',
    };
    for (const [label, config] of Object.entries(configs)) {
      const root = fixture({ ...FILES, 'tsconfig.json': config });
      const inventory = listInventory(root);
      assert.deepEqual(selectRelatedTests({ root, inventory, changed: ['docs/notes.md'] }), inventory, label);
    }
    // A config that exists but cannot be read (here a directory: EISDIR).
    const unreadable = fixture(FILES);
    mkdirSync(join(unreadable, 'tsconfig.json'));
    const inventory = listInventory(unreadable);
    assert.deepEqual(selectRelatedTests({ root: unreadable, inventory, changed: ['docs/notes.md'] }), inventory, 'an unreadable config');
    // No config at all still means no aliases, not select-all.
    assert.deepEqual(selectRelatedTests({ root: fixture(FILES), inventory, changed: ['docs/notes.md'] }), []);
  });

  it('terminates on import cycles', () => {
    const cyclic = fixture({
      'package.json': FILES['package.json'],
      'src/a.ts': "import './b.ts';\n",
      'src/b.ts': "import './a.ts';\n",
      'src/c.ts': 'export {};\n',
      'tests/cycle.test.mjs': "import '../src/a.ts';\n",
    });
    assert.deepEqual(selectRelatedTests({ root: cyclic, inventory: listInventory(cyclic), changed: ['src/c.ts'] }), []);
  });
});

describe('installFreeManifestScripts', () => {
  const base = { name: 'wm', version: '1.0.0', scripts: { build: 'vite build', 'test:data': 'node r.mjs', 'pretest:data': 'node d.mjs' }, dependencies: { a: '1.0.0' } };
  const edit = (change) => JSON.stringify({ ...base, ...change });

  it('lists the added, removed and changed npm scripts of an edit to scripts and the version', () => {
    const { build, ...withoutBuild } = base.scripts;
    assert.equal(build, 'vite build');
    assert.deepEqual(installFreeManifestScripts(JSON.stringify(base), edit({ version: '1.0.1', scripts: { ...withoutBuild, lint: 'biome lint' } })), ['build', 'lint']);
    assert.deepEqual(installFreeManifestScripts(JSON.stringify(base), edit({ version: '1.0.1' })), []);
  });

  it('rejects dependency, override, type and imports edits', () => {
    for (const change of [{ dependencies: { a: '1.0.1' } }, { devDependencies: { b: '1.0.0' } }, { overrides: { a: '1.0.2' } }, { type: 'module' }, { imports: { '#x': './x.mjs' } }]) {
      assert.equal(installFreeManifestScripts(JSON.stringify(base), edit(change)), null, JSON.stringify(change));
    }
  });

  it('rejects edits to the data-test scripts the runner depends on', () => {
    for (const name of ['test:data', 'pretest:data']) {
      assert.equal(installFreeManifestScripts(JSON.stringify(base), edit({ scripts: { ...base.scripts, [name]: 'changed' } })), null, name);
    }
  });

  it('rejects edits to a script the data-test runner reaches through npm run', () => {
    const chained = { ...base, scripts: { ...base.scripts, 'pretest:data': 'npm run docs:dates', 'docs:dates': 'node --silent d.mjs' } };
    const changed = JSON.stringify({ ...chained, scripts: { ...chained.scripts, 'docs:dates': 'node d.mjs --all' } });
    assert.equal(installFreeManifestScripts(JSON.stringify(chained), changed), null);
  });

  it('lists the scripts that invoke a changed script, in either version', () => {
    const scripts = { ...base.scripts, 'build:ai': 'node ai.mjs', facts: 'node f.mjs && npm run -s build:ai', all: 'npm run --silent facts', other: 'node o.mjs' };
    const before = JSON.stringify({ ...base, scripts });
    assert.deepEqual(installFreeManifestScripts(before, JSON.stringify({ ...base, scripts: { ...scripts, 'build:ai': 'node ai2.mjs' } })), ['all', 'build:ai', 'facts']);
    // A caller that stops invoking the changed script still ran it before.
    assert.deepEqual(installFreeManifestScripts(before, JSON.stringify({ ...base, scripts: { ...scripts, 'build:ai': 'node ai2.mjs', facts: 'node f.mjs' } })), ['all', 'build:ai', 'facts']);
  });

  it('treats a changed pre or post hook as a change to the script npm runs it with', () => {
    const scripts = { ...base.scripts, facts: 'node f.mjs', all: 'npm run facts' };
    const before = JSON.stringify({ ...base, scripts });
    for (const hook of ['prefacts', 'postfacts']) {
      assert.deepEqual(installFreeManifestScripts(before, JSON.stringify({ ...base, scripts: { ...scripts, [hook]: 'node -e "process.exit(7)"' } })), ['all', 'facts', hook].sort(), hook);
    }
    // A hook added to a runner script reaches the data-test runner.
    assert.equal(installFreeManifestScripts(before, JSON.stringify({ ...base, scripts: { ...scripts, posttest: 'x', 'posttest:data': 'x' } })), null);
  });

  it('rejects edits to scripts npm runs during an install', () => {
    for (const name of ['preinstall', 'install', 'postinstall', 'prepublish', 'prepare', 'preprepare', 'postprepare', 'dependencies']) {
      assert.equal(installFreeManifestScripts(JSON.stringify(base), edit({ scripts: { ...base.scripts, [name]: 'node setup.mjs' } })), null, name);
    }
  });

  it('rejects text that does not parse to an object', () => {
    assert.equal(installFreeManifestScripts('{', JSON.stringify(base)), null);
    assert.equal(installFreeManifestScripts(JSON.stringify(base), '[]'), null);
  });
});

describe('packageJsonInstallFreeScripts', () => {
  function repo() {
    const root = fixture({ 'package.json': JSON.stringify({ scripts: { build: 'a' }, dependencies: { a: '1.0.0' } }) });
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
    const git = (...args) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args], { cwd: root, env, encoding: 'utf8' });
    git('init', '-q', '-b', 'main');
    git('add', '.');
    git('commit', '-qm', 'base');
    git('branch', 'base');
    return { root, git };
  }

  it('compares the working tree package.json with the merge base copy', () => {
    const { root } = repo();
    writeFileSync(join(root, 'package.json'), JSON.stringify({ scripts: { build: 'b' }, dependencies: { a: '1.0.0' } }));
    assert.deepEqual(packageJsonInstallFreeScripts(root, 'base'), ['build']);
    writeFileSync(join(root, 'package.json'), JSON.stringify({ scripts: { build: 'b' }, dependencies: { a: '2.0.0' } }));
    assert.equal(packageJsonInstallFreeScripts(root, 'base'), null);
  });

  it('still sees a dependency edit committed on the branch under a later scripts-only edit', () => {
    const { root, git } = repo();
    writeFileSync(join(root, 'package.json'), JSON.stringify({ scripts: { build: 'a' }, dependencies: { a: '2.0.0' } }));
    git('commit', '-qam', 'bump a');
    writeFileSync(join(root, 'package.json'), JSON.stringify({ scripts: { build: 'b' }, dependencies: { a: '2.0.0' } }));
    assert.equal(packageJsonInstallFreeScripts(root, 'base'), null);
  });
});

describe('changedFiles', () => {
  it('reports committed, unstaged and untracked changes since the merge base', () => {
    const root = fixture({ 'a.txt': 'a\n', 'b.txt': 'b\n' });
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
    const git = (...args) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args], { cwd: root, env, encoding: 'utf8' });
    git('init', '-q', '-b', 'main');
    git('add', '.');
    git('commit', '-qm', 'base');
    git('branch', 'base');
    writeFileSync(join(root, 'a.txt'), 'changed\n');
    git('commit', '-qam', 'change a');
    writeFileSync(join(root, 'b.txt'), 'unstaged\n');
    writeFileSync(join(root, 'new.txt'), 'untracked\n');
    writeFileSync(join(root, 'staged.txt'), 'staged\n');
    git('add', 'staged.txt');
    assert.deepEqual(changedFiles(root, 'base'), ['a.txt', 'b.txt', 'new.txt', 'staged.txt']);
  });

  it('reports both paths of a committed rename, so importers of the old path are selected', () => {
    const root = fixture({
      'package.json': FILES['package.json'],
      'src/old-name.ts': 'export const value = 1;\n',
      'tests/helpers/old-dep.mjs': "export { value } from '../../src/old-name.ts';\n",
      'tests/old-name.test.mjs': "import { value } from './helpers/old-dep.mjs';\n",
      'tests/unrelated.test.mjs': "import assert from 'node:assert';\n",
    });
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
    const git = (...args) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args], { cwd: root, env, encoding: 'utf8' });
    git('init', '-q', '-b', 'main');
    git('add', '.');
    git('commit', '-qm', 'base');
    git('branch', 'base');
    git('mv', 'src/old-name.ts', 'src/new-name.ts');
    git('commit', '-qm', 'rename');
    const changed = changedFiles(root, 'base');
    assert.deepEqual(changed, ['src/new-name.ts', 'src/old-name.ts']);
    assert.deepEqual(selectRelatedTests({ root, changed, inventory: listInventory(root) }), ['tests/old-name.test.mjs']);
  });

  it('names the base and the --base flag when there is no merge base', () => {
    const root = fixture({ 'a.txt': 'a\n' });
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
    execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'init', '-q', '-b', 'main'], { cwd: root, env });
    execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'only'], { cwd: root, env });
    assert.throws(() => changedFiles(root, 'origin/missing'), /merge base with "origin\/missing".*--base <ref>/);
  });
});

describe('nearest tests first', () => {
  const root = fixture({
    ...FILES,
    'tests/deep.test.mjs': "import mcp from '../api/mcp.ts';\n",
    'tests/near.test.mjs': "import { tools } from '../api/mcp/registry/nlp-tools.ts';\n",
    'tests/names.test.mjs': "readFileSync('api/mcp/registry/nlp-tools.ts');\n",
  });
  const hops = relatedTestHops({ root, changed: ['api/mcp/registry/nlp-tools.ts'], inventory: listInventory(root) });

  it('counts the shortest import path to a changed file, and a test that names it as one hop', () => {
    assert.deepEqual(Object.fromEntries(hops), {
      'tests/deep.test.mjs': 3, 'tests/names.test.mjs': 1, 'tests/near.test.mjs': 1, 'tests/template.test.mjs': 3,
    });
  });

  it('keeps every reachable test while the estimate fits the budget', () => {
    assert.deepEqual(nearestWithinBudget(hops, {}, 4000), [...hops.keys()]);
  });

  it('drops the farthest tests once they no longer fit', () => {
    assert.deepEqual(nearestWithinBudget(hops, { 'tests/deep.test.mjs': 5000 }, 4000), ['tests/names.test.mjs', 'tests/near.test.mjs']);
  });

  it('never drops a test within two imports, whatever it costs', () => {
    const near = new Map([['a', 0], ['b', 1], ['c', 2], ['d', 3]]);
    assert.deepEqual(nearestWithinBudget(near, { a: 9e6, b: 9e6, c: 9e6 }, 1), ['a', 'b', 'c']);
  });

  it('leaves tests an install change does not reach to CI', () => {
    const install = relatedTestHops({ root, changed: ['package-lock.json', 'tests/near.test.mjs'], inventory: listInventory(root) });
    assert.equal(install.size, listInventory(root).length);
    assert.deepEqual(nearestWithinBudget(install, {}, 1), ['tests/near.test.mjs']);
  });

  it('stops at the first distance that does not fit instead of skipping over it', () => {
    const far = new Map([['a', 1], ['b', 3], ['c', 4]]);
    assert.deepEqual(nearestWithinBudget(far, { a: 1, b: 100, c: 1 }, 50), ['a']);
  });

  it('warns on stderr when unreadable tsconfig aliases defer tests to CI, and stays quiet with --all', () => {
    const repo = fixture({
      ...FILES,
      'tsconfig.json': '{ "extends": "./tsconfig.base.json" }\n',
      'scripts/shared/data-test-durations.json': JSON.stringify({ 'tests/unrelated.test.mjs': 5000 }),
    });
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
    const git = (...args) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args], { cwd: repo, env, encoding: 'utf8' });
    git('init', '-q', '-b', 'main');
    git('add', '.');
    git('commit', '-qm', 'base');
    git('branch', 'base');
    writeFileSync(join(repo, 'src/feature.ts'), 'export const feature = 2;\n');

    const warnings = [];
    const lines = [];
    assert.equal(runSelectMain(['--list', '--base', 'base'], { root: repo, budgetMs: 1, log: (s) => lines.push(s), warn: (s) => warnings.push(s) }), 0);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /tsconfig\.json path aliases/);
    assert.deepEqual(lines.join('\n').split('\n'), ['tests/static.test.mjs', 'tests/via-helper.test.mjs']);

    const allWarnings = [];
    const allLines = [];
    assert.equal(runSelectMain(['--list', '--all', '--base', 'base'], { root: repo, budgetMs: 1, log: (s) => allLines.push(s), warn: (s) => allWarnings.push(s) }), 0);
    assert.deepEqual(allWarnings, []);
    assert.equal(allLines.join('\n').split('\n').length, listInventory(repo).length);
  });
});

describe('the repository inventory', () => {
  it('includes every pattern test:data runs, not only tests/', () => {
    assert.deepEqual(testDataPatterns(), ['tests/*.test.mjs', 'tests/*.test.mts', 'cli/test/*.test.mjs', 'api/security/report.test.mjs', 'workers/api-cors-preflight/*.test.mjs']);
    const inventory = listInventory();
    for (const prefix of ['tests/', 'cli/test/', 'api/security/', 'workers/api-cors-preflight/']) {
      assert.ok(inventory.some((file) => file.startsWith(prefix)), prefix);
    }
  });
});

describe('parseCli', () => {
  it('reads --all as a request for every reachable test', () => {
    assert.deepEqual(parseCli(['--all']), { all: true, base: 'origin/main', list: false, runnerArgs: [] });
  });

  it('rejects --base without a value', () => {
    assert.throws(() => parseCli(['--base']), /--base requires a ref/);
    assert.throws(() => parseCli(['--base=']), /--base requires a ref/);
  });

  it('keeps --base and --list and passes every other argument to the runner', () => {
    assert.deepEqual(parseCli(['--base', 'origin/release', '--concurrency=2', '--list']), { all: false, base: 'origin/release', list: true, runnerArgs: ['--concurrency=2'] });
    assert.deepEqual(parseCli(['--base=HEAD~1', '--test-name-pattern', 'x']), { all: false, base: 'HEAD~1', list: false, runnerArgs: ['--test-name-pattern', 'x'] });
  });
});
