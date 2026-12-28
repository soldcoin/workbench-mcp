# Working with git worktrees

`workbench-mcp` tools accept an optional `worktree` slug (for example `issue-42`) and `worktree_location` (`internal` or `external`) so tasks can run in separate git working trees without modifying the primary checkout. Repeat the same `worktree` slug and `worktree_location` on every tool call for that task, including `remove_worktree`.

## Worktree locations

| `worktree_location` | Path on the execution host | Ancestor `node_modules` lookup | Best fit |
| --- | --- | --- | --- |
| `internal` (default) | `<cloneDir>/.worktrees/<slug>` (e.g. `/data/home/workspaces/project-a/.worktrees/issue-42`) | Walks upward through `<cloneDir>/node_modules` and higher shared ancestors | Lightweight edits, docs, or Node-only checks when `package.json` and `package-lock.json` are unchanged, or when you plan to run `npm ci` inside the worktree |
| `external` | `<WORKBENCH_HOME>/workspaces/.worktrees/<workspace>/<slug>` (default `/data/home/workspaces/.worktrees/project-a/issue-42`) | Skips `<cloneDir>/node_modules`, but still walks shared ancestor directories above the worktree (such as `<WORKBENCH_HOME>/workspaces/node_modules`) | Branches that change `package.json` or `package-lock.json`, or tasks that must avoid falling back to the primary checkout's `node_modules/` |

Internal worktrees are hidden from the primary checkout's `git status` via `.git/info/exclude` (`.worktrees/`). External worktrees live outside the primary checkout altogether.

## Limits of ancestor dependency resolution

Node.js runtime module resolution (`import`, `require`, and `import.meta.resolve`) always walks upward from the worktree directory through every parent directory up to the filesystem root looking for `node_modules/`. Many CLIs and build tools also search parent directories for configuration files.

- **Tools that inspect project-local `node_modules` still fail without a local install.** In an `internal` worktree (`<cloneDir>/.worktrees/<slug>`), Node.js can resolve packages from `<cloneDir>/node_modules`, but CLIs that verify declared packages exist directly inside the current project's `node_modules/` directory still fail. For example, in a fresh `internal` worktree of `workbench-mcp`, `node --input-type=module -e 'console.log(import.meta.resolve("@cloudflare/vite-plugin"))'` resolves to the primary checkout's copy, yet `npm run build` (`cf build`) exits with code `1` reporting that `@cloudflare/vite-plugin` is not installed.
- **Avoiding the primary clone does not disable shared-ancestor lookup.** Moving to an `external` worktree (`<WORKBENCH_HOME>/workspaces/.worktrees/<workspace>/<slug>`) removes `<cloneDir>` from the ancestor walk, so Node.js will not fall back to the primary checkout's `node_modules/`. However, Node.js still walks shared parent directories above the external worktree (`<WORKBENCH_HOME>/workspaces/.worktrees/<workspace>`, `<WORKBENCH_HOME>/workspaces/.worktrees`, `<WORKBENCH_HOME>/workspaces`, `<WORKBENCH_HOME>`, and higher ancestors). Even after updating `package-lock.json` and running `npm ci` in an `external` worktree, an undeclared or removed package can still resolve if it exists in a shared ancestor `node_modules/` (such as `<WORKBENCH_HOME>/workspaces/node_modules/`), and tools can still pick up configuration files from shared parent directories.
- **Ancestor lookup can mask dependency drift.** In an `internal` worktree, a branch that upgrades, changes, or removes a dependency relative to the primary checkout can silently fall back to `<cloneDir>/node_modules`. In either location, stray packages in shared ancestor directories can hide missing dependency declarations.
- **No implicit symlinking or shared-tree mutation.** `workbench-mcp` intentionally does not create `node_modules` symlinks into the primary checkout, run `npm` implicitly, or overwrite existing files in a worktree. Automatically linking dependencies across branches risks version mismatches and lets commands in one worktree mutate the primary checkout's `node_modules/`.

## Choosing between `internal` and `external` worktrees

- **Choose `internal` (default)** when:
  - The branch does not change `package.json` or `package-lock.json`, and
  - You only need edits, git operations, or checks that do not require project-local `node_modules` (or you are ready to run `npm ci` inside the worktree when a local build tool requires it).
- **Choose `external`** when:
  - The branch modifies `package.json` or `package-lock.json`,
  - You want to avoid falling back to the primary checkout's `node_modules/` or primary-clone root files, or
  - You are running build and test workflows that need a local dependency install separate from the primary checkout.
- **When strict isolation matters:**
  - An `external` worktree avoids fallback to the primary clone, not to shared parent directories on the execution host. Keep `<WORKBENCH_HOME>/workspaces` and all parent directories above it free of `node_modules/` directories and stray configuration files—or use a clean parent directory, dedicated container, or VM—when strict dependency and configuration isolation is required.

## Verified setup for tools requiring local dependencies

### Unchanged lockfile (`internal` or `external` worktree)

When a tool requires project-local `node_modules` (such as `npm run build` / `cf build`), install dependencies locally inside the worktree:

```sh
npm ci
npm run build
```

`npm ci` installs strictly from the worktree's `package-lock.json` into the worktree's own `node_modules/` directory. Because `node_modules/` and `.cloudflare/` are listed in `.gitignore`, this keeps `git status` clean and leaves the primary checkout's `node_modules/` untouched.

### When a branch changes `package.json` or `package-lock.json`

1. Use an **`external`** worktree (`worktree_location: "external"`) so Node.js will not fall back to the primary checkout's `node_modules/`.
2. Ensure shared parent directories above the external worktree (such as `<WORKBENCH_HOME>/workspaces/` and `<WORKBENCH_HOME>/`) do not contain stray `node_modules/` directories or configuration files. Updating the lockfile and running `npm ci` does not stop Node.js from resolving an undeclared or removed package from a shared ancestor directory.
3. If the branch already contains the updated `package-lock.json`, install the locked tree locally with:
   ```sh
   npm ci
   ```
4. If you are editing dependencies on the branch, update them inside the worktree, verify tests and builds locally, and commit both `package.json` and `package-lock.json`:
   ```sh
   npm install
   npm test
   npm run build
   ```
5. Do not copy or symlink the primary checkout's `node_modules/` into a worktree with a different lockfile, and do not run `npm install` or `npm ci` in the primary checkout to satisfy a branch worktree.

## Cleaning up a worktree

After the pull request is merged (or when a temporary worktree is no longer needed), remove it with `remove_worktree` using the same `worktree` slug and `worktree_location`, or run:

```sh
git worktree remove <worktree-path>
git worktree prune
```

`remove_worktree` refuses to remove a worktree containing modified or untracked non-ignored files unless `force: true` is passed. Gitignored build and dependency directories inside the worktree (such as `node_modules/` and `.cloudflare/`) do not block `git worktree remove`, and the git branch itself is preserved.
