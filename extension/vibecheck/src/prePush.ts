import * as vscode from 'vscode';
import * as fs from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import * as path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const git = promisify(execFile);
const hook = `#!/bin/sh
# VibeCheck optional scan prompt
case "$2" in
  https://github.com/*|https://*@github.com/*|git@github.com:*|ssh://git@github.com/*) ;;
  *) exit 0 ;;
esac
queue="$(git rev-parse --absolute-git-dir)/vibecheck-prompts"
[ -d "$queue" ] || exit 0
request=$(mktemp -d "$queue/push.XXXXXXXX") || exit 0
trap 'rm -rf "$request"' EXIT
# If the editor is closed, leave normal Git behavior intact.
i=0
while [ "$i" -lt 3 ] && [ ! -f "$request/seen" ]; do sleep 1; i=$((i+1)); done
[ -f "$request/seen" ] || exit 0
i=0
while [ "$i" -lt 120 ]; do
  [ -f "$request/allow" ] && exit 0
  [ -f "$request/stop" ] && break
  sleep 1
  i=$((i+1))
done
echo "VibeCheck stopped this push. Push again when ready." >&2
exit 1
`;

const commitHook = hook
	.replace(/case "\$2" in[\s\S]*?esac/, '# Prompt on a local commit.')
	.replace('push.XXXXXXXX', 'commit.XXXXXXXX')
	.replace('this push. Push again', 'this commit. Commit again');

async function addCommitHook(pushFile: string) {
	const file = path.join(path.dirname(pushFile), 'pre-commit');
	try {
		await fs.writeFile(file, commitHook, { mode: 0o755, flag: 'wx' });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== 'EEXIST') { throw error; }
		if (await fs.readFile(file, 'utf8') !== commitHook) {
			void vscode.window.showWarningMessage('VibeCheck found an existing pre-commit hook. The scan prompt is available on push only.');
		}
	}
}

function renderPrompt(panel: vscode.WebviewView, extensionUri: vscode.Uri, operation: string | undefined, enabled: boolean) {
	const media = vscode.Uri.joinPath(extensionUri, 'media');
	const actions = ['vibecheck.prePushScan', 'vibecheck.prePushAllow', 'vibecheck.prePushCancel'];
	const verb = operation === 'commit' ? 'Commit' : 'Push';
	panel.webview.options = { localResourceRoots: [media], enableCommandUris: [...actions, 'vibecheck.scan', 'vibecheck.enablePrePush'] };
	const fontUri = panel.webview.asWebviewUri(vscode.Uri.joinPath(media, 'fonts', 'Silkscreen-Regular.ttf'));
	const nonce = randomUUID();
	panel.webview.html = `<!doctype html><html lang="en"><head>
	<meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1">
	<meta http-equiv="Content-Security-Policy" content="default-src 'none'; font-src ${panel.webview.cspSource}; style-src-elem 'nonce-${nonce}'">
	<style nonce="${nonce}">
	@font-face{font-family:Silkscreen;src:url('${fontUri}') format('truetype')}
	body{margin:0;padding:5px 8px;background:var(--vscode-sideBar-background);color:var(--vscode-sideBar-foreground,var(--vscode-foreground))}
	main{width:min(100%,224px);margin-inline:auto}
	h2{text-align:center;margin:0 0 6px;font:600 12px var(--vscode-font-family)}
	nav{display:grid;grid-template-columns:minmax(0,1fr);grid-auto-rows:1fr;gap:6px}
	nav a{box-sizing:border-box;display:grid;place-items:center;min-height:28px;padding:5px 8px 6px;text-align:center;overflow-wrap:anywhere;text-decoration:none;font:12px/1.2 Silkscreen,monospace;
		background:#277a56;color:#fff3de;border:1px solid #291009;
		box-shadow:inset 1px 1px #6fc28a,inset -1px -3px #1b5a3f;text-shadow:1px 1px #1b5a3f;
		clip-path:polygon(2px 0,calc(100% - 2px) 0,calc(100% - 2px) 2px,100% 2px,100% calc(100% - 2px),calc(100% - 2px) calc(100% - 2px),calc(100% - 2px) 100%,2px 100%,2px calc(100% - 2px),0 calc(100% - 2px),0 2px,2px 2px)}
	body.vscode-dark nav a{background:#3e8e5e;border-color:#0b1026}
	nav a:hover{filter:brightness(1.12);color:white}
	nav a:focus-visible{outline:2px solid var(--vscode-focusBorder);outline-offset:-3px}
	</style></head><body><main>
	${operation ? `<h2>Scan before ${operation === 'commit' ? 'committing' : 'pushing'}?</h2>
	<nav aria-label="Scan options"><a href="command:${actions[0]}">Scan first</a>
	<a href="command:${actions[1]}">${verb} without scanning</a>
	<a href="command:${actions[2]}">Cancel</a></nav>` : `<nav><a href="command:vibecheck.scan">Scan workspace</a>${enabled ? '' : '<a href="command:vibecheck.enablePrePush">Enable prompt</a>'}</nav>`}
	</main></body></html>`;
}

