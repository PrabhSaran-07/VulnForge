import assert from 'node:assert/strict';
import test from 'node:test';
import {
  qualifyRunnerHost,
  type HostQualificationProbe,
} from './host-qualification.js';

const seccompProfile = JSON.stringify({
  defaultAction: 'SCMP_ACT_ERRNO',
  architectures: ['SCMP_ARCH_X86_64'],
  syscalls: [{ names: ['read'], action: 'SCMP_ACT_ALLOW' }],
});

function createProbe(overrides: Partial<HostQualificationProbe> = {}): HostQualificationProbe {
  const files: Record<string, string> = {
    '/proc/version': 'Linux version 6.1.0',
    '/proc/self/mountinfo': '29 23 0:26 / /sys/fs/cgroup rw - cgroup2 cgroup rw',
    '/proc/self/cgroup': '0::/user.slice',
    '/sys/fs/cgroup/cgroup.controllers': 'cpu memory pids',
    '/sys/module/apparmor/parameters/enabled': 'Y',
    '/sys/kernel/security/apparmor/profiles': 'vulnforge-challenge (enforce)\n',
    '/etc/vulnforge/seccomp.json': seccompProfile,
  };
  return {
    platform: 'linux',
    kernelRelease: '6.1.0',
    uid: 1000,
    environment: {},
    readFile: async (path) => {
      if (!(path in files)) {
        throw Object.assign(new Error('File not found'), { code: 'ENOENT' });
      }
      return files[path];
    },
    canAccessDockerSocket: async () => {},
    dockerInfo: async () => ({
      OSType: 'linux',
      Architecture: 'x86_64',
      CgroupVersion: '2',
      SecurityOptions: ['name=seccomp,profile=custom', 'name=apparmor'],
      ServerVersion: '29.0.0',
    }),
    dockerVersion: async () => ({ Version: '29.0.0', ApiVersion: '1.52' }),
    ...overrides,
  };
}

const profiles = {
  seccompProfileFile: '/etc/vulnforge/seccomp.json',
  apparmorProfile: 'vulnforge-challenge',
};

test('host qualification passes only when native Linux controls are verifiable', async () => {
  const result = await qualifyRunnerHost(profiles, createProbe());

  assert.equal(result.qualified, true);
  assert.equal(result.overallResult, 'PASS');
  assert.ok(result.checks.some((entry) => entry.name === 'docker-engine-capabilities'
    && entry.result === 'PASS'));
});

test('Windows and WSL hosts fail qualification', async () => {
  const windows = await qualifyRunnerHost(profiles, createProbe({ platform: 'win32' }));
  const wsl = await qualifyRunnerHost(profiles, createProbe({
    kernelRelease: '6.1.0-microsoft-standard-WSL2',
  }));

  assert.equal(windows.qualified, false);
  assert.equal(windows.overallResult, 'FAIL');
  assert.equal(wsl.qualified, false);
  assert.equal(wsl.checks.find((entry) => entry.name === 'wsl-detection')?.result, 'FAIL');
});

test('cgroup v1 and missing required controllers fail qualification', async () => {
  const cgroupV1 = await qualifyRunnerHost(profiles, createProbe({
    dockerInfo: async () => ({
      OSType: 'linux',
      Architecture: 'x86_64',
      CgroupVersion: '1',
      SecurityOptions: ['name=seccomp', 'name=apparmor'],
    }),
  }));
  const missingPids = await qualifyRunnerHost(profiles, createProbe({
    readFile: async (path) => path === '/sys/fs/cgroup/cgroup.controllers'
      ? 'cpu memory'
      : createProbe().readFile(path),
  }));

  assert.equal(cgroupV1.checks.find((entry) => entry.name === 'cgroup-v2')?.result, 'FAIL');
  assert.equal(missingPids.checks.find((entry) => entry.name === 'cgroup-v2')?.result, 'FAIL');
});

test('missing and malformed security profiles fail closed', async () => {
  const missingApparmor = await qualifyRunnerHost(
    { seccompProfileFile: profiles.seccompProfileFile },
    createProbe(),
  );
  const invalidSeccomp = await qualifyRunnerHost(profiles, createProbe({
    readFile: async (path) => path === profiles.seccompProfileFile
      ? JSON.stringify({ defaultAction: 'SCMP_ACT_ALLOW' })
      : createProbe().readFile(path),
  }));

  assert.equal(missingApparmor.checks.find((entry) => entry.name === 'apparmor-profile')?.result, 'FAIL');
  assert.equal(invalidSeccomp.checks.find((entry) => entry.name === 'seccomp-profile')?.result, 'FAIL');
});

test('AppArmor profile matching requires an exact enforcing profile name', async () => {
  const result = await qualifyRunnerHost(profiles, createProbe({
    readFile: async (path) => path === '/sys/kernel/security/apparmor/profiles'
      ? 'vulnforge-challenge-extra (enforce)\n'
      : createProbe().readFile(path),
  }));

  assert.equal(result.checks.find((entry) => entry.name === 'apparmor-profile')?.result, 'FAIL');
});

test('malformed Docker Engine or API versions fail qualification', async () => {
  const result = await qualifyRunnerHost(profiles, createProbe({
    dockerVersion: async () => ({ Version: '29.0.0', ApiVersion: 'latest' }),
  }));

  assert.equal(result.checks.find((entry) => entry.name === 'docker-engine-capabilities')?.result, 'FAIL');
});

test('unverifiable Docker daemon status is UNKNOWN, not qualified', async () => {
  const result = await qualifyRunnerHost(profiles, createProbe({
    dockerInfo: async () => {
      throw Object.assign(new Error('daemon response unreadable'), { code: 'EIO' });
    },
    dockerVersion: async () => {
      throw Object.assign(new Error('daemon response unreadable'), { code: 'EIO' });
    },
    canAccessDockerSocket: async () => {
      throw Object.assign(new Error('socket unreadable'), { code: 'EIO' });
    },
  }));

  assert.equal(result.qualified, false);
  assert.equal(result.overallResult, 'UNKNOWN');
  assert.equal(result.checks.find((entry) => entry.name === 'docker-daemon')?.result, 'UNKNOWN');
});
