# Prism release notes

What changed in each version of Prism, for the people who use it. `prism update`, `/changelog` and the
site show these notes. Earlier versions (before 1.0.0-fork.12) were private previews.

## [Unreleased]

## [1.0.0-fork.13.3] - 2026-12-19

### Added
- Edit a scheduled task in `/schedule` or ask the agent to propose changes. Review refused calls and approve individual actions, such as listing the task’s browser tabs, for future runs.

### Fixed
- Scheduled tasks keep their permissions through automatic retries. Search provider refusals appear in the run log. Save existing tasks once after updating so their timers follow the current installation.
- You can type slash commands and open `/login` or `/onboarding` in the window before connecting a model.
- Package managers such as DNF can now read your confirmation when you install optional dependencies through the curl installer.
- Chat Completions errors now hide API keys and authorization tokens echoed by the server.
- If you deny a write or interrupt the approval prompt, `/undo` now leaves files you later create at that path alone.
- Codemode now hides known keys in nested tool events and call history, including denied calls.
- RPC and JSON events now hide known keys when you paste them into a message again.
- Sandboxed commands can make more than 16 sequential service-status checks (`systemctl`) in a single command while keeping the limit of 16 simultaneous connections.
- Closing a second Prism instance opened on the same conversation no longer interrupts file tracking in the first instance.
- Creating or removing a symbolic link in a shell command is now attributed to the link itself in `/files` rather than its target, and newly created files above the 8 MB snapshot limit are listed as created rather than changed.
- Turning off command file tracking in `settings.json` now works even when the file starts with a UTF-8 BOM.
- Network refusal notes from one command no longer leak into later commands that reuse the same tool call id.

## [1.0.0-fork.13.2] - 2026-12-15

### Changed
- Long replies take less work to display as they arrive, both in the terminal and in the window.

### Added
- In the window's side menu, the folder of the conversation on screen unfolds and moves up. A right click on a folder pins it at the top, or deletes all its conversations (the folder on disk is not touched).
- A message holding something that looks like an API key Prism does not store now asks first: hide it until the conversation closes, hide it and keep it in the keyring, or send it as typed. Hidden, the key is replaced by a label the model can still use in a command or a file, after you allow it, without ever reading the key. Before, such a key reached the model and the session in clear.

### Fixed
- In the window, the conversation keeps following its end after you answer a permission question.
- `/settings` opened right after Prism starts no longer misses the settings of tools that are still loading.
- Switching to a model without reasoning and back restores the thinking level you had chosen, instead of leaving it off.
- In the window, a background task's end shows as one line with its log, as in the terminal, instead of the full report sent to the model.
- In the window, the OK of the panel showing a whole command was dark on dark.
- Creating, pausing or removing a scheduled task no longer freezes Prism when systemd is slow to answer: Prism keeps working and reports the error after 30 seconds.
- Repeated compactions now update the previous summary instead of stacking old summaries.
- Stopping the engine with Ctrl-C now saves the interrupted turn, as other stop signals already did.
- `prism -p` saves the interrupted turn when it is stopped by Ctrl-C or another stop signal.
- The old goal queue's warnings read correctly in French.
- After a context overflow, the retry sends your last message as you wrote it, instead of only a summary of it, when it was long.
- The window lists your conversations at once when a conversation opens, instead of reading every saved conversation again (seconds on a large history, much longer on a busy machine).
- Conversations with many images open several times faster in the window and on the phone: images load as you scroll to them.
- Turning Plan mode on now pauses a running goal instead of clearing it; `/goal resume` picks it up again.
- `prism auth logout` now also removes that provider's models from your model list, and the startup offer to clean that list no longer selects "remove" by default.
- Goal stop messages and model counts in settings read correctly in French.
- When the sandbox stops working, you can turn it off for the current mode from Settings › Permissions & sandbox › Sandbox, in the simple interface too.
- The working copies Prism keeps to track command changes are readable only by you, even in a repository shared with a group, and are cleared at the end of each turn.
- A paused goal turns its Goal switch off.
- A conversation started with `/skill:name` is titled and listed by the command you typed, and the Up arrow recalls that command.
- An agent's transcript opened while it works offers its message field once it answers.
- The agent's desktop drag drops more reliably in a busy browser.

## [1.0.0-fork.13.1] - 2026-12-12

