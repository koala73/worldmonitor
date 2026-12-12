// ZERA's *.zera.co.zw certificate expired on 2026-12-02 (#11967). The owner
// approved a 30-day allowance on 2026-12-08: accept that one expired
// certificate, pinned by fingerprint, and nothing else. These tests drive the
// real undici connector against a local TLS server whose leaf expired in 2020.
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import https from 'node:https';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Agent, fetch as undiciFetch } from 'undici';

import {
  EXPIRED_CERT_ALLOWANCES,
  expiredCertAllowanceAgent,
} from '../scripts/_regional-energy-source.mjs';

let dir;
let server;
let origin;
let caPem;
let leafFingerprint;
let validServer;
let validOrigin;
let validFingerprint;

function openssl(args) {
  execFileSync('openssl', args, { cwd: dir, stdio: 'ignore' });
}

before(async () => {
  dir = mkdtempSync(path.join(tmpdir(), 'wm-expired-cert-'));
  // A CA that is valid today, and a localhost leaf it signed that expired in
  // 2020. `openssl ca -startdate/-enddate` backdates on OpenSSL 3.0 and later.
  openssl(['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=WM Test CA',
    '-keyout', 'ca.key', '-out', 'ca.pem']);
  openssl(['req', '-newkey', 'rsa:2048', '-nodes', '-subj', '/CN=localhost',
    '-addext', 'subjectAltName=DNS:localhost', '-keyout', 'leaf.key', '-out', 'leaf.csr']);
  writeFileSync(path.join(dir, 'index.txt'), '');
  writeFileSync(path.join(dir, 'serial'), '1000\n');
  writeFileSync(path.join(dir, 'ca.cnf'), [
    '[ca]', 'default_ca = test_ca',
    '[test_ca]', 'database = index.txt', 'new_certs_dir = .', 'serial = serial',
    'default_md = sha256', 'policy = any', 'copy_extensions = copy', 'unique_subject = no',
    '[any]', 'commonName = supplied', '',
  ].join('\n'));
  openssl(['ca', '-batch', '-config', 'ca.cnf', '-cert', 'ca.pem', '-keyfile', 'ca.key', '-notext',
    '-startdate', '20200101000000Z', '-enddate', '20200102000000Z', '-in', 'leaf.csr', '-out', 'leaf.pem']);

  caPem = readFileSync(path.join(dir, 'ca.pem'), 'utf8');
  const leafPem = readFileSync(path.join(dir, 'leaf.pem'), 'utf8');
  leafFingerprint = new X509Certificate(leafPem).fingerprint256;
  server = https.createServer(
    { key: readFileSync(path.join(dir, 'leaf.key')), cert: leafPem },
    (_req, res) => res.end('zera-ok'),
  );
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = `https://localhost:${server.address().port}/`;

  // A leaf that is valid today. Without the test CA its chain is untrusted,
  // a failure that is not an expiry.
  openssl(['req', '-newkey', 'rsa:2048', '-nodes', '-subj', '/CN=localhost',
    '-addext', 'subjectAltName=DNS:localhost', '-keyout', 'valid.key', '-out', 'valid.csr']);
  openssl(['ca', '-batch', '-config', 'ca.cnf', '-cert', 'ca.pem', '-keyfile', 'ca.key', '-notext',
    '-days', '2', '-in', 'valid.csr', '-out', 'valid.pem']);
  const validPem = readFileSync(path.join(dir, 'valid.pem'), 'utf8');
  validFingerprint = new X509Certificate(validPem).fingerprint256;
  validServer = https.createServer(
    { key: readFileSync(path.join(dir, 'valid.key')), cert: validPem },
    (_req, res) => res.end('valid-ok'),
  );
  await new Promise((resolve) => validServer.listen(0, '127.0.0.1', resolve));
  validOrigin = `https://localhost:${validServer.address().port}/`;
});

