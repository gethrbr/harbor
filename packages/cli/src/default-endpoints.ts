// The open-source copy's `default-endpoints.ts` (`localSources` in
// `oss/core.config.json`): the free CLI points at the Harbor app on this
// machine, which serves the API, the MCP server and the web app on one port.
import type { Endpoints } from './endpoints.js';

export const defaultEndpoints: Endpoints = {
  apiUrl: 'http://localhost:4100/v1',
  mcpUrl: 'http://localhost:4100/mcp',
  webUrl: 'http://localhost:4100',
};