### Added
- The desktop window's side menu now groups conversations by project folder: one foldable heading per folder, its open conversations then its saved ones, most recently active folders first. Saved conversations from every project are listed, not only the current folder's.
- In the desktop window's side menu, drag a folder heading to reorder folders (a long press on the phone), and use its "+" to start a session in that folder. Each saved session has a "⋯" menu to pin it, export it (JSONL or HTML; to the phone's Downloads from the phone), rename, fork, archive or delete it; archived sessions stay under "Archived". The order, pins and archives are the same in every window and on the phone.
- `/skills` installs a skill from the address of its SKILL.md file, and from a repository whose root is a single SKILL.md.

### Changed
- Detecting local servers and probing vLLM thinking levels now runs probes in parallel with bounded concurrency, making `/login` and model list refreshes faster while keeping the same priority order.
- Secret masking across conversation history now reuses cached patterns and verified clean messages, reducing per-request overhead without weakening redaction.
- Tracking files changed by shell commands outside Git now scans asynchronously so the interface stays responsive.
- The `prism-remote` phone server binary is now built stripped and size-optimized in release mode (about half its previous size).

### Fixed
- Clicking in the desktop window no longer stalls it for a fraction of a second on large screens.
- A conversation whose folder was deleted no longer shows its error again each time another conversation is closed, and a new conversation started from it opens in the default folder.
- The model now reads the skills of installed packages without asking for permission.
- Two project folders with the same name now show enough of their path to tell them apart in the desktop window's side menu.
- In the desktop window, `/skill:name` no longer says the command is terminal-only when the skill was turned on or added after the conversation opened (for example with `/skills`).
- Temporary Git snapshots left behind by crashed or forcibly killed sessions are now cleaned up automatically at startup, without touching active sessions.
- Symbol editing now recognizes standalone `*/` block-comment closing lines, no longer mistakes code lines starting with `*` for comments, and retries cleanly after a transient grammar load error.
- Large checkpoint histories no longer risk hitting call-stack limits when scanning indices.
- With the Claude Code provider, tool calls that run longer than five minutes (a long script, or a question waiting for your answer) are no longer dropped, which also blocked the model's next tool call.
- The Claude Code provider now identifies itself as Prism instead of a generic headless client, which reported issues show uses up the subscription's 5-hour limit about twice as fast for the same work.

## [1.0.0-fork.13] - 2026-12-06

### Added
- Files the agent creates, changes or deletes with shell commands now appear in `/files`, and `/undo` restores them in Git projects (files Git ignores excepted). Outside Git they are listed but cannot be undone. Turn it off in `/settings` › Conversation.
- The model can now edit code by function or class name (`outline`, `edit_symbol` and `insert_symbol` tools), which saves tokens and time on local models. Turn it off in `/settings` › Extensions.
- Tool instructions are now sent with each tool and in shorter form, which makes the first request about a fifth smaller. Turn it off in `/settings` › Models › Short tool instructions.
- You can now choose which thinking levels a model offers, and what each one sends, on the model's page in `/settings` › Models.

### Changed
- The Sandbox setting is now an on/off switch for the current permission mode; the advanced interface shows every mode and the technical details on one page.
- The hidden-instructions alert now recognizes instructions in French, Spanish, German, Chinese, Italian and Portuguese as well as English, anywhere in a text, including requests addressed to the AI and attempts to hide something from you.
- Plan mode and Goal mode can no longer be on together: turning one on asks whether to leave the other.
- When a plan is ready, a checklist lets you set up the project first (/init), carry the plan out as a goal, or also save it to a file, then implement, revise, save for later or leave Plan mode.
- Plan and Goal tools are only sent to the model while their mode is on, which makes every other request smaller.
- Logging out, removing a server or model, or updating a server's model list now also cleans your model list (`/scoped-models`). Entries that match no model are listed once at startup, with an offer to remove them, instead of warnings printed before the interface.
- When a local server swaps models, Prism replaces a missing default or current model with the server's only model, or asks which one to use.
- `/settings` › Models has a page per provider: update a server's model list, remove a server, or log out.
- The welcome animation pauses while the Prism window is not in front, so a window left open behind others no longer uses CPU for it.
- A reply being written, and the model's reasoning, are redrawn about 25 times a second instead of at every screen refresh.
- In the window, the light behind the conversation stays steady while the agent works instead of pulsing, which uses less CPU and GPU during a reply.
- In the window, the answer to a command run on the welcome screen (a saved key, an added MCP server) shows at once again; only start-up notes wait for the first message.
- Settings › Permissions & sandbox › Variables hidden from commands now explains that a rule with only the tool, such as `SSH_AUTH_SOCK bash`, passes the variable to every command, while a rule with a pattern, such as `bash(ssh *)`, covers only simple commands without pipes, `&&` or redirections.

