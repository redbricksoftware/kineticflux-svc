# Contract tests with the token service

These tests run svc's own producers, client and webhook receiver against the **real** public token service, and read the result in its database. They fail when one side changes a field, a route or a meaning that the other relies on.

`globalSetup.mjs` starts everything: a Postgres and a Redis of its own (testcontainers), svc's migrated schema, and the service with the settings of a deployment. Its `WEBHOOK_ALLOWED_HOSTS` names the address on which the webhook tests listen.

```bash
git clone https://github.com/redbricksoftware/token-svc.git ../token-svc-pinned
git -C ../token-svc-pinned checkout "$(cat test/token-svc-contract/token-svc.commit)"
(cd ../token-svc-pinned && npm ci && npm run build)
TOKEN_SVC_DIR=$PWD/../token-svc-pinned npm run test:contract
```

`token-svc.commit` is the version that svc is known to work with. To move to a newer one, run the tests with `TOKEN_SVC_ANY_COMMIT=true`, adapt svc, and change the file in the same commit.
