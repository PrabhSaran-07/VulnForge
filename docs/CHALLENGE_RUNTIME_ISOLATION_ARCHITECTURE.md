# Challenge Runtime Isolation Architecture

**Status:** The platform foundation and authenticated runner service are implemented. Phase 3 adds a guarded Docker executor and runner-side reconciliation, while Phase 4 adds fail-closed host qualification and a separate, explicitly gated network-isolation test command. The approved challenge-definition registry is empty and Docker execution is disabled by default. The current Windows/WSL2 host reports cgroup v1 and lacks required AppArmor evidence; it is unqualified, and no container or network-isolation integration test has been run. The student gateway is not implemented; platform runtime execution remains disabled.

## 1. Architecture overview

VulnForge will use three security boundaries:

1. **Main platform:** The existing React frontend and Express backend. The platform owns users, sessions, authorization, challenge metadata, attempts, flags, scoring, and platform persistence. It makes authenticated requests to the runner but never controls Docker.
2. **Challenge runner:** The separate Node.js service authenticates platform requests, validates requests against server-controlled challenge definitions, persists runner-side operation/instance records, and delegates lifecycle work to an executor boundary. A Dockerode executor now exists behind an explicit setting and host preflight; the empty approved-definition registry prevents it from being enabled in this phase.
3. **Isolated challenge environments:** Per-instance workloads running approved images. These are treated as hostile and have no trusted access to the platform, runner administration, host, or other instances.

```mermaid
flowchart LR
    Browser[Student browser]
    Frontend[VulnForge frontend]
    Backend[Main Express backend]
    PlatformDB[(Platform PostgreSQL)]
    Runner[Private challenge runner API]
    Registry[Approved image definitions and registry]
    Gateway[Student access gateway]
    Instance[Per-student isolated container]

    Browser --> Frontend
    Frontend -->|Session-authenticated platform request| Backend
    Backend <-->|Existing platform data| PlatformDB
    Backend -->|HTTPS plus signed service request| Runner
    Runner -->|Challenge ID lookup; immutable digest only| Registry
    Runner -->|Private runtime control| Instance
    Browser -->|Short-lived owner-authorized access| Gateway
    Gateway -->|Only assigned target service| Instance
```

The browser must never call the runner's administrative API. Student access goes through a separate gateway that does not expose runner administration or raw container addresses.

## 2. Component responsibilities and communication flow

1. The student authenticates with the existing platform session and requests an instance for a published challenge and active attempt.
2. The platform verifies the session, user status, challenge availability, attempt ownership, attempt state, and any per-user concurrency policy. It takes the challenge ID and attempt ID from validated platform data, not from Docker configuration supplied by the browser.
3. The backend calls the runner over HTTPS using an HMAC-signed service request. The signature binds the method, path, verified end-user subject, request ID, idempotency key, timestamp, and exact body hash. Production private routing remains an infrastructure requirement. User identity in a body alone is not authoritative.
4. The runner validates service identity, request schema, timestamp/expiry, idempotency key, operation scope, and allowed challenge ID. The signed platform assertion is the runner's trusted statement that the user owns the eligible attempt; the runner does not query the platform database. It resolves the challenge ID in its own administrator-approved registry and rejects unknown, disabled, or unpinned definitions. No API accepts image names, commands, mounts, capabilities, networks, or resource overrides from the browser or platform.
5. Once a reviewed definition and qualified host are available, the runner can create the runtime resource, record its opaque instance ID and internal reference in `CREATED`, and later start it after platform confirmation. The current registry is empty and Docker execution defaults to disabled; the runner refuses startup if Docker is explicitly enabled without an approved definition. No resource can currently be created.
6. Only after a future runner reports `RUNNING` and the platform has saved the association may the platform return a gateway access flow. The gateway is not implemented; no student access is issued. The browser receives no runner credential, Docker data, or internal IP.
7. For status, stop, reset, and destroy, the platform verifies the current authenticated user owns the associated attempt and instance before making a service-to-service call. The runner independently checks that the signed caller is the platform and that the requested operation matches the stored instance owner and state.
8. A runner-side expiry controller revokes gateway access first, then stops and removes expired workloads. It retries cleanup and records failures for operator alerting. The platform reconciles runner state and its own records; a solve or flag submission remains valid even when the container is stopped or unavailable.

The runner has no platform database credentials. The platform has no Docker socket or Docker API access. If Docker execution is later enabled, only the dedicated runner host may access its local Docker socket; that access is effectively host-administrative and must not be granted to the platform. Runner control traffic and gateway traffic use separate interfaces and policies.

## 3. Runtime API contract

The following is the private, versioned runner API contract. Base path: `/v1`. JSON requests use strict schemas and reject unknown fields. Management endpoints require the implemented HMAC service signature; HTTPS is required in production. Mutating requests require an `Idempotency-Key`; the runner binds the key to the authenticated platform principal and request body and returns the original result for a retry with the same request. Reuse with a different body returns `409 Conflict`. Runtime mutations remain unavailable until an approved definition and verified executor exist.

All instance IDs are opaque, unguessable identifiers. The runner's private API is reachable only from the platform service identity/network. The user's browser is never a caller of these endpoints.

Successful responses use a strict snapshot shape: `{ instanceId, challengeId, status, createdAt, startedAt, stoppedAt, expiresAt, generation, ready, failureCode }`. `ready` is true only after the challenge-specific readiness policy passes; otherwise a `RUNNING` response is invalid. No response includes a container ID, address, command, credential, or host detail.

### `createInstance`

