# VulnForge Challenge Runner

The runner is a separate Node.js process with its own API entry point. It accepts only authenticated platform service requests, validates the request contract, stores opaque instance/operation records, and has an executor interface for future runtime work.

## Current safety status

Runtime execution is disabled by default, and the approved challenge-definition registry is empty. The runner refuses to start if Docker execution is explicitly enabled without an approved definition; current runtime operations cannot create containers and return an unavailable response. A Dockerode executor is present but has not been run against a real Engine. The Express platform process does not import Dockerode or access the Docker socket; Dockerode is used only by the separate runner entry point. When the runner executor is explicitly enabled on a qualified host, only the runner process accesses the local Docker socket; socket access is effectively host-administrative.

The adapter pins images by digest, never pulls images, and accepts only runner-controlled definitions. It hard-codes `NetworkMode: "none"`, publishes no ports, and applies the configured container limits and hardening policy. This intentionally provides no gateway ingress or outbound networking. No student access gateway exists, and Docker/network isolation has not been integration-tested.

The file-backed store is for a single development process only. It survives local process restarts but does not support multiple runner processes or replicas. Do not use it as the production runtime datastore.

## Module 4.0 implementation status

| Phase | Code | Unit tests | Real integration |
| --- | --- | --- | --- |
| 1 — Platform runtime foundation | IMPLEMENTED | TESTED | Not applicable to container isolation |
| 2 — Runner service boundary | IMPLEMENTED | TESTED | BLOCKED BY INFRASTRUCTURE |
| 3 — Guarded Docker executor | IMPLEMENTED | TESTED with mocks | BLOCKED BY INFRASTRUCTURE |
| 4 — Host qualification/network verification | IMPLEMENTED | TESTED | BLOCKED BY INFRASTRUCTURE |

No later numbered phases are defined in the architecture. A production runner datastore, approved-image workflow, student gateway, platform recovery worker, durable audit sink, host/cloud firewall policy, independent review, and canary remain NOT IMPLEMENTED or BLOCKED BY INFRASTRUCTURE as detailed in the architecture document.

## Requirements

- Node.js 22 or later.
- Install the existing backend dependencies with `npm --prefix backend install` if they are not already present.
- The runner uses no platform database credentials and does not connect to Prisma or PostgreSQL.

## Configuration

Create a strong random 32-byte service secret and keep it outside version control. For local development, set these values in the untracked project-root `.env` file:

```dotenv
VULNFORGE_RUNNER_HOST=127.0.0.1
VULNFORGE_RUNNER_PORT=4100
VULNFORGE_RUNNER_STATE_FILE=./.local/challenge-runner-state.json
VULNFORGE_RUNNER_SERVICE_KEY_ID=local-platform
VULNFORGE_RUNNER_SERVICE_SECRET=<canonical-base64-32-byte-secret>

VULNFORGE_CHALLENGE_RUNNER_URL=http://127.0.0.1:4100
VULNFORGE_CHALLENGE_RUNNER_KEY_ID=local-platform
VULNFORGE_CHALLENGE_RUNNER_SECRET=<same-canonical-base64-secret>
```

The platform and runner key IDs and secrets must match. Do not use an example or placeholder secret. Development binds only to loopback and permits HTTP only on loopback. In production, configure `VULNFORGE_RUNNER_TLS_CERT_FILE` and `VULNFORGE_RUNNER_TLS_KEY_FILE`, bind to a literal RFC1918 IPv4 or IPv6 unique-local address (DNS names, public IPs, loopback, and unspecified addresses are rejected), use an HTTPS platform runner URL, and restrict routing/firewall ingress to the platform service. HMAC request signing does not replace private networking, TLS, or secret rotation.

The runner validates configuration at startup and refuses to start without a valid service key. The state directory should be writable only by the runner account; the state file is created with owner-only permissions where supported.

Docker execution defaults to `false`. Its opt-in settings are `VULNFORGE_RUNNER_DOCKER_ENABLED`, `VULNFORGE_RUNNER_SECCOMP_PROFILE_FILE`, and `VULNFORGE_RUNNER_APPARMOR_PROFILE`. On explicit enablement, startup emits a structured `PASS`/`FAIL`/`UNKNOWN` host qualification report and fails closed unless all checks pass: native Linux (not Windows, Docker Desktop, or WSL), non-root runner, active cgroup v2 with CPU/memory/PID controllers, Docker-reported Linux Engine/API/security capability information, accessible Docker socket, valid default-deny seccomp profile, and the exact named AppArmor profile loaded in enforce mode. `UNKNOWN` is not a pass. Do not enable it as a way to test the adapter on an unqualified host.

