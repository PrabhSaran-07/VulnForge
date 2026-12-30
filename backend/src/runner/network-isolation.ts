export type NetworkProbeStatus = 'BLOCKED' | 'REACHABLE' | 'INCONCLUSIVE';

export type NetworkProbe = {
  name: string;
  addressFamily: 4 | 6;
  protocol: 'tcp' | 'udp';
  hostBaselineReachable: boolean;
  containerReachable: boolean;
};

export type NetworkIsolationCheck = {
  name: string;
  result: 'PASS' | 'FAIL' | 'INCONCLUSIVE';
  observed: string;
  expected: string;
};

export type NetworkIsolationReport = {
  passed: boolean;
  checks: NetworkIsolationCheck[];
};

export type NetworkIsolationInspection = {
  HostConfig?: {
    NetworkMode?: string;
    PortBindings?: Record<string, unknown> | null;
    PublishAllPorts?: boolean;
  };
  NetworkSettings?: {
    Networks?: Record<string, {
      IPAddress?: string;
      GlobalIPv6Address?: string;
    }>;
    Ports?: Record<string, unknown> | null;
  };
};

export function assessNetworkProbe(probe: NetworkProbe): NetworkProbeStatus {
  if (probe.containerReachable) {
    return 'REACHABLE';
  }
  if (!probe.hostBaselineReachable) {
    return 'INCONCLUSIVE';
  }
  return 'BLOCKED';
}

export function assessNetworkIsolation(
  inspection: NetworkIsolationInspection,
  interfaces: Readonly<Record<string, ReadonlyArray<{ address: string; family: string }>>>,
  probes: ReadonlyArray<NetworkProbe>,
): NetworkIsolationReport {
  const checks: NetworkIsolationCheck[] = [];
  const networks = inspection.NetworkSettings?.Networks ?? {};
  const networkNames = Object.keys(networks);
  const unexpectedNetworks = networkNames.filter((name) => name !== 'none');
  const addresses = networkNames.flatMap((name) => {
    const network = networks[name];
    return [network.IPAddress, network.GlobalIPv6Address]
      .filter((address): address is string => Boolean(address));
  });
  const interfaceEntries = Object.entries(interfaces);
  const unexpectedInterfaces = interfaceEntries.filter(([name, addressesForInterface]) => (
    name !== 'lo' || addressesForInterface.some(({ address }) => (
      address !== '127.0.0.1' && address !== '::1'
    ))
  ));
  const hasPublishedPorts = Boolean(inspection.HostConfig?.PublishAllPorts)
    || Object.values(inspection.HostConfig?.PortBindings ?? {}).some((bindings) => (
      Array.isArray(bindings) ? bindings.length > 0 : Boolean(bindings)
    ))
    || Object.values(inspection.NetworkSettings?.Ports ?? {}).some((bindings) => (
      Array.isArray(bindings) ? bindings.length > 0 : Boolean(bindings)
    ));

  checks.push({
    name: 'docker-network-mode',
    result: inspection.HostConfig?.NetworkMode === 'none' ? 'PASS' : 'FAIL',
    observed: inspection.HostConfig?.NetworkMode ?? 'unavailable',
    expected: 'none',
  });
  checks.push({
    name: 'network-attachments',
    result: unexpectedNetworks.length === 0 ? 'PASS' : 'FAIL',
    observed: networkNames.join(',') || 'none',
    expected: 'no network attachment other than Docker none',
  });
  checks.push({
    name: 'container-addresses',
    result: addresses.length === 0 ? 'PASS' : 'FAIL',
    observed: addresses.join(',') || 'no non-loopback container addresses',
    expected: 'no IPv4 or IPv6 addresses assigned',
  });
  checks.push({
    name: 'container-interfaces',
    result: unexpectedInterfaces.length === 0 && interfaceEntries.some(([name]) => name === 'lo')
      ? 'PASS'
      : 'FAIL',
    observed: interfaceEntries.map(([name]) => name).join(',') || 'unavailable',
    expected: 'loopback interface only, with loopback addresses',
  });
  checks.push({
    name: 'published-ports',
    result: hasPublishedPorts ? 'FAIL' : 'PASS',
    observed: hasPublishedPorts ? 'one or more host port bindings exist' : 'no host port bindings',
    expected: 'no published or host-bound ports',
  });

  for (const probe of probes) {
    const status = assessNetworkProbe(probe);
    checks.push({
      name: `egress-${probe.addressFamily}-${probe.protocol}`,
      result: status === 'BLOCKED' ? 'PASS' : status === 'REACHABLE' ? 'FAIL' : 'INCONCLUSIVE',
      observed: status,
      expected: probe.hostBaselineReachable
        ? 'container probe blocked while host control succeeds'
        : 'INCONCLUSIVE; host control could not establish a positive baseline',
    });
  }

  return {
    passed: checks.length > 0 && checks.every(({ result }) => result === 'PASS'),
    checks,
  };
}
