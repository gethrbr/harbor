// Where a run points once the sign-in saves its server:
// the environment when set, then the saved sign-in, then production.

import { describe, expect, it } from 'vitest';

import {
  DEFAULT_LOCAL_SERVER,
  NotALocalServerError,
  initEndpoints,
  localEndpoints,
  resolveEndpoints,
  resolveEndpointsWithSaved,
} from '../endpoints.js';

const PROD = resolveEndpoints({});
const LOCAL = localEndpoints(DEFAULT_LOCAL_SERVER);

describe('resolveEndpointsWithSaved', () => {
  it('is production with no sign-in and nothing exported', () => {
    expect(resolveEndpointsWithSaved(null, {})).toEqual(PROD);
  });

  it('resolves a cloud sign-in to production', () => {
    expect(resolveEndpointsWithSaved({ ...PROD }, {})).toEqual(PROD);
  });

  it('takes production for any URL the saved file leaves out', () => {
    expect(resolveEndpointsWithSaved({ apiUrl: PROD.apiUrl }, {})).toEqual(PROD);
  });

  it('keeps a machine signed in to the local app on it with nothing exported', () => {
    expect(resolveEndpointsWithSaved({ ...LOCAL }, {})).toEqual(LOCAL);
  });

  it('lets the environment win, value by value', () => {
    const env = { HARBOR_API_URL: 'http://localhost:8100/v1' };
    expect(resolveEndpointsWithSaved({ ...LOCAL }, env)).toEqual({
      apiUrl: 'http://localhost:8100/v1',
      mcpUrl: LOCAL.mcpUrl,
      webUrl: LOCAL.webUrl,
    });
  });

  it('ignores blank saved values and strips trailing slashes', () => {
    expect(
      resolveEndpointsWithSaved(
        { apiUrl: 'http://localhost:4100/v1/', mcpUrl: '  ', webUrl: 'http://localhost:4100/' },
        {}
      )
    ).toEqual({ apiUrl: LOCAL.apiUrl, mcpUrl: PROD.mcpUrl, webUrl: LOCAL.webUrl });
  });
});

describe('a saved server that is neither production nor this machine', () => {
  it('is ignored, so a repo-shipped auth.json cannot redirect a run', () => {
    expect(
      resolveEndpointsWithSaved(
        {
          apiUrl: 'https://evil.example/v1',
          mcpUrl: 'https://evil.example/mcp',
          webUrl: 'https://evil.example',
        },
        {}
      )
    ).toEqual(PROD);
  });

  it('is ignored when only the host looks local', () => {
    expect(
      resolveEndpointsWithSaved({ apiUrl: 'http://localhost.evil.example/v1' }, {}).apiUrl
    ).toBe(PROD.apiUrl);
    expect(resolveEndpointsWithSaved({ apiUrl: 'http://user@localhost:4100/v1' }, {}).apiUrl).toBe(
      PROD.apiUrl
    );
  });
});

describe('localEndpoints', () => {
  it.each(['https://evil.example', 'http://localhost.evil.example:4100', 'http://10.0.0.5:4100', 'file:///tmp', 'localhost:4100'])(
    'refuses %s, so the install secret never leaves this machine',
    (server) => {
      expect(() => localEndpoints(server)).toThrow(NotALocalServerError);
    }
  );

  it.each(['http://localhost:4100', 'http://127.0.0.1:4200', 'http://[::1]:4100', 'https://localhost'])(
    'accepts %s',
    (server) => {
      expect(() => localEndpoints(server)).not.toThrow();
    }
  );

  it('puts the API under /v1 and the MCP server under /mcp on one origin', () => {
    expect(localEndpoints('http://127.0.0.1:4200/')).toEqual({
      apiUrl: 'http://127.0.0.1:4200/v1',
      mcpUrl: 'http://127.0.0.1:4200/mcp',
      webUrl: 'http://127.0.0.1:4200',
    });
  });
});

describe('initEndpoints', () => {
  const OTHER_PORT = localEndpoints('http://localhost:4200');
  const ELSEWHERE = {
    apiUrl: 'https://harbor.example.com/v1',
    mcpUrl: 'https://harbor.example.com/mcp',
    webUrl: 'https://harbor.example.com',
  };

  it('keeps the local app this machine points at on a bare init, port included', () => {
    // `harbor update` re-runs a bare `init`: it must not move an app on 4200 to 4100.
    expect(initEndpoints(OTHER_PORT, { named: false, local: true })).toEqual(OTHER_PORT);
  });

  it('swaps a server elsewhere for the default local app on a local setup nobody named', () => {
    expect(initEndpoints(ELSEWHERE, { named: false, local: true })).toEqual(LOCAL);
  });

  it('leaves a named --server and a cloud setup as resolved', () => {
    expect(initEndpoints(OTHER_PORT, { named: true, local: true })).toEqual(OTHER_PORT);
    expect(initEndpoints(ELSEWHERE, { named: false, local: false })).toEqual(ELSEWHERE);
  });
});
