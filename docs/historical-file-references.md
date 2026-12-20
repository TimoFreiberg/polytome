# Historical transcript file references

**Deferred indefinitely.** The [file-link task](transcript-file-links.md) covers live paths and search. Historical browsing would need a separate decision and research effort.

## What would it solve?

An agent commits changes in a temporary jj workspace, forgets the workspace and deletes its directory. The default workspace remains on main. A reader following the old link wants the file the agent discussed. The same relative path on main may contain entirely different code.

## Why defer it?

Each jj workspace has a current working-copy change (`@`). An edit belongs to that change, but the last recorded commit may predate the bytes on disk. A normal `jj status` can snapshot edits. Read-only inspection with `--ignore-working-copy` cannot assume they have been captured. By the time a message arrives the agent may already have advanced to a new change or removed the workspace.

A change ID can survive rewrites and can diverge. A commit ID pins a tree while the object remains available. Neither alone establishes which version a sentence referred to. An earlier jj operation can sometimes recover a forgotten workspace's root. That tells us where a file lived, without proving which revision the reader meant. Reusing the directory makes even an existing path ambiguous across time.

The cost is both technical and visible to the reader. Automatically showing editable `@` for an ancestor and a read-only snapshot for a sibling would make identical links behave differently after a rebase. An ancestor's file can also differ from today's copy. We have no reliable capture contract or simple interaction that justifies this complexity today.

## Conditions for reconsideration

- Establish how an individual reference could carry repository identity, tree-relative path and a verified immutable commit ID at the relevant time. A change ID or operation ID can provide context. Never infer authorship from dirty working-copy state.
- Keep historical content explicitly read-only. Opening a current editable copy must be a separate action. Missing objects, rewrites, squashes, abandoned changes and reused names must never silently redirect a historical reference. Viewing must leave the repository untouched.
- Before shipping, model transitions across edits, snapshots, commits, rewrites, cleanup and path reuse. Use property-based tests to challenge those guarantees. If the source revision cannot be established, preserve uncertainty and offer search or a retained diff.

No revision capture, operation-log indexing, ancestry routing or historical viewer is scheduled.
