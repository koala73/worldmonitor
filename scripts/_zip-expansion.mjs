import { spawnSync } from 'node:child_process';
import { deserialize } from 'node:v8';
import { inflateRawSync } from 'node:zlib';

// Runs in a child: call one export of a module on the bytes from stdin and
// write its result, or its error message, structured-cloned to fd 3. The
// marker in argv[1] keeps a seeder's "run main when argv[1] is me" guard off.
const BOUNDED_CALL = `
const { serialize } = await import('node:v8');
const { writeSync } = await import('node:fs');
const [, url, name, argsJson] = process.argv.slice(1);
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
let out;
try {
  const fn = (await import(url))[name];
  out = { value: await fn(new Uint8Array(Buffer.concat(chunks)), ...JSON.parse(argsJson)) };
} catch (err) {
  out = { error: String(err?.message ?? err) };
}
const buf = serialize(out);
for (let at = 0; at < buf.length;) at += writeSync(3, buf, at);
// A handle the module opened on import must not hold the child to the timeout.
process.exit(0);
`;

/**
 * Calls `moduleUrl`'s export `exportName` with `(bytes, ...args)` in a child
 * process capped at `maxHeapMb` of heap and `maxMs` of wall time, and returns
 * its structured-cloned result (CWE-400, CWE-789). A hand-rolled document
 * reader keeps a heap object per element it walks, so what it allocates
 * follows the element count and the references inside them, not the bytes the
 * archive inflates to; this bounds the whole parse instead of each structure.
 */
export function callBounded(moduleUrl, exportName, bytes, args = [], { maxHeapMb = 256, maxMs = 60_000, maxResultBytes = 64 * 1024 * 1024 } = {}) {
  const run = spawnSync(process.execPath, [
    `--max-old-space-size=${maxHeapMb}`, '--input-type=module', '-e', BOUNDED_CALL,
    '--', '--bounded-call', String(moduleUrl), exportName, JSON.stringify(args),
  ], { input: bytes, timeout: maxMs, killSignal: 'SIGKILL', stdio: ['pipe', 'ignore', 'ignore', 'pipe'], maxBuffer: maxResultBytes });
  if (run.error?.code === 'ETIMEDOUT') throw new Error(`document parse exceeded ${maxMs} ms`);
  if (run.error?.code === 'ENOBUFS') throw new Error(`document parse result exceeds ${maxResultBytes} bytes`);
  if (run.error) throw run.error;
  if (run.status !== 0) throw new Error(`document parse exceeded ${maxHeapMb} MB of heap (${run.signal ?? `exit ${run.status}`})`);
  const out = deserialize(run.output[3]);
  if ('error' in out) throw new Error(out.error);
  return out.value;
}

/**
 * Throws unless every entry of the ZIP inflates to at most `maxBytes` in
 * total. Entries are inflated with a bounded output, so the sizes the archive
 * declares are not trusted to be small; the declared uncompressed size still
 * counts, because fflate's `unzipSync` preallocates it. Run before fflate
 * inflates anything.
 */
export function assertZipExpansionWithin(buf, maxBytes) {
  const bad = (why) => new Error(`not a readable ZIP (${why})`);
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65_557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw bad('no end of central directory');
  // fflate follows a ZIP64 locator to a second central directory this walk
  // never sees, so refuse it outright.
  if (eocd >= 20 && buf.readUInt32LE(eocd - 20) === 0x07064b50) throw bad('ZIP64');
  // fflate walks the on-disk entry count; this walk goes by signature and must
  // cover at least as many records, so both counts have to agree.
  const declared = buf.readUInt16LE(eocd + 10);
  if (buf.readUInt16LE(eocd + 8) !== declared) throw bad('entry count');
  let at = buf.readUInt32LE(eocd + 16);
  let total = 0;
  let seen = 0;
  while (at + 46 <= buf.length && buf.readUInt32LE(at) === 0x02014b50) {
    seen++;
    const method = buf.readUInt16LE(at + 10);
    const compressed = buf.readUInt32LE(at + 20);
    const uncompressed = buf.readUInt32LE(at + 24);
    const local = buf.readUInt32LE(at + 42);
    at += 46 + buf.readUInt16LE(at + 28) + buf.readUInt16LE(at + 30) + buf.readUInt16LE(at + 32);
    if (compressed === 0xffffffff || uncompressed === 0xffffffff || local === 0xffffffff) throw bad('ZIP64');
    if (local + 30 > buf.length || buf.readUInt32LE(local) !== 0x04034b50) throw bad('local header');
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    if (start + compressed > buf.length) throw bad('truncated entry');
    const data = buf.subarray(start, start + compressed);
    const left = maxBytes - total;
    let produced;
    if (method === 0) {
      produced = data.length;
    } else if (method === 8) {
      try {
        produced = inflateRawSync(data, { maxOutputLength: Math.max(1, left + 1) }).length;
      } catch (err) {
        if (err?.code !== 'ERR_BUFFER_TOO_LARGE') throw bad(err.message);
        produced = left + 1;
      }
    } else {
      throw bad(`compression method ${method}`);
    }
    total += Math.max(produced, uncompressed);
    if (total > maxBytes) throw new Error(`document expands past ${maxBytes} bytes`);
  }
  if (seen === 0 || seen < declared) throw bad('central directory');
}