- **Request:** `POST /v1/instances`
- **Fields:** `creationRequestId`, `platformInstanceId`, `challengeId`, `attemptId`, and server-calculated `expiresAt`. The signed platform assertion binds these values to the verified end-user subject. No student-supplied identity, image, or runtime options.
- **Checks:** The platform verifies the authenticated user owns the active attempt for the available challenge. The runner validates the signed platform assertion and resolves `challengeId` through its allowlist.
- **Response:** The current synchronous runner contract returns `201 Created` with the snapshot shape above and `status: "CREATED"`, `generation: 0`, `ready: false` only after a configured executor confirms creation. `CREATED` does not mean the challenge service is started or accessible. The platform durably saves this association before requesting `startInstance`. The shipped runner returns `503` because execution is disabled.
- **Errors:** `400` invalid schema; `401` invalid/expired service signature or replay; `404` unknown or unapproved challenge; `409` conflicting idempotency key or incompatible duplicate; `503` disabled executor or unavailable runner.
- **Ownership:** Initial ownership is the platform-verified user subject, persisted by the runner. `creationRequestId` is unique per logical create operation. A duplicate request with the same idempotency key and body returns the same instance and never creates a second workload.

### `startInstance`

- **Request:** `POST /v1/instances/{instanceId}/start`
- **Fields:** No caller-controlled runtime fields; `Idempotency-Key` header required.
- **Checks:** Platform verifies the user owns an active attempt and the associated instance. Runner validates the platform service identity, owner subject, expiry, and current state. If resource creation is still being reconciled, the runner serializes startup after it or returns a retryable conflict; it never races a second create.
- **Response:** The current synchronous runner contract returns `200 OK` with a validated snapshot after the operation is reconciled. A repeated start with the same idempotency key returns the stored result. The shipped runner returns `503` because execution is disabled.
- **Errors:** `401` invalid service signature; `404` unknown or non-owned instance; `409` invalid/expired state; `503` disabled executor or unknown operation outcome.
- **Ownership:** Platform and runner both check owner association. The runner only transitions to `RUNNING` after health verification.

### `getInstanceStatus`

- **Request:** `GET /v1/instances/{instanceId}`
- **Fields:** Opaque path ID.
- **Checks:** Platform verifies ownership before querying. Runner authenticates the platform and returns only its stored status and safe timestamps.
- **Response:** `200 OK` with the current snapshot shape. No container ID, IP address, credentials, command, or host detail.
- **Errors:** `401`, `404`, `503`.
- **Ownership:** Runner's status response is not a student access grant; the platform must independently authorize the end user.

### `stopInstance`

- **Request:** `POST /v1/instances/{instanceId}/stop`
- **Fields:** No body; `Idempotency-Key` header required.
- **Checks:** Platform verifies ownership and active attempt policy. Runner authenticates the platform, verifies stored owner, and revokes gateway access before stopping.
- **Response:** The current synchronous runner contract returns `200 OK` with `STOPPED` only after termination is confirmed; repeated stop with the same idempotency key returns the stored result. The shipped runner returns `503` because execution is disabled.
- **Errors:** `401`, `404`, `409` for incompatible state, `503` if control is unavailable.
- **Ownership:** Both services enforce owner association. Administrative override, if ever required, must be a separate audited operator-only operation.

### `resetInstance`

- **Request:** `POST /v1/instances/{instanceId}/reset`
- **Fields:** No body; `Idempotency-Key` header required.
- **Checks:** Platform verifies ownership and that the attempt/challenge is still eligible. Runner validates owner and expiry, revokes access, stops and removes the current generation, then recreates from the same approved definition and policy.
- **Response:** The current synchronous runner contract returns `200 OK` with a readiness-verified snapshot and the incremented generation only after prior-generation removal. Reset never accepts a new image or configuration. The shipped runner returns `503` because execution is disabled.
- **Errors:** `401`, `404`, `409` if expired/destroyed or reset is not allowed, `503` if the executor is unavailable.
- **Ownership:** The existing logical instance remains bound to its owner; each reset increments a generation. Repeated idempotent reset does not create multiple generations.

### `destroyInstance`

- **Request:** `DELETE /v1/instances/{instanceId}`
- **Fields:** Opaque path ID; `Idempotency-Key` header required.
- **Checks:** Platform verifies ownership or invokes a separately scoped platform cleanup job. Runner validates the platform identity, owner/system-cleanup scope, and instance.
- **Response:** The current synchronous runner contract returns `200 OK` with `DESTROYED` only after confirmed removal. Repeated destroy with the same idempotency key returns the stored result. The shipped runner returns `503` because execution is disabled.
- **Errors:** `401`, `404`, `409`, `503`; cleanup failures remain unresolved and are not reported as success.
- **Ownership:** Student requests require owner authorization. Expiry cleanup uses a distinct runner/system identity and audit record.

The implemented error body is `{ error: { code } }`; authenticated responses include `X-Request-Id`. Do not return Docker errors, internal addresses, stack traces, image references, or host details to callers.

## 4. Platform-to-runner authentication and reliability

The runner service-to-service boundary uses HMAC-SHA-256 request signatures with a separate 256-bit-or-stronger shared service secret. This is not a student session, bearer cookie, Docker credential, or user-supplied role. The platform signs the verified user subject as an assertion; the runner uses it only for record ownership and does not authorize platform users.

