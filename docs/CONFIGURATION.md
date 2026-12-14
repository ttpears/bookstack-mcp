# Configuration reference

[Documentation index](README.md) · [Deployment](SETUP.md) · [Troubleshooting](TROUBLESHOOTING.md)

Settings come from the process environment. There is no automatic `.env` loading. Use your MCP client's `env` object, exported variables, Docker Compose `env_file`, or `node --env-file=.env dist/index.js` from a built checkout. Copy [`.env.example`](../.env.example) for a commented template. Keep secrets out of Git, command transcripts, and shared logs.

Boolean switches enable a feature when their value is `true` (case-insensitive). Supply numeric limits as positive integers unless stated otherwise. Restart after configuration changes; reconnect clients after changing tools or credentials.

## BookStack connection

| Variable | Default | Meaning |
|---|---|---|
| `BOOKSTACK_BASE_URL` | Required | Base URL, e.g. `https://wiki.example.com`; include a deployment subpath if applicable |
| `BOOKSTACK_TOKEN_ID` | Required outside mapping modes | Native BookStack API token ID |
| `BOOKSTACK_TOKEN_SECRET` | Required outside mapping modes | Matching API token secret |
| `BOOKSTACK_ENABLE_WRITE` | `false` | Register write tools in non-OAuth mode; does not grant BookStack permissions |
| `BOOKSTACK_INSECURE_SKIP_TLS_VERIFY` | `false` | Disable outgoing BookStack TLS verification; emits a warning. Prefer installing the issuing CA |
| `BOOKSTACK_TIMEOUT_MS` | `30000` | Timeout for each outbound BookStack HTTP attempt |
| `BOOKSTACK_RETRY_TIMEOUT_MS` | `60000` | Total budget per API request, including concurrency queue, attempts, and HTTP 429 backoff |
| `BOOKSTACK_MAX_CONCURRENCY` | `4` | Maximum concurrent BookStack requests, shared process-wide per base URL |

HTTP 429 responses can be retried up to five times. Each backoff is capped at 30 seconds and must fit within the remaining budget. Exhaustion returns an explicit error. A tool calling multiple BookStack endpoints can exceed one API request's budget overall. Concurrency smooths bursts; it does not enforce a requests-per-second quota. Separate processes have separate concurrency limits and caches.

## Transport and HTTP limits

| Variable | npm/source default | Meaning |
|---|---|---|
| `MCP_TRANSPORT` | `stdio` | Use `http` for Streamable HTTP; `sse` aliases the same transport, not the old `/sse` protocol |
| `MCP_HTTP_HOST` | `127.0.0.1` | Bind address; published Docker image sets `0.0.0.0` |
| `MCP_HTTP_PORT` | `8080` | Listening port; `PORT` is not used |
| `MCP_HTTP_PATH` | `/mcp` | MCP endpoint; OAuth routes remain at the origin's root paths |
| `MCP_HTTP_ALLOWED_HOSTS` | Loopback names on a loopback bind | Allowed incoming `Host` header hostnames, comma-separated, without schemes or ports |
| `MCP_HTTP_MAX_BODY_BYTES` | `10485760` | Maximum MCP JSON body, 10 MiB; invalid values fail startup |
| `BOOKSTACK_SESSION_IDLE_TTL_MS` | `1800000` | Idle session lifetime, 30 minutes; expired sessions are swept periodically |
| `BOOKSTACK_MAX_SESSIONS` | `1000` | Maximum live sessions; new sessions above the cap return HTTP 503 |

**Set an explicit host allowlist for a non-loopback bind.** If omitted on such a bind, host validation is disabled. Include names clients and proxies send, e.g. `mcp.example.com,bookstack-mcp,localhost,127.0.0.1`. Loopback entries allow the image's built-in `/health` check. Names match exactly; this does not authenticate callers or restrict source IPs.

OAuth registration/token bodies have a fixed 64 KiB limit, independent of `MCP_HTTP_MAX_BODY_BYTES`. All body reads have a fixed 30-second deadline. Oversized bodies return 413, incomplete slow bodies return 408, and malformed MCP JSON returns 400 without echoing the body. Align proxy limits with your deployment.

`GET /health` and `GET /` provide HTTP liveness only: they do not validate BookStack credentials or perform an API read. Stdio opens no HTTP listener.

HTTP sessions are held in memory. Restarting or expiring a session requires the client to initialize again after a 404. In OAuth mode each request must present a token with a subject; the session is bound to that subject and its current write-role state. A different subject gets 403. A role change closes the session and returns 404 for reinitialization with the appropriate credential and tools.

