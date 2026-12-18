# Changelog

## 0.6.2

- **Works with DSH 0.3.0-rc.4.** That release only makes the Bash tool's `description` parameter optional at execution time (the terminal tool card now falls back to the recorded `cwd` to identify a one-shot Bash call). The companion declares no Bash tool parameters and renders host tool calls through the app's own cards, so no runtime change was needed. The development packages now build and test against 0.3.0-rc.4; the DSH requirement `>=0.2.3-alpha.4 <0.4.0-0` and the peer ranges already accept it.

## 0.6.1

- **Starts reliably when DSH loads sibling plugins concurrently.** The `sessionController` and `workspaceRegistry` routes were installed directly during `apply`, before those services might be provided, which could abort the whole route setup and leave the host routes, folder picker and session routing inactive. The plugin now waits for both services through its existing retry helper (and for a late-mirroring service, resolves the session, workspace and agent services when used instead of capturing `undefined`). This showed up most clearly as the companion connecting to a host and mirroring its workspace while SSH entries were missing from the folder picker and new sessions ran locally.

## 0.6.0

- **Renamed to `dsh-remote-companion`.** The package name, CLI command, plugin rows, host service and host data folder (`~/.dsh-remote-companion`) all use the new name, so this plugin can be installed beside another plugin called `dsh-remote`. Update install and setup commands to `dsh-remote-companion`; this release does not migrate an old `dsh-remote` install or its `~/.dsh-remote` folder.

## 0.5.7

- **Setting up a host no longer needs Node.js, npm or pnpm on this machine.** The package's `dsh-remote-companion` launcher now uses the Node.js bundled in the DeepSeek Harness desktop app (falling back to `node` on PATH when the app is not there), and `setup` packs its tarball with the same in-process packer that sends this machine's plugins to a host instead of calling `npm pack`. Install the plugin with DSH's own CLI (`dsh plugin --profile desktop add <tarball>`), then run `~/.dsh/profiles/desktop/node_modules/.bin/dsh-remote-companion setup <alias>`; the Mac side needs only the desktop app.

## 0.5.6

- **DSH 0.3's timed questions count down in the app, and holding the app's card holds the host's deadline too.** A host question with a blocking `timeout` now reaches the app's question card with the time left. The card counts down as it does locally, and when you keep it open (pointer over it, focus, or back to the conversation) its `holdTimeout` is forwarded to the host so the question does not time out there. When the app's countdown runs out first, the host's own deadline ends the request quietly instead of showing the host's fallback card. Untimed questions and older companions keep their old behavior.

## 0.5.5

- **Works with DSH 0.3.0-rc.3.** The peer requirements for `@deepseek-ai/dsh-session` and `@deepseek-ai/dsh-session-data` were still capped below 0.3, while the DSH requirement already accepted `>=0.2.3-alpha.4 <0.4.0-0`. Both peers now use that same range, and the development packages build and test against 0.3.0-rc.3 (with Cordis 4.2.1, the version it bundles). DSH 0.2.3-alpha.4 still fits the range: its array session data takes the log alone and ignores the service argument, so mirrors remain detached there.

## 0.5.4

- **Memory is sent to a host in small pieces, and only what it lacks.** dsh-dreaming's whole memory (12 MB here) went to the host in one message on every connect, every change and every 10 minutes. All traffic to a host shares one SSH connection, so on a slow link that message held up the chats and SSH's own keepalive, the connection dropped, and the next one began with the same message. Now the host first says what it has; missing files follow in pieces of about 128 KB, pieces that arrived are kept across a lost connection, and a store is replaced only once it is complete. When nothing changed, two short messages are sent. A host still on an older version gets the whole copy once, until its update is loaded.

## 0.5.3

- The README links the other plugins.

## 0.5.2

- **Works with DSH 0.3.0.** There, array session data is constructed with the `sessionData` service that binds it; the mirrors built for a host's conversations now bind to the app's mounted service, resolved per call so a provider restart never leaves a stale binding. DSH 0.2.3's constructor takes the log only and ignores the service argument, so mirrors stay detached in-memory data, never written on this machine, exactly as before. The DSH requirement now accepts `>=0.2.3-alpha.4 <0.4.0-0`.

## 0.5.1

- **An automatic history run starts even when the host is still updating.** With `history: { auto: true }`, the first try can reach the host's old companion a few seconds before the plugin sync loads the new one, and fail with "unknown method history.control". It now tries again a minute later instead of waiting for the next connect.

## 0.5.0

- `/remote history <alias>` asks dsh-dreaming on the host to read all the host's own Claude Code and Codex chats once (`/remote history <alias> status | stop`; `/remote status`). The chats stay on the host; its proposals come to `~/.dsh/remote/<alias>/history/` for dsh-dreaming here to merge. The run survives reconnects and app restarts, and `history-done.json` marks the end. `history.auto` starts it on the first connect (default off). ([#1](https://github.com/natgurlain/dsh-remote/issues/1))
- `history/folders.json` maps each host folder in those proposals, and each folder of this machine's Claude Code SSH chats that exists on the host, to its placeholder folder here; the placeholders are made, and dsh-dreaming's memory for them goes to the host.
- The companion answers `history.control`, `history.read` and `folders.existing`.

Earlier versions: see the [releases](https://github.com/natgurlain/dsh-remote/releases).
