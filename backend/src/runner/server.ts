import { createServer as createHttpServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Server } from 'node:http';
import { parseRunnerEnvironment } from './config.js';
import { runnerAuditRecord } from './audit.js';
import { approvedChallengeDefinitions } from './definitions.js';
import { connectDockerRuntimeExecutor } from './docker-executor.js';
import { createRunnerHttpApp } from './http-app.js';
import {
  DisabledRunnerExecutor,
  RunnerRuntimeService,
  type RunnerRuntimeExecutor,
} from './runtime-service.js';
import { FileRunnerStore } from './store.js';

export async function createChallengeRunnerServer(
  environment: NodeJS.ProcessEnv = process.env,
): Promise<{ server: Server; host: string; port: number; runtimeExecutionEnabled: boolean }> {
  const { config, serviceKey } = parseRunnerEnvironment(environment);
  const store = await FileRunnerStore.open(config.VULNFORGE_RUNNER_STATE_FILE);
  let executor: RunnerRuntimeExecutor = new DisabledRunnerExecutor();
  let executionEnabled = false;
  if (config.VULNFORGE_RUNNER_DOCKER_ENABLED) {
    if (approvedChallengeDefinitions.size === 0) {
      throw new Error('Docker execution cannot be enabled without an approved challenge definition.');
    }
    const seccompProfileFile = config.VULNFORGE_RUNNER_SECCOMP_PROFILE_FILE;
    const apparmorProfile = config.VULNFORGE_RUNNER_APPARMOR_PROFILE;
    if (!seccompProfileFile || !apparmorProfile) {
      throw new Error('Docker execution requires a seccomp profile file and AppArmor profile.');
    }
    executor = await connectDockerRuntimeExecutor({ seccompProfileFile, apparmorProfile });
    executionEnabled = true;
  }
  const runtime = new RunnerRuntimeService(
    store,
    approvedChallengeDefinitions,
    executor,
    executionEnabled,
  );
  if (executionEnabled) {
    try {
      await runtime.reconcile();
    } catch (error) {
      runnerAuditRecord('runtime.reconciliation_failed', {
        phase: 'startup',
        errorType: error instanceof Error ? error.name : 'UnknownError',
      });
      throw error;
    }
  }
  const app = createRunnerHttpApp({ serviceKey, runtime, store });
  const httpOptions = { requestTimeout: 6000, headersTimeout: 5000, maxHeadersCount: 32 };
  let server: Server;
  if (config.VULNFORGE_RUNNER_TLS_CERT_FILE && config.VULNFORGE_RUNNER_TLS_KEY_FILE) {
    const [cert, key] = await Promise.all([
      readFile(config.VULNFORGE_RUNNER_TLS_CERT_FILE),
      readFile(config.VULNFORGE_RUNNER_TLS_KEY_FILE),
    ]);
    server = createHttpsServer({ cert, key, ...httpOptions }, app);
  } else {
    server = createHttpServer(httpOptions, app);
  }
  if (executionEnabled) {
    const reconciliationTimer = setInterval(() => {
      runtime.reconcile().catch((error: unknown) => {
        runnerAuditRecord('runtime.reconciliation_failed', {
          phase: 'periodic',
          code: 'RECONCILIATION_FAILED',
          errorType: error instanceof Error ? error.name : 'UnknownError',
        });
      });
    }, 5000);
    reconciliationTimer.unref();
    server.once('close', () => clearInterval(reconciliationTimer));
  }
  return {
    server,
    host: config.VULNFORGE_RUNNER_HOST,
    port: config.VULNFORGE_RUNNER_PORT,
    runtimeExecutionEnabled: runtime.runtimeExecutionEnabled,
  };
}

async function main(): Promise<void> {
  const { server, host, port, runtimeExecutionEnabled } = await createChallengeRunnerServer();
  server.listen(port, host, () => {
    runnerAuditRecord('runner.started', {
      host,
      port,
      runtimeExecutionEnabled,
    });
  });
  const shutdown = () => {
    runnerAuditRecord('runner.shutdown_requested');
    server.close((error) => {
      if (error) {
        runnerAuditRecord('runner.shutdown_failed', { errorType: error.name });
        process.exitCode = 1;
      }
    });
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error: unknown) => {
    runnerAuditRecord('runner.startup_failed', {
      errorType: error instanceof Error ? error.name : 'UnknownError',
    });
    process.exitCode = 1;
  });
}
