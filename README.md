# pi-arc-judge-lite

A light judge for pi on a local model: pauses a command that would delete or overwrite the user's files (once, with the facts), and sends the model back to check its work before it hands back.

It is built for local models, where a full permission system is too heavy and the user approves prompts without reading them. It asks the user nothing: it gives the model the facts it lacks and lets the model decide.

- Pause with facts. Before a command deletes or overwrites files that existed when the request started, or anything outside the project, it is stopped once. The model gets the resolved paths, how many files are the user's, and which ones `/undo` cannot restore (`.env`, databases). Running the same command again proceeds. Also: discarding uncommitted git work, force-pushing, wiping a database, piping an internet script into a shell. Follows `cd` and maps Git Bash paths on Windows.
- Check before done. When code files changed during the request and nothing ran after the last change, the model is sent back once to run a check and report it.
- Adds nothing to the prompt; it only speaks when it fires. It is not a security boundary: a command in a form it does not recognise runs without a pause.

Pairs with [pi-workspace-history](https://www.npmjs.com/package/pi-workspace-history) (`/undo`).

## Install

```
pi install git:github.com/arda-kahraman/pi-arc-judge-lite
```

Updates come with `pi update --extensions`.