### Fixed
- The Plan mode banner no longer tells you to « finish with plan_mode_complete », a step meant for the model; it now says what the model does in Plan mode.
- The « Last turn: interrupted » card no longer appears while the agent is still working, for example after a reload during a reply.
- A setting changed in one Prism session is no longer lost when another session saves its settings at the same moment.
- When the model changed the same file twice in one reply, the second change was refused with « another file was put under this name after it was allowed ». Both changes now apply.
- The window no longer keeps the CPU and GPU busy after a reply: an idle window now uses almost nothing. Its scrollbars are thin and always shown.
- vLLM servers added through `/login` are now recognized: Prism uses the server's full context size, "off" really turns thinking off, and only the thinking levels the model actually tells apart are offered.

## [1.0.0-fork.12.6] - 2026-11-25

### Fixed
- On your desktop, text the agent types into X11 programs (OnlyOffice, Wine apps) is no longer garbled.
- A linked phone could no longer connect after the Prism window closed unexpectedly; the window's phone server now stops with it.
- `/browser setup` finds recent Zen versions, which keep their profiles under `~/.config/zen`.
- Linking a phone now warns when a firewall (ufw, firewalld) blocks the phone on your local network, and shows the command that opens it.

## [1.0.0-fork.12.5] - 2026-11-24

### Changed
- The Simple settings show 50 settings instead of 89, in plainer words; everything else is still under Advanced.
- The first-start setup explains language servers, MCP servers, Goal mode and the sandbox in plain words.
- `prism --help` shows Prism's own examples.
- Started from your home folder, the terminal now offers `~/Prism`, the window's folder, first.

### Removed
- The first-launch line saying that commands now read only the project.
- `--perm-yolo`: use `--perm-mode broad`, which is the default anyway.

### Fixed
- On the phone and in a narrow window, opening an agent's transcript, a scheduled task, the desktop or the trace from
  the side menu now closes the menu instead of leaving it over the screen.
- In the window, scrolling up fast through a long conversation no longer jumps around.
- In the window and on the phone, when the model asks several questions, you can go back to the previous one and
  review your answers before sending them.
- On the phone, the memory's Update button and the settings no longer leave the side menu in the way.
- In the window, the settings search field is now shown in the chosen language.
- A message with deeply nested `>` quotes no longer freezes and crashes Prism, including when the session is reopened.
- Security fixes from pi 1.5: stricter checks on streamed replies and MCP event streams, and a refused folder stays
  refused for package commands.

### Added
- Every agent, built-in ones included, can have its own model and effort (`/agents`); by default it uses the session's.
- The browser can show the agent the pages it made: a project file by its path or a `file://` URL, and a server it
  started (`npm run dev`) at `http://localhost:<port>`, so it can check a page visually without opening a browser on
  your desktop. Files outside the project and protected files stay refused.
- When no browser is linked, the browser tool starts the one you set up with `/browser setup` and waits for it.
- An advanced agent mode, off by default (`/agents`): a general agent you do not need to create, a model chosen for
  each call from your selected models, a tool to wait for agents' answers, and a limit on agents running at once. It
  adds to the normal mode: your own agents and settings stay.
- In the advanced agent mode, ready-made agents to turn on in `/agents`: an explorer, a planner and a reviewer that
  only read, and a worker with all tools.
- `/agents` and the window's sub-agents panel list this session's agents: stop one, send a finished one a
  message (it keeps its context), or run one yourself. The model reacts to the answer as soon as it arrives.
- `/agents fork <task>` runs an agent on a copy of this conversation (advanced agent mode).
- A Privacy step in the first-start setup: turn off the model list from pi.dev, or send web searches to your own
  SearXNG instead of Exa.
- When the Prism site is down, installing and `prism update` fall back to the copy of the stable releases on GitHub,
  checked with the same signature. Backup install command:
  `curl -fsSL https://github.com/jeanodel92-oss/Prism/releases/latest/download/install.sh | sh`.

## [1.0.0-fork.12.2] - 2026-11-23

### Added
- `prism auth login <provider>` and `prism auth logout <provider>` sign in to a provider or save an API key,
  and sign out, from the shell without starting a session (for example on a server over SSH).
- Select text in the terminal prompt with shift+arrows, shift+Home/End and ctrl+shift or alt+shift+arrows;
  typing or pasting replaces the selection, and ctrl+x copies it.