- Runner management binds to loopback in development. Production startup requires an HTTPS certificate/key and a literal RFC1918 IPv4 or IPv6 unique-local bind address; DNS names, public IPs, loopback, and unspecified addresses are rejected. Deployment firewalling/private routing must still ensure only the platform service can reach it. HMAC signing authenticates requests; HTTPS protects transport. Mutual TLS/client-certificate validation is not implemented.
- The signed canonical input contains the HTTP method, exact path, timestamp, request ID, authenticated actor subject, idempotency key (empty for GET), and SHA-256 digest of the exact request body. The runner rejects timestamps more than 60 seconds from its clock, malformed values, wrong key IDs, invalid signatures, and replayed request IDs. Signature comparison is constant-time.
- The runner records accepted request IDs durably for a short replay window. A retry uses a new request ID and the original idempotency key/body. The operation key is distinct from the per-request correlation ID.
- Platform configuration uses `VULNFORGE_CHALLENGE_RUNNER_URL`, `VULNFORGE_CHALLENGE_RUNNER_TIMEOUT_MS`, `VULNFORGE_CHALLENGE_RUNNER_KEY_ID`, and `VULNFORGE_CHALLENGE_RUNNER_SECRET`. If any runner setting is present, all URL/key settings must be complete; the service secret must be canonical base64 for at least 32 bytes. Production platform URLs must be HTTPS.
- Runner configuration uses `VULNFORGE_RUNNER_HOST`, `VULNFORGE_RUNNER_PORT`, `VULNFORGE_RUNNER_STATE_FILE`, `VULNFORGE_RUNNER_SERVICE_KEY_ID`, `VULNFORGE_RUNNER_SERVICE_SECRET`, `VULNFORGE_RUNNER_TLS_CERT_FILE`, and `VULNFORGE_RUNNER_TLS_KEY_FILE`. The key ID/secret must match the platform pair. Production runner startup fails without TLS files. Development permits HTTP only on loopback.
- Secrets are supplied through an untracked secret manager or local environment file, never committed or logged. Rotation currently requires coordinated configuration/restart; multi-key overlap and automated rotation are future work.
- Both sides validate request/response shapes and bound request time/body sizes. The platform does not follow redirects. Mutating timeouts and malformed responses remain unknown outcomes; the platform keeps the durable operation unresolved and fails closed.
- The runner returns generic, safe error codes and never returns resource references, addresses, image data, secrets, or internal diagnostics in snapshots. Request/operation payloads and signatures are not logged.

Runner lifecycle responses and transitions now emit newline-delimited structured JSON with an explicit `security-audit` channel for authenticated/rejected requests, operation starts/completions/failures, state changes, reconciliation recovery/failure, orphan cleanup, host qualification, and the optional network test. Events contain safe correlation/instance identifiers, statuses, and failure codes only; actor user IDs, request bodies, HMAC material, and Docker resource references are excluded. Operational diagnostics and security-audit events must remain separately classified by the deployment log pipeline. These audit events currently go to process stdout/stderr only. Durable audit retention, centralized collection, access control, and alerting remain deployment requirements and are not implemented.
- The runner now performs startup and periodic managed-resource reconciliation when Docker execution is explicitly enabled. Production backoff/alerting and a platform-side recovery worker are not implemented. The platform policy remains disabled and makes no runtime call.

## 5. Container security requirements

Every image definition must be administrator-approved and include the challenge ID, repository and immutable digest (for example `registry.example/labs/name@sha256:<digest>`), exposed internal service port, resource profile, runtime policy, explicitly allowed writable directories, and maximum lifetime. Updates require review and a new digest. Students cannot select or alter an image or any of its settings.

### Enforce through the runner's container runtime policy

- Run as a non-root UID/GID where compatible; never set privileged mode.
- Drop all Linux capabilities by default and add only documented, reviewed exceptions.
- Set `no-new-privileges`; apply a restrictive seccomp profile and AppArmor/SELinux policy where available.
- Use a read-only root filesystem where compatible. Provide only explicitly declared, size-limited temporary writable paths; do not mount host directories or secrets.
- Set hard CPU, memory, process/PID, file descriptor, and storage limits. Set startup, idle, and absolute lifetime limits.
- Do not mount `/var/run/docker.sock`, any container-runtime socket, or host `/proc`, `/sys`, or sensitive device paths.
- Do not use host network, host PID, or host IPC namespaces. Do not expose ports directly on the host.
- Pin the runtime policy and image digest; scan and rebuild images and patch host/runtime software on a defined schedule.

The guarded Docker adapter hard-codes non-root UID:GID, no privileged mode, all capabilities dropped, no-new-privileges, configured seccomp and AppArmor profiles, read-only root, size-limited tmpfs paths, CPU/memory/PID limits, no host mounts/devices, no published ports, and a capped local log driver. It checks the resulting container configuration before lifecycle operations. The adapter does not enforce a separate file-descriptor limit or idle timeout; those remain host/operational work.

Docker-level controls are not a complete isolation boundary. The dedicated Linux hosts must be hardened and patched, expose no public Docker daemon API, and restrict daemon access to the runner's narrowly scoped control component. Docker socket access is root-equivalent even when the runner process itself is non-root. Prefer rootless Docker where compatible; evaluate a stronger sandbox runtime (such as gVisor or Kata Containers) for hostile workloads. Separate runner control and gateway processes from challenge workloads, apply host firewall policy, and monitor resource exhaustion and escape indicators.

The runner's Docker startup now gathers a structured host qualification report with `PASS`, `FAIL`, or `UNKNOWN` per check. It requires a native Linux process and kernel (rejecting Windows, Docker Desktop/WSL2), non-root runner UID, active cgroup v2 with CPU/memory/PID controllers and Docker Engine cgroup v2, accessible Docker socket, reported Docker Engine architecture, parseable Docker Engine/API versions and Docker-reported seccomp/AppArmor support, a structurally valid default-deny seccomp profile, and the exact configured AppArmor profile in enforce mode. A `FAIL` or `UNKNOWN` prevents executor startup. This preflight is not a host security certification; firewall policy, kernel/runtime trust, Docker socket privilege, cloud controls, and sandbox escape resistance require independent review.

## 6. Network isolation design

The directions below are separate policies: gateway-to-container ingress is narrowly permitted for an authorized user, while container-originated outbound traffic is denied by default. These are target requirements, not currently available student connectivity.

The Phase 3 adapter currently hard-codes Docker `NetworkMode: "none"` and publishes no ports. This denies container network ingress and egress (apart from container-local loopback) rather than implementing the gateway path. There is no gateway, no Docker bridge, and no verified IPv4/IPv6 integration result. Do not change to a bridge or expose a port to make a challenge reachable; gateway routing plus host-level network enforcement must be designed and tested first.

### Gateway-to-container ingress

