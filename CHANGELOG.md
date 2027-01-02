# Changelog

Changes people running Loosely Planned will notice, newest first. Each release is a git tag `vX.Y.Z`. Before cutting
one, give its entries a heading of their own, `## X.Y.Z (YYYY-MM-DD)`, under an empty Unreleased.

## Unreleased

- The Windows upload script makes the folders Documents doesn't have yet. It left any folder of your own alone, with all
  that was in it, and waited for one in Purchases and the app's other own folders. One there with an item's name goes to
  that item, and Thumbs.db and its like are left alone. It also says where a file in no folder went, and that a preview
  uploaded nothing. Replace the files in your Script folder but Settings.txt, then run it by hand once, also where it is
  on a schedule: it asks whether to upload every folder.
- **Stuff is a new page, for what you own and look after: appliances, tools, gear.** Each has a photo, its make, model
  and serial number, where it is, and whether it is in use, stored or gone. An appliance can be in a house and a room,
  and then it shows in House › Appliances too: it is the same one in both.
- Houses, cars and stuff are looked after the same way, with the same tabs: Maintenance, Parts or Supplies, Purchases,
  Warranty, Documents and Links.
- **All maintenance is now tasks.** Add a repair, or upkeep that comes round, in the Maintenance tab, and it is in Tasks
  too. “Log work” on a car and “Mark done” in the house are gone: finish the task, and say what it used, who did it and
  when. Work from before you had it can be added as well.
- What was done stays in a history below what is coming up, also when its task is deleted. Print history makes a page of
  it for a buyer or your own files, without your notes.
- A task has tabs: Details, Purchases, Documents and Links. What its purchases cost is what the work cost. A job that
  grows can be made a project, which takes everything along. A finished task says when it was done, which you can change.
- **A purchase is now only what was spent,** and can say what it was for: a house, a car, stuff, or several. Each of them
  shows all its purchases and what they came to. After this update:
  - a home among your purchases is a house only in House, and keeps its purchase and its papers;
  - an appliance, a tool, or any purchase that had a place, a model, a serial number, a warranty or sizes is also in
    Stuff, with all of that, and its purchase stays in Purchases. What is only money spent stays there alone;
  - work on a car that had both a typed cost and purchases costs what was typed still: what the purchases didn't come to is
    a purchase of its own, “the rest of the cost”. Where they came to more, they count, and the typed cost is in its notes;
  - purchase categories no longer ask whether they are for things or homes.
- A warranty is on a house, a car or stuff, with the purchase it came with. A car’s can end at a mileage too.
- For an assistant, House and Stuff is an area of its own. One that had Purchases has it now. Its tools for maintenance,
  history, parts, sizes and warranties are the same for all three (`maintenance_*`, `parts_*`, `specs_*`, `warranties_*`),
  in place of those of `autos_*`, `house_*` and `purchases_*`, and there are `stuff_*`. What it asked before this update
  expires.
- A file can be up to 200 MB, in place of 50, or of 100 in 1.28.0, and from the Windows upload script too, which took 10.
  Use this release’s `docker-compose.yml`, take `MAX_UPLOAD_MB` out of `.env` if you set it, and replace the files in your
  Script folder but Settings.txt. What the script refused as too large goes up in its next run. What is in front of the
  server may have a limit of its own: Cloudflare’s is 100 MB on its Free and Pro plans. A file that an assistant sends with a tool
  stays at 10 MB.
- **Everyone in the household now sees and changes everything, but journals. Before you update, have each person look
  through what they had limited to themselves or to the adults: it opens to everyone.** That is contacts, tasks, task
  categories, files, folders, IDs and health records. New files are open to everyone too. What entries further down say
  about Adults, Teens, Kids and who sees what is how it was before.
- A journal is private to its person until they open it to the household, behind the gear on its page. Every journal
  starts private after this update, one the adults could see included. Tags marked Just me stay hidden either way.
- Adult, Teen and Kid are gone, and so are what each role may reach, PINs and the devices approved for them. One person
  is still the Owner, for settings, backups and who is in the household. A child who signed in with a PIN needs an
  invitation (Settings › People and agents), and everyone now needs a passkey or an authenticator app.
