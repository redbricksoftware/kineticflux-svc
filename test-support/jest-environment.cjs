// The environment of all test tiers: that of Node, and after each file `http` and `https`
// are as Node made them.
//
// Every spec file has its own copy of nock, but all copies patch the one `http` and `https`
// of the process, as soon as they are imported. What stays patched is in the way of every
// file that runs later in the same worker: it lost connection options and left destroyed
// connections open, and which files failed depended on their order. (svc-936-08, svc-933-01)
//
// Not a hook of the files: jest runs none in a file whose tests are all skipped, and the
// import patches there too. This file is loaded once per process, before any spec.
const http = require('node:http');
const https = require('node:https');
const { TestEnvironment } = require('jest-environment-node');

const original = [
  [http, { ClientRequest: http.ClientRequest, get: http.get, request: http.request }],
  [https, { get: https.get, request: https.request }],
];

module.exports = class extends TestEnvironment {
  async teardown() {
    await super.teardown();
    for (const [module, functions] of original) Object.assign(module, functions);
  }
};
