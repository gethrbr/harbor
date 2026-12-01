// Mock for p-retry package
module.exports = async function pRetry(fn, _options) {
  return fn();
};

module.exports.default = module.exports;
module.exports.AbortError = class AbortError extends Error {
  constructor(message) {
    super(message);
    this.name = 'AbortError';
  }
};