- Everyone can have an assistant. It reaches what its person sees in the areas you give it, the whole family's health
  included if you give it Healthcare, but never another person's journal. Anything it asked before this update
  expires, and it only asks its own person, about what it would delete. A connection an
  assistant has now keeps the areas its person had in full, and loses the others, such as Healthcare for a Teen's: give
  those again in Settings › MCP connections if you want it to have them. A connection of someone whose role could have
  no assistant ends.
- An insurance card is one of a person's IDs again, in Family and in Healthcare. Its plan, with what visits cost and the
  numbers on the back, is entered once for everyone on it. Cards that said the same of their plan share one now. A card
  can have an expiry date, with a reminder.
- Medical files are ordinary files in Documents: they can be moved like others, also out of a person's Health folder,
  which asks first, and shown on other items.
- Notes about a contact and about someone's health work the same way, with the same form. For an assistant they are
  now `notes_list`, `notes_save` and `notes_delete`, in place of the tools for each.
- Upload files from a folder on a Windows computer. Copy `scripts/desktop-upload/Script` into a folder there, and what
  you put in that folder goes to the same folder in Documents, when you run it or every 15 minutes. It never changes or
  deletes a file on either side, and uses a token from Settings › MCP connections. Its README.txt has the steps.
- Wrong passwords are forgotten with time, one every two minutes, so somebody guessing at a name no longer keeps its
  person waiting. A right password doesn't count as a wrong one, even with the code still to come, unless the
  account is waiting already. Wrong codes after a right password are kept until its person signs in.
- Changing a password also ends an invitation nobody has used yet. What a signed-out device had begun, such as a new
  password or a connection for an assistant, isn't finished.
- Signing in on a browser ends the session it had before, and signing out works even when the session has already ended.
- A phone or a computer gets notifications only while it is signed in: signing out, there or from Settings, stops
  them. One nobody has used for a while still gets them, until its sign-in runs out or is ended. After this update a
  device that had them turns them on again by itself when the app is next opened on it.
- Devices approved for kids stop working when the adult who approved them leaves or is no longer an adult, and
  removing a device signs out the kid on it. Kids enter their PIN again once after this update.
- An email address, which invitations are sent to, is changed by its own person or by whoever makes invitations, and
  by any adult for a Kid. An assistant can't change it. Someone is told when another person changes their
  address, or makes an invitation that replaces how they sign in.
- Settings › Backups shows how a copy to S3 went as soon as it ends. It could show the copy before for up to 15 seconds.
- Documents has folders you arrange yourself. Make them in Documents, or inside the folder of a purchase, project, trip,
  car, contact or person, and drag files and folders to where they belong or into the order you like. Choose several files
  to move or delete them together, or use “Move to…” on a phone. Deleting a folder deletes nothing in it: what it held
  moves up one level.
- Purchases, projects, trips, autos, the house, contacts and Family show their files the same way, folders included, and
  let you choose the folder a new file goes in. A file already in Documents can be shown there too. Trips has a Documents
  tab for them.
- A contact whose folder has someone else's files can't be made private until those are moved out, so nobody loses sight
  of their own files.
- A purchase has tabs: Overview, Documents, Warranty and Links, where its videos and links now are.
- A project has tabs too: Plan, Budget, Documents and Links. What it is linked to is now called “Goes with”.
- Links is a tab on every project, purchase, trip and car, and on the house, for videos and pages worth keeping. One link
  can be on several of them, and on routine maintenance: put a saved one on something else instead of typing it again,
  and changing it changes it everywhere. Taking it off the last thing it is on deletes it. The links you had are kept,
  and the same page with the same title is now one link.
- An assistant adds, shares, changes and takes off links one at a time, and asks you before it changes the address of
  one or deletes one. Requests to change a project, a purchase or routine maintenance that still wait for your approval
  at this update expire, so the assistant has to ask again.
- When an assistant asks for your approval, the request now says what it is about by name, everything it would change,
  each thing it would remove from a list, and why you are asked. It is read afresh each time you look, and names nothing
  you can't see yourself. If it would delete or show something else by the time you approve, nothing happens and the
  assistant has to ask again.
- An assistant now also asks before it gives a hidden task to someone else or takes it from whoever has it, lets more
  people see a health record or a file, hides a contact, file, task, work item, health record or category from people
  who see it, replaces or removes a contact's or a car's photo, swaps a file on a contact, reopens a task whose next
  turn someone has changed since, or takes back work on a car that such a turn came from.
