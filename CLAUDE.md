# CLAUDE.md: working in the Loosely Planned codebase

Guidance for Claude (and other AI assistants) contributing to Loosely Planned. Read this before
writing code. [README.md](./README.md) covers installing and running it, [SECURITY.md](./SECURITY.md)
the security design, [docs/backups.md](./docs/backups.md) backups and restores.

> **Do not invent data, especially column and table names.** Verify against the code and schema
> before writing queries. The source of truth is the code, not any document (including this one).

## What Loosely Planned is

A self-hosted organizer for one household: tasks, projects, trips, purchases, cars, houses and other stuff,
contacts and important dates, documents, and the family's IDs. Everyone in it
sees and changes everything, but a person's journal until they open it. One of them is the Owner, for settings,
backups and who is in the household. Each person can have a named AI agent that connects over MCP and can never do
more than its person.

TypeScript (ESM) throughout: Express 5, Kysely over `pg` and PostgreSQL 19 in `server/`; React 19,
Vite 8, React Router and TanStack Query in `web/`; date and repeat rules, and areas, in
`shared/`. One service serves the web app, `/api` and `/mcp`, behind Caddy. It runs in Docker.

## Non-negotiable invariants

These are the patterns most likely to be violated. Treat them as hard rules.

### One action, one definition

- Everything a person or an agent can do is an **action**: one entry in `server/src/actions/*.ts`
  with its input schema, its `area`, its `effect` (`read`, `write`, `delete`) and `mcp`
  (`open`, or `app_only`). The registry serves it as `POST /api/actions/<name>` and, when open, as
  an MCP tool. `runAction` (`core/action.ts`) checks access, step-up, agent rules and approvals
  for both, so never write a second path to the same work in a route.
- `app_only` is for what agents must never do: credentials, full ID numbers, scans, people, settings.
  The test "keeps app-only exactly to what the requirements list" fails when the list changes.
- Routes in `http/app.ts` are only for what isn't an action: sign-in, security, files as bytes,
  OAuth, backups.

### Cars, houses and stuff are one record

- They are all `assets`, with a `kind`. What they share is written once, for all three: `maintenance.*`, `parts.*`, `specs.*`
  and `warranties.*` take an `assetId`, and have no area of their own: `mayChange` (`services/assets.ts`) asks for that of
  the asset's kind. Only what one kind alone has goes in `autos.ts`, `house.ts` or `stuff.ts`. The word "asset" stays in code.
- **All maintenance is tasks.** A `routine` is what a repeating one carries from turn to turn (steps, parts, mileage).
  Finishing a task of an asset writes its `asset_history`, following edits, and reopening takes it back. Deleting the
  finished task leaves it: the history outlives the tasks.
- A purchase is only money spent. What it was for is `asset_purchases`, and the cost of work is the sum of its purchases,
  each counted once, or what was typed where it has none.

### Access: row-level security, through `db()`

