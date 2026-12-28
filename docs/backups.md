# Backups and restores

A backup is one file with the whole database and every uploaded file. It is encrypted with
[age](https://age-encryption.org) to your public keys and signed by the server, before it is written or copied anywhere.

## Two keys to keep

| Key | Where it comes from | Without it |
|---|---|---|
| A **backup key's private half** (`AGE-SECRET-KEY-PQ-…`) | Settings › Backups › Make a key, saved by your browser | No one can open the backups |
| The **`data_encryption_key`** secret | `secrets/data_encryption_key` on the server | A backup opens, but its files and ID numbers stay locked |

Keep both away from the server, and not next to the backups. The server never has the first one. No backup contains the second.

## What happens by itself

- Every night at about 2 am, in the household's time zone, once there is a backup key.
- Backups older than 30 days are deleted (`BACKUP_KEEP_DAYS`).
- With OneDrive connected, each new backup is copied to the folder shown in Settings › Backups, and checked there.
- With Amazon S3 connected, every backup the bucket doesn't have is copied there: after each new backup, and when the
  server starts. If that fails, you get a notification, and the next copy tries again.

Now and then, press **Check** next to a backup. It opens the backup with your key and checks its signature and every
file, without changing anything.

## Set up OneDrive

1. In the [Microsoft Entra admin center](https://entra.microsoft.com), register an application for personal and work
   accounts. Add the redirect address Settings › Backups shows, as a **Web** platform.
2. Make a client secret, and copy its value.
3. In Settings › Backups, choose **Set up**, enter the client ID and secret, then **Connect OneDrive**.

The app asks for permission to your files, to stay connected, and to read your name and address. It writes only in its own folder.

## Set up Amazon S3

Copies go to a bucket in your own AWS account. No AWS key is involved: the server makes itself a certificate, and AWS
lets it in as a role that can add backups and list them, and never read, replace or delete one.

1. In Settings › Backups, choose **Download the template**. It holds the server's public certificate and no secret.
2. In [AWS CloudFormation](https://console.aws.amazon.com/cloudformation/home), in the region you want the bucket in,
   choose **Create stack**, **Choose an existing template** and **Upload a template file**. Tick the box that lets it
   create IAM resources, and submit.
3. When the stack says CREATE_COMPLETE, copy the four values on its **Outputs** tab into the fields of the same names in
   Settings › Backups, and choose **Connect to S3**.

The guide linked there has every click, and what to do if it doesn't connect. Good to know:

- **Each app and each server needs its own stack.** A stack trusts one certificate.
- **Copies are kept for good** unless you give the stack's KeepDays a number. Make it larger than `BACKUP_KEEP_DAYS`, or
  the server copies again what AWS deleted. A deleted copy stays as an old version for 90 more days.
- **The certificate lasts five years.** You are told in the last 90 days. Choose **New certificate**, then update the
  same stack with the new template.
- **If the server is stolen**, turn off the trust anchor `looselyplanned-backups` in the IAM Roles Anywhere console, in
  the stack's region. A sign-in it already has ends within an hour, and could only add and list.

## Who holds what

The app itself never has the database owner's password, so nothing that reaches it from the web can replace the
database. Three services have jobs here:

- **migrate** applies the database changes of a new version, then stops. The app won't start until it has.
- **worker** makes the nightly backup, makes or checks one when you ask in Settings › Backups, and copies them to OneDrive and S3.
  It answers only the app. With migrate, it is the only service with the owner's password.
- **app** serves the household, and never has that password.

## Restore on this server

Restoring replaces everything, so it is a command on the server rather than a button. Copy the private key in, check the
backup, then restore it:

```bash
docker compose exec -T worker sh -c 'umask 077; cat > /tmp/key.txt' < backup-key.txt
```
```bash
docker compose exec worker node server/dist/scripts/restore.js /data/backups/looselyplanned_backup_….tar.age --identity-file /tmp/key.txt --verify
```
```bash
docker compose exec worker node server/dist/scripts/restore.js /data/backups/looselyplanned_backup_….tar.age --identity-file /tmp/key.txt --yes
```
```bash
docker compose exec worker rm /tmp/key.txt && docker compose restart worker app
```

The backup is checked and loaded next to the live data, and swapped in only if all of it works. Everyone then has to sign in
again. The key is read by the restore command alone, and the copy in the worker's `/tmp` goes when it restarts, if not removed before.

To restore a copy from S3, download it in the AWS console, from the `looselyplanned` folder of the bucket, since the server
can't read it. Copy it in as the next section shows, then check and restore it as above.

## Restore on a new server

1. Install as in the README, but put your saved `data_encryption_key` in `secrets/` before the first start.
2. Copy the backup and the private key in, and restore:

```bash
docker compose cp looselyplanned_backup_….tar.age worker:/data/backups/
```
```bash
docker compose exec -T worker sh -c 'umask 077; cat > /tmp/key.txt' < backup-key.txt
```
```bash
docker compose exec worker node server/dist/scripts/restore.js /data/backups/looselyplanned_backup_….tar.age --identity-file /tmp/key.txt --verify
```

A new server doesn't know the old one's signature. If the old `data_encryption_key` is in place it does, since the signing
key comes from it. Otherwise the message names the signer, and you can accept it with `--signer`.

3. Run it again with `--yes` in place of `--verify`, then remove the key and restart:

```bash
docker compose exec worker rm /tmp/key.txt && docker compose restart worker app
```

The data that was replaced stays in a second database, which the restore names.

A restore leaves the running server's S3 connection as it is. A new server has none: download its template, update the
stack with it, and connect.

A restore never brings back access: people removed since the backup stay removed, and everyone keeps the role, and each
role the access, that the running server has.