- What a Teen's assistant asks about something private goes to the Teen, never to the adults. A change to something
  shared that involves something private is refused, since nobody could be asked about it: the Teen makes it in the app.
- A request to delete something with its files, or a lab test with its results, names each of them.
- Requests still waiting when you update expire: the assistant asks again, with the new details.
- An assistant can have 20 requests waiting and make 60 an hour, and asking for the same thing twice makes one request.
  Disconnecting it, or turning it off, ends what it was waiting for.
- Work items that would go for good with a hidden task take someone who can change projects.
- What is private shows less of itself. Adding a doctor, an optimal range or an imported record for someone no longer
  fails because of a private one they have, and merging two doctors keeps what each person sees apart. So a doctor can be
  in someone's care team twice, once for them alone.
- Hiding a visit also hides the doctor it brought to the care team, and takes its follow-up tasks from anyone who can no
  longer see it, leaving them as they are to whoever can. A follow-up its person made stays theirs. Notes and files on a
  health record kept for the adults are for the adults too, but what its person added stays theirs to read and can't be
  put there. What the adults keep for themselves stays theirs when its person hides the visit it came from. What was
  hidden before this version is put right the same way.
- An ID for adults only is hidden from Teens whatever their role may do in Family. A reminder about an ID goes only to
  those who can see it, and so do its renewal tasks, also when the ID is made private later. A finished one is then seen
  only by whoever had it. The security log no longer says which "only me" ID was used.
- An import tells you when a record is already here and seen by more people than you asked, and changes nothing on it.
  What you delete stays deleted, however long ago that was.
- Only the person who added a file can move it to a private contact's folder. A private contact's folder stays private
  once the contact is gone. Deleting a folder takes having made it, or everyone's documents.
- When someone else signs in on a shared computer, other tabs still open for the last person close what they show, and
  what was kept for offline goes. Private contacts' phone numbers, and the names of files and expiring IDs, are no longer
  kept for offline.
- The server keeps going when its database closes a connection, and while many large pictures come in at once: each
  person's files go up and down a few at a time, and other pages no longer wait for them. It refuses new files before
  the disk is full, while about 1 GB is left. An approval given while the server is too busy goes back to waiting, so it
  can be given again.
- Dates you enter go from 1800 to 2200, and a repeating task ends there. Folders can be 20 levels deep.
- An assistant sends one message in each request, as the current MCP protocol says. Lists of messages are refused.
- Notifications go to each device by itself, so one that doesn't answer holds up no other. A person's 20 newest devices
  get them.
- Insurance cards are only in Healthcare now, on the Insurance tab, where they are added and changed as before. A person's
  page in Family links to theirs.
- Health is now two pages. Fitness has Activity (which was the Fitness tab), Workouts, Body and Journal. Healthcare has
  the rest: visits, doctors, blood work, medications, vaccines, eyes, insurance, documents, notes and reports. Each has
  its own place in the menu, old links lead to the right one, and what each person can see is the same on both.
- A weight typed in by hand no longer shows among the draws in Blood work and on the Overview. Those are on Fitness,
  in Body, under Weigh-ins, where each opens to correct or delete it. One from a visit, a lab
  or a doctor stays a draw.
- House is a new page for looking after your home. A home in Purchases is a house here, and a second one is listed beside
  it. Rooms and paint keeps every color, inside and out: the brand, the color's name and code, the sheen, when it was
  painted and what is left over. Each room shows its paint, appliances, projects, maintenance and photos together.
- Routine maintenance for the house is ordinary repeating tasks, with what each needs beside it: how to do it, videos and
  links, the supplies it takes and where each goes. Each shows in Tasks and on Home once it is nearly due. Ticking one
  that uses supplies asks what was used and takes it off what is on hand.
- Supplies and parts keep how many are on hand, what each is for and where to buy it, and the page says what to buy
  before the next time. Shut-offs, breakers and filter sizes are cards and lines you lay out yourself.
- Repairs and bigger work on the house are ordinary projects, which can now be linked to a room, keep links to videos and
  pages, and be added as already done. An appliance is an ordinary purchase, which can now say which house and room it
  is in, and keep its sizes, parts, links and the work done on it. Whoever can see Purchases can see House.
