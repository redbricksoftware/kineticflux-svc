# Kinetic Flux on one computer

For one company that runs it for itself. You need [Docker](https://docs.docker.com/get-docker/)
26 or newer and 4 GB of free memory. There is nothing to fill in.

```bash
mkdir kineticflux && cd kineticflux
curl -fsSLO https://raw.githubusercontent.com/redbricksoftware/kineticflux-svc/main/deploy/simple/compose.yaml
docker compose up -d
docker compose logs svc | grep setup
```

The last command shows a link. Open it and make the first account. The link works once, and only
who can read this log has it, so nobody else can take the installation over.

Then build a flow: **Flows → +**, add a trigger and a step, **Publish**, **Test run**.

## Settings

Put them into a file named `.env` beside `compose.yaml`, then run `docker compose up -d` again.

| Setting | For |
|---|---|
| `PUBLIC_URL=https://flows.example.com` | The address that people open. Links, sign-in cookies and the addresses for signing in to other apps follow from it. Default: `http://localhost:8080` |
| `KF_PORT=8080` | Another port on this computer |
| `MAILER_PROVIDER=smtp`, `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASSWORD`, `MAIL_FROM_ADDRESS` | Email. Without it, Kinetic Flux shows the link of an invitation or a new password, and you pass it on yourself |
| `KF_VERSION=1.2.3`, `KF_RUNNER_VERSION=1.2.3` | Stay on one version. Default: the newest |

Every other setting in [.env.example](../../.env.example), such as the keys of apps that people
sign in to, works here too.

### Open it to others

Other people need `https`, as their passwords go over it. Point the name at this computer, set
`PUBLIC_URL` and start a web server that gets its certificate by itself:

```bash
docker run -d --name kineticflux-https --restart unless-stopped --network kineticflux_default \
  -p 80:80 -p 443:443 -v kineticflux_https:/data \
  caddy:2 caddy reverse-proxy --from flows.example.com --to web:8080
```

Any other proxy works too: send everything to port 8080 and set `X-Forwarded-For` to the address of
the visitor. The proxy must replace what the visitor sent there, not add to it (nginx:
`proxy_set_header X-Forwarded-For $remote_addr`). It must not hold back answers, because the events
of a run arrive bit by bit. A proxy on another computer also
needs `KF_LISTEN=0.0.0.0`; let only the proxy reach that port.

## Update

Make a backup first. The database is brought up to date at the start.

```bash
docker compose pull && docker compose up -d
```

## Backup

**The keys: once, and after each update.** Keep this file like a password, and not beside the
other one. Without it, all stored secrets and sign-ins are lost. In it, `svc/secret-store.key` is the
key that the stored secrets are encrypted with.

```bash
docker compose run --rm -T backup secrets > kineticflux-keys.tgz
```

**The data: every day.** Kinetic Flux stops for some seconds.

```bash
docker compose stop
docker compose run --rm -T backup postgres > kineticflux-data.tgz
docker compose up -d
```

**Restore**, here or on another computer with the same `compose.yaml` and `.env`. The first
command removes what is there now.

```bash
docker compose down -v
docker compose run --rm -T restore secrets < kineticflux-keys.tgz
docker compose run --rm -T restore postgres < kineticflux-data.tgz
docker compose up -d
```

## If something is wrong

| | |
|---|---|
| Is everything running? | `docker compose ps`. `setup` and `migrate` are not in the list, they have done their work |
| What does it say? | `docker compose logs svc`, or `runner`, `web`, `migrate` |
| The password is lost, and there is no email | `docker compose exec svc node --env-file=/secrets/svc.env dist/install/passwordLink.js you@example.com` shows a link for a new one |
| Stop it | `docker compose down`. The data stays |
| Remove it with all data | `docker compose down -v` |

Not in this setup: credits and billing, and comparing language models on examples. For those, or for
more runners, [go on to the full setup](../full/README.md). Your data stays.