## Credentials and permissions

| Mode | Read tools | Write tools | BookStack credential |
|---|---|---|---|
| Stdio or HTTP without OAuth, writes disabled | Registered | Absent | `BOOKSTACK_TOKEN_*` |
| Stdio or HTTP without OAuth, writes enabled | Registered | Registered | `BOOKSTACK_TOKEN_*` for both |
| HTTP with OAuth, shared reader | Registered | Absent | `BOOKSTACK_TOKEN_*` |
| HTTP with OAuth, shared writer role and complete write pair | Registered | Registered | `BOOKSTACK_WRITE_TOKEN_*` for both reads and writes |
| HTTP with OAuth, shared writer role but no complete write pair | Registered | Absent | `BOOKSTACK_TOKEN_*`; startup warns |
| HTTP with Entra team mapping | Assigned team | Team write role | Team service account |
| HTTP with Entra personal mapping | Enrolled user | Write enrollment and writer role | Enrolled user's own token |

In OAuth mode `BOOKSTACK_ENABLE_WRITE` does not unlock writes. Keep the base account read-only in BookStack itself. Limit the write account's content access and operations too. Administrative tools can be visible yet fail with 403 if the account lacks permission.

**Shared accounts are a content-access boundary.** In shared mode Entra sign-in selects a service account; it does not map a user to a native BookStack account. Readers normally see the read account's content, and writers see the write account's content. BookStack records service-account activity rather than each Entra user's native identity. `{created_by:me}` means the effective BookStack account.

### Entra personal accounts

Use this mode for one HTTP endpoint where reads, edits and audit records follow each person's native BookStack account. Available in source builds after 5.9.0. No directory lookups or Graph permissions are needed to resolve a user.