- Model settings: "Tool images", for OpenAI-compatible models. When on, an image returned by a tool (a
  screenshot, for example) stays inside the tool result instead of arriving as a separate message the model
  may take for yours. Recommended for Qwen models. Off by default, since the server must accept it
  (llama.cpp does, OpenAI's API does not).

### Changed
- `/browser setup` installs the browser extension from its store first (addons.mozilla.org, Chrome Web
  Store), so it updates itself and survives restarts, Flatpak browsers included. Loading it from a folder is
  still offered for browsers without the store.
- An extension installed from a store and older than the one Prism ships is no longer reported at every
  start, since the store updates it.

### Fixed
- Your default model opens at startup even when it is not in the model cycle list (`enabledModels`); Prism used
  to switch silently to the first model of that list.
- Inline math that wraps onto a second line inside a paragraph renders as a formula, in the terminal and the
  window.
- `ctrl+z` undoes the last change to the message you are typing, in the terminal and in the window (it used
  to send Prism to the background; that action now has no default key, except under WSL). `ctrl+y` and
  `ctrl+shift+z` redo. Pasting back the last deleted text has no default key any more; bind
  `tui.editor.yank` in `keybindings.json` if you use it. The window follows the undo and redo keys set in
  `keybindings.json`.
- A mistyped command (`/hepl`) is no longer sent to the model as a message: Prism says it is unknown and
  suggests the closest command.
- `prism --help` describes Prism, with its own variable names (`PRISM_OFFLINE`, `PRISM_PACKAGE_DIR`,
  `PRISM_SHARE_VIEWER_URL`; the `PI_*` names still work). `/share` links to a viewer on Prism's site, not
  on pi.dev.
- On a system older than glibc 2.39 (Debian 12, Ubuntu 22.04), Prism and the installer now say that the
  window needs glibc 2.39, instead of listing libraries to install that would not help. The terminal works
  from glibc 2.28, and the installer refuses an older system with a clear message.
- Started in your home folder with reading limited to the project, Prism says it in two lines with one
  thing to do, instead of a long paragraph.
- The window no longer lagged on large high-refresh screens: it used about 60 % of a CPU core while the
  home screen animated on a 2880×1800, 120 Hz display, and now uses 2 to 3 %.
- Servers added with `/login` › compatible server: a model whose name contains `/`
  (`unsloth/Qwen3-27B-GGUF`) now enters the list limited by `/scoped-models`, and so does a model a server
  starts serving later.
- llama.cpp-style servers: the fallback value of the model template's reasoning levels counts too (GLM 5.3
  Flash now offers "max"), and thinking can be turned off on Maya servers.
- deb and rpm packages: an applications-menu entry, an icon and a copyright file; the Rust licence notices
  are readable by every user.
- The terminal header shows "Prism 12.1" instead of "prism 1.0.0-fork.12.1", and the prompt reads
  "Ask Prism anything…".
- Without a model, the footer shows a dash instead of "?/0 auto", and the first screen no longer repeats the
  missing-model warning under the setup assistant.
- `/doctor` says "Cause" and "Possible cause" in plain words, and reports a selected model without a key or
  sign-in as a problem, with `/login` as the fix.
- `prism --bogus` suggests `prism --help`. `prism update` prefixes its messages with `prism update:`, and the
  installer ends with one line saying Prism is ready and how to start it.
- The installer says when `secret-tool` is missing (keys are then stored in a file readable only by you)
  and offers the command to install it.
- The AppImage opens the window when it is started from a file manager.
- Window: the cursor is in the prompt when the window opens and after a dialog closes, and Escape closes
  Settings right away.
- Window: zoom with Ctrl+plus, Ctrl+minus and Ctrl+0, or Settings › Window › Text size; the window remembers
  its zoom, size, position and whether it was maximized.
- Window: a mistyped command says it is unknown and suggests the closest one; Tab moves on from the prompt
  when there is nothing to complete; every notice can be closed.
- Window: Settings › Window shows the Prism version; narrow windows list the settings categories on one
  scrolling row.
- Android app: the pairing screen shows what it is for, and connection errors are explained in plain words.
- Security: sign-in no longer opens links that are not web addresses, including addresses supplied by MCP
  servers; a bundled network library was updated for security fixes.
- Very long sessions load again instead of failing, and starting Prism from a deleted folder shows a clear
  message.
- Pasted-text markers no longer get mixed up after deleting one, and tables no longer disappear after an
  unclosed math block.
- OpenAI-compatible servers such as vLLM no longer reject requests after all tools are turned off;
  conversation summaries are no longer cut short; brief network drops are retried and connection errors show
  their real cause.
- llama.cpp: the default address is now llama-server's current default port, 9931. Servers you already added
  keep their address.
- File search finds `./src/*.ts`, and `src/*.ts` only looks in `src` at the top of the search folder.
- `ctrl+backspace` and `ctrl+delete` delete a word in the terminal's editor.
- Full-screen terminal on Linux: a middle click pastes the primary selection, as in any terminal, and text you
  select in Prism becomes the primary selection.
