#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';

const root = process.cwd();
const version = readFileSync(path.join(root, 'scripts/bundled-node-version'), 'utf8').trim().replace(/^v/, '');
const args = process.argv.slice(2);

const getArg = (name) => {
  const index = args.indexOf(`--${name}`);
  return index === -1 ? undefined : args[index + 1];
};

const targets = {
  'x86_64-pc-windows-msvc': { platform: 'win32', arch: 'x64', output: 'node.exe' },
  'x86_64-apple-darwin': { platform: 'darwin', arch: 'x64', output: 'node' },
  'aarch64-apple-darwin': { platform: 'darwin', arch: 'arm64', output: 'node' },
  'x86_64-unknown-linux-gnu': { platform: 'linux', arch: 'x64', output: 'node' },
  'aarch64-unknown-linux-gnu': { platform: 'linux', arch: 'arm64', output: 'node' },
};

const inferTarget = () => {
  for (const [target, spec] of Object.entries(targets)) {
    if (process.platform === spec.platform && process.arch === spec.arch) return target;
  }
  return '';
};

const target = getArg('target') || process.env.NODE_TARGET || inferTarget();
const spec = targets[target];
if (!spec) {
  console.error(`Unsupported Node runtime target: ${target || '(none)'}`);
  process.exit(1);
}

const explicitNode = getArg('node') || process.env.WM_BUNDLED_NODE;
const resolveNodeBinary = (input) => {
  if (!input) return process.execPath;
  if (!existsSync(input)) return input;
  if (!statSync(input).isDirectory()) return input;
  const binary = spec.output === 'node.exe' ? 'node.exe' : path.join('bin', 'node');
  return path.join(input, binary);
};
const candidateBinary = resolveNodeBinary(explicitNode);
if (!existsSync(candidateBinary)) {
  console.error(`Bundled Node runtime source not found: ${candidateBinary}`);
  console.error('Install the pinned version with nvm, or set WM_BUNDLED_NODE to a Node binary or installation directory.');
  process.exit(1);
}

const nodeBinary = realpathSync(candidateBinary);

const probe = spawnSync(nodeBinary, ['-p', 'JSON.stringify({version:process.version,platform:process.platform,arch:process.arch})'], {
  encoding: 'utf8',
});
if (probe.error || probe.status !== 0) {
  console.error(`Unable to execute bundled Node runtime source: ${nodeBinary}`);
  if (probe.stderr) console.error(probe.stderr.trim());
  process.exit(1);
}

let actual;
try {
  actual = JSON.parse(probe.stdout.trim());
} catch {
  console.error(`Unable to parse Node runtime probe output from ${nodeBinary}`);
  process.exit(1);
}

if (actual.version !== `v${version}`) {
  console.error(`Node runtime version mismatch for ${target}: need v${version}, got ${actual.version}.`);
  console.error('Use nvm to select scripts/bundled-node-version, or set WM_BUNDLED_NODE to that runtime.');
  process.exit(1);
}
if (actual.platform !== spec.platform || actual.arch !== spec.arch) {
  console.error(`Node runtime target mismatch: need ${spec.platform}/${spec.arch}, got ${actual.platform}/${actual.arch}.`);
  process.exit(1);
}

const licenseCandidates = spec.output === 'node.exe'
  ? [path.join(path.dirname(nodeBinary), 'LICENSE')]
  : [path.join(path.dirname(path.dirname(nodeBinary)), 'LICENSE'), path.join(path.dirname(nodeBinary), 'LICENSE')];
const license = licenseCandidates.find((candidate) => existsSync(candidate));
if (!license) {
  console.error(`Node.js LICENSE not found beside ${nodeBinary}; refusing to ship incomplete license notices.`);
  process.exit(1);
}

const destDir = path.join(root, 'src-tauri/sidecar/node');
mkdirSync(destDir, { recursive: true });
const output = path.join(destDir, spec.output);
copyFileSync(nodeBinary, output);
copyFileSync(license, path.join(destDir, 'LICENSE'));
if (spec.output !== 'node.exe') chmodSync(output, 0o755);
console.log(`[bundle-node-runtime] Bundled Node.js v${version} for ${target} at ${output}`);
