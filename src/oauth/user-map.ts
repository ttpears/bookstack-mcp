import { readFileSync } from 'node:fs';
import { z } from 'zod';
import type { BearerResult } from './entra-proxy.js';
import { PublicError } from '../util/safe-errors.js';

const guid = z.guid().toLowerCase();
const enrollment = z.strictObject({
  tenantId: guid,
  objectId: guid,
  credential: z.string().regex(/^[A-Z][A-Z0-9_]*$/),
  access: z.enum(['read', 'write']).default('read'),
});

interface UserProfile {
  principal: string;
  tokenId: string;
  tokenSecret: string;
  enableWrite: boolean;
}

export type UserMap = ReadonlyMap<string, UserProfile>;

// Load one immutable snapshot per process. Restarting replaces both the policy
// and all sessions, so a rotated credential cannot inherit a previous session.
export function loadUserMap(env: NodeJS.ProcessEnv, http: boolean, tenantId?: string): UserMap | undefined {
  const path = env.BOOKSTACK_USER_MAP_FILE;
  if (path === undefined) return undefined;
  if (!http || !tenantId || !guid.safeParse(tenantId).success) {
    throw new PublicError('BOOKSTACK_USER_MAP_FILE requires HTTP, Entra OAuth and a tenant GUID.');
  }
  if (env.BOOKSTACK_TEAM_MAP_FILE !== undefined || env.BOOKSTACK_ALLOW_REQUEST_CREDENTIALS?.toLowerCase() === 'true') {
    throw new PublicError('Personal mapping cannot be combined with team mapping or request credentials.');
  }
  let rows: z.infer<typeof enrollment>[];
  try {
    rows = z.array(enrollment).parse(JSON.parse(readFileSync(path, 'utf8')));
  } catch {
    throw new PublicError('Cannot read BOOKSTACK_USER_MAP_FILE or invalid personal mapping schema.');
  }
  const profiles = new Map<string, UserProfile>();
  const ids = new Set<string>();
  for (const row of rows) {
    if (row.tenantId !== tenantId.toLowerCase()) {
      throw new PublicError('Personal mapping tenant does not match OAUTH_TENANT_ID.');
    }
    const principal = row.tenantId + '/' + row.objectId;
    const prefix = 'BOOKSTACK_USER_' + row.credential;
    const tokenId = env[prefix + '_TOKEN_ID'];
    const tokenSecret = env[prefix + '_TOKEN_SECRET'];
    if (!tokenId || !tokenSecret || /[\s:,]/.test(tokenId) || /[\s,]/.test(tokenSecret)) {
      throw new PublicError('Missing or invalid personal token pair for ' + prefix);
    }
    if (profiles.has(principal) || ids.has(tokenId)) {
      throw new PublicError('Each personal mapping requires a unique Entra identity and BookStack token ID.');
    }
    profiles.set(principal, { principal, tokenId, tokenSecret, enableWrite: row.access === 'write' });
    ids.add(tokenId);
  }
  return profiles;
}

export function resolveUser(users: UserMap, bearer: BearerResult): UserProfile | undefined {
  if (!bearer.ok || bearer.service || !bearer.sub) return undefined;
  const tenant = guid.safeParse(bearer.tid);
  const object = guid.safeParse(bearer.oid);
  if (!tenant.success || !object.success) return undefined;
  const profile = users.get(tenant.data + '/' + object.data);
  if (!profile) return undefined;
  return { ...profile, enableWrite: profile.enableWrite && bearer.isWriter === true };
}