1. Configure [HTTP with Entra OAuth](SETUP.md#public-connector-with-entra-oauth) using a tenant GUID for `OAUTH_TENANT_ID`. For a single app registration, leave `OAUTH_SCOPES` unset to use the client GUID for its own API.
2. Verify the user's identity in the tenant and confirm which BookStack account they control. Have the user or administrator create a dedicated expiring token on that account with **Access System API**. Check the token ID against the intended account before enabling the mapping. The server trusts this administrator-approved pairing. It cannot detect two different tokens belonging to the same BookStack account.
3. Inject `BOOKSTACK_USER_ALICE_TOKEN_ID` and `BOOKSTACK_USER_ALICE_TOKEN_SECRET` from your secret store. Replace `ALICE` with an alias beginning with an uppercase letter and containing only uppercase letters, digits and underscores. Keep tokens out of the enrollment file, repository and client configuration.
4. Set `BOOKSTACK_USER_MAP_FILE` to the server path of a read-only, administrator-controlled JSON file. Use the directory's **Tenant ID** and the user's **Object ID** in that directory, including for guest users. Each row maps the verified [Entra tenant and object claims](https://learn.microsoft.com/en-us/entra/identity-platform/claims-validation) to one credential alias. Email addresses and display names are never used for matching.

```json
[
  {
    "tenantId": "aaaaaaaa-1234-4123-8123-123456789abc",
    "objectId": "bbbbbbbb-1234-4123-8123-123456789abc",
    "credential": "ALICE",
    "access": "read"
  }
]
```

**Access.** Omit `access` for read-only tools. To allow writes, set it to `write` and assign the user the `OAUTH_WRITE_ROLE` app role (default `Writer`). BookStack still checks the token owner's permissions. A role change in a new bearer invalidates a session whose write access changed. Existing tokens can retain previous roles until expiry.

**Isolation.** Only enrolled delegated users are admitted. Missing or unknown IDs, app-only callers and either BookStack credential header are denied. Shared credentials are ignored even on upstream failure. Sessions, private slug caches and uploads stay bound to their owner. Startup rejects invalid files, mismatched tenants, duplicate identities or token IDs, missing token pairs and combinations with team mapping or `BOOKSTACK_ALLOW_REQUEST_CREDENTIALS=true`.

**Rotation and revocation.** Configuration loads at startup. To rotate a token, inject its replacement, recreate all replicas, verify access and revoke the previous token. For immediate offboarding, revoke the personal token in BookStack first, remove the enrollment and its secret pair, then restart all replicas. Keep the file set to `[]` to deny everyone after removing the last user. Unsetting the variable restores the legacy configuration and may re-enable shared credentials.

### Entra team mapping

Available in builds containing the team mapping feature (after 5.9.0). Leave both map variables unset for the existing shared-account behavior. Setting it requires HTTP and Entra OAuth. Mount the file read-only and use an absolute path inside the server, for example `/etc/bookstack/teams.json`.

When the same app registration acts as both OAuth client and API, leave `OAUTH_SCOPES` unset. Team mapping requests `openid profile offline_access <client-id>/.default` using the bare client GUID. An explicit `api://<client-id>/.default` scope can trigger [AADSTS90009](https://learn.microsoft.com/en-us/entra/identity-platform/reference-error-codes). The Application ID URI stays `api://<client-id>`. Explicit scopes and separate resource audiences still take precedence.

Define **Users/Groups** app roles on the API registration. Assign them directly to users or, [with Entra P1 or P2](https://learn.microsoft.com/en-us/entra/identity/enterprise-apps/assign-user-or-group-access-portal), to groups. Use the exact role **values** in the access token, not group names or IDs.

```json
[
  {"team":"IT","role":"Wiki.IT.Read","access":"read"},
  {"team":"IT","role":"Wiki.IT.Write","access":"write"},
  {"team":"HR","role":"Wiki.HR.Read","access":"read"}
]
```

Supply a separate, least-privileged BookStack service account for each row. Inject token pairs as environment secrets outside the file. For this example, set both `_TOKEN_ID` and `_TOKEN_SECRET` on each prefix below.

| Prefix | Effective access |
|---|---|
| `BOOKSTACK_TEAM_IT_READ` | IT reader |
| `BOOKSTACK_TEAM_IT_WRITE` | IT writer |
| `BOOKSTACK_TEAM_HR_READ` | HR reader |

Team names start with A-Z and use uppercase letters, digits and underscores. Use a nonempty array with unique roles, unique team/access pairs and distinct token IDs. Invalid files, missing credentials and `BOOKSTACK_ALLOW_REQUEST_CREDENTIALS=true` stop startup. Restart all replicas after changing assignments in the file or rotating tokens.

- A delegated user must match exactly one team. Within that team a write role includes read access. Unrelated roles are ignored. Multiple teams, no match, app-only callers and either BookStack credential header receive 403.
- Shared tokens, `OAUTH_WRITE_ROLE` and `BOOKSTACK_ENABLE_WRITE` have no effect here. There is no fallback. BookStack enforces content permissions and attributes actions to the selected service account. Individual user permissions still require personal credentials.
- Every MCP request checks the presented token. A different team or access level invalidates the session and requires initialization again. Previously issued tokens can retain old roles until expiry. Revoke affected BookStack tokens for urgent access removal.
- Before rollout, test two users on different teams with direct page IDs, search and resources. Check writer tools and verify that an unmapped account is denied. To roll back, restore shared credentials and assignments, unset the file variable and restart.

### Per-request HTTP credentials

`BOOKSTACK_ALLOW_REQUEST_CREDENTIALS` defaults to `false`. Enable it to accept `X-Bookstack-Token-Id` and `X-Bookstack-Token-Secret` on each MCP request. Both must be supplied together; a partial or invalid header pair is rejected with 400. If neither is supplied, the selected environment credential remains the fallback. The environment credential pair is still required at startup.

Overrides apply on reused sessions too, with a private slug cache for that request. They change the BookStack account; they do not bypass OAuth or enable writes for a reader session. Choose a fallback account with limited visibility: missing headers do not reject access. Use HTTPS or a trusted internal connection and redact both headers and bearer/session tokens in clients and proxies. [LibreChat example](CLIENTS.md#per-user-bookstack-credentials).

## Image sources

| Variable | HTTP default | Meaning |
|---|---|---|
| `BOOKSTACK_ALLOW_LOCAL_IMAGE_FILES` | `false` | Allow uploads from absolute paths on the server filesystem |
| `BOOKSTACK_IMAGE_ALLOWED_HOSTS` | Empty: deny URL sources | Allowed source hostnames, comma-separated; every redirect is checked |

Stdio permits local files and HTTP(S) sources for the trusted local client; these HTTP-specific restrictions do not apply there. An allowed hostname can include an internal service, so choose the list accordingly. Local paths refer to the server/container, not the user's computer.

Uploads accept PNG, JPEG, GIF, WebP, or SVG up to 50 MiB; BookStack may enforce a smaller limit. Source downloads do not receive the BookStack authorization header. See [image recipes](TOOLS.md#upload-a-gallery-image).

## File upload slots

Off by default. HTTP transport only, and only writer sessions get the `create_upload_slot` and `create_file_attachment` tools ([usage](TOOLS.md#attach-a-file)).

| Variable | Default | Meaning |
|---|---|---|
| `MCP_UPLOAD_BASE_URL` | Unset: uploads off | Public origin the uploading client can reach, e.g. `https://wiki.example.com`. Upload URLs are this plus `MCP_UPLOAD_PATH` |
| `MCP_UPLOAD_PATH` | `/mcp-upload` | Path prefix of the upload route; must differ from `MCP_HTTP_PATH` |
| `BOOKSTACK_UPLOAD_DIR` | `<os tmpdir>/bookstack-mcp-uploads` | Staging directory, created with mode 0700. Use one only this server writes to |
| `BOOKSTACK_UPLOAD_MAX_BYTES` | `52428800` (50 MiB) | Largest accepted file. BookStack, PHP and any proxy must allow at least this much |
| `BOOKSTACK_UPLOAD_TTL_SECONDS` | `900` | How long a slot lasts, upload and attach included |
| `BOOKSTACK_UPLOAD_MAX_SLOTS` | `20` | Pending slots across all sessions; more get an error until some are used or expire |
| `BOOKSTACK_UPLOAD_TIMEOUT_SECONDS` | `300` | Longest a single upload may take, capped by the slot's expiry |

Slots are held in memory. At startup the server removes staged files named like slot files from `BOOKSTACK_UPLOAD_DIR`, since a restart leaves them without a slot; other files there are left alone. Expired slots are swept with their files, and an upload still arriving when its slot expires is aborted and removed.

The upload route needs no MCP session headers, because Claude's code sandbox can't send them: the 256-bit slot id in the URL is the only credential, it works once and it expires. If a proxy sits in front, route `MCP_UPLOAD_PATH` to this server with a request body limit at least `BOOKSTACK_UPLOAD_MAX_BYTES`, allow only PUT, and don't log the full path. Logs written by this server show only the first characters of a slot id.

## Entra OAuth and Redis

These settings apply to the HTTP OAuth broker. Configure the matching Entra application using the [deployment runbook](SETUP.md#public-connector-with-entra-oauth).

| Variable | Default | Meaning |
|---|---|---|
| `MCP_OAUTH_ENABLE` | `false` | Enable Entra OAuth; set `MCP_TRANSPORT=http` too |
| `MCP_SERVER_URL` | Required with OAuth | Public HTTPS origin, e.g. `https://mcp.example.com`; metadata and redirects use this value |
| `OAUTH_TENANT_ID` | Required with OAuth | Entra directory/tenant ID |
| `OAUTH_CLIENT_ID` | Required with OAuth | Application/client ID |
| `OAUTH_CLIENT_SECRET` | Required with OAuth | Client secret **value**, held server-side |
| `OAUTH_AUDIENCE` | `api://<client-id>` | Resource audience |
| `OAUTH_SCOPES` | `openid profile offline_access <audience>/.default` | Upstream sign-in scopes. Team and personal mapping use the client GUID for their own API |
| `OAUTH_WRITE_ROLE` | `Writer` | Entra app-role value granting write mode |
| `OAUTH_SERVICE_ROLE` | Unset: app-only tokens refused | Entra app-role value an app-only (client-credentials) caller must carry; such callers are read-only |
| `OAUTH_SERVICE_APP_IDS` | Unset: app-only tokens refused | Comma-separated client IDs allowed to call with app-only tokens; needs `OAUTH_SERVICE_ROLE` too |
| `BOOKSTACK_WRITE_TOKEN_ID` / `BOOKSTACK_WRITE_TOKEN_SECRET` | Unset | Optional separate write-capable BookStack token; both required |
| `REDIS_URL` | Unset: in-memory | Redis connection URL for OAuth broker state |
| `REDIS_KEY_PREFIX` | `bookstack-mcp` | Base prefix, additionally namespaced by issuer host |

`MCP_TRUST_PROXY` is parsed by current OAuth configuration but has no active forwarding-header behavior. Do not rely on it for client IP detection, rate limiting, or public URL inference. Set `MCP_SERVER_URL` explicitly and configure those controls at the proxy.

The broker retains dynamic client registrations for 30 days, pending sign-ins for 10 minutes, and issued codes for 5 minutes. States and codes are consumed atomically once. Without Redis, these records disappear on restart. Secure Redis access and configure its persistence if records must survive Redis restarts.

Redis does **not** persist live MCP transports or share sessions between replicas. Multiple HTTP replicas still need session affinity for MCP traffic, alongside shared OAuth state. A single replica is the simplest deployment; expect clients to reconnect during restarts.
