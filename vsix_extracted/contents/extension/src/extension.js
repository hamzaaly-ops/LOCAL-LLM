'use strict';
const vscode = require('vscode');
const https  = require('https');
const http   = require('http');
const fs     = require('fs');
const path   = require('path');

function getConfig() {
  const cfg = vscode.workspace.getConfiguration('qwenCoder');
  return {
    serverUrl: cfg.get('serverUrl', 'http://192.168.1.254:8000'),
    apiKey:    cfg.get('apiKey',    'loremipsomgutenmorgengunayden'),
    model:     cfg.get('model',     'Qwen/Qwen2.5-Coder-14B-Instruct'),
  };
}

// Blocking call — returns full response text
function callGatewayBlocking(messages) {
  return new Promise(function(resolve, reject) {
    const cfg  = getConfig();
    const body = JSON.stringify({ model: cfg.model, messages, stream: false });
    let url;
    try { url = new URL('/chat', cfg.serverUrl); }
    catch(e) { return reject(new Error('Bad server URL: ' + cfg.serverUrl)); }

    const options = {
      hostname: url.hostname,
      port:     url.port || (url.protocol === 'https:' ? 443 : 80),
      path:     '/chat',
      method:   'POST',
      headers: {
        'Content-Type':   'application/json',
        'Content-Length': Buffer.byteLength(body),
        'x-api-key':      cfg.apiKey,
      },
    };

    const lib = url.protocol === 'https:' ? https : http;
    let settled = false;
    const done = (fn, val) => { if (!settled) { settled = true; fn(val); } };

    const req = lib.request(options, (res) => {
      let data = '';
      res.on('data', c => data += c);
      res.on('end', () => {
        if (res.statusCode >= 200 && res.statusCode < 300) {
          try {
            const j = JSON.parse(data);
            if (j && j.choices && j.choices[0] && j.choices[0].message)
              return done(resolve, j.choices[0].message.content);
            if (j && j.response) return done(resolve, j.response);
            if (j && j.content)  return done(resolve, j.content);
            if (j && j.detail)   return done(reject, new Error('Server: ' + j.detail));
            done(resolve, data);
          } catch(e) { done(resolve, data || '(empty response)'); }
        } else {
          let msg = 'HTTP ' + res.statusCode;
          try { msg += ': ' + (JSON.parse(data).detail || data.slice(0, 150)); }
          catch(e) { msg += ': ' + data.slice(0, 150); }
          done(reject, new Error(msg));
        }
      });
    });

    req.on('error', e => done(reject, new Error('Cannot connect to ' + cfg.serverUrl + ' — ' + e.message)));
    req.setTimeout(120000, () => { req.destroy(); done(reject, new Error('Timed out after 120s')); });
    req.write(body);
    req.end();
  });
}

// Streaming call — invokes onChunk(text) per SSE delta, onDone() at end
function callGatewayStream(messages, onChunk, onDone, onError) {
  const cfg  = getConfig();
  const body = JSON.stringify({ model: cfg.model, messages, stream: true });
  let url;
  try { url = new URL('/chat', cfg.serverUrl); }
  catch(e) { return onError(new Error('Bad server URL: ' + cfg.serverUrl)); }

  const options = {
    hostname: url.hostname,
    port:     url.port || (url.protocol === 'https:' ? 443 : 80),
    path:     '/chat',
    method:   'POST',
    headers: {
      'Content-Type':   'application/json',
      'Content-Length': Buffer.byteLength(body),
      'x-api-key':      cfg.apiKey,
    },
  };

  const lib = url.protocol === 'https:' ? https : http;
  let finished = false;
  const finish = () => { if (!finished) { finished = true; onDone(); } };

  const req = lib.request(options, (res) => {
    if (res.statusCode < 200 || res.statusCode >= 300) {
      let errData = '';
      res.on('data', c => errData += c);
      res.on('end', () => {
        let msg = 'HTTP ' + res.statusCode;
        try { msg += ': ' + (JSON.parse(errData).detail || errData.slice(0, 150)); }
        catch(e) { msg += ': ' + errData.slice(0, 150); }
        onError(new Error(msg));
      });
      return;
    }

    let buf = '';
    res.on('data', (chunk) => {
      buf += chunk.toString();
      const lines = buf.split('\n');
      buf = lines.pop();
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed || !trimmed.startsWith('data:')) continue;
        const payload = trimmed.slice(5).trim();
        if (payload === '[DONE]') { finish(); return; }
        try {
          const j = JSON.parse(payload);
          const delta = j.choices && j.choices[0] && j.choices[0].delta;
          if (delta && delta.content) onChunk(delta.content);
          if (j.choices && j.choices[0] && j.choices[0].finish_reason === 'stop') finish();
        } catch(e) { /* skip malformed SSE line */ }
      }
    });

    res.on('end', finish);
    res.on('error', onError);
  });

  req.on('error', e => onError(new Error('Cannot connect to ' + cfg.serverUrl + ' — ' + e.message)));
  req.setTimeout(120000, () => { req.destroy(); onError(new Error('Timed out after 120s')); });
  req.write(body);
  req.end();
}

