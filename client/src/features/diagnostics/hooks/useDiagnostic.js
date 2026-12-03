import { useState, useRef, useCallback } from 'react';

const MIN_OUTLIER_DELTA_MS = 15;
const OUTLIER_GAP_RATIO = 2.5;
const OUTLIER_MEDIAN_RATIO = 0.5;

const STAGE_RULES = {
  DNS_ABSOLUTE_THRESHOLD_MS: 100,
  DNS_TOTAL_RATIO_THRESHOLD: 0.25,
  TCP_THRESHOLD_MS: 200,
  TLS_TO_TCP_RATIO_THRESHOLD: 1.5,
  TTFB_TOTAL_RATIO_THRESHOLD: 0.4,
  DOWNLOAD_MIN_PAYLOAD_BYTES: 100 * 1024,
  DOWNLOAD_MIN_THROUGHPUT_KBPS: 1000,
  CRITICAL_TOTAL_RATIO_THRESHOLD: 0.5,
};

const STAGE_NAMES = {
  dns: 'DNS lookup',
  tcp: 'TCP connection',
  tls: 'TLS negotiation',
  ttfb: 'TTFB',
  dataTransfer: 'Content download',
};

const STAGE_RECOMMENDATIONS = {
  dns: 'Evaluate resolver latency and DNS caching; review authoritative DNS and CDN DNS configuration.',
  tcp: 'Investigate network distance and routing; consider connection reuse where appropriate.',
  tls: 'Review TLS configuration and handshake overhead; consider session resumption.',
  ttfb: 'Investigate backend processing, database queries, caching, and server-side rendering.',
  dataTransfer: 'Consider response compression, payload optimization, CDN delivery, and available bandwidth.',
};

function round2(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return 0;
  }
  return Number(value.toFixed(2));
}

function mean(values) {
  if (!values.length) return 0;
  const total = values.reduce((acc, v) => acc + v, 0);
  return total / values.length;
}