- Give each instance a distinct network boundary and private target address/endpoint. Do not publish container ports on host or public interfaces, and never disclose raw internal IPs to students.
- **Current state:** no gateway ingress is configured; `NetworkMode: "none"` intentionally prevents access. The future gateway rule must be added without granting the runner admin API or broad subnet access.
- The gateway authenticates the user using a trusted platform session or a short-lived, audience-bound grant, then verifies the user owns the requested instance, the instance is `RUNNING`, the grant is valid and unrevoked, and the target service is approved for that challenge.
- Permit the gateway to reach only that instance's declared challenge service port. Enforce an explicit gateway-to-instance allow rule; do not grant the gateway broad access to the instance subnet or adjacent services.
- The gateway must not expose runner administration, Docker APIs, health/metrics endpoints, host management services, or any other administrative route. Reject path/host routing ambiguity and requests that could select another destination or instance.
- Use a single-use, short-lived grant exchange for a secure gateway session. Do not put bearer credentials in URLs, browser storage, referrers, or logs. Re-check owner, instance state, audience, and expiry for new connections and revoke access immediately when an instance stops, expires, fails, or is destroyed.
- Users connect only to the gateway. They never receive network routes or credentials for the runner administrative API, Docker API, container host, or container network.

### Challenge-container outbound egress

- Deny all new container-originated egress by default, including public internet access. No policy exception may grant public internet access. If a challenge requires a dependency, provide it from a reviewed, isolated private service through an explicit, constrained route that cannot proxy arbitrary destinations and is not hosted on the challenge host. This exception must not reach host services, the platform, or runner administration. A challenge that does not require a dependency receives no egress. The sole default exception is narrowly scoped stateful return traffic for a connection initiated by the authorized gateway; this is not permission for the container to initiate a connection to the gateway.
- Deny routes from every challenge instance to the VulnForge frontend/backend, PostgreSQL, runner control/admin API, gateway administration, host services, cloud control planes and metadata endpoints, and all other student instances. Also disable inter-container communication on any shared Docker network; preferably do not place unrelated instances on a shared network at all.
- Enforce policy outside the container namespace: host firewall rules and, where available, cloud/VPC firewalls or equivalent network policy. Apply per-instance network identity/labels and verify rules are installed before starting the workload. Do not rely on container-supplied firewall configuration. `NetworkMode: "none"` is the current default-deny adapter policy, not proof that host/daemon paths or IPv4/IPv6 isolation have been integration-tested.
- Apply equivalent default-deny policy to IPv4 and IPv6. Disable IPv6 inside the workload/network when it is not required; otherwise enforce the same ingress and egress rules for IPv6, including loopback, link-local, unique-local, mapped-address and host-gateway paths. Do not assume IPv4-only firewall rules cover IPv6.
- Block host-gateway and management ranges, loopback, link-local, RFC1918/private and internal service ranges, IPv4-mapped IPv6, IPv6 link-local/unique-local, and provider metadata addresses at every applicable routing layer. Explicitly cover DNS resolution, alternate routes and DNS rebinding; use controlled DNS and do not let an allowed DNS service become an unrestricted proxy.
- Keep runner administration and Docker daemon endpoints on separate control-plane interfaces unreachable from challenge networks. Never expose the Docker daemon API publicly or connect challenge networks to the runner control network.
- Docker bridge networks provide basic connectivity and network namespaces, but do not alone guarantee host, metadata, lateral-movement, or IPv6 isolation. Routing, host services, daemon configuration, firewall rules, published ports, and alternate address families can create paths around a simple bridge boundary. Validate the effective rules from both IPv4 and IPv6 inside representative workloads before any runtime is enabled.

### Gateway and egress enforcement boundary

The gateway allow rule is the only intended ingress path to a challenge service. The default-deny egress policy is independent: an authorized inbound gateway connection must not create a general outbound route from the container. Permit only established response packets belonging to a flow that the gateway initiated toward that specific instance/service, using per-instance and stateful policy. Deny new outbound flows even when a related connection exists; do not let broad conntrack, NAT, or established/related rules turn this exception into general egress. Test policy changes for accidental access to platform, runner, host, metadata, public internet, and peer-instance destinations.

### Phase 4 verification tooling and limits

The repository includes unit-tested report logic that rejects a network mode other than `none`, unexpected Docker network attachments or assigned IPv4/IPv6 addresses, non-loopback container interfaces/addresses, and published host ports. Outbound probe outcomes are classified as `BLOCKED`, `REACHABLE`, or `INCONCLUSIVE`; a blocked probe proves only what it can prove when the equivalent host-side control succeeds. A reachable probe is a failure even if its host control failed. The expected container-local loopback interface and loopback connectivity are deliberately not mistaken for external reachability.

`npm --prefix backend run test:network-isolation` is a separate integration command, not part of unit tests. It requires two explicit operator opt-ins, a qualified native Linux amd64 dedicated host, configured seccomp/AppArmor policy, and the exact pinned probe image already present locally; it never pulls an image. If the gates pass, it creates one bounded, uniquely labelled test container using `NetworkMode: "none"`, no published ports or mounts, non-root identity, read-only root, dropped capabilities, and configured seccomp/AppArmor. It inspects network mode, attachments, IP addresses, interfaces, and port bindings before/after start, verifies container-local loopback, and runs fixed IPv4/IPv6 TCP and UDP probes to the Cloudflare DNS resolver addresses `1.1.1.1` and `2606:4700:4700::1111`. Host-side probes to the same endpoints are positive controls. Missing host connectivity makes the corresponding test `INCONCLUSIVE`, never a pass. Cleanup is limited to the exact created container after its unique run label is re-inspected.

This optional test is not a substitute for firewall/routing review or a complete isolation proof. It does not test the student gateway, every host/platform/runner/metadata endpoint, peer-instance communication, DNS rebinding, cloud network policies, or production workload behavior. The current Windows/WSL2/cgroup-v1 host fails qualification, so the integration command was not run and no test container was created. Do not treat either unit test results or a future passing probe run as production approval.