The host qualification checks are unit-tested with injected host observations. They do not prove host security or Docker behavior. The current development host is Windows/WSL2 with Docker reporting cgroup v1 and no AppArmor evidence, so it is unqualified; no Docker container or network integration test has been run here.

## Explicit network-isolation integration check

The separate integration command is intentionally excluded from normal tests and requires both `VULNFORGE_NETWORK_ISOLATION_TEST=1` and `VULNFORGE_NETWORK_ISOLATION_DEDICATED_HOST=YES`. It also requires a qualified native Linux amd64 host, configured seccomp/AppArmor profiles, and the exact pinned Node probe image already present locally. The command never pulls an image. If any gate fails, it exits before creating a container.

Run only on a disposable, dedicated, approved test host:

```bash
export VULNFORGE_NETWORK_ISOLATION_TEST=1
export VULNFORGE_NETWORK_ISOLATION_DEDICATED_HOST=YES
export VULNFORGE_RUNNER_SECCOMP_PROFILE_FILE=/etc/vulnforge/seccomp.json
export VULNFORGE_RUNNER_APPARMOR_PROFILE=vulnforge-challenge
npm --prefix backend run test:network-isolation
```

The check creates one uniquely named and labelled, non-root, resource-limited test container with `NetworkMode: none`, no port bindings, no mounts, a read-only root, dropped capabilities, and the configured security profiles. It inspects the container before and after start, verifies loopback plus observed interfaces/addresses, and tests IPv4/IPv6 TCP and UDP DNS probes against fixed Cloudflare resolver addresses. Each outbound result is compared with the same host-side positive control: a blocked container probe is `PASS` only when the host probe succeeds; otherwise it is `INCONCLUSIVE`. A reachable container probe is always `FAIL`. If the create response is lost, the harness recovers only a container matching its unique name, run label, and pinned image, then re-inspects those attributes before removing it.

The integration result is not proof of complete isolation. It does not validate gateway ingress, host firewall/cloud policy, metadata protection, access to every platform/runner/host endpoint, lateral isolation between instances, DNS rebinding, or production readiness. It must not be used to justify enabling the runtime by itself. A passing run requires all four host-side baselines to succeed and all corresponding container probes to be blocked.

## Local development

Run each service in its own terminal:

```powershell
npm --prefix backend run runner:dev
npm --prefix backend run dev
npm --prefix frontend run dev
```

The runner listens on `127.0.0.1:4100` by default. `GET /healthz` reports process health and `GET /readyz` reports runner service readiness separately from runtime execution availability. Both probes are reachable only through the configured listener; do not publish them publicly.

The platform runtime policy is also hard-disabled, so setting the local URL and service key does not enable student runtime operations. The service-to-service API and Docker adapter policy can be exercised with mocks, but no vulnerable application is deployed or exposed.

## API and implementation notes

Management endpoints are under `/v1` and require HMAC-SHA-256 signatures bound to method, exact path, timestamp, request ID, signed actor subject, idempotency key, and exact body hash. Timestamps outside the 60-second window, malformed signatures, invalid credentials, and replayed request IDs are rejected. The platform retries unknown mutations only with the same logical idempotency key and body; each transport attempt has a separate request ID.

Challenge definitions are server-controlled and must pin an immutable image digest and resource policy. The shipped registry is empty. The API does not accept image names, commands, mounts, capabilities, networks, or other container configuration. The fixed HTTP health check runs shell/curl inside the image, so any future approved image must include compatible tools and must pass definition and image review.

The runner manager enforces lifecycle state and readiness evidence, including runtime-started, service-listening, and challenge-specific health-check success before `RUNNING`. Startup and periodic reconciliation are wired only when Docker execution is enabled; the file store remains single-process and is not production-ready. Unit tests verify control logic and qualification decisions only. The optional integration command is separate, gated, and has not run on the current host; no Docker isolation, host firewalling, or gateway access has been verified.

Runner lifecycle and state-transition events are emitted as newline-delimited structured JSON with a `security-audit` channel to process logs. They cover authenticated/rejected requests, operation outcomes, transitions, reconciliation, orphan cleanup, host qualification, and explicit network verification results. Actor user IDs, request bodies, signatures, keys, and Docker resource references are excluded. This stdout/stderr logging is not durable audit storage; protected central collection, retention, alerting, and production access controls still need deployment configuration.
