# wape - WhatsApp Phone Extractor, Room Manager & List Aggregator

A TypeScript CLI toolkit for decrypting WhatsApp backup databases, organizing WhatsApp groups into persistent Rooms in `~/.wape`, extracting unique Nigerian phone numbers, and managing multi-list and room-level comparisons.

> Note: `wape` uses [`wa-crypt-tools`](https://github.com/ElDavoo/wa-crypt-tools) under the hood and supports various WhatsApp backup versions (such as `.crypt12`, `.crypt14`, `.crypt15`), essentially any variant that can be decrypted provided you supply the matching 64-character hex decryption key.

---

## 🚀 Setup & Installation

This toolkit requires a JavaScript/TypeScript runtime (Bun, pnpm, or npm) and Python 3 (for decryption tools).

### 1. Clone and Install Dependencies

```bash
git clone https://github.com/mikelneonedwin/wape.git
cd wape
bun install   # or: npm install / pnpm install
```

### 2. Setup Python Virtual Environment

`wape` expects a Python virtual environment at `.venv` containing `wa-crypt-tools`:

```bash
python3 -m venv .venv
source .venv/bin/activate
pip install wa-crypt-tools
```

### 3. Link Globally (Optional but Recommended)

Link `wape` to your global path to use the `wape` command anywhere in your terminal:

```bash
bun link      # or: npm link / pnpm link
```

If you prefer not to link globally, you can prefix any command with `bun run wape <command>` or `bun run <command>`.

### 4. Configure Decryption Key

Provide your 64-character WhatsApp decryption key (stored in `~/.wape/config.json`):

```bash
wape config set --key <your-64-char-hex-key>
```

### 5. Backup Auto-Discovery

`wape` automatically detects backup databases matching `msgstore*.db*.crypt*` across `~/Downloads`, `~`, and `~/.wape`. When multiple backup files exist, `wape` automatically selects the newest one based on the date it landed on the drive.

To bypass auto-discovery and set an explicit path:

```bash
wape config set --backup /path/to/msgstore.db.crypt15
```

---

## ⚡ Daily Workflows

The root CLI is centered on everyday verbs for extraction, comparison, analysis, and device sync.

### 1. Group & Room Scanning (`wape scan`)

Extracts and sieves unique Nigerian phone numbers from selected groups or configured rooms with live search and community nesting.

```bash
# Interactive scan (choose from a configured room or pick ad-hoc groups)
wape scan

# Scan directly from a room by ID (saves to lists/<room-id>.txt)
wape scan my-room

# Direct output to a specific list name or file
wape scan my-room --to leads
wape scan my-room --to main
wape scan my-room --to lock

# Include ignored groups in ad-hoc selection
wape scan --include-ignored

# Scan using an ad-hoc backup and key with an audit label
wape scan -k <key> -b /path/to/backup.crypt15 -l "Work Phone"
```

### 2. Bundle Contacts & Group Links (`wape bundle`)

Performs a general room scan of all configured rooms to update their contact lists, compares the target rooms or lists to filter down strictly to newly discovered common contacts, extracts all new WhatsApp group invite links from the backup database, prints only the new items to the terminal, and copies both together to your clipboard in a single step.

```bash
# Compare specific rooms and bundle new contacts + new links
wape bundle gunner norm
wape bundle roomA roomB roomC

# Bundle ad-hoc lists or .vcf files
wape bundle list1.txt leads.vcf

# Default bundle (uses defaultCompareRooms or compares all configured rooms)
wape bundle
```

### 3. Compare Contacts (`wape compare`)

Finds contacts present in all target lists, rooms, or vCard (`.vcf`) files, and prints each number in `XXXX XXX XXXX` format (such as `0803 123 4567`) line by line for quick copy-pasting. You can compare across two or more targets simultaneously.

`wape compare` automatically maintains an order-independent record in SQLite. Any newly discovered common contacts are highlighted with a `[NEW]` badge, automatically copied to your clipboard, and recorded so they are no longer marked as new on subsequent comparisons.

```bash
# Compare global main and lock lists (default if no targets provided)
wape compare

# Compare two or more specific lists or rooms
wape compare <target1> <target2> [target3...]

# Compare a VCF file with a room or list
wape compare contacts.vcf my-room

# Optional source tracing: inspect where common contacts originated
wape compare roomA roomB --source
wape compare roomA roomB -s

# Interactive source browsing: arrow through contacts and view only the focused contact's source
wape compare roomA roomB -i
```

### 4. Contact Statistics & Unions (`wape stats`)

Computes aggregated stats totals across lists and rooms:

- Running without arguments prints a global inventory across all lists and the grand unique union.
- Passing one target shows the contact count for that specific list or room.
- Passing two targets performs a comparative analysis with intersection, union, and overlap percentage.
- Passing three or more targets aggregates all lists into a combined grand unique total.

```bash
# Global overview of all lists and grand unique union
wape stats

# Stats for a single specific list or room
wape stats my-room

# Comparative stats (totals, overlap, and union for two lists)
wape stats roomA roomB

# Multi-target stats (aggregates multiple lists or rooms into a combined unique total)
wape stats roomA roomB roomC
```

### 5. Contact Origin Lookup (`wape source`)

Inspect any Nigerian phone number to view all WhatsApp groups, parent communities, backup sources (primary vs. labeled ad-hoc runs), and lists where that contact was found.

```bash
# Inspect contact origins
wape source 08012345678
wape source 08012345678 08098765432

# Pipe numbers from a list or terminal command
cat leads.txt | wape source

# Interactive browsing: arrow through the contacts and view only the focused contact's source
wape source -i 08012345678 08098765432
cat leads.txt | xargs wape source -i
```

### 6. Sync Devices (`wape sync`)

Sync `wape.db` and `config.json` between two devices on the same local network. Run the same command with the same sync ID on both machines. `wape` discovers peers with mDNS/DNS-SD, exchanges an encrypted normalized snapshot over HTTP, and merges contacts, list memberships, provenance, rooms, links, ignored groups, room rank ignores, comparisons, monitored contacts and their sightings, and config settings by their stable natural keys rather than local database row IDs.

```bash
# On the first device
wape sync laptop-and-desktop

# On the second device, using the same ID
wape sync laptop-and-desktop

# Wait longer if the other device is still starting
wape sync laptop-and-desktop --timeout 120
```

Sync IDs are case-insensitive. Discovery advertises a hash of the ID and the HTTP exchange encrypts and authenticates the snapshot with a key derived from the ID, so the plain ID and snapshot contents are not sent in the clear, but you should still use a random unguessable ID. The merge is additive for database records: contacts, memberships, provenance, rooms, links, ignored groups, room rank ignores, and comparisons are unioned, so records deleted or renamed on one device are not removed on the other. Conflicting config values prefer the config with the newest `updatedAt`. Both devices print a per-category count of the records they received.

---

## 🏠 Room Management (`wape rooms`)

Rooms group related WhatsApp chats into persistent bundles stored in the database. Each room automatically maps to its dedicated contact list file (`~/.wape/lists/<id>.txt`).

```bash
# List all configured rooms with group and contact counts (default action)
wape rooms
wape rooms list

# Show room details, included groups, and exited/missing status
wape rooms show <id>

# Create a new room with an explicit ID
wape rooms new <id>

# Add new groups to an existing room
wape rooms add [id]

# Remove groups from an existing room
wape rooms remove [id]

# Rename a room ID and migrate its contact list file
wape rooms rename <oldId> <newId>

# Delete one or more rooms by ID
wape rooms delete <id> [id2...]

# Rank all groups in a room by acceptance score, demographics, join growth, and activity
wape rooms rank <id>

# Change the join-growth and message-rate window from 30 days to 7 days
wape rooms rank <id> --days 7

# Sort by Nigerian percentage, lowest to highest
wape rooms rank <id> --sort-by nigerian-percent --sort-order asc

# Sort by join rate, highest to lowest
wape rooms rank <id> --sort-by join-rate --sort-order desc

# Sort by distinct invite links shared in each group's messages
wape rooms rank <id> --sort-by unique-invite-links

# Sort by daily message frequency
wape rooms rank <id> --sort-by messages-per-day

# Include community groups (left out of the ranking by default)
wape rooms rank <id> --include-communities

# Include groups whose score is still provisional (under a week in the group)
wape rooms rank <id> --include-provisional

# Treat members already saved as contacts as no reach at all
wape rooms rank <id> --strict

# Show the normal and strict scores side by side
wape rooms rank <id> --compare

# Include both
wape rooms rank <id> --include-communities --include-provisional

# Print the contact list name for a room
wape rooms path <id>

# Find checked ranked groups on your connected phone over adb
wape rooms rank <id> --locate

# Keep picking more groups after each sweep instead of exiting (already located groups are disabled)
wape rooms rank <id> --relocate

# Choose a specific phone when more than one device is connected
wape rooms rank <id> --locate --serial emulator-5554

# Only print the rank table (this is the default without --locate)
wape rooms rank <id> --no-locate

# Pick groups to leave out of this room's rank table and phone picker
wape rooms rank <id> --ignore
```

The table's `Score` column computes a 0.0 to 10.0 acceptance score tailored to growing clean Nigerian contacts. It combines four signals on fixed, absolute reference scales rather than scales set by the best group in the room, so the same score means the same thing in every room: `3.5` audience reach from Nigerian stock, discounted by how much of that stock is net-new rather than already seen; `4.0` fresh inflow from novel Nigerian joins per day, shrunk for short observation and weighted by the Nigerian share of recent joiners; `1.5` liveness from spam-discounted conversation volume; and `1.0` invite reach from credible novel invite links. The Nigerian share of the group is a single gate with a plateau applied once to the whole score, so a mostly non-Nigerian group cannot buy its way back with volume, while 90% and 98% Nigerian barely differ. Members whose phone number cannot be identified are treated as unknown rather than non-Nigerian and contribute their expected count from the group's estimated Nigerian share, so a group with hidden numbers keeps a small, honest score instead of a hard zero. With `--strict`, members whose number is already saved as a contact do not count as reach, so a large group made of known contacts scores low on audience even when it is active, while the Nigerian percentage shown in the table stays raw; without it the normal score credits every member. `--compare` shows both scores side by side, and `--strict` sorts the table by the strict score, as `--sort-by strict-acceptance-score` does explicitly. When fewer than a quarter of a group's members have an identifiable phone, the score carries a `?`, the Nigerian column reads `n/a` if nothing resolves, and a legend line under the table says the percentage and score are uncertain. Scores are color-coded in bold green (9.0 to 10.0, first-class keepers), bold white (7.0 to 8.9, productive), bold yellow (4.0 to 6.9, low-yield probation), or bold light red (0.0 to 3.9, leave), so each color tier is narrower than the one below it and green is reserved for the strongest groups. A group you have left or were removed from is still listed, but it is not a candidate: its score cell reads `exit` in the red tier instead of a number, it is never hidden by the default community or provisional filters, and it sorts after every group you are still in, whatever the sort field or order. The `Group` column is color-coded by what is being ranked: a community's own rows, its root chat and announcement group, are blue, while ordinary group names stay white, including groups that belong to a community, so a row's color says at a glance whether it is a community or a plain chat. Join growth and message rates are normalized by the number of days you have actually been in each group, taken from your own participant timestamp in the backup, or from your join system message when the participant row is missing, and capped at the `--days` window, rather than the full window. Tenures shorter than seven days use a seven day denominator when the window allows it, so a one or two day burst is shrunk rather than extrapolated to a full window at full weight. A group you joined three days ago therefore has its joins, messages and invite links counted only from when you joined, while groups with no usable join timestamp and groups you joined at least one window ago keep the full window rates. WhatsApp writes the existing member list in one burst right after you join, so those rows are not counted as new joins: join growth starts after the burst, while the members still count toward the group's size and Nigerian share. The table's `In Group` column shows that tenure, or `unknown` when the backup has no usable owner join time for the group. Groups with a known tenure under seven days, or under `--days` when `--days` is less than seven, have their `Score` dimmed with a `*` suffix to indicate a provisional estimate, keeping their numeric score and sort position while withholding the colour tier verdict until a full week of observation, and groups with unknown tenure retain normal tier colours. Communities and provisional scores are left out of the table and the phone picker by default, since a community group is not a plain chat and a score from under a week of observation is not settled: pass `--include-communities` or `--include-provisional` to bring either back. A community is ranked from its announcement group's member record, which lists every member of the community, rather than from the short visible-member list attached to the community itself, and when a room holds both records the community is shown once. `Unique Invites` counts distinct WhatsApp group invite links found in each group's messages since you joined the group, or in all messages in the backup when your join time is unknown. `Msgs/day` reports daily conversation volume over the observed period described above: join, leave and admin-change notifications and your own messages are not group activity, so they are left out. `Eff/day` is that rate after the spam discount, and `Spam` is the measured spam share. Spam is not volume: a member who simply talks a lot is never penalized. It is near-identical long texts repeated by the same sender in a rapid burst, invite links flooded in a burst, and cross-group campaigns, where one sender posts the same text in three or more groups within a day. Detected spam discounts the liveness and invite terms, never the stock or inflow terms, and invite credit is capped by how many distinct members shared links, so one sender cannot claim a hundred invites; backups that cannot attribute senders keep half the uncapped invite volume instead of dropping the cap entirely. `--sort-by` accepts `acceptance-score`, `members`, `nigerian-count`, `nigerian-percent`, `new-members`, `join-rate`, `new-nigerian-count`, `new-nigerian-percent`, `unique-invite-links`, and `messages-per-day`. Sorting defaults to `acceptance-score` descending, or to `strict-acceptance-score` with `--strict`; `--sort-order` accepts `asc` or `desc`.

Plain `wape rooms rank` only prints the table and exits. With `--locate` in an interactive terminal with a phone connected over adb, the table is followed by a picker ordered from the lowest acceptance score upward, whatever order the table was sorted in, so the groups most likely worth leaving sit at the top. You move up and down it with the arrow keys, type to filter it, and check the groups you want with Space, then press Enter to start seeking, and wape sweeps the chat list once, highlighting each checked group the moment it appears on screen and leaving earlier selections in place, so the found groups end up selected together instead of being sought one after another. Groups whose scores carry the provisional asterisk in the table are flagged as asterisked in the picker and again when picked, so those estimates are never mistaken for settled scores. wape reads the WhatsApp chat list through adb, swipes it in one direction, and keeps going until the group name is visible on screen, where it stops and leaves the group there for you to select. If the list stops moving, wape treats that as having hit the end of the list, reverses direction, and only gives up after hitting an end four times without seeing the group, reporting the groups it could not find. Movement is judged from the group row titles alone, so the constant churn of a live list, meaning new previews, typing indicators, timestamps and rows promoted to the top by fresh messages, does not fool it into swiping against an end. By default the command exits as soon as the sweep report is printed, without returning to the selection prompt, so everything to be highlighted in a pass must be checked before pressing Enter. Pass `--relocate` to return to the selection prompt after each sweep for another batch, with groups already located on the phone in earlier sweeps disabled and struck through in later pickers so no located group can be picked twice in one run, until you exit with an empty selection or Ctrl+C, and pressing Enter with nothing checked exits without seeking. Each sweep is its own pass with its own cap, so returning after a sweep that used all ten highlights still lets you highlight ten more. Only groups that were actually highlighted count towards a pass's ten, so a group that was not found or a highlight that did not take does not spend the allowance, though a group found on screen stays disabled in later pickers even when its highlight did not take. This needs the `adb` command on your PATH (or `WAPE_ADB_PATH` pointing at your adb binary), USB debugging enabled, the phone unlocked, and WhatsApp reachable, since wape launches WhatsApp and taps the Chats tab if the phone is somewhere else. If the phone is showing something other than the chat list, or is locked, wape stops and tells you instead of scrolling the wrong screen. Pass `--locate` to add the phone picker, which fails loudly when no device is ready or no interactive terminal is available, `--relocate` to imply `--locate` and keep picking more groups after each sweep, `--serial <serial>` when more than one device is connected, and `--no-locate` to explicitly skip the picker. Without `--locate` or `--relocate`, rank simply prints the table and exits, including when output is piped or redirected. Each checked group is highlighted by long pressing its row into WhatsApp selection mode the moment the row is fully on screen, after any pre-existing selection is cleared with Back at the start of the sweep, and earlier selections from the same sweep stay selected so the found groups accumulate. A group that is only partly on screen is left until a further swipe brings it fully into view. The highlight is verified by reading the selection state back from the phone, and press Back on the phone to clear it when you are done with that group. The sweep reverses at the ends of the list exactly like a single group search, and it stops when every checked group has been highlighted, the end has been hit four times, or the ten group highlight cap for the pass is hit, reporting every checked group it did not find when it stops early.

Rank ignores are per room and persist across runs. `--ignore` opens a picker of the room's groups with the ones already ignored pre-checked, so unchecking an entry restores it, and the picker's tab shortcut still toggles a whole community at once. Ignored groups are left out of both the printed table and the `--locate` picker, even when `--include-communities` is passed. Stored ignores for groups that have since left the room stay listed in the picker so they can still be cleared, they follow a room when it is renamed, and `wape sync` carries them between devices like the rest of a room's data.

---

## 👥 Group Curation (`wape groups`)

List all active WhatsApp group chats and their member counts, organized hierarchically by parent community or ranked globally by membership size.

```bash
# List all active WhatsApp groups grouped by community with member counts
wape groups
wape groups list

# Rank all groups from most to least members regardless of community
wape groups --rank

# Filter groups to a specific configured room
wape groups --room <room-id>

# List communities you are part of with each community's announcement-group member count
wape groups communities

# Also show the subgroups you are part of under each community
wape groups communities --members

# Search historical groups recorded from past scans
wape groups --history "Design"
wape groups --history --rank
```

When a community is listed, its line uses the community's actual name from the community root chat and the member count from the announcement group, which is the record that holds the full membership. The duplicate announcement line is folded into that one community line, so a community is never shown with the partial member count attached to its root chat.

### Group Lookup (`wape lookup`, `wape groups lookup`)

Look groups and communities up by name or part of a name when a scan surfaces a new invite link to a group you think you already know. Every match gets a plain verdict: `[Still in]` when the group is in your current backup and you have not exited it, `[Left]` when you exited it or it is no longer in your current backup but your own scan history, a room, or your ignored groups show you were in it, and the lookup says so plainly when there is no such group in your current backup or saved history at all. A group known only from one-off scans of other people's backups is marked `[Not in your backup]` instead of being reported as left, since those scans prove nothing about your own membership. Lookup spans your own backup and every one-off collection you have scanned: after the verdict, each collection is listed separately with its label and owner where known, the total member count it had when last scanned, and that date, so the same group can show different counts in different collections at different times. Scans recorded before member counts were kept show the distinct Nigerian contacts recorded for that collection instead of a guessed total. Matching is word-based rather than a full-text match: every word you type must appear in the name of the group or community you are looking for, in any case including non-ASCII letters, but the words need not be next to each other or in order, so `wape lookup alpha club` surfaces Alpha Tech Club and a single word behaves as a plain substring search. Exact and contiguous phrase matches still rank first, and two groups with the same name are listed separately by JID. A group match also shows the community it belongs to, or the community it was last seen in when the current backup no longer places it in one, so a group that left or dropped out of a community is still identified by where it came from, and `[Standalone]` means no community was ever recorded for it. A community match is shown once as `[🏛️ Community]`, with the member count taken from its announcement group, the record that holds the full membership, instead of expanding into every group in the community; a group is still listed separately when its own name matches the query. Type the name unquoted with as many words as you like, and use `--` before a name that starts with a dash. The same unquoted multi-word names work on `wape groups <name...>`, `wape oneoff groups <name...>`, and `wape find <room> <name...>`.

Passing `-k` or `--label` treats the backup being checked as a one-off collection: still-in and left then describe that backup's owner, absence from it never counts as you leaving, and your own history is still listed separately. On lookup commands `-l` means `--limit` (as on `wape groups list`), so the backup label is spelled `--label` in long form only.

```bash
# Look up by part of a name, unquoted and in any case (every word counts)
wape lookup Alpha Tech
wape lookup ALPHA
wape groups lookup alpha tech

# Prompt for the name when run interactively with no query
wape lookup

# Limit matches
wape lookup alpha --limit 5

# Check a one-off backup itself, with its label or owner named in the verdicts
wape lookup alpha -b /path/to/client.crypt15 -k <key> --label "Alice Work Phone"
wape lookup alpha -b /path/to/client.crypt15 -k <key>
```

### Ignored Groups (`wape groups ignore`, `unignore`, `ignored`)

Mark personal, family, or irrelevant WhatsApp groups as ignored to prevent them from ever being added to rooms or appearing in ad-hoc scans. Ignored groups are stored persistently by WhatsApp JID. These are global ignores; to keep groups out of one room's ranking only, use `wape rooms rank <id> --ignore`.

```bash
# Interactively mark groups as ignored
wape groups ignore

# View all currently ignored groups with their communities and member counts
wape groups ignored

# Interactively unmark / restore previously ignored groups
wape groups unignore
```

---

## 📌 Monitored Contacts (`wape monitor`)

Pin a contact once, and every later scan that covers a group they belong to tells you the first time wape sees them in it. The check runs on every scan path (general ad-hoc scans, room scans, bundles, and one-off backup scans), and only groups actually covered by that scan are considered.

```bash
# Start watching contacts (any accepted Nigerian number spelling)
wape monitor add 08123456789
wape monitor add 08123456789 08098765432

# Add contacts already limited to one or more rooms
wape monitor add 08123456789 08098765432 --room my-room --room other-room

# List monitored contacts with known group counts, rooms and last sighting
wape monitor list
wape monitor

# Show, add, remove, or clear rooms for specific contacts
wape monitor room 08123456789
wape monitor room 08123456789 --room my-room --room other-room
wape monitor room 08123456789 --remove my-room
wape monitor room 08123456789 --clear

# Stop watching
wape monitor remove 08123456789
```

When a scan finds a monitored contact in a group wape had not seen them in before, it prints an alert alongside the scan output:

```
🔔 Monitored contact in new group:
   0812 345 6789 just joined "Group ABC"
```

Each contact-group pair is reported once. Adding a monitor folds in the groups wape already knows for that contact from earlier scans, so only genuinely new appearances are announced, and a scan that skips provenance (`--stdout`) still remembers what it reported. Monitors and their sightings live in `wape.db` and travel between devices with `wape sync`.

By default every new group alerts. Each monitored contact can be limited to one or more rooms, matched by JID or backup row ID, so different contacts can watch different rooms and one contact can watch several. A sighting outside all of that contact's rooms is skipped without being remembered, so adding, removing, or clearing rooms later can still alert for it. `wape monitor list` shows each contact's rooms. Room filters live with the monitor records in `wape.db`, so they travel with `wape sync`.

---

## 📋 Contact Lists Repository (`wape lists`)

Manage contact list files, view counts, and import or remove contacts using external text and vCard files.

```bash
# List all managed contact lists and their contact counts (default action)
wape lists

# Print all phone numbers in a specific room or list in "XXXX XXX XXXX" format
wape lists print <target>
wape print <target>

# Import and merge contacts from external text or vCard (.vcf) files
wape lists import <target> contacts.vcf extra.txt
wape lists import main leads.vcf
wape lists import lock locked_numbers.vcf

# Remove contacts present in external files from a list or room
wape lists remove <target> contacts.vcf
wape lists remove main unsubscribed.txt

# Empty contacts from a specific list
wape lists clear <target>

# Compute stats across lists
wape lists stats roomA roomB
```

---

## 🔗 WhatsApp Group Invite Links (`wape links`)

Discover new WhatsApp group invite links from messages or search through your local history of recorded links.

### 1. Extract New Links from Backups (`wape links`)

Scans all messages (groups and direct chats) across your decrypted WhatsApp backup for group invite links (`https://chat.whatsapp.com/...`), cleans tracking parameters, filters out links previously saved, records newly found links into storage, prints them to the terminal, and copies them to your clipboard.

```bash
# Extract all new group invite links from the current backup
wape links

# Extract links from an ad-hoc backup
wape links -b /path/to/backup.crypt15 -k <key>
```

### 2. Search Link History (`wape links history`)

Filter through previously saved group invite links using duration or date window flags. When run in an interactive terminal, it copies matching links to your clipboard. When piped or redirected, it streams raw URLs directly to standard output without touching your clipboard.

```bash
# Print and copy all extracted group invite links
wape links history

# Filter links extracted from messages in the last 7 days
wape links history --since 7d

# Limit to the last N most recent links
wape links history --last 20
wape links history --since 30d --last 40

# Count the matching links without printing them
wape links history --count
wape links history --since 7d --count

# Filter links within a date window
wape links history --from 2026-01-01 --to 2026-03-31

# Stream directly to stdout when piped (clipboard copying disabled)
wape links history --since 1w | sort -u
```

---

## 💬 Chat Transcripts & Message Search (`wape chats`)

Export formatted WhatsApp chat transcripts or search message contents across all conversations.

### 1. Chat Transcript Export (`wape chats export`)

Exports formatted WhatsApp chat transcripts for a contact phone number, direct message chat, group, or username in native WhatsApp copied format (`[DD/MM, HH:mm] Sender: Message`).

By default, copies the transcript to your clipboard when run interactively, or streams the raw transcript directly to `stdout` when piped or redirected.

```bash
# Interactively select from all group chats
wape chats export

# Filter interactive group picker to only groups in a specific room
wape chats export --room Marketing

# Search groups by name (auto-selects if one match, or filters picker)
wape chats export --group-search "Design" --room Marketing --since 3d

# Export exact group or contact by name or phone number
wape chats export "Design Team"
wape chats export 08076488738

# Enable fuzzy/partial matching on target name or phone
wape chats export "Design" --fuzzy

# Stream directly to stdout when piped
wape chats export 08076488738 | grep "curl"

# Time and date filtering flags
wape chats export 08076488738 --since 30m
wape chats export 08076488738 --since 3d
wape chats export 08076488738 --from 2025-02-12
wape chats export 08076488738 --to 2026-02-01
wape chats export 08076488738 --last-month
```

### 2. Message Content Search (`wape chats search`)

Searches across all WhatsApp groups and chats for messages matching a keyword or URL pattern. Displays the group name, sender, timestamp, and message text:

```bash
# Search for WhatsApp group invite links
wape chats search "chat.whatsapp.com"

# Count matching messages without printing full results
wape chats search "chat.whatsapp.com" --count
wape chats search "modools" --since 7d --count

# Filter by time range and limit results
wape chats search "modools" --since 7d --limit 10
```

---

## 🧰 Ad-Hoc & Secondary Backups

You do not need separate commands to inspect one-off or client backups. Any command that reads backup data (`scan`, `bundle`, `groups`, `lookup`, `chats`, `links`) accepts `-b, --backup <path>`, `-k, --key <hex>`, and optional `-l, --label <name>`.

When passed, `wape` decrypts and processes that database without overwriting your global `~/.wape/config.json`. The optional `--label` flag tags contact provenance so you can later trace numbers back to that specific client or phone using `wape source`.

You only have to label a person once. Every one-off scan stores the backup owner's own WhatsApp identity from inside the decrypted database, their phone number and LID where the backup exposes them, alongside the label, and that identity acts as a permanent fingerprint for their backups. The decryption key is never used for this, since it changes with every backup. Months later, a fresh backup from the same account is recognized by either identifier, even with a different key and even if the owner changed phone numbers in between, because the LID stays with the account. `wape` then prints that it identified the backup and reuses the earlier label without asking again, and everything scanned from it lands under that same label. An explicit `--label` on the command line always wins over the remembered one. Only the first backup from an account wape has never seen needs a label, which you give with `--label` or, in an interactive terminal, at a one-time prompt. When no owner identity can be read from a backup at all, wape falls back to asking as before, or to the generic one-off label when running non-interactively. The fingerprint syncs between devices together with the sources themselves.

```bash
# Scan groups from a client backup directly into a list
wape scan -k <key> -b /path/to/client.crypt15 -l "Client A" --to leads

# Extract links from a secondary backup
wape links -k <key> -b /path/to/client.crypt15

# Search messages in a one-off database
wape chats search "invoice" -k <key> -b /path/to/client.crypt15
```

---

## ⚙️ Configuration (`wape config`)

Manage settings stored in `~/.wape/config.json`.

```bash
# View active configuration
wape config get

# Set decryption key or custom backup path
wape config set --key <64-hex-key>
wape config set --backup <path>

# Lock in two default rooms for bundle and compare operations
wape config set --default-compare room1 room2
```

---

## 📁 Storage Architecture & Custom Directory (`WAPE_HOME`)

By default, `wape` stores all data inside `~/.wape`. You can override this to any custom directory by setting the `WAPE_HOME` environment variable:

```bash
export WAPE_HOME="/path/to/custom/wape/dir"
```

Directory structure:

- `wape.db`: Embedded SQLite database containing all contact indexes, list memberships, room definitions, group mappings, provenance relations, saved links, comparisons, and monitored contacts.
- `config.json`: Global environment configuration (decryption key, backup path, and default comparison rooms).
- `lists/`: Plain-text contact lists exported or imported by rooms and custom list commands.

## License

wape is MIT licensed. See [LICENSE](LICENSE) for the full text.
