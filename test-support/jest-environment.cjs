// The environment of all test tiers: that of Node, and after each file the core modules for the
// network are as Node made them.
//
// Every spec file has its own copy of nock, but all copies patch the one `http`, `https`, `net`
// and `tls` of the process, as soon as they are imported. What stays patched is in the way of
// every file that runs later in the same worker: it lost connection options and left destroyed
// connections open, and which files failed depended on their order. (svc-936-08, svc-933-01)
// Since nock 15, each copy that stays also doubles the connections of the one before: three files
// opened 176,700 to Redis, until no port was left.
//
// Not a hook of the files: jest runs none in a file whose tests are all skipped, and the
// import patches there too. This file is loaded once per process, before any spec.
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const tls = require('node:tls');
const { TestEnvironment } = require('jest-environment-node');

/** All that is a function, and not only what nock patches today. The files share `Headers`, too. */
const patched = [http, https, net, tls, http.Agent.prototype, https.Agent.prototype, net.Socket.prototype, tls.TLSSocket.prototype, Headers.prototype];
const functionsOf = (target) => Object.entries(Object.getOwnPropertyDescriptors(target)).filter(([, { value }]) => typeof value === 'function');
const original = patched.map((target) => [target, new Map(functionsOf(target))]);

module.exports = class extends TestEnvironment {
  async teardown() {
    await super.teardown();
    for (const [target, functions] of original) {
      for (const [name] of functionsOf(target)) if (!functions.has(name)) delete target[name];
      for (const [name, descriptor] of functions) if (target[name] !== descriptor.value) Object.defineProperty(target, name, descriptor);
    }
  }
};