// Extract tool call JSON from LLM response text (handles <tool_call> wrapper or bare JSON)
function parseToolCall(text) {
  const TOOLS = new Set(['read_file','list_files','search_code','edit_file','write_file']);

  // 1. Explicit <tool_call> wrapper (preferred format)
  const tagMatch = text.match(/<tool_call>([\s\S]*?)<\/tool_call>/);
  if (tagMatch) {
    try {
      const tc = JSON.parse(tagMatch[1].trim());
      if (tc && TOOLS.has(tc.name)) return tc;
    } catch(e) {}
  }

  // 2. Bare JSON object anywhere in the text (model forgot the wrapper)
  let depth = 0, start = -1;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '{') { if (depth++ === 0) start = i; }
    else if (text[i] === '}' && depth > 0) {
      if (--depth === 0 && start !== -1) {
        try {
          const tc = JSON.parse(text.slice(start, i + 1));
          if (tc && typeof tc.name === 'string' && TOOLS.has(tc.name) && tc.args) return tc;
        } catch(e) {}
        start = -1;
      }
    }
  }
  return null;
}

// Remove tool_call blocks from text (for display)
function stripToolCalls(text) {
  const TOOLS = new Set(['read_file','list_files','search_code','edit_file','write_file']);

  // Remove <tool_call> blocks
  text = text.replace(/<tool_call>[\s\S]*?<\/tool_call>/g, '');

  // Remove bare JSON tool calls
  let result = '', depth = 0, start = -1, lastEnd = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '{') { if (depth++ === 0) start = i; }
    else if (text[i] === '}' && depth > 0) {
      if (--depth === 0 && start !== -1) {
        try {
          const tc = JSON.parse(text.slice(start, i + 1));
          if (tc && typeof tc.name === 'string' && TOOLS.has(tc.name) && tc.args) {
            result += text.slice(lastEnd, start);
            lastEnd = i + 1;
          }
        } catch(e) {}
        start = -1;
      }
    }
  }
  return (result + text.slice(lastEnd)).trim();
}

class QwenChatViewProvider {
  constructor(extensionUri) {
    this._extensionUri  = extensionUri;
    this._view          = null;
    this._history       = [];
    this._changeHistory = []; // [{uri, path, original}] — for session revert
    this._pendingChanges = new Map(); // id -> {uri, path, newContent, originalContent}
    this._changeCounter  = 0;
  }

