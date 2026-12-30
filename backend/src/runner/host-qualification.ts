import { access, constants, readFile } from 'node:fs/promises';
import os from 'node:os';
import Dockerode from 'dockerode';
import { z } from 'zod';

export type HostQualificationStatus = 'PASS' | 'FAIL' | 'UNKNOWN';

export type HostQualificationCheck = {
  name: string;
  observed: string;
  expected: string;
  result: HostQualificationStatus;
  explanation: string;
};

export type HostQualificationReport = {
  qualified: boolean;
  overallResult: HostQualificationStatus;
  checks: HostQualificationCheck[];
};

export type DockerQualificationInfo = {
  OSType?: string;
  Architecture?: string;
  CgroupVersion?: string;
  SecurityOptions?: string[];
  ServerVersion?: string;
};

export type DockerQualificationVersion = {
  Version?: string;
  ApiVersion?: string;
};

export type HostQualificationProbe = {
  platform: string;
  kernelRelease: string;
  uid: number | null;
  environment: Readonly<Record<string, string | undefined>>;
  readFile(path: string): Promise<string>;
  canAccessDockerSocket(): Promise<void>;
  dockerInfo(): Promise<DockerQualificationInfo>;
  dockerVersion(): Promise<DockerQualificationVersion>;
};

const seccompDefaultDenyActions = new Set([
  'SCMP_ACT_ERRNO',
  'SCMP_ACT_KILL',
  'SCMP_ACT_KILL_PROCESS',
]);
const seccompProfileSchema = z.object({
  defaultAction: z.enum(['SCMP_ACT_ERRNO', 'SCMP_ACT_KILL', 'SCMP_ACT_KILL_PROCESS']),
  architectures: z.array(z.string().min(1)).min(1),
  syscalls: z.array(z.object({
    names: z.array(z.string().min(1)).min(1),
    action: z.string().min(1),
  }).passthrough()).min(1),
}).passthrough();

function check(
  name: string,
  observed: string,
  expected: string,
  result: HostQualificationStatus,
  explanation: string,
): HostQualificationCheck {
  return { name, observed, expected, result, explanation };
}

function resultFromChecks(checks: HostQualificationCheck[]): HostQualificationReport {
  const overallResult = checks.some(({ result }) => result === 'FAIL')
    ? 'FAIL'
    : checks.some(({ result }) => result === 'UNKNOWN')
      ? 'UNKNOWN'
      : 'PASS';
  return {
    qualified: overallResult === 'PASS',
    overallResult,
    checks,
  };
}

function errorCode(error: unknown): string | null {
  if (typeof error !== 'object' || error === null || !('code' in error)) {
    return null;
  }
  return typeof error.code === 'string' ? error.code : null;
}

function unavailableStatus(error: unknown): HostQualificationStatus {
  const code = errorCode(error);
  return ['ENOENT', 'EACCES', 'EPERM', 'ECONNREFUSED', 'EHOSTUNREACH'].includes(code ?? '')
    ? 'FAIL'
    : 'UNKNOWN';
}

function readStatus<T>(
  value: Promise<T>,
): Promise<{ value: T; error: null } | { value: null; error: unknown }> {
  return value.then(
    (resolved) => ({ value: resolved, error: null }),
    (error: unknown) => ({ value: null, error }),
  );
}

export function isDefaultDenySeccompProfile(contents: string): boolean {
  try {
    const parsed = seccompProfileSchema.safeParse(JSON.parse(contents));
    return parsed.success && seccompDefaultDenyActions.has(parsed.data.defaultAction);
  } catch {
    return false;
  }
}

function apparmorProfileIsEnforcing(profiles: string, profileName: string): boolean {
  return profiles.split(/\r?\n/).some((line) => {
    const trimmed = line.trim();
    return trimmed === `${profileName} (enforce)`;
  });
}

function isWsl(
  kernelRelease: string,
  procVersion: string | null,
  environment: Readonly<Record<string, string | undefined>>,
): boolean {
  return /microsoft|wsl/i.test(`${kernelRelease} ${procVersion ?? ''}`)
    || Boolean(environment.WSL_DISTRO_NAME || environment.WSL_INTEROP);
}

