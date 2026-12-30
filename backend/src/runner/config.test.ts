import assert from 'node:assert/strict';
import test from 'node:test';
import { parseRunnerEnvironment } from './config.js';

const serviceSecret = Buffer.alloc(32, 3).toString('base64');

test('runner startup rejects missing or weak service authentication configuration', () => {
  assert.throws(() => parseRunnerEnvironment({}));
  assert.throws(() => parseRunnerEnvironment({
    NODE_ENV: 'development',
    VULNFORGE_RUNNER_SERVICE_KEY_ID: 'test-key',
    VULNFORGE_RUNNER_SERVICE_SECRET: Buffer.alloc(8, 3).toString('base64'),
  }));
});

test('development runner binds to loopback and validates its independent service key', () => {
  const result = parseRunnerEnvironment({
    NODE_ENV: 'development',
    VULNFORGE_RUNNER_SERVICE_KEY_ID: 'test-key',
    VULNFORGE_RUNNER_SERVICE_SECRET: serviceSecret,
  });

  assert.equal(result.config.VULNFORGE_RUNNER_HOST, '127.0.0.1');
  assert.equal(result.serviceKey.secret.byteLength, 32);
  assert.equal(result.config.VULNFORGE_RUNNER_DOCKER_ENABLED, false);
  assert.throws(() => parseRunnerEnvironment({
    NODE_ENV: 'development',
    VULNFORGE_RUNNER_HOST: '0.0.0.0',
    VULNFORGE_RUNNER_SERVICE_KEY_ID: 'test-key',
    VULNFORGE_RUNNER_SERVICE_SECRET: serviceSecret,
  }));
});

test('Docker execution requires explicit enablement and both mandatory host profiles', () => {
  const base = {
    NODE_ENV: 'production',
    VULNFORGE_RUNNER_HOST: '10.20.30.40',
    VULNFORGE_RUNNER_SERVICE_KEY_ID: 'test-key',
    VULNFORGE_RUNNER_SERVICE_SECRET: serviceSecret,
    VULNFORGE_RUNNER_TLS_CERT_FILE: '/run/secrets/runner.crt',
    VULNFORGE_RUNNER_TLS_KEY_FILE: '/run/secrets/runner.key',
  };
  assert.throws(() => parseRunnerEnvironment({
    ...base,
    VULNFORGE_RUNNER_DOCKER_ENABLED: 'true',
  }));
  const result = parseRunnerEnvironment({
    ...base,
    VULNFORGE_RUNNER_DOCKER_ENABLED: 'true',
    VULNFORGE_RUNNER_SECCOMP_PROFILE_FILE: '/etc/vulnforge/seccomp.json',
    VULNFORGE_RUNNER_APPARMOR_PROFILE: 'vulnforge-challenge',
  });
  assert.equal(result.config.VULNFORGE_RUNNER_DOCKER_ENABLED, true);
});

test('production runner requires TLS and a non-loopback private bind target', () => {
  assert.throws(() => parseRunnerEnvironment({
    NODE_ENV: 'production',
    VULNFORGE_RUNNER_HOST: '10.20.30.40',
    VULNFORGE_RUNNER_SERVICE_KEY_ID: 'test-key',
    VULNFORGE_RUNNER_SERVICE_SECRET: serviceSecret,
  }));
  const productionBase = {
    NODE_ENV: 'production',
    VULNFORGE_RUNNER_SERVICE_KEY_ID: 'test-key',
    VULNFORGE_RUNNER_SERVICE_SECRET: serviceSecret,
    VULNFORGE_RUNNER_TLS_CERT_FILE: '/run/secrets/runner.crt',
    VULNFORGE_RUNNER_TLS_KEY_FILE: '/run/secrets/runner.key',
  };
  for (const host of ['runner.internal', '8.8.8.8', '127.0.0.1', '::1', '2001:4860:4860::8888']) {
    assert.throws(() => parseRunnerEnvironment({
      ...productionBase,
      VULNFORGE_RUNNER_HOST: host,
    }));
  }
  assert.equal(parseRunnerEnvironment({
    ...productionBase,
    VULNFORGE_RUNNER_HOST: '10.20.30.40',
  }).config.VULNFORGE_RUNNER_HOST, '10.20.30.40');
  assert.equal(parseRunnerEnvironment({
    ...productionBase,
    VULNFORGE_RUNNER_HOST: 'fd12:3456:789a::1',
  }).config.VULNFORGE_RUNNER_HOST, 'fd12:3456:789a::1');
});