  resolveWebviewView(webviewView) {
    this._view = webviewView;
    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(this._extensionUri, 'media')]
    };

    const htmlPath = path.join(this._extensionUri.fsPath, 'media', 'chat.html');
    webviewView.webview.html = fs.readFileSync(htmlPath, 'utf8');

    webviewView.webview.onDidReceiveMessage(async (msg) => {
      switch (msg.type) {
        case 'userMessage':  await this._agentChat(msg.text); break;
        case 'testConn':     await this._test(); break;
        case 'clearHistory':
          this._history = [];
          this._changeHistory = [];
          this._pendingChanges.clear();
          break;
        case 'copyCode':
          vscode.env.clipboard.writeText(msg.code);
          vscode.window.showInformationMessage('Code copied!');
          break;
        case 'insertCode':   this._insert(msg.code); break;
        case 'acceptChange': await this._acceptChange(msg.id); break;
        case 'rejectChange': this._rejectChange(msg.id); break;
        case 'revertAll':    await this._revertAll(); break;
      }
    });
  }

  // ── Agent loop ──────────────────────────────────────────────────────────────

  async _agentChat(userMessage) {
    this._history.push({ role: 'user', content: userMessage });
    this._post({ type: 'agentStart' });

    // Build context from open editor + workspace root
    const context = await this._buildContext();
    const agentMessages = [...this._history];
    if (context) {
      agentMessages[agentMessages.length - 1] = {
        role: 'user',
        content: userMessage + '\n\n' + context,
      };
    }

    try {
      for (let i = 0; i < 15; i++) {
        this._post({ type: 'agentThinking' });

        const response = await callGatewayBlocking(agentMessages);
        const toolCall  = parseToolCall(response);

        if (!toolCall) {
          // Final answer — stream it to the user for a natural feel
          this._post({ type: 'streamStart' });
          const CHUNK = 80;
          for (let pos = 0; pos < response.length; pos += CHUNK) {
            this._post({ type: 'streamChunk', text: response.slice(pos, pos + CHUNK) });
            await new Promise(r => setTimeout(r, 10));
          }
          this._post({ type: 'streamDone' });
          this._history.push({ role: 'assistant', content: response });
          return;
        }

        // Show tool execution in UI
        const thought = stripToolCalls(response);
        this._post({ type: 'toolExec', name: toolCall.name, args: toolCall.args, thought });

        let toolResult;
        try {
          toolResult = await this._executeTool(toolCall);
          this._post({ type: 'toolDone', name: toolCall.name, summary: toolResult.summary });
        } catch(err) {
          toolResult = { content: `Error: ${err.message}`, summary: `Error: ${err.message}` };
          this._post({ type: 'toolDone', name: toolCall.name, summary: toolResult.summary, error: true });
        }

        agentMessages.push({ role: 'assistant', content: response });
        agentMessages.push({ role: 'user', content: `<tool_result>\n${toolResult.content}\n</tool_result>` });
      }

      this._post({ type: 'error', text: 'Agent reached the maximum iteration limit.' });
    } catch(err) {
      this._history.pop();
      this._post({ type: 'error', text: err.message });
    }
  }

  // ── Workspace context ───────────────────────────────────────────────────────

  async _buildContext() {
    const parts = [];
    const editor = vscode.window.activeTextEditor;

    if (editor) {
      const doc  = editor.document;
      const sel  = editor.selection;
      const rel  = vscode.workspace.asRelativePath(doc.uri);
      if (!sel.isEmpty) {
        parts.push(`Selected code in ${rel}:\n\`\`\`\n${doc.getText(sel)}\n\`\`\``);
      } else {
        parts.push(`Currently open file: ${rel}`);
      }
    }

    const folders = vscode.workspace.workspaceFolders;
    if (folders && folders.length > 0) {
      try {
        const entries = await vscode.workspace.fs.readDirectory(folders[0].uri);
        const names = entries
          .filter(([n]) => !n.startsWith('.') && n !== 'node_modules' && n !== '__pycache__')
          .map(([n, t]) => t === vscode.FileType.Directory ? `${n}/` : n)
          .slice(0, 40);
        parts.push(`Workspace files: ${names.join(', ')}`);
      } catch(e) {}
    }

    return parts.length > 0 ? `[Workspace context]\n${parts.join('\n')}` : '';
  }

  // ── Tool executor ───────────────────────────────────────────────────────────

  async _executeTool({ name, args }) {
    const folders = vscode.workspace.workspaceFolders;
    if (!folders || folders.length === 0) throw new Error('No workspace folder open');
    const root = folders[0].uri;

    switch (name) {

      case 'read_file': {
        const uri   = vscode.Uri.joinPath(root, args.path);
        const bytes = await vscode.workspace.fs.readFile(uri);
        const text  = Buffer.from(bytes).toString('utf8');
        const lines = text.split('\n').length;
        return {
          content: `File: ${args.path} (${lines} lines)\n\`\`\`\n${text}\n\`\`\``,
          summary: `Read ${args.path} — ${lines} lines`,
        };
      }

      case 'list_files': {
        const dirPath = args.path || '.';
        const dirUri  = dirPath === '.' ? root : vscode.Uri.joinPath(root, dirPath);
        const entries = await vscode.workspace.fs.readDirectory(dirUri);
        const filtered = entries.filter(([n]) =>
          !n.startsWith('.') && n !== 'node_modules' && n !== '__pycache__');
        const listing = filtered
          .map(([n, t]) => t === vscode.FileType.Directory ? `${n}/` : n)
          .join('\n');
        return {
          content: `Contents of ${dirPath}:\n${listing}`,
          summary: `Listed ${filtered.length} items in ${dirPath}`,
        };
      }

      case 'search_code': {
        const query = (args.query || '').toLowerCase();
        const files = await vscode.workspace.findFiles(
          '**/*.{js,ts,py,java,go,rs,cpp,c,cs,rb,php,html,css,json,yaml,yml,md,txt}',
          '{**/node_modules/**,**/.git/**,**/dist/**,**/__pycache__/**}',
          60
        );
        const matches = [];
        for (const fileUri of files) {
          try {
            const bytes   = await vscode.workspace.fs.readFile(fileUri);
            const content = Buffer.from(bytes).toString('utf8');
            if (!content.toLowerCase().includes(query)) continue;
            const rel  = vscode.workspace.asRelativePath(fileUri);
            const hits = content.split('\n')
              .map((line, i) => ({ num: i + 1, line }))
              .filter(({ line }) => line.toLowerCase().includes(query))
              .slice(0, 3)
              .map(({ num, line }) => `  ${num}: ${line.trim()}`);
            matches.push(`${rel}:\n${hits.join('\n')}`);
          } catch(e) {}
        }
        const result = matches.length > 0
          ? `Search results for "${args.query}":\n\n${matches.join('\n\n')}`
          : `No results found for "${args.query}"`;
        return { content: result, summary: `Found in ${matches.length} file(s)` };
      }

      case 'write_file':
      case 'edit_file': {
        const uri = vscode.Uri.joinPath(root, args.path);

        // Read original content (may not exist for new files)
        let originalContent = null;
        try {
          const bytes = await vscode.workspace.fs.readFile(uri);
          originalContent = Buffer.from(bytes).toString('utf8');
        } catch(e) { /* new file — originalContent stays null */ }

        // Compute new content
        let newContent;
        if (name === 'write_file') {
          newContent = args.content;
        } else {
          if (originalContent === null) throw new Error(`File not found: ${args.path}`);
          if (!originalContent.includes(args.old_str)) {
            throw new Error(
              `Could not find the exact text to replace in ${args.path}. ` +
              `Use read_file first and copy the text exactly.`
            );
          }
          newContent = originalContent.replace(args.old_str, args.new_str);
        }

        // Send pending change to UI — user must Accept or Reject
        const changeId = String(++this._changeCounter);
        this._pendingChanges.set(changeId, { uri, path: args.path, newContent, originalContent });

        const diff = this._buildDiff(originalContent || '', newContent);
        this._post({ type: 'pendingChange', id: changeId, path: args.path, diff, isNew: originalContent === null });

        // Block until user decides
        const decision = await this._awaitDecision(changeId);

        return decision === 'accepted'
          ? { content: `${args.path} updated (accepted by user).`, summary: `Wrote ${args.path}` }
          : { content: `Changes to ${args.path} rejected by user. Try a different approach.`, summary: `Rejected ${args.path}` };
      }

      default:
        throw new Error(`Unknown tool: ${name}`);
    }
  }

  // ── Pending change decision flow ────────────────────────────────────────────

  _awaitDecision(id) {
    return new Promise((resolve) => {
      // Auto-reject after 10 minutes if user never responds
      const timer = setTimeout(() => {
        this._pendingChanges.delete(id);
        resolve('rejected');
      }, 600000);
      this[`_resolve_${id}`] = (decision) => { clearTimeout(timer); resolve(decision); };
    });
  }

  async _acceptChange(id) {
    const change = this._pendingChanges.get(id);
    if (!change) return;

    await vscode.workspace.fs.writeFile(change.uri, Buffer.from(change.newContent, 'utf8'));

    // Track original content for revert (only the first edit to each file)
    const alreadyTracked = this._changeHistory.some(c => c.path === change.path);
    if (!alreadyTracked && change.originalContent !== null) {
      this._changeHistory.push({ uri: change.uri, path: change.path, original: change.originalContent });
    }

    this._pendingChanges.delete(id);
    this._post({ type: 'changeDecision', id, accepted: true });
    if (this._changeHistory.length > 0) this._post({ type: 'hasChanges' });

    const resolver = this[`_resolve_${id}`];
    if (resolver) { delete this[`_resolve_${id}`]; resolver('accepted'); }
  }

  _rejectChange(id) {
    this._pendingChanges.delete(id);
    this._post({ type: 'changeDecision', id, accepted: false });
    const resolver = this[`_resolve_${id}`];
    if (resolver) { delete this[`_resolve_${id}`]; resolver('rejected'); }
  }

  async _revertAll() {
    let count = 0;
    for (const { uri, original } of [...this._changeHistory].reverse()) {
      try {
        await vscode.workspace.fs.writeFile(uri, Buffer.from(original, 'utf8'));
        count++;
      } catch(e) {}
    }
    this._changeHistory = [];
    this._pendingChanges.clear();
    vscode.window.showInformationMessage(`Reverted ${count} file(s) to session start.`);
    this._post({ type: 'allReverted' });
  }

  // ── Simple diff builder ─────────────────────────────────────────────────────

  _buildDiff(original, newContent) {
    const oldLines = original.split('\n');
    const newLines = newContent.split('\n');

    // Find first differing line
    let firstDiff = 0;
    while (firstDiff < Math.min(oldLines.length, newLines.length) &&
           oldLines[firstDiff] === newLines[firstDiff]) {
      firstDiff++;
    }

    // Show a window around the first change
    const start = Math.max(0, firstDiff - 1);
    const end   = Math.min(newLines.length, firstDiff + 6);
    const snippet = newLines.slice(start, end).map((text, i) => {
      const lineIdx = start + i;
      const unchanged = lineIdx < oldLines.length && oldLines[lineIdx] === text;
      return { type: unchanged ? 'ctx' : 'add', text };
    });

    // Rough line counts
    const added   = Math.max(0, newLines.length - oldLines.length);
    const removed = Math.max(0, oldLines.length - newLines.length);
    return { added, removed, snippet };
  }

  // ── Existing helpers ────────────────────────────────────────────────────────

  async _test() {
    this._post({ type: 'testResult', status: 'testing', msg: 'Connecting…' });
    try {
      const reply = await callGatewayBlocking([{ role: 'user', content: 'Reply with just the word OK.' }]);
      this._post({ type: 'testResult', status: 'ok', msg: '✅ Connected! Server said: ' + reply.slice(0, 60) });
    } catch(err) {
      this._post({ type: 'testResult', status: 'fail', msg: '❌ ' + err.message });
    }
  }

  async sendFromEditor(prefix, code) {
    await vscode.commands.executeCommand('qwenCoder.chatView.focus');
    const full = prefix + '\n```\n' + code + '\n```';
    this._post({ type: 'injectPrompt', text: full });
    await this._agentChat(full);
  }

  clearHistory() {
    this._history = [];
    this._changeHistory = [];
    this._pendingChanges.clear();
    this._post({ type: 'cleared' });
  }

  _post(msg) { if (this._view) this._view.webview.postMessage(msg); }

  _insert(code) {
    const editor = vscode.window.activeTextEditor;
    if (!editor) { vscode.window.showWarningMessage('No active editor open.'); return; }
    editor.edit(b => {
      const sel = editor.selection;
      sel.isEmpty ? b.insert(sel.active, code) : b.replace(sel, code);
    });
  }
}

