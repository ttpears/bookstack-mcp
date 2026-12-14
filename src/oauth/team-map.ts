import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { PublicError } from '../util/safe-errors.js';

const policy = z.array(z.strictObject({
  team: z.string().regex(/^[A-Z][A-Z0-9_]*$/),
  role: z.string().regex(/^[^\s]+$/),
  access: z.enum(['read', 'write']),
})).min(1);

interface Profile {
  team: string;
  tokenId: string;
  tokenSecret: string;
  enableWrite: boolean;
}

export type TeamMap = ReadonlyMap<string, Profile>;

export function loadTeamMap(env: NodeJS.ProcessEnv, http: boolean, oauth: boolean): TeamMap | undefined {
  const path = env.BOOKSTACK_TEAM_MAP_FILE;
  if (path === undefined) return undefined;
  if (!http || !oauth) throw new PublicError('BOOKSTACK_TEAM_MAP_FILE requires HTTP and Entra OAuth.');
  if (env.BOOKSTACK_ALLOW_REQUEST_CREDENTIALS?.toLowerCase() === 'true') {
    throw new PublicError('Disable BOOKSTACK_ALLOW_REQUEST_CREDENTIALS when using team mapping.');
  }
  let entries: z.infer<typeof policy>;
  try {
    entries = policy.parse(JSON.parse(readFileSync(path, 'utf8')));
  } catch {
    // Never echo file contents or parser errors into logs.
    throw new PublicError('Cannot read BOOKSTACK_TEAM_MAP_FILE or invalid team mapping schema.');
  }
  const profiles = new Map<string, Profile>();
  const slots = new Set<string>();
  const ids = new Set<string>();
  for (const { team, role, access } of entries) {
    const prefix = 'BOOKSTACK_TEAM_' + team + '_' + access.toUpperCase();
    if (profiles.has(role) || slots.has(prefix)) {
      throw new PublicError('Duplicate role or team/access pair in BOOKSTACK_TEAM_MAP_FILE.');
    }
    const tokenId = env[prefix + '_TOKEN_ID'];
    const tokenSecret = env[prefix + '_TOKEN_SECRET'];
    if (!tokenId || !tokenSecret || /[\s:,]/.test(tokenId) || /[\s,]/.test(tokenSecret)) {
      throw new PublicError('Missing or invalid token pair for ' + prefix);
    }
    if (ids.has(tokenId)) throw new PublicError('Team profiles must have distinct BookStack token IDs.');
    profiles.set(role, { team, tokenId, tokenSecret, enableWrite: access === 'write' });
    slots.add(prefix);
    ids.add(tokenId);
  }
  return profiles;
}

// A write assignment subsumes read only within the same team. Never pick by claim order.
export function resolveTeam(map: TeamMap, roles: string[] = [], service = false): Profile | undefined {
  if (service) return undefined;
  let selected: Profile | undefined;
  for (const role of roles) {
    const profile = map.get(role);
    if (!profile) continue;
    if (selected && selected.team !== profile.team) return undefined;
    if (!selected || profile.enableWrite) selected = profile;
  }
  return selected;
}
