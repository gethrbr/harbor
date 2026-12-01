// Mock for @octokit/rest to avoid ESM issues in Jest
module.exports = {
  Octokit: jest.fn().mockImplementation(() => ({
    repos: {
      get: jest.fn(),
      listForAuthenticatedUser: jest.fn(),
    },
    issues: {
      get: jest.fn(),
      list: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
    },
    pulls: {
      get: jest.fn(),
      list: jest.fn(),
    },
    users: {
      getAuthenticated: jest.fn(),
    },
  })),
};
