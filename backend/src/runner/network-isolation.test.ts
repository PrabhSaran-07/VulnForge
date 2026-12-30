import assert from 'node:assert/strict';
import test from 'node:test';
import {
  assessNetworkIsolation,
  assessNetworkProbe,
  type NetworkIsolationInspection,
  type NetworkProbe,
} from './network-isolation.js';

const safeInspection: NetworkIsolationInspection = {
  HostConfig: { NetworkMode: 'none', PortBindings: {}, PublishAllPorts: false },
  NetworkSettings: {
    Networks: { none: { IPAddress: '', GlobalIPv6Address: '' } },
    Ports: {},
  },
};
const loopbackOnly = {
  lo: [
    { address: '127.0.0.1', family: 'IPv4' },
    { address: '::1', family: 'IPv6' },
  ],
};

test('network inspection passes for a none-mode container with loopback only', () => {
  const report = assessNetworkIsolation(safeInspection, loopbackOnly, []);

  assert.equal(report.passed, true);
  assert.ok(report.checks.every(({ result }) => result === 'PASS'));
});

test('network inspection rejects unexpected attachments, addresses, interfaces, and ports', () => {
  const report = assessNetworkIsolation({
    HostConfig: {
      NetworkMode: 'bridge',
      PortBindings: { '8080/tcp': [{ HostPort: '8080' }] },
      PublishAllPorts: false,
    },
    NetworkSettings: {
      Networks: { bridge: { IPAddress: '172.17.0.2', GlobalIPv6Address: '2001:db8::2' } },
      Ports: { '8080/tcp': [{ HostIp: '0.0.0.0', HostPort: '8080' }] },
    },
  }, {
    eth0: [{ address: '172.17.0.2', family: 'IPv4' }],
  }, []);

  assert.equal(report.passed, false);
  assert.ok(report.checks.filter(({ result }) => result === 'FAIL').length >= 5);
});

test('egress probe is inconclusive without a positive host baseline', () => {
  const probes: NetworkProbe[] = [
    {
      name: 'ipv4-udp',
      addressFamily: 4,
      protocol: 'udp',
      hostBaselineReachable: false,
      containerReachable: false,
    },
    {
      name: 'ipv6-tcp',
      addressFamily: 6,
      protocol: 'tcp',
      hostBaselineReachable: true,
      containerReachable: true,
    },
    {
      name: 'ipv6-udp',
      addressFamily: 6,
      protocol: 'udp',
      hostBaselineReachable: false,
      containerReachable: true,
    },
  ];

  assert.equal(assessNetworkProbe(probes[0]), 'INCONCLUSIVE');
  assert.equal(assessNetworkProbe(probes[1]), 'REACHABLE');
  assert.equal(assessNetworkProbe(probes[2]), 'REACHABLE');
  const report = assessNetworkIsolation(safeInspection, loopbackOnly, probes);
  assert.equal(report.passed, false);
  assert.equal(report.checks.find(({ name }) => name === 'egress-4-udp')?.result, 'INCONCLUSIVE');
  assert.equal(report.checks.find(({ name }) => name === 'egress-6-tcp')?.result, 'FAIL');
  assert.equal(report.checks.find(({ name }) => name === 'egress-6-udp')?.result, 'FAIL');
});

test('all four protocol and address-family probes require host controls', () => {
  const probes: NetworkProbe[] = [
    { name: 'ipv4-tcp', addressFamily: 4, protocol: 'tcp', hostBaselineReachable: true, containerReachable: false },
    { name: 'ipv4-udp', addressFamily: 4, protocol: 'udp', hostBaselineReachable: true, containerReachable: false },
    { name: 'ipv6-tcp', addressFamily: 6, protocol: 'tcp', hostBaselineReachable: true, containerReachable: false },
    { name: 'ipv6-udp', addressFamily: 6, protocol: 'udp', hostBaselineReachable: true, containerReachable: false },
  ];

  const report = assessNetworkIsolation(safeInspection, loopbackOnly, probes);

  assert.equal(report.passed, true);
  assert.equal(report.checks.filter(({ name }) => name.startsWith('egress-')).length, 4);
});
