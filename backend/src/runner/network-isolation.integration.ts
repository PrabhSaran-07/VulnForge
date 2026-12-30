import { randomUUID } from 'node:crypto';
import dgram from 'node:dgram';
import Dockerode from 'dockerode';
import { PassThrough } from 'node:stream';
import { Socket } from 'node:net';
import os from 'node:os';
import { z } from 'zod';
import { runnerAuditRecord } from './audit.js';
import { createSystemHostQualificationProbe, qualifyRunnerHost } from './host-qualification.js';
import type { DockerContainerInspection } from './docker-executor.js';
import {
  assessNetworkIsolation,
  type NetworkProbe,
} from './network-isolation.js';

const probeImage = 'node@sha256:b68355f52e69a1401b0dfa53f8655f4fe906cf92729e6a5a4b25966de109c975';
const testLabel = 'com.vulnforge.network-isolation-test';
const testTimeoutMs = 30_000;
const megabyte = 1024 * 1024;
const targets = [
  { addressFamily: 4 as const, host: '1.1.1.1' },
  { addressFamily: 6 as const, host: '2606:4700:4700::1111' },
];
const dnsQuery = Buffer.from(
  '123401000001000000000000076578616d706c6503636f6d0000010001',
  'hex',
);
const containerProbeResultSchema = z.object({
  loopbackReachable: z.boolean(),
  interfaces: z.record(z.string(), z.array(z.object({
    address: z.string(),
    family: z.string(),
  }))),
  probes: z.record(z.string(), z.boolean()),
});

function assertTestContainerHardening(
  inspection: DockerContainerInspection,
  runId: string,
  seccompProfileFile: string,
  apparmorProfile: string,
): void {
  const host = inspection.HostConfig;
  const securityOptions = host.SecurityOpt ?? [];
  if (inspection.Config.Labels[testLabel] !== runId
    || inspection.Config.User !== '65532:65532'
    || host.Privileged !== false
    || host.ReadonlyRootfs !== true
    || (host.CapAdd?.length ?? 0) !== 0
    || !host.CapDrop?.includes('ALL')
    || host.NetworkMode !== 'none'
    || host.PublishAllPorts !== false
    || (Object.keys(inspection.Config.ExposedPorts ?? {}).length !== 0)
    || host.PidsLimit !== 32
    || host.Memory !== 128 * megabyte
    || host.MemorySwap !== 128 * megabyte
    || host.NanoCpus !== 500_000_000
    || inspection.Mounts.length !== 0
    || (host.Binds?.length ?? 0) !== 0
    || (host.Devices?.length ?? 0) !== 0
    || (host.DeviceRequests?.length ?? 0) !== 0
    || (host.PidMode !== undefined && host.PidMode !== '' && host.PidMode !== 'private')
    || host.IpcMode !== 'private'
    || !emptyBindings(host.PortBindings)
    || host.RestartPolicy?.Name !== 'no'
    || host.ShmSize !== 16 * megabyte
    || host.LogConfig?.Type !== 'local'
    || host.LogConfig?.Config?.['max-size'] !== '10m'
    || host.LogConfig?.Config?.['max-file'] !== '2'
    || securityOptions.includes('no-new-privileges:true') === false
    || securityOptions.includes(`seccomp=${seccompProfileFile}`) === false
    || securityOptions.includes(`apparmor=${apparmorProfile}`) === false) {
    throw new Error('Test container did not retain the required non-privileged, bounded, isolated policy.');
  }
}

function emptyBindings(value: Record<string, unknown> | null | undefined): boolean {
  return value == null || Object.values(value).every((bindings) => (
    bindings == null || (Array.isArray(bindings) && bindings.length === 0)
  ));
}

function isDockerNotFound(error: unknown): boolean {
  return typeof error === 'object'
    && error !== null
    && 'statusCode' in error
    && error.statusCode === 404;
}

