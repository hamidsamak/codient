# Codient – AI Code Assistant for VS Code

Codient is a standalone Visual Studio Code extension that brings **Claude, ChatGPT, Gemini, and DeepSeek** into your editor to analyze, refactor, debug, and generate code directly from your workspace.

It is built for real-world development workflows: multi-file analysis, safe edits with automatic backups, change preview, and persistent browser-based sessions.

![Codient demo](https://raw.githubusercontent.com/hamidsamak/codient/main/media/demo.gif)

[Installation](#installation) · [Features](#features) · [Chat](#chat) · [Commands](#commands) · [Settings](#settings) · [Profiles](#profiles)

---

## Installation

Install Codient from the [VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=hamidsamak.codient), or search for **Codient** in the Extensions view (`Ctrl+Shift+X`).

You can also download the latest `.vsix` from the [Releases](https://github.com/hamidsamak/codient/releases) page and install it with:

```bash
code --install-extension codient-*.vsix
```

---

## Features

- 🤖 Multi-model AI support (Claude, ChatGPT, Gemini, DeepSeek)
- 💬 Sidebar chat view with a keyboard shortcut
- 📂 Analyze, edit, and create single or multiple files
- 🗂️ Work across several project folders, with a confirmation prompt before access is granted
- 📌 Preselect the files to edit, with a clear-selection button
- 📎 Read-only context files for reference
- 🔍 Read-only shell commands for project exploration before edits
- 💾 Changes applied with automatic backups
- 👁️ Preview changes before applying them
- 🧾 Inline diffs, copy buttons, and opening the chat in your browser
- 🔗 Continue a specific conversation with a saved chat ID
- 🔁 Retry failed messages and resume interrupted tasks
- 📝 Prompt draft is preserved when the webview reloads
- 🌐 Browser session mode (persistent login)
- 👤 Multi-profile Chrome support (separate sessions per account)
- 🛰️ Proxy support (HTTP / SOCKS5)
- 📏 Custom rules appended to the built-in prompt rules
- 🎛️ Configurable file extensions and excluded directories

---

## Chat

Open the Codient chat from the activity bar, or press:

- Windows/Linux: `Ctrl + Shift + C`
- Mac: `Cmd + Alt + C`

From the chat you can write a prompt, choose the files, and send the request with the **Send** button or `Ctrl+Enter` (`Cmd+Enter` on Mac). Changes returned by the AI are **applied directly to your files**, with automatic backup.

- **+ Edit files** selects the files the AI may modify. The active editor file is added automatically.
- **+ Context files** selects read-only reference files.
- **Retry** resends a failed message.
- **Resume** appears if the browser was closed during a request.
- **Open in browser** (top bar) opens the whole chat as a standalone page in your default browser. Save it from there if you want to keep it.
- **Clear** (top bar) clears the chat. Click it twice to confirm.

Your unsent prompt is kept even if the view reloads.

### Multiple project folders

Write a full folder path in your prompt (for example `/home/me/other-project`) to work with another project. Codient asks for your confirmation first, then sends that folder's structure to the AI. Access is granted per chat. Your home directory and anything above it cannot be granted.

- Files outside the workspace are shown with absolute paths. Files inside it are shown with relative paths.
- The AI can only edit files it has received with line numbers. If a file changed since it was received, the edit is rejected and the latest version is sent to the AI to try again.
- Read-only commands work in every allowed folder.
- Backups of other folders are stored in `~/.codient/backups/_roots/`.
- Chat state is stored in `~/.codient/chats/`.

---

## Commands

Open the Command Palette:

- Windows/Linux: `Ctrl + Shift + P`
- Mac: `Cmd + Shift + P`

Then use one of the following commands. `Ask AI` and `Preview Changes` are also available from the editor and Explorer context menus.

### Codient: Open Chat

Opens the Codient chat view in the sidebar.

### Codient: Ask AI

Asks for your request, the files to edit (or your last selection), and optional context files. Changes are applied directly, with automatic backup.

Use this for:
- Bug fixing
- Code review
- Optimization suggestions
- Adding features or improvements

### Codient: Preview Changes

Same as Ask AI but without modifying your files. A diff report opens so you can review the suggested changes first.

Use this for:
- Reviewing AI suggestions before applying
- Safe exploration of refactoring ideas

### Codient: Open Browser Session

Opens a persistent AI web session in Chrome using the **currently active profile** and model.

Use this for:
- Logging in to AI accounts
- Manual AI interaction
- Login-based workflows

> Log in once through this command before sending your first request. To log in with a different profile, first run `Codient: Switch Profile`.

### Codient: Switch Profile

Interactively switch between Chrome profiles.

- Shows a list of all existing profiles from `~/.codient/profiles/`
- Lets you enter a new profile name to create one on the fly
- Updates the `codient.profile` setting globally
- If a chat ID is saved, asks whether to keep it or start a new chat

Use this for:
- Switching between work and personal accounts
- Managing multiple AI accounts per model

### Codient: Switch Model

Interactively switch the AI model (Default, Claude, ChatGPT, Gemini, DeepSeek).

### Codient: Set Chat ID / Clear Chat ID / Chat ID Options

Set or clear a chat ID so requests continue in a specific conversation. You can paste a chat URL or the ID itself. Chat IDs are saved per workspace and per model. `Chat ID Options` opens a menu for these actions and for switching the model.

### Codient: Resume Interrupted Task

Reopens the saved chat for the current model. A complete last response is applied, and a cut-off one is requested again. Requires a saved chat ID.

---

## Settings

| Setting | Default | Description |
|---------|---------|-------------|
| `codient.model` | `Default` | AI model to use: `Default`, `Claude`, `ChatGPT`, `Gemini`, `DeepSeek`. `Default` currently uses DeepSeek. |
| `codient.profile` | `default` | Chrome profile to use. Use `Codient: Switch Profile` to change interactively. |
| `codient.proxy` | empty | Proxy address (e.g. `http://127.0.0.1:8080` or `socks5://127.0.0.1:1080`). Leave empty to disable. |
| `codient.codeExtensions` | `.py`, `.js`, `.ts`, `.jsx`, `.tsx`, `.java`, `.cpp`, `.c`, `.go`, `.rs`, `.php`, `.rb`, `.html`, `.css`, `.scss`, `.sass`, `.less`, `.json` | File extensions listed in the file pickers of `Ask AI` and `Preview Changes`. |
| `codient.excludeDirs` | `node_modules`, `.git`, `dist`, `build`, `__pycache__`, `venv`, `env`, `.venv` | Directory names to exclude from the file pickers. |
| `codient.customRules` | empty | Extra rules appended after the built-in rules, one per item. Changes take effect in a new chat. |

To restrict a large project to certain files, override the arrays in your workspace `.vscode/settings.json`:

```json
{
  "codient.codeExtensions": [".php"],
  "codient.excludeDirs": ["vendor", "storage", "node_modules", ".git"]
}
```

New chats include a project tree up to three levels deep. Entries from `.gitignore` and `.codientignore` are left out (exact names or extensions such as `*.log` only).

---

## Profiles

Profiles let you maintain **separate Chrome sessions** for different accounts or purposes.

Each profile is stored under:

```
~/.codient/profiles/<name>/
```

**Typical workflow:**

```
1. Codient: Switch Profile → select "work"
2. Codient: Open Browser Session → log in with your work account
3. Codient: Ask AI → runs with the work profile automatically
```

You can have as many profiles as you need: `default`, `work`, `personal`, `client-x`, etc.

---

## Contributing

Build and development instructions are in [CONTRIBUTING.md](CONTRIBUTING.md).

---

## License

MIT