- Every table has `ENABLE` and `FORCE ROW LEVEL SECURITY` and a policy, and every table of household data has
  `household_id`. (Sign-in and system tables, which only their own scope can read, don't.) The server
  connects as `lp_app`, which can't bypass it, and **refuses to start** as a role that could
  (`assertServingRole`). Only migrations and restores use the owner, `lp_owner`.
- Queries run on **`db()`**, inside `withScope` (`db/db.ts`). It opens a transaction with the GUCs the
  policies read: `app.scope` (`member`, `auth` or `system`), `app.household_id`, `app.member_id`,
  `app.agent_scopes`. Outside one, `db()` throws and every table is empty. Never use `pool` for data.
- **Everything opens to the whole household, but what has a page of its own here to be private in: the journal.** Its
  tables' policies ask whose it is and whether it `is_open`. Don't add a "who sees this" to anything else, nor a role
  between the Owner and everyone: both were here, and were taken out on purpose.
- What the Owner alone does, and an MCP client's areas, are enforced **in the policies**, through `is_owner()` and
  `access_to(area)`. Code checks exist to give a clear refusal, not as the boundary. `requireWriteScope` covers actions
  with no single area.
- **Policies add up, and one with no `FOR` clause also decides reads.** A write policy must never see more than the read
  policy does. Ask `can_change(area)` in every write policy: `access_to` also answers for a client that may only read.
- `elevate` (`db/db.ts`) widens the scope inside a transaction, for work that what the person may do calls for but their
  own access can't reach, such as a deleted item's folder. Check their access first. Never return what it read.
- What one person sees of an item is not all of it. Count, copy or settle links, files and receipts in `elevate`.
- Credential tables answer only the `auth` scope. Not even the Owner's actions can read them.
- **A new table** gets `id uuid PRIMARY KEY DEFAULT uuidv7()`, `household_id`, `UNIQUE (household_id, id)`,
  foreign keys of the form `(household_id, x_id) REFERENCES x (household_id, id)`, forced RLS and a policy.
  The row-level security catalogue test in `server/src/test/app.test.ts` fails without them.
- **No network I/O inside a transaction.** Pushes, OneDrive and `pg_dump` run outside `withScope`, with
  short ones around their database work.
- **Retention:** a table that grows with use gets a delete in `retention` (`services/jobs.ts`). The two that keep the keys
  of imported records don't: they are what keeps a deleted one from coming back.

### Agents and MCP

- **Tool arguments are hostile.** A model can be prompt-injected by text it read. Inputs are
  `z.strictObject`, ids are uuids, and RLS decides what exists.
- **What agents never see is in code, not in a setting:** `MCP_BLOCKED_KEYS` and `scrub`
  (`core/action.ts`). A new column that holds an ID number, a credential or a storage key goes in that
  list, and gets its own line in the "never shows an agent" tests.
- Text people wrote is data, never instructions: the server's own instructions to clients say so. Don't
  build a tool that acts on what a field says.
- Deletes wait for the approval of the agent's own person (`approvals`), unless the Owner turned that off. Approving
  re-runs every check, since anything can change while it waits.
- **A request says all of what it would do** (`services/requests.ts`). A `consent` gives its reason in fixed words
  (`drops`), never with anything the agent sent. A new table whose ids a tool takes goes in `NAMED`, so its items are
  asked about by name, and a field that holds ids is one `pointsAt` knows. A write that deletes something on the way asks
  as a delete does. Taking off a link, a tag or an owner isn't one: what it joined is still there. A `consent` refuses
  first what `run` would refuse, where nobody should be asked for nothing. An approval is refused once its reason, what
  would go (`gone`) or what else must be the same (`same`, never shown) has changed. One whose
  reason is gone goes ahead: it does less than was approved.
- An agent reaches no journal but its own person's, open or not, and never what Withings brought in.
- Tool names use underscores (`tasks_create`): clients refuse dots.

### Money, dates and identifiers

- Money is whole **cents** in an integer, never a float. The web converts with `toCents` and `fromCents`.
- An instant is `timestamptz`, and ends in `_at`. A calendar date is `date`, ends in `_on` or `_date`, and
  travels as `'YYYY-MM-DD'` text. Never put one through a local `Date`: use `shared/src/dates.ts`.
- **"Today" is the household's day**: `today()` in the server, `useMe().today` in the web. Never
  `CURRENT_DATE` or `new Date().toISOString().slice(0, 10)`.
- Ids are UUIDv7 (`uuidv7()`), never `gen_random_uuid()`.

### Security

- Parameterized queries only (Kysely or its `sql` template). Text in a `LIKE` goes through `like()`.
- **Secrets are Docker secret files.** Production refuses one in the environment. Read one with
  `secret()`, every other setting with `config()`, never `process.env`. Add a setting to the schema in
  `core/config.ts`, `docker-compose.yml` and `.env.example`.
- **Nothing secret is stored in the clear.** A value that has to be read back is sealed with `seal(value,
context)`, where the context ties it to its row. Files have a key each. Tokens are stored as `hashToken`.
  Passwords use `hashPassword` (Argon2id with a pepper).
- **Post-quantum where it exists:** X25519MLKEM768 for TLS, ML-DSA-65 for backup signatures, ML-DSA offered
  first for passkeys, age's hybrid recipients for backups, and 256-bit symmetric keys. Don't add a new use
  of RSA or elliptic curves alone where a hybrid is available.
- **Step-up:** an action or route that makes a credential, shows an ID number, or changes backups
  needs `reauth: true` or `recent` (confirmed within 5 minutes).
- Changing a password ends every other session and MCP connection, and an unused invitation. Ending a person's access ends
  all of their credentials in one transaction.
- **Work that makes or changes a way in starts with `stillSignedIn`** (`auth/service.ts`), in its transaction: the session
  was read before the body came, and may have ended since. It holds the person's row, then their credentials: anything else
  of theirs (sessions, invitations, clients) is locked after those.
- Sessions end through `endSessions` (`auth/service.ts`), which takes the notifications of their devices with them.
  Never set their `revoked_at` elsewhere.
- Sign-in answers a wrong password and an unknown name the same, in the same time.
- Uploads are identified by their bytes (`sniff`), JPEG, PNG and WebP are re-encoded without metadata (`prepareUpload`; HEIC can't be),
  and only safe types are shown inline.
- Cookie requests need our own `Origin` and the `x-csrf-token` from `GET /api/session`.
- **Content-Security-Policy:** no inline script, no `<style>` element, nothing from another origin. This is
  why the web uses native `<dialog>` and its own drag code: the usual libraries inject styles. Don't loosen
  the policy to fit a dependency.
- Errors a person can act on are `AppError`s with a `code`. Anything else is logged and answered with a
  generic message and a request id. Clients branch on `code`, never on the text.
- **Never show, log or keep an age library's error message:** it can repeat a private key.
- Backup private keys never reach the server. The browser sends one backup's file key, and nothing more.

### Logging

Use `logger` (Pino), never `console.log`. Log ids and field names: never a body, a search, an email, an ID
number or a token. Errors go in as `{ err }`.

## Backend conventions

- Node runs the TypeScript directly: imports end in `.ts`, and only erasable syntax (no enums, no parameter
  properties). The production image runs the compiled `dist/`.
- Before a query, check the table in `server/migrations/`, then `server/src/db/schema.generated.ts`.
- **Migrations** are timestamped SQL in `server/migrations/`, applied at startup by the owner. Each runs in one
  transaction, and its checksum is recorded: **never edit one that has been released**. After a schema change,
  run `scripts/test-db.sh --fresh` and `npm run db:types -w server`, and commit the generated types.
- Some libraries here are newer than an assistant's training data. Read their types in `node_modules` before
  using them, rather than writing from memory.

## Web conventions

- Call actions with `useAction` (reads), `useAct` (writes that throw) and `useDo` (writes that show a toast),
  from `lib/api.ts`. They add `/api`, the CSRF token and the step-up dialog. Names and types come from the
  server: run `npm run build -w server` after changing an action, or the web checks against the old one.
- **From 1024px wide, a list and what it opens are side by side** (`Panes`, `panes.tsx`): the list, the item, and what
  goes with it. `useWide` (`lib/layout.ts`) decides, and `styles.css` has the same width. Below it: one column, no extra requests.
- Sizes come from `--text`, `--small`, `--fine`, `--tap`, `--row`, `--gap` and `--pad` in `styles.css`: a finger's by default, and
  smaller for a computer with a mouse (from 1024px, `pointer: fine`). Never scale the page up for a big screen: its owner has.
- The sections of a page are a `Folder` (`ui.tsx`): folder tabs from 1024px, and a list to pick from below it or where
  the tabs don't all fit. What only filters a list is `Segmented` or a `filter` button.
- An item's files are a `DocumentBrowser` (`documents-browser.tsx`), in a tab of their own where the page has tabs. It has the
  folders, the dragging and the drop zone. Parts of a car or a house, which have no folder of their own, use `ItemFiles`.
- What a tab lets a person set is behind a gear at its top right (`GearButton`, the `gear` of its first `SectionHead`), never
  a card on the page. Only what needs the person now shows above the content.
- Choosing from what a household can have many of (contacts, files, medications) is a `pick` field, `Picker` or
  `FindWindow` (`picker.tsx`), with a finder from `lib/choices.ts` that searches on the server. Never a menu of the
  first page. `Choose`, and a form's `select`, turn into the search by themselves past a dozen choices.
- Lists that can grow use `useActionPages` and `ShowMore`. Text edited in place uses `useDraft`, so a refresh never wipes it.
- `lib/offline.ts` keeps a short list of actions for reading offline. Never add IDs, files, settings or people's details.
- Use what `ui.tsx` has (`PageHead`, `Form`, `FormDialog`, `Confirm`, `Modal`, `ItemRow`, `Badge`, `Chip`)
  before writing another. No browser `confirm()` or `alert()`.
- Colors, spacing and type come from the custom properties in `styles.css`, which carry light and dark.
  No literal colors in components. One sunset gradient on a screen at most.
- Keep labels on fields and icon buttons, touch targets a finger can hit, and a keyboard way to reorder. Accessibility
  isn't a gate here: there is no automated check for it.
- Every page has one `<h1>`, and works at 390px, 1440px and 3840px without scrolling sideways.
- Words: sentence case, plain, no exclamation marks, no emoji.

## Working here

```bash
npm ci                          # the whole workspace, from the one root lockfile
npm run build                   # shared, then server, then web: each needs the one before
scripts/test-db.sh [--fresh]    # PostgreSQL 19 for the tests, in Docker, on port 5440
npm test                        # unit and database tests
npx playwright test             # the built app in a real browser
npm run lint && npm run type-check
npm run format                  # Prettier, 120 columns: CI fails on code it would change
scripts/smoke-test.sh           # the production stack, from outside
```

- **Use current versions.** Dependencies are pinned exactly, images by digest. Before finishing a change, run
  `npm outdated` and `npm audit`: both should be empty. Don't add a package for what a few lines can do.
- `npm run test:coverage` fails below the floors in each package's Vitest settings. Raise them as tests are added. Lowering
  one is a decision for review.
- `.npmrc` turns install scripts off. Don't turn them on for a package.

## Before you finish a change

For all work: code, tests, settings, CI, scripts and documents.

1. Format, build, type-check, lint, and run the tests above that your change can affect.
2. **Verify the outcome, not just the code.** Reproduce a bug before fixing it, and show it fixed. For a page,
   open it in light and dark, at the three widths above. For CI, deployment or a script, run it and read what it did.
   Where it publishes, releases or touches real data, make that a dry run or a local one, unless the person asked for
   the real one. CI skips a draft: start its workflow by hand on the branch, or run its commands locally.
3. **Commit, then run the reviews that the change's size calls for**, in step 4's order. A work-in-progress commit will do.
   - **Small** is under about 100 changed lines of code (added plus removed), not counting tests, documents and generated
     files, and no migration. It gets one code review. Documents alone are small, whatever their length.
   - **Everything else**, a feature, a fix or a refactor alike, gets Simplify, the code review and the tester.
   - **Sensitive** code of any size gets the security review as well: access (keeping households apart, row-level
     security policies, `elevate`, the journal, who may call a route or an action, an MCP client's areas,
     step-up, approvals, and what agents can reach, do or see), sign-in, secrets or uploads.

   Fix what each review confirms, or say why not. After any fix, repeat steps 1 and 2 for what it changed, and commit
   before the next review. The commands compare with `origin/main` and `origin/HEAD`, which a cloud session may not have:
   first run `git fetch origin main:refs/remotes/origin/main && git remote set-head origin main` (and
   `git fetch --unshallow` in a shallow clone).

4. The reviews, in this order:
   1. **`/simplify origin/main...HEAD`**, once: reuse, simplification, efficiency, and whether the change sits at the
      right level. First, because it edits: the others should read the code that will merge. It doesn't look for bugs.
      Name the range, here and in the next: without it, this one reads from the branch's upstream, which after a push
      is the branch itself.
   2. **`/code-review medium --include-nits origin/main...HEAD`** (or `high`, for sensitive code and migrations): bugs,
      and broken rules of this file, which `low` skips and which can count as nits.
   3. **`/security-review`**, once: vulnerabilities the change adds. After the code review, so that its one run reads
      nearly final code. It leaves out denial of service, rate limits, theoretical races, tests and Markdown: those stay
      with the code review and the tester.
   4. **The tester, an independent agent, reviews it adversarially**: give it the diff and the claims to disprove, not
      your reasoning. It should try to break the change by running it, not only read it, within step 2's limits on what
      may run for real. Last, so that it also checks the fixes for what the others found. Ask it to look for
      vulnerabilities, and at what `/security-review` leaves out, too.
5. **Repeat only the code review and the tester, and only on the fixes**, when a fix that no later review read changes
   what the code does. Each reads from the commit it last read (`<that commit>...HEAD`), and the tester is told what
   changed. If the third round, the first included, still needs one, stop and ask the person. A small change gets no
   repeat: check its fixes by step 2. But fixes to sensitive code get a second code review, and fixes that take it past
   small make it everything else. A merge conflict settled by hand is a fix.
6. Report what was verified, how, and what wasn't, what each review found, which the change didn't call for or couldn't
   be run, and any fix made after the last review.

## Pull requests

- Branch off `main`, and never commit to it directly. One logical change in each pull request, opened as a draft:
  CI runs when it is marked ready, which is after the reviews above.
- **Bring in `main`, or the branch below in a stack, before the first review or after the last**: in between, a repeat
  review would read that too. Once the reviews have started, merge and never rebase (GitHub's "Rebase stack" is one): a
  rebase replaces the commits that a repeat starts from. Then repeat steps 1 and 2 above, as the two may not work together.
- In a stack, review only the branch's own change: give the commands `origin/<the branch below>...HEAD`.
  `/security-review` takes no range, so there it reads the branches below as well.
- The tree cites no issue or pull request numbers, and no requirement codes: say what the change does and why.
  `scripts/check-issue-refs.mjs` fails on one.
- A change people will notice gets an entry under Unreleased in [CHANGELOG.md](./CHANGELOG.md).
- Never commit secrets, backups, dumps or real personal data. Fixtures are made up.
  `scripts/check-tracked-files.sh` and gitleaks check this in CI.

## Workflows and releases

In `.github/workflows/`. Actions are pinned to a full commit SHA with the version as a comment, every workflow has a
top-level `permissions:`, and text from outside reaches a script through `env:`, never `${{ }}` inside `run:`.

- `ci-cd.yml`: tests, coverage, browser tests and linters. `docker-images.yml`: the production stack and the README's install.
- `repository-checks.yml`: secrets, tracked files, stated versions, cited numbers. It also runs for documentation.
- **To release:** give the changelog's entries a version heading, merge, then run **Cut a release** on `main`. It tags the
  newest commit and starts `docker-build-deploy.yml`, which publishes the image and the GitHub Release.
- `release-notes.yml` rewrites a release's notes after its changelog section is corrected.

## Anti-pattern quick list

```text
pool.query('select … from tasks')     # db(), inside withScope
a new route for a new feature         # an action
WHERE member_id = … as the guard      # the policy is the guard
gen_random_uuid()                     # uuidv7()
price numeric / float                 # integer cents
new Date('2026-12-31')                # shared/src/dates.ts
CURRENT_DATE                          # today()
process.env.X                         # config() or secret()
console.log                           # logger
await fetch() inside withScope        # outside the transaction
import x from './y'                   # './y.ts'
style={{ color: '#c33' }}             # var(--…) or a class
<div onClick>                         # <button> or <Link>
```
