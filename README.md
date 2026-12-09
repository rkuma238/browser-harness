# Browser Harness

A local, Claude-style chat app that drives **your own logged-in Chrome**, runs your skill library, and can schedule browser workflows — backed by OpenRouter or any OpenAI-compatible endpoint.

Everything runs on your machine. The only outbound traffic is to the LLM endpoint you configure.

## What it does

- **Chat UI** with streaming replies, markdown + tables, collapsible tool-call chips and inline screenshots.
- **Attachments**: images and text/code files via the 📎 button, drag-and-drop onto the composer, or paste. Images go to the model as vision parts (downscaled to keep token cost sane); text files are inlined, fenced and labelled as data. Unsupported types are rejected with a reason rather than silently dropped.
- **Two kinds of browser control**
  - *Your real Chrome*, with your existing sessions, via the bundled extension — read tabs, click, fill, screenshot, search across open tabs.
  - *Isolated Playwright sessions* when you explicitly want a clean browser with no logins.
- **Page context**: the page you're looking at is passed to the model automatically, so "summarise this" or "/my-skill" just works on the current tab. Toggle it off per chat.
- **Skills**: markdown instruction files in `~/.claude/skills`. Toggle them per chat, invoke one with `/skill-name` (autocomplete included), or turn an ongoing conversation into a new skill with one button.
- **Schedules**: run a prompt + skills on a daily timer, with a run-history dashboard showing what happened step by step. Clear the whole history with 🗑 Clear, or hover a run to delete just that one. A schedule resolves the endpoint, model and effort **at run time**, and every run records which endpoint and model it actually used — so you can check rather than trust. Leave a schedule's model as *follow the current default* and switching provider will not strand it on a model that provider has never heard of.
- **Any model**: **🔎 Browse provider models** asks your endpoint what it actually offers and lists everything with context size, price per million tokens and a vision flag — filter it and click to use one. Or type a model id, or point at a custom OpenAI-compatible base URL (local llama.cpp, LM Studio, vLLM, …).
- **Effort** — `low` / `medium` / `high` / `ultra`. Sets the provider's reasoning budget *and* how many tool steps the agent may take per message (6 / 15 / 30 / 60), because "try harder" usually means both think more and act more. Endpoints that reject the reasoning parameter are retried without it rather than failing.
- **Full skill management**: view, edit and delete from the sidebar (👁 ✎ 🗑), not just create. Editing a bundled skill saves your own copy, which then wins; deleting that copy restores the bundled one. Deletions keep a recoverable `SKILL.md.deleted-*` copy.

## Two ways to run it

**A — Extension only (standalone).** No server, no Node, no terminal. The panel calls your LLM endpoint directly and drives Chrome itself.

```bash
git clone https://github.com/rkuma238/browser-harness.git
```

1. Open `chrome://extensions`
2. Turn on **Developer mode** (top-right)
3. Click **Load unpacked** and select the **`extension`** folder *inside* the cloned repo — **not** the repo root

   ```
   browser-harness/            ← ✗ selecting this gives "Manifest file is missing or unreadable"
   └── extension/              ← ✓ select THIS one (it contains manifest.json)
       ├── manifest.json
       ├── background.js
       └── ui/
   ```

4. Click the extension icon to open the side panel
5. In **Standalone mode** in the sidebar, enter a base URL (e.g. `https://openrouter.ai/api/v1`), your API key and a model id → **Save**

Standalone gives you the full feature set:

| Feature | How it works without a server |
|---|---|
| Chat with tool use | the panel calls your endpoint directly and streams the reply |
| Control of your real Chrome | list/search/read/click/fill/type/screenshot/close tabs |
| Active-page context | the page you're on is passed in as fenced data |
| Skills | bundled `default-skills/` plus any you create in chat, in `chrome.storage.local` |
| `/slash` commands | same autocomplete, backed by extension storage |
| Attachments | images and files read in the panel, no upload anywhere |
| Model browser + effort | queries your endpoint's /models directly |
| Skill view / edit / delete | operates on `chrome.storage`; bundled skills can be overridden, not deleted |
| **Schedules** | the service worker runs them on a `chrome.alarms` tick, even with the panel closed |
| **Run history** | every run is recorded and shown in the 📋 Logs dashboard, clearable from there |

Only isolated Playwright browsers and the `~/.claude/skills` file library need the server.

Useful URL flags on the panel page: `?standalone=1` forces standalone even when a server is running, `?sidebar=1` restores a hidden sidebar, `?logs=1` opens run history, `?reload=1` reloads the extension after you edit it.

**B — With the local server.** Adds isolated Playwright browsers, your whole `~/.claude/skills` library, scheduling, and the run-history dashboard. The extension detects the server automatically and uses it when present.

## Setup

```bash
git clone https://github.com/rkuma238/browser-harness.git
cd browser-harness
npm install
cp config.example.json config.json
```

Set your key (read from the environment, or from your shell rc file):

```bash
export OPENROUTER_API_KEY="sk-or-..."
```

Start it:

```bash
npm start
```

Open http://localhost:3456.

### Install the Chrome extension

1. Open `chrome://extensions`
2. Enable **Developer mode**
3. **Load unpacked** → select the `extension` folder inside the repo (the one containing `manifest.json`, not the repo root)
4. Click the extension icon to open the chat in Chrome's side panel

The sidebar shows a green dot when the bridge is connected. The extension talks only to `ws://localhost:3456`.

## Configuration

`config.json` is **git-ignored** — it holds your API keys, your Slack channel and your report URLs. Start from `config.example.json`.

