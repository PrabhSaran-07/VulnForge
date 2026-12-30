export type RunnerAuditRecord = {
  timestamp: string;
  service: 'vulnforge-challenge-runner';
  channel: 'security-audit';
  event: string;
  [key: string]: string | number | boolean | null;
};

export type RunnerAuditLogger = (record: RunnerAuditRecord) => void;

export function createRunnerAuditRecord(
  event: string,
  fields: Record<string, string | number | boolean | null> = {},
  timestamp = new Date(),
): RunnerAuditRecord {
  return {
    ...fields,
    timestamp: timestamp.toISOString(),
    service: 'vulnforge-challenge-runner',
    channel: 'security-audit',
    event,
  };
}

export const writeRunnerAuditEvent: RunnerAuditLogger = (record) => {
  const level = /(?:failed|rejected)$/.test(record.event)
    ? 'error'
    : /inconclusive$/.test(record.event) ? 'warn' : 'info';
  const message = JSON.stringify({ level, ...record });
  if (level === 'error') {
    console.error(message);
  } else if (level === 'warn') {
    console.warn(message);
  } else {
    console.info(message);
  }
};

export function runnerAuditRecord(
  event: string,
  fields: Record<string, string | number | boolean | null> = {},
): void {
  writeRunnerAuditEvent(createRunnerAuditRecord(event, fields));
}
