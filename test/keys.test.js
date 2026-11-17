import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadKeys, publicKey } from '../src/keys.js';

const fake = (n) => JSON.stringify({
  type: 'service_account',
  client_email: `${n}@proj-${n}.iam.gserviceaccount.com`,
  project_id: `proj-${n}`,
  private_key: '-----BEGIN PRIVATE KEY-----\nFAKE\n-----END PRIVATE KEY-----\n',
});
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'gi-keys-'));

test('loads service accounts and names them by file', () => {
  const d = tmp();
  fs.writeFileSync(path.join(d, 'a.json'), fake('a'));
  fs.writeFileSync(path.join(d, 'b.json'), fake('b'));
  const { keys } = loadKeys(d);
  assert.deepEqual(keys.map((k) => k.name), ['a', 'b']);
  assert.equal(keys[0].clientEmail, 'a@proj-a.iam.gserviceaccount.com');
});

test('never serializes the private key', () => {
  const d = tmp();
  fs.writeFileSync(path.join(d, 'a.json'), fake('a'));
  const { keys } = loadKeys(d);
  assert.ok(!JSON.stringify(keys).includes('PRIVATE KEY'));
  assert.deepEqual(Object.keys(publicKey(keys[0])), ['name', 'clientEmail', 'projectId']);
});

test('skips bad files with a warning', () => {
  const d = tmp();
  fs.writeFileSync(path.join(d, 'bad.json'), '{nope');
  fs.writeFileSync(path.join(d, 'user.json'), '{"type":"authorized_user"}');
  const { keys, warnings } = loadKeys(d);
  assert.equal(keys.length, 0);
  assert.equal(warnings.length, 2);
  assert.ok(warnings.some((w) => w.includes('bad.json')));
  assert.ok(warnings.some((w) => w.includes('user.json')));
});
