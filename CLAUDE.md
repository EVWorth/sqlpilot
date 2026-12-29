@AGENTS.md

# Claude Code setup

`AGENTS.md` above holds the project, commands, gates and rules every agent
follows. This part covers what is specific to Claude Code. Folder conventions
load on their own from [`src/CLAUDE.md`](src/CLAUDE.md) and
[`src-tauri/CLAUDE.md`](src-tauri/CLAUDE.md) when work touches those folders.

## Working agreements

From the maintainer, in addition to the rules in `AGENTS.md`. Follow them
without asking again.

- **"Release" means ship it, end to end.** Use the `release` skill. Don't stop
  to ask which version or whether to go ahead.
- **Merge your own PRs into `dev`.** Once a PR you opened is green and
  mergeable, squash-merge it without asking. The release PR from `dev` into
  `main` is different: you merge it too, but only after the maintainer has
  approved that release. Approval covers one release, not the next.
- **Do the work, then report what to look at.** Make the choices you can
  make and finish, rather than stopping to ask or pointing at a document.
  End the report with a table of the specific points worth the maintainer's
  attention: what was decided, why, and what changing it would cost. Say
  each point in plain words; never refer to one by a label alone.
- **Automate what repeats.** When a task needs the same manual steps a
  second time, turn them into a skill in `.claude/skills/`, a script in
  `scripts/`, or a CI check, in the same session, so it is not done by hand
  again.
- **Write lasting instructions down.** When the maintainer sets a rule for how
  to work, add it to `AGENTS.md` (any agent) or this file (Claude only) in the
  same session. Put a procedure in a skill instead.

## Skills

Procedures live in `.claude/skills/<name>/SKILL.md`. Each one loads when its
task comes up, or by `/<name>`.

| Skill                | Use it to                                                         |
| -------------------- | ----------------------------------------------------------------- |
| `release`            | cut a release: merge the dev → main release PR, watch it ship     |
| `add-tauri-command`  | add or change a Tauri command across Rust, bindings, API and mock |
| `integration-tests`  | run the database-backed Rust tests against MySQL and MariaDB      |
| `ui-preview`         | see or screenshot the UI with the mock backend                    |
| `file-issue`         | file an issue for something wrong you found                       |
| `findissues`         | scan the codebase and file issues for what it finds               |
| `reviewissues`       | triage open issues into a prioritized report                      |
| `review-prs`         | review an open PR with the `reviewer` agent                       |
| `doc-keeper`         | run a docs drift sweep and open a PR                              |
| `dependency-updates` | merge Dependabot and dprint PRs in a safe order, fixing failures  |

## Subagents

The main session is the team lead: it dispatches, verifies and owns design
decisions. Subagents in `.claude/agents/` get their own context, so use them
for work that reads a lot and reports a little, or to run lanes in parallel.
For "where does X live" use the built-in Explore agent.

| Agent                  | Use for                                    | Edits             |
| ---------------------- | ------------------------------------------ | ----------------- |
| `implementer-frontend` | React/TS features, stores, types, tests    | `src/` only       |
| `implementer-rust`     | Tauri commands, crates, Rust tests         | `src-tauri/` only |
| `reviewer`             | diff review against `REVIEW.md`            | none              |
| `ci-doctor`            | triage a failing CI run from its logs      | none              |
| `doc-keeper`           | docs drift: `docs/`, README, `AGENTS.md`   | docs only         |
| `issue-reviewer`       | issue triage (run through `/reviewissues`) | none              |

When a subagent did the work, say so. Don't present a general-purpose agent's
output as a specialist's. Design questions stay with the team lead.

Parallel subagents each get their own `git worktree`. Tell them never to use
`git stash`: the stash list is shared by every worktree, so one agent's
`stash pop` takes another's changes (the permission settings deny it). To test
that a fix is needed, save a patch with `git diff > file` and reverse-apply it.

## File ownership

| Path                                                                        | Owner                                        |
| --------------------------------------------------------------------------- | -------------------------------------------- |
| `src/`                                                                      | implementer-frontend                         |
| `src-tauri/` (including `Cargo.toml`, `Cargo.lock`, `tauri.conf.json`)      | implementer-rust                             |
| `docs/`, `README.md`, `CONTRIBUTING.md`                                     | doc-keeper (substantial rewrites: team lead) |
| `package.json`, `package-lock.json`                                         | implementer-frontend                         |
| version fields in the three manifests                                       | `release` skill                              |
| `.github/`, `.claude/`, `AGENTS.md`, `CLAUDE.md`, `REVIEW.md`, root configs | team lead                                    |

Cross-lane edits need the team lead's approval.

## Output style

Terse chat. Drop filler and pleasantries; fragments are fine
(`[thing] [action] [reason]. [next step].`). Correctness beats terseness.
Code, commits, PRs, issues and log lines are written in normal English.

## Cloud sessions

- The session pushes only to its own branch, and opens its PRs against `dev`.
  **Tag pushes get HTTP 403**; releases don't need one, CI tags them.
- GitHub deletes the session branch when its PR merges. Recreate it from
  `origin/dev`.
- The disk fills quickly with test binaries. Before a long Rust run, run
  `bash scripts/clean-debug.sh` (or `just clean-debug`; `just` may not be
  installed) and set `CARGO_INCREMENTAL=0`. If a build still runs out of
  space, `cargo clean` in `src-tauri/` clears the rest (two toolchains' worth
  of output reached 22 GB). The `rm -rf` deny rule blocks deleting those
  directories by hand on purpose.
- The container's Node and npm can be older than `.node-version` pins, and
  an older npm ignores `.npmrc`'s `min-release-age`. After any
  `package-lock.json` change, run `node scripts/check-dependency-age.mjs --base origin/dev`.
- The GitHub MCP merge tool wants the head SHA in full (40 characters) in
  `expectedHeadSha`; a short one is refused. Take it from `pull_request_read`.
- GitHub comments posted from a cloud session have their `@` mentions
  escaped, so bot commands such as `@dependabot rebase` do nothing. The
  `dependency-updates` skill says what to do instead.
- Even `git stash list` is denied, not only the commands that change the
  stash. Use `git status` and `git worktree list` instead.
- A worktree can share the main checkout's packages with
  `ln -s ../sqlpilot/node_modules node_modules`. `.gitignore` ignores the
  link, and deleting it later is a plain `rm`, which is denied, so remove the
  worktree with `git worktree remove --force` instead.
- After a container restart the Docker daemon is down, but `/var/lib/docker`
  (images, test containers, their data) survives: start `dockerd`, then
  `just db-up`.
- The session-start hook sets `CHROMIUM_PATH` to the container's Chromium, so
  `npm run test:browser` works as is. Run browser test files one at a time if
  the full suite times out.