- What a home or an appliance cost isn't counted as spent on a project that works on it. A project already linked to a home
  shows less spent than before.
- When a Teen's assistant would drop something from a list of links, parts or sizes, an adult is asked, as for anything
  else it changes. The Teen alone was asked before.
- Autos is a new page for your cars. Each has its routine maintenance, due by miles, by time or both, whichever comes
  first, or once at a mileage. It keeps how to do it, the sizes to have ready, the parts it takes, its documents, and
  links to videos. Parts of one kind stand in for each other, each with how many are on the shelf and links to where you
  buy it. Sizes and specs are cards and lines you lay out yourself. Each car can have a photo.
- A car's routine maintenance is ordinary repeating tasks, which can now repeat by mileage. Each shows in Tasks and on
  Home once it is nearly due, with its steps, sizes and parts, and a button under the list shows the rest. Ticking one
  writes it in the car's history and asks what was done. Log work you did or a shop did, with its cost, parts and
  receipts, and its task is done too. Files go in the car's own folder in Documents. A category that hides its tasks
  can't hold routine maintenance: everyone who can see a car sees what is due on it.
- A project can be linked to a car, for big repairs. The car's Maintenance tab lists its projects and can start one.
- A car's mileage is typed in, with a guess in between, or read from Home Assistant. The Owner connects it in
  Settings › Home Assistant, and the gear on a car's Maintenance tab chooses its odometer. It is only ever read.
- Health has a Body tab for what a scale measures: weight, body fat, muscle, water and bone, and visceral fat, basal
  metabolic rate and metabolic age where the scale gives them. Trends shows what a weight is made of and what changed,
  with a line where a new scale took over, and Weigh-ins lists every time you stood on it. Weight and BMI moved here
  from Fitness, whose old links still work.
- It is filled from Withings. The Owner adds a Withings app in Settings › Withings, then each person connects their own
  account on the Body tab. Sync now is on the page, and the gear beside it sets when Withings is read, who sees it, and
  disconnecting. From your first weigh-in there, the weight typed into Whoop no longer counts.
- What Withings brings in is private to the person until they choose otherwise, and no assistant can see it, whatever it
  was given access to.
- When the household changes a marker's unit, what was kept in the old one is turned into the new one, typed results too,
  wherever there is a way, such as from kilograms to pounds. What can't be turned is listed below the chart, no longer
  drawn as if it were in the new unit. Changing a result's value also changes what it was converted to.
- Health has a Workouts tab: each workout with its exercises, sets, reps and weight, each exercise over time with its best
  set and estimated one-rep max, and the weeks added up, with sets by muscle and personal bests. It is filled from Hevy:
  each person with Hevy Pro connects their own account with the key Hevy gives them, on the Workouts tab. Sync now is on
  the page, and the gear beside it sets when Hevy is read, who sees the workouts, and disconnecting. What Hevy brings in
  is private to the person until they choose otherwise, and nothing in Hevy is ever changed.
- A workout that both Hevy and Whoop recorded shows once, with the sets from one and the heart rate, strain and energy
  from the other. Each keeps its own record, so a change in one never undoes the other's part. The list of Whoop
  workouts moved from Fitness to the Workouts tab, and assistants get both together.
- You can put the menu in your own order, in Settings › Account. Nobody else's menu changes. On a phone, the tabs at the
  bottom and the list under More follow it too.
- When an agent's change waits for your approval, the agent is now told to send you to Notifications, behind the bell,
  where the request is.
- Doctors and the practices they work at are tied together. A doctor's form has their practice, which can be added on the
  spot, and their specialty. A doctor's page shows the practice with its address, phone and booking link, and a
  practice's page lists its doctors, with whom each one sees, and adds another. Health › Doctors groups a person's
  doctors under each practice. A practice with no doctor named yet asks for one. Clinics are now called practices.
- A project's work can be put in milestones. A milestone has owners, a target date, a description, a budget and what has
  to be true for it to be complete. It is never a task, so it isn't on Home or in anyone's list. It shows when its first
  task starts and its last one is due, the project shows the same for all of them, and both say when they are past their
  target or will run past it.
