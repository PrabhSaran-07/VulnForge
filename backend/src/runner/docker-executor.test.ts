import assert from 'node:assert/strict';
import test from 'node:test';
import type Dockerode from 'dockerode';
import {
  createDockerContainerOptions,
  DockerRuntimeExecutor,
  type DockerContainerInspection,
  type DockerEngine,
  type DockerSecurityProfiles,
  validateDockerHost,
} from './docker-executor.js';
import { loadApprovedChallengeDefinitions, type ApprovedChallengeDefinition } from './definitions.js';
import { RunnerServiceError, type RunnerExecutorInstanceIdentity } from './runtime-service.js';

const imageDigest = `registry.invalid/lab@sha256:${'a'.repeat(64)}`;
const definition: ApprovedChallengeDefinition = {
  challengeId: '6a7ef62b-578d-4cba-9f17-8d8a19fdb323',
  imageDigest,
  containerUser: '65532:65532',
  servicePort: 8080,
  startupTimeoutMs: 1500,
  healthCheck: {
    protocol: 'HTTP',
    path: '/health',
    expectedStatus: 200,
    intervalMs: 100,
    maximumAttempts: 10,
  },
  maximumLifetimeSeconds: 900,
  memoryLimitMb: 128,
  cpuLimitMilli: 500,
  processLimit: 64,
  storageLimitMb: 64,
  writableTmpfs: [{ path: '/tmp/vulnforge', sizeMb: 16 }],
  networkPolicy: 'NONE',
  enabled: true,
};
const identity: RunnerExecutorInstanceIdentity = {
  instanceId: '308f815e-a502-4bc6-b814-5ae8f7116bea',
  platformInstanceId: '3ff1e3cc-9a9e-4abe-8ee8-0a3261787e3d',
  creationRequestId: '4a86ef7c-9a7f-4fa7-9e47-1b4c3a95b37d',
  ownerUserId: 'c0d7b4ee-b821-4a3f-9f8b-c38a9bb53f69',
  challengeId: definition.challengeId,
  attemptId: '8e3f20fd-1969-4bf1-91ad-198e7be2fb22',
  generation: 0,
};
const profiles: DockerSecurityProfiles = {
  seccompProfileFile: '/etc/vulnforge/seccomp.json',
  seccompProfileContents: JSON.stringify({
    defaultAction: 'SCMP_ACT_ERRNO',
    architectures: ['SCMP_ARCH_X86_64'],
    syscalls: [{ names: ['read'], action: 'SCMP_ACT_ALLOW' }],
  }),
  apparmorProfile: 'vulnforge-challenge',
  loadedApparmorProfiles: 'vulnforge-challenge (enforce)\n',
};

type FakeRecord = {
  id: string;
  name: string;
  inspection: DockerContainerInspection;
};

class FakeDockerEngine implements DockerEngine {
  readonly containers = new Map<string, FakeRecord>();
  createCalls = 0;
  nextId = 0;
  createResponseLost = false;
  healthStatus = 'healthy';
  exitOnStart = false;

  async info() {
    return {
      OSType: 'linux',
      CgroupVersion: '2',
      SecurityOptions: ['name=seccomp,profile=custom', 'name=apparmor'],
    };
  }

  async version() {
    return { Version: '29.0.0', ApiVersion: '1.52' };
  }

  getImage(name: string) {
    return {
      inspect: async () => ({
        RepoDigests: [name],
        Config: { Volumes: {} },
      }),
    };
  }

  getContainer(reference: string): ReturnType<DockerEngine['getContainer']> {
    const record = this.containers.get(reference)
      ?? [...this.containers.values()].find((candidate) => candidate.name === reference);
    return {
      inspect: async () => {
        if (!record) {
          throw { statusCode: 404 };
        }
        return structuredClone(record.inspection);
      },
      start: async () => {
        if (!record) {
          throw { statusCode: 404 };
        }
        record.inspection.State.Running = !this.exitOnStart;
        if (record.inspection.State.Health) {
          record.inspection.State.Health.Status = this.healthStatus;
          record.inspection.State.Health.Log = [{
            End: new Date().toISOString(),
          }];
        }
      },
      stop: async () => {
        if (!record) {
          throw { statusCode: 404 };
        }
        record.inspection.State.Running = false;
      },
      remove: async () => {
        if (!record) {
          throw { statusCode: 404 };
        }
        this.containers.delete(record.id);
        this.containers.delete(record.name);
      },
    };
  }

