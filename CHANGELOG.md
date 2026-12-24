# Changelog

## [Unreleased]

### Fixed
- In plan and ask mode, quoting an option (`find . "-delete"`) or shortening it hid it from the check, so a command could change files or run a program without asking.
- `/undo` deleted a file that couldn't be read when the agent changed it, such as one locked by another program. It now leaves it alone and says so.
- Pictures no longer end a chat with "Request body is above the 10 MB upstream limit": each one is made smaller, and the oldest are left out once they no longer fit.
- A reply cut off at the output limit stays in the conversation, so "continue" picks up where it stopped.
- On Windows, closing a chat of `nusacode acp`, or stopping a subagent, also stops the command it was running.
- Subagents use the same models and limits as the main session, and take prompts of any length on Windows.
- On Node.js 23.0–23.7, NusaCode used to crash at startup with "Cannot read properties of undefined (reading 'bind')". It now says which Node.js version to install.

### Added
- `nusacode acp` runs NusaCode as an Agent Client Protocol server, so editors and desktop apps such as Zed can use it. Clients can sign in with NusaGate in the browser or use `NUSAGATE_API_KEY`, see only NusaGate's models, get the session's cost in rupiah, and switch between Default, Plan and Ask modes. It is built on [pi-acp](https://github.com/svkozak/pi-acp).
- `/setup` offers "Sign in with the browser" before asking for a key, so first-time users can log in with their NusaGate account.
- Sign in with your NusaGate account instead of pasting a key: run `/login` and pick NusaGate, approve in the browser, and NusaCode gets its own API key ("NusaCode (login)", revocable in the NusaGate dashboard). On a machine without a browser, paste the URL the browser ends up on.
- The welcome screen says when a newer NusaCode is on npm, with the command to update. It asks npm at most once a day, never delays startup, and stays quiet offline or with `NUSACODE_NO_UPDATE_CHECK=1`.
- `nusacode update` installs the newest NusaCode itself, with the package manager it was installed with (npm, pnpm, bun or yarn), instead of printing the npm command. Inside NusaCode, `/update` closes it, updates, and reopens the same session; the welcome screen's update notice points to it.
- The cost of each response is now what NusaGate billed for it, not a calculation from the price list. Subagents are still priced from the list.
- NusaCode's screens can be shown in Bahasa Indonesia: pick it in `/setup` or with `/language`. English stays the default. It covers NusaCode's own text (setup, welcome screen, footer, `/usage` and the other NusaCode commands); pi's built-in screens and what the agent replies in are unchanged.
- Models that take images are marked `(vision)` in `/model`. A `model-capabilities.json` in the NusaCode home sets vision, maximum output and context window per model.
- `/budget` sets a spending limit for the session, with a warning at 80% and a stop at 100%, and a warning for any single prompt that costs too much. `--default` keeps a limit for new sessions.
- `/usage` shows today's and this month's spending across sessions, and `/usage history` breaks it down per day and per model. History is kept in `usage.jsonl` in the NusaCode home: model names, token counts and costs only.
- A large message now shows what it will cost to send, and asks first when that is Rp 500 or more (`NUSACODE_CONFIRM_ABOVE` changes it). Starting several subagents at once shows the likely total.
- `/plan` (or `alt+m`, or `--plan`) puts the agent in read-only plan mode, and `/plan ask` makes it ask before every file change and command.
- `/undo` puts back the files the agent changed in its last prompt, and `/undo list` shows what can be undone. It covers the agent's own `write` and `edit` tools, not shell commands or subagents.

### Changed
- pi 1.11.0, up from 1.5.0. It fixes a critical security problem in how commands are started on Windows.
- DeepSeek models may write up to 65,536 tokens per reply, up from 16,384.
- The update notice on the welcome screen shows a new release the next time NusaCode starts, instead of up to a day later. NusaCode asks npm on every start, still without delaying it.
- Which models take images now comes from NusaGate's catalog, so new models are marked `(vision)` without a NusaCode update. GPT 6.1 Terra is the first.
- NusaCode no longer sends `reasoning_effort`, which NusaGate asks clients not to send, even if an older `models.json` in the NusaCode home asks for it. DeepSeek's thinking switch in `/thinking` still works.
- 17 of NusaGate's 21 models are now marked `(vision)` instead of one, each checked with a test image through the gateway. Only DeepSeek V4 Pro, GLM 5.3, Qwen 3.8 27B and Qwen 3.8 Max are text-only. A vision flag in NusaGate's catalog is used if one is added.
- `/setup` is now one full-screen wizard. It opens with the N forming and a light drawing NusaGate's halo around it, then asks which language NusaCode should use, redrawing itself in each one as you move between them. The API key step shows your balance, a new step picks the default model, showing each one's context window, price in rupiah and dollars, and whether it takes images, the import step is a checklist, and a closing screen sums up what was set. `/import-config` uses the same checklist.
- `nusacode --version` prints both the NusaCode and the pi version.
- Learned skills are now proposed, not saved straight into use: `/skills review` shows each one (a diff for an update, and notes on anything risky) and only an approved skill loads. Set `NUSACODE_AUTO_APPROVE_SKILLS=1` to keep the old behavior.

### Fixed
- `/bug` uploaded the session to pi's developers, the model was told it was running inside pi, and the window title said pi. NusaCode's changes to pi reached only files that pi 1.5.0 no longer runs; they now also reach the bundle it starts from. `/bug` opens a GitHub issue and uploads nothing.
- The welcome screen showed v0.1.0 whatever version was installed.
- Images under 512 pixels (such as 16×16) reached the model as nothing at all; NusaGate now refuses them, so NusaCode enlarges them before sending.
- Lists that stopped at the first or last item now wrap round, like the rest: the `/setup` model list, and pi's pickers behind `/resume`, login, the folder trust prompt and every NusaCode command that asks you to choose. Holding one arrow key now reaches every item.

## [0.1.0] - 2026-11-06

First public release.

### Added
- Rupiah cost tracking for every response, with balance, tokens, cache hit rate and speed in the footer and `/usage`.
- `/sessions` to switch session in one step, `/topup`, `/setup` and `/import-config`.
- Tool calls drawn as cards, with syntax-highlighted red and green diffs for `write` and `edit`.
- An `ask` tool that shows a multiple-choice questions panel.
- Image attachments: paste an image or a file path, preview it above the prompt box, and enlarge it with `alt+i`.
- `/thinking` levels for DeepSeek models.
- Learned skills, subagents through the `task` tool, and token-saving defaults.
- Dark and light themes, and a startup screen.

### Changed
- `/bug` opens a GitHub issue with your version and environment filled in. It no longer uploads anything.
- `/changelog` shows this file.
- The window title reads `NSC - <session name>`.
