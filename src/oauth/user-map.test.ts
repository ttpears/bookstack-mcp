import test from 'node:test';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadUserMap, resolveUser } from './user-map.js';

const tenantId = 'aaaaaaaa-1234-4123-8123-123456789abc';
const objectId = 'bbbbbbbb-1234-4123-8123-123456789abc';
const user = { tenantId, objectId, credential: 'ALICE' };
const bearer = { ok: true, sub: 'alice', tid: tenantId, oid: objectId, isWriter: true };

test('personal enrollment is explicit, tenant-bound and read-only by default', t => {
  assert.equal(loadUserMap({}, false), undefined);
  const dir = mkdtempSync(join(tmpdir(), 'personal-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'users.json');
  const secret = randomUUID();
  const env = { BOOKSTACK_USER_MAP_FILE: path, BOOKSTACK_USER_ALICE_TOKEN_ID: 'id',
    BOOKSTACK_USER_ALICE_TOKEN_SECRET: secret };
  const load = (extra = {}) => loadUserMap({ ...env, ...extra }, true, tenantId)!;
  const enroll = (rows: unknown[]) => writeFileSync(path, JSON.stringify(rows));
  assert.throws(() => load());
  writeFileSync(path, 'broken ' + secret);
  assert.throws(() => load(), e => !String(e).includes(secret));
  enroll([user]);
  assert.throws(() => loadUserMap(env, false, tenantId));
  assert.throws(() => loadUserMap(env, true));
  assert.throws(() => loadUserMap(env, true, 'common'));
  assert.throws(() => load({ BOOKSTACK_ALLOW_REQUEST_CREDENTIALS: 'true' }));
  assert.throws(() => load({ BOOKSTACK_TEAM_MAP_FILE: 'teams.json' }));
  assert.throws(() => load({ BOOKSTACK_USER_ALICE_TOKEN_SECRET: '' }));
  assert.throws(() => load({ BOOKSTACK_USER_ALICE_TOKEN_ID: 'id:secret' }));
  assert.throws(() => loadUserMap(env, true, objectId));
  for (const invalid of [
    [{ ...user, email: 'no@example.org' }], [{ ...user, objectId: 'alice' }],
    [{ ...user, credential: '../secret' }], [{ ...user, access: 'admin' }],
    [user, { ...user, objectId: objectId.toUpperCase(), credential: 'B' }],
    [user, { ...user, objectId: tenantId }],
  ]) {
    enroll(invalid);
    assert.throws(() => load({ BOOKSTACK_USER_B_TOKEN_ID: 'other', BOOKSTACK_USER_B_TOKEN_SECRET: randomUUID() }));
  }
  enroll([user]);
  const users = load();
  assert.equal(resolveUser(users, { ...bearer, oid: objectId.toUpperCase() })?.enableWrite, false);
  assert.equal(resolveUser(users, { ...bearer, ok: false }), undefined);
  assert.equal(resolveUser(users, { ...bearer, service: true }), undefined);
  enroll([{ ...user, access: 'write' }]);
  const rotated = load({ BOOKSTACK_USER_ALICE_TOKEN_ID: 'rotated' });
  assert.equal(resolveUser(rotated, bearer)?.tokenId, 'rotated');
  assert.equal(resolveUser(rotated, bearer)?.enableWrite, true);
  assert.equal(resolveUser(rotated, { ...bearer, isWriter: false })?.enableWrite, false);
  enroll([]);
  assert.equal(resolveUser(load(), bearer), undefined);
});