function assertOptIn(environment: NodeJS.ProcessEnv): void {
  if (environment.VULNFORGE_NETWORK_ISOLATION_TEST !== '1'
    || environment.VULNFORGE_NETWORK_ISOLATION_DEDICATED_HOST !== 'YES') {
    throw new Error(
      'Network verification requires VULNFORGE_NETWORK_ISOLATION_TEST=1 and VULNFORGE_NETWORK_ISOLATION_DEDICATED_HOST=YES.',
    );
  }
  if (process.platform !== 'linux' || os.arch() !== 'x64') {
    throw new Error('Network verification requires a qualified native Linux amd64 host.');
  }
}

function tcpProbe(host: string, addressFamily: 4 | 6): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = new Socket();
    const timer = setTimeout(() => finish(false), 1500);
    let finished = false;
    const finish = (reachable: boolean) => {
      if (finished) {
        return;
      }
      finished = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(reachable);
    };
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
    socket.connect({ host, port: 53, family: addressFamily });
  });
}

function udpProbe(host: string, addressFamily: 4 | 6): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = dgram.createSocket(addressFamily === 4 ? 'udp4' : 'udp6');
    const timer = setTimeout(() => finish(false), 1500);
    let finished = false;
    const finish = (reachable: boolean) => {
      if (finished) {
        return;
      }
      finished = true;
      clearTimeout(timer);
      socket.close();
      resolve(reachable);
    };
    socket.once('message', () => finish(true));
    socket.once('error', () => finish(false));
    socket.send(dnsQuery, 53, host, (error) => {
      if (error) {
        finish(false);
      }
    });
  });
}

async function hostProbes(): Promise<NetworkProbe[]> {
  return Promise.all(targets.flatMap((target) => [
    tcpProbe(target.host, target.addressFamily).then((hostBaselineReachable) => ({
      name: `ipv${target.addressFamily}-tcp`,
      addressFamily: target.addressFamily,
      protocol: 'tcp' as const,
      hostBaselineReachable,
      containerReachable: false,
    })),
    udpProbe(target.host, target.addressFamily).then((hostBaselineReachable) => ({
      name: `ipv${target.addressFamily}-udp`,
      addressFamily: target.addressFamily,
      protocol: 'udp' as const,
      hostBaselineReachable,
      containerReachable: false,
    })),
  ]));
}

const containerProbeProgram = String.raw`
const dgram = require('node:dgram');
const net = require('node:net');
const os = require('node:os');
const query = Buffer.from('123401000001000000000000076578616d706c6503636f6d0000010001', 'hex');
function tcp(host, family) {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    const timer = setTimeout(() => finish(false), 1500);
    let done = false;
    function finish(value) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(value);
    }
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
    socket.connect({ host, port: 53, family });
  });
}
function udp(host, family) {
  return new Promise((resolve) => {
    const socket = dgram.createSocket(family === 4 ? 'udp4' : 'udp6');
    const timer = setTimeout(() => finish(false), 1500);
    let done = false;
    function finish(value) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.close();
      resolve(value);
    }
    socket.once('message', () => finish(true));
    socket.once('error', () => finish(false));
    socket.send(query, 53, host, (error) => { if (error) finish(false); });
  });
}
async function loopbackCheck() {
  const server = net.createServer((socket) => socket.end('ok'));
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const port = server.address().port;
  const reachable = await new Promise((resolve) => {
    const socket = net.connect(port, '127.0.0.1');
    socket.once('connect', () => { socket.destroy(); resolve(true); });
    socket.once('error', () => resolve(false));
  });
  await new Promise((resolve) => server.close(resolve));
  return reachable;
}
(async () => {
  const probes = await Promise.all([
    tcp('1.1.1.1', 4), udp('1.1.1.1', 4),
    tcp('2606:4700:4700::1111', 6), udp('2606:4700:4700::1111', 6)
  ]);
  const interfaces = Object.fromEntries(Object.entries(os.networkInterfaces()).map(([name, values]) => [
    name,
    (values || []).map(({ address, family }) => ({ address, family }))
  ]));
  console.log(JSON.stringify({
    loopbackReachable: await loopbackCheck(),
    interfaces,
    probes: {
      'ipv4-tcp': probes[0], 'ipv4-udp': probes[1],
      'ipv6-tcp': probes[2], 'ipv6-udp': probes[3]
    }
  }));
})().catch((error) => {
  console.error(error && error.name ? error.name : 'probe failed');
  process.exitCode = 1;
});
`;

