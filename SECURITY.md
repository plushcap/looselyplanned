# Security

## Report a problem

Please report a vulnerability privately, through **Security › Report a vulnerability** on the GitHub repository,
not in a public issue. Say what an attacker could do and how to reproduce it. Never include real personal data.

## How it protects a household

**Access.** PostgreSQL row-level security decides who sees each row, by household, person and, for an agent,
the areas its connection was given. The app connects as a role that can't bypass it, and won't start as one that can. A
request reads who its person is once, as its transaction starts: a change to them applies from the next request.

**Who sees what.** Everyone in a household sees and changes everything in it, people's health, IDs and documents included:
invite only people you would show all of it to. A journal is the exception. It is its person's alone until they open it to
the household, and a tag or number in it marked Just me stays theirs even then. The Owner looks after the settings,
backups, the purchase categories and who is in the household, and sees no more of anyone's journal than others do.

**Signing in.** Passkeys, or a password with an authenticator app. Everyone must have a second factor: someone who joins
reaches nothing until they set one up. Passwords are hashed with Argon2id and a secret pepper. Sensitive steps,
such as showing an ID number or downloading a backup, ask again who you are. Signing out, or changing a password, also
ends the notifications the device gets. A device left idle has to sign in again, but gets them until that sign-in runs
out or is ended.

**Account recovery.** The Owner can make a new invitation for a person who has lost their way in. Using it replaces that
person's password, passkeys and authenticator app, so it also lets whoever made it sign in as them and see their journal.
The app asks before making one, tells the person, and logs it and its use in the security log. The address it is emailed
to is only theirs or the Owner's to change, never an agent's. Changing a password ends an invitation nobody used.

**The security log.** The Owner reads it. It says that an ID was added, changed, shown or deleted, and by whom.

**Guessing.** Five wrong passwords for one name from one address are refused for 15 minutes. An account waits, up to
15 minutes, only from its tenth wrong password, and one is forgotten every two minutes (but not a wrong code after the
right password), so for someone who doesn't know the password, locking its person out takes several addresses that go
on trying. Someone who does know it can keep the account waiting with wrong codes: a passkey still gets in, and
changing the password stops it. Every address gets 30 sign-in tries in 15 minutes, and a signed-in person gets their
own 30 for confirming it is them. A right password with a second step still to come says so, as is usual, and doesn't
count as a wrong one unless the account is waiting already: a reused password can be confirmed this way, but not used
without the second factor.

**Encryption at rest.** Every file has its own AES-256-GCM key. Those keys, ID numbers, and stored credentials are
sealed with a key derived from the `data_encryption_key` secret, and tied to the row they belong to. Other fields,
such as task titles and contact details, aren't encrypted one by one: use an encrypted disk on the server.

**In transit.** Caddy accepts TLS 1.3 only. Between the containers, traffic stays on Docker's private networks and isn't
encrypted. The database can't be reached from the host or reach the internet. Email leaves over SMTP with TLS 1.2 or
later only (implicit on port 465, STARTTLS that must succeed on any other), so the SMTP password is never sent in the clear.
Its settings, password included, are sealed like other stored credentials, and changing the host, port or username asks for the
password again, so a saved one can't be pointed at another server.

**Secrets.** They are Docker secret files. In production the server refuses to read one from the environment.

**The database owner.** The app that serves the web never has the owner's password, only the serving role's. Migrations run
in their own short-lived container, and backups in a worker that answers only the app, with a key derived from
`data_encryption_key`. Restoring a backup is a command run on the server, not something the app can be asked to do. So a flaw
in the app can't replace the database or change the schema by itself: that takes a person at the server. It can still ask
for a backup, as the Owner can, which is why adding a backup key needs a fresh sign-in.

**Home Assistant.** The Owner gives its address and an access token, after a fresh sign-in. The token is sealed, is never shown
again, and goes with a changed address only when it is typed in again. The app only reads from it, follows no redirect, and
shows whoever may change the cars the names and values of its odometers, or of its distance sensors where none is called one.
An agent can't choose what is read. A token from a Home Assistant user who isn't an administrator can do less if it ever gets
out.

**Copies in S3.** The server signs in to AWS as a role, with a certificate whose private key is sealed. Only the worker does.
The role adds new backups and lists them, and nothing else, so someone with the whole server can't read, replace or delete
the copies in the bucket. The authority that issued the certificate is thrown away, so it can issue no other.

**Agents.** OAuth 2.1 with PKCE, or a token a person makes in Settings for a client that can't use OAuth (a server on a
home network). Either way it is one connection for each client, limited to the areas a person ticks. A token is shown
once, kept only as a keyed hash, and ends after 30, 90 or 365 days, or when it is disconnected, its person's password
changes or they leave. Anyone who can see a connection can narrow it at once; only its own person can widen it, after
confirming it is them, and the client follows either change on its next call. A token is never a refresh token. A file too
large for a tool call is sent beside them, to `/mcp/files`, with the same checks and log as the tool. An agent never
sees ID numbers, scans, birth places, Social Security records or credentials: this is in the code, not a setting.
The member number and photos of an insurance card are kept from agents the same way. A person who may see the card sees
both without signing in again, unlike an ID's number, because a card is there to be shown at a front desk.
An agent reaches what its person sees in the areas it was given, other people's health in Healthcare and Fitness included,
with two exceptions: only its own person's journal, even when others are open, and never what Withings brings in. Only a
person and their agent write in their journal. What is marked Just me is left out by the database for everyone else, their
agent included, which is not told that there is any. Deletes, and changes that drop something along the way, wait for the
person's approval, unless the Owner turns that off. The request names
everything it would change, and an agent can have only so many waiting. What agents do is recorded for 90 days.

**Photos.** JPEG, PNG and WebP files are saved again without their metadata, so no photo says where it was taken. HEIC files
and PDFs are kept as they come, whatever is in them.

**On your devices.** The lists and items last opened are kept in the browser, so they can be read offline. ID numbers, files,
family details, health, full serial and order numbers, settings and backups never are. What is kept is encrypted
with a key the browser makes and can't export, and it can be read offline for three days after the device last reached the
server. Signing out, or the server saying the session ended, deletes it. Someone holding an unlocked device can still read it
in that time, so end a lost device's session and lock the device.

**The browser.** A strict Content-Security-Policy with no inline script and no other origins, `__Host-` cookies, and an
origin check plus a token on every change.

## Post-quantum cryptography

| Where                | What                                                                      |
| -------------------- | ------------------------------------------------------------------------- |
| Browser to server    | X25519MLKEM768 key exchange, with X25519 for clients that lack it         |
| Backups              | age with a hybrid ML-KEM-768 and X25519 recipient                         |
| Backup signatures    | ML-DSA-65                                                                 |
| Sign-in to AWS       | An ML-DSA-65 certificate the server makes; no AWS key is stored           |
| Passkeys             | ML-DSA offered first; authenticators that lack it use a classic algorithm |
| Data at rest, tokens | 256-bit symmetric keys and HMAC, which quantum computers don't break      |

Not post-quantum yet: web certificates, and the third parties the server talks to (browser push services and Microsoft).

## What it doesn't protect against

Someone with root on the server can read the secrets, and so the data. Someone who has both a backup's private key and
the `data_encryption_key` can read everything in that backup.
