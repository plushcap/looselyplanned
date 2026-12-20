# Loosely Planned

A private, self-hosted organizer for a household: tasks, projects, trips, purchases and warranties, contacts and
birthdays, documents, and the family's IDs. Each person can give a named AI agent access over MCP, within limits
the server enforces.

## What it does

- **Tasks** with categories, hand ranking, repeats, and links to anything else in the app
- **Projects** with progress, a budget, people and files
- **Trips** with an itinerary, packing list, bookings and budget
- **Purchases** with receipts, serial numbers and warranties that warn before they end
- **Contacts**, people and organizations, shared or private: ways to reach them, addresses, jobs, households,
  relationships, notes, birthdays and reminders
- **Documents** that file themselves with the item they belong to
- **Family** profiles and IDs, with encrypted numbers and renewal reminders
- **A calendar** of everything that has a date
- **Roles** for Owner, Adult, Teen and Kid, and an MCP server for agents

It works on phones and desktops, in light and dark, and installs as an app.

## Install

You need a server with Docker and Docker Compose.

```bash
git clone https://github.com/plushcap/looselyplanned.git && cd looselyplanned
```

```bash
scripts/bootstrap.sh
```

That makes the secrets in `secrets/` and a `.env`. Open `.env` and set:

- `DOMAIN`: the name people will open. Passkeys are tied to it, so choose one to keep.
- `TLS`: `internal` for a home network, or your email address for a public certificate from Let's Encrypt.

Then start it, and get the code that lets you set up the household:

```bash
docker compose up -d --build
```

```bash
scripts/setup-code.sh
```

Open `https://` and your domain, and enter the code. With `TLS=internal`, each device has to trust the server's
certificate authority once. Copy it out with:

```bash
docker compose cp caddy:/data/caddy/pki/authorities/local/root.crt .
```

### Do these two things first

1. **Copy `secrets/data_encryption_key` somewhere safe**, such as a password manager. Files and ID numbers can't be
   read without it, not even from a backup.
2. In **Settings › Backups**, make a backup key and keep its private half. Nightly backups start then, and can be
   copied to OneDrive. [docs/backups.md](./docs/backups.md) has the details.

### Or run a published image

Each [release](https://github.com/plushcap/looselyplanned/releases) has an image for amd64 and arm64, and a
`docker-compose-X.Y.Z.yml` that runs it. Check out the release's tag, put that file in place of `docker-compose.yml`, and
leave out `--build` above.

## Update

```bash
git pull && docker compose up -d --build
```

With a published image, check out the newer tag and use its compose file instead.

Database changes apply by themselves at startup, in the `migrate` service, before the app starts. Make a backup first.

## Connect an agent

In **Settings › MCP connections**, copy the endpoint and add it to your client as a remote MCP server or custom
connector. A page opens where you name the agent and choose what it may see and change. A hosted client can only
reach a server that is on the internet with a public certificate.

## Develop

Needs Node 26 and Docker.

```bash
npm ci && npm run build && scripts/test-db.sh && npm test
```

[CLAUDE.md](./CLAUDE.md) has the conventions, for people as much as for assistants.
`npx playwright install chromium-headless-shell` gets the browser the end-to-end tests use.

## License

[PolyForm Noncommercial 1.0.0](./LICENSE): free to use, change and share for any noncommercial purpose.
