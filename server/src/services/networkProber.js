import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import { URL } from 'node:url';
import { now, diffMs } from '../utils/timer.js';
import {
  MAX_RESPONSE_BYTES,
  MAX_REDIRECTS,
  validateTargetUrl
} from '../middleware/ssrfValidator.js';

const REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308]);

function roundMs(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return 0;
  }
  return Number(value.toFixed(2));
}

function createProbeError(code, message, status = 502) {
  const err = new Error(message);
  err.code = code;
  err.status = status;
  return err;
}

/**
 * Executes a single HTTP/HTTPS hop with strict DNS pinning, stage timing isolation,
 * and streaming response-size enforcement.
 */
async function probeSingleHop(targetUrl, options = {}) {
  const timeoutMs = options.timeout || 10000;
  const maxResponseBytes =
    typeof options.maxResponseBytes === 'number' && options.maxResponseBytes > 0
      ? options.maxResponseBytes
      : MAX_RESPONSE_BYTES;
  const followRedirects = options.followRedirects !== false;

  // 1. Parse and validate URL
  let parsedUrl;
  try {
    parsedUrl = new URL(targetUrl);
  } catch (err) {
    throw createProbeError('INVALID_URL', `Invalid URL format: ${err.message}`, 400);
  }

  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    throw createProbeError(
      'UNSUPPORTED_PROTOCOL',
      `Unsupported protocol: ${parsedUrl.protocol}. Only http: and https: are allowed.`,
      400
    );
  }

  const isHttps = parsedUrl.protocol === 'https:';
  const port = parsedUrl.port ? parseInt(parsedUrl.port, 10) : (isHttps ? 443 : 80);
  const hostname = parsedUrl.hostname;
  const requestStart = now();

  // 2. Resolve DNS (or reuse pre-validated IP from SSRF validator)
  let resolvedIp = options.validatedIp;
  let dnsDuration = options.dnsDuration;
  const usedPreValidatedDns = Boolean(resolvedIp);

  if (!resolvedIp) {
    const dnsStart = now();
    try {
      const lookupResult = await dns.lookup(hostname);
      resolvedIp = lookupResult.address;
      dnsDuration = diffMs(dnsStart);
    } catch (dnsErr) {
      throw createProbeError(
        'DNS_RESOLUTION_FAILED',
        `DNS Resolution failed for "${hostname}": ${dnsErr.code || dnsErr.message}`,
        502
      );
    }
  } else if (typeof dnsDuration !== 'number' || !Number.isFinite(dnsDuration) || dnsDuration < 0) {
    dnsDuration = 0;
  }

  // 3. Measure TCP, TLS, TTFB, and Data Transfer
  return new Promise((resolve, reject) => {
    let tcpStart = 0n;
    let tcpEnd = 0n;
    let tcpDuration = 0;
    let tlsStart = 0n;
    let tlsEnd = 0n;
    let tlsDuration = 0;
    let finishTime = 0n;
    let ttfbDuration = 0;
    let downloadStart = 0n;
    let downloadDuration = 0;
    let totalBytes = 0;
    let isFinished = false;

    const fail = (err) => {
      if (isFinished) return;
      isFinished = true;
      reject(err);
    };

    const requestOptions = {
      protocol: parsedUrl.protocol,
      hostname: parsedUrl.hostname,
      port: port,
      path: (parsedUrl.pathname || '/') + (parsedUrl.search || ''),
      method: 'GET',
      headers: {
        'User-Agent': 'NetworkDiagnosticEngine/1.0 (Capstone Diagnostic Tool)',
        'Accept': '*/*',
        'Connection': 'close', // Do not reuse socket; we want a fresh connection measurement
      },
      // Pin socket connection to the pre-validated IP, eliminating DNS rebinding (TOCTOU)
      lookup: (targetHost, lookupOpts, callback) => {
        const family = resolvedIp.includes(':') ? 6 : 4;
        if (lookupOpts && lookupOpts.all) {
          callback(null, [{ address: resolvedIp, family }]);
        } else {
          callback(null, resolvedIp, family);
        }
      },
    };

    const client = isHttps ? https : http;
    const req = client.request(requestOptions);

    // Timeout guard
    req.setTimeout(timeoutMs, () => {
      const timeoutErr = createProbeError(
        'REQUEST_TIMEOUT',
        `Request timed out after ${timeoutMs}ms`,
        504
      );
      req.destroy(timeoutErr);
      fail(timeoutErr);
    });

    req.on('socket', (socket) => {
      tcpStart = now();

      // Socket is connecting (TCP 3-way handshake)
      socket.on('connect', () => {
        tcpEnd = now();
        tcpDuration = diffMs(tcpStart);
        if (isHttps) {
          tlsStart = tcpEnd;
        }
      });

      // If HTTPS, TLS handshake completes on 'secureConnect'
      // Note: servername (SNI) and certificate validation automatically use parsedUrl.hostname
      if (isHttps) {
        socket.on('secureConnect', () => {
          tlsEnd = now();
          tlsDuration = tlsStart !== 0n ? diffMs(tlsStart) : 0;
        });
      }
    });

    // Request flushed to socket
    req.on('finish', () => {
      finishTime = now();
    });

    // First byte of response received
    req.on('response', (res) => {
      const responseStart = now();

      // Ensure TTFB only measures waiting time after connection/TLS AND request flush
      const handshakeEnd = isHttps ? (tlsEnd || tcpEnd) : tcpEnd;
      const effectiveTtfbStart =
        finishTime > handshakeEnd ? finishTime : (handshakeEnd || finishTime);
      ttfbDuration = effectiveTtfbStart !== 0n ? Number(responseStart - effectiveTtfbStart) / 1e6 : 0;
      if (ttfbDuration < 0) ttfbDuration = 0;

      // Handle HTTP redirects without buffering redirect bodies
      if (
        followRedirects &&
        REDIRECT_STATUS_CODES.has(res.statusCode) &&
        typeof res.headers.location === 'string' &&
        res.headers.location.trim() !== ''
      ) {
        if (isFinished) return;
        isFinished = true;
        const locationHeader = res.headers.location.trim();
        res.resume();
        res.destroy();

        const elapsedInProber = diffMs(requestStart);
        const hopDns = roundMs(dnsDuration);
        const hopTcp = roundMs(tcpDuration);
        const hopTls = roundMs(tlsDuration);
        const hopTtfb = roundMs(ttfbDuration);
        const measuredHopTotal = usedPreValidatedDns ? hopDns + elapsedInProber : elapsedInProber;
        const stageSum = hopDns + hopTcp + hopTls + hopTtfb;
        const hopTotal = roundMs(Math.max(measuredHopTotal, stageSum));

        resolve({
          isRedirect: true,
          statusCode: res.statusCode,
          location: locationHeader,
          timings: {
            dnsLookup: hopDns,
            tcpConnection: hopTcp,
            tlsHandshake: hopTls,
            ttfb: hopTtfb,
            dataTransfer: 0,
            totalDuration: hopTotal,
          },
        });
        return;
      }

      // Early Content-Length check before streaming any body bytes
      const rawContentLength = res.headers['content-length'];
      if (rawContentLength !== undefined) {
        const declaredLength = Number(rawContentLength);
        if (Number.isFinite(declaredLength) && declaredLength > maxResponseBytes) {
          const sizeErr = createProbeError(
            'RESPONSE_TOO_LARGE',
            `Response size (${declaredLength} bytes) exceeds the maximum allowed limit of ${maxResponseBytes} bytes.`,
            413
          );
          isFinished = true;
          res.destroy();
          req.destroy();
          reject(sizeErr);
          return;
        }
      }

      downloadStart = responseStart;

      res.on('data', (chunk) => {
        if (isFinished) return;
        totalBytes += chunk.length;

        // Enforce streaming response size cap immediately without buffering
        if (totalBytes > maxResponseBytes) {
          const sizeErr = createProbeError(
            'RESPONSE_TOO_LARGE',
            `Response body exceeded the maximum allowed limit of ${maxResponseBytes} bytes.`,
            413
          );
          isFinished = true;
          res.destroy();
          req.destroy();
          reject(sizeErr);
        }
      });

      res.on('end', () => {
        if (isFinished) return;
        isFinished = true;

        downloadDuration = downloadStart !== 0n ? diffMs(downloadStart) : 0;
        const elapsedInProber = diffMs(requestStart);

        const finalDns = roundMs(dnsDuration);
        const finalTcp = roundMs(tcpDuration);
        const finalTls = roundMs(tlsDuration);
        const finalTtfb = roundMs(ttfbDuration);
        const finalDownload = roundMs(downloadDuration);

        // Include pre-validated DNS duration when DNS ran in middleware prior to probeUrl
        const measuredTotal = usedPreValidatedDns ? finalDns + elapsedInProber : elapsedInProber;
        const stageSum = finalDns + finalTcp + finalTls + finalTtfb + finalDownload;
        const totalDuration = roundMs(Math.max(measuredTotal, stageSum));

        // Throughput calculation: (Bytes * 8) / (downloadDuration in ms) = Kbps
        let throughputKbps = 0;
        if (downloadDuration > 0 && totalBytes > 0) {
          throughputKbps = Number(((totalBytes * 8) / downloadDuration).toFixed(2));
        }

        resolve({
          isRedirect: false,
          result: {
            target: {
              url: targetUrl,
              protocol: parsedUrl.protocol,
              hostname: hostname,
              ip: resolvedIp,
              port: port,
            },
            timings: {
              dnsLookup: finalDns,
              tcpConnection: finalTcp,
              tlsHandshake: finalTls,
              ttfb: finalTtfb,
              dataTransfer: finalDownload,
              totalDuration: totalDuration,
            },
            metrics: {
              statusCode: res.statusCode,
              contentLengthBytes: totalBytes,
              throughputKbps: throughputKbps,
              httpVersion: res.httpVersion,
            },
          },
        });
      });

      res.on('error', (resErr) => {
        fail(createProbeError('RESPONSE_STREAM_ERROR', `Response streaming error: ${resErr.message}`, 502));
      });
    });

    req.on('error', (reqErr) => {
      if (reqErr && reqErr.code && reqErr.status) {
        fail(reqErr);
        return;
      }
      fail(createProbeError('CONNECTION_FAILED', `Connection failed: ${reqErr.code || reqErr.message}`, 502));
    });

    // Send the request
    req.end();
  });
}

