# Security

## Report a problem

Please report a vulnerability privately, through **Security › Report a vulnerability** on the GitHub repository,
not in a public issue. Say what an attacker could do and how to reproduce it. Never include real personal data.

## How it protects a household

**Access.** PostgreSQL row-level security decides who sees each row, by household, role, person and, for an agent,
the areas its connection was given. The app connects as a role that can't bypass it, and won't start as one that can. A
request reads its person's role and access once, as its transaction starts: a change to them applies from the next request.

**Signing in.** Passkeys, or a password with an authenticator app. Owners and Adults must have a second factor.
Passwords are hashed with Argon2id and a secret pepper. Kids use a PIN, only on devices an adult has approved, and only
while that person is still an adult of the household. Ending a device ends the kid's sign-in on it. Sensitive steps,
such as showing an ID number or downloading a backup, ask again who you are. Signing out, or changing a password, also
ends the notifications the device gets. A device left idle has to sign in again, but gets them until that sign-in runs
out or is ended.

**Account recovery.** Someone with Settings, the Owner by default, can make a new invitation for a person who has lost
their way in. Using it replaces that person's password, passkeys and authenticator app, so it also lets whoever made
it sign in as them and see what is theirs alone. The app asks before making one, tells the person, and logs it and its
use in the security log. That holds after a change of role that ended their sign-in too. The address it is emailed to
is only theirs, or someone with Settings', to change, or an adult's for a Kid, never an agent's. One an adult gave a
Kid stays when they become a Teen, until it is changed. Changing a password ends an invitation nobody used.

**The security log.** The Owner reads it. Of an ID that is only its person's, it says that one was added, changed, shown
or deleted, never which or of what kind. What was logged while others could see the ID stays.

**Guessing.** Five wrong passwords for one name from one address are refused for 15 minutes. An account waits, up to
15 minutes, only from its tenth wrong password, and one is forgotten every two minutes (but not a wrong code after the
right password), so for someone who doesn't know the password, locking its person out takes several addresses that go
on trying. Someone who does know it can keep the account waiting with wrong codes: a passkey still gets in, and
changing the password stops it. Every address gets 30 sign-in tries in 15 minutes, and a signed-in person gets their
own 30 for confirming it is them. A right password with a second step still to come says so, as is usual, and doesn't
count as a wrong one unless the account is waiting already: a reused password can be confirmed this way, but not used
without the second factor. Wrong PINs are not forgotten with time: a kid's waits grow until the right one.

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
confirming it is them, and the client follows either change on its next call. A token is never a refresh token. An agent never
sees ID numbers, scans, birth places, Social Security records or credentials: this is in the code, not a setting.
The member number and photos of an insurance card are kept from agents the same way. A person who may see the card sees
both without signing in again, unlike an ID's number, because a card is there to be shown at a front desk.
A journal is seen by nobody but its person until they share it with the adults and whoever may see their health, and only
they and their agent write in it. A tag or number marked Just me stays its person's even then: the database leaves it out
for everyone else, their agent included, which is not told that there is one.
An agent reaches only its own person's
health, and that of people who gave its person access on their page in Family, never more of it than its person sees.
Nobody has that access at first. Each person gives it for themselves, and an adult also for a Teen or a Kid, after
confirming it is them; an agent never can. It also opens the records to a Teen, who otherwise sees only their own. A change
of role ends it. Deletes and sharing something private wait for a person's approval, unless the Owner turns that off. The request names
everything it would change, and an agent can have only so many waiting. What agents do is recorded for 90 days.

**Photos.** JPEG, PNG and WebP files are saved again without their metadata, so no photo says where it was taken. HEIC files
and PDFs are kept as they come, whatever is in them.

**On your devices.** The lists and items last opened are kept in the browser, so they can be read offline. ID numbers, files,
family details, private contacts' phone numbers, emails and notes, full serial and order numbers, settings and backups
never are. A private contact's name and dates can be, as they show on the calendar. What is kept is encrypted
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