after(() => {
  server?.close();
  validServer?.close();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

const UNTIL = Date.parse('2027-01-07T00:00:00Z');

async function fetchWith(agent, url = origin) {
  try {
    const res = await undiciFetch(url, { dispatcher: agent });
    return { body: await res.text() };
  } catch (err) {
    return { error: err.cause ?? err };
  } finally {
    await agent.close();
  }
}

describe('expired-certificate allowance', () => {
  it('fixture: a normal TLS client rejects the leaf as expired', async () => {
    const { error } = await fetchWith(new Agent({ connect: { ca: caPem } }));
    assert.equal(error?.code, 'CERT_HAS_EXPIRED');
  });

  it('accepts the pinned expired certificate before the allowance ends', async () => {
    const agent = expiredCertAllowanceAgent({
      hostname: 'localhost', fingerprint256: leafFingerprint, until: UNTIL,
      now: () => Date.parse('2026-12-08T15:00:00Z'), ca: caPem,
    });
    assert.deepEqual(await fetchWith(agent), { body: 'zera-ok' });
  });

  it('rejects once the allowance date has passed', async () => {
    const agent = expiredCertAllowanceAgent({
      hostname: 'localhost', fingerprint256: leafFingerprint, until: UNTIL,
      now: () => UNTIL, ca: caPem,
    });
    const { error } = await fetchWith(agent);
    assert.match(String(error?.message), /allowance ended 2027-01-07/);
  });

  it('rejects an expired certificate with a different fingerprint', async () => {
    const agent = expiredCertAllowanceAgent({
      hostname: 'localhost', fingerprint256: '00:'.repeat(31) + '00', until: UNTIL,
      now: () => Date.parse('2026-12-08T15:00:00Z'), ca: caPem,
    });
    const { error } = await fetchWith(agent);
    assert.match(String(error?.message), /does not match the pinned/);
  });

  it('rejects a TLS failure other than expiry, even for a pinned certificate', async () => {
    const agent = expiredCertAllowanceAgent({
      hostname: 'localhost', fingerprint256: validFingerprint, until: UNTIL,
      now: () => Date.parse('2026-12-08T15:00:00Z'),
    });
    const { body, error } = await fetchWith(agent, validOrigin);
    assert.equal(body, undefined);
    assert.match(String(error?.code), /^(UNABLE_TO_VERIFY_LEAF_SIGNATURE|UNABLE_TO_GET_ISSUER_CERT_LOCALLY)$/);
  });

  it('accepts a renewed, trusted certificate even though the pin names the old one', async () => {
    // Once ZERA renews, normal TLS succeeds and the stale pin must not block it.
    const agent = expiredCertAllowanceAgent({
      hostname: 'localhost', fingerprint256: leafFingerprint, until: UNTIL,
      now: () => Date.parse('2026-12-08T15:00:00Z'), ca: caPem,
    });
    assert.deepEqual(await fetchWith(agent, validOrigin), { body: 'valid-ok' });
  });

  it('rejects the pinned certificate presented for another hostname', async () => {
    const agent = expiredCertAllowanceAgent({
      hostname: 'www.zera.co.zw', fingerprint256: leafFingerprint, until: UNTIL,
      now: () => Date.parse('2026-12-08T15:00:00Z'), ca: caPem,
    });
    const { error } = await fetchWith(agent);
    assert.equal(error?.code, 'ERR_TLS_CERT_ALTNAME_INVALID');
  });

  it('pins only ZERA, to the certificate it served on 2026-12-08, for 30 days', () => {
    assert.deepEqual(Object.keys(EXPIRED_CERT_ALLOWANCES), ['www.zera.co.zw']);
    assert.deepEqual(EXPIRED_CERT_ALLOWANCES['www.zera.co.zw'], {
      fingerprint256: '91:15:2E:4E:54:E2:B0:44:BE:36:6D:09:1A:E3:CB:75:C2:93:B3:32:39:5F:20:85:9D:09:15:0A:12:0C:53:01',
      until: UNTIL,
    });
  });
});
