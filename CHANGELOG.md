# Changelog

Changes people running Loosely Planned will notice, newest first. Each release is a git tag `vX.Y.Z`. Before cutting
one, give its entries a heading of their own, `## X.Y.Z (YYYY-MM-DD)`, under an empty Unreleased.

## Unreleased

- The app no longer holds the database owner's password. Migrations run in a `migrate` service that stops when done,
  and backups in a `worker` service. Restoring a backup is now a command on the server (see docs/backups.md), not a
  button in Settings › Backups.
- The first version: tasks, projects, trips, purchases and warranties, contacts and important dates, documents, the
  family's IDs, an MCP server for agents, and encrypted backups with copies to OneDrive.
- Opening an ID scan asks who you are again, as showing an ID number does.
- Kids can still change trips and their plans, but can no longer delete a trip.
