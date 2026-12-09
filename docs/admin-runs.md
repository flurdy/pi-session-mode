# Attended folder grants and admin runs

Two separate capabilities let a running session do approved work outside Git worktrees without a restart, a global guard bypass, an unrelated repository lease or copy-paste handoffs back to the user:

- `/grant-folder` lets the native `edit`/`write` tools create and change files beneath confirmed non-Git folders.
- `run_admin` runs one exact bash script or argv command after a fresh native confirmation.

A third, [`apply_plan`](#apply_plan), applies one plan-capable installer whose destinations may lie inside other Git worktrees.

Neither changes the bounded Bash policy, and neither is a sandbox. `run_admin` is trusted execution of an approved command: its effects are not confined to the folders it declares.

## Folder scopes

Both capabilities take folder scopes. A scope is an existing canonical directory, or one missing leaf beneath an existing canonical directory. Rejected:

- `/`, the user's home directory and any of its ancestors;
- the private lease runtime directory, or any folder containing or inside it;
- anything inside a Git worktree or Git administration, and folders named `.git`.

The two capabilities treat repositories *inside* a folder differently. The scan never follows symlinks and never descends into a `.git` entry.

| Capability | Nested `.git` entries (directories, gitfiles, symlinks) | Scan bound |
|---|---|---|
| `/grant-folder` | Refused: native writes must never reach repository files. The refusal names the first nested root and points to `run_admin`. | 20,000 entries |
| `run_admin` declared folders | Inventoried as data: each nested root is listed in the confirmation, and the run is refused if another live Pi session holds a worktree lease on any of them. No worktree lease is taken on them. | 200,000 entries |

Over the bound, both refuse as too large to verify; declare a narrower folder. At most 16 folders are granted or declared at once.

## `/grant-folder`

`/grant-folder <paths…>` resolves the folders, shows their canonical identities in a TUI confirmation with the shared [approval wait](guard.md#attended-approval-dialogs) and acquires their leases. Like `/grant-file` it is TUI-only, idle-only and unavailable while the guard is disabled. From plan it starts a grant-only implementation scope; in lazy or implement mode it keeps the current worktree intent.

A native write beneath a granted folder is checked by a folder-bounded resolver:

- Worktree ownership is checked first: files in a repository inside the folder follow repository rules, and a grant-only session cannot acquire that worktree.
- Missing parent directories may be created only inside the grant, or as the granted missing leaf itself.
- Symlink escapes, dangling links, hardlinked files, directory targets, Git administration names and bare-repository markers are rejected.
- Allowed targets are rewritten to their canonical path, as for exact-file grants.

`/revoke-grants [paths…]` releases the named exact-file and folder grants, or all of them, and keeps worktree leases. A grant-only session with nothing left returns to plan. `/plan` still releases everything.

Folder grants persist in a v5 selection record after a v1 plan checkpoint, and restore without another prompt on reload or resume. A changed canonical identity guards the session to plan. Releases that only understand v4 or older records read v5 as invalid and restore guarded plan. `/grants`, `/lease-holders` and the `grants:N` status show folders with a trailing `/`.

## `run_admin`

`run_admin` is an agent tool. It takes:

| Field | Meaning |
|---|---|
| `purpose` | One-line reason, 1–300 characters, shown in the dialog. |
| `cwd` | Absolute working directory. |
| `writes` | 1–16 non-Git folders the run is expected to change. Nested declarations collapse to the outermost folder. |
| `script` | A bash script, at most 200 lines and 16 KiB, run as `bash --noprofile --norc -c <bytes>`. |
| `argv` | A command and arguments, run without a shell. Exactly one of `script` or `argv` is required. |
| `timeoutSeconds` | Deadline from 1 to 900 seconds; default 120. |

It is available in lazy, grant-only and implement sessions. It is refused in plan, conflict, lost, acquiring and unguarded sessions, when the guard is disabled, from RPC, headless or child sessions, inside parallel wrappers, and while another write, scope transition, package activation, publication, release or admin run is active.

### Before the dialog

- The executable is resolved through `PATH` (bare names) or as an absolute path, and shown canonically. `argv[0]` is preserved for multi-call programs.
- A repository-backed `cwd` must be clean: committed `HEAD`, no tracked changes and no untracked non-ignored files. Run repository recipes through `argv` with `cwd` set to the recipe directory; `make -C`, `--directory`, `-f` and `--file` are refused, including after `env`, `command` or `exec` prefixes, so the bound recipe is the one that runs.
- Recognizable Git mutations, `gh`, publication (`make` push targets), workspace and Beads/Dolt remote synchronization, and privilege escalation (`sudo` and similar) are refused. Repository changes need `/implement`, publication uses `publish_commit`, and synchronization keeps its own confirmation. Commands are recognized by their words, including quoted subcommands and commands after shell keywords such as `then` or `do`. This is still bounded pattern recognition: effects hidden in scripts or recipes are not comprehensively detected.
- A declared folder that contains one of the session's exact-file or folder grants is refused; revoke the grant first. A declared folder inside a held folder grant reuses that grant.
- Nested repositories inside declared folders (for example copied backups) are inventoried, not vetoed. Each root's worktree lock is observed through one `lslocks` scan: a root held by another live session refuses the run, and an unavailable observation (missing `lslocks`, timeout, malformed output) refuses it too, because missing evidence is never proof of freedom. The session's own holders do not block. Git mutations against those repositories stay refused by the command policy; copying, archiving or renaming the data is what this permits.

### Dialog

The native confirmation waits up to 10 minutes ([approval wait](guard.md#attended-approval-dialogs)) and puts the decision first: the purpose, the command (a script's first 12 lines, each marked with a `│` gutter, with a count of the rest; or the shell-quoted argv), flagged lines that delete, overwrite or recursively change permissions, the working directory, each declared folder (existing or missing) and the nested repositories found inside them (up to 20 listed with their marker kind, plus a count of the rest). One line states that the folders are leased for coordination and effects are not confined to them. A trailing details block holds, for argv commands, the resolved executable and exact arguments, then the repository binding (short HEAD), the nested-lease note and the deadline; a script longer than the preview follows in full. Scripts always run through the resolved `bash --noprofile --norc -c`; their SHA-256 is recorded in the receipt, not shown in the dialog. Approval authorizes exactly that command once; there is no session-wide allowance. Declining, letting the dialog expire or cancelling the turn runs nothing and takes no lease.

### Launch and execution

After approval the tool rechecks the session and takes transient `dir-` leases on the declared folders. It then rebinds every displayed fact: canonical cwd, declared folder identities and whether each exists, the nested repository inventory and its occupancy, repository `HEAD` and cleanliness, and the executable. Contention or any change refuses or returns `stale`; nothing runs and nothing is retried.

The command runs in its own process group with stdin closed and `GIT_TERMINAL_PROMPT=0`. Cancellation, the deadline, loss of any declared lease, loss of the session's scopes, reload and shutdown send `SIGTERM` to the group, then `SIGKILL` after two seconds. Group members left after the main process exits are killed and reported as `lingering`; start long-lived services through their own managers. The receipt waits (bounded) until no group member remains and reports any survivor. Leases, including a reused folder grant after a scope loss, are released only after the process group has ended.

### Receipts

`admin-run/v1` receipts carry the purpose, cwd, declared folders, script digest or argv, and one status:

| Status | Meaning |
|---|---|
| `ok` | Exit status 0. |
| `failed` | Non-zero exit, or the command could not be started. |
| `declined` | Declined, expired or cancelled in the dialog; the reason says which. Nothing ran. |
| `refused` | Refused before running: state, shape, recognizable refusal, contained grant or lease contention. |
| `stale` | The session, a lease or a displayed fact changed after approval; nothing ran. |
| `interrupted` | Terminated by cancellation, deadline, lease loss or shutdown; effects are partial or unknown. |

Receipts include the exit code, signal, duration and the last 16 KiB of combined output with control characters escaped. Never retry automatically; report the receipt.

## `apply_plan`

`run_admin` refuses destinations inside a Git worktree, so an installer that keeps managed links
in a tracked dotfiles checkout cannot use it. `apply_plan` is the separate, narrower path for
that case. It takes `purpose`, `cwd` (the installer's clean Git checkout) and an optional
`timeoutSeconds`; the commands are fixed and the destinations come from the installer's own plan.

The installer contract, in its checkout:

| Command | Contract |
|---|---|
| `make --no-print-directory -s apply-plan` | Writes nothing and prints one `apply-plan/v1` JSON document on stdout. |
| `make apply EXPECT_PLAN_SHA256=<digest>` | Applies only if the plan it computes at that moment has the SHA-256 of that document; otherwise changes nothing. |

A plan lists 1–16 canonical `destinations` (`path`, `exists`), up to 2,000 `operations`
(`create`, `replace` and `remove` of a link directly inside a destination, with `target` and
`currentTarget`; `mkdir` of a destination) and an `unchanged` count. The plan command runs
before the confirmation, so it is trusted to be read-only: this is the installer's reviewed,
committed recipe, the same trust as running its dry run through Bash.

Before the dialog the tool refuses anything it cannot bind: a `cwd` that is not a clean Git
checkout, an invalid or oversized plan, operations outside the destinations or on Git
administration names, non-canonical or nested destinations, a destination inside the installer's
own repository, and any operation whose starting state differs from the filesystem. Each
destination is then classified. A non-Git folder follows the `run_admin` folder rules, including
the nested-repository inventory. A folder inside a Git worktree resolves to that canonical
worktree, ignored and untracked directories included.

The dialog shows the planned changes, then separately every replaced or removed path that
already has uncommitted Git changes, with its current target: approving overwrites those.
Unrelated uncommitted files in the worktree are not a reason to refuse. A plan with no
operations returns `uptodate` without a dialog.

After approval the tool takes a worktree lease for each destination worktree the session does
not already hold and a folder lease for each non-Git destination. All are taken before anything
runs; contention or an unavailable lease releases the ones already taken and refuses. Under the
leases it takes a fresh plan and rechecks the repository, executable, plan digest, destination
ownership and Git state; any difference returns `stale`. The apply then runs through the same
process-group launcher as `run_admin`, and the leases are released only after that group has
ended. They are transient: the session's mode, selection and grants are unchanged.

`planned-apply/v1` receipts use the `run_admin` statuses plus `uptodate`. They add the plan
digest, the leased worktrees and folders, operation counts, `settled` (whether a plan taken
after a successful run lists nothing further) and `gitChanges` (uncommitted entries beneath the
destinations before and after, per worktree). Nothing is staged, committed, synced or reloaded,
and nothing is retried.

Leases coordinate cooperating Pi sessions; they do not confine the installer, which runs with
the user's full permissions. Binding the run to the plan is the installer's job through
`EXPECT_PLAN_SHA256`; an installer that ignores it is not covered.

## Leases and coordination

Folder grants and declared run folders use a `dir-<sha256>` lock namespace. A folder takes an exclusive lock on itself and shared intent locks on each grantable ancestor (root, home and home ancestors are skipped). Exact-file grants take the same ancestor intents, so a folder lease contends with every grant inside it, and with any grant on an ancestor folder, across sessions, without enumerating descendants. Within a session, intents are shared and reference-counted. Losing any holder loses the whole grant and revokes the session's authority at once. Surviving holders stay locked until any interrupted admin run has ended, and only then are they released.

Worktree leases and the public observer are unchanged. Three coordination gaps remain:

- A repository created inside a granted folder after the grant is not detected across sessions. The holding session itself refuses to acquire a worktree inside or containing its folders.
- Nested repository occupancy under a declared run folder is observed before the dialog and again before launch, never reserved. Another session can acquire one of those worktrees after the recheck; its native writes then race the approved command. Keep admin runs over repository data short and bounded.
- Sessions running an older guard take no intent locks. Overlaps with their file grants go undetected until every session on the machine reloads the same version. Roll out and roll back by reloading all sessions together.

`save_handoff` and `activate_pi_package` take temporary exact-file leases. A folder grant covering their target blocks them, just as an exact-file grant on the target does.

## Trust boundary

Approved scripts and recipes run with the user's full permissions. Ignored files, `PATH` tools, user configuration, credential helpers and hooks remain trusted inputs that the repository binding does not cover. Folder grants confine only native edit/write. Other extensions, editors, users and machines are not confined, and hostile same-user filesystem races remain outside the guarantee. If real write confinement becomes necessary, a sandboxed variant (for example bubblewrap or Landlock) would be a separate decision.