function isCgroupV2Mounted(mountInfo: string, processCgroup: string, controllers: string): boolean {
  const requiredControllers = new Set(controllers.trim().split(/\s+/));
  return mountInfo.split(/\r?\n/).some((line) => (
    line.includes(' - cgroup2 cgroup ')
  ))
    && processCgroup.split(/\r?\n/).some((line) => line.startsWith('0::'))
    && ['cpu', 'memory', 'pids'].every((controller) => requiredControllers.has(controller));
}

export async function qualifyRunnerHost(
  profiles: { seccompProfileFile?: string; apparmorProfile?: string },
  probe: HostQualificationProbe = createSystemHostQualificationProbe(),
): Promise<HostQualificationReport> {
  const checks: HostQualificationCheck[] = [];
  const [procVersionResult, mountInfoResult, processCgroupResult, cgroupControllersResult] = await Promise.all([
    readStatus(probe.readFile('/proc/version')),
    readStatus(probe.readFile('/proc/self/mountinfo')),
    readStatus(probe.readFile('/proc/self/cgroup')),
    readStatus(probe.readFile('/sys/fs/cgroup/cgroup.controllers')),
  ]);
  const procVersion = procVersionResult.value;
  const hasLinuxKernelEvidence = probe.platform === 'linux'
    && Boolean(probe.kernelRelease && procVersion);
  const hostIsWsl = isWsl(probe.kernelRelease, procVersion, probe.environment);

  checks.push(check(
    'host-operating-system',
    probe.platform,
    'Linux; Windows, Docker Desktop hosts, and WSL2 are not qualified',
    probe.platform === 'linux' ? 'PASS' : 'FAIL',
    probe.platform === 'linux'
      ? 'The runner process reports a Linux operating system.'
      : 'The runner process is not running on a native Linux host.',
  ));
  checks.push(check(
    'kernel-information',
    hasLinuxKernelEvidence
      ? `${probe.kernelRelease}; ${procVersion?.trim() ?? ''}`
      : `release=${probe.kernelRelease || 'unavailable'}; /proc/version=${procVersionResult.error ? 'unavailable' : 'readable'}`,
    'Readable Linux kernel release and /proc/version',
    hasLinuxKernelEvidence ? 'PASS' : 'UNKNOWN',
    hasLinuxKernelEvidence
      ? 'Kernel metadata was read from the current runner host.'
      : 'Kernel identity could not be fully verified.',
  ));
  checks.push(check(
    'wsl-detection',
    hostIsWsl ? 'WSL/WSL2 markers detected' : hasLinuxKernelEvidence ? 'No WSL markers detected' : 'Kernel evidence unavailable',
    'No WSL or Docker Desktop WSL2 kernel',
    hostIsWsl ? 'FAIL' : hasLinuxKernelEvidence ? 'PASS' : 'UNKNOWN',
    hostIsWsl
      ? 'WSL is not accepted as a qualified production runtime host.'
      : hasLinuxKernelEvidence
        ? 'No WSL marker was found in the kernel or process environment.'
        : 'WSL status cannot be established without kernel evidence.',
  ));
  checks.push(check(
    'runner-uid',
    probe.uid === null ? 'unavailable' : String(probe.uid),
    'Non-root user (UID > 0)',
    probe.uid === null ? 'UNKNOWN' : probe.uid > 0 ? 'PASS' : 'FAIL',
    probe.uid === null
      ? 'The current process UID could not be verified.'
      : probe.uid > 0
        ? 'The runner process is non-root.'
        : 'The runner process is root.',
  ));

  const cgroupReadErrors = [
    mountInfoResult.error,
    processCgroupResult.error,
    cgroupControllersResult.error,
  ].filter((error) => error !== null);
  const cgroupMounted = cgroupReadErrors.length === 0
    && isCgroupV2Mounted(
      mountInfoResult.value ?? '',
      processCgroupResult.value ?? '',
      cgroupControllersResult.value ?? '',
    );
  const infoResult = await readStatus(probe.dockerInfo());
  const dockerInfo = infoResult.value;
  const cgroupVersion = dockerInfo?.CgroupVersion;
  const cgroupObserved = `docker=${cgroupVersion ?? 'unavailable'}; cgroup2Mount=${cgroupMounted ? 'yes' : cgroupReadErrors.length ? 'unverifiable' : 'no'}`;
  const cgroupResult: HostQualificationStatus = cgroupReadErrors.length > 0 || !dockerInfo
    ? cgroupReadErrors.some((error) => unavailableStatus(error) === 'FAIL')
      || (infoResult.error && unavailableStatus(infoResult.error) === 'FAIL')
      ? 'FAIL'
      : 'UNKNOWN'
    : cgroupMounted && cgroupVersion === '2'
      ? 'PASS'
      : 'FAIL';
  checks.push(check(
    'cgroup-v2',
    cgroupObserved,
    'Active cgroup v2 mount and Docker Engine CgroupVersion 2',
    cgroupResult,
    cgroupResult === 'PASS'
      ? 'The current process is in an active cgroup v2 hierarchy and the Engine reports cgroup v2.'
      : cgroupResult === 'FAIL'
        ? 'cgroup v2 is absent, inactive, or not used by the Docker Engine.'
        : 'Active cgroup configuration could not be verified; qualification fails closed.',
  ));

  const [apparmorEnabledResult, apparmorProfilesResult] = await Promise.all([
    readStatus(probe.readFile('/sys/module/apparmor/parameters/enabled')),
    readStatus(probe.readFile('/sys/kernel/security/apparmor/profiles')),
  ]);
  const apparmorEnabled = apparmorEnabledResult.value?.trim().toUpperCase() === 'Y';
  const apparmorEnabledStatus = apparmorEnabledResult.error
    ? unavailableStatus(apparmorEnabledResult.error)
    : apparmorEnabled ? 'PASS' : 'FAIL';
  checks.push(check(
    'apparmor-kernel',
    apparmorEnabledResult.value?.trim() ?? 'unavailable',
    'AppArmor kernel module enabled (Y)',
    apparmorEnabledStatus,
    apparmorEnabledStatus === 'PASS'
      ? 'The kernel reports AppArmor enabled.'
      : apparmorEnabledStatus === 'FAIL'
        ? 'AppArmor is not enabled in the host kernel.'
        : 'AppArmor kernel status could not be read.',
  ));

  const configuredApparmorName = profiles.apparmorProfile;
  const profileLoaded = Boolean(configuredApparmorName
    && apparmorProfilesResult.value
    && apparmorProfileIsEnforcing(apparmorProfilesResult.value, configuredApparmorName));
  const apparmorProfileStatus: HostQualificationStatus = !configuredApparmorName
    ? 'FAIL'
    : apparmorProfilesResult.error
      ? unavailableStatus(apparmorProfilesResult.error)
      : profileLoaded ? 'PASS' : 'FAIL';
  checks.push(check(
    'apparmor-profile',
    configuredApparmorName
      ? apparmorProfilesResult.value
        ? profileLoaded ? `${configuredApparmorName} (enforce)` : `${configuredApparmorName} not loaded in enforce mode`
        : 'profile list unavailable'
      : 'profile name not configured',
    'Configured AppArmor profile loaded in enforce mode',
    apparmorProfileStatus,
    apparmorProfileStatus === 'PASS'
      ? 'The configured profile is active in enforce mode.'
      : apparmorProfileStatus === 'FAIL'
        ? 'The required profile is missing, unconfigured, or not enforcing.'
        : 'The loaded AppArmor profile list could not be verified.',
  ));

  const socketResult = await readStatus(probe.canAccessDockerSocket());
  const versionResult = await readStatus(probe.dockerVersion());
  const dockerStatus: HostQualificationStatus = !dockerInfo || !versionResult.value || socketResult.error
    ? [infoResult.error, versionResult.error, socketResult.error]
      .filter((error) => error !== null)
      .some((error) => unavailableStatus(error) === 'FAIL')
      ? 'FAIL'
      : 'UNKNOWN'
    : 'PASS';
  const dockerVersion = versionResult.value?.Version ?? 'unavailable';
  checks.push(check(
    'docker-daemon',
    `socket=${socketResult.error ? 'unavailable' : 'accessible'}; serverVersion=${dockerVersion}; serverOS=${dockerInfo?.OSType ?? 'unavailable'}`,
    'Docker daemon accessible through the runner socket; parseable Engine version',
    dockerStatus,
    dockerStatus === 'PASS'
      ? 'The runner socket is accessible and Docker returned daemon version information.'
      : dockerStatus === 'FAIL'
        ? 'The daemon socket or Docker Engine is unavailable or inaccessible.'
        : 'Docker daemon availability could not be verified; qualification fails closed.',
  ));

  const securityOptions = dockerInfo?.SecurityOptions ?? [];
  const dockerReportsSeccomp = securityOptions.some((option) => /seccomp/i.test(option));
  const dockerReportsApparmor = securityOptions.some((option) => /apparmor/i.test(option));
  const engineVersion = dockerVersion !== 'unavailable'
    && /^\d+\.\d+(?:\.\d+)?$/.test(dockerVersion);
  const dockerApiVersion = versionResult.value?.ApiVersion ?? 'unavailable';
  const engineApiVersion = /^\d+\.\d+$/.test(dockerApiVersion);
  const engineArchitecture = dockerInfo?.Architecture ?? 'unavailable';
  const engineStatus: HostQualificationStatus = !dockerInfo || !versionResult.value
    ? 'UNKNOWN'
    : dockerInfo.OSType === 'linux'
      && engineArchitecture !== 'unavailable'
      && engineVersion
      && engineApiVersion
      && dockerReportsSeccomp
      && dockerReportsApparmor
      ? 'PASS'
      : 'FAIL';
  checks.push(check(
    'docker-engine-capabilities',
    `version=${dockerVersion}; API=${dockerApiVersion}; OS=${dockerInfo?.OSType ?? 'unavailable'}; architecture=${engineArchitecture}; security=${securityOptions.join(',') || 'unavailable'}`,
    'Linux Engine with reported architecture, parseable server/API versions, and Docker-reported seccomp and AppArmor support',
    engineStatus,
    engineStatus === 'PASS'
      ? 'Docker reports the required Linux runtime and security capabilities.'
      : engineStatus === 'FAIL'
        ? 'The Docker Engine is non-Linux, has an invalid version, or lacks a required security capability.'
        : 'Docker Engine capabilities could not be verified.',
  ));

  const seccompPath = profiles.seccompProfileFile;
  const seccompContentsResult = seccompPath
    ? await readStatus(probe.readFile(seccompPath))
    : { value: null, error: new Error('Seccomp profile path is not configured.') };
  const seccompValid = Boolean(seccompContentsResult.value
    && isDefaultDenySeccompProfile(seccompContentsResult.value));
  const seccompStatus: HostQualificationStatus = !seccompPath
    ? 'FAIL'
    : seccompContentsResult.error
      ? unavailableStatus(seccompContentsResult.error)
      : seccompValid ? 'PASS' : 'FAIL';
  checks.push(check(
    'seccomp-profile',
    seccompContentsResult.value
      ? seccompValid ? `${seccompPath}; default action denies` : `${seccompPath}; invalid or default action allows`
      : 'profile unavailable or not configured',
    'Readable, valid seccomp profile with a deny-by-default action',
    seccompStatus,
    seccompStatus === 'PASS'
      ? 'The configured seccomp profile is readable and denies syscalls by default.'
      : seccompStatus === 'FAIL'
        ? 'The configured seccomp profile is missing, invalid, or does not deny by default.'
        : 'The seccomp profile could not be read; qualification fails closed.',
  ));

  return resultFromChecks(checks);
}

export function createSystemHostQualificationProbe(
  docker: {
    info(): Promise<DockerQualificationInfo>;
    version(): Promise<DockerQualificationVersion>;
  } = new Dockerode({
    socketPath: '/var/run/docker.sock',
    timeout: 5000,
  }),
): HostQualificationProbe {
  return {
    platform: process.platform,
    kernelRelease: os.release(),
    uid: typeof process.getuid === 'function' ? process.getuid() : null,
    environment: process.env,
    readFile: (path) => readFile(path, 'utf8'),
    canAccessDockerSocket: () => access('/var/run/docker.sock', constants.R_OK | constants.W_OK),
    dockerInfo: () => docker.info() as Promise<DockerQualificationInfo>,
    dockerVersion: () => docker.version() as Promise<DockerQualificationVersion>,
  };
}
