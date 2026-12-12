# Prepared recovery lane

The prepared-recovery job in [Conversations Verification](../workflows/conversations-verification.yml) runs one `prepared-recovery` subset against a compiled listener and a disposable PostgreSQL pair.

## Workflow commands

Actions supplies Node 22.24.0, npm 10.9.9, and Python 3.12.16. The setup command installs pnpm 10.12.1 and standalone TypeScript 5.8.3. After the build, staging prepares the toolchain, hash-locked wheels, and packed SDK. The stop step uses `always()`.

```bash
bash .github/ci/conversations-ci.sh assert-head
bash .github/ci/conversations-prepared-lane.sh identity
bash .github/ci/conversations-ci.sh setup-tools --tsc
bash .github/ci/conversations-ci.sh prepared-pull-runtime
pnpm install --frozen-lockfile
bash .github/ci/conversations-ci.sh run build-generate -- pnpm db:generate
bash .github/ci/conversations-ci.sh run build-compiled -- pnpm build
bash .github/ci/conversations-prepared-stage.sh
bash .github/ci/conversations-prepared-provision.sh up
bash .github/ci/conversations-prepared-lane.sh run
bash .github/ci/conversations-prepared-lane.sh check app
bash .github/ci/conversations-prepared-lane.sh check provider
bash .github/ci/conversations-prepared-provision.sh stop
```

## Runtime image pin

Preparation pulls `ubuntu@sha256:b7521181b30c566b297c6b60a0a59124213353c05552c67c76285ffef2866486` for linux/amd64 through the fixed private local Docker daemon, then verifies the resulting identity. An unavailable pull or an identity mismatch blocks the lane with exit 2 and records the original pull status. The fixture container starts with `--pull never`.

## PostgreSQL pin and stores

The lane pins `postgres@sha256:38fc304aa5b136f221507ef048367b45c83eb46f171b72bb944de128966a79d6` for PostgreSQL 16.16 with 512 MiB of shared memory. Provisioning migrates the synthetic `prepared_app` database and initializes `prepared_ledger` with the fixture ledger DDL. Before starting the fixture container, the launcher verifies the PostgreSQL container’s name, ownership label, running state, image, shared memory size, and sole published binding on `127.0.0.1`.

## Handover

Loopback DSNs are literal strings and share the one numeric port published by the running service. The child environment is cleared before the approved variables are set explicitly, so it holds only those variables. DSNs stay out of Docker argv and out of the Docker configuration, and the script reads them from the handover file. Handover is two lines written into a private ACL-gated file.

## Prepared container contract

- Process identity is uid/gid 65532, set with `--user 65532:65532`.
- POSIX ACLs grant the dedicated UID access to the sealed inputs and private relay socket.
- Five read-only binds cover `/repo`, `/tools`, `/bundle/teekirol-conversations.tgz`, `/relay`, and `/secrets`.
- `/repo` holds staged selected tracked and runtime inputs, staged without git metadata and without environment files, and the launcher seals it.
- The root filesystem is read-only, set with `--read-only`.
- `--network none` and `--ipc none` isolate the container’s network and IPC.
- The private PID namespace places the entry process at pid 1.
- `--cap-drop ALL` removes capabilities. `--security-opt no-new-privileges:true` prevents privilege gains.
- `/tmp` is a private 512 MiB tmpfs.
- The launcher bounds the run and targets its own labeled fixture container for cleanup.

## Relay and store checks

The private Unix relay provides the sole route to PostgreSQL. The container gets no Docker daemon socket, no host runtime directories, and no reporting paths. Outside the container the relay is a Unix path in that private directory and connects only to the configured `127.0.0.1` port. Inside the container that side exposes TCP on its own `127.0.0.1` at the same port. The inside database TCP port is verified closed before its relay starts. Both stores are checked through read-only Prisma identity queries.

## Child command

The confined launcher runs the subset once.

```bash
pnpm test:conversations --subset prepared-recovery
```

## SDK consumer

The launcher installs the packed SDK offline into a fresh project outside the staged repository and compares the installed `openapi/v1.yaml` bytes with the checkout. A pass requires 66/66 fixture assertions and the expected confinement and result markers.

## Exit statuses

- `0` is success.
- `1` records a failed assertion, including an SDK contract mismatch.
- `2` records a missing or invalid prerequisite, such as an unavailable image, slot, or relay.

The launcher records the SDK and subset statuses separately and identifies stages that were unrun.

## Independent readbacks and reporting

The app and provider checks run separate read-only `docker exec` / `psql` sessions against the two stores. Each reports the Docker transport, psql exit, and comparison outcome separately. The lane supplies a private `prepared-report` directory for `prepared-recovery-report.txt`, `prepared-recovery-digests.tsv`, and `prepared-recovery-verdict.txt`. Raw child logs stay private. Only allowlisted launcher records reach the manifest alongside the validated run identity and artifact digests.

## Evidence

- The earlier hosted Bubblewrap run stopped before the child probes. Its cause is undetermined.
- Local commit `0e623b37dfb993b206caeaeac936f8c59bfaa251` passed 66/66 locally with both independent checks at exit 0.
- Commit `e1ec383dfc68c06ee0f738f9609871da72e474f6` exercised the real pull and verification against the cached local daemon, plus simulated runs for an absent image, a refused pull, and an invalid identity, with no shared image deletion.

## Known limits

The Docker transport has local evidence. Native exact-head verification and full release acceptance remain open.
