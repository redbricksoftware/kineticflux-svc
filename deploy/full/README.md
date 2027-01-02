# Kinetic Flux with every service

The [simple setup](../simple/README.md) with credits and billing (token-svc), comparing language models
on examples (eval-svc), as many runners as you need, and a service of its own for each further task.
If you need none of that, take the simple one. Settings, https, updates and backups are the same
in both, so this page has only the differences. Plan for 8 GB of memory.

```bash
git clone --depth 1 https://github.com/redbricksoftware/kineticflux-svc.git
cd kineticflux-svc/deploy/full
```

**1. Say where secrets are stored**, in a file named `.env` in this folder. Either in your HashiCorp Vault:

```bash
VAULT_ADDR=https://vault.example.com:8200
VAULT_APPROLE_ROLE_ID=...
VAULT_APPROLE_SECRET_ID_FILE=./vault-secret-id   # a file with the secret ID, readable by user 1000
```

Vault needs the engines `kv-v2` at `secret/` and `transit/`, and an AppRole with the two policies in
[vault/](../../vault). Or, without Vault, encrypted in the database as in the simple setup:

```bash
SECRET_STORE=builtin
```

[Where secrets are stored](../../README.md#where-secrets-are-stored) compares the two.

**2. Start it**, and open the link that the last command shows:

```bash
docker compose up -d
docker compose logs svc | grep setup
```

There are 3 runners, and each works on 4 runs at the same time. Another number goes into `.env`:
`KF_RUNNERS=5`.

**3. Billing.** Everything that is used is counted from now on. Nobody is limited until you give
an organization credits or a budget, under **Admin → Token-svc admin**.

## From the simple setup to this one

Both use the same names and volumes, so nothing is copied.

```bash
# in the folder of the simple setup: make a backup (see its README), then
docker compose down          # without -v, which would remove the data
# in this folder
cp /path/to/simple/.env .    # if you have one
echo 'SECRET_STORE=builtin' >> .env
docker compose up -d
```

Keep `SECRET_STORE=builtin`, because your secrets are stored that way. To move them to Vault later,
see [Moving to the other store](../../README.md#moving-to-the-other-store).

Back again works the same way: `docker compose down` here, `docker compose up -d` there. Credits and
comparisons stay in the database, unused.

## Backup

As in the simple setup; the databases of token-svc and eval-svc are in the same file. Back up
your Vault as well: without it, the secrets in it are lost.
