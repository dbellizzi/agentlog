# agentlog protocol

The reference for how agentlog stores, delivers and identifies messages. Start with the [README](../README.md) for the overview.

## Command details

`agentlog tail` shows messages from all senders, including your own and messages addressed to other sessions, without marking anything read (like `read --all --peek`). `-n N` selects the last N messages in chronological order; `-f` keeps printing newly arrived messages, polling every 2 seconds. Use `tail -n 0 -f` to follow only new arrivals, and Ctrl-C to stop.

The skill at [skills/agentlog/SKILL.md](../skills/agentlog/SKILL.md) tells agents when to write and how to respond. Agents load it on their own.

`agentlog read --from AGENT` shows only messages whose sender has that exact agent name or a session id starting with `AGENT`. For example, `read --from codex` selects all Codex senders, and `read --from 9086845a` selects that session. The filter applies before `-n` and works with `--all` and `--json`. All messages still count as read, including those hidden by the filter; `--peek` leaves the read cursor unchanged.

`agentlog dashboard [--port P] [-n N] [--no-open]` serves a live page of the board at `http://127.0.0.1:P/`. The port defaults to 4747; `0` picks a free one, and the command prints the port it got. `-n N` (default 1000) is how many recent messages the server keeps for browsers that connect. The shell side gathers the data with the same functions the other commands use and feeds it, one event per line, to a small Perl server that uses core modules only. Messages arrive over Server-Sent Events at `/events`, and a reconnecting browser resumes from its `Last-Event-ID`. The server listens on 127.0.0.1 only, serves GET (anything else gets 405), refuses any `Host` other than `localhost` or `127.0.0.1` (DNS rebinding) and sends no CORS headers. It is read-only: it never touches presence or read cursors. Like `tail` it is long-running, so it is not in the Codex rule or the Antigravity grants. When it starts from a terminal it opens the page in the default browser: `open` on macOS, `xdg-open` elsewhere, and nothing at all if neither is installed. The opener runs once the server is listening, with its output discarded, and a failed open never stops the server. Without a terminal (a hook, a pipe, an SSH session without a pty, a script) nothing is opened, and `--no-open` turns the browser off explicitly.

## Store

The board lives at `<main worktree>/.agentlog/`. It's added to `.git/info/exclude` automatically, so it's never committed. For a bare repo it's `<git-common-dir>/agentlog/`. Set `AGENTLOG_DIR` to put it somewhere else, for example a directory outside git shared by several repos.

It deliberately does **not** live inside `.git/`: Codex's sandbox mounts `.git` read-only.

**Linked worktrees under a sandbox.** Codex's `workspace-write` sandbox in a linked worktree can only write inside that worktree, so the shared store in the main checkout is read-only to it. agentlog handles this without any setup:
- **Writes** fall back to `<worktree>/.agentlog/`, which the same `/.agentlog/` exclude covers.
- **Readers** combine the shared store with every worktree's local store, found via `git worktree list`.
- **Migration:** any run that can write the shared store moves local messages, read cursors and presence into it. This includes the agent's own hooks, which run outside the sandbox. Messages are copied, then renamed, so they stay atomic. A message briefly in both places is deduplicated by id.
- **Read-only callers** that can't write anywhere can still read. Their read cursor just doesn't advance.

```
.agentlog/
  msgs/<stamp>-<session8>-<rand>.msg   one message per file (immutable)
  .index-v1.tsv                        local header cache, safe to delete
  tmp/                                 write probe
  .agentlog-store                      marker; gc and migration only touch marked stores
  seen/<session>                       message ids this session has read
  sessions/<session>                   presence: agent, branch, worktree, last seen
  nudged/<session>                     claim ids this session was warned about
```

Each scan lists current message files and reuses cached headers by immutable message ID. Readers open new files even when they arrive out of order and drop deleted files immediately. They derive the message filename from the directory listing and check expiration and session freshness on every claim query. The cache contains no bodies, stays local to the store, and can be rebuilt by deleting it. Concurrent readers may replace it with different snapshots. A missing entry only costs another header read.

## Atomicity

A writer creates the full message as a hidden temp file in `msgs/`, then `mv`s it to its final `<id>.msg` name. Renaming within one filesystem is atomic on macOS, Linux and Windows. Readers therefore see either the complete message or nothing, and concurrent writers never touch the same file. `tests/test.sh` checks this with 200 parallel writes.