function medianOfSorted(sorted) {
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) {
    return sorted[mid];
  }
  return (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * Filters transient network jitter / outlier spikes from a series of stage timing samples
 * while preserving all valid consistent measurements.
 *
 * - For < 3 samples: returns the arithmetic mean.
 * - For 3 samples: compares the closer pair against the farthest sample; removes a single
 *   extreme spike only when it exceeds both a relative gap ratio (2.5x) and an absolute/median
 *   significance floor (>= max(15ms, 50% of median)).
 * - For > 3 samples: uses MAD (Median Absolute Deviation) Modified Z-Score filtering.
 *
 * @param {number[]} rawValues
 * @returns {{ value: number, keptValues: number[], removedValues: number[], outlierRemoved: boolean }}
 */
export function filterJitterValues(rawValues) {
  const valid = (Array.isArray(rawValues) ? rawValues : [])
    .filter((v) => typeof v === 'number' && Number.isFinite(v) && v >= 0);

  if (valid.length === 0) {
    return { value: 0, keptValues: [], removedValues: [], outlierRemoved: false };
  }

  if (valid.length < 3) {
    return {
      value: round2(mean(valid)),
      keptValues: valid,
      removedValues: [],
      outlierRemoved: false,
    };
  }

  const sorted = [...valid].sort((a, b) => a - b);

  if (sorted.length === 3) {
    const [low, mid, high] = sorted;
    const lowGap = mid - low;
    const highGap = high - mid;
    const thresholdFloor = Math.max(MIN_OUTLIER_DELTA_MS, mid * OUTLIER_MEDIAN_RATIO);

    // Check high-side jitter spike (most common: cold start or transient packet loss)
    if (highGap >= thresholdFloor && highGap > lowGap * OUTLIER_GAP_RATIO) {
      return {
        value: round2(mean([low, mid])),
        keptValues: [low, mid],
        removedValues: [high],
        outlierRemoved: true,
      };
    }

    // Check low-side anomaly (e.g., single cached/aborted fast anomaly vs two consistent runs)
    if (lowGap >= thresholdFloor && lowGap > highGap * OUTLIER_GAP_RATIO) {
      return {
        value: round2(mean([mid, high])),
        keptValues: [mid, high],
        removedValues: [low],
        outlierRemoved: true,
      };
    }

    return {
      value: round2(mean(sorted)),
      keptValues: sorted,
      removedValues: [],
      outlierRemoved: false,
    };
  }

  // General N > 3: MAD-based Modified Z-Score
  const med = medianOfSorted(sorted);
  const absDevs = sorted.map((v) => Math.abs(v - med)).sort((a, b) => a - b);
  const mad = medianOfSorted(absDevs);
  const thresholdFloor = Math.max(MIN_OUTLIER_DELTA_MS, med * OUTLIER_MEDIAN_RATIO);

  const keptValues = [];
  const removedValues = [];

  for (const v of sorted) {
    const deviation = Math.abs(v - med);
    const isOutlier =
      mad === 0
        ? deviation >= thresholdFloor
        : deviation >= thresholdFloor && (0.6745 * deviation) / mad > 3.5;

    if (isOutlier) {
      removedValues.push(v);
    } else {
      keptValues.push(v);
    }
  }

  if (keptValues.length === 0) {
    return {
      value: round2(mean(sorted)),
      keptValues: sorted,
      removedValues: [],
      outlierRemoved: false,
    };
  }

  return {
    value: round2(mean(keptValues)),
    keptValues,
    removedValues,
    outlierRemoved: removedValues.length > 0,
  };
}

/**
 * Evaluates deterministic V1 bottleneck heuristics on the final filtered averaged timings,
 * matching server/src/services/bottleneckAnalyzer.js.
 */
function analyzeAveragedBottlenecks(timings, metrics, runCount) {
  const { dnsLookup, tcpConnection, tlsHandshake, ttfb, dataTransfer, totalDuration } = timings;
  const { contentLengthBytes, throughputKbps } = metrics;

  const getPct = (dur) => (totalDuration > 0 ? (dur / totalDuration) * 100 : 0);
  const flagged = [];

  const addFlagged = (key, duration) => {
    if (duration > 0) {
      flagged.push({
        key,
        name: STAGE_NAMES[key],
        duration,
        percentage: getPct(duration),
      });
    }
  };

  if (
    dnsLookup > 0 &&
    (dnsLookup > STAGE_RULES.DNS_ABSOLUTE_THRESHOLD_MS ||
      getPct(dnsLookup) > STAGE_RULES.DNS_TOTAL_RATIO_THRESHOLD * 100)
  ) {
    addFlagged('dns', dnsLookup);
  }

  if (tcpConnection > STAGE_RULES.TCP_THRESHOLD_MS) {
    addFlagged('tcp', tcpConnection);
  }

  if (
    tlsHandshake > 0 &&
    tcpConnection >= 0 &&
    tlsHandshake > tcpConnection * STAGE_RULES.TLS_TO_TCP_RATIO_THRESHOLD
  ) {
    addFlagged('tls', tlsHandshake);
  }

  if (ttfb > 0 && getPct(ttfb) > STAGE_RULES.TTFB_TOTAL_RATIO_THRESHOLD * 100) {
    addFlagged('ttfb', ttfb);
  }

  if (
    dataTransfer > 0 &&
    contentLengthBytes >= STAGE_RULES.DOWNLOAD_MIN_PAYLOAD_BYTES &&
    throughputKbps < STAGE_RULES.DOWNLOAD_MIN_THROUGHPUT_KBPS
  ) {
    addFlagged('dataTransfer', dataTransfer);
  }

  if (flagged.length === 0) {
    return {
      primaryBottleneck: 'none',
      severity: 'optimal',
      summary: `No major network bottlenecks detected across ${runCount} jitter-filtered runs (average ${totalDuration}ms).`,
      recommendations: [
        'All measured connection and response stages remained within expected performance thresholds across repeated runs.',
      ],
    };
  }

  // Pick the longest flagged stage (ties broken in fixed stage order)
  const primary = flagged.reduce((best, curr) => (curr.duration > best.duration ? curr : best), flagged[0]);
  const pctFormatted = Number(primary.percentage.toFixed(1));
  const severity =
    primary.percentage > STAGE_RULES.CRITICAL_TOTAL_RATIO_THRESHOLD * 100 ? 'critical' : 'moderate';

  return {
    primaryBottleneck: primary.key,
    severity,
    summary: `${primary.name} averaged ${primary.duration}ms (${pctFormatted}% of ${totalDuration}ms total) across ${runCount} jitter-filtered runs.`,
    recommendations: flagged.map((stage) => STAGE_RECOMMENDATIONS[stage.key]),
  };
}

/**
 * Computes jitter-filtered stage timings, metrics, and fresh bottleneck analysis
 * across multiple diagnostic runs.
 */
export function computeAverageResults(runs) {
  if (!runs || runs.length === 0) return null;
  if (runs.length === 1) return runs[0];

  const count = runs.length;
  const base = runs[0];

  const dnsFilter = filterJitterValues(runs.map((r) => r.timings?.dnsLookup ?? 0));
  const tcpFilter = filterJitterValues(runs.map((r) => r.timings?.tcpConnection ?? 0));
  const tlsFilter = filterJitterValues(runs.map((r) => r.timings?.tlsHandshake ?? 0));
  const ttfbFilter = filterJitterValues(runs.map((r) => r.timings?.ttfb ?? 0));
  const transferFilter = filterJitterValues(runs.map((r) => r.timings?.dataTransfer ?? 0));
  const totalFilter = filterJitterValues(runs.map((r) => r.timings?.totalDuration ?? 0));

  const stageSum = round2(
    dnsFilter.value +
      tcpFilter.value +
      tlsFilter.value +
      ttfbFilter.value +
      transferFilter.value
  );

  // Keep totalDuration consistent with the filtered individual stages
  const consistentTotal = round2(Math.max(totalFilter.value, stageSum));

  const avgTimings = {
    dnsLookup: dnsFilter.value,
    tcpConnection: tcpFilter.value,
    tlsHandshake: tlsFilter.value,
    ttfb: ttfbFilter.value,
    dataTransfer: transferFilter.value,
    totalDuration: consistentTotal,
  };

  const sumContentLength = runs.reduce((acc, r) => acc + (r.metrics?.contentLengthBytes || 0), 0);
  const throughputFilter = filterJitterValues(runs.map((r) => r.metrics?.throughputKbps ?? 0));

  const avgMetrics = {
    statusCode: base.metrics.statusCode,
    contentLengthBytes: Math.round(sumContentLength / count),
    throughputKbps: throughputFilter.value,
    httpVersion: base.metrics.httpVersion,
  };

  const filteredStages = [];
  if (dnsFilter.outlierRemoved) filteredStages.push('dnsLookup');
  if (tcpFilter.outlierRemoved) filteredStages.push('tcpConnection');
  if (tlsFilter.outlierRemoved) filteredStages.push('tlsHandshake');
  if (ttfbFilter.outlierRemoved) filteredStages.push('ttfb');
  if (transferFilter.outlierRemoved) filteredStages.push('dataTransfer');

  const analysis = analyzeAveragedBottlenecks(avgTimings, avgMetrics, count);

  return {
    ...base,
    isMultiRun: true,
    runCount: count,
    runs: runs,
    timings: avgTimings,
    metrics: avgMetrics,
    analysis,
    jitterStats: {
      method: 'mad-outlier-filter',
      outliersRemovedCount: filteredStages.length,
      filteredStages,
    },
  };
}

/**
 * Custom React hook managing single and multi-run diagnostic probes.
 */
export function useDiagnostic() {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const [progress, setProgress] = useState(null); // { current: 1, total: 3 }
  const abortControllerRef = useRef(null);

  const runSingle = async (targetUrl, signal) => {
    const response = await fetch('/api/diagnose', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: targetUrl }),
      signal: signal,
    });

    const json = await response.json();
    if (!response.ok) {
      throw new Error(json.message || `Request failed with status ${response.status}`);
    }
    return json;
  };

  const run = useCallback(async (targetUrl, options = {}) => {
    const totalRuns = options.runs || 1;

    // Cancel any previous in-flight diagnostic request
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
    }

    const controller = new AbortController();
    abortControllerRef.current = controller;

    setLoading(true);
    setError(null);
    setProgress({ current: 1, total: totalRuns });

    const collectedRuns = [];

    try {
      for (let i = 1; i <= totalRuns; i++) {
        setProgress({ current: i, total: totalRuns });
        const runResult = await runSingle(targetUrl, controller.signal);
        collectedRuns.push(runResult);

        // Small 250ms pause between runs to allow socket teardown
        if (i < totalRuns) {
          await new Promise((resolve) => setTimeout(resolve, 250));
        }
      }

      const finalData = totalRuns > 1
        ? computeAverageResults(collectedRuns)
        : collectedRuns[0];

      setData(finalData);
      setLoading(false);
      setProgress(null);
      return finalData;
    } catch (err) {
      if (err.name === 'AbortError') {
        console.log('Diagnostic request cancelled');
        return null;
      }

      setError(err.message || 'An error occurred during network analysis.');
      setLoading(false);
      setProgress(null);
      throw err;
    }
  }, []);

  const reset = useCallback(() => {
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
    }
    setData(null);
    setLoading(false);
    setError(null);
    setProgress(null);
  }, []);

  return {
    data,
    loading,
    error,
    progress,
    run,
    reset,
  };
}

export default useDiagnostic;
