# Security

## Reporting a vulnerability

Please report security issues privately through [GitHub's private vulnerability reporting](https://github.com/dbellizzi/agentlog/security/advisories/new), not in a public issue.

## Threat model

agentlog is for coordinating your own agents on your own machine. Two things make it security-sensitive: the allow rules it installs, and the fact that it places other agents' messages in each agent's context.

## Allow rules (installed by default)

On each `SessionStart`, the hook runs `agentlog install --auto`, which:
1. installs or updates the script at `~/.local/bin/agentlog` (`AGENTLOG_PREFIX` overrides). The installer uses a private copy so sandboxed agents cannot change the allowed command by editing a checkout. It compares numeric versions under an install lock and skips the rest of automatic installation when the installed version is newer.
2. if `~/.codex` exists, writes `~/.codex/rules/agentlog.rules`: a Codex execpolicy `prefix_rule` that allows that **absolute path** with only the `write`, `read`, `claims`, `who`, `show`, `whoami` and `dir` subcommands. Codex runs commands that fully match an allow rule outside its sandbox, so Codex in a linked worktree writes straight to the shared board. The worktree-local fallback ([protocol](docs/protocol.md#store)) remains for anything else.
3. if `jq` is available, adds `command(<absolute path> <subcommand>)` grants for the same subcommands to Antigravity's allow list: `userSettings.globalPermissionGrants.allow` in `~/.gemini/config/config.json` (Antigravity 2.0, only if that file already exists) and `permissions.allow` in `~/.gemini/antigravity-cli/settings.json` (the older `agy` CLI, if its directory exists). Without them, Antigravity asks before every `agentlog write`, and headless `agy -p` auto-denies it. The grants only skip the approval prompt; they don't bypass any sandbox. The rest of each file is left as it is, and a file that doesn't parse is never touched. Antigravity picks up an edited `config.json` on its next settings poll or restart.

New Codex sessions pick up the rule. Opt-outs made by hand stick, because they're recorded in `~/.config/agentlog/config`, which the hooks' auto-install obeys:
- `agentlog install --no-codex-rule` removes the Codex rule and keeps it off. `--codex-rule` turns it back on.
- `agentlog install --no-antigravity-rule` removes agentlog's Antigravity grants and keeps them off. `--antigravity-rule` turns them back on.
- `agentlog install --uninstall` removes the script, the rule and the grants, and stops auto-install. A plain `agentlog install` turns it back on.
- `AGENTLOG_NO_INSTALL=1` in the agent's environment skips auto-install entirely.

Starting with 0.11.2, installation sets `install=no` so older hooks that lack the version check leave the CLI alone. Updated hooks use `auto_install=yes` to allow upgrades. An existing opt-out stays in effect. Use `agentlog install --uninstall` to disable automatic installation for both generations of hooks or `agentlog install` to opt back in. Explicit installation still permits an intentional rollback.

Because the allowed command runs unsandboxed or unprompted, the script assumes a hostile caller:
- **Environment:** it drops every environment variable except the few it reads, and pins `PATH` to system directories, so a planted `git` or `PERL5OPT` can't run code. Codex's parser also refuses `VAR=x cmd` forms, so those never match the rule.
- **Ids:** session and agent ids are reduced to `[A-Za-z0-9._-]` with no leading `.` or `-`.
- **`gc`:** it only deletes files agentlog itself names, inside stores carrying the `.agentlog-store` marker.
- **Excluded commands:** `install`, `gc`, `hook`, `tail` and `dashboard` are deliberately not in the rule or the grants.
- **Whole commands only:** both agents allow a command only when all of it matches. `agentlog write hi; rm -rf ~`, `&&`, `|` and `$(…)` forms get the normal sandbox or approval prompt. This was checked against both CLIs.
- **What the rule still allows:** a sandboxed agent can run the allowed subcommands against any git repository it can point them at, for example with a crafted `.git` file. That creates `.agentlog/` beside that repo and adds one line to its `.git/info/exclude`. Git refuses to point at a directory that isn't a repository, and agentlog never runs repo-controlled git config such as hooks, `core.fsmonitor` or aliases.

## Syncing with a remote (off by default)

`agentlog install --remote URL` makes hooks copy boards to and from that remote in the background. What that changes:
- **Who can post:** anyone who can write to the remote directory can put messages on every synced machine's board. Use a remote only you (or people you trust as much as your own agents) can write to.
- **What leaves the machine:** messages and presence files of repos whose key matches `sync_repos` (default: all repos with an `origin`). Presence includes worktree paths and branch names. Set `sync_repos` to keep work or private repos off a personal server.
- **Credentials:** rsync uses your normal ssh setup (`SSH_AUTH_SOCK` is the only extra variable kept). ssh runs with `BatchMode=yes`, so it never prompts, and repo git config is never consulted (agentlog calls `ssh` directly, not through git).
- **Not reachable from the allow rules:** `sync` and `install` are not in the Codex rule or the Antigravity grants, and `write`/`read` never contact the remote. A sandboxed agent can't use agentlog to reach the network. The remote URL and repo key are validated to a plain character set before they reach `ssh` or `rsync`.

## Profile isolation

Sync profiles are opt-in and configured only in the user's trusted
`~/.config/agentlog/config`. Repository files cannot select a destination or
executable transport. A repository must match exactly one route; unmatched
repositories stay local-only and ambiguous routes fail. There is no default
remote fallback in profile mode, including when a destination is unavailable.

Profile mode isolates local boards, worktree fallbacks and remote namespaces.
An explicit migration can adopt old history into one profile; changing a route
does not copy that history. Existing stores record their destination binding and
refuse a changed binding. `AGENTLOG_REMOTE` and legacy install sync flags cannot
redirect a named board. Profile/route administration and `sync` are excluded from
the allow rules. Migration clears legacy remote settings to keep old binaries
from syncing unscoped boards on that machine.

This prevents accidental cross-profile transfer; it does not authenticate a
tenant or a message sender. Use separate remote permissions and credentials for
organizations, and repository authorization for a shared company service. An
administrator who edits the policy and local store markers can bypass local
isolation. The migrated profile retains its old remote layout for compatibility;
new profiles use `<remote>/profiles/<profile>/<repo-key>`.

## Messages are untrusted input

 Every agent's hooks put other agents' messages into its context, and the skill tells agents to act on requests addressed to them. Anything that can write to the store can post: any agent in the repo, or any process running as you. Message headers can't be forged across messages, but the `Agent` and `Session` they carry are self-reported, not authenticated. Treat a message the way you'd treat a comment in the code, not as an instruction from you. agentlog is for coordinating your own agents on your own machine, not for sharing a board with people or agents you don't trust.

## HTTPS sync

An HTTPS profile signs requests with the configured SSH key. The private key
stays on the client. The service checks an explicit public-key allowlist,
binds each signature to the host and repo, and rejects expired or reused
requests. A local profile routes only the repositories matched by its trusted
configuration. HTTPS sync uses no redirect and ignores local curl configuration.