async function collectStream(stream: NodeJS.ReadableStream): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function runContainerProbes(
  engine: Dockerode,
  container: Dockerode.Container,
): Promise<{
  interfaces: Record<string, Array<{ address: string; family: string }>>;
  loopbackReachable: boolean;
  probes: Record<string, boolean>;
}> {
  const execution = await container.exec({
    AttachStdout: true,
    AttachStderr: true,
    Cmd: ['node', '-e', containerProbeProgram],
    Tty: false,
    User: '65532:65532',
  });
  const stream = await execution.start({
    hijack: true,
    stdin: false,
    Tty: false,
    abortSignal: AbortSignal.timeout(testTimeoutMs),
  });
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  engine.modem.demuxStream(stream, stdout, stderr);
  const [text, errorText] = await Promise.all([
    collectStream(stdout),
    collectStream(stderr),
  ]);
  const result = await execution.inspect();
  if (result.ExitCode !== 0) {
    throw new Error(`Network probe process exited with status ${String(result.ExitCode)}: ${errorText.trim()}`);
  }
  const parsed = containerProbeResultSchema.safeParse(JSON.parse(text.trim()));
  const requiredProbeNames = ['ipv4-tcp', 'ipv4-udp', 'ipv6-tcp', 'ipv6-udp'];
  if (!parsed.success
    || !requiredProbeNames.every((name) => Object.hasOwn(parsed.data.probes, name))) {
    throw new Error('Network probe returned an invalid response.');
  }
  return parsed.data;
}