- A project can hold work items: what needs doing that isn't a task yet. One can be in a milestone or part of a task, is
  on nobody's list, and becomes a task when you say so. A task can go back to being one.
- A project shows as an outline, a board to drag work between milestones, or a timeline. On a phone, a caret opens the
  work items of a task.
- A project's settings, behind the gear, choose who gets a new task that names nobody: whoever adds it, or nobody yet.
- Tasks can have a start date, and can wait for another task or a milestone. The person who has a waiting task is told
  when it is ready to start.
- A project can be planned or on hold, as well as active or done. The open tasks of a project on hold leave Home,
  the calendar and everyone's lists until it is picked up again.
- A project can be copied, with every date moved by as much as its start.
- **A purchase linked to a project now counts in the project's spending**, in the milestone you choose. If you had also
  typed one in as spending, it counts twice until you remove the line you typed.
- Health has a Journal tab for how your days go: mood, stress, coffees, work, travel, and any tag or number you add, in
  topics you make your own, with notes. A new day suggests the numbers you usually have, one button fills them all in,
  and nothing suggested counts until you press Looks right. Worked out is suggested when your tracker recorded a
  workout. Trends compares the days with a tag, or with more of a number, with the days without it: sleep that night,
  and recovery, heart rate variability and resting heart rate the next morning. It says when a difference could be
  chance. A journal is only yours until you share it with the adults and whoever you gave access to your health. Your
  agent can read it and add to it, you can undo what it adds, and it never sees a tag you mark Just me.
- Each person chooses when their Whoop is read: every so often (from 30 minutes to a day), at up to six set times of the
  day, or both. It stays every hour until changed.
- Your Whoop connection no longer takes up space on the page. A gear at the top right of Health › Fitness opens it: read
  now, when it is read, who sees it, and disconnecting. A notice shows above the readings only when Whoop needs you.
- Health has a Fitness tab in place of Daily. It shows what a watch or a tracker measures, whichever one did:
  results imported from an earlier tracker and Whoop's readings are on the same charts, with a line where Whoop starts.
  It has recovery, heart rate, sleep by stage, steps and strain over 30 days, 90 days, a year or everything,
  and each chart can be read as a table.
- Health has a Blood work tab in place of Results, with only lab results. Markers out of range come first with every
  result so far, then each group of markers with its latest result drawn against the lab's range and your own, how it
  changed, and the draws. The days a tracker's import recorded are no longer listed as draws, or counted on Overview.
  Old links to Daily and Results still work.
- A result in another unit than its marker's is compared only with the range its lab printed. Before, its number was held
  against the marker's ranges as if it were in the marker's unit.
- The sections of a page look like the tabs of a file folder: in Health, a trip, Family, Settings, and the steps for
  setting up an MCP client. On a phone, or in a window too small for every tab, they are a list at
  the top to pick from.
- Health has an Insurance tab, so insurance cards are no longer above the files on its Documents tab.
- Text, buttons, rows and the space between them are smaller on a computer, so more fits on the screen. Pages are no
  longer drawn larger on a very large screen. Phones, and tablets used by touch, keep their sizes.
- Backups can be copied to an Amazon S3 bucket of your own, without making an AWS key. Settings › Backups gives you a
  template that sets AWS up, takes the four values it answers with, and then copies every backup and each new one. The
  server signs in with a certificate it makes itself, and may only add backups and list them: it can't read, replace or
  delete one, so a stolen server can't take the copies away. Each backup shows whether it is in S3. A guide in the app
  covers every step, restoring, renewing the certificate after five years, and a stolen server.
- Long lists are searched instead of scrolled. Choosing a contact, a file, a doctor, a marker or a medication opens a
  search with what it finds under it, by name, phone number, email or employer, and reaches every one: before, only the
  first 200 contacts or files were offered. Any other list with more than a dozen choices, such as time zones or many
  categories, does the same. Linking something lists what there is before anything is typed.
- A new layout for computers, which uses the whole width of the screen. The menu is a dark strip of icons on the left,
  and the top bar keeps search, notifications and your account. Tasks, Purchases, Contacts, Projects and Trips keep
  their list on the left, with what is open beside it and what goes with it on the right. With nothing open, Tasks,
  Purchases and Contacts show an overview there. Phones keep the layout they
  had.