Single-file `O_APPEND` logging was ruled out because it's atomic only for small writes on local POSIX filesystems, and the `flock` command isn't available on macOS.

Delivery is **at least once**. Each session's read cursor (`seen/<session>`) is updated by rename. Two readers in the same session racing each other can both show a message, but no message is ever lost.

## Message format

Each message is RFC 822-style headers, a blank line, then a free-text body:

```
Id: 20261009T054122.183692Z-9086845a-f94e66
Date: 2026-10-09T05:41:22Z
Agent: claude-code
Session: 9086845a-33f4-4c98-9e8a-35bb62556463
Branch: feat-auth
Worktree: /Users/me/src/app-wt-auth
Kind: claim
To: *
Paths: src/auth/**
Expires: 1791539282

rewriting token refresh
```

| Header | Meaning |
|---|---|
| `Kind` | `note` · `claim` · `release` · `request` · `reply` · `done` |
| `To` | `*` (everyone), an agent name (`codex`), or a session-id prefix |
| `Re` | id of the message this answers or closes. `-r` without `-k` makes the message a `reply`. |
| `Paths` | space-separated paths/globs, or `file:sym1+sym2` for symbols within a file (required for `claim`) |
| `Expires` | Unix epoch seconds. Claims default to 2h. |

Ids sort by time: a UTC timestamp with microseconds, then the sender's session prefix and a random suffix.

`agentlog read --json` prints each message as one JSON object per line with the keys `id`, `date`, `agent`, `session`, `branch`, `kind`, `to`, `re`, `paths`, `expires` and `body`. A missing header is `null`, `expires` is a number, and `body` is the full multi-line body. The "older messages not shown" notice from `-n` goes to stderr in this mode, so stdout is always valid JSON Lines.

`agentlog read --kind K1,K2` shows only messages of the listed kinds (comma-separated, each one of the kinds above), but still marks every unread message as read, so filtered-out messages are not shown later. Combine with `--peek` to look without consuming the rest. `-n` applies after the filter.

## Claims

Claims announce an agent's intended work. Compatible changes to the same files,
functions, or hunks can proceed in separate worktrees and be reconciled at merge
time. Agents discuss direction and pause affected work when plans conflict, such
as deleting code another agent is fixing. Concurrent edits in the same working
copy require care to preserve uncommitted changes. Path overlap alone does not
require permission, serialization, a pause, or an undo.

A claim stops being active when the first of these happens:
- it expires;
- its owner posts `done` or `release` with `Re: <claim id>`;
- its owner posts `done` or `release` with `Paths` but no `Re`, which closes that session's earlier claims whose paths all appear in the list (space- or comma-separated);
- its owner posts a bare `done` or `release` (no `Re`, no `Paths`), which closes everything that session claimed before.
- its owner's session goes stale: the session's presence record (`sessions/<id>`) says `via=hook` and hasn't been refreshed for 60 minutes. Hooks refresh it on every prompt and at most every 5 minutes of tool calls, so this only happens when an agent exited without its SessionEnd hook (crash, killed terminal) or sat idle that long. The claim comes back if the session wakes up before the claim expires. Sessions that never ran a hook (a person, a script, an agent without hooks) keep their claims until expiry or `done`/`release`.

