# Loosely Planned

A private, self-hosted organizer for a household: tasks, projects, trips, purchases, cars, houses and what is in
them, contacts and birthdays, documents, and the family's IDs. Each person can give a named AI agent access over MCP, within limits
the server enforces.

## What it does

- **Tasks** with categories, hand ranking, repeats, purchases, documents and links, that can grow into a project
- **Projects** with progress, a budget, people and files
- **Trips** with an itinerary, packing list, bookings and budget
- **Purchases** in categories you choose, with receipts, each for a car, a house or other stuff, or for nothing in
  particular
- **Autos**, **House** and **Stuff** (appliances, tools, gear), which are looked after the same way: repairs and upkeep
  are tasks, and what was done stays in a history you can print. Each has its parts and where to buy them, purchases and
  what they cost in all, warranties that warn before they end, documents and links
- For a car, also upkeep by miles, sizes and specs, and mileage read from Home Assistant. For a house, its rooms and
  paint colors, supplies on hand and appliances
- **Contacts**, people and organizations: ways to reach them, addresses, jobs, households,
  relationships, notes, birthdays and reminders
- **Documents** that file themselves with the item they belong to
- **Family** profiles and IDs, with encrypted numbers and renewal reminders
- **A calendar** of everything that has a date
- **Everything shared** with everyone in the household, but each person's journal until they open it, and an MCP server
  for agents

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
   copied to OneDrive and to Amazon S3. [docs/backups.md](./docs/backups.md) has the details.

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

Each person can have one named agent. A client connects as that agent, limited to the areas you choose, and
never more than you can do yourself. There are two ways to connect one, both in **Settings › MCP connections**.

**With a token** (for a server on your home network). Hosted connectors can't reach a server that isn't on the internet,
so make a token instead: **Create a token**, name the client and your agent, choose what it may see and change, and how
long it lasts (30 days, 90 days or a year). Creating one asks you to confirm it's you. The token is shown once, with the
setup for each client filled in. You can change what it reaches later, from **Change access**, and it follows on its
next call; disconnecting it stops it at once. Keep it like a password: the command below leaves it in your shell history, and both
Claude apps keep it in their config files. The setups, with your server's address in place of `<endpoint>` (shown on
that page, ending in `/mcp`):

- **Claude Code** speaks HTTP itself. Run once on the computer that connects, then check it with `claude mcp list`:

  ```bash
  claude mcp add --transport http --scope user looselyplanned <endpoint> \
    --header "Authorization: Bearer <token>"
  ```

- **Claude Code, one project.** A `.mcp.json` in the folder, with the token in the environment
  (`export LOOSELY_PLANNED_TOKEN=<token>`), so the file can be shared without it:

  ```json
  {
    "mcpServers": {
      "looselyplanned": {
        "type": "http",
        "url": "<endpoint>",
        "headers": { "Authorization": "Bearer ${LOOSELY_PLANNED_TOKEN}" }
      }
    }
  }
  ```

- **Claude Desktop** loads local servers from `claude_desktop_config.json` (Settings › Developer › Edit config), so it
  reaches this one through the `mcp-remote` bridge, which needs Node.js on that computer. The token is in `env`, not the
  arguments, so other users of the computer can't read it in the process list. Add `"--allow-http"` to `args` when the
  endpoint is plain `http://` on your network (the page adds it for you); for `https://` with a certificate from your own
  authority, add `"NODE_EXTRA_CA_CERTS": "/path/to/root.pem"` to `env`. Restart Claude after saving.

  ```json
  {
    "mcpServers": {
      "looselyplanned": {
        "command": "npx",
        "args": [
          "-y",
          "mcp-remote@0.19.0",
          "<endpoint>",
          "--transport",
          "http-only",
          "--no-oauth",
          "--header",
          "Authorization:${AUTH_HEADER}"
        ],
        "env": { "AUTH_HEADER": "Bearer <token>" }
      }
    }
  }
  ```

- **Any other client** that sends a bearer token over streamable HTTP: the endpoint, and the header
  `Authorization: Bearer <token>`.

**With OAuth** (for a client that can reach the server). Copy the endpoint and add it to your client as a remote MCP
server or custom connector. A page opens where you name the agent and choose what it may see and change. A hosted
client can only reach a server that is on the internet with a public certificate.

Whichever way it connects, an agent never sees ID numbers, scans, birth places, Social Security records or passwords,
deletes wait for your approval unless the Owner turns that off, and everything it does is in **Agent activity**.

## Upload a folder from Windows

Copy `scripts/desktop-upload/Script` into a folder of its own on a Windows computer. It copies what you put there to
Documents, folder for folder, when you run it or every 15 minutes. It goes one way, and never changes or deletes
anything on either side. It uses a token from **Settings › MCP connections**. Its
[README.txt](./scripts/desktop-upload/Script/README.txt) has the steps.

## Develop

Needs Node 26 and Docker.

```bash
npm ci && npm run build && scripts/test-db.sh && npm test
```

[CLAUDE.md](./CLAUDE.md) has the conventions, for people as much as for assistants.
`npx playwright install chromium-headless-shell` gets the browser the end-to-end tests use.

## License

[PolyForm Noncommercial 1.0.0](./LICENSE): free to use, change and share for any noncommercial purpose.