function activate(context) {
  const provider = new QwenChatViewProvider(context.extensionUri);

  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider('qwenCoder.chatView', provider, {
      webviewOptions: { retainContextWhenHidden: true }
    })
  );

  const editorCmd = (prefix) => async () => {
    const editor = vscode.window.activeTextEditor;
    if (!editor) { vscode.window.showWarningMessage('Open a file first.'); return; }
    const code = editor.document.getText(editor.selection.isEmpty ? undefined : editor.selection);
    if (!code) { vscode.window.showWarningMessage('Select some code first.'); return; }
    await provider.sendFromEditor(prefix, code);
  };

  context.subscriptions.push(
    vscode.commands.registerCommand('qwenCoder.explainCode',  editorCmd('Explain this code in detail:')),
    vscode.commands.registerCommand('qwenCoder.fixCode',      editorCmd('Find and fix all bugs in this code:')),
    vscode.commands.registerCommand('qwenCoder.generateDocs', editorCmd('Add comprehensive docstrings and comments:')),
    vscode.commands.registerCommand('qwenCoder.refactorCode', editorCmd('Refactor this code for readability and performance:')),
    vscode.commands.registerCommand('qwenCoder.clearChat',    () => provider.clearHistory())
  );
}

function deactivate() {}
module.exports = { activate, deactivate };
