Upload to Loosely Planned
=========================

Copies files from this computer to Documents in Loosely Planned. It goes one way only: your files
stay where they are and are never moved, changed or deleted, and no document in Loosely Planned is
replaced or deleted. It needs Windows 10 or 11 and nothing else.


The folder
----------
Loosely Planned Uploads\   put files here, in the folder they belong in
   Script\                 this folder: the script, its settings and its log; never uploaded
   Projects\  Purchases\  Trips\ ...   the same folders as Documents, made at the first run


First time
----------
1. Make a folder named Loosely Planned Uploads somewhere it can stay, such as in Documents, and put
   this Script folder in it.
2. In Loosely Planned, open Settings > MCP connections > Create a token. Set Documents to "See and
   change". Give it Projects, Trips, Purchases, Autos and Shared contacts on "See" as well, for those
   whose folders you want here: a token doesn't see the folder of an item it can't see. Leave the rest
   on "Nothing". Copy the token: it is shown once. It ends after the time you choose there, a year at
   most.
3. In the Script folder, double-click "Preview (sends nothing)". A window asks for the address you
   open Loosely Planned at and the token, and checks them. If Settings > MCP connections shows an
   address of another site, use that one. It then lists each file and whether it would be uploaded,
   skipped or refused, and why. Nothing is sent or changed.
4. If that is right, double-click "Upload to Loosely Planned".
If Windows says it protected your PC, choose More info, then Run anyway: the file isn't signed.
The token has to be an adult's: for a Teen, each upload would wait for an adult's approval.


Each time
---------
1. Put files in the folder they belong in, and leave them there.
   - A folder you made in Documents: filed in the same folder there. A new folder inside one is made in
     Loosely Planned too, such as Taxes\2026\W2s.
   - Projects\<project>, and the same for Purchases, Trips, Contacts and Autos: filed in that item's
     folder, so it shows on the item. An item has a folder here once it has a file in Loosely Planned;
     add its first one there. Folders inside an item's work too.
   - Straight in Loosely Planned Uploads: added to Documents without a folder.
2. Double-click "Upload to Loosely Planned".

The window and "Upload log.txt" say what came of each new or changed file:
   Uploaded        it is in Loosely Planned now
   Already there   Loosely Planned has this file, so it wasn't sent: this script sent it before, or that
                   folder there has one of the same name and size
   Different       that folder there has a file of this name with other contents. Yours wasn't
                   uploaded. To upload it as well, give it another name.
   Deleted         it was in Loosely Planned, and was deleted there. It isn't uploaded again, even if
                   you change it. "Send deleted files again" asks which to upload after all.
   Refused         it can't be taken: it is a shortcut, a damaged picture, or larger than 10 MB (the
                   app itself takes larger ones). It is tried again only once the file changes.
   Left            it couldn't be sent now: Loosely Planned was down, the file was open, no item has
                   that folder's name, the file is straight in Projects or another of the app's own
                   folders, or Settings.txt ignores the folder it goes to there.
                   Every run tries it again; the schedule does once an hour.
A file that hasn't changed since the last run is skipped without asking Loosely Planned about it.
Loosely Planned stores a picture in a size of its own, so for a picture that the script didn't send,
"Already there" goes by the name alone, and says so. If yours is another picture, give it another name.
Another kind of file of the same name and size is taken for the same file. In the rare case that it
isn't, upload it in Documents.

Left alone:
   - a folder beside Script whose name isn't one of Documents' folders, and all that is in it
   - Health and Family: add those files in Loosely Planned itself
   - shortcuts straight in Loosely Planned Uploads, and hidden files
   - files a browser is still downloading (.crdownload, .part, .tmp), until they are finished
The first run in a place that already holds other files or folders shows how many files it would
look at, and does nothing unless you answer Y.


Settings
--------
"Settings.txt" in this folder is made at the first run. Change it in Notepad:
   - Ignored folders: not made here, and nothing in them is uploaded. Write them from the top, with the
     name a folder has here or in Loosely Planned (_ for a / in it), such as Contacts or Taxes\W2s. One
     renamed there later is still ignored; one moved there isn't.
   - Who sees new files: only me (as it starts), adults, or everyone in the household. With only me, a
     file is private to the person the token belongs to, in any folder, until they share it in Loosely
     Planned. A new folder that the script makes there isn't private: others who use Documents see its
     name, but not your private files in it.
If a line can't be followed, or an ignored folder is neither here nor in Loosely Planned, nothing is
uploaded until you put it right.


The token
---------
It is saved encrypted for your Windows account, in %LOCALAPPDATA%\LooselyPlannedUpload. It is never in
this folder or in the log. Treat it as a password. The script asks again when the token ends or is
refused; "New token" asks at any time. To stop it working, disconnect it in Loosely Planned (Settings >
MCP connections). What the script does shows there under Agent activity, as your agent's.
The record of what was sent is in the same place (sent.json and files.csv). Keep it: without it, a
file deleted in Loosely Planned would be sent again.


On a schedule (off unless you turn it on)
-----------------------------------------
"Schedule (optional)\Turn on" uploads every 15 minutes while you are signed in to Windows, with
no window. While nothing here has changed, it doesn't contact Loosely Planned. If it needs a new token,
or can't follow Settings.txt, it leaves "UPLOADS STOPPED - read me.txt" in Loosely Planned Uploads.
Turn it off before you move or delete the folder, and on again after a move.