- Android app: a pairing code typed on the phone's keyboard pairs even when the keyboard added spaces or
  capitals. New app icon, with a themed icon on Android 13 and newer.
- Browser extension 0.1.3: the agent's tab group is grey and its pointer is light, instead of purple.
- When the default model in your settings no longer exists or has no key, Prism says so at startup and names
  the model it uses instead.
- Servers added with `/login` › compatible server: their model list is read again at startup and after a
  "model not found" error, and added or removed models are announced once. What the server says about the
  models it still serves (thinking levels, context, images) is read again too, so a server updated to accept
  new reasoning levels offers them without being added again.
- `/login` › compatible server with a server you already added proposes its existing name, so Enter updates it
  instead of adding it a second time.
- `/browser setup` without an interface (`-p`) gives Firefox the right folder.

### Removed
- pi's hidden easter-egg commands and its unused `enableAnalytics` setting (Prism never sent analytics).

## [1.0.0-fork.12.1] - 2026-11-21

### Added
- deb and rpm packages for every stable release, installed in `/opt/prism` with the `prism` command.
  A packaged Prism leaves its updates to apt or dnf.
- AppImage for every stable release (no `libfuse2` needed). AppImage managers such as Gear Lever update it.
- The installer also checks for bubblewrap, which the command sandbox needs, and offers the command to
  install it.

### Fixed
- The sandbox's temporary cache layer was left on disk after a command that deleted a folder in a package
  cache.
- `@` completion proposed `@./--file.txt` for a file whose name starts with `-` (fd 10.5).

## [1.0.0-fork.12] - 2026-11-19

The first public release of Prism.

### Added
- The installer is signed (`install.sh.minisig`); the repository README gives the key and the command to
  check it before running it.
- Math in answers is rendered in the window and the Android app (KaTeX), with the same delimiters as the
  terminal. Prices and variables such as `$HOME` stay text.
- The Android app is available from an F-Droid repository on Prism's site (F-Droid, Droid-ify, Neo Store or
  Obtainium).
- `/update` checks for a newer Prism, installs it when you ask, switches between the stable and canary
  channels, and goes back to the previous version. An "Updates" setting chooses manual (the default: Prism
  asks its site nothing), notify, or automatic.
- The Android app can check for updates too, on request or at startup.
- The browser extension is published on addons.mozilla.org and the Chrome Web Store, and Prism tells you
  when the installed extension comes from another version.
- A canary channel: test versions at major development steps, signed with their own key, which can never
  pass for a stable release.

### Changed
- Without a chosen permission mode, Prism starts in broad mode: it works in the project without asking,
  and asks before leaving it, before `sudo` and before a dangerous call.
- The model no longer presents itself as a coding-only assistant, and knows your computer (system, desktop,
  CPU, memory, free disk space, shell). This module can be turned off.
- Licence: Prism's own code, and Prism as distributed, are GPL-3.0-or-later; the pi code it is built on
  stays MIT. Every release ships `LICENSE`, `LICENSES/` and the notices of its Rust, Java and Kotlin
  libraries.
- The Android app scans QR codes with ZXing instead of Google's ML Kit: it works without Google services and
  contains no non-free component.
- A model retired by its provider leaves `/model` as soon as the provider's catalog stops listing it.

### Fixed
- Security: a review of the permission checks closed many ways for a command to run code or write without a
  question (`awk`, bash arithmetic, a changed `PATH`, `man`, Git configuration that runs a program, Plan mode
  test runners). Other fixes:
  - **Sandbox.** It no longer lets a command:
    - rewrite shared package caches;
    - read the system journal;
    - open `vsock` sockets;
    - hide its changes from `git status`;
    - plant a Git repository whose configuration runs a program;
    - change the browser extension's files.
  - **Network.** Allowed names that lead to private addresses ask again and show the address. Blocking an
    address also blocks every name that leads to it.
  - **What permission questions show.** Terminal escape sequences and invisible characters in a command or
    path are shown as `<U+XXXX>`, so they can no longer hide part of the question.
  - **Hidden keys and project secrets.** They stay hidden from reads, edits and sandboxed commands, and
    some thirty common credential files are protected like `.env`.
  - **Robustness.** Huge images, very long stream lines and a phone that stops reading can no longer exhaust
    memory or freeze Prism.
- Window: very long conversations open fast and stay light (about 320 MiB and 2.4 s at 20,000 messages).
- Published binaries no longer contain the build machine's paths.
- Claude models through a Claude Code subscription show their reasoning summaries again.