- Tasks, Purchases and Contacts can be shown as a table on a computer, sorted by any column. Each browser remembers the
  choice.
- The Calendar opens on two weeks on a computer, with a row for each person, one for everyone, and trips across their
  days. Projects and trips further out are drawn on a line below. Month and Agenda are still there.
- Home on a computer lists the next two weeks with everyone's tasks, trips, important dates and expirations. On a phone
  it has the trips, dates and expirations under Next two weeks.
- On a computer, Tasks starts in the order things are due. Choose By rank to drag them. Phones still start with rank.
- The app's text is set in Atkinson Hyperlegible, made to be easy to read.
- Insurance cards. Each person's page in Family has an Insurance section: add a card with what is printed on it (the
  insurer, plan, member and group numbers, pharmacy numbers, copays, yearly limits, and who to call) and a photo of
  each side. The same cards show at the top of the Documents tab in Health. A card shows to the same people as a health
  record, and its photos with it. The member number is encrypted. Agents get `health_list_insurance`,
  `health_save_insurance` and `health_delete_insurance`, but never the member number or the photos.
- Loosely Planned is easier to put on a phone. Notifications has a new This device section: an Install button where the
  browser has one (Chrome on Android, and on computers), and the steps on an iPhone, iPad or other Android browser. More
  has Install the app until it is. The icon fills its shape on Android, and holding it offers Tasks, Calendar and Trips.
- Notifications have a switch for each device that shows whether it gets them, and a button that sends a test. They say
  more than their title, the app's icon shows how many are unread where the phone does that, and opening one marks it read
  and uses the window that is already open, unless a form is open in it. On an iPhone they no longer depend on the app having been opened lately. On
  Android, open the app once after the update, or the first notification can come without its words.
- Reminders of a shared contact's birthday or other date go to everyone who can see shared contacts, not only to whoever
  added the contact. Who to remind can still name some people instead. A private contact's go to its owner alone, as
  before.
- Every doctor, clinic and lab in Health is a shared contact, so all of them are found in Contacts, where a Doctors
  filter lists them alone. When the server is updated, any that had no shared contact gets one: a shared contact of the
  same name when there is one, else a new one. A contact can have a website and a booking link, and the Doctors tab
  shows both. Adding or editing a contact uses the same form in Contacts and on the Doctors tab, with the phone, email,
  links and what Health keeps (the type, a lab's CLIA number, other names and notes). On the Doctors tab it also holds
  the doctor's place in the person's care, and a new one starts with the type Doctor. A contact's page can change whom
  a doctor looks after, and add a person. A doctor on anyone's doctors or health records can't be deleted, from Health
  or from Contacts. Renaming a doctor's contact renames them in Health, and merging two contacts merges the doctor too.
  For agents: `health_save_provider` adds a contact for a name it is given and no longer renames one,
  `contacts_create` and `contacts_update` take `phone`, `email`, `website` and `booking`, and `contacts_list` takes
  `doctors`.
- Health has a Vaccines tab: each vaccine a person was given, with where and the date. What and where are typed, with
  the vaccines and places already known offered: each place is a shared contact, and a new one is added to Contacts. A vaccine can also be added from the visit where it was given. Vaccines recorded before as medications
  of kind Vaccine show here, and no longer among Medications or under Taking now. Agents get `health_list_vaccines` and
  `health_save_vaccine`.
- People can give each other access to their health. Each person's page in Family has a Health access list: check
  someone, and they and their agent can read and change that person's health records (visits, doctors, labs, medicines,
  notes and files). So a parent's agent can plan a child's visits, and a Teen can see a parent's records once the parent
  checks them. Nobody is checked at first. Each person chooses for themselves, and an adult also for a Teen or a Kid. A
  record marked Only me stays with its person, and one for adults only stays with the adults.
- Purchases are grouped by category: Homes, Vehicles, Appliances, Electronics, Furniture, Tools and Outdoor to start
  with. The Owner adds, renames, orders and deletes them in the new Settings › Purchase categories, and gives each an
  icon. The filters above the list can show one category, with totals of its own. A category can be for homes or land:
  what is in it has an address, who it was bought from and closing papers in place of a serial number and receipt. Any
  file can now be marked as closing papers, a deed or title, a contract, an inspection or appraisal, a loan or
  mortgage, or insurance. Categories replace the Type that was typed on each purchase. When the server is updated, a
  type naming one of the starting categories becomes it ("Kitchen appliance" becomes Appliances), any other becomes a
  category of its own, and a purchase with no type, or Other, has no category. Agents get `purchases_list_categories`
  and, for the Owner's, `purchases_create_category`, `purchases_update_category`, `purchases_rank_category` and
  `purchases_delete_category`. Purchase tools take a `categoryId` where they took a `type`. A receipt filed elsewhere
  and linked to a purchase now counts as its receipt.