  async createContainer(options: Dockerode.ContainerCreateOptions): Promise<ReturnType<DockerEngine['getContainer']>> {
    this.createCalls += 1;
    const name = options.name ?? '';
    const id = (this.nextId += 1).toString(16).padStart(64, '0');
    const host = options.HostConfig ?? {};
    const labels = options.Labels ?? {};
    const record: FakeRecord = {
      id,
      name,
      inspection: {
        Id: id,
        Name: `/${name}`,
        Created: new Date().toISOString(),
        State: {
          Running: false,
          Health: {
            Status: 'starting',
            Log: [{ End: new Date().toISOString() }],
          },
        },
        Config: {
          Image: options.Image ?? '',
          User: options.User ?? '',
          ExposedPorts: options.ExposedPorts ?? {},
          Healthcheck: options.Healthcheck,
          Labels: labels,
          Volumes: {},
        },
        HostConfig: {
          AutoRemove: host.AutoRemove,
          Privileged: host.Privileged,
          CapAdd: host.CapAdd,
          CapDrop: host.CapDrop,
          SecurityOpt: host.SecurityOpt,
          ReadonlyRootfs: host.ReadonlyRootfs,
          NetworkMode: host.NetworkMode,
          PidsLimit: host.PidsLimit,
          Memory: host.Memory,
          MemorySwap: host.MemorySwap,
          NanoCpus: host.NanoCpus,
          PidMode: host.PidMode,
          IpcMode: host.IpcMode,
          Binds: host.Binds,
          Devices: host.Devices,
          DeviceRequests: host.DeviceRequests,
          PortBindings: host.PortBindings,
          PublishAllPorts: host.PublishAllPorts,
          RestartPolicy: host.RestartPolicy,
          Tmpfs: host.Tmpfs,
          LogConfig: host.LogConfig,
          ShmSize: host.ShmSize,
        },
        Mounts: Object.keys(host.Tmpfs ?? {}).map((Destination) => ({
          Type: 'tmpfs',
          Destination,
          RW: true,
        })),
        NetworkSettings: {
          Networks: { none: { IPAddress: '', GlobalIPv6Address: '' } },
          Ports: {},
        },
      },
    };
    this.containers.set(id, record);
    this.containers.set(name, record);
    if (this.createResponseLost) {
      this.createResponseLost = false;
      throw new Error('simulated lost create response');
    }
    return this.getContainer(id);
  }

  async listContainers() {
    return [...new Map([...this.containers.values()].map((record) => [record.id, record])).values()]
      .filter((record) => record.inspection.Config.Labels['com.vulnforge.runner.managed'] === 'true')
      .map((record) => ({ Id: record.id }));
  }
}

function createExecutor(engine = new FakeDockerEngine()): {
  engine: FakeDockerEngine;
  executor: DockerRuntimeExecutor;
} {
  return {
    engine,
    executor: new DockerRuntimeExecutor(engine, profiles, 10),
  };
}

test('host preflight rejects Windows, root, cgroup v1, and missing mandatory profiles', () => {
  const host = { platform: 'linux', uid: 1000 };
  const info = {
    OSType: 'linux',
    CgroupVersion: '2',
    SecurityOptions: ['name=seccomp', 'name=apparmor'],
  };
  assert.doesNotThrow(() => validateDockerHost(host, info, profiles));
  assert.throws(() => validateDockerHost({ ...host, platform: 'win32' }, info, profiles));
  assert.throws(() => validateDockerHost({ ...host, uid: 0 }, info, profiles));
  assert.throws(() => validateDockerHost(host, { ...info, CgroupVersion: '1' }, profiles));
  assert.throws(() => validateDockerHost(host, {
    ...info,
    SecurityOptions: ['name=seccomp'],
  }, profiles));
  assert.throws(() => validateDockerHost(host, info, {
    ...profiles,
    loadedApparmorProfiles: '',
  }));
  assert.throws(() => validateDockerHost(host, info, {
    ...profiles,
    seccompProfileContents: '{"defaultAction":"SCMP_ACT_ALLOW"}',
  }));
});

test('container options hard-code no-network isolation and deny host resources', () => {
  const options = createDockerContainerOptions(definition, identity, profiles);
  const host = options.HostConfig;

  assert.equal(options.Image, imageDigest);
  assert.equal(options.User, '65532:65532');
  assert.equal(options.Cmd, undefined);
  assert.equal(options.Entrypoint, undefined);
  assert.equal(host?.NetworkMode, 'none');
  assert.equal(host?.Privileged, false);
  assert.deepEqual(host?.CapDrop, ['ALL']);
  assert.equal(host?.ReadonlyRootfs, true);
  assert.equal(host?.PidsLimit, definition.processLimit);
  assert.equal(host?.Memory, definition.memoryLimitMb * 1024 * 1024);
  assert.equal(host?.NanoCpus, definition.cpuLimitMilli * 1_000_000);
  assert.equal(host?.Binds?.length, 0);
  assert.deepEqual(host?.PortBindings, {});
  assert.equal(options.Healthcheck?.Test?.[0], 'CMD-SHELL');
  assert.equal(host?.Tmpfs?.['/tmp/vulnforge'].includes('size=16m'), true);
});