## 7. Database requirements

The Prisma schema keeps `ChallengeAttempt` lifecycle separate from flag submissions, solves, and runtime state. It now includes `ChallengeRuntimeInstance`, `RuntimeOperation`, and `RuntimeOperationAttempt`; `ChallengeAttempt` is not overloaded with container status. The runtime instance's composite foreign key ensures its user and challenge match the associated attempt.

The additive runtime migration file exists, but it has not been applied to any database as part of this work; no database was queried or changed. Production/deployment databases have not been migrated. The runtime record supports:

- Opaque platform instance ID (primary key), `userId`, `challengeId`, and `attemptId`.
- Runtime status and monotonically increasing reset `generation`.
- `createdAt`, `startedAt`, `stoppedAt`, and `expiresAt`.
- Runner identifier and opaque runner reference (never an address or credential).
- Safe failure code and timestamps for last reconciliation/cleanup attempt.
- Unique idempotency key or operation records as required for durable retries.

The operation tables separate a stable logical-operation idempotency key from per-request-attempt correlation IDs, retain request hashes and safe outcomes, and support retry/reconciliation of pending or unknown operations. Store neither runner credentials, gateway tickets, raw container IPs, nor secrets. Define retention and cleanup policy before production rollout. The runner must keep its own authoritative runtime state and must not share platform database credentials.

Challenge solves and accepted submissions remain independent of runtime status. Stopping or losing a target must not undo a solve.

The runner persists its own instance, operation, and replay-request records in a JSON state file selected by `VULNFORGE_RUNNER_STATE_FILE`. Updates use serialized in-process writes and atomic same-directory replacement with file synchronization. This store is durable across a single-process restart but is not a shared database, has no cross-process/distributed lock, and is not suitable for multiple replicas or production runtime enablement. Keep the runner to one process and protect the state file/directory with host filesystem permissions. No platform database credential or Prisma model is used by the runner. A dedicated transactional runner database and migration/locking strategy remain required before production orchestration.

## 8. Runtime lifecycle

The target runner lifecycle is distinct from the existing challenge-attempt lifecycle:

| State | Meaning |
| --- | --- |
| `CREATED` | Instance record and approved definition are accepted; no workload is yet confirmed running. |
| `STARTING` | Runner is creating/starting the workload and performing health checks. |
| `RUNNING` | Workload passed health checks and its authorized service is available. |
| `STOPPING` | Access has been revoked and workload termination/removal is in progress. |
| `STOPPED` | Workload is confirmed stopped but the logical instance may be restarted/reset if policy allows. |
| `EXPIRED` | Lifetime elapsed; access is revoked and cleanup is required or underway. |
| `FAILED` | Creation, health check, runtime operation, or cleanup failed; no student access is allowed. |
| `DESTROYED` | Workload and runtime resources are confirmed removed; terminal state. |

Proposed valid transitions:

```text
CREATED  -> STARTING | STOPPING | FAILED | EXPIRED | DESTROYED
STARTING -> RUNNING | STOPPING | FAILED | EXPIRED
RUNNING  -> STOPPING | FAILED | EXPIRED
STOPPING -> STOPPED | STARTING (confirmed reset) | FAILED | EXPIRED | DESTROYED
STOPPED  -> STARTING (explicit authorized start/reset) | STOPPING | FAILED | DESTROYED | EXPIRED
FAILED   -> STOPPING (cleanup retry) | DESTROYED (confirmed cleanup) | EXPIRED
EXPIRED  -> DESTROYED (confirmed cleanup)
DESTROYED -> (terminal)
```

Reset is an operation, not a persisted status: an eligible `RUNNING` or `STOPPED` instance first revokes access and cleans up its current generation, then increments generation and enters `STARTING`. It cannot extend `expiresAt` unless a separately authorized policy explicitly allows it. A race with expiry always resolves to expiry and access revocation.

Duplicate start/stop/reset/destroy calls are idempotent by operation key and state. A transition that conflicts with the current state returns `409`; it must not silently skip a required cleanup step. Creation/startup timeout transitions to `FAILED` (or `EXPIRED` if the deadline has passed) and triggers cleanup. Unexpected container exit transitions to `FAILED`; runner communication failure leaves the operation outcome unknown until a retry/reconciliation confirms state. `RUNNING` is never inferred from request acceptance, an HTTP timeout, or platform optimism: only runner-observed health checks can set it.

## 9. Expiry, cleanup, and failure handling

- Set an absolute `expiresAt` at creation from a server-side policy. The runner rejects creation with an invalid, past, or over-limit deadline.
- The runner scheduler independently scans for expiration; platform polling is not a cleanup mechanism.
- At expiry, revoke gateway authorization immediately, move to `EXPIRED`, then stop and remove the workload, its network attachments, temporary storage, and credentials.
- Retry cleanup with bounded exponential backoff and jitter. Keep failed cleanup visible, alert operators, and reconcile actual runtime resources against durable records.
- Never report cleanup success until removal is confirmed. `FAILED` is not equivalent to `DESTROYED`.
- Handle a lost create response by retrying with the same idempotency key and querying by opaque instance ID. Do not create a replacement until the original outcome is reconciled.
- Bound concurrent instances per account/challenge and global CPU, memory, storage, and network capacity. Apply abuse throttles and administrative kill switches.
- Preserve challenge attempt and solve records if the runner is unavailable. Runtime API outages should not bypass challenge authorization or weaken flag verification.

When explicitly enabled, the runner now reconciles managed resources at startup and every five seconds, including expiry cleanup, missing-resource handling, recovery of a create whose response/state update was lost, and aged managed-orphan cleanup. These paths are unit-tested with a fake executor only. There is no gateway revocation service or production alerting, and execution is currently disabled. The platform has no background recovery worker.