/**
 * Probes a given URL to measure stage-by-stage network timings:
 * - DNS Lookup
 * - TCP Connection
 * - TLS Handshake (HTTPS only)
 * - Time to First Byte (TTFB)
 * - Data Transfer
 * - Total Duration & Throughput
 *
 * Supports:
 * - Pre-validated IP injection to prevent DNS Rebinding (TOCTOU) attacks
 * - Streaming response-size enforcement without buffering
 * - SSRF-validated redirect handling with DNS pinning on every hop
 *
 * @param {string} targetUrl - URL to probe (must start with http:// or https://)
 * @param {object} [options]
 * @param {string} [options.validatedIp] - Pre-validated safe destination IP from SSRF middleware
 * @param {number} [options.dnsDuration] - Pre-measured DNS resolution duration in ms
 * @param {number} [options.timeout=10000] - Per-hop timeout in milliseconds
 * @param {number} [options.maxResponseBytes] - Maximum allowed response body bytes
 * @param {number} [options.maxRedirects] - Maximum number of redirects to follow
 * @param {boolean} [options.followRedirects=true] - Whether to follow 3xx redirects
 * @param {Function} [options.validateRedirect] - Async SSRF validator for redirect destinations
 * @returns {Promise<object>} Probe results matching the shared API contract
 */