test('Docker definitions reject mutable images, root users, writable disk, and non-isolated networks', () => {
  assert.throws(() => loadApprovedChallengeDefinitions([{
    ...definition,
    imageDigest: 'example/lab:latest',
  }]));
  assert.throws(() => loadApprovedChallengeDefinitions([{
    ...definition,
    containerUser: '0:0',
  }]));
  assert.throws(() => loadApprovedChallengeDefinitions([{
    ...definition,
    writableTmpfs: [{ path: '/tmp/vulnforge', sizeMb: 65 }],
  }]));
  assert.throws(() => loadApprovedChallengeDefinitions([{
    ...definition,
    networkPolicy: 'BRIDGE',
  }]));
  assert.throws(() => loadApprovedChallengeDefinitions([{
    ...definition,
    command: ['sh'],
  }]));
});

test('create is deterministic and recovers a container after a lost Docker response', async () => {
  const engine = new FakeDockerEngine();
  engine.createResponseLost = true;
  const { executor } = createExecutor(engine);
  const signal = new AbortController().signal;
  const created = await executor.create(definition, identity, 'logical-create-key', signal);
  const replay = await executor.create(definition, identity, 'logical-create-key', signal);

  assert.equal(created.resourceReference, replay.resourceReference);
  assert.equal(engine.createCalls, 1);
});

test('start waits for health readiness and lifecycle methods confirm removal', async () => {
  const { executor } = createExecutor();
  const signal = new AbortController().signal;
  const created = await executor.create(definition, identity, 'create-key', signal);
  const readiness = await executor.start(
    definition,
    identity,
    created.resourceReference,
    'start-key',
    signal,
  );
  assert.equal(readiness.runtimeStarted, true);
  assert.equal(readiness.serviceListening, true);
  assert.equal(readiness.challengeHealthCheckPassed, true);

  const stopped = await executor.stop(
    definition,
    identity,
    created.resourceReference,
    'stop-key',
    signal,
  );
  assert.equal(stopped.stopped, true);
  const destroyed = await executor.destroy(
    definition,
    identity,
    created.resourceReference,
    'destroy-key',
    signal,
  );
  assert.equal(destroyed.removed, true);
  const missing = await executor.destroy(
    definition,
    identity,
    created.resourceReference,
    'retry-destroy',
    signal,
  );
  assert.equal(missing.removed, true);
});

test('unhealthy and exited startup attempts are removed and never reported ready', async () => {
  const unhealthyEngine = new FakeDockerEngine();
  unhealthyEngine.healthStatus = 'unhealthy';
  const unhealthy = createExecutor(unhealthyEngine);
  const unhealthyResource = await unhealthy.executor.create(
    definition,
    identity,
    'create-unhealthy',
    new AbortController().signal,
  );
  await assert.rejects(
    unhealthy.executor.start(
      definition,
      identity,
      unhealthyResource.resourceReference,
      'start-unhealthy',
      new AbortController().signal,
    ),
    (error: unknown) => error instanceof RunnerServiceError && error.code === 'OPERATION_FAILED',
  );
  assert.equal(unhealthyEngine.containers.size, 0);

  const exitedEngine = new FakeDockerEngine();
  exitedEngine.exitOnStart = true;
  const exited = createExecutor(exitedEngine);
  const exitedResource = await exited.executor.create(
    definition,
    identity,
    'create-exited',
    new AbortController().signal,
  );
  await assert.rejects(
    exited.executor.start(
      definition,
      identity,
      exitedResource.resourceReference,
      'start-exited',
      new AbortController().signal,
    ),
    (error: unknown) => error instanceof RunnerServiceError && error.code === 'OPERATION_FAILED',
  );
  assert.equal(exitedEngine.containers.size, 0);
});

test('container lifecycle and cleanup reject a resource whose labels no longer match the instance', async () => {
  const { engine, executor } = createExecutor();
  const created = await executor.create(definition, identity, 'create-key', new AbortController().signal);
  const record = engine.containers.get(created.resourceReference);
  assert.ok(record);
  record.inspection.Config.Labels['com.vulnforge.runner.owner-id'] = '8d426107-323d-4fdc-8a13-8c0609a0905c';

  await assert.rejects(
    executor.destroy(
      definition,
      identity,
      created.resourceReference,
      'destroy-key',
      new AbortController().signal,
    ),
    (error: unknown) => error instanceof RunnerServiceError && error.code === 'CONFLICT',
  );
  await assert.rejects(
    executor.removeManagedResource(created.resourceReference, identity),
    (error: unknown) => error instanceof RunnerServiceError && error.code === 'CONFLICT',
  );
  assert.equal(engine.containers.has(created.resourceReference), true);
});

test('managed container listing omits runner-private details from the public snapshot contract', async () => {
  const { engine, executor } = createExecutor();
  await executor.create(definition, identity, 'create-key', new AbortController().signal);
  const resources = await executor.listManagedResources();

  assert.equal(resources.length, 1);
  assert.equal(resources[0].labels.platformInstanceId, identity.platformInstanceId);
  assert.equal(resources[0].running, false);
});
