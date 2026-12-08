// Stands in for packages the creator assistant never uses (other model providers, terminal and file helpers, loading
// extensions from files). pi imports them, but only reaches them for features the assistant switches off. Any use throws.
function fail() { throw new Error('not available in the HearthCade assistant'); }
const handler = { get: (_t, k) => (k === '__esModule' ? false : k === 'then' ? undefined : proxy), apply: fail, construct: fail };
const proxy = new Proxy(function () {}, handler);
module.exports = proxy;