## 10. Failure recovery and orphan prevention

### Platform request preparation

Before calling `createInstance`, the platform commits a durable creation-operation record (or transactional outbox item) containing a generated `creationRequestId`, stable `Idempotency-Key`, attempt/challenge association, authenticated owner, requested expiration, request-body hash, and operation status. It sends the request only after that commit succeeds. The platform's database is the source of truth for user/attempt authorization and for which creation operations it intended.

Keep three identifiers distinct:

- **`creationRequestId`:** Stable ID for one logical create operation, included in the signed request and persisted by both services.
- **`Idempotency-Key`:** Stable deduplication key for that operation. Reuse it unchanged, with the exact same body, after timeout, process crash, or retry. A different body with the same key is rejected.
- **`requestId`:** Correlation ID for one transport attempt and its logs. It may change on retry; retain the `creationRequestId` to connect attempts.

### Runner durable create handling

The runner stores a durable creation intent keyed uniquely by the authenticated platform principal and idempotency key before asking an executor to create anything. The intent includes the platform runtime identifier, `creationRequestId`, owner subject, challenge and attempt IDs, expiration, generated opaque runner instance ID, request hash, desired state, and operation progress. The platform and runner IDs are distinct. Retries with the same idempotency key/body return or resume this same operation and instance; conflicting reuse returns `409`.

The runner's executor uses non-secret managed-resource labels to correlate resources with the opaque instance ID and `creationRequestId`; no runtime resources have been created in this environment. The runner persists the opaque instance record before calling its executor and updates observed state after each operation. It does not return success until the executor confirms the result.

The runtime engine and runner state cannot be updated in one atomic transaction. If the executor crashes after resource creation but before recording completion, the runner enumerates managed resources, matches their labels to durable intents, and adopts/reconciles the resource into that same instance record. It does not issue an unkeyed second create. The implemented reconciler is single-process and uses the local JSON store; it has not been exercised against a real Docker Engine.

### Lost response: container created, platform did not save runner ID

This sequence is the required recovery behavior for a future qualified deployment. The current registry is empty and execution is disabled, so no container is created and runtime operations remain unavailable.

1. The platform already has its committed operation record and stable `creationRequestId`/idempotency key; it has not yet marked the operation complete or made the instance available to the student.
2. The runner has a durable record mapping that same creation request to its opaque instance ID and runtime resource, even if the original response was lost.
3. After restart or timeout, the platform marks the operation outcome unknown and retries `createInstance` with the exact same body and idempotency key. The runner returns the existing instance ID/status; it does not create another container. Alternatively, the platform uses a private authenticated lookup by `creationRequestId` to recover status/ID.
4. The platform verifies the recovered instance is associated with its recorded owner, challenge, attempt, and expiration, durably saves the runner reference, then proceeds with `startInstance` or status reconciliation as appropriate. In the normal path it likewise saves the instance association before sending `startInstance`.
5. Until that reconciliation succeeds, the platform does not issue gateway access. If ownership, request body, or state does not match, it fails closed and raises an operational alert.

The authenticated lookup by `creationRequestId` is an additional internal recovery operation to define in the runner API; it must return only the matching operation's safe status and opaque instance ID and must not enumerate other owners' resources.

### Reconciliation and orphan cleanup

The table below separates implemented runner-side behavior from future production responsibilities. The runner enumerates Docker-managed resources, reconciles its own local records at startup and periodically when explicitly enabled, and removes aged managed orphans. Platform-to-runner background reconciliation, a transactional multi-process runner store, operational alerting, and production-grade cleanup policy remain future work.

| Platform responsibilities | Runner responsibilities |
| --- | --- |
| Persist intent and idempotency key before sending the request. | Persist a create intent and deduplication mapping before creating a runtime resource. |
| Retry unknown outcomes using the same key/body; recover by `creationRequestId`. | Make repeated requests resume/return the same logical operation and opaque instance ID. |
| Periodically reconcile pending platform operations against runner status; mark complete only after matching owner/challenge/attempt and state. | On startup and periodically, compare durable instance records/intents with actual managed runtime resources. |
| Mark mismatches as reconciliation-required; revoke access and alert instead of making assumptions. | Adopt a matching resource with valid intent; stop and remove unmatched managed resources after a bounded grace period and verification. |
| Never issue a replacement create merely because the response or runner ID was lost. | Detect records whose resource is absent, mark failure or cleanup completion accurately, and retry cleanup for expired/failed resources. |

The runner cleans up an apparent orphan only after checking that no durable create intent, idempotency record, or in-progress operation can still claim it. Use a grace period for startup/reconciliation and make cleanup idempotent. Do not delete unknown/unmanaged host resources. Record cleanup results and alert on repeated failures. Runner restarts must recover pending operations and expiry work from durable state; platform restarts must replay the outbox and reconcile unknown/pending operations. A platform or runner crash must never convert uncertainty into `RUNNING`, issue a second container, or make an unverified instance reachable.

## 11. Runtime health checks

`RUNNING` means that the assigned challenge service is ready for authorized student traffic, not merely that the container process exists. The runner holds the instance in `STARTING` and keeps the gateway route disabled until every configured readiness check passes.

The runner service validates all three readiness evidence flags (runtime started, service listening, and challenge-specific health check passed) and a bounded startup timestamp before recording `RUNNING`. The default executor remains disabled and no real health probe has run in this environment. The Docker adapter's fixed HTTP health check uses the definition's service port, path, and expected status; a healthy response supplies both listening and challenge-specific readiness evidence. Unit tests inject controlled executor responses and fake Docker inspection data; these tests do not verify a real container or isolation.
For a persisted `RUNNING` instance, status reads recheck runtime and challenge readiness; an unavailable or failed check clears readiness and fails closed instead of returning a stale healthy status.

