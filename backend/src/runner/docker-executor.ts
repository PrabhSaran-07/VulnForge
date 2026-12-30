import { readFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import Dockerode from 'dockerode';
import type { ApprovedChallengeDefinition } from './definitions.js';
import {
  createSystemHostQualificationProbe,
  isDefaultDenySeccompProfile,
  qualifyRunnerHost,
} from './host-qualification.js';
import { runnerAuditRecord } from './audit.js';
import {
  RunnerServiceError,
  type ManagedRunnerResource,
  type ReadinessEvidence,
  type RunnerExecutorInstanceIdentity,
  type RunnerRuntimeExecutor,
} from './runtime-service.js';

const managedLabel = 'com.vulnforge.runner.managed';
const runnerInstanceLabel = 'com.vulnforge.runner.instance-id';
const platformInstanceLabel = 'com.vulnforge.platform.instance-id';
const creationRequestLabel = 'com.vulnforge.runner.creation-request-id';
const ownerLabel = 'com.vulnforge.runner.owner-id';
const challengeLabel = 'com.vulnforge.challenge.id';
const attemptLabel = 'com.vulnforge.challenge.attempt-id';
const generationLabel = 'com.vulnforge.runner.generation';
const megabyte = 1024 * 1024;
const nanosecond = 1_000_000;

export type DockerEngine = {
  info(): Promise<DockerHostInfo>;
  version(): Promise<{ Version?: string; ApiVersion?: string }>;
  getImage(name: string): {
    inspect(): Promise<DockerImageInspection>;
  };
  getContainer(id: string): DockerContainer;
  createContainer(options: Dockerode.ContainerCreateOptions): Promise<DockerContainer>;
  listContainers(options: Dockerode.ContainerListOptions): Promise<DockerContainerSummary[]>;
};

type DockerImageInspection = {
  RepoDigests: string[];
  Config: { Volumes?: Record<string, unknown> };
};

export type DockerContainerInspection = {
  Id: string;
  Name: string;
  Created: string;
  State: {
    Running: boolean;
    Health?: {
      Status: string;
      Log?: Array<{ End: string }>;
    };
  };
  Config: {
    Image: string;
    User: string;
    ExposedPorts: Record<string, unknown>;
    Healthcheck?: { Test?: string[]; Interval?: number; Timeout?: number; Retries?: number };
    Labels: Record<string, string>;
    Volumes?: Record<string, unknown>;
  };
  HostConfig: {
    Privileged?: boolean;
    AutoRemove?: boolean;
    CapAdd?: unknown[];
    CapDrop?: unknown[];
    SecurityOpt?: unknown[];
    ReadonlyRootfs?: boolean;
    NetworkMode?: string;
    PidsLimit?: number;
    Memory?: number;
    MemorySwap?: number;
    NanoCpus?: number;
    PidMode?: string;
    IpcMode?: string;
    Binds?: unknown[];
    Devices?: unknown[];
    DeviceRequests?: unknown[];
    PortBindings?: Record<string, unknown> | null;
    PublishAllPorts?: boolean;
    RestartPolicy?: { Name?: string };
    Tmpfs?: Record<string, string>;
    LogConfig?: { Type?: string; Config?: Record<string, string> };
    ShmSize?: number;
  };
  Mounts: Array<{ Type: string; Destination?: string; RW?: boolean }>;
  NetworkSettings: {
    Networks: Record<string, {
      IPAddress?: string;
      GlobalIPv6Address?: string;
      Gateway?: string;
      IPv6Gateway?: string;
    }>;
    Ports: Record<string, unknown>;
  };
};

type DockerContainer = {
  inspect(options?: Dockerode.ContainerInspectOptions): Promise<DockerContainerInspection>;
  start(options?: Dockerode.ContainerStartOptions): Promise<unknown>;
  stop(options?: Dockerode.ContainerStopOptions): Promise<unknown>;
  remove(options?: Dockerode.ContainerRemoveOptions): Promise<unknown>;
};

type DockerContainerSummary = { Id: string };

export type DockerHostInfo = {
  OSType?: string;
  CgroupVersion?: string;
  SecurityOptions?: string[];
};

export type DockerSecurityProfiles = {
  seccompProfileFile: string;
  seccompProfileContents: string;
  apparmorProfile: string;
  loadedApparmorProfiles: string;
};

export type DockerHostCheck = {
  platform: string;
  uid: number | null;
};

export function validateDockerHost(
  host: DockerHostCheck,
  info: DockerHostInfo,
  profiles: DockerSecurityProfiles,
): void {
  if (host.platform !== 'linux' || host.uid === null || host.uid === 0) {
    throw new Error('Docker execution requires a non-root runner on a Linux host.');
  }
  if (info.OSType !== 'linux' || info.CgroupVersion !== '2') {
    throw new Error('Docker execution requires a Linux Engine with cgroup v2.');
  }
  const securityOptions = info.SecurityOptions ?? [];
  if (!securityOptions.some((option) => option.toLowerCase().includes('seccomp'))
    || !securityOptions.some((option) => option.toLowerCase().includes('apparmor'))) {
    throw new Error('Docker Engine must report seccomp and AppArmor support.');
  }
  if (!isDefaultDenySeccompProfile(profiles.seccompProfileContents)) {
    throw new Error('The configured seccomp profile is invalid or does not default-deny syscalls.');
  }
  const loadedProfile = profiles.loadedApparmorProfiles
    .split(/\r?\n/)
    .some((line) => line.trim() === `${profiles.apparmorProfile} (enforce)`);
  if (!loadedProfile) {
    throw new Error('The configured AppArmor profile is not loaded on the Docker host.');
  }
}

export type DockerExecutorConfiguration = {
  seccompProfileFile: string;
  apparmorProfile: string;
  healthPollIntervalMs?: number;
};

export function createDockerContainerOptions(
  definition: ApprovedChallengeDefinition,
  instance: RunnerExecutorInstanceIdentity,
  profiles: Pick<DockerSecurityProfiles, 'seccompProfileFile' | 'apparmorProfile'>,
): Dockerode.ContainerCreateOptions {
  const labels = {
    [managedLabel]: 'true',
    [runnerInstanceLabel]: instance.instanceId,
    [platformInstanceLabel]: instance.platformInstanceId,
    [creationRequestLabel]: instance.creationRequestId,
    [ownerLabel]: instance.ownerUserId,
    [challengeLabel]: instance.challengeId,
    [attemptLabel]: instance.attemptId,
    [generationLabel]: String(instance.generation),
  };

  return {
    name: containerName(instance.instanceId, instance.generation),
    Image: definition.imageDigest,
    User: definition.containerUser,
    Labels: labels,
    ExposedPorts: { [`${definition.servicePort}/tcp`]: {} },
    Healthcheck: {
      Test: ['CMD-SHELL', healthCommandFor(definition)],
      Interval: definition.healthCheck.intervalMs * nanosecond,
      Timeout: 2_000 * nanosecond,
      Retries: definition.healthCheck.maximumAttempts,
      StartPeriod: 0,
    },
    StopTimeout: 5,
    HostConfig: {
      AutoRemove: false,
      Binds: [],
      CapAdd: [],
      CapDrop: ['ALL'],
      Devices: [],
      DeviceRequests: [],
      IpcMode: 'private',
      LogConfig: {
        Type: 'local',
        Config: { 'max-size': '10m', 'max-file': '2' },
      },
      Memory: definition.memoryLimitMb * megabyte,
      MemorySwap: definition.memoryLimitMb * megabyte,
      NanoCpus: definition.cpuLimitMilli * 1_000_000,
      NetworkMode: 'none',
      OomKillDisable: false,
      PidsLimit: definition.processLimit,
      PortBindings: {},
      Privileged: false,
      PublishAllPorts: false,
      ReadonlyRootfs: true,
      RestartPolicy: { Name: 'no' },
      SecurityOpt: [
        'no-new-privileges:true',
        `seccomp=${profiles.seccompProfileFile}`,
        `apparmor=${profiles.apparmorProfile}`,
      ],
      ShmSize: 16 * megabyte,
      Tmpfs: tmpfsOptionsFor(definition),
    },
  };
}

function healthCommandFor(definition: ApprovedChallengeDefinition): string {
  const url = `http://127.0.0.1:${definition.servicePort}${definition.healthCheck.path}`;
  return `test "$(curl --connect-timeout 2 --max-time 2 --silent --output /dev/null --write-out '%{http_code}' '${url}')" = '${definition.healthCheck.expectedStatus}'`;
}

function tmpfsOptionsFor(definition: ApprovedChallengeDefinition): Record<string, string> {
  const [uid, gid] = definition.containerUser.split(':');
  return Object.fromEntries(definition.writableTmpfs.map(({ path, sizeMb }) => [
    path,
    `rw,noexec,nosuid,nodev,size=${sizeMb}m,uid=${uid},gid=${gid}`,
  ]));
}

function containerName(instanceId: string, generation: number): string {
  return `vulnforge-${instanceId}-g${generation}`;
}

function isNotFound(error: unknown): boolean {
  return typeof error === 'object'
    && error !== null
    && 'statusCode' in error
    && error.statusCode === 404;
}

function isAlreadyStarted(error: unknown): boolean {
  return typeof error === 'object'
    && error !== null
    && 'statusCode' in error
    && error.statusCode === 304;
}

function validDockerId(value: string): boolean {
  return /^[a-f0-9]{64}$/.test(value);
}

function emptyBindings(value: Record<string, unknown> | null | undefined): boolean {
  return value == null || (
    typeof value === 'object'
    && Object.values(value).every((bindings) => (
      bindings == null || (Array.isArray(bindings) && bindings.length === 0)
    ))
  );
}

function labelsFor(instance: RunnerExecutorInstanceIdentity): Record<string, string> {
  return {
    [managedLabel]: 'true',
    [runnerInstanceLabel]: instance.instanceId,
    [platformInstanceLabel]: instance.platformInstanceId,
    [creationRequestLabel]: instance.creationRequestId,
    [ownerLabel]: instance.ownerUserId,
    [challengeLabel]: instance.challengeId,
    [attemptLabel]: instance.attemptId,
    [generationLabel]: String(instance.generation),
  };
}

function assertContainerIdentity(
  container: DockerContainerInspection,
  expected: RunnerExecutorInstanceIdentity,
): void {
  const expectedLabels = labelsFor(expected);
  const actualLabels = container.Config.Labels ?? {};
  const expectedName = containerName(expected.instanceId, expected.generation);
  if (Object.keys(actualLabels).length !== Object.keys(expectedLabels).length
    || Object.entries(expectedLabels).some(([label, value]) => actualLabels[label] !== value)
    || container.Name.replace(/^\/+/, '') !== expectedName) {
    throw new RunnerServiceError('CONFLICT');
  }
}

function assertContainerHardening(
  container: DockerContainerInspection,
  definition: ApprovedChallengeDefinition,
  profiles: Pick<DockerSecurityProfiles, 'seccompProfileFile' | 'apparmorProfile'>,
  expectedIdentity: RunnerExecutorInstanceIdentity,
): void {
  const host = container.HostConfig;
  const securityOptions = Array.isArray(host.SecurityOpt) ? host.SecurityOpt : [];
  const capabilities = Array.isArray(host.CapDrop) ? host.CapDrop : [];
  const networkNames = Object.keys(container.NetworkSettings.Networks ?? {});
  const ports = container.NetworkSettings.Ports ?? {};
  const networkAddresses = Object.values(container.NetworkSettings.Networks ?? {});
  const configuredTmpfs = host.Tmpfs ?? {};
  const expectedTmpfs = tmpfsOptionsFor(definition);
  const tmpfsIsBounded = Object.keys(configuredTmpfs).length === Object.keys(expectedTmpfs).length
    && Object.entries(expectedTmpfs).every(([path, expected]) => {
      const actualOptions = new Set((configuredTmpfs[path] ?? '').split(','));
      return expected.split(',').every((option) => actualOptions.has(option));
    });
  const mountsAreTmpfs = container.Mounts.every((mount) => (
    mount.Type === 'tmpfs'
    && mount.RW === true
    && Boolean(mount.Destination && definition.writableTmpfs.some(({ path }) => path === mount.Destination))
  ));
  assertContainerIdentity(container, expectedIdentity);
  const requiredSecurityOptions = [
    'no-new-privileges:true',
    `seccomp=${profiles.seccompProfileFile}`,
    `apparmor=${profiles.apparmorProfile}`,
  ];
  const exposedPorts = Object.keys(container.Config.ExposedPorts ?? {});
  if (!validDockerId(container.Id)
    || container.Config.Image !== definition.imageDigest
    || container.Config.User !== definition.containerUser
    || exposedPorts.length !== 1
    || exposedPorts[0] !== `${definition.servicePort}/tcp`
    || container.Config.Healthcheck?.Test?.[0] !== 'CMD-SHELL'
    || container.Config.Healthcheck?.Test?.[1] !== healthCommandFor(definition)
    || container.Config.Healthcheck?.Interval !== definition.healthCheck.intervalMs * nanosecond
    || container.Config.Healthcheck?.Timeout !== 2_000 * nanosecond
    || container.Config.Healthcheck?.Retries !== definition.healthCheck.maximumAttempts
    || host.Privileged !== false
    || host.AutoRemove !== false
    || (host.CapAdd?.length ?? 0) !== 0
    || !capabilities.includes('ALL')
    || securityOptions.length !== requiredSecurityOptions.length
    || requiredSecurityOptions.some((option) => !securityOptions.includes(option))
    || host.ReadonlyRootfs !== true
    || host.NetworkMode !== 'none'
    || host.PidsLimit !== definition.processLimit
    || host.Memory !== definition.memoryLimitMb * megabyte
    || host.MemorySwap !== definition.memoryLimitMb * megabyte
    || host.NanoCpus !== definition.cpuLimitMilli * 1_000_000
    || (host.PidMode !== undefined && host.PidMode !== '' && host.PidMode !== 'private')
    || host.IpcMode !== 'private'
    || (host.Binds?.length ?? 0) !== 0
    || (host.Devices?.length ?? 0) !== 0
    || (host.DeviceRequests?.length ?? 0) !== 0
    || host.PublishAllPorts !== false
    || host.RestartPolicy?.Name !== 'no'
    || host.LogConfig?.Type !== 'local'
    || host.LogConfig?.Config?.['max-size'] !== '10m'
    || host.LogConfig?.Config?.['max-file'] !== '2'
    || host.ShmSize !== 16 * megabyte
    || !emptyBindings(host.PortBindings)
    || Object.values(ports).some((bindings) => Array.isArray(bindings) && bindings.length > 0)
    || networkNames.some((network) => network !== 'none')
    || networkAddresses.some((network) => Boolean(
      network.IPAddress || network.GlobalIPv6Address || network.Gateway || network.IPv6Gateway,
    ))
    || !tmpfsIsBounded
    || container.Mounts.length !== Object.keys(expectedTmpfs).length
    || !mountsAreTmpfs
    || container.Config.Volumes && Object.keys(container.Config.Volumes).length > 0) {
    throw new RunnerServiceError('EXECUTOR_UNAVAILABLE');
  }
}

function readinessFromContainer(
  container: DockerContainerInspection,
): ReadinessEvidence {
  const running = container.State.Running;
  const health = container.State.Health;
  const passed = running && health?.Status === 'healthy';
  const log = health?.Log?.at(-1);
  const checkedAt = log ? new Date(log.End) : new Date(0);
  return {
    runtimeStarted: running,
    serviceListening: passed,
    challengeHealthCheckPassed: passed,
    checkedAt,
  };
}

export class DockerRuntimeExecutor implements RunnerRuntimeExecutor {
  constructor(
    private readonly engine: DockerEngine,
    private readonly profiles: Pick<DockerSecurityProfiles, 'seccompProfileFile' | 'apparmorProfile'>,
    private readonly healthPollIntervalMs = 250,
  ) {}

  async create(
    definition: ApprovedChallengeDefinition,
    instance: RunnerExecutorInstanceIdentity,
    _idempotencyKey: string,
    signal: AbortSignal,
  ): Promise<{ resourceReference: string }> {
    await this.verifyPinnedImage(definition, signal);
    const name = containerName(instance.instanceId, instance.generation);
    const previous = await this.inspectByName(name, signal);
    if (previous) {
      assertContainerHardening(previous, definition, this.profiles, instance);
      return { resourceReference: previous.Id };
    }

    try {
      await this.engine.createContainer({
        ...createDockerContainerOptions(definition, instance, this.profiles),
        abortSignal: signal,
      });
    } catch (error) {
      const recovered = await this.inspectByName(name, signal);
      if (recovered) {
        assertContainerHardening(recovered, definition, this.profiles, instance);
        return { resourceReference: recovered.Id };
      }
      if (signal.aborted || isAlreadyStarted(error)) {
        throw new RunnerServiceError('OPERATION_UNKNOWN', true);
      }
      throw new RunnerServiceError('OPERATION_UNKNOWN', true);
    }

    const created = await this.inspectByName(name, signal);
    if (!created) {
      throw new RunnerServiceError('OPERATION_UNKNOWN', true);
    }
    try {
      assertContainerHardening(created, definition, this.profiles, instance);
    } catch (error) {
      await this.removeManagedResource(created.Id, instance);
      throw error;
    }
    return { resourceReference: created.Id };
  }

  async start(
    definition: ApprovedChallengeDefinition,
    instance: RunnerExecutorInstanceIdentity,
    resourceReference: string,
    _idempotencyKey: string,
    signal: AbortSignal,
  ): Promise<ReadinessEvidence> {
    const container = this.engine.getContainer(resourceReference);
    let inspected = await container.inspect({ abortSignal: signal });
    assertContainerHardening(inspected, definition, this.profiles, instance);
    if (!inspected.State.Running) {
      try {
        await container.start({ abortSignal: signal });
      } catch (error) {
        if (!isAlreadyStarted(error)) {
          throw new RunnerServiceError('OPERATION_UNKNOWN', true);
        }
      }
    }

    const deadline = Date.now() + definition.startupTimeoutMs;
    while (Date.now() <= deadline) {
      if (signal.aborted) {
        throw new RunnerServiceError('OPERATION_UNKNOWN', true);
      }
      inspected = await container.inspect({ abortSignal: signal });
      if (!inspected.State.Running) {
        await this.removeManagedResource(resourceReference, instance);
        throw new RunnerServiceError('OPERATION_FAILED');
      }
      const readiness = readinessFromContainer(inspected);
      if (readiness.serviceListening
        && readiness.challengeHealthCheckPassed
        && Date.now() - readiness.checkedAt.getTime() <= definition.healthCheck.intervalMs * 2) {
        return readiness;
      }
      await sleep(this.healthPollIntervalMs, undefined, { signal });
    }
    await this.removeManagedResource(resourceReference, instance);
    throw new RunnerServiceError('OPERATION_FAILED');
  }

  async getStatus(
    definition: ApprovedChallengeDefinition,
    instance: RunnerExecutorInstanceIdentity,
    resourceReference: string,
    signal: AbortSignal,
  ): Promise<{ runtimeRunning: boolean; readiness: ReadinessEvidence | null }> {
    const container = await this.engine.getContainer(resourceReference).inspect({ abortSignal: signal });
    assertContainerHardening(container, definition, this.profiles, instance);
    return {
      runtimeRunning: container.State.Running,
      readiness: container.State.Health ? readinessFromContainer(container) : null,
    };
  }

  async stop(
    definition: ApprovedChallengeDefinition,
    instance: RunnerExecutorInstanceIdentity,
    resourceReference: string,
    _idempotencyKey: string,
    signal: AbortSignal,
  ): Promise<{ stopped: boolean }> {
    const container = await this.inspectByReference(resourceReference, signal);
    if (!container) {
      return { stopped: true };
    }
    assertContainerHardening(container, definition, this.profiles, instance);
    if (container.State.Running) {
      try {
        await this.engine.getContainer(resourceReference).stop({ t: 5, abortSignal: signal });
      } catch (error) {
        if (!isNotFound(error)) {
          throw new RunnerServiceError('OPERATION_UNKNOWN', true);
        }
      }
    }
    const after = await this.inspectByReference(resourceReference, signal);
    return { stopped: !after || !after.State.Running };
  }

  async reset(
    definition: ApprovedChallengeDefinition,
    instance: RunnerExecutorInstanceIdentity,
    resourceReference: string,
    idempotencyKey: string,
    signal: AbortSignal,
  ): Promise<{ resourceReference: string; previousResourceRemoved: boolean; readiness: ReadinessEvidence }> {
    const removed = await this.destroy(definition, instance, resourceReference, idempotencyKey, signal);
    if (!removed.removed) {
      throw new RunnerServiceError('OPERATION_UNKNOWN', true);
    }
    const nextInstance = { ...instance, generation: instance.generation + 1 };
    const created = await this.create(definition, nextInstance, idempotencyKey, signal);
    const readiness = await this.start(
      definition,
      nextInstance,
      created.resourceReference,
      idempotencyKey,
      signal,
    );
    return {
      resourceReference: created.resourceReference,
      previousResourceRemoved: true,
      readiness,
    };
  }

  async destroy(
    definition: ApprovedChallengeDefinition,
    instance: RunnerExecutorInstanceIdentity,
    resourceReference: string,
    _idempotencyKey: string,
    signal: AbortSignal,
  ): Promise<{ removed: boolean }> {
    const container = await this.inspectByReference(resourceReference, signal);
    if (!container) {
      return { removed: true };
    }
    assertContainerHardening(container, definition, this.profiles, instance);
    if (container.State.Running) {
      try {
        await this.engine.getContainer(resourceReference).stop({ t: 5, abortSignal: signal });
      } catch (error) {
        if (!isNotFound(error)) {
          throw new RunnerServiceError('OPERATION_UNKNOWN', true);
        }
      }
    }
    try {
      await this.engine.getContainer(resourceReference).remove({ force: true, v: false });
    } catch (error) {
      if (!isNotFound(error)) {
        throw new RunnerServiceError('OPERATION_UNKNOWN', true);
      }
    }
    return { removed: !(await this.inspectByReference(resourceReference, signal)) };
  }

  async listManagedResources(signal?: AbortSignal): Promise<ManagedRunnerResource[]> {
    const containers = await this.engine.listContainers({
      all: true,
      filters: { label: [`${managedLabel}=true`] },
      ...(signal ? { abortSignal: signal } : {}),
    });
    const resources: ManagedRunnerResource[] = [];
    for (const entry of containers) {
      const inspected = await this.engine.getContainer(entry.Id).inspect({
        ...(signal ? { abortSignal: signal } : {}),
      });
      if (inspected.Config.Labels[managedLabel] !== 'true') {
        continue;
      }
      const labels = inspected.Config.Labels;
      const generationText = labels[generationLabel] ?? '';
      resources.push({
        resourceReference: inspected.Id,
        labels: {
          runnerInstanceId: labels[runnerInstanceLabel] ?? null,
          platformInstanceId: labels[platformInstanceLabel] ?? null,
          creationRequestId: labels[creationRequestLabel] ?? null,
          ownerUserId: labels[ownerLabel] ?? null,
          challengeId: labels[challengeLabel] ?? null,
          attemptId: labels[attemptLabel] ?? null,
          generation: /^\d+$/.test(generationText) ? Number(generationText) : null,
        },
        createdAt: new Date(inspected.Created),
        running: inspected.State.Running,
      });
    }
    return resources;
  }

  async removeManagedResource(
    resourceReference: string,
    instance: RunnerExecutorInstanceIdentity,
  ): Promise<void> {
    try {
      const container = await this.inspectByReference(resourceReference);
      if (!container) {
        return;
      }
      assertContainerIdentity(container, instance);
      if (container.State.Running) {
        await this.engine.getContainer(resourceReference).stop({ t: 5 });
      }
      await this.engine.getContainer(resourceReference).remove({ force: true, v: false });
      if (await this.inspectByReference(resourceReference)) {
        throw new RunnerServiceError('OPERATION_UNKNOWN', true);
      }
    } catch (error) {
      runnerAuditRecord('runtime.cleanup_failed', {
        instanceId: instance.instanceId,
        generation: instance.generation,
        failureCode: error instanceof RunnerServiceError ? error.code : 'EXECUTOR_FAILURE',
      });
      throw error;
    }
  }

  private async verifyPinnedImage(
    definition: ApprovedChallengeDefinition,
    signal: AbortSignal,
  ): Promise<void> {
    try {
      if (signal.aborted) {
        throw new RunnerServiceError('OPERATION_UNKNOWN', true);
      }
      const image = await this.engine.getImage(definition.imageDigest).inspect();
      if (!image.RepoDigests.includes(definition.imageDigest)
        || Object.keys(image.Config.Volumes ?? {}).length > 0) {
        throw new RunnerServiceError('DEFINITION_UNAVAILABLE');
      }
    } catch (error) {
      if (error instanceof RunnerServiceError) {
        throw error;
      }
      if (isNotFound(error)) {
        throw new RunnerServiceError('DEFINITION_UNAVAILABLE');
      }
      throw new RunnerServiceError('EXECUTOR_UNAVAILABLE');
    }
  }

  private async inspectByName(
    name: string,
    signal?: AbortSignal,
  ): Promise<DockerContainerInspection | null> {
    try {
      return await this.engine.getContainer(name).inspect(signal ? { abortSignal: signal } : {});
    } catch (error) {
      if (isNotFound(error)) {
        return null;
      }
      throw new RunnerServiceError('OPERATION_UNKNOWN', true);
    }
  }

  private async inspectByReference(
    resourceReference: string,
    signal?: AbortSignal,
  ): Promise<DockerContainerInspection | null> {
    if (!validDockerId(resourceReference)) {
      throw new RunnerServiceError('CONFLICT');
    }
    try {
      return await this.engine.getContainer(resourceReference).inspect(signal ? { abortSignal: signal } : {});
    } catch (error) {
      if (isNotFound(error)) {
        return null;
      }
      throw new RunnerServiceError('OPERATION_UNKNOWN', true);
    }
  }
}

export async function connectDockerRuntimeExecutor(
  configuration: DockerExecutorConfiguration,
): Promise<DockerRuntimeExecutor> {
  const profileFile = configuration.seccompProfileFile;
  if (!profileFile.startsWith('/')) {
    throw new Error('The seccomp profile path must be an absolute Linux path.');
  }
  const engine: DockerEngine = new Dockerode({
    socketPath: '/var/run/docker.sock',
    timeout: 5000,
  });
  const qualification = await qualifyRunnerHost(
    {
      seccompProfileFile: profileFile,
      apparmorProfile: configuration.apparmorProfile,
    },
    createSystemHostQualificationProbe(engine),
  );
  runnerAuditRecord(qualification.qualified
    ? 'host.qualification_passed'
    : 'host.qualification_failed', {
    result: qualification.overallResult,
    checks: JSON.stringify(qualification.checks),
  });
  if (!qualification.qualified) {
    throw new Error(`Docker host qualification failed: ${qualification.overallResult}.`);
  }
  const [info, seccompProfileContents, loadedApparmorProfiles] = await Promise.all([
    engine.info() as Promise<DockerHostInfo>,
    readFile(profileFile, 'utf8'),
    readFile('/sys/kernel/security/apparmor/profiles', 'utf8'),
  ]);
  const profiles: DockerSecurityProfiles = {
    seccompProfileFile: profileFile,
    seccompProfileContents,
    apparmorProfile: configuration.apparmorProfile,
    loadedApparmorProfiles,
  };
  const uid = typeof process.getuid === 'function' ? process.getuid() : null;
  validateDockerHost({ platform: process.platform, uid }, info, profiles);
  return new DockerRuntimeExecutor(engine, profiles, configuration.healthPollIntervalMs);
}
