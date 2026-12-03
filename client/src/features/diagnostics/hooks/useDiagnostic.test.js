import { describe, it, expect } from 'vitest';
import { filterJitterValues, computeAverageResults } from './useDiagnostic.js';

function makeRun(timings, overrides = {}) {
  const stageSum =
    (timings.dnsLookup || 0) +
    (timings.tcpConnection || 0) +
    (timings.tlsHandshake || 0) +
    (timings.ttfb || 0) +
    (timings.dataTransfer || 0);

  return {
    target: {
      url: 'https://example.com',
      protocol: 'https:',
      hostname: 'example.com',
      ip: '93.184.215.14',
      port: 443,
    },
    timings: {
      dnsLookup: timings.dnsLookup ?? 20,
      tcpConnection: timings.tcpConnection ?? 30,
      tlsHandshake: timings.tlsHandshake ?? 40,
      ttfb: timings.ttfb ?? 80,
      dataTransfer: timings.dataTransfer ?? 10,
      totalDuration: timings.totalDuration ?? stageSum,
    },
    metrics: {
      statusCode: 200,
      contentLengthBytes: 2048,
      throughputKbps: 1500,
      httpVersion: '1.1',
      ...(overrides.metrics || {}),
    },
    analysis: overrides.analysis || {
      primaryBottleneck: 'ttfb',
      severity: 'moderate',
      summary: 'Run-level analysis',
      recommendations: ['Run-level recommendation'],
    },
  };
}

describe('filterJitterValues', () => {
  it('preserves all 3 consistent measurements without removing valid values', () => {
    const result = filterJitterValues([20, 22, 24]);

    expect(result.outlierRemoved).toBe(false);
    expect(result.removedValues).toEqual([]);
    expect(result.keptValues).toEqual([20, 22, 24]);
    expect(result.value).toBe(22);
  });

  it('filters out a high-side transient jitter spike in a 3-run sample', () => {
    const result = filterJitterValues([20, 22, 180]);

    expect(result.outlierRemoved).toBe(true);
    expect(result.removedValues).toEqual([180]);
    expect(result.keptValues).toEqual([20, 22]);
    expect(result.value).toBe(21);
  });

  it('filters out a low-side anomaly in a 3-run sample', () => {
    const result = filterJitterValues([5, 48, 50]);

    expect(result.outlierRemoved).toBe(true);
    expect(result.removedValues).toEqual([5]);
    expect(result.keptValues).toEqual([48, 50]);
    expect(result.value).toBe(49);
  });

  it('does not falsely discard small variations below the 15ms floor', () => {
    const result = filterJitterValues([2, 3, 12]);

    expect(result.outlierRemoved).toBe(false);
    expect(result.removedValues).toEqual([]);
    expect(result.value).toBe(5.67);
  });
});

describe('computeAverageResults', () => {
  it('filters jitter spikes and recomputes bottleneck analysis from the final averaged timings', () => {
    // Run 1 has a huge transient DNS spike (260ms) flagged as 'dns'
    const run1 = makeRun(
      { dnsLookup: 260, tcpConnection: 30, tlsHandshake: 35, ttfb: 140, dataTransfer: 10 },
      {
        analysis: {
          primaryBottleneck: 'dns',
          severity: 'critical',
          summary: 'Run 1 transient DNS spike',
          recommendations: ['Old Run 1 DNS recommendation'],
        },
      }
    );

    // Runs 2 & 3 have fast DNS (18ms, 20ms) and consistent slow TTFB (145ms, 150ms)
    const run2 = makeRun({
      dnsLookup: 18,
      tcpConnection: 32,
      tlsHandshake: 36,
      ttfb: 145,
      dataTransfer: 12,
    });
    const run3 = makeRun({
      dnsLookup: 20,
      tcpConnection: 31,
      tlsHandshake: 34,
      ttfb: 150,
      dataTransfer: 11,
    });

    const averaged = computeAverageResults([run1, run2, run3]);

    // DNS spike (260ms) should be filtered out -> average of [18, 20] = 19ms
    expect(averaged.timings.dnsLookup).toBe(19);
    expect(averaged.jitterStats.outliersRemovedCount).toBe(1);
    expect(averaged.jitterStats.filteredStages).toContain('dnsLookup');

    // totalDuration must be >= sum of filtered stages
    const stageSum =
      averaged.timings.dnsLookup +
      averaged.timings.tcpConnection +
      averaged.timings.tlsHandshake +
      averaged.timings.ttfb +
      averaged.timings.dataTransfer;
    expect(averaged.timings.totalDuration).toBeGreaterThanOrEqual(Number(stageSum.toFixed(2)));

    // Analysis must reflect the final filtered averaged timings (TTFB), NOT Run 1's DNS analysis
    expect(averaged.analysis.primaryBottleneck).toBe('ttfb');
    expect(averaged.analysis.summary).not.toContain('Run 1 transient DNS spike');
  });

  it('returns optimal analysis when all filtered averaged stages are within thresholds', () => {
    const run1 = makeRun({ dnsLookup: 15, tcpConnection: 25, tlsHandshake: 30, ttfb: 35, dataTransfer: 10 });
    const run2 = makeRun({ dnsLookup: 16, tcpConnection: 26, tlsHandshake: 28, ttfb: 36, dataTransfer: 11 });
    const run3 = makeRun({ dnsLookup: 14, tcpConnection: 24, tlsHandshake: 29, ttfb: 34, dataTransfer: 9 });

    const averaged = computeAverageResults([run1, run2, run3]);

    expect(averaged.jitterStats.outliersRemovedCount).toBe(0);
    expect(averaged.analysis.primaryBottleneck).toBe('none');
    expect(averaged.analysis.severity).toBe('optimal');
  });
});