Each administrator-approved image definition must declare a fixed, challenge-specific health-check policy alongside its service port. The policy may specify a protocol (for example TCP connect or HTTP), expected service endpoint, expected response/status criteria, check interval, bounded retry count, and startup deadline. It is reviewed and pinned with the image definition. Neither the student nor the platform request may supply or override health-check commands, paths, expected results, or timeouts.

Before changing state to `RUNNING`, the runner must:

1. Confirm the runtime created the expected instance from the approved immutable image and that the container has entered its started state.
2. Confirm the configured service is listening on the declared internal port using a private health-check path subject to the same gateway-to-instance destination restrictions. The route for student traffic remains disabled during this probe.
3. Execute the definition's challenge-specific readiness probe and verify its expected result; a listening socket or running PID alone is insufficient.
4. Complete all checks within the configured startup deadline using bounded probes and retries. The runner records check outcome and timestamps without exposing sensitive output.
5. Atomically record `RUNNING` only after successful checks and then enable the gateway route. Access remains denied while any check is pending or failing.

If startup or any required readiness check fails or times out, the runner records `FAILED`, keeps/revokes gateway access, and stops/cleans the workload using the failure-recovery process. A failed health check must never be reported as `RUNNING`. Health check endpoints and diagnostics remain private to the runner and are not exposed through the student gateway. Runtime restarts must repeat readiness checks before restoring gateway access.

## 12. Existing implementation audit

The repository already has challenge attempts, status transitions for attempts, session authentication, `requireAuth`/`requireRole`, flag verification, scoring, and the disabled Phase 1 runtime foundation. The existing challenge attempt status (`ACTIVE`, `SOLVED`, `STOPPED`) describes learning/attempt progress, not container state.

`backend/src/lib/challenge-lifecycle.ts` retains a single runtime policy with `enabled: false`, 128 MB memory, 500 millicores, a 900-second maximum lifetime, no network access, and no privileged mode. It now models all eight lifecycle states and rejects invalid transitions. `STARTING` requires runner confirmation; `RUNNING` requires runner confirmation plus readiness evidence and remains blocked while the policy is disabled. Stop/expiry require access revocation, and `DESTROYED` requires confirmed resource removal.

The platform has separate `ChallengeRuntimeInstance`, `RuntimeOperation`, and `RuntimeOperationAttempt` persistence models. The runtime instance relates to the challenge attempt through its composite `(attemptId, userId, challengeId)` ownership key; attempt status remains separate from runtime status. The additive migration file has not been applied to a database.

A separate runner process now has its own entry point, configuration validation, internal HTTP API, HMAC authentication middleware, challenge-definition registry, operation manager, durable local record store, and tests. The runner binds to loopback in development; production startup requires HTTPS certificate/key files and a non-loopback bind address. It authenticates exact method/path/actor/idempotency/body signatures, checks a 60-second timestamp window, uses constant-time signature comparison, and persists request IDs to reject replay for 120 seconds. It does not use mTLS; HMAC request signing plus HTTPS is the implemented service boundary.

The runner persists instance and operation records in a validated JSON state file using serialized in-process updates and atomic replacement. It supports one process and local restart persistence only; it has no cross-process lock or shared database. The approved definition registry is empty. A Dockerode executor exists behind `VULNFORGE_RUNNER_DOCKER_ENABLED=false` by default, but the server refuses enablement with an empty registry. When enabled on a qualified Linux host, startup requires cgroup v2, seccomp, an enforcing loaded AppArmor profile, a default-deny seccomp profile, and a non-root runner; it connects only to the local Docker socket. No image is approved, no resource has been created, and current runtime operations remain unavailable. Runner startup and periodic reconciliation are implemented, but only mocked tests have run. The gateway is absent, `NetworkMode: "none"` blocks connectivity, and no student access is possible. The adapter's fixed HTTP health check runs shell/curl inside an approved image, so future definitions must include compatible tools and must be reviewed accordingly.

The platform runner client now signs service requests when all runner environment settings are configured, includes the platform runtime ID separately from `creationRequestId`, validates snapshots, bounds time/body sizes, and classifies ambiguous mutations as unknown. Platform settings are optional in development and required as a complete URL/key pair when any are set. Durable platform operation intents and idempotency/recovery primitives remain in the platform database; no background platform recovery worker is enabled.

Local runner setup and commands are documented in [`runner/README.md`](../runner/README.md).

Authenticated student runtime endpoints use the existing session and role middleware, but the platform policy is hard-disabled and requests receive a controlled `503`. No gateway access or runner call is issued. Existing challenge-attempt, flag-verification, scoring, authentication, and deployment behavior was not changed. Existing Docker Compose configuration runs only development PostgreSQL, backend, and frontend; Render deploys the Node backend but not a runner. The implementation plan and walkthrough state that no vulnerable challenge containers run. The additive migration has not been applied to production or deployment databases and did not alter existing records or tables. The new runtime foundation does not implement or verify Docker isolation.

## 13. Security risks and mitigations

| Risk | Required mitigation |
| --- | --- |
| Container escape or kernel compromise | Dedicated patched hosts; least privilege; seccomp/MAC; no privileged mode; consider sandboxed runtime or microVM; isolate runner from platform hosts. |
| SSRF or lateral movement from a vulnerable target | Per-instance network isolation; host/VPC default-deny egress; block metadata, host, database, runner, and internal ranges; test IPv4 and IPv6 paths. |
| Cross-student access | Opaque IDs; platform and runner owner checks; owner-bound gateway grants; private per-instance routing; no shared exposed target network. |
| Malicious image or mutable tag | Admin-only allowlist, immutable digest pinning, provenance/scanning/review, signed build pipeline, controlled registry. |
| Runner control-plane compromise | Private API/firewall policy, HTTPS, HMAC service signing, separate control and student gateway paths, audit, and rotate credentials. Multi-key rotation and mTLS remain future controls. |
| Resource exhaustion or denial of service | Hard CPU/memory/PID/storage/network limits, quotas, deadlines, concurrency limits, watchdog and cleanup alerts. |
| Stale or replayed operation | Signed request expiry, request IDs, idempotency storage, state-machine checks, bounded retries and reconciliation. |
| Leaked gateway credential | Short-lived single-use exchange, secure cookie or authorization channel, audience/owner binding, revocation, redaction, no URL tokens. |
| Cleanup failure leaves a target reachable | Revoke access first; independent expiry sweeper; retries, reconciliation, alerting, and confirmed removal before `DESTROYED`. |
| Platform/runner state divergence | Durable platform operation records/outbox, runner-owned state, idempotent operations, periodic reconciliation. |

