import { BlockList, isIP } from 'node:net';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { z } from 'zod';
import type { RunnerServiceKey } from './service-auth.js';

dotenv.config({ path: fileURLToPath(new URL('../../../.env', import.meta.url)) });

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  VULNFORGE_RUNNER_HOST: z.string().min(1).default('127.0.0.1'),
  VULNFORGE_RUNNER_PORT: z.coerce.number().int().min(1).max(65535).default(4100),
  VULNFORGE_RUNNER_STATE_FILE: z.string().min(1).default('./.local/challenge-runner-state.json'),
  VULNFORGE_RUNNER_SERVICE_KEY_ID: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  VULNFORGE_RUNNER_SERVICE_SECRET: z.string().regex(/^[A-Za-z0-9+/]+={0,2}$/),
  VULNFORGE_RUNNER_TLS_CERT_FILE: z.string().min(1).optional(),
  VULNFORGE_RUNNER_TLS_KEY_FILE: z.string().min(1).optional(),
  VULNFORGE_RUNNER_DOCKER_ENABLED: z.enum(['true', 'false'])
    .default('false')
    .transform((value) => value === 'true'),
  VULNFORGE_RUNNER_SECCOMP_PROFILE_FILE: z.string().min(1).optional(),
  VULNFORGE_RUNNER_APPARMOR_PROFILE: z.string().regex(/^[A-Za-z0-9_.-]{1,128}$/).optional(),
}).superRefine((config, context) => {
  if (config.VULNFORGE_RUNNER_DOCKER_ENABLED
    && (!config.VULNFORGE_RUNNER_SECCOMP_PROFILE_FILE || !config.VULNFORGE_RUNNER_APPARMOR_PROFILE)) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['VULNFORGE_RUNNER_DOCKER_ENABLED'],
      message: 'Docker execution requires a seccomp profile file and a named AppArmor profile.',
    });
  }
});

const privateIpv4Ranges = new BlockList();
privateIpv4Ranges.addSubnet('10.0.0.0', 8, 'ipv4');
privateIpv4Ranges.addSubnet('172.16.0.0', 12, 'ipv4');
privateIpv4Ranges.addSubnet('192.168.0.0', 16, 'ipv4');

const uniqueLocalIpv6Range = new BlockList();
uniqueLocalIpv6Range.addSubnet('fc00::', 7, 'ipv6');

function isPrivateBindAddress(host: string): boolean {
  const address = host.split('%', 1)[0];
  const family = isIP(address);
  if (family === 4) {
    return privateIpv4Ranges.check(address, 'ipv4');
  }
  if (family === 6) {
    return uniqueLocalIpv6Range.check(address, 'ipv6');
  }
  return false;
}

export type RunnerEnvironment = z.infer<typeof schema>;

export function parseRunnerEnvironment(environment: NodeJS.ProcessEnv): {
  config: RunnerEnvironment;
  serviceKey: RunnerServiceKey;
} {
  const parsed = schema.safeParse(environment);
  if (!parsed.success) {
    throw new Error('Runner environment configuration is invalid.');
  }
  const config = parsed.data;
  if (['0.0.0.0', '::', '[::]'].includes(config.VULNFORGE_RUNNER_HOST)) {
    throw new Error('Runner must not bind to an unspecified network address.');
  }
  const secret = Buffer.from(config.VULNFORGE_RUNNER_SERVICE_SECRET, 'base64');
  if (secret.byteLength < 32
    || secret.toString('base64').replace(/=+$/, '')
      !== config.VULNFORGE_RUNNER_SERVICE_SECRET.replace(/=+$/, '')) {
    throw new Error('Runner service secret must be canonical base64 for at least 32 bytes.');
  }
  if (Boolean(config.VULNFORGE_RUNNER_TLS_CERT_FILE)
    !== Boolean(config.VULNFORGE_RUNNER_TLS_KEY_FILE)) {
    throw new Error('Runner TLS certificate and key must be configured together.');
  }
  if (config.NODE_ENV === 'production'
    && (!config.VULNFORGE_RUNNER_TLS_CERT_FILE
      || !isPrivateBindAddress(config.VULNFORGE_RUNNER_HOST))) {
    throw new Error('Production runner requires TLS and a private non-loopback bind address.');
  }
  if (config.NODE_ENV !== 'production'
    && !['127.0.0.1', 'localhost', '::1'].includes(config.VULNFORGE_RUNNER_HOST)) {
    throw new Error('Development runner must bind only to loopback.');
  }
  return {
    config,
    serviceKey: {
      keyId: config.VULNFORGE_RUNNER_SERVICE_KEY_ID,
      secret,
    },
  };
}