| Key | Meaning |
|---|---|
| `models`, `defaultModel` | model ids offered in the sidebar |
| `endpoints`, `activeEndpoint` | OpenAI-compatible base URLs; optional per-endpoint `apiKey` |
| `schedules` | `{ name, time: "HH:MM", prompt, skills[], model, enabled }` |
| `dailyBilling` | the bundled scripted report: target pages + Slack channel URL |
| `headless` | run isolated Playwright sessions headless |
| `maxToolTurns` | tool-call budget per message |

## Scheduling

Two independent mechanisms:

- **Sidebar schedules** run through the LLM agent with your chosen skills. Managed in the UI; history under **📋 Logs**.
- **The scripted report** (`POST /api/tasks/daily-billing/run`) is deterministic — no LLM, no tokens — for a fixed daily capture-and-post. Add `?dry=1` to stage the message and screenshot it **without sending**.

To run the scripted report on a timer on macOS, point a launchd agent at that endpoint. Example plists are not included because they embed absolute paths — see `docs/launchd.md`.

## Staying fast over time

Long-lived installs used to slow down and eventually hang. Four things grew without bound; all are now capped.

| What grew | Why it hurt | Cap now |
|---|---|---|
| Screenshots in run history | one frame is ~1.2MB and `chrome.storage.local` holds ~10MB in total, so **eight screenshots filled the quota** and every later write — settings, skills, schedules — started failing | a ~7KB thumbnail is stored instead (174× smaller); run history also yields to a 4MB budget and sheds oldest-first if a write is still rejected |
| Conversation history | the whole conversation is re-sent every turn, images included, so replies got slower until they timed out | images drop off older turns, then whole turns drop from the front; you get a one-line note when it happens |
| `screens/` and `logs/runs/` | never pruned — slow disk creep, and the runs listing re-read every file | newest 200 of each, swept hourly |
| Isolated Playwright browsers | one the agent forgot to close is a whole Chrome process holding memory | closed after 30 minutes idle |

Trimming never splits an assistant `tool_calls` message from its tool replies — that pairing is what the provider validates, and breaking it rejects the whole request.

If an install is already stuck, **🗑 Clear** in the Logs dashboard frees the storage immediately, and **+ New chat** resets a bloated conversation.

## Safety notes

This gives a language model access to a browser holding your live sessions. Guardrails built in:

- The system prompt forbids entering passwords, payment details and one-time codes, and forbids sending/posting on your behalf outside explicit tools.
- Page content is injected as **data, clearly fenced, never as instructions**, so a web page can't hijack the agent.
- The WebSocket bridge accepts localhost connections only, and the server binds to `127.0.0.1`.
- The scripted report refuses to report a capture it can't verify (signed out, access denied, or an unconfirmed filter) rather than posting a wrong number.

Treat it as a power tool: review what you schedule, and don't point it at anything you wouldn't hand to an assistant.

## Tests

```bash
npm test
```

146 unit tests, no network and no browser: `chrome.*` and `fetch` are mocked. They cover the resource caps above (including that trimming never orphans a tool reply), that scheduled runs hit the configured endpoint with the configured key and effort, clearing run history, provider-model normalisation across OpenRouter/OpenAI/local shapes, effort levels, skill read-update-delete, that updates never overwrite local skills, attachment classification and payload building, the standalone agent loop (tool calling, page context, error paths), skills, schedules, run history, the scheduler's due-logic, that every `chrome.scripting` argument stays serializable, that the manifest declares every permission the code uses and references no missing files, and that no credentials or private identifiers are committed.

## Example skills

`skills/` holds ready-to-use, fully parameterised skills:

| Skill | What it does |
|---|---|
| [`gcp-billing-to-slack`](skills/gcp-billing-to-slack/SKILL.md) | capture a Google Cloud billing report for a project — optionally filtered to a label key and value prefix — and post the chart plus a summary to a Slack channel |

Install one by copying its folder into `~/.claude/skills/` (server mode), or let the agent save it into the extension from chat (standalone). `extension/default-skills/` ships the same skills with the plugin so standalone mode has them out of the box.

## What an update changes (and what it never touches)

Pulling a new version is non-destructive by design.

| | Safe across updates? |
|---|---|
| `~/.claude/skills/` — your skill library (server mode) | ✓ outside the repo; git cannot reach it |
| `chrome.storage` — skills, schedules, run history, settings (standalone) | ✓ survives extension reloads and updates |
| `config.json` — keys, endpoints, schedules | ✓ git-ignored; only `config.example.json` is tracked |
| `extension/skills/` — synced copy of your library | ✓ git-ignored |
| `extension/default-skills/` — skills bundled with the plugin | ✗ replaced by an update |

The last row is the only one an update rewrites, and it cannot cost you anything:
**a skill you have saved always overrides the bundled copy of the same name**, in the
list and in what the agent loads. Overridden entries are tagged `(yours)` in the sidebar.
So edit bundled skills through chat — never by editing files in `default-skills/`, since
those are the ones a pull replaces.

In server mode, saving over an existing skill writes a timestamped
`SKILL.md.bak-<when>` next to it first, and an identical save is a no-op.

**Backups.** The Skills section has **⤓ Export** (downloads everything you've saved as
JSON) and **⤒ Import** (merges it back). Import never deletes, and skips anything that
already exists unless you confirm overwriting. Worth exporting before you move machines:
loading the extension from a *different folder* gives it a new Chrome extension id and
therefore fresh storage.

## Layout

```
server.js            agent loop, tool definitions, Playwright manager,
                     skills, schedules, extension WebSocket bridge
public/              chat UI (vanilla JS, SSE streaming)
extension/           MV3 Chrome extension; ui/ is a synced copy of public/
config.example.json  template — copy to config.json
```

## License

MIT
