import { describe, it, expect } from 'vitest';
import { isLoopbackHostname } from '../../lib/loopback-host.js';

describe('isLoopbackHostname', () => {
  describe('the plain spellings', () => {
    it.each(['localhost', 'LOCALHOST', '127.0.0.1'])('%s', (host) => {
      expect(isLoopbackHostname(host)).toBe(true);
    });
  });

  describe('the other loopback spellings', () => {
    it.each([
      ['bracketed IPv6, exactly as new URL() emits it', '[::1]'],
      ['bare IPv6', '::1'],
      ['IPv6 written out in full', '0:0:0:0:0:0:0:1'],
      ['IPv6 written out in full, bracketed', '[0:0:0:0:0:0:0:1]'],
      ['zero-padded IPv6', '0000:0000:0000:0000:0000:0000:0000:0001'],
      ['IPv4-mapped loopback, dotted', '::ffff:127.0.0.1'],
      ['IPv4-mapped loopback, as WHATWG normalizes it', '[::ffff:7f00:1]'],
      ['the rest of 127.0.0.0/8', '127.0.0.2'],
      ['127.x at the far end of the block', '127.255.255.254'],
      ['a .localhost subdomain (RFC 6761)', 'app.localhost'],
    ])('%s → %s', (_label, host) => {
      expect(isLoopbackHostname(host)).toBe(true);
    });
  });

  describe('genuinely remote hosts stay allowed', () => {
    it.each([
      'example.com',
      'mcp.acme.dev',
      'example.com',
      'localhost.evil.com',
      'notlocalhost',
      'my-localhost-proxy.dev',
      '128.0.0.1',
      '126.255.255.255',
      '10.0.0.1',
      '192.168.1.1',
      '8.8.8.8',
      '[2001:4860:4860::8888]',
      '[fe80::1]',
      '[::2]',
      '[::]',
    ])('%s', (host) => {
      expect(isLoopbackHostname(host)).toBe(false);
    });
  });

  describe('degenerate input never throws and never says "loopback"', () => {
    it.each(['', '   ', ':::', '[', ']', '[]', 'not:an:address', '999.0.0.1', '127.0.0'])(
      '%s',
      (host) => {
        expect(isLoopbackHostname(host)).toBe(false);
      },
    );
  });

  it('matches what new URL() actually hands the callers', () => {
    // Both call sites pass `new URL(x).hostname`,
    // so this is the shape the guard has to recognise.
    for (const url of [
      'https://[::1]/cb',
      'http://[0:0:0:0:0:0:0:1]:8001',
      'https://[::ffff:127.0.0.1]/cb',
      'http://127.0.0.1:3000',
      'http://localhost:1420/cb',
    ]) {
      expect(isLoopbackHostname(new URL(url).hostname), url).toBe(true);
    }
    for (const url of ['https://example.com/cb', 'https://[2001:db8::1]/cb']) {
      expect(isLoopbackHostname(new URL(url).hostname), url).toBe(false);
    }
  });
});
