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

// Non-streaming call used only for the connection test
function callGateway(messages) {
  return new Promise(function(resolve, reject) {
    const cfg  = getConfig();
    const body = JSON.stringify({ model: cfg.model, messages: messages, stream: false });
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
          try { msg += ': ' + (JSON.parse(data).detail || data.slice(0,150)); }
          catch(e) { msg += ': ' + data.slice(0,150); }
          done(reject, new Error(msg));
        }
      });
    });

    req.on('error', e => done(reject, new Error('Cannot connect to ' + cfg.serverUrl + ' — ' + e.message)));
    req.setTimeout(30000, () => { req.destroy(); done(reject, new Error('Test timed out after 30s')); });
    req.write(body);
    req.end();
  });
}

// Streaming call — invokes onChunk(text) per SSE delta, onDone() at end, onError(err) on failure
function callGatewayStream(messages, onChunk, onDone, onError) {
  const cfg  = getConfig();
  const body = JSON.stringify({ model: cfg.model, messages: messages, stream: true });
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
        try { msg += ': ' + (JSON.parse(errData).detail || errData.slice(0,150)); }
        catch(e) { msg += ': ' + errData.slice(0,150); }
        onError(new Error(msg));
      });
      return;
    }

    let buf = '';
    res.on('data', (chunk) => {
      buf += chunk.toString();
      const lines = buf.split('\n');
      buf = lines.pop(); // keep incomplete last line in buffer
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
  // 120s timeout — enough for the 14B model to generate long responses
  req.setTimeout(120000, () => { req.destroy(); onError(new Error('Timed out after 120s — model may be overloaded')); });
  req.write(body);
  req.end();
}

class QwenChatViewProvider {
  constructor(extensionUri) {
    this._extensionUri = extensionUri;
    this._view    = null;
    this._history = [];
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
        case 'userMessage':  await this._chat(msg.text); break;
        case 'testConn':     await this._test();         break;
        case 'clearHistory': this._history = [];         break;
        case 'copyCode':
          vscode.env.clipboard.writeText(msg.code);
          vscode.window.showInformationMessage('Code copied!');
          break;
        case 'insertCode': this._insert(msg.code); break;
      }
    });
  }

  async _chat(text) {
    this._history.push({ role: 'user', content: text });
    this._post({ type: 'streamStart' });

    let accumulated = '';

    callGatewayStream(
      this._history,
      (chunk) => {
        accumulated += chunk;
        this._post({ type: 'streamChunk', text: chunk });
      },
      () => {
        // stream done
        this._history.push({ role: 'assistant', content: accumulated });
        this._post({ type: 'streamDone' });
      },
      (err) => {
        this._history.pop();
        this._post({ type: 'error', text: err.message });
      }
    );
  }

  async _test() {
    this._post({ type: 'testResult', status: 'testing', msg: 'Connecting…' });
    try {
      const reply = await callGateway([{ role: 'user', content: 'Reply with just the word OK.' }]);
      this._post({ type: 'testResult', status: 'ok', msg: '✅ Connected! Server said: ' + reply.slice(0,60) });
    } catch(err) {
      this._post({ type: 'testResult', status: 'fail', msg: '❌ ' + err.message });
    }
  }

  async sendFromEditor(prefix, code) {
    await vscode.commands.executeCommand('qwenCoder.chatView.focus');
    const full = prefix + '\n```\n' + code + '\n```';
    this._post({ type: 'injectPrompt', text: full });
    await this._chat(full);
  }

  clearHistory() { this._history = []; this._post({ type: 'cleared' }); }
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
