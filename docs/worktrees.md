# Working with git worktrees

`workbench-mcp` tools accept an optional `worktree` slug (for example `issue-42`) and `worktree_location` (`internal` or `external`) so tasks can run in isolated git worktrees without modifying the primary checkout. Repeat the same `worktree` slug and `worktree_location` on every tool call for that task, including `remove_worktree`.

## Worktree locations

| `worktree_location` | Path on the execution host | Ancestor `node_modules` lookup | Best fit |
| --- | --- | --- | --- |
| `internal` (default) | `<cloneDir>/.worktrees/<slug>` (e.g. `/data/home/workspaces/project-a/.worktrees/issue-42`) | Yes — Node.js walks upward to `<cloneDir>/node_modules` | Lightweight edits, docs, or Node-only checks when `package.json` and `package-lock.json` are unchanged, or when you plan to run `npm ci` inside the worktree |
| `external` | `<WORKBENCH_HOME>/workspaces/.worktrees/<workspace>/<slug>` (default `/data/home/workspaces/.worktrees/project-a/issue-42`) | No — separate directory tree outside `<cloneDir>` | Branches that change `package.json` or `package-lock.json`, full build/CLI workflows, or any task needing strict dependency isolation |

Internal worktrees are hidden from the primary checkout's `git status` via `.git/info/exclude` (`.worktrees/`). External worktrees live outside the primary checkout altogether.

## Limits of ancestor dependency resolution

Because an `internal` worktree sits under `<cloneDir>/.worktrees/<slug>`, Node.js runtime module resolution (`import`, `require`, and `import.meta.resolve`) walks upward through parent directories and can resolve packages installed in `<cloneDir>/node_modules`.

Ancestor lookup is **not** full dependency sharing:

- **Tools that inspect project-local `node_modules` still fail.** Some CLIs and build tools verify that declared packages exist directly inside the current project's `node_modules/` directory rather than relying on Node's ancestor search. For example, in a fresh `internal` worktree of `workbench-mcp`, `node --input-type=module -e 'console.log(import.meta.resolve("@cloudflare/vite-plugin"))'` resolves to the primary checkout's copy, yet `npm run build` (`cf build`) exits with code `1` reporting that `@cloudflare/vite-plugin` is not installed.
- **Ancestor lookup can mask dependency drift.** If a branch upgrades, removes, or changes a dependency relative to the primary checkout, falling back to `<cloneDir>/node_modules` can silently test or resolve against the wrong versions.
- **No implicit symlinking or shared-tree mutation.** `workbench-mcp` intentionally does not create `node_modules` symlinks into the primary checkout or overwrite existing files in a worktree. Automatically linking dependencies across branches risks version mismatches and lets commands in one worktree mutate the primary checkout's `node_modules/`.

## Choosing between `internal` and `external` worktrees

- **Choose `internal` (default)** when:
  - The branch does not change `package.json` or `package-lock.json`, and
  - You only need edits, git operations, or commands that do not require project-local `node_modules` (or you are ready to run `npm ci` inside the worktree when a local build tool requires it).
- **Choose `external`** when:
  - The branch modifies `package.json` or `package-lock.json`,
  - You want to guarantee Node cannot fall back to the primary checkout's `node_modules/` or ancestor config files, or
  - You are running build and test workflows that require a clean, isolated dependency install anyway.

## Verified setup for tools requiring local dependencies

### Unchanged lockfile (`internal` or `external` worktree)

When a tool requires project-local `node_modules` (such as `npm run build` / `cf build`), install dependencies locally inside the worktree:

```sh
npm ci
npm run build
```

`npm ci` installs strictly from the worktree's `package-lock.json` into the worktree's own `node_modules/` directory. Because `node_modules/` and `.cloudflare/` are listed in `.gitignore`, this preserves worktree isolation, keeps `git status` clean, and leaves the primary checkout's `node_modules/` untouched.

### When a branch changes `package.json` or `package-lock.json`

1. Use an **`external`** worktree (`worktree_location: "external"`) so Node.js cannot resolve stale packages from the primary checkout.
2. If the branch already contains the updated `package-lock.json`, install the locked tree locally with:
   ```sh
   npm ci
   ```
3. If you are editing dependencies on the branch, update them inside the worktree, verify tests and builds locally, and commit both `package.json` and `package-lock.json`:
   ```sh
   npm install
   npm test
   npm run build
   ```
4. Do not copy or symlink the primary checkout's `node_modules/` into a worktree with a different lockfile, and do not run `npm install` or `npm ci` in the primary checkout to satisfy a branch worktree.

## Cleaning up a worktree

After the pull request is merged (or when a temporary worktree is no longer needed), remove it with `remove_worktree` using the same `worktree` slug and `worktree_location`, or run:

```sh
git worktree remove <worktree-path>
git worktree prune
```

`remove_worktree` refuses to remove a worktree containing modified or untracked non-ignored files unless `force: true` is passed. Gitignored build and dependency directories inside the worktree (such as `node_modules/` and `.cloudflare/`) do not block `git worktree remove`, and the git branch itself is preserved.