export function registerPrePush(context: vscode.ExtensionContext) {
	const folder = vscode.workspace.workspaceFolders?.[0];
	if (!folder || folder.uri.scheme !== 'file' || !vscode.workspace.isTrusted) { return; }
	const cwd = folder.uri.fsPath;
	async function locations() {
		const { stdout } = await git('git', ['rev-parse', '--absolute-git-dir'], { cwd });
		const dir = stdout.trim();
		const hooks = await git('git', ['rev-parse', '--path-format=absolute', '--git-path', 'hooks/pre-push'], { cwd });
		return { file: hooks.stdout.trim(), queue: path.join(dir, 'vibecheck-prompts') };
	}
	let timer: NodeJS.Timeout | undefined;
	let disposed = false;
	const active = new Set<string>();
	let pending: string | undefined;
	let view: vscode.WebviewView | undefined;
	function refresh() {
		if (view) { renderPrompt(view, context.extensionUri, pending && path.basename(pending).split('.')[0], Boolean(timer)); }
	}
	context.subscriptions.push(vscode.window.registerWebviewViewProvider('vibecheck.prePush', {
		resolveWebviewView(resolved) {
			view = resolved;
			resolved.onDidDispose(() => { if (view === resolved) { view = undefined; } });
			refresh();
		}
	}));
	for (const [command, choice] of [
		['vibecheck.prePushScan', 'scan'], ['vibecheck.prePushAllow', 'allow'], ['vibecheck.prePushCancel', 'stop']
	]) {
		context.subscriptions.push(vscode.commands.registerCommand(command, async () => {
			const request = pending;
			if (!request) { return; }
			pending = undefined;
			refresh();
			try {
				await fs.writeFile(path.join(request, choice === 'allow' ? 'allow' : 'stop'), '');
			} catch {
				void vscode.window.showInformationMessage('This Git operation has expired. Try again.');
				return;
			}
			if (choice === 'scan') {
				await vscode.commands.executeCommand('vibecheck.sidebar.focus');
				await vscode.commands.executeCommand('vibecheck.scan');
			}
		}));
	}
	async function prompt(request: string) {
		try {
			await fs.writeFile(path.join(request, 'seen'), '', { flag: 'wx' });
		} catch { return; } // Another window may already be handling this push.
		if (pending) {
			await fs.writeFile(path.join(request, 'stop'), '');
			return;
		}
		pending = request;
		refresh();
		await vscode.commands.executeCommand('vibecheck.prePush.focus');
		if (!context.workspaceState.get('vibecheck.promptRaised') && view?.visible) {
			const commands = await vscode.commands.getCommands();
			if (commands.includes('views.moveViewUp')) {
				await vscode.commands.executeCommand('views.moveViewUp');
				await vscode.commands.executeCommand('views.moveViewUp');
				await context.workspaceState.update('vibecheck.promptRaised', true);
			}
		}
	}
	function listen(queue: string) {
		if (timer || disposed) { return; }
		void vscode.commands.executeCommand('setContext', 'vibecheck.pushPromptEnabled', true);
		timer = setInterval(async () => {
			const entries = await fs.readdir(queue, { withFileTypes: true }).catch(() => []);
			if (pending && !entries.some(entry => entry.name === path.basename(pending!))) {
				pending = undefined;
				refresh();
			}
			for (const request of active) {
				if (!entries.some(entry => entry.name === path.basename(request))) { active.delete(request); }
			}
			for (const entry of entries) {
				if (!entry.isDirectory() || !/^(push|commit)\.[a-zA-Z0-9]+$/.test(entry.name)) { continue; }
				const request = path.join(queue, entry.name);
				if (active.has(request)) { continue; }
				active.add(request);
				void prompt(request).catch(() => {});
			}
		}, 500);
		refresh();
	}
	context.subscriptions.push({ dispose() { disposed = true; clearInterval(timer); } });
	async function startPrompt(file: string, queue: string) {
		await fs.mkdir(queue, { recursive: true });
		listen(queue);
		await addCommitHook(file);
	}
	void locations().then(async ({ file, queue }) => {
		if ((await fs.readFile(file, 'utf8')) === hook) {
			await startPrompt(file, queue);
		}
	}).catch(() => {});
	context.subscriptions.push(vscode.commands.registerCommand('vibecheck.enablePrePush', async () => {
		try {
			const { file, queue } = await locations();
			const configured = await git('git', ['config', '--get', 'core.hooksPath'], { cwd }).then(() => true, error => {
				if (error.code === 1) { return false; }
				throw error;
			});
			if (configured) { throw new Error('This repository uses a custom hooks directory.'); }
			await fs.mkdir(path.dirname(file), { recursive: true });
			await fs.writeFile(file, hook, { mode: 0o755, flag: 'wx' }).catch(async error => {
				if (error.code !== 'EEXIST') { throw error; }
				if ((await fs.readFile(file, 'utf8')) !== hook) { throw new Error('This repository already has a pre-push hook.'); }
			});
			await startPrompt(file, queue);
			void vscode.window.showInformationMessage('VibeCheck will offer to scan before GitHub pushes while this workspace is open.');
		} catch (error) {
			void vscode.window.showErrorMessage('Could not enable the VibeCheck push prompt: ' + String(error));
		}
	}));
}