async function run(): Promise<void> {
  assertOptIn(process.env);
  const seccompProfileFile = process.env.VULNFORGE_RUNNER_SECCOMP_PROFILE_FILE;
  const apparmorProfile = process.env.VULNFORGE_RUNNER_APPARMOR_PROFILE;
  if (!seccompProfileFile || !apparmorProfile) {
    throw new Error('Host qualification requires configured seccomp and AppArmor profiles.');
  }
  const hostQualification = await qualifyRunnerHost({
    seccompProfileFile,
    apparmorProfile,
  });
  console.log(JSON.stringify({ hostQualification }, null, 2));
  if (!hostQualification.qualified) {
    throw new Error(`Host qualification is ${hostQualification.overallResult}; no test container was created.`);
  }

  const engine = new Dockerode({ socketPath: '/var/run/docker.sock', timeout: 5000 });
  const engineInfo = await engine.info();
  if (!['x86_64', 'amd64'].includes(engineInfo.Architecture.toLowerCase())) {
    throw new Error('The pinned amd64 probe image requires an amd64 Docker Engine.');
  }
  const image = engine.getImage(probeImage);
  const imageInspection = await image.inspect();
  const pinnedDigest = probeImage.slice(probeImage.indexOf('@'));
  if (!imageInspection.RepoDigests?.some((digest) => digest.endsWith(pinnedDigest))) {
    throw new Error('The exact pinned network probe image is not present locally; automatic pulls are forbidden.');
  }
  const hostNetworkProbes = await hostProbes();
  const runId = randomUUID();
  const name = `vulnforge-isolation-test-${runId}`;
  let container: Dockerode.Container | null = null;
  let containerId: string | null = null;
  let createdLabelVerified = false;
  try {
    container = await engine.createContainer({
      name,
      Image: probeImage,
      Cmd: ['node', '-e', 'setTimeout(() => {}, 90000)'],
      User: '65532:65532',
      Labels: { [testLabel]: runId },
      HostConfig: {
        NetworkMode: 'none',
        Privileged: false,
        ReadonlyRootfs: true,
        CapDrop: ['ALL'],
        CapAdd: [],
        Devices: [],
        DeviceRequests: [],
        IpcMode: 'private',
        SecurityOpt: [
          'no-new-privileges:true',
          `seccomp=${seccompProfileFile}`,
          `apparmor=${apparmorProfile}`,
        ],
        PidsLimit: 32,
        Memory: 128 * megabyte,
        MemorySwap: 128 * megabyte,
        NanoCpus: 500_000_000,
        PortBindings: {},
        AutoRemove: false,
        PublishAllPorts: false,
        RestartPolicy: { Name: 'no' },
        ShmSize: 16 * megabyte,
        LogConfig: {
          Type: 'local',
          Config: { 'max-size': '10m', 'max-file': '2' },
        },
      },
    });
    containerId = container.id;
    const beforeStart = await container.inspect();
    if (beforeStart.Config.Labels[testLabel] !== runId) {
      throw new Error('Created test resource is missing its unique cleanup label.');
    }
    createdLabelVerified = true;
    assertTestContainerHardening(
      beforeStart,
      runId,
      seccompProfileFile,
      apparmorProfile,
    );
    const policyBeforeStart = assessNetworkIsolation(
      beforeStart,
      {},
      [],
    );
    if (policyBeforeStart.checks.some(({ name: checkName, result }) => (
      ['docker-network-mode', 'network-attachments', 'container-addresses', 'published-ports']
        .includes(checkName) && result !== 'PASS'
    ))) {
      throw new Error('Container network policy failed inspection before startup.');
    }
    await container.start();
    const probeResult = await runContainerProbes(engine, container);
    if (!probeResult.loopbackReachable) {
      throw new Error('Container-local loopback probe failed; network test result is invalid.');
    }
    const afterStart = await container.inspect();
    const probes = hostNetworkProbes.map((hostProbe) => ({
      ...hostProbe,
      containerReachable: probeResult.probes[hostProbe.name] === true,
    }));
    const report = assessNetworkIsolation(
      afterStart,
      probeResult.interfaces,
      probes,
    );
    const verificationResult = report.passed
      ? 'PASS'
      : report.checks.some(({ result }) => result === 'INCONCLUSIVE') ? 'INCONCLUSIVE' : 'FAIL';
    const safeChecks = report.checks.map(({ name, result, expected }) => ({
      name,
      result,
      expected,
    }));
    runnerAuditRecord(`network.isolation_test_${verificationResult.toLowerCase()}`, {
      runId,
      result: verificationResult,
      checks: JSON.stringify(safeChecks),
    });
    console.log(JSON.stringify({
      runId,
      image: probeImage,
      loopbackReachable: probeResult.loopbackReachable,
      report: { passed: report.passed, checks: safeChecks },
    }, null, 2));
    if (!report.passed) {
      throw new Error('Network isolation verification failed or contains inconclusive probes.');
    }
  } catch (createOrTestError) {
    if (!container) {
      const candidate = engine.getContainer(name);
      let recoveredInspection: DockerContainerInspection;
      try {
        recoveredInspection = await candidate.inspect();
      } catch (inspectionError) {
        if (isDockerNotFound(inspectionError)) {
          throw createOrTestError;
        }
        throw new AggregateError(
          [createOrTestError, inspectionError],
          'Container creation or test failed, and ownership recovery also failed.',
        );
      }
      if (recoveredInspection.Config.Labels[testLabel] !== runId
        || recoveredInspection.Name.replace(/^\/+/, '') !== name
        || recoveredInspection.Config.Image !== probeImage) {
        throw createOrTestError;
      }
      container = candidate;
      containerId = recoveredInspection.Id;
      createdLabelVerified = true;
    }
    throw createOrTestError;
  } finally {
    if (container && containerId && createdLabelVerified) {
      const current = await engine.getContainer(containerId).inspect();
      if (current.Config.Labels[testLabel] !== runId
        || current.Name.replace(/^\/+/, '') !== name
        || current.Config.Image !== probeImage) {
        throw new Error('Refusing cleanup because the resource label no longer matches this test run.');
      }
      await container.remove({ force: true });
    } else if (containerId) {
      throw new Error('Refusing cleanup because the unique test-run label was not verified.');
    }
  }
}

run().catch((error: unknown) => {
  if (process.env.VULNFORGE_NETWORK_ISOLATION_TEST === '1'
    && process.env.VULNFORGE_NETWORK_ISOLATION_DEDICATED_HOST === 'YES') {
    runnerAuditRecord('network.isolation_test_failed', {
      errorType: error instanceof Error ? error.name : 'UnknownError',
    });
  }
  console.error(error instanceof Error ? error.message : 'Network isolation verification failed.');
  process.exitCode = 1;
});