- Health has a Doctors tab: each person's doctors, dentists and others, picked from Contacts, with how to reach them
  and their last and next visit. People can share a doctor. A doctor someone no longer sees can be archived for that
  person, keeping their visits and records, and brought back. A visit's doctor is picked from the person's doctors or
  any shared contact, and a new one joins their doctors. A contact's page shows whom they are a doctor to, with recent
  visits, to people with Health. Agents get `health_archive_care_team` and `health_doctor_to`, and
  `health_save_care_team` and `health_save_visit` take a `contactId`.
- Pages open much faster: Home, the calendar, tasks, contacts, files, search and Health's daily readings most of all. The database looked up each person's role and
  what it may do again for every row it checked, so a household with a few hundred contacts and files spent a second or
  more on Home. It now reads them once as each request starts. Nothing changes in who sees what.
- A file can show on more than one record. It still lives in one folder, and from its Edit dialog it can also be shown
  on other projects, trips, purchases, contacts and people. Each item's Files list its own files and the ones linked
  to it, with where each is filed, and a linked file can be taken off an item without deleting it. Deleting an item
  with its files keeps any file that is linked somewhere else. A health file can be about several of its person's draws,
  visits, medication courses and eye exams at once (choose them from the link button beside it in Health), and it is
  private when any of them is. Agents get `documents_of_item`, `documents_link`, `documents_unlink` and
  `health_list_file_records`. `health_upload_document` and `health_update_document` take a `records` list, and refuse
  the single `testId`, `visitId`, `medicationCourseId` and `visionPrescriptionId` they took before.
- Bulk imports for Health, for agents and the API: markers (`health_import_biomarkers`), days of results
  (`health_import_results`: each day a draw with its results nested in it, the draw made when it isn't there yet) and
  notes (`health_import_notes`). Every record carries an import key such as `garmin:2025-06-13:resting_hr`, so sending
  an import again changes only what differs and never adds a duplicate. An entry that can't be saved is answered with a
  code and a reason, and the rest are still saved. See docs/health-import.md.
- Health files live in Documents. A Health folder holds a folder for each person, made with them, and people can add
  their own folders inside theirs. Every file in a person's Health folder is one of their health records, whether it was
  added from Health or dropped into the folder in Documents, and it shows by Health's rules: to the person and adults
  unless changed, never to a Kid, and to an agent only for its own person. A health file can be renamed and moved within
  its person's folder from Documents; what it is, its record and who sees it are changed on its Health page. Health
  files kept before this release move into their person's folder when the server is updated.
- Whoop in Health: a new Daily tab shows each day's recovery, heart rate variability, resting heart rate, sleep, strain,
  steps and workouts, with a chart of any marker against the person's usual value over the month before. The Owner adds
  a Whoop app once in Settings › Whoop; each person who wears one connects their own account from Health › Daily. The
  first read brings the whole history, then the server reads every hour (or on Sync now). Whoop readings are private to
  the person until they choose who else sees them, and they can disconnect or delete what Whoop brought in.
- Health visits: plan a doctor's visit, see the prep sheet before it (open questions, what the person takes, results
  since the last visit), and mark it done with what the doctor said, the answer to each question, and the draws,
  prescriptions and reports that came from it. A follow-up date makes a private task to book it. Each person has a care
  team of their doctors, dentist and pharmacy. Visits show on the calendar to those who may see them. Reports gives a
  printable health summary, an emergency card and a vaccine record for each person.
- Health: each person's lab draws and results, with every marker's trend over time drawn against the lab's range, the
  optimal range and the person's own target, and the medicines that move it. Also medicines and supplements with their
  doses over time, eye prescriptions, notes and questions for the next visit, and reports and scans. Labs and doctors
  are contacts. Adults see each other's records by default, a Teen only their own, a Kid none; a person can keep a record
  to themselves, and their agent reads only their own. The Owner can change who sees what in Settings › Roles.
  Records kept in Coralbase come in with one command ([docs/coralbase-import.md](./docs/coralbase-import.md)).
