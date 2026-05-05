# Qwen Coder Assistant — VS Code Extension

An AI coding assistant for your team, powered by **Qwen2.5-Coder-14B** running on the shared Mac Mini server.

---

## 🚀 Installation (team members)

### Option A — Install from `.vsix` (recommended)
1. Open VS Code
2. Press `Ctrl+Shift+P` → **Extensions: Install from VSIX...**
3. Select the `qwen-coder-assistant-1.0.0.vsix` file
4. Reload VS Code when prompted

### Option B — Install via terminal
```bash
code --install-extension qwen-coder-assistant-1.0.0.vsix
```

---

## ✨ Features

| Feature | How to use |
|---|---|
| **Chat panel** | Click the ⚡ icon in the Activity Bar |
| **Explain code** | Select code → Right-click → Qwen Coder → Explain, or `Cmd+Shift+E` |
| **Fix bugs** | Select code → Right-click → Qwen Coder → Fix, or `Cmd+Shift+F` |
| **Generate docs** | Select code → Right-click → Qwen Coder → Generate Docs |
| **Refactor** | Select code → Right-click → Qwen Coder → Refactor |
| **Quick prompts** | Use the quick-action buttons in the chat panel |
| **Insert code** | Click "↙ Insert at cursor" under any code block in the chat |

---

## ⚙️ Configuration

Go to **Settings** (`Cmd+,`) and search for **Qwen Coder**.

| Setting | Default | Description |
|---|---|---|
| `qwenCoder.serverUrl` | `http://192.168.1.254:8000` | Gateway URL |
| `qwenCoder.apiKey` | *(team key)* | API key |
| `qwenCoder.model` | `Qwen/Qwen2.5-Coder-14B-Instruct` | Model name |

---

## 🏗️ Building the `.vsix` (maintainer only)

```bash
# Install vsce if needed
npm install -g @vscode/vsce

# From the extension directory
cd qwen-coder-extension
npm install
vsce package --allow-missing-repository
# → produces qwen-coder-assistant-1.0.0.vsix
```

Distribute the `.vsix` file to your team via shared drive, Slack, etc.

---

## 🔧 Server info

- **Server:** Mac Mini M1 MAX
- **Model:** Qwen2.5-Coder-14B-Instruct (MLX)
- **Gateway port:** 8000
- **Internal IP:** 192.168.1.254