These are design requirements, not evidence that the risks are mitigated in a running system. HMAC authentication, mocked executor behavior, host qualification decisions, and network report classification are unit-tested, but private production routing and TLS deployment are not verified. The current Docker Desktop WSL2 environment reports cgroup v1 and does not provide the required AppArmor evidence, so it does not meet the adapter's host preflight requirements. No Docker integration, host isolation, network enforcement, gateway authorization, or real cleanup test has run. These controls must be independently tested and security-reviewed before any vulnerable workload is enabled.

The backend now uses Zod 4.6.7, including Zod 4-compatible record schemas in the network verification harness. This supersedes the earlier note about a Zod 3 advisory and an unperformed major upgrade. The backend and frontend npm audits currently report zero vulnerabilities; rerun them against the release lockfiles before deployment.

## 14. Future implementation plan

1. Approve the threat model, dedicated Linux host/network boundary, gateway trust model, and runner ownership model.
2. Replace the single-process file store with a transactional, durable runner datastore and implement cross-process idempotency/locking, durable expiry scheduling, production-grade restart recovery/reconciliation, and operator alerting.
3. Implement and review the administrator-controlled image-definition approval/signing workflow; keep the registry empty until approved digests and health-check policies exist. Ensure images include the required non-root account and compatible fixed HTTP health-check tools.
4. Qualify a dedicated Linux host, install and review the enforcing AppArmor/seccomp profiles, and verify cgroup v2 and daemon policy. Do not add Docker access to the Express process.
5. Independently validate IPv4/IPv6 egress restrictions and implement the separately controlled gateway ingress path; do not replace `NetworkMode: "none"` with a bridge before those controls are proven.
6. Implement the restricted student gateway independently of the runner administration API and prove owner-bound access and immediate revocation.
7. Configure production network/private routing, TLS certificate validation, HMAC secret rotation, audit controls, quotas, and operator alerts.
8. Expand reconciliation and failure-injection tests; unit tests with controlled executors do not verify Docker isolation.
9. Validate host hardening, firewall rules, metadata denial, IPv4/IPv6 egress controls, cross-instance isolation, resource limits, and gateway ownership enforcement in a private test environment.
10. Perform an independent security review and operational readiness review. Keep runtime execution disabled until every gate passes.
11. Only after approval, publish a small set of reviewed, digest-pinned images and enable a controlled canary with monitoring and a tested emergency shutdown procedure.

## 15. Module 4.0 phase ledger and remaining work

The implementation history defines Phases 1–4 only. No later numbered phases are specified; the remaining work below is grouped by dependency rather than assigning an invented phase count.

| Phase | Implementation | Unit tests | Real integration | Status notes |
| --- | --- | --- | --- | --- |
| 1 — Platform runtime foundation | IMPLEMENTED | TESTED | Not applicable to container isolation | Persistent runtime/operation records and lifecycle exist; platform runtime policy remains hard-disabled. |
| 2 — Runner service boundary | IMPLEMENTED | TESTED | BLOCKED BY INFRASTRUCTURE | HMAC boundary, durable single-process file store, idempotency, and runner API exist. Production multi-process storage and deployed private routing do not. |
| 3 — Guarded Docker executor | IMPLEMENTED | TESTED | BLOCKED BY INFRASTRUCTURE | Executor policy and reconciliation are covered by mocks; there is no approved challenge definition and no real Docker run. |
| 4 — Host qualification and network verification | IMPLEMENTED | TESTED | BLOCKED BY INFRASTRUCTURE | Qualification and report logic are unit-tested; the explicit integration command has not run on a qualified dedicated Linux amd64 host. |

### Remaining implementation and operational workstreams

- **NOT IMPLEMENTED — Production runner datastore:** replace the single-process file store with transactional state and cross-process idempotency/locking before replicas or runtime enablement.
- **NOT IMPLEMENTED — Approved image workflow:** establish administrator review/provenance/signing and approve compatible, pinned challenge images. The registry must stay empty until that review exists.
- **NOT IMPLEMENTED — Student access gateway:** build a separate owner-authorized gateway and short-lived grant/revocation flow. The runner management API must remain private; the gateway must not expose raw container IPs or administration.
- **BLOCKED BY INFRASTRUCTURE — Effective ingress/egress enforcement:** select and configure the dedicated Linux host, host/cloud firewall and routing, IPv4/IPv6 default deny, metadata/host/platform/peer blocks, and only then run the gated test. `NetworkMode: none` and unit tests do not verify those controls.
- **NOT IMPLEMENTED — Platform recovery worker:** platform operations can persist unknown outcomes, but no background worker currently reconciles them against the runner.
- **NOT IMPLEMENTED — Durable audit operations:** events are safe structured process logs, not an append-only audit database. Configure protected central collection, retention, alerting, and failure monitoring.
- **BLOCKED BY INFRASTRUCTURE — Production operations:** private service routing, certificate deployment/rotation, quotas, monitoring, emergency shutdown, independent security review, real cleanup tests, and a canary require dedicated infrastructure and operator approval.

The only real host evidence available in this workspace is that the current Windows/WSL2 Docker environment reports cgroup v1 and lacks the required AppArmor evidence. It does not qualify. No vulnerable workload, Docker test container, student gateway, or production-ready isolation boundary has been deployed or verified.
