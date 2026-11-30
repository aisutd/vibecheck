// Watches the workspace's Git repositories and, after the user pushes, asks whether to run a VibeCheck scan.

import * as vscode from 'vscode';
import * as path from 'node:path';
import { isPush, type BranchSnapshot } from './pushDetection';

// The small part of VS Code's built-in Git extension API that this file uses.
// (VS Code recommends copying the types you need rather than depending on the extension's package.)
interface GitExtension {
	readonly enabled: boolean;
	readonly onDidChangeEnablement: vscode.Event<boolean>;
	getAPI(version: 1): GitAPI;
}

interface GitAPI {
	readonly repositories: GitRepository[];
	readonly onDidOpenRepository: vscode.Event<GitRepository>;
	readonly onDidCloseRepository: vscode.Event<GitRepository>;
}

interface GitRepository {
	readonly rootUri: vscode.Uri;
	readonly state: {
		readonly HEAD: GitBranch | undefined;
		readonly onDidChange: vscode.Event<void>;
	};
}

interface GitBranch {
	readonly name?: string;
	readonly commit?: string;
	readonly upstream?: { readonly remote: string; readonly name: string };
	readonly ahead?: number;
}

const SETTING_SECTION = 'vibecheck';
const SETTING_NAME = 'promptScanOnPush';

const SCAN_NOW = 'Scan now';
const NOT_NOW = 'Not now';
const DONT_ASK = "Don't ask again";

export interface PushWatcherOptions {
	// Starts a scan, exactly like the sidebar's Run scan button.
	scan: () => void;
	// Whether a scan is already running, so we don't offer a second one.
	isScanning: () => boolean;
}

// Starts watching for pushes. Everything it registers is cleaned up with the extension.
export async function watchPushes(context: vscode.ExtensionContext, options: PushWatcherOptions): Promise<void> {
	const extension = vscode.extensions.getExtension<GitExtension>('vscode.git');
	if (!extension) {
		return; // Git support is not available in this VS Code.
	}

	const gitExtension = extension.isActive ? extension.exports : await extension.activate();

	if (gitExtension.enabled) {
		startWatching(context, gitExtension.getAPI(1), options);
		return;
	}

	// Git is turned off (git.enabled = false); start once it is turned on.
	const enablement = gitExtension.onDidChangeEnablement((enabled) => {
		if (enabled) {
			enablement.dispose();
			startWatching(context, gitExtension.getAPI(1), options);
		}
	});
	context.subscriptions.push(enablement);
}

function startWatching(context: vscode.ExtensionContext, git: GitAPI, options: PushWatcherOptions): void {
	const watchers = new Map<string, vscode.Disposable>();

	const watch = (repository: GitRepository) => {
		const key = repository.rootUri.toString();
		if (watchers.has(key)) {
			return;
		}

		let previous = snapshot(repository.state.HEAD);
		// The last commit we asked about, so one push never produces two prompts.
		let lastPromptedCommit: string | undefined;

		const listener = repository.state.onDidChange(() => {
			const next = snapshot(repository.state.HEAD);
			const pushed = isPush(previous, next);
			previous = next;

			if (!pushed || next.commit === lastPromptedCommit) {
				return;
			}
			lastPromptedCommit = next.commit;
			void offerScan(repository, next, options);
		});

		watchers.set(key, listener);
	};

	git.repositories.forEach(watch);

	context.subscriptions.push(
		git.onDidOpenRepository(watch),
		git.onDidCloseRepository((repository) => {
			const key = repository.rootUri.toString();
			watchers.get(key)?.dispose();
			watchers.delete(key);
		}),
		{ dispose: () => watchers.forEach((watcher) => watcher.dispose()) }
	);
}

function snapshot(head: GitBranch | undefined): BranchSnapshot {
	return {
		branch: head?.name,
		commit: head?.commit,
		upstream: head?.upstream ? `${head.upstream.remote}/${head.upstream.name}` : undefined,
		ahead: head?.ahead,
	};
}

async function offerScan(repository: GitRepository, pushed: BranchSnapshot, options: PushWatcherOptions): Promise<void> {
	if (!vscode.workspace.getConfiguration(SETTING_SECTION).get<boolean>(SETTING_NAME, true)) {
		return;
	}
	if (options.isScanning()) {
		return;
	}

	// The scan always runs on the first workspace folder; only ask about the repository that folder belongs to.
	const scanFolder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
	if (!scanFolder || !isInside(scanFolder, repository.rootUri.fsPath)) {
		return;
	}

	const choice = await vscode.window.showInformationMessage(
		`VibeCheck: You pushed ${pushed.branch} to ${pushed.upstream}. Scan for security issues now?`,
		SCAN_NOW,
		NOT_NOW,
		DONT_ASK
	);

	if (choice === SCAN_NOW) {
		// Show the sidebar so the progress and results are visible, then scan as Run scan does.
		await vscode.commands.executeCommand('vibecheck.sidebar.focus');
		options.scan();
	} else if (choice === DONT_ASK) {
		await vscode.workspace
			.getConfiguration(SETTING_SECTION)
			.update(SETTING_NAME, false, vscode.ConfigurationTarget.Global);
		vscode.window.showInformationMessage(
			'VibeCheck will no longer ask to scan after a push. You can turn this back on in Settings (VibeCheck: Prompt Scan On Push).'
		);
	}
}

// True if `folder` is `root` or somewhere inside it.
function isInside(folder: string, root: string): boolean {
	const relative = path.relative(root, folder);
	return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}