export async function probeUrl(targetUrl, options = {}) {
  const maxRedirects =
    typeof options.maxRedirects === 'number' && options.maxRedirects >= 0
      ? options.maxRedirects
      : MAX_REDIRECTS;
  const validateRedirect =
    typeof options.validateRedirect === 'function' ? options.validateRedirect : validateTargetUrl;

  let currentUrl = targetUrl;
  let currentIp = options.validatedIp;
  let currentDnsDuration = options.dnsDuration;
  let redirectCount = 0;
  const visitedUrls = new Set([currentUrl]);
  const redirects = [];

  const accumulatedTimings = {
    dnsLookup: 0,
    tcpConnection: 0,
    tlsHandshake: 0,
    ttfb: 0,
    dataTransfer: 0,
    totalDuration: 0,
  };

  while (true) {
    const hop = await probeSingleHop(currentUrl, {
      ...options,
      validatedIp: currentIp,
      dnsDuration: currentDnsDuration,
    });

    if (!hop.isRedirect) {
      const finalResult = hop.result;

      // If redirects occurred, aggregate timings across all hops so totalDuration remains consistent
      if (redirectCount > 0) {
        const dnsLookup = roundMs(accumulatedTimings.dnsLookup + finalResult.timings.dnsLookup);
        const tcpConnection = roundMs(accumulatedTimings.tcpConnection + finalResult.timings.tcpConnection);
        const tlsHandshake = roundMs(accumulatedTimings.tlsHandshake + finalResult.timings.tlsHandshake);
        const ttfb = roundMs(accumulatedTimings.ttfb + finalResult.timings.ttfb);
        const dataTransfer = roundMs(accumulatedTimings.dataTransfer + finalResult.timings.dataTransfer);
        const stageSum = dnsLookup + tcpConnection + tlsHandshake + ttfb + dataTransfer;
        const summedTotal = accumulatedTimings.totalDuration + finalResult.timings.totalDuration;
        const totalDuration = roundMs(Math.max(summedTotal, stageSum));

        finalResult.timings = {
          dnsLookup,
          tcpConnection,
          tlsHandshake,
          ttfb,
          dataTransfer,
          totalDuration,
        };
        finalResult.target.redirectCount = redirectCount;
        finalResult.target.redirects = redirects;
      }

      return finalResult;
    }

    // Redirect encountered: enforce hop limit
    if (redirectCount >= maxRedirects) {
      throw createProbeError(
        'TOO_MANY_REDIRECTS',
        `Request exceeded maximum allowed redirect limit of ${maxRedirects}.`,
        502
      );
    }

    // Resolve relative or absolute redirect target
    let resolvedRedirectUrl;
    try {
      resolvedRedirectUrl = new URL(hop.location, currentUrl).href;
    } catch {
      throw createProbeError(
        'INVALID_REDIRECT_URL',
        `Server returned an invalid redirect Location header: "${hop.location}".`,
        502
      );
    }

    // Re-validate every redirect target through full SSRF rules + DNS resolution
    const validatedNext = await validateRedirect(resolvedRedirectUrl);

    if (visitedUrls.has(validatedNext.normalizedUrl)) {
      throw createProbeError(
        'REDIRECT_LOOP',
        `Redirect loop detected while following redirect to ${validatedNext.normalizedUrl}.`,
        502
      );
    }

    // Accumulate hop timings
    accumulatedTimings.dnsLookup += hop.timings.dnsLookup;
    accumulatedTimings.tcpConnection += hop.timings.tcpConnection;
    accumulatedTimings.tlsHandshake += hop.timings.tlsHandshake;
    accumulatedTimings.ttfb += hop.timings.ttfb;
    accumulatedTimings.dataTransfer += hop.timings.dataTransfer;
    accumulatedTimings.totalDuration += hop.timings.totalDuration;

    redirects.push({
      from: currentUrl,
      to: validatedNext.normalizedUrl,
      statusCode: hop.statusCode,
    });

    visitedUrls.add(validatedNext.normalizedUrl);
    currentUrl = validatedNext.normalizedUrl;
    currentIp = validatedNext.ip;
    currentDnsDuration = validatedNext.dnsDuration;
    redirectCount += 1;
  }
}

export default {
  probeUrl,
};
