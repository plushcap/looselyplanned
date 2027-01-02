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
   Taxes\  Manuals\ ...   any folder of your own: made in Documents with its first file


First time
----------
1. Make a folder named Loosely Planned Uploads somewhere it can stay, such as in Documents, and put
   this Script folder in it.
2. In Loosely Planned, open Settings > MCP connections > Create a token. Set Documents to "See and
   change". Give it Projects, Trips, Purchases, Autos, House and stuff, and Contacts on "See" as well, for those
   whose folders you want here: a token doesn't see the folder of an item it can't see. Leave the rest
   on "Nothing". Copy the token: it is shown once. It ends after the time you choose there, a year at
   most.
3. In the Script folder, double-click "Preview (sends nothing)". A window asks for the address you
   open Loosely Planned at and the token, and checks them. If Settings > MCP connections shows an
   address of another site, use that one. It then lists each file and whether it would be uploaded,
   skipped or refused, and why. Nothing is sent or changed.
4. If that is right, double-click "Upload to Loosely Planned".
If Windows says it protected your PC, choose More info, then Run anyway: the file isn't signed.
Where people are still Adults and Teens, the token has to be an adult's: for a Teen, each upload would wait for an adult's approval.


Each time
---------
1. Put files in the folder they belong in, and leave them there.
   - A folder of your own, such as Taxes\2026\W2s: filed in the same folder in Documents. One that
     isn't there yet is made there, once it has a file.
   - Projects\<project>, and the same for Purchases, Trips, Contacts, Autos, House
     and Stuff: filed in that item's folder, so it shows on the item, once the item has a file in
     Loosely Planned. The item's name alone will do. Any other folder there is made in Documents as an
     ordinary one, which isn't tied to an item. Folders inside these work too.
   - Straight in Loosely Planned Uploads: added to Documents without a folder. Find them there under
     "Not in a folder".
2. Double-click "Upload to Loosely Planned".

The window and "Upload log.txt" say what came of each new or changed file:
   Uploaded        it is in Loosely Planned now
   Already there   Loosely Planned has this file, so it wasn't sent: this script sent it before, or that
                   folder there has one of the same name and size
   Different       that folder there has a file of this name with other contents. Yours wasn't
                   uploaded. To upload it as well, give it another name.
   Deleted         it was in Loosely Planned, and was deleted there. It isn't uploaded again, even if
                   you change it. "Send deleted files again" asks which to upload after all.
   Refused         it can't be taken: it is a shortcut or a damaged picture. It is tried again only
                   once the file changes.
   Left            it couldn't be sent now: Loosely Planned was down, the file was open, its
                   folder was moved there, the file is straight in Projects or another of the app's own
                   folders, Settings.txt ignores the folder it goes to there, or it is larger than
                   Loosely Planned takes: 200 MB, unless its MAX_UPLOAD_MB says otherwise, and 10 MB
                   from this script before the release that came with it.
                   Every run tries it again; the schedule does once an hour.
A file that hasn't changed since the last run is skipped without asking Loosely Planned about it.
Loosely Planned stores a picture in a size of its own, so for a picture that the script didn't send,
"Already there" goes by the name alone, and says so. If yours is another picture, give it another name.
Another kind of file of the same name and size is taken for the same file. In the rare case that it
isn't, upload it in Documents.

Left alone:
   - Health and Family: add those files in Loosely Planned itself
   - shortcuts straight in Loosely Planned Uploads, and hidden files
   - what Windows keeps for itself, such as Thumbs.db
   - files a browser is still downloading (.crdownload, .part, .tmp), until they are finished
The first run in a place that already holds other files or folders shows how many files it would
look at, and does nothing unless you answer Y.


Settings
--------
"Settings.txt" in this folder is made at the first run. Change it in Notepad:
   - Ignored folders: not made here, and nothing in them is uploaded. Write them from the top, with the
     name a folder has here or in Loosely Planned (_ for a / in it), such as Contacts or Taxes\W2s. One
     renamed there later is still ignored; one moved there isn't.
If a line can't be followed, or an ignored folder is neither here nor in Loosely Planned, nothing is
uploaded until you put it right.
Everyone in the household sees what is uploaded.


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
can't follow Settings.txt, or has to ask whether to use the folder (also after an update of the
script), it leaves "UPLOADS STOPPED - read me.txt" in Loosely Planned Uploads.
Turn it off before you move or delete the folder, and on again after a move.
