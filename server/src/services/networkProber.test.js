import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { probeUrl } from './networkProber.js';
import { validateTargetUrl } from '../middleware/ssrfValidator.js';

describe('networkProber', () => {
  let server;
  let baseUrl;
  let serverPort;

  before(async () => {
    server = http.createServer((req, res) => {
      if (req.url === '/ok') {
        const body = 'Hello Network Diagnostic Engine!';
        res.writeHead(200, {
          'Content-Type': 'text/plain',
          'Content-Length': Buffer.byteLength(body),
        });
        res.end(body);
        return;
      }

      if (req.url === '/large-declared') {
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'Content-Length': 1024 * 1024, // 1 MB declared
        });
        res.end(Buffer.alloc(1024 * 1024, 'a'));
        return;
      }

      if (req.url === '/large-chunked') {
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
        let sent = 0;
        const chunk = Buffer.alloc(1024, 'b');
        const sendNext = () => {
          if (res.destroyed) return;
          if (sent >= 64) {
            res.end();
            return;
          }
          sent += 1;
          res.write(chunk);
          setImmediate(sendNext);
        };
        sendNext();
        return;
      }

      if (req.url === '/redirect-ok') {
        res.writeHead(302, { Location: '/ok' });
        res.end('Redirecting...');
        return;
      }

      if (req.url === '/redirect-ssrf') {
        res.writeHead(302, { Location: 'http://169.254.169.254/latest/meta-data/' });
        res.end();
        return;
      }

      if (req.url === '/redirect-protocol') {
        res.writeHead(302, { Location: 'file:///etc/passwd' });
        res.end();
        return;
      }

      if (req.url === '/redirect-loop-a') {
        res.writeHead(302, { Location: '/redirect-loop-b' });
        res.end();
        return;
      }

      if (req.url === '/redirect-loop-b') {
        res.writeHead(302, { Location: '/redirect-loop-a' });
        res.end();
        return;
      }

      if (req.url && req.url.startsWith('/redirect-chain/')) {
        const step = Number(req.url.split('/').pop());
        if (step > 0) {
          res.writeHead(302, { Location: `/redirect-chain/${step - 1}` });
          res.end();
          return;
        }
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('chain-complete');
        return;
      }

      res.writeHead(404);
      res.end('Not found');
    });

    await new Promise((resolve) => {
      server.listen(0, '127.0.0.1', () => {
        serverPort = server.address().port;
        baseUrl = `http://127.0.0.1:${serverPort}`;
        resolve();
      });
    });
  });

  after(async () => {
    await new Promise((resolve) => server.close(resolve));
  });

  describe('timing consistency', () => {
    it('includes pre-validated DNS duration in totalDuration and maintains stage consistency', async () => {
      const result = await probeUrl(`${baseUrl}/ok`, {
        validatedIp: '127.0.0.1',
        dnsDuration: 42.5,
      });

      assert.equal(result.metrics.statusCode, 200);
      assert.equal(result.metrics.contentLengthBytes, 32);
      assert.equal(result.timings.dnsLookup, 42.5);
      assert.equal(result.timings.tlsHandshake, 0);

      const stageSum =
        result.timings.dnsLookup +
        result.timings.tcpConnection +
        result.timings.tlsHandshake +
        result.timings.ttfb +
        result.timings.dataTransfer;

      assert.ok(
        result.timings.totalDuration >= 42.5,
        `expected totalDuration (${result.timings.totalDuration}) >= pre-validated DNS (42.5)`
      );
      assert.ok(
        result.timings.totalDuration + 0.02 >= stageSum,
        `expected totalDuration (${result.timings.totalDuration}) >= sum of stages (${stageSum})`
      );
    });

    it('measures DNS directly when validatedIp is not supplied and keeps totalDuration consistent', async () => {
      const result = await probeUrl(`${baseUrl}/ok`);

      assert.equal(result.metrics.statusCode, 200);
      assert.ok(result.timings.dnsLookup >= 0);
      const stageSum =
        result.timings.dnsLookup +
        result.timings.tcpConnection +
        result.timings.tlsHandshake +
        result.timings.ttfb +
        result.timings.dataTransfer;

      assert.ok(
        result.timings.totalDuration + 0.02 >= stageSum,
        `expected totalDuration (${result.timings.totalDuration}) >= sum of stages (${stageSum})`
      );
    });
  });

  describe('response-size protection (#6)', () => {
    it('allows normal responses within maxResponseBytes', async () => {
      const result = await probeUrl(`${baseUrl}/ok`, {
        validatedIp: '127.0.0.1',
        dnsDuration: 1,
        maxResponseBytes: 1024,
      });

      assert.equal(result.metrics.statusCode, 200);
      assert.equal(result.metrics.contentLengthBytes, 32);
    });

    it('rejects responses whose Content-Length header exceeds maxResponseBytes', async () => {
      await assert.rejects(
        () =>
          probeUrl(`${baseUrl}/large-declared`, {
            validatedIp: '127.0.0.1',
            dnsDuration: 1,
            maxResponseBytes: 1024,
          }),
        (err) => {
          assert.equal(err.code, 'RESPONSE_TOO_LARGE');
          assert.equal(err.status, 413);
          return true;
        }
      );
    });

    it('stops streaming chunked responses as soon as maxResponseBytes is exceeded', async () => {
      await assert.rejects(
        () =>
          probeUrl(`${baseUrl}/large-chunked`, {
            validatedIp: '127.0.0.1',
            dnsDuration: 1,
            maxResponseBytes: 4096, // 4 KB limit vs 64 KB chunked stream
          }),
        (err) => {
          assert.equal(err.code, 'RESPONSE_TOO_LARGE');
          assert.equal(err.status, 413);
          return true;
        }
      );
    });
  });

  describe('SSRF-safe redirect handling (#7)', () => {
    it('validates and follows safe redirects with DNS pinning', async () => {
      const validatedUrls = [];
      const mockSafeRedirectValidator = async (nextUrl) => {
        validatedUrls.push(nextUrl);
        const parsed = new URL(nextUrl);
        return {
          normalizedUrl: parsed.href,
          hostname: parsed.hostname,
          ip: '127.0.0.1',
          dnsDuration: 5.5,
        };
      };

      const result = await probeUrl(`${baseUrl}/redirect-ok`, {
        validatedIp: '127.0.0.1',
        dnsDuration: 4.5,
        validateRedirect: mockSafeRedirectValidator,
      });

      assert.equal(validatedUrls.length, 1);
      assert.equal(validatedUrls[0], `${baseUrl}/ok`);
      assert.equal(result.metrics.statusCode, 200);
      assert.equal(result.target.url, `${baseUrl}/ok`);
      assert.equal(result.target.redirectCount, 1);
      assert.equal(result.target.redirects.length, 1);
      assert.equal(result.timings.dnsLookup, 10);
    });

    it('blocks redirects targeting private or cloud metadata IPs using real SSRF validator', async () => {
      await assert.rejects(
        () =>
          probeUrl(`${baseUrl}/redirect-ssrf`, {
            validatedIp: '127.0.0.1',
            dnsDuration: 1,
            validateRedirect: validateTargetUrl,
          }),
        (err) => {
          assert.equal(err.code, 'SSRF_BLOCKED');
          assert.equal(err.status, 403);
          return true;
        }
      );
    });

    it('blocks redirects to unsupported protocols using real SSRF validator', async () => {
      await assert.rejects(
        () =>
          probeUrl(`${baseUrl}/redirect-protocol`, {
            validatedIp: '127.0.0.1',
            dnsDuration: 1,
            validateRedirect: validateTargetUrl,
          }),
        (err) => {
          assert.equal(err.code, 'UNSUPPORTED_PROTOCOL');
          assert.equal(err.status, 400);
          return true;
        }
      );
    });

    it('detects and rejects redirect loops', async () => {
      const allowLocalLoop = async (nextUrl) => {
        const parsed = new URL(nextUrl);
        return {
          normalizedUrl: parsed.href,
          hostname: parsed.hostname,
          ip: '127.0.0.1',
          dnsDuration: 1,
        };
      };

      await assert.rejects(
        () =>
          probeUrl(`${baseUrl}/redirect-loop-a`, {
            validatedIp: '127.0.0.1',
            dnsDuration: 1,
            validateRedirect: allowLocalLoop,
          }),
        (err) => {
          assert.equal(err.code, 'REDIRECT_LOOP');
          assert.equal(err.status, 502);
          return true;
        }
      );
    });

    it('enforces maxRedirects limit', async () => {
      const allowLocalChain = async (nextUrl) => {
        const parsed = new URL(nextUrl);
        return {
          normalizedUrl: parsed.href,
          hostname: parsed.hostname,
          ip: '127.0.0.1',
          dnsDuration: 1,
        };
      };

      await assert.rejects(
        () =>
          probeUrl(`${baseUrl}/redirect-chain/4`, {
            validatedIp: '127.0.0.1',
            dnsDuration: 1,
            maxRedirects: 2,
            validateRedirect: allowLocalChain,
          }),
        (err) => {
          assert.equal(err.code, 'TOO_MANY_REDIRECTS');
          assert.equal(err.status, 502);
          return true;
        }
      );
    });
  });
});