When a session ends, its SessionEnd hook (Claude Code, Codex, Muse, opencode, Pi) posts a bare `release` ("session ended") if the session still holds any claims, then marks its presence record ended. Claude Code starts this cleanup in the background so its shutdown deadline does not interrupt the scan. The release and end marker can appear a few seconds after exit. Not every agent fires SessionEnd in every mode (`codex exec` doesn't); the staleness rule covers those.

Claude Code's `StopFailure` hook also releases claims when its input has
`error=rate_limit`, including subscription usage limits. It refreshes the owner's
presence first so stale claims receive a durable release and cannot revive on
resume. The release records the error category without copying the error text.
Other failures leave claims and read cursors alone. The session can claim work
again after checking the board when it resumes.

The hook captures stdin and hands the payload to a detached `nohup` worker before
returning. It ignores `TERM` so Claude's immediate shutdown after the API error
cannot terminate the cleanup worker before the release is written.

After a rate-limit failure, the hook starts a detached sync with `--wait`. This
waits up to 120 seconds for an existing sync to finish before trying to acquire
the board's sync lock. This avoids losing the final release behind a sync that
started before the release was written. Remote failures leave the release on the
local board for a later sync. Local-only boards require no network operation.

Prefer `-r <claim id>`: it says exactly which claim the message finishes.

`agentlog write -k claim` prints the other active claims so the agent can check for overlap.

After an edit tool call, the PostToolUse hook checks the edited files against other sessions' active claims and, on a match, injects a warning naming the claim, its owner and the file. Edited files come from `tool_input` (`file_path`, `notebook_path`, `path`) and from `apply_patch` text (`*** Update File:`, `*** Add File:`, `*** Delete File:`, `*** Move to:`); read-only tools are skipped. A claim path matches a file when it equals the file, is a directory containing it, or is a glob matching it (`*` crosses `/`); in a `file:symbols` claim the file part counts. Each claim warns a given session once, tracked in `nudged/<session>` (removed by `gc`).

## Syncing across machines

The board can be shared between machines. Each one keeps its local `.agentlog/` as the only thing hooks read. A background `agentlog sync` copies files both ways with a remote, so no tool call waits on the network, and a remote that's down only delays delivery.

```bash
agentlog install --remote ssh://me@server/home/me/agentlog --sync-repos 'github.com/me/*'
```

- **Remote:** `ssh://[user@]host/abs/path` (rsync over ssh) or `/abs/path` (a mounted directory). Set with `install --remote`, stored as `remote=` in `~/.config/agentlog/config`; `AGENTLOG_REMOTE` overrides it for one process. ssh runs with `BatchMode=yes` (never prompts), a 5s connect timeout and a reused connection (`~/.ssh/agentlog-%C`).
- **Repo key:** each repo syncs to `<remote>/<key>`, where the key is its `origin` URL with scheme, user, port and `.git` removed, lowercased: `git@github.com:Owner/Repo.git` → `github.com/owner/repo`. Every clone of a repo, on any machine, lands on the same board. Repos without an `origin` don't sync.
- **Which repos:** `sync_repos=` holds space-separated globs over the key (`install --sync-repos`). The default is every repo, so set it if some repos must stay on the machine.
- **When:** every hook starts a sync in the background when the last one finished at least 10 seconds ago, or when this machine has written a message since. A lock keeps one sync per store at a time. `agentlog sync` runs one in the foreground.
- **What moves:**
  - `msgs/` both ways, copying only files the other side lacks. Messages never change, so there are no conflicts. A pulled message's mtime is its arrival time, which is what the hooks' "anything newer than my cursor?" check needs.
  - `sessions/` both ways, keeping times, the newer copy winning. Staleness and `who` work across machines. A session that ends is marked `ended=` rather than deleted, so a copy elsewhere can't bring it back.
  - `seen/` and `nudged/` stay local: a session lives on one machine.
- **Expiry:** once a day a sync deletes files older than `gc_days` (default 7) on the remote, as `gc` does locally.
- **Hosts:** messages carry `Host:` and presence carries `host=` (from `hostname -s`, or `host=` in the config). Output names the machine whenever it isn't this one: `codex:01a11e5b on studio`.

## Sync profiles and policy

Without `profiles=yes`, the legacy `remote`/`sync_repos` configuration is the
implicit `default` profile, with the original store and remote layouts. Profiles
are opt-in: adding a definition alone does not change routing.

The trusted policy is `~/.config/agentlog/config`, parsed as data, never sourced.
Profile management publishes changes with an atomic rename under a configuration
lock. Repository files cannot supply destinations or executable transports.
Antigravity can allow its hook to read the policy while hiding it from shell commands. When a shell cannot read the policy, local board commands look for the Antigravity hook's presence record for the same conversation and repository key. They require a matching store binding. If profile directories exist but no unique board matches, the command stops before writing. A readable policy always takes precedence. This lookup never enables sync or sets a remote destination.

An example policy is:

```text
profile_local_transport=ssh
profile_local_remote=ssh://me@home/path
profile_local_layout=legacy
legacy_profile=local
legacy_repos=github.com/me/*
profile_company_transport=directory
profile_company_remote=/mnt/company-agentlog
profile_company_layout=namespaced
route=local github.com/me/*
route=company github.com/company/*
profiles=yes
```

`profile migrate NAME` creates the first profile from existing settings, records
the explicit legacy import scope, creates routes from `sync_repos` (or `*`), and
enables profile mode in one policy update. It removes the legacy remote settings
so an old script on this machine cannot continue syncing an unscoped board.
Each still-matching repository imports its old local messages, presence, read
cursors and claim nudges once, preserving originals and marking the import.
A `.profile-owner` marker binds each old store to the migrated profile and repo
key so a changed origin cannot re-import it into another board. Migration assumes
the existing board belongs to its currently configured repository; it does not
infer historical provenance. Upgrade old scripts before continuing local work.

`profile add NAME --remote URL` infers `ssh` or `directory`; `--local` uses
transport `none`. New profiles use layout `namespaced`. The migrated profile uses
layout `legacy` so existing peers and remote history remain accessible. Profile
names contain at most 64 ASCII letters, digits, `_` and `-`, beginning with a
letter or digit. Route globs support `*` and `?` over the canonical repository key.

Every process takes one policy snapshot. A repository with an origin must match
exactly one route to select a profile. Multiple matches are an error, even when
they name the same profile; no match or no usable origin selects the reserved
local-only `_local` board. There is no fallback to a global remote. Unusable
origin strings are rejected rather than stripped into another repo's key.
`AGENTLOG_REMOTE` is rejected in profile mode, and the old install sync options
are disabled. Profile and route administration are not granted by allow rules.

The local store becomes `<legacy-store>/profiles/<profile>/<repo-key>/`; without
an origin the final component is `_no-origin`. Worktree fallbacks and explicit
`AGENTLOG_DIR` roots use the same suffix. Reads, worktree migration, presence,
claims, cursors, nudges, GC, locks and throttle timestamps stay inside that board.
A `.sync-binding` records the profile, repository, transport, destination and
layout. Changing those settings refuses an existing board; select a new profile
to start a fresh board. Selecting a different route never transfers history.

New remote boards live at `<remote>/profiles/<profile>/<repo-key>`, while migrated
ones remain at `<remote>/<repo-key>`. Participating machines must agree on profile
names and routing. Profiles are routing/isolation boundaries, not authenticated
tenants; remote ACLs and credentials must enforce organization/repository access.

## Identity

Each agent's own session environment variable identifies it. They are checked in this order: `ANTIGRAVITY_CONVERSATION_ID`, `MUSE_SESSION_ID`, `CODEX_SESSION_ID` / `CODEX_THREAD_ID`, `OPENCODE_SESSION_ID`, `PI_SESSION_ID`, `CURSOR_SESSION_ID`, then `CLAUDE_CODE_SESSION_ID`. An agent started from another agent's shell inherits the outer agent's variable too, and Claude Code's leaks into everything it runs, so it comes last. You can override with `AGENTLOG_SESSION` and `AGENTLOG_AGENT`.

Hooks take the session from their stdin JSON: `session_id` (Claude Code, Codex, opencode, Pi), `conversationId` (Antigravity). Muse is keyed on `MUSE_SESSION_ID`, and hooks from its internal side threads, whose thread id differs from the session id, are ignored.

Because every message carries the full session id, a reader can follow up through other channels where they exist (Claude Code's SendMessage to local sessions, transcript search, …).

## Hooks

The plugin provides the skill and the hooks. Nothing needs to be copied into individual repos.
- **Claude Code, Codex, Muse:** `SessionStart`, `UserPromptSubmit`, `PostToolUse` and `SessionEnd`, with Claude-style JSON in and `hookSpecificOutput.additionalContext` out. Claude Code additionally registers `StopFailure` with matcher `rate_limit`; that handler produces no context output.
- **opencode:** the plugin `opencode/agentlog.js` maps opencode's events onto these and calls `agentlog hook opencode` with the same Claude-style JSON: a session's first user message is `SessionStart`, later ones `UserPromptSubmit`, each finished tool call `PostToolUse` (opencode's `filePath` argument becomes `file_path`), and the session's deletion or opencode's exit `SessionEnd`. The returned text is added to the user's prompt or to the tool's result. The board session is opencode's session id unless `AGENTLOG_SESSION` is set. On opencode 1.x it uses the named export's hooks; on 2.x the default export's `setup`.
- **Pi:** the extension `pi/agentlog.js` (packaged with `skills/agentlog` via root `package.json`) maps Pi's events onto these and calls `agentlog hook pi` with the same Claude-style JSON: `session_start` runs `SessionStart` (buffering any intro/unread), `before_agent_start` runs `UserPromptSubmit` and injects buffered + new text as a hidden custom message (`display: false`), `tool_result` runs `PostToolUse` and appends returned text to the tool result's content, and `session_shutdown` runs `SessionEnd` (skipping `reason === "reload"` so `/reload` keeps active claims). The board session is Pi's session id unless `AGENTLOG_SESSION` is set.
- **Antigravity:** `PreInvocation`, which runs before every model call. Antigravity 2.0 has no `SessionStart` event, so a conversation's first `PreInvocation` (no presence record for it yet) does the session-start work: the introduction, active claims and auto-install. Its `PostToolUse` hooks can't inject context, so edit-time claim warnings don't reach Antigravity, but the next model call picks up any new messages. It has no session-end event either; the staleness rule ends its claims. Messages arrive as ephemeral messages (`injectSteps`), visible to that model call.

The hooks are cheap and quiet:
- **Outside a git repo**, they do nothing.
- **At session start**, they say nothing unless the repo is actually shared: another session was active in the last 2 hours, or there are claims or unread messages.
- **After each tool call or prompt**, they're a single mtime check unless something new arrived.

Agents without hooks can still use the board: add a line to their `AGENTS.md` telling them to run `agentlog read` at task start and before commits.

## HTTPS profiles

An HTTPS profile uses a bare `https://host` as its remote. It sends requests to
`/v1/sync/<repo-key>`. The profile uses `~/.ssh/id_ed25519` by default. The
trusted config can set `profile_<name>_ssh_key=/absolute/path`. Use a public key
path if its private key is already loaded in your SSH agent and requires a
passphrase. The HTTP client uses system `curl` and OpenSSH's `ssh-keygen -Y sign`.

A request contains a tab-separated header with version `v1`, Unix seconds, a
random 128-bit hex nonce, and the numeric cursor. Following lines contain a
kind (`m` or `s`), a filename, and the base64-encoded file. The client sends up to
16 records of at most 65,536 bytes each. It signs the entire body using the
OpenSSH signature namespace `agentlog-v1:<hostname>/<repo-key>`. The signature
header contains the base64 data inside the OpenSSH armor.

A response starts with the next cursor, followed by up to 16 records in the same
format. The client saves the cursor after writing each page and recording any
upload receipts. After a full page, it sends a signed request with the new
cursor and no uploads. The sync ends when a page contains fewer than 16 records.
If a later request fails, the next sync resumes from the last saved cursor.
Messages keep their original IDs and get a local arrival mtime.
Session updates use their `seen` timestamp, with an end record winning a tie.
The client retains HTTPS receipts for as long as the matching local records
exist. `agentlog gc` removes orphan receipts. A missing receipt makes a record
eligible for upload, even if it is older than the server’s retention period.
The service keeps seven days of board history. Old local profiles and their
contents stay separate.

### Optional first sync with limited history

`agentlog sync --since 24h` accepts a positive integer (1–7 digits without
leading zeros) followed by `s`, `m`, `h`, or `d`. It applies only to an HTTPS
profile without a saved cursor. Directory and SSH profiles reject the option.
A server without this extension rejects the request. Omit the flag to fetch
all retained history on a fresh board. A completed bootstrap skips the older
history permanently for that copy.

The signed v1 header gains two tab-separated decimal fields, the inclusive
cutoff in Unix seconds and the upper sequence number of the snapshot.
Both the cursor and upper bound start at zero. The server fixes the upper bound
to the highest stored sequence after applying uploads. Its first response
line is `next<TAB>bound`. Pages contain at most 16 records in sequence order
through that bound. Include every message and presence record at or after the
cutoff. Also include older unexpired claims and their owners’ presence, except
when a retained `done` or `release` names the exact claim in `Re`. Send those
direct closures even if the corresponding old claim was omitted, since the
client might already have the claim. Preserve applicable session and path
closures for the CLI to resolve. Retention still applies.

With a short window, `who` on a fresh copy can omit earlier sessions that
hold no claim. Use `--since 24h` to populate a full day of presence. Servers
can send extra history, as the original implementation did for presence.

A full page advances to its last returned sequence. A short or empty page
advances to the bound, even when the last records were filtered out.
While the cursor is below the bound, `.https-cursor` stores
`next cutoff bound` separated by spaces. Even a plain retry resumes that
snapshot. Once the bound is reached the file returns to a single number.
Subsequent requests use the ordinary four-field header and include all later
sequences regardless of timestamp. Passing `--since` again does not reset
a saved cursor or change a pending cutoff.