- Invitations can be sent by email. The Owner enters an SMTP server in the new Settings › Email (host, port, username,
  password, and the sender's address and name) and can send a test email from there. The invite dialog then has an
  email address field, filled in from the person's profile, and **Send by email**; copying the link still works. Mail
  goes over TLS only: port 465, or STARTTLS on any other. A person's profile gains an email address.
- MCP clients can connect with a token, for a server on a home network that hosted connectors can't reach. In Settings ›
  MCP connections, **Create a token** names the client and your agent, chooses what it may see and change, and how long
  it lasts (30 days, 90 days or a year). The token is shown once, with what to paste into Claude Code, Claude Desktop, a
  project's `.mcp.json` or another client. Every connection, OAuth or token, now has **Change access**: giving less works
  at once, giving more asks you to confirm it's you, and only the agent's own person can give more.
- Contacts are a full address book. A contact is a person or an organization, with first, middle and last names,
  prefix, suffix and nickname, tags, a favorite star, and an archived status. Each has any number of phones, emails,
  websites, social profiles and messaging handles; structured addresses; a job history at organizations, which gives
  the current employer; dated notes and follow-ups; attached documents; and relationships to other contacts, recorded
  once and read from both ends. Contacts can share a household and its mailing address, and duplicates can be merged.
  A person's name shows as the name they go by, or their first name, and their last name: there is no separate name to
  type. An organization keeps its one name.
  Important dates gain death, work anniversary and met-on, and a date can be kept without reminders. Contacts made
  before this change are not carried over: the old name, category, phone, email and address fields are gone.
- The code is formatted with Prettier at 120 columns, and CI checks it. Run `npm run format` before committing.
- The browser now keeps its session sealed with the server's key, and the page's proof of origin no longer comes from the
  session token. Everyone signs in again once after upgrading.
- Every request to the app's API counts toward two ceilings: 6,000 every five minutes from one address, and 3,000 for
  one signed-in person. The app sends far fewer; a runaway script, a flood or a stolen session is stopped.
- The app no longer holds the database owner's password. Migrations run in a `migrate` service that stops when done,
  and backups in a `worker` service. Restoring a backup is now a command on the server (see docs/backups.md), not a
  button in Settings › Backups.
- Tasks keep one order per list. Moving a task in Mine no longer moves it in Everyone, or in anyone else's Mine.
- A contact's photo can be cropped before it is saved: drag the square or move it with the arrow keys, and zoom with the slider.
- Agents are told to draft a message for each birthday and anniversary in the coming week, and the MCP server offers a
  `draft_date_messages` prompt that does it. `dates_upcoming` can list only the dates that still need one.
- Opening an ID scan asks who you are again, as showing an ID number does.
- Kids can still change trips and their plans, but can no longer delete a trip.
- The database itself now refuses what the app already refused: an agent deciding an approval or changing its own setup, a Teen approving what adults must, and category edits the household's setting doesn't allow.
- What an agent asks approval to do, a file included, is now stored encrypted. Whoever decides sees a short summary. Requests still waiting when you upgrade expire, and the agent can ask again.
- Agents can no longer see a person's own folder in Family, its folders or their files, as they can't see ID scans.
- What a browser keeps for reading offline is now encrypted, leaves out private contacts' details and full serial numbers, and can be read for three days without a connection.
- A new invitation for someone who already signs in now asks first, tells them, and is logged, as is its use.
- Someone guessing a password from one address can no longer lock the account. Signed-in people no longer share a limit for confirming who they are with everyone on their network.
- PDFs open in Chrome again. A change that fails no longer leaves its file behind, or loses a contact's old photo.
- The security log now records what people delete and who downloads a backup.
- An ID kept to "only me" is now kept to the person it belongs to, and only they can choose that. Agents without Family see only names in the household list, and never their person's approval or household notices.
- The first version: tasks, projects, trips, purchases and warranties, contacts and important dates, documents, the
  family's IDs, an MCP server for agents, and encrypted backups with copies to OneDrive.
