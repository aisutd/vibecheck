// Imports 'vscode' module that contains VS Code extension API and reference it with the alias vscode in your code below
import * as vscode from 'vscode';
import { execFile } from "child_process";
import { registerFixDiff, showFix, fixedAwaitingSave } from "./fixDiff";

// Importing spawn from node:child_process to run external commands for scanning codebase
import { spawn } from 'node:child_process';
import * as os from 'node:os';
import * as path from 'node:path';
import { loadReports, type ScanSummary } from './reports';
import { writeScanFindings } from './scanFindings';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { ensureReportsFolder } from './reportsFolder';
import { findPython } from './python';
import { checkDynamicScan, type DynamicScanStatus } from './dynamicScanCheck';
import { SCAN_SKIP_DIRS, includePathsFile, mergeOpengrep, mergeTrufflehog, scannableRelativePath } from './scanScope';
import type { LastScan } from './scanFindings';
const latestReportsByWorkspace = new Map<string, string>();

// VS Code calls this method when the VibeCheck extension is activated
export function activate(context: vscode.ExtensionContext) {
	// Outputs to console when extension is activated
	console.log('VibeCheck extension is now active.');

	const provider = new VibeCheckSidebar(context.extensionUri, context.extensionMode);

	context.subscriptions.push(
		vscode.window.registerWebviewViewProvider(VibeCheckSidebar.viewType, provider)
	);

	// Method for scanning codebase using opengrep and trufflehog
	context.subscriptions.push(
		vscode.commands.registerCommand('vibecheck.scan', () => provider.scan())
	);

	// Explorer: scan the clicked file, or every selected file.
	context.subscriptions.push(
		vscode.commands.registerCommand('vibecheck.scanFile', (uri?: vscode.Uri, uris?: vscode.Uri[]) => {
			const active = vscode.window.activeTextEditor?.document.uri;
			const targets = uris?.length ? uris : uri ? [uri] : active ? [active] : [];
			void provider.scanUris(targets);
		}),
		vscode.window.onDidChangeActiveTextEditor(() => provider.postActiveFile())
	);

	// Registering the fix diff provider
	registerFixDiff(context);

	// Dynamic Scan availability: checked on activation and on events that can change it (no polling).
	void provider.refreshDynamicStatus();
	const dockerfileWatcher = vscode.workspace.createFileSystemWatcher('**/Dockerfile');
	const refreshDynamic = () => void provider.refreshDynamicStatus();
	context.subscriptions.push(
		dockerfileWatcher,
		dockerfileWatcher.onDidCreate(refreshDynamic),
		dockerfileWatcher.onDidChange(refreshDynamic),
		dockerfileWatcher.onDidDelete(refreshDynamic),
		vscode.workspace.onDidChangeWorkspaceFolders(refreshDynamic),
		vscode.workspace.onDidGrantWorkspaceTrust(refreshDynamic),
		vscode.workspace.onDidChangeConfiguration(event => {
			if (event.affectsConfiguration('vibecheck.usePrebuiltZap')) {
				refreshDynamic();
			}
		})
	);

	// Saving a file with an accepted fix marks it fixed in the sidebar (no re-scan).
	context.subscriptions.push(
		vscode.workspace.onDidSaveTextDocument(document => {
			if (fixedAwaitingSave.delete(document.uri.fsPath)) {
				provider.markFixed(document.uri);
			}
		})
	);
		context.subscriptions.push(
		vscode.commands.registerCommand('vibecheck.fixCurrentFile', async () => {
			const editor = vscode.window.activeTextEditor;
			if (!editor) {
				vscode.window.showWarningMessage('Open a file first.');
				return;
			}
			await provider.fix(editor.document.uri);
		})
	);
}

// Runs the Gemini fix script on a file and opens the result in a diff view.
async function fixFile(uri: vscode.Uri, extensionPath: string): Promise<void> {
	const doc = await vscode.workspace.openTextDocument(uri);
	const fileName = path.basename(uri.fsPath);

	if (doc.isDirty) {
		vscode.window.showWarningMessage(`Save ${fileName} first, then run VibeCheck.`);
		return;
	}

	// extension lives at <repo>/extension/vibecheck
	const repoRoot = path.join(extensionPath, 'runtime');	const python = findPython(repoRoot);
	const script = path.join(repoRoot, 'dataset', 'gemini', 'fix_and_diff.py');

	// The scan writes its reports into the project folder; pass it so the fix reuses those findings.
	const projectRoot = vscode.workspace.getWorkspaceFolder(uri)?.uri.fsPath;
	const scriptArgs = ['-X', 'utf8', script, uri.fsPath, '--stdout'];
	const reportFolder = projectRoot
	? latestReportsByWorkspace.get(path.resolve(projectRoot))
	: undefined;

	if (reportFolder && projectRoot) {
		scriptArgs.push('--reports-dir', reportFolder, '--workspace-root', projectRoot);
	}

	await vscode.window.withProgress(
		{ location: vscode.ProgressLocation.Notification, title: `VibeCheck: generating and validating a fix for ${fileName}...` },
		() =>
			new Promise<void>((resolve) => {
				execFile(
					python,
						scriptArgs,
					{
						cwd: repoRoot,
						timeout: 780_000, // Gemini plus up to 300 seconds per scanner.
						maxBuffer: 10 * 1024 * 1024,
						env: {
							...process.env,
							PATH: [
								path.join(os.homedir(), '.opengrep', 'cli', 'latest'),
								process.env.PATH ?? ''
							].join(path.delimiter)
						}
					},
					async (error, stdout, stderr) => {
						try {
							if (error) {
								vscode.window.showErrorMessage(
									`VibeCheck failed: ${stderr || error.message}`
								);
							} else {
								await showFix(uri, stdout);
							}
						} catch (error) {
							const message = error instanceof Error
								? error.message
								: String(error);

							vscode.window.showErrorMessage(
								`Could not display the fix: ${message}`
							);
						} finally {
							resolve();
						}
					}
				);
			})
	);
}

// Webview provider that extends from VS Code Webview View Provider
class VibeCheckSidebar implements vscode.WebviewViewProvider {
	
	public static readonly viewType = 'vibecheck.sidebar';

	private view?: vscode.WebviewView;
	private latestSummary?: ScanSummary;

	// True while a scan is running, so a second click can't start an overlapping scan.
	private scanning = false;

	// Files fixed and saved since the last scan (relative paths), left out of the summary.
	private fixedSinceScan = new Set<string>();

	// Fixed files saved while a scan was running; applied when it finishes.
	private fixedWhileScanning: vscode.Uri[] = [];

	// Used to trigger animation when fixing set to true
	private fixing = false;

	// Latest Dynamic Scan availability, and the check in progress (shared by overlapping callers).
	private dynamicStatus?: DynamicScanStatus;
	private dynamicCheck?: Promise<DynamicScanStatus>;

	// True while a Dynamic Scan click is re-checking requirements, so a second click can't start another.
	private dynamicStarting = false;

	// What the last Opengrep/TruffleHog scan covered, for scan-findings.md.
	private lastScan?: LastScan;

	// Constructor for the VibeCheckSidebar class that takes an extensionUri parameter and assigns it to a private member variable
	constructor(
		private readonly extensionUri: vscode.Uri,
		private readonly extensionMode: vscode.ExtensionMode,
	) {}
	// Method that sets up the webview when the sidebar is opened, including HTML content and message listeners for scan and edit commands.
	public resolveWebviewView(webviewView: vscode.WebviewView, context: vscode.WebviewViewResolveContext, token: vscode.CancellationToken) {
		this.view = webviewView;

		// Enabling scripts in the webview to allow for interactivity with buttons in HTML.
		webviewView.webview.options = {
			enableScripts: true,
		};

		// Creating a message listener to handle messages sent from the webview to the extension.
		const listener = webviewView.webview.onDidReceiveMessage((message) => {
			if (message.command === 'scan') {
				this.scan();
			}
			if (message.command === 'dynamicScan') {
				void this.runDynamicScan();
			}
			if (message.command === 'scanCurrentFile') {
				const active = vscode.window.activeTextEditor?.document.uri;
				void this.scanUris(active ? [active] : []);
			}
			if (message.command === 'chooseFiles') {
				void this.chooseFilesToScan();
			}
			// Fix button in the files list.
			if (message.command === 'fix' && typeof message.file === 'string') {
				void this.fixFromSidebar(message.file);
			}

			// Restore the loading state and saved results when the sidebar reopens.
			if (message.command === 'ready') {
				webviewView.webview.postMessage({
					type: 'scanState',
					scanning: this.scanning
				});
				webviewView.webview.postMessage({
					type: 'fixState',
					fixing: this.fixing
				});
				if (this.latestSummary) {
					webviewView.webview.postMessage({
						type: 'scanResults',
						summary: this.latestSummary
					});
				}
				this.postDynamicStatus();
				this.postActiveFile();
			}
		});

		const visibility = webviewView.onDidChangeVisibility(() => {
			if (webviewView.visible) {
				void this.refreshDynamicStatus();
			}
		});
		void this.refreshDynamicStatus();

		webviewView.onDidDispose(() => {
			listener.dispose();
			visibility.dispose();
		});

		// Wordmark logo for webview
		const logoUri = webviewView.webview.asWebviewUri(
			vscode.Uri.joinPath(
				this.extensionUri,
				'media',
				'vibecheck-wordmark.svg'
			)
		);
		
		const webview = webviewView.webview;
		const mediaUri = (...parts: string[]) => webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, 'media', ...parts)).toString();

		// Scene animation for each sidebar state. Files are sprite sheets in media/.
		const sceneFiles: Record<string, string> = {
			sleeping: 'resting.png',   // before scan
			results: 'resting.png',    // results with findings
			cheering: 'resting.png',   // all clear
			digging: 'scan.png',       // scanning
			fixing: 'fix.png'          // fixing a file
		};
		const sceneUris: Record<string, string> = {};
		for (const [state, file] of Object.entries(sceneFiles)) {
			sceneUris[state] = mediaUri(file);
		}

		const silkscreenUri = mediaUri('fonts', 'Silkscreen-Regular.ttf');
		const nonce = Array.from({ length: 32 }, () => Math.floor(Math.random() * 16).toString(16)).join('');

		// HTML content for the webview.
		webviewView.webview.html = `
			<!DOCTYPE html>
			<html lang="en">
				<head>
					<meta charset="UTF-8">
					<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${webview.cspSource}; font-src ${webview.cspSource}; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';">
					<meta name="viewport" content="width=device-width, initial-scale=1.0">
					<title>VibeCheck</title>

					<!-- Adding CSS styles for the webview -->
					<style>
						@font-face {
							font-family: 'VC Silkscreen';
							src: url('${silkscreenUri}') format('truetype');
						}

						body {
							--vc-bg: #8FD3F4;
							--vc-fg: #291009;
							--vc-muted: #603218;

							--vc-green: #47AC73;
							--vc-green-dark: #277A56;
							--vc-red: #E75B49;
							--vc-wood: #D56B20;
							--vc-wood-light: #FCB55A;
							--vc-wood-shadow: #963B1F;
							--vc-wood-deep: #603218;
							--vc-grass-1: #B7C93D;
							--vc-grass-2: #8EAC28;
							--vc-grass-3: #749124;
							--vc-grass-dark: #3F5B11;
							--vc-cream: #F4D5AC;
							--vc-ink: #1E1C21;
							--vc-teal: #3AAF7A;

							--vc-outline: #291009;
							--vc-panel: #FFF3DE;
							--vc-panel-hi: color-mix(in srgb, #FFFFFF 60%, transparent);
							--vc-panel-shadow: color-mix(in srgb, #291009 30%, transparent);
							--vc-panel-text: #291009;
							--vc-panel-muted: #603218;
							--vc-card: #F4D5AC;
							--vc-card-hover: color-mix(in srgb, #F4D5AC 70%, #FFFFFF);
							--vc-bar-bg: #FFF3DE;
							--vc-row-line: color-mix(in srgb, #291009 15%, transparent);
							--vc-link: #277A56;
							--vc-focus: #277A56;
							--vc-clean-text: #277A56;
							--vc-number: #963B1F;
							--vc-number-shadow: #FCB55A;
							--vc-seg-empty: color-mix(in srgb, #3F5B11 22%, transparent);

							--vc-mono: var(--vscode-editor-font-family, monospace);
							--vc-pixel: 'VC Silkscreen', var(--vc-mono);

							--px: 1px;
							--bpx: calc(2 * var(--px));

							margin: 0;
							padding: 0 24px 32px;
							font-family: var(--vscode-font-family);
							font-size: 13px;
							line-height: 1.5;
							color: var(--vc-fg);
							background: transparent;
						}
						/* Sky: one smooth gradient, lighter toward the bottom, fixed behind the content */
						html {
							min-height: 100%;
							background: linear-gradient(to bottom, #8FD3F4 0%, #BDE7FA 50%, #E3F5FD 100%) fixed;
						}

						/* One art pixel = the chipmunk scene's whole-number scale (1x below 688px) */
						@media (min-width: 688px) {
							body {--px: 2px;}
						}
						@media (min-width: 1008px) {
							body {--px: 3px;}
						}

						p {
							margin: 0;
						}
						ul {
							margin: 0;
							padding: 0;
							list-style: none;
						}
						[hidden] {
							display: none !important;
						}
						.visually-hidden {
							position: absolute;
							width: 1px;
							height: 1px;
							overflow: hidden;
							clip: rect(0 0 0 0);
							white-space: nowrap;
						}

						/* Pixel clouds in the sky area only (2 art pixels per scene pixel, like the sign) */
						.sky-clouds {
							position: absolute;
							top: 0;
							left: 0;
							right: 0;
							height: 240px;
							overflow: hidden;
							pointer-events: none;
						}
						.cloud {
							position: absolute;
							width: calc(var(--w) * var(--bpx));
							height: calc(var(--h) * var(--bpx));
							animation: cloud-drift 90s steps(12) infinite alternate;
						}
						.cloud-a {
							top: 10px;
							left: 3%;
						}
						.cloud-b {
							top: 50px;
							left: 8%;
							animation-duration: 120s;
							animation-delay: -60s;
						}
						.cloud-c {
							top: 6px;
							left: 74%;
							animation-duration: 150s;
							animation-delay: -40s;
						}
						@keyframes cloud-drift {
							from {transform: translateX(0);}
							to {transform: translateX(calc(12 * var(--bpx)));}
						}
						@media (prefers-reduced-motion: reduce) {
							.cloud {animation: none;}
						}

						/* Header: pixel-art title sign at 2 art pixels per scene pixel, never wider than the scene */
						.header {
							position: relative;
							padding-top: 24px;
						}
						.title {
							margin: 0;
							line-height: 0;
							text-align: center;
						}
						.title-sign {
							width: calc(180 * var(--px));
							max-width: 100%;
							height: auto;
						}

						/* Scene slot: keeps the full scene's space so nothing jumps when the bar pins */
						.scene-slot {
							position: relative;
							z-index: 1;
							container-type: inline-size;
							margin: 24px -24px 0;
						}
						.scene-space,
						.scene-dock,
						.fireflies {
							--vc-scene-w: calc(100cqw - 48px);
						}
						.scene-space {
							width: var(--vc-scene-w);
							aspect-ratio: 320 / 144;
							margin: 0 auto 8px;
						}
						.scene-dock {
							position: absolute;
							top: 0;
							left: 0;
							right: 0;
						}
						.dock-frame {
							display: flex;
							align-items: center;
							justify-content: center;
							gap: 8px;
							margin: 0 24px;
						}
						.scene {
							position: relative;
							flex: none;
							width: var(--vc-scene-w);
							aspect-ratio: 320 / 144;
							transition: width 150ms ease-out;
							background-image: url('${sceneUris.sleeping}');
							background-size: 500% 100%;
							background-repeat: no-repeat;
							image-rendering: pixelated;
							animation: resting-frames 0.5s step-end infinite;
						}
						@keyframes resting-frames {
							0%   { background-position: 0% 0; }
							20%  { background-position: 25% 0; }
							40%  { background-position: 50% 0; }
							60%  { background-position: 75% 0; }
							80%  { background-position: 100% 0; }
							100% { background-position: 100% 0; }
						}
						@container (min-width: 368px) {
							.scene-space, .scene-dock, .fireflies {--vc-scene-w: 320px;}
						}
						@container (min-width: 688px) {
							.scene-space, .scene-dock, .fireflies {--vc-scene-w: 640px;}
						}
						@container (min-width: 1008px) {
							.scene-space, .scene-dock, .fireflies {--vc-scene-w: 960px;}
						}
						.dock-status {
							display: none;
							min-width: 0;
							overflow: hidden;
							text-overflow: ellipsis;
							white-space: nowrap;
							font-size: 12px;
							color: var(--vc-panel-text);
						}

						/* Compact bar: pinned to the top on a solid background, above all content */
						.scene-dock.compact {
							position: fixed;
							z-index: 10;
							padding: 8px 0;
							background-color: var(--vc-bg);
						}
						.scene-dock.compact .dock-frame {
							justify-content: space-between;
							padding: 4px 12px;
							border: var(--px) solid var(--vc-outline);
							background: var(--vc-panel);
							box-shadow:
								inset var(--px) var(--px) 0 var(--vc-panel-hi),
								var(--px) var(--px) 0 var(--vc-panel-shadow);
						}
						.scene-dock.compact .scene {
							width: calc(320px / 3);
							transition: none;
						}
						@container (min-width: 380px) {
							.scene-dock.compact .scene {width: 160px;}
						}
						.scene-dock.compact .dock-status {
							display: block;
						}
						#scene-sentinel {
							height: 1px;
							margin-top: -1px;
						}
						@media (prefers-reduced-motion: reduce) {
							.scene {animation: none; transition: none;}
						}
						.scene-placeholder {
							position: absolute;
							inset: 0;
							display: flex;
							align-items: center;
							justify-content: center;
							border: 1px dashed var(--vc-wood);
							font-size: 11px;
							color: var(--vc-muted);
						}

						main {
							margin-top: 16px;
						}

						.intro {
							text-align: center;
							color: var(--vc-muted);
						}

						/* Pixel buttons: stepped corners, 1 art pixel outline, inner light edge, bottom/right shade */
						.pixel-button {
							--vc-face: #277A56;
							--vc-step: var(--px);
							border: var(--px) solid var(--vc-ink);
							border-radius: 0;
							background: var(--vc-face);
							box-shadow:
								inset calc(-1 * var(--px)) calc(-1 * var(--px)) 0 #1B5A3F,
								inset 0 0 0 var(--px) #47AC73;
							clip-path: polygon(
								var(--vc-step) 0, calc(100% - var(--vc-step)) 0,
								calc(100% - var(--vc-step)) var(--vc-step), 100% var(--vc-step),
								100% calc(100% - var(--vc-step)), calc(100% - var(--vc-step)) calc(100% - var(--vc-step)),
								calc(100% - var(--vc-step)) 100%, var(--vc-step) 100%,
								var(--vc-step) calc(100% - var(--vc-step)), 0 calc(100% - var(--vc-step)),
								0 var(--vc-step), var(--vc-step) var(--vc-step));
							color: var(--vc-cream);
							font-family: var(--vc-pixel);
							font-weight: 400;
							line-height: 1;
							-webkit-font-smoothing: none;
							cursor: pointer;
						}
						.pixel-button:hover:not(:disabled):not(.is-unavailable) {
							--vc-face: #2F8A62;
						}
						.pixel-button:active:not(:disabled):not(.is-unavailable) {
							transform: translateY(var(--px));
						}
						.pixel-button:focus-visible {
							outline: 1px solid var(--vc-focus);
							outline-offset: 2px;
						}
						.pixel-button:disabled {
							opacity: 0.4;
							cursor: default;
						}
						.pixel-button.is-fixing:disabled,
						.run-button.is-scanning:disabled {
							--vc-face: #1B5A3F;
							opacity: 1;
							box-shadow: none;
							cursor: progress;
						}

						/* Scan buttons: stacked full width; side by side once both labels fit at full size */
						.actions-wrap {
							container: actions / inline-size;
							margin-top: 24px;
						}
						.actions {
							display: grid;
							grid-template-columns: 1fr;
							gap: 12px;
						}
						@container actions (min-width: 332px) {
							.actions {grid-template-columns: 1fr 1fr;}
						}
						@container actions (min-width: 640px) and (max-width: 651px) {
							body.vscode-dark .actions {grid-template-columns: 1fr;}
						}
						@container actions (min-width: 960px) and (max-width: 971px) {
							body.vscode-dark .actions {grid-template-columns: 1fr;}
						}
						.run-wrap {
							position: relative;
							display: block;
							min-width: 0;
							margin: 0;
						}
						.run-button,
						.fix-button {
							letter-spacing: 0;
							white-space: nowrap;
							text-shadow: calc(1em / 8) calc(1em / 8) 0 #1B5A3F;
						}
						.run-wrap:has(.run-button:focus-visible),
						#files-list li:has(.fix-button:focus-visible) {
							outline: 1px solid var(--vc-focus);
							outline-offset: 2px;
						}
						.run-button {
							display: block;
							width: 100%;
							height: 40px;
							font-size: 16px;
						}
						/* FIX: same look as RUN SCAN, sized for the file cards */
						.fix-button {
							width: calc(22 * var(--bpx));
							height: calc(13 * var(--bpx));
							padding: 0 calc(2 * var(--bpx)) calc(2 * var(--bpx));
							box-shadow:
								inset 0 calc(-2 * var(--bpx)) 0 #1B5A3F,
								inset 0 0 0 var(--px) #47AC73;
							font-size: calc(8 * var(--bpx));
							justify-self: end;
						}
						.fix-button.is-fixing:disabled {
							padding-bottom: 0;
						}
						/* Fixing: three cream pixel dots light up one after another */
						.fix-dots {
							display: flex;
							justify-content: center;
							gap: calc(2 * var(--bpx));
						}
						.fix-dots i {
							width: calc(2 * var(--bpx));
							height: calc(2 * var(--bpx));
							background: currentColor;
							box-shadow: var(--bpx) var(--bpx) 0 #1B5A3F;
							opacity: 0.35;
							animation: fix-dot 1.2s steps(1) infinite;
						}
						.fix-dots i:nth-child(2) {
							animation-delay: 0.4s;
						}
						.fix-dots i:nth-child(3) {
							animation-delay: 0.8s;
						}
						@keyframes fix-dot {
							0% {opacity: 1; transform: translateY(calc(-1 * var(--bpx)));}
							33.333% {opacity: 0.35; transform: none;}
						}
						@media (prefers-reduced-motion: reduce) {
							.fix-dots i {animation: none; opacity: 1;}
						}

						/* The card of the file being fixed: slow pulsing border */
						#files-list li:has(.fix-button.is-fixing) {
							--pulse: #3AAF7A;
							outline: var(--bpx) solid var(--pulse);
							outline-offset: calc(-1 * var(--bpx));
							animation: card-pulse 1.6s ease-in-out infinite alternate;
						}
						body.vscode-dark #files-list li:has(.fix-button.is-fixing) {
							--pulse: #8FD3F4;
						}
						@keyframes card-pulse {
							from {outline-color: var(--pulse);}
							to {outline-color: color-mix(in srgb, var(--pulse) 25%, transparent);}
						}
						@media (prefers-reduced-motion: reduce) {
							#files-list li:has(.fix-button.is-fixing) {animation: none;}
						}

						/* Segment bars: 1 art pixel frame, chunky segments */
						.health-bar {
							display: grid;
							grid-template-columns: repeat(var(--vc-segs, 20), 1fr);
							grid-auto-rows: 8px;
							gap: var(--px);
							padding: var(--px);
							border: var(--px) solid var(--vc-ink);
							background: var(--vc-bar-bg);
						}
						.seg {
							background: var(--vc-seg-empty);
						}
						.seg.on {
							background: currentColor;
							box-shadow:
								inset 0 var(--px) 0 var(--vc-seg-top, color-mix(in srgb, currentColor 60%, #fff)),
								inset 0 calc(-1 * var(--px)) 0 var(--vc-seg-bottom, color-mix(in srgb, currentColor 70%, #000));
						}

						/* Scanning */
						#scan-loading {
							margin-top: 16px;
						}
						#scan-track {
							--vc-seg-bottom: var(--vc-grass-3);
							margin-top: 8px;
							color: var(--vc-grass-1);
						}
						.scan-meta {
							display: flex;
							justify-content: space-between;
							margin-top: 8px;
							font-size: 12px;
							color: var(--vc-muted);
						}

						/* Panels with tab labels */
						#scan-results {
							margin-top: 28px;
						}
						.panel {
							position: relative;
							padding: 28px 16px 16px;
							border: var(--px) solid var(--vc-outline);
							background: var(--vc-panel);
							box-shadow:
								inset var(--px) var(--px) 0 var(--vc-panel-hi),
								var(--px) var(--px) 0 var(--vc-panel-shadow);
							color: var(--vc-panel-text);
						}
						.panel + .panel {
							margin-top: 28px;
						}
						.panel-title {
							position: absolute;
							top: -12px;
							left: 8px;
							margin: 0;
							padding: 3px 6px 3px 7px;
							border: var(--px) solid var(--vc-outline);
							background: var(--vc-cream);
							font-family: var(--vc-pixel);
							font-size: 16px;
							font-weight: 400;
							line-height: 16px;
							text-transform: uppercase;
							color: var(--vc-outline);
							-webkit-font-smoothing: none;
						}

						/* Summary */
						#findings-total {
							display: flex;
							align-items: baseline;
							gap: 8px;
						}
						.findings-number {
							font-family: var(--vc-pixel);
							font-size: 32px;
							font-weight: 400;
							line-height: 1;
							color: var(--vc-number);
							text-shadow: 2px 2px 0 var(--vc-number-shadow);
							-webkit-font-smoothing: none;
						}
						.findings-number.clean {
							color: var(--vc-clean-text);
						}
						.fixed-note {
							margin-top: 8px;
							font-size: 12px;
							color: var(--vc-panel-muted);
						}
						.all-clear {
							margin-top: 8px;
						}
						.bar-label {
							margin: 16px 0 8px;
							font-size: 12px;
							color: var(--vc-panel-muted);
						}

						/* Count badges */
						.badge {
							display: inline-flex;
							align-items: center;
							justify-content: center;
							box-sizing: border-box;
							height: calc(13 * var(--bpx));
							min-width: 16px;
							padding: 0 4px;
							border: var(--px) solid var(--vc-ink);
							background: currentColor;
							font-size: 11px;
							font-weight: 700;
							line-height: 14px;
							text-align: center;
						}
						.badge-text {
							color: var(--vc-ink);
						}

						/* Files: each row is a small card */
						#files-list li {
							display: grid;
							grid-template-columns: minmax(0, 1fr) auto auto;
							align-items: center;
							column-gap: 8px;
							padding: 8px;
							border: var(--px) solid var(--vc-outline);
							background: var(--vc-card);
						}
						#files-list li + li {
							margin-top: 10px;
						}
						#files-list li:hover {
							background: var(--vc-card-hover);
						}
						.file-text {
							display: flex;
							flex-direction: column;
							min-width: 0;
						}
						.file-name,
						.file-path {
							overflow: hidden;
							text-overflow: ellipsis;
							white-space: nowrap;
						}
						.file-name {
							line-height: 16px;
						}
						.file-path {
							font-size: 11px;
							line-height: 14px;
							color: var(--vc-panel-muted);
						}

						/* Issue types */
						#findings-list li {
							display: grid;
							grid-template-columns: 10px minmax(0, 1fr) auto;
							align-items: center;
							column-gap: 8px;
							min-height: 32px;
						}
						#findings-list li + li {
							border-top: 1px solid var(--vc-row-line);
						}
						.type-marker {
							width: 8px;
							height: 8px;
							border: var(--px) solid var(--vc-ink);
							background: currentColor;
						}
						.type-name {
							overflow: hidden;
							text-overflow: ellipsis;
							white-space: nowrap;
						}
						.types-toggle {
							margin-top: 12px;
							padding: 0;
							border: 0;
							background: none;
							font-family: var(--vc-pixel);
							font-size: 16px;
							line-height: 1;
							text-transform: uppercase;
							color: var(--vc-link);
							cursor: pointer;
							-webkit-font-smoothing: none;
						}
						.types-toggle:hover {
							text-decoration: underline;
						}
						.types-toggle:focus-visible {
							outline: 1px solid var(--vc-focus);
							outline-offset: 2px;
						}

						/* Night sky art: only shown in dark themes */
						.night-sky,
						.sign-lantern,
						.sign-underglow,
						.fireflies {
							display: none;
						}

						/* Sky fixed to the window: one smooth gradient */
						.night-sky {
							position: fixed;
							inset: 0;
							z-index: -1;
							overflow: hidden;
							background: linear-gradient(to bottom, #0B1026 0%, #1A2650 50%, #2E4580 100%);
						}

						.star {
							position: absolute;
							left: round(down, var(--x), var(--bpx));
							top: round(down, var(--y), var(--bpx));
							width: var(--bpx);
							height: var(--bpx);
							background: #BFE3FF;
						}
						.star.dim {
							background: #6F8FC0;
						}
						.twinkle {
							animation: twinkle 7s steps(1) infinite;
						}
						@keyframes twinkle {
							0% {opacity: 1;}
							40% {opacity: 0.35;}
							55% {opacity: 1;}
							80% {opacity: 0.6;}
						}

						/* Sparkles are placed by the script in empty sky; each lives once */
						.sparkle {
							position: absolute;
							width: calc(5 * var(--bpx));
							height: calc(5 * var(--bpx));
							opacity: 0;
							animation: sparkle-life 3.6s ease-in-out forwards;
						}
						.sparkle.static {
							opacity: 1;
							animation: none;
						}
						.sparkle.leaving {
							animation: sparkle-leave 0.3s ease-out forwards;
						}
						@keyframes sparkle-life {
							0% {opacity: 0;}
							25% {opacity: 1;}
							40% {opacity: 0.45;}
							55% {opacity: 1;}
							100% {opacity: 0;}
						}
						@keyframes sparkle-leave {
							to {opacity: 0;}
						}

						.moon {
							position: absolute;
							top: 8px;
							right: 8px;
							width: calc(var(--w) * var(--bpx));
							height: calc(var(--h) * var(--bpx));
						}
						.moon.covered {
							opacity: 0;
						}
						/* Narrow sidebars: half-size moon so it stays beside the sign */
						@media (max-width: 319px) {
							.moon {
								width: calc(var(--w) * var(--px));
								height: calc(var(--h) * var(--px));
							}
						}
						@media (prefers-reduced-motion: no-preference) {
							.moon {transition: opacity 150ms ease-out;}
						}

						/* Lantern hanging from the sign's bottom-right corner */
						.sign-wrap {
							position: relative;
							display: inline-block;
						}
						.sign-lantern {
							position: absolute;
							left: calc(100% - 12 * var(--bpx) - var(--cx) * var(--bpx));
							top: calc(100% - var(--top) * var(--bpx));
							width: calc(var(--w) * var(--bpx));
							height: calc(var(--h) * var(--bpx));
							pointer-events: none;
						}
						.sign-lantern svg {
							position: absolute;
							inset: 0;
							width: 100%;
							height: 100%;
						}
						.lantern-swing {
							position: absolute;
							inset: 0;
							animation: lantern-sway 6s steps(1) infinite;
						}
						.flicker {
							animation: flicker 2.7s steps(1) infinite;
						}
						.flicker-core {
							animation: flicker-core 1.9s steps(1) infinite;
						}
						@keyframes lantern-sway {
							0% {transform: translateX(0);}
							25% {transform: translateX(var(--bpx));}
							50% {transform: translateX(0);}
							75% {transform: translateX(calc(-1 * var(--bpx)));}
						}
						@keyframes flicker {
							0% {opacity: 1;}
							13% {opacity: 0.86;}
							21% {opacity: 1;}
							47% {opacity: 0.9;}
							52% {opacity: 0.78;}
							60% {opacity: 1;}
							83% {opacity: 0.92;}
						}
						@keyframes flicker-core {
							0% {opacity: 1;}
							31% {opacity: 0.8;}
							38% {opacity: 1;}
							71% {opacity: 0.88;}
						}

						/* Warm light on the sign's underside, strongest under the lantern */
						.sign-underglow {
							position: absolute;
							inset: 0;
							overflow: hidden;
							pointer-events: none;
							mix-blend-mode: screen;
						}
						.sign-underglow i {
							position: absolute;
							bottom: var(--bpx);
							height: calc(3 * var(--bpx));
							background: color-mix(in srgb, #FFD86B 14%, transparent);
							animation: flicker 2.7s steps(1) infinite;
						}
						.sign-underglow i:nth-child(1) {
							right: calc(12 * var(--bpx) - 18 * var(--bpx));
							width: calc(36 * var(--bpx));
						}
						.sign-underglow i:nth-child(2) {
							right: calc(12 * var(--bpx) - 12 * var(--bpx));
							width: calc(24 * var(--bpx));
						}
						.sign-underglow i:nth-child(3) {
							right: calc(12 * var(--bpx) - 6 * var(--bpx));
							width: calc(12 * var(--bpx));
						}

						.fireflies {
							position: absolute;
							left: 0;
							right: 0;
							top: 0;
							height: calc(var(--vc-scene-w) * 0.45);
							pointer-events: none;
						}
						.firefly {
							position: absolute;
							width: var(--bpx);
							height: var(--bpx);
							background: #FFD86B;
							box-shadow: 0 0 0 var(--bpx) color-mix(in srgb, #FFD86B 30%, transparent);
							animation: firefly-drift 16s steps(16) infinite alternate, firefly-glow 5s steps(1) infinite;
						}
						.firefly.big {
							width: calc(2 * var(--bpx));
							height: calc(2 * var(--bpx));
						}
						@keyframes firefly-drift {
							from {transform: translate(0, 0);}
							to {transform: translate(calc(10 * var(--bpx)), calc(-6 * var(--bpx)));}
						}
						@keyframes firefly-glow {
							0% {opacity: 1;}
							50% {opacity: 0.45;}
						}
						@media (prefers-reduced-motion: reduce) {
							.twinkle, .firefly, .lantern-swing, .flicker, .flicker-core, .sign-underglow i {animation: none;}
						}

						/* Raised keyboard-key scan and FIX buttons in the night theme */
						body.vscode-dark .run-button,
						body.vscode-dark .fix-button {
							--key-face: #3E8E5E;
							--key-hi: #6FC28A;
							--lip: 3;
							--push: 0;
							--vc-step: var(--bpx);
							height: calc(20 * var(--bpx));
							padding: calc(var(--push) * var(--bpx)) 0 calc(var(--lip) * var(--bpx));
							border: var(--bpx) solid #0B1026;
							background:
								linear-gradient(#0B1026, #0B1026) 0 0 / 100% calc(var(--push) * var(--bpx)) no-repeat,
								linear-gradient(var(--key-hi), var(--key-hi)) 0 calc(var(--push) * var(--bpx)) / 100% var(--bpx) no-repeat,
								linear-gradient(var(--key-hi), var(--key-hi)) 0 calc(var(--push) * var(--bpx)) / var(--bpx) calc(100% - (var(--lip) + var(--push)) * var(--bpx)) no-repeat,
								linear-gradient(var(--key-face), var(--key-face)) 0 calc(var(--push) * var(--bpx)) / 100% calc(100% - (var(--lip) + var(--push)) * var(--bpx)) no-repeat,
								#1B5A3F;
							box-shadow: none;
							color: #F4FFE8;
							font-size: calc(8 * var(--bpx));
							text-shadow: var(--bpx) var(--bpx) 0 #1B5A3F;
						}
						body.vscode-dark .run-button:hover:not(:disabled):not(.is-unavailable),
						body.vscode-dark .fix-button:hover:not(:disabled) {
							--key-face: #4BA36E;
						}
						body.vscode-dark .run-button:active:not(:disabled):not(.is-unavailable) {
							--push: 2;
							--lip: 1;
							transform: none;
						}
						body.vscode-dark .run-button.is-scanning:disabled {
							--key-face: #2F6E4A;
							--push: 2;
							--lip: 1;
						}
						body.vscode-dark .fix-button {
							--lip: 2;
							height: calc(13 * var(--bpx));
						}
						body.vscode-dark .fix-button:active:not(:disabled) {
							--push: 1;
							--lip: 1;
							transform: none;
						}
						body.vscode-dark .fix-button.is-fixing:disabled {
							--key-face: #2F6E4A;
							--key-hi: transparent;
							--push: 0;
							--lip: 0;
						}
						/* RUN SCAN split button: the main part scans the whole project, the caret opens more scan options */
						.run-split {
							--vc-step: var(--px);
							display: flex;
							clip-path: polygon(
								var(--vc-step) 0, calc(100% - var(--vc-step)) 0,
								calc(100% - var(--vc-step)) var(--vc-step), 100% var(--vc-step),
								100% calc(100% - var(--vc-step)), calc(100% - var(--vc-step)) calc(100% - var(--vc-step)),
								calc(100% - var(--vc-step)) 100%, var(--vc-step) 100%,
								var(--vc-step) calc(100% - var(--vc-step)), 0 calc(100% - var(--vc-step)),
								0 var(--vc-step), var(--vc-step) var(--vc-step));
						}
						body.vscode-dark .run-split {
							--vc-step: var(--bpx);
						}
						body .run-split .run-button {
							clip-path: none;
						}
						body .run-split .run-main {
							flex: 1 1 auto;
							min-width: 0;
							border-right: 0;
						}
						body.vscode-light .run-split .run-main {
							box-shadow:
								inset 0 calc(-1 * var(--px)) 0 #1B5A3F,
								inset var(--px) var(--px) 0 #47AC73;
						}
						body .run-split .run-caret {
							flex: none;
							width: calc(12 * var(--bpx));
							padding-left: 0;
							padding-right: 0;
							border-left: var(--bpx) solid #1B5A3F;
						}
						body .run-split:has(.is-scanning) .run-caret:disabled {
							--vc-face: #1B5A3F;
							--key-face: #2F6E4A;
							--push: 2;
							--lip: 1;
							opacity: 1;
							box-shadow: none;
							cursor: progress;
						}
						.caret-icon {
							display: block;
							width: calc(5em / 8);
							height: calc(3em / 8);
							margin: 0 auto;
						}

						/* Scan options menu: a small pixel panel under the split button */
						.scan-menu-pop {
							position: absolute;
							top: calc(100% + 2 * var(--bpx));
							right: 0;
							z-index: 6;
							width: max-content;
						}
						.scan-menu-pop[hidden] {
							display: none;
						}
						.pixel-menu {
							--menu-fill: #FFF3DE;
							--menu-line: #291009;
							--menu-hover: #F4D5AC;
							--menu-text: #291009;
							--menu-muted: #8A7465;
							display: flex;
							flex-direction: column;
							padding: var(--bpx);
							border: var(--bpx) solid var(--menu-line);
							background: var(--menu-fill);
							box-shadow: var(--bpx) var(--bpx) 0 color-mix(in srgb, var(--menu-line) 35%, transparent);
						}
						body.vscode-dark .pixel-menu {
							--menu-fill: #141C3D;
							--menu-line: #8FD3F4;
							--menu-hover: #24346A;
							--menu-text: #E8F4FF;
							--menu-muted: #7F93B5;
							box-shadow: var(--bpx) var(--bpx) 0 #05081A;
						}
						.menu-item {
							display: block;
							width: 100%;
							padding: 6px 12px;
							border: 0;
							background: none;
							color: var(--menu-text);
							font-family: var(--vscode-font-family);
							font-size: 13px;
							line-height: 1.4;
							text-align: left;
							white-space: nowrap;
							cursor: pointer;
						}
						.menu-item:hover:not([aria-disabled="true"]),
						.menu-item:focus-visible {
							background: var(--menu-hover);
							outline: none;
						}
						.menu-item:focus-visible {
							box-shadow: inset 0 0 0 1px var(--menu-line);
						}
						.menu-item[aria-disabled="true"] {
							color: var(--menu-muted);
							cursor: not-allowed;
						}
						.pixel-tip.menu-tip {
							left: auto;
							right: 0;
							width: max-content;
							max-width: 230px;
							transform: none;
						}
						.scan-menu-pop:has(.menu-item[aria-disabled="true"]:hover) .menu-tip,
						.scan-menu-pop:has(.menu-item[aria-disabled="true"]:focus-visible) .menu-tip {
							display: block;
						}

						/* Dynamic Scan unavailable: flat, desaturated version of the button's own green, with a lock icon */
						.run-button.is-unavailable {
							--vc-face: #B9CDBE;
							box-shadow: none;
							color: #45574C;
							text-shadow: none;
							cursor: not-allowed;
						}
						body.vscode-dark .run-button.is-unavailable {
							--key-face: #3E5A47;
							--key-hi: transparent;
							--push: 0;
							--lip: 0;
							color: #B3D2BE;
							text-shadow: none;
						}
						.lock-icon {
							width: calc(5em / 8);
							height: calc(5em / 8);
							margin-right: calc(3em / 8);
							vertical-align: baseline;
						}
						.lock-icon[hidden] {
							display: none;
						}

						/* Pixel tooltip below Dynamic Scan, shown on hover or keyboard focus while it is unavailable */
						.pixel-tip {
							--tip-fill: #FFF3DE;
							--tip-line: #291009;
							position: absolute;
							left: 50%;
							top: calc(100% + 5 * var(--bpx));
							z-index: 5;
							display: none;
							box-sizing: border-box;
							width: max-content;
							max-width: 100%;
							padding: 4px 8px;
							border: var(--bpx) solid var(--tip-line);
							background: var(--tip-fill);
							color: #291009;
							font-family: var(--vscode-font-family);
							font-size: 12px;
							line-height: 1.4;
							text-align: center;
							transform: translateX(-50%);
							pointer-events: none;
						}
						body.vscode-dark .pixel-tip {
							--tip-fill: #141C3D;
							--tip-line: #8FD3F4;
							color: #E8F4FF;
						}
						.pixel-tip::before,
						.pixel-tip::after {
							content: '';
							position: absolute;
							bottom: 100%;
							left: 50%;
							transform: scaleY(-1);
						}
						.pixel-tip::before {
							width: calc(7 * var(--bpx));
							height: calc(4 * var(--bpx));
							margin-left: calc(-3.5 * var(--bpx));
							background: var(--tip-line);
							clip-path: polygon(
								0 0, 100% 0, 100% 25%, calc(100% - var(--bpx)) 25%, calc(100% - var(--bpx)) 50%,
								calc(100% - 2 * var(--bpx)) 50%, calc(100% - 2 * var(--bpx)) 75%, calc(100% - 3 * var(--bpx)) 75%,
								calc(100% - 3 * var(--bpx)) 100%, calc(3 * var(--bpx)) 100%, calc(3 * var(--bpx)) 75%,
								calc(2 * var(--bpx)) 75%, calc(2 * var(--bpx)) 50%, var(--bpx) 50%, var(--bpx) 25%, 0 25%);
						}
						.pixel-tip::after {
							width: calc(5 * var(--bpx));
							height: calc(3 * var(--bpx));
							margin-left: calc(-2.5 * var(--bpx));
							background: var(--tip-fill);
							clip-path: polygon(
								0 0, 100% 0, 100% calc(100% / 3), calc(100% - var(--bpx)) calc(100% / 3),
								calc(100% - var(--bpx)) calc(200% / 3), calc(100% - 2 * var(--bpx)) calc(200% / 3),
								calc(100% - 2 * var(--bpx)) 100%, calc(2 * var(--bpx)) 100%, calc(2 * var(--bpx)) calc(200% / 3),
								var(--bpx) calc(200% / 3), var(--bpx) calc(100% / 3), 0 calc(100% / 3));
						}
						.run-wrap:has(.run-button.is-unavailable:hover) .pixel-tip,
						.run-wrap:has(.run-button.is-unavailable:focus-visible) .pixel-tip {
							display: block;
						}

						body.vscode-dark .run-wrap:has(.run-button:hover:not(:disabled):not(.is-unavailable))::before {
							content: '';
							position: absolute;
							inset: calc(-1 * var(--bpx));
							box-shadow:
								0 0 0 var(--bpx) color-mix(in srgb, #FFD86B 35%, transparent),
								0 0 0 calc(2 * var(--bpx)) color-mix(in srgb, #FFD86B 15%, transparent);
							pointer-events: none;
						}
						body.vscode-dark .run-wrap:has(.run-button:focus-visible) {
							outline-color: #8FD3F4;
						}
						body.vscode-dark .header {
							z-index: 2;
						}

						/* Dark theme: glowing pixel night with retro window panels */
						body.vscode-dark {
							--vc-bg: #0B1026;
							--vc-fg: #E8F4FF;
							--vc-muted: #9FB8D9;
							--vc-panel: #141C3D;
							--vc-panel-hi: transparent;
							--vc-panel-shadow: #05081A;
							--vc-panel-text: #E8F4FF;
							--vc-panel-muted: #9FB8D9;
							--vc-card: #22305E;
							--vc-card-hover: color-mix(in srgb, #22305E 85%, #8FD3F4);
							--vc-bar-bg: #141C3D;
							--vc-row-line: color-mix(in srgb, #8FD3F4 18%, transparent);
							--vc-link: #3AAF7A;
							--vc-focus: #3AAF7A;
							--vc-clean-text: #47AC73;
							--vc-number: #F4D5AC;
							--vc-number-shadow: #05081A;
							--vc-seg-empty: color-mix(in srgb, #8FD3F4 15%, transparent);
						}
						body.vscode-dark .sky-clouds {
							display: none;
						}
						body.vscode-dark .night-sky,
						body.vscode-dark .sign-lantern,
						body.vscode-dark .sign-underglow,
						body.vscode-dark .fireflies {
							display: block;
						}
						body.vscode-dark .title-sign {
							filter: brightness(0.72);
						}
						body.vscode-dark .panel {
							padding-top: 0;
							border-color: #8FD3F4;
						}
						body.vscode-dark .panel-title {
							position: static;
							margin: 0 -16px 16px;
							padding: 4px 8px;
							border: 0;
							border-bottom: var(--px) solid #8FD3F4;
							background: #24346A;
							color: #DFF3FF;
						}
						body.vscode-dark .panel + .panel {
							margin-top: 28px;
						}
						body.vscode-dark #files-list li {
							border-color: #4A66A8;
						}
						body.vscode-dark .health-bar {
							border-color: #2E4580;
						}
						body.vscode-dark .scene-dock.compact .dock-frame {
							border-color: #8FD3F4;
						}

						/* High contrast: no sky art, theme background and colors */
						body.vscode-high-contrast,
						body.vscode-high-contrast-light {
							--vc-bg: var(--vscode-sideBar-background, var(--vscode-editor-background));
							--vc-fg: var(--vscode-foreground);
							--vc-muted: var(--vscode-foreground);
							--vc-outline: var(--vscode-contrastBorder);
							--vc-panel: var(--vc-bg);
							--vc-panel-hi: transparent;
							--vc-panel-shadow: transparent;
							--vc-panel-text: var(--vscode-foreground);
							--vc-panel-muted: var(--vscode-foreground);
							--vc-card: var(--vc-bg);
							--vc-card-hover: var(--vscode-list-hoverBackground, var(--vc-bg));
							--vc-bar-bg: var(--vc-bg);
							--vc-row-line: var(--vscode-contrastBorder);
							--vc-link: var(--vscode-textLink-foreground, var(--vscode-foreground));
							--vc-focus: var(--vscode-focusBorder);
							--vc-clean-text: var(--vscode-foreground);
							--vc-number: var(--vscode-foreground);
							--vc-number-shadow: transparent;
							min-height: 100vh;
							background: var(--vc-bg);
						}
						body.vscode-high-contrast .sky-clouds,
						body.vscode-high-contrast-light .sky-clouds {
							display: none;
						}
						body.vscode-high-contrast .panel-title,
						body.vscode-high-contrast-light .panel-title {
							background: var(--vc-bg);
							color: var(--vscode-foreground);
						}
						body.vscode-high-contrast .health-bar,
						body.vscode-high-contrast-light .health-bar {
							border-color: var(--vscode-contrastBorder);
						}
					</style>
				</head>

				<body>
					<div class="night-sky" aria-hidden="true"><i class="star twinkle" style="--x:59%;--y:73%;animation-delay:-0.0s"></i><i class="star" style="--x:61%;--y:59%;animation-delay:-1.3s"></i><i class="star dim" style="--x:67%;--y:77%;animation-delay:-2.6s"></i><i class="star" style="--x:26%;--y:25%;animation-delay:-3.9s"></i><i class="star" style="--x:67%;--y:62%;animation-delay:-5.2s"></i><i class="star dim twinkle" style="--x:82%;--y:80%;animation-delay:-6.5s"></i><i class="star" style="--x:25%;--y:14%;animation-delay:-7.8s"></i><i class="star" style="--x:59%;--y:40%;animation-delay:-9.1s"></i><i class="star dim" style="--x:20%;--y:13%;animation-delay:-10.4s"></i><i class="star" style="--x:70%;--y:90%;animation-delay:-11.7s"></i><i class="star twinkle" style="--x:83%;--y:27%;animation-delay:-13.0s"></i><i class="star dim" style="--x:78%;--y:52%;animation-delay:-14.3s"></i><i class="star" style="--x:59%;--y:85%;animation-delay:-15.6s"></i><i class="star" style="--x:96%;--y:80%;animation-delay:-16.9s"></i><i class="star dim" style="--x:85%;--y:22%;animation-delay:-18.2s"></i><i class="star twinkle" style="--x:81%;--y:23%;animation-delay:-19.5s"></i><i class="star" style="--x:69%;--y:10%;animation-delay:-20.8s"></i><i class="star dim" style="--x:9%;--y:6%;animation-delay:-22.1s"></i><i class="star" style="--x:26%;--y:32%;animation-delay:-23.4s"></i><i class="star" style="--x:78%;--y:25%;animation-delay:-24.7s"></i><i class="star dim twinkle" style="--x:61%;--y:43%;animation-delay:-26.0s"></i><i class="star" style="--x:58%;--y:77%;animation-delay:-27.3s"></i><i class="star" style="--x:27%;--y:68%;animation-delay:-28.6s"></i><i class="star dim" style="--x:31%;--y:83%;animation-delay:-29.9s"></i><i class="star" style="--x:39%;--y:65%;animation-delay:-31.2s"></i><i class="star twinkle" style="--x:2%;--y:86%;animation-delay:-32.5s"></i><i class="star dim" style="--x:12%;--y:60%;animation-delay:-33.8s"></i><i class="star" style="--x:85%;--y:37%;animation-delay:-35.1s"></i><i class="star" style="--x:54%;--y:72%;animation-delay:-36.4s"></i><i class="star dim" style="--x:12%;--y:92%;animation-delay:-37.7s"></i><i class="star twinkle" style="--x:34%;--y:42%;animation-delay:-39.0s"></i><i class="star" style="--x:31%;--y:67%;animation-delay:-40.3s"></i><i class="star dim" style="--x:38%;--y:5%;animation-delay:-41.6s"></i><i class="star" style="--x:10%;--y:74%;animation-delay:-42.9s"></i><i class="star" style="--x:15%;--y:53%;animation-delay:-44.2s"></i><i class="star dim twinkle" style="--x:15%;--y:39%;animation-delay:-45.5s"></i><i class="star" style="--x:51%;--y:10%;animation-delay:-46.8s"></i><i class="star" style="--x:4%;--y:89%;animation-delay:-48.1s"></i><i class="star dim" style="--x:2%;--y:29%;animation-delay:-49.4s"></i><i class="star" style="--x:28%;--y:8%;animation-delay:-50.7s"></i><i class="star twinkle" style="--x:62%;--y:50%;animation-delay:-52.0s"></i><i class="star dim" style="--x:92%;--y:52%;animation-delay:-53.3s"></i><i class="star" style="--x:55%;--y:11%;animation-delay:-54.6s"></i><i class="star" style="--x:74%;--y:82%;animation-delay:-55.9s"></i><i class="star dim" style="--x:27%;--y:88%;animation-delay:-57.2s"></i><svg style="--w:31;--h:31" class="moon" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 31 31" shape-rendering="crispEdges" aria-hidden="true"><rect x="12" y="1" width="7" height="1" fill="#CFEFFF" fill-opacity="0.07"/><rect x="9" y="2" width="13" height="1" fill="#CFEFFF" fill-opacity="0.07"/><rect x="7" y="3" width="8" height="1" fill="#CFEFFF" fill-opacity="0.07"/><rect x="15" y="3" width="1" height="1" fill="#CFEFFF" fill-opacity="0.14"/><rect x="16" y="3" width="8" height="1" fill="#CFEFFF" fill-opacity="0.07"/><rect x="6" y="4" width="5" height="1" fill="#CFEFFF" fill-opacity="0.07"/><rect x="11" y="4" width="9" height="1" fill="#CFEFFF" fill-opacity="0.14"/><rect x="20" y="4" width="5" height="1" fill="#CFEFFF" fill-opacity="0.07"/><rect x="5" y="5" width="4" height="1" fill="#CFEFFF" fill-opacity="0.07"/><rect x="9" y="5" width="13" height="1" fill="#CFEFFF" fill-opacity="0.14"/><rect x="22" y="5" width="4" height="1" fill="#CFEFFF" fill-opacity="0.07"/><rect x="4" y="6" width="4" height="1" fill="#CFEFFF" fill-opacity="0.07"/><rect x="8" y="6" width="4" height="1" fill="#CFEFFF" fill-opacity="0.14"/><rect x="12" y="6" width="7" height="1" fill="#CFEFFF" fill-opacity="0.25"/><rect x="19" y="6" width="4" height="1" fill="#CFEFFF" fill-opacity="0.14"/><rect x="23" y="6" width="4" height="1" fill="#CFEFFF" fill-opacity="0.07"/><rect x="3" y="7" width="4" height="1" fill="#CFEFFF" fill-opacity="0.07"/><rect x="7" y="7" width="3" height="1" fill="#CFEFFF" fill-opacity="0.14"/><rect x="10" y="7" width="11" height="1" fill="#CFEFFF" fill-opacity="0.25"/><rect x="21" y="7" width="3" height="1" fill="#CFEFFF" fill-opacity="0.14"/><rect x="24" y="7" width="4" height="1" fill="#CFEFFF" fill-opacity="0.07"/><rect x="3" y="8" width="3" height="1" fill="#CFEFFF" fill-opacity="0.07"/><rect x="6" y="8" width="3" height="1" fill="#CFEFFF" fill-opacity="0.14"/><rect x="9" y="8" width="4" height="1" fill="#CFEFFF" fill-opacity="0.25"/><rect x="13" y="8" width="5" height="1" fill="#CFEFFF"/><rect x="18" y="8" width="4" height="1" fill="#CFEFFF" fill-opacity="0.25"/><rect x="22" y="8" width="3" height="1" fill="#CFEFFF" fill-opacity="0.14"/><rect x="25" y="8" width="3" height="1" fill="#CFEFFF" fill-opacity="0.07"/><rect x="2" y="9" width="3" height="1" fill="#CFEFFF" fill-opacity="0.07"/><rect x="5" y="9" width="3" height="1" fill="#CFEFFF" fill-opacity="0.14"/><rect x="8" y="9" width="3" height="1" fill="#CFEFFF" fill-opacity="0.25"/><rect x="11" y="9" width="9" height="1" fill="#CFEFFF"/><rect x="20" y="9" width="3" height="1" fill="#CFEFFF" fill-opacity="0.25"/><rect x="23" y="9" width="3" height="1" fill="#CFEFFF" fill-opacity="0.14"/><rect x="26" y="9" width="3" height="1" fill="#CFEFFF" fill-opacity="0.07"/><rect x="2" y="10" width="3" height="1" fill="#CFEFFF" fill-opacity="0.07"/><rect x="5" y="10" width="2" height="1" fill="#CFEFFF" fill-opacity="0.14"/><rect x="7" y="10" width="3" height="1" fill="#CFEFFF" fill-opacity="0.25"/><rect x="10" y="10" width="7" height="1" fill="#CFEFFF"/><rect x="17" y="10" width="1" height="1" fill="#9FD3F0"/><rect x="18" y="10" width="3" height="1" fill="#CFEFFF"/><rect x="21" y="10" width="3" height="1" fill="#CFEFFF" fill-opacity="0.25"/><rect x="24" y="10" width="2" height="1" fill="#CFEFFF" fill-opacity="0.14"/><rect x="26" y="10" width="3" height="1" fill="#CFEFFF" fill-opacity="0.07"/><rect x="2" y="11" width="2" height="1" fill="#CFEFFF" fill-opacity="0.07"/><rect x="4" y="11" width="3" height="1" fill="#CFEFFF" fill-opacity="0.14"/><rect x="7" y="11" width="2" height="1" fill="#CFEFFF" fill-opacity="0.25"/><rect x="9" y="11" width="2" height="1" fill="#CFEFFF"/><rect x="11" y="11" width="3" height="1" fill="#9FD3F0"/><rect x="14" y="11" width="8" height="1" fill="#CFEFFF"/><rect x="22" y="11" width="2" height="1" fill="#CFEFFF" fill-opacity="0.25"/><rect x="24" y="11" width="3" height="1" fill="#CFEFFF" fill-opacity="0.14"/><rect x="27" y="11" width="2" height="1" fill="#CFEFFF" fill-opacity="0.07"/><rect x="1" y="12" width="3" height="1" fill="#CFEFFF" fill-opacity="0.07"/><rect x="4" y="12" width="2" height="1" fill="#CFEFFF" fill-opacity="0.14"/><rect x="6" y="12" width="3" height="1" fill="#CFEFFF" fill-opacity="0.25"/><rect x="9" y="12" width="2" height="1" fill="#CFEFFF"/><rect x="11" y="12" width="3" height="1" fill="#9FD3F0"/><rect x="14" y="12" width="8" height="1" fill="#CFEFFF"/><rect x="22" y="12" width="3" height="1" fill="#CFEFFF" fill-opacity="0.25"/><rect x="25" y="12" width="2" height="1" fill="#CFEFFF" fill-opacity="0.14"/><rect x="27" y="12" width="3" height="1" fill="#CFEFFF" fill-opacity="0.07"/><rect x="1" y="13" width="3" height="1" fill="#CFEFFF" fill-opacity="0.07"/><rect x="4" y="13" width="2" height="1" fill="#CFEFFF" fill-opacity="0.14"/><rect x="6" y="13" width="2" height="1" fill="#CFEFFF" fill-opacity="0.25"/><rect x="8" y="13" width="3" height="1" fill="#CFEFFF"/><rect x="11" y="13" width="3" height="1" fill="#9FD3F0"/><rect x="14" y="13" width="9" height="1" fill="#CFEFFF"/><rect x="23" y="13" width="2" height="1" fill="#CFEFFF" fill-opacity="0.25"/><rect x="25" y="13" width="2" height="1" fill="#CFEFFF" fill-opacity="0.14"/><rect x="27" y="13" width="3" height="1" fill="#CFEFFF" fill-opacity="0.07"/><rect x="1" y="14" width="3" height="1" fill="#CFEFFF" fill-opacity="0.07"/><rect x="4" y="14" width="2" height="1" fill="#CFEFFF" fill-opacity="0.14"/><rect x="6" y="14" width="2" height="1" fill="#CFEFFF" fill-opacity="0.25"/><rect x="8" y="14" width="10" height="1" fill="#CFEFFF"/><rect x="18" y="14" width="1" height="1" fill="#9FD3F0"/><rect x="19" y="14" width="4" height="1" fill="#CFEFFF"/><rect x="23" y="14" width="2" height="1" fill="#CFEFFF" fill-opacity="0.25"/><rect x="25" y="14" width="2" height="1" fill="#CFEFFF" fill-opacity="0.14"/><rect x="27" y="14" width="3" height="1" fill="#CFEFFF" fill-opacity="0.07"/><rect x="1" y="15" width="2" height="1" fill="#CFEFFF" fill-opacity="0.07"/><rect x="3" y="15" width="3" height="1" fill="#CFEFFF" fill-opacity="0.14"/><rect x="6" y="15" width="2" height="1" fill="#CFEFFF" fill-opacity="0.25"/><rect x="8" y="15" width="9" height="1" fill="#CFEFFF"/><rect x="17" y="15" width="3" height="1" fill="#9FD3F0"/><rect x="20" y="15" width="3" height="1" fill="#CFEFFF"/><rect x="23" y="15" width="2" height="1" fill="#CFEFFF" fill-opacity="0.25"/><rect x="25" y="15" width="3" height="1" fill="#CFEFFF" fill-opacity="0.14"/><rect x="28" y="15" width="2" height="1" fill="#CFEFFF" fill-opacity="0.07"/><rect x="1" y="16" width="3" height="1" fill="#CFEFFF" fill-opacity="0.07"/><rect x="4" y="16" width="2" height="1" fill="#CFEFFF" fill-opacity="0.14"/><rect x="6" y="16" width="2" height="1" fill="#CFEFFF" fill-opacity="0.25"/><rect x="8" y="16" width="10" height="1" fill="#CFEFFF"/><rect x="18" y="16" width="1" height="1" fill="#9FD3F0"/><rect x="19" y="16" width="4" height="1" fill="#CFEFFF"/><rect x="23" y="16" width="2" height="1" fill="#CFEFFF" fill-opacity="0.25"/><rect x="25" y="16" width="2" height="1" fill="#CFEFFF" fill-opacity="0.14"/><rect x="27" y="16" width="3" height="1" fill="#CFEFFF" fill-opacity="0.07"/><rect x="1" y="17" width="3" height="1" fill="#CFEFFF" fill-opacity="0.07"/><rect x="4" y="17" width="2" height="1" fill="#CFEFFF" fill-opacity="0.14"/><rect x="6" y="17" width="2" height="1" fill="#CFEFFF" fill-opacity="0.25"/><rect x="8" y="17" width="6" height="1" fill="#CFEFFF"/><rect x="14" y="17" width="1" height="1" fill="#9FD3F0"/><rect x="15" y="17" width="8" height="1" fill="#CFEFFF"/><rect x="23" y="17" width="2" height="1" fill="#CFEFFF" fill-opacity="0.25"/><rect x="25" y="17" width="2" height="1" fill="#CFEFFF" fill-opacity="0.14"/><rect x="27" y="17" width="3" height="1" fill="#CFEFFF" fill-opacity="0.07"/><rect x="1" y="18" width="3" height="1" fill="#CFEFFF" fill-opacity="0.07"/><rect x="4" y="18" width="2" height="1" fill="#CFEFFF" fill-opacity="0.14"/><rect x="6" y="18" width="3" height="1" fill="#CFEFFF" fill-opacity="0.25"/><rect x="9" y="18" width="4" height="1" fill="#CFEFFF"/><rect x="13" y="18" width="3" height="1" fill="#9FD3F0"/><rect x="16" y="18" width="6" height="1" fill="#CFEFFF"/><rect x="22" y="18" width="3" height="1" fill="#CFEFFF" fill-opacity="0.25"/><rect x="25" y="18" width="2" height="1" fill="#CFEFFF" fill-opacity="0.14"/><rect x="27" y="18" width="3" height="1" fill="#CFEFFF" fill-opacity="0.07"/><rect x="2" y="19" width="2" height="1" fill="#CFEFFF" fill-opacity="0.07"/><rect x="4" y="19" width="3" height="1" fill="#CFEFFF" fill-opacity="0.14"/><rect x="7" y="19" width="2" height="1" fill="#CFEFFF" fill-opacity="0.25"/><rect x="9" y="19" width="5" height="1" fill="#CFEFFF"/><rect x="14" y="19" width="1" height="1" fill="#9FD3F0"/><rect x="15" y="19" width="7" height="1" fill="#CFEFFF"/><rect x="22" y="19" width="2" height="1" fill="#CFEFFF" fill-opacity="0.25"/><rect x="24" y="19" width="3" height="1" fill="#CFEFFF" fill-opacity="0.14"/><rect x="27" y="19" width="2" height="1" fill="#CFEFFF" fill-opacity="0.07"/><rect x="2" y="20" width="3" height="1" fill="#CFEFFF" fill-opacity="0.07"/><rect x="5" y="20" width="2" height="1" fill="#CFEFFF" fill-opacity="0.14"/><rect x="7" y="20" width="3" height="1" fill="#CFEFFF" fill-opacity="0.25"/><rect x="10" y="20" width="11" height="1" fill="#CFEFFF"/><rect x="21" y="20" width="3" height="1" fill="#CFEFFF" fill-opacity="0.25"/><rect x="24" y="20" width="2" height="1" fill="#CFEFFF" fill-opacity="0.14"/><rect x="26" y="20" width="3" height="1" fill="#CFEFFF" fill-opacity="0.07"/><rect x="2" y="21" width="3" height="1" fill="#CFEFFF" fill-opacity="0.07"/><rect x="5" y="21" width="3" height="1" fill="#CFEFFF" fill-opacity="0.14"/><rect x="8" y="21" width="3" height="1" fill="#CFEFFF" fill-opacity="0.25"/><rect x="11" y="21" width="9" height="1" fill="#CFEFFF"/><rect x="20" y="21" width="3" height="1" fill="#CFEFFF" fill-opacity="0.25"/><rect x="23" y="21" width="3" height="1" fill="#CFEFFF" fill-opacity="0.14"/><rect x="26" y="21" width="3" height="1" fill="#CFEFFF" fill-opacity="0.07"/><rect x="3" y="22" width="3" height="1" fill="#CFEFFF" fill-opacity="0.07"/><rect x="6" y="22" width="3" height="1" fill="#CFEFFF" fill-opacity="0.14"/><rect x="9" y="22" width="4" height="1" fill="#CFEFFF" fill-opacity="0.25"/><rect x="13" y="22" width="5" height="1" fill="#CFEFFF"/><rect x="18" y="22" width="4" height="1" fill="#CFEFFF" fill-opacity="0.25"/><rect x="22" y="22" width="3" height="1" fill="#CFEFFF" fill-opacity="0.14"/><rect x="25" y="22" width="3" height="1" fill="#CFEFFF" fill-opacity="0.07"/><rect x="3" y="23" width="4" height="1" fill="#CFEFFF" fill-opacity="0.07"/><rect x="7" y="23" width="3" height="1" fill="#CFEFFF" fill-opacity="0.14"/><rect x="10" y="23" width="11" height="1" fill="#CFEFFF" fill-opacity="0.25"/><rect x="21" y="23" width="3" height="1" fill="#CFEFFF" fill-opacity="0.14"/><rect x="24" y="23" width="4" height="1" fill="#CFEFFF" fill-opacity="0.07"/><rect x="4" y="24" width="4" height="1" fill="#CFEFFF" fill-opacity="0.07"/><rect x="8" y="24" width="4" height="1" fill="#CFEFFF" fill-opacity="0.14"/><rect x="12" y="24" width="7" height="1" fill="#CFEFFF" fill-opacity="0.25"/><rect x="19" y="24" width="4" height="1" fill="#CFEFFF" fill-opacity="0.14"/><rect x="23" y="24" width="4" height="1" fill="#CFEFFF" fill-opacity="0.07"/><rect x="5" y="25" width="4" height="1" fill="#CFEFFF" fill-opacity="0.07"/><rect x="9" y="25" width="13" height="1" fill="#CFEFFF" fill-opacity="0.14"/><rect x="22" y="25" width="4" height="1" fill="#CFEFFF" fill-opacity="0.07"/><rect x="6" y="26" width="5" height="1" fill="#CFEFFF" fill-opacity="0.07"/><rect x="11" y="26" width="9" height="1" fill="#CFEFFF" fill-opacity="0.14"/><rect x="20" y="26" width="5" height="1" fill="#CFEFFF" fill-opacity="0.07"/><rect x="7" y="27" width="8" height="1" fill="#CFEFFF" fill-opacity="0.07"/><rect x="15" y="27" width="1" height="1" fill="#CFEFFF" fill-opacity="0.14"/><rect x="16" y="27" width="8" height="1" fill="#CFEFFF" fill-opacity="0.07"/><rect x="9" y="28" width="13" height="1" fill="#CFEFFF" fill-opacity="0.07"/><rect x="12" y="29" width="7" height="1" fill="#CFEFFF" fill-opacity="0.07"/></svg></div>

					<div class="sky-clouds" aria-hidden="true">
						<svg class="cloud cloud-a" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 7" shape-rendering="crispEdges" style="--w:20;--h:7"><rect x="6" y="0" width="4" height="1" fill="#FFFFFF"/><rect x="4" y="1" width="8" height="1" fill="#FFFFFF"/><rect x="14" y="1" width="3" height="1" fill="#FFFFFF"/><rect x="3" y="2" width="15" height="1" fill="#FFFFFF"/><rect x="1" y="3" width="18" height="1" fill="#FFFFFF"/><rect x="0" y="4" width="20" height="1" fill="#FFFFFF"/><rect x="0" y="5" width="1" height="1" fill="#D4F0FC"/><rect x="1" y="5" width="18" height="1" fill="#FFFFFF"/><rect x="19" y="5" width="1" height="1" fill="#D4F0FC"/><rect x="1" y="6" width="18" height="1" fill="#D4F0FC"/></svg>
						<svg class="cloud cloud-b" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 12 5" shape-rendering="crispEdges" style="--w:12;--h:5"><rect x="3" y="0" width="4" height="1" fill="#FFFFFF"/><rect x="1" y="1" width="9" height="1" fill="#FFFFFF"/><rect x="0" y="2" width="12" height="1" fill="#FFFFFF"/><rect x="0" y="3" width="1" height="1" fill="#D4F0FC"/><rect x="1" y="3" width="10" height="1" fill="#FFFFFF"/><rect x="11" y="3" width="1" height="1" fill="#D4F0FC"/><rect x="1" y="4" width="10" height="1" fill="#D4F0FC"/></svg>
						<svg class="cloud cloud-c" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 7" shape-rendering="crispEdges" style="--w:20;--h:7"><rect x="6" y="0" width="4" height="1" fill="#FFFFFF"/><rect x="4" y="1" width="8" height="1" fill="#FFFFFF"/><rect x="14" y="1" width="3" height="1" fill="#FFFFFF"/><rect x="3" y="2" width="15" height="1" fill="#FFFFFF"/><rect x="1" y="3" width="18" height="1" fill="#FFFFFF"/><rect x="0" y="4" width="20" height="1" fill="#FFFFFF"/><rect x="0" y="5" width="1" height="1" fill="#D4F0FC"/><rect x="1" y="5" width="18" height="1" fill="#FFFFFF"/><rect x="19" y="5" width="1" height="1" fill="#D4F0FC"/><rect x="1" y="6" width="18" height="1" fill="#D4F0FC"/></svg>
					</div>

					<header class="header">
						<h1 class="title" role="img" aria-label="VibeCheck"><span class="sign-wrap"><svg class="title-sign" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 90 31" shape-rendering="crispEdges" aria-hidden="true"><rect x="12" y="0" width="1" height="1" fill="#C8955A"/><rect x="13" y="0" width="1" height="1" fill="#8A5A2B"/><rect x="77" y="0" width="1" height="1" fill="#C8955A"/><rect x="78" y="0" width="1" height="1" fill="#8A5A2B"/><rect x="12" y="1" width="1" height="1" fill="#8A5A2B"/><rect x="13" y="1" width="1" height="1" fill="#C8955A"/><rect x="77" y="1" width="1" height="1" fill="#8A5A2B"/><rect x="78" y="1" width="1" height="1" fill="#C8955A"/><rect x="12" y="2" width="1" height="1" fill="#C8955A"/><rect x="13" y="2" width="1" height="1" fill="#8A5A2B"/><rect x="77" y="2" width="1" height="1" fill="#C8955A"/><rect x="78" y="2" width="1" height="1" fill="#8A5A2B"/><rect x="12" y="3" width="1" height="1" fill="#8A5A2B"/><rect x="13" y="3" width="1" height="1" fill="#C8955A"/><rect x="77" y="3" width="1" height="1" fill="#8A5A2B"/><rect x="78" y="3" width="1" height="1" fill="#C8955A"/><rect x="12" y="4" width="1" height="1" fill="#C8955A"/><rect x="13" y="4" width="1" height="1" fill="#8A5A2B"/><rect x="77" y="4" width="1" height="1" fill="#C8955A"/><rect x="78" y="4" width="1" height="1" fill="#8A5A2B"/><rect x="12" y="5" width="1" height="1" fill="#8A5A2B"/><rect x="13" y="5" width="1" height="1" fill="#C8955A"/><rect x="77" y="5" width="1" height="1" fill="#8A5A2B"/><rect x="78" y="5" width="1" height="1" fill="#C8955A"/><rect x="1" y="6" width="11" height="1" fill="#291009"/><rect x="12" y="6" width="2" height="1" fill="#8A5A2B"/><rect x="14" y="6" width="63" height="1" fill="#291009"/><rect x="77" y="6" width="2" height="1" fill="#8A5A2B"/><rect x="79" y="6" width="10" height="1" fill="#291009"/><rect x="0" y="7" width="1" height="1" fill="#291009"/><rect x="1" y="7" width="88" height="1" fill="#FCB55A"/><rect x="89" y="7" width="1" height="1" fill="#291009"/><rect x="0" y="8" width="1" height="1" fill="#291009"/><rect x="1" y="8" width="2" height="1" fill="#D56B20"/><rect x="3" y="8" width="2" height="1" fill="#5A3A1A"/><rect x="5" y="8" width="80" height="1" fill="#D56B20"/><rect x="85" y="8" width="2" height="1" fill="#5A3A1A"/><rect x="87" y="8" width="2" height="1" fill="#D56B20"/><rect x="89" y="8" width="1" height="1" fill="#291009"/><rect x="0" y="9" width="1" height="1" fill="#291009"/><rect x="1" y="9" width="2" height="1" fill="#D56B20"/><rect x="3" y="9" width="1" height="1" fill="#5A3A1A"/><rect x="4" y="9" width="1" height="1" fill="#963B1F"/><rect x="5" y="9" width="5" height="1" fill="#D56B20"/><rect x="10" y="9" width="8" height="1" fill="#963B1F"/><rect x="18" y="9" width="44" height="1" fill="#D56B20"/><rect x="62" y="9" width="9" height="1" fill="#963B1F"/><rect x="71" y="9" width="14" height="1" fill="#D56B20"/><rect x="85" y="9" width="1" height="1" fill="#5A3A1A"/><rect x="86" y="9" width="1" height="1" fill="#963B1F"/><rect x="87" y="9" width="2" height="1" fill="#D56B20"/><rect x="89" y="9" width="1" height="1" fill="#291009"/><rect x="0" y="10" width="1" height="1" fill="#291009"/><rect x="1" y="10" width="88" height="1" fill="#D56B20"/><rect x="89" y="10" width="1" height="1" fill="#291009"/><rect x="0" y="11" width="1" height="1" fill="#291009"/><rect x="1" y="11" width="88" height="1" fill="#963B1F"/><rect x="89" y="11" width="1" height="1" fill="#291009"/><rect x="0" y="12" width="1" height="1" fill="#291009"/><rect x="1" y="12" width="88" height="1" fill="#FCB55A"/><rect x="89" y="12" width="1" height="1" fill="#291009"/><rect x="0" y="13" width="1" height="1" fill="#291009"/><rect x="1" y="13" width="88" height="1" fill="#D56B20"/><rect x="89" y="13" width="1" height="1" fill="#291009"/><rect x="0" y="14" width="1" height="1" fill="#291009"/><rect x="1" y="14" width="9" height="1" fill="#D56B20"/><rect x="10" y="14" width="2" height="1" fill="#FFF3DE"/><rect x="12" y="14" width="3" height="1" fill="#D56B20"/><rect x="15" y="14" width="2" height="1" fill="#FFF3DE"/><rect x="17" y="14" width="1" height="1" fill="#D56B20"/><rect x="18" y="14" width="6" height="1" fill="#FFF3DE"/><rect x="24" y="14" width="1" height="1" fill="#D56B20"/><rect x="25" y="14" width="6" height="1" fill="#FFF3DE"/><rect x="31" y="14" width="2" height="1" fill="#D56B20"/><rect x="33" y="14" width="7" height="1" fill="#FFF3DE"/><rect x="40" y="14" width="2" height="1" fill="#D56B20"/><rect x="42" y="14" width="6" height="1" fill="#FFF3DE"/><rect x="48" y="14" width="1" height="1" fill="#D56B20"/><rect x="49" y="14" width="2" height="1" fill="#FFF3DE"/><rect x="51" y="14" width="3" height="1" fill="#D56B20"/><rect x="54" y="14" width="2" height="1" fill="#FFF3DE"/><rect x="56" y="14" width="1" height="1" fill="#D56B20"/><rect x="57" y="14" width="7" height="1" fill="#FFF3DE"/><rect x="64" y="14" width="2" height="1" fill="#D56B20"/><rect x="66" y="14" width="6" height="1" fill="#FFF3DE"/><rect x="72" y="14" width="1" height="1" fill="#D56B20"/><rect x="73" y="14" width="2" height="1" fill="#FFF3DE"/><rect x="75" y="14" width="3" height="1" fill="#D56B20"/><rect x="78" y="14" width="2" height="1" fill="#FFF3DE"/><rect x="80" y="14" width="9" height="1" fill="#D56B20"/><rect x="89" y="14" width="1" height="1" fill="#291009"/><rect x="0" y="15" width="1" height="1" fill="#291009"/><rect x="1" y="15" width="9" height="1" fill="#D56B20"/><rect x="10" y="15" width="2" height="1" fill="#F4D5AC"/><rect x="12" y="15" width="1" height="1" fill="#291009"/><rect x="13" y="15" width="2" height="1" fill="#D56B20"/><rect x="15" y="15" width="2" height="1" fill="#F4D5AC"/><rect x="17" y="15" width="1" height="1" fill="#291009"/><rect x="18" y="15" width="6" height="1" fill="#F4D5AC"/><rect x="24" y="15" width="1" height="1" fill="#291009"/><rect x="25" y="15" width="2" height="1" fill="#F4D5AC"/><rect x="27" y="15" width="3" height="1" fill="#291009"/><rect x="30" y="15" width="1" height="1" fill="#F4D5AC"/><rect x="31" y="15" width="1" height="1" fill="#FFF3DE"/><rect x="32" y="15" width="1" height="1" fill="#D56B20"/><rect x="33" y="15" width="7" height="1" fill="#F4D5AC"/><rect x="40" y="15" width="1" height="1" fill="#291009"/><rect x="41" y="15" width="1" height="1" fill="#FFF3DE"/><rect x="42" y="15" width="6" height="1" fill="#F4D5AC"/><rect x="48" y="15" width="1" height="1" fill="#291009"/><rect x="49" y="15" width="2" height="1" fill="#F4D5AC"/><rect x="51" y="15" width="1" height="1" fill="#291009"/><rect x="52" y="15" width="2" height="1" fill="#D56B20"/><rect x="54" y="15" width="2" height="1" fill="#F4D5AC"/><rect x="56" y="15" width="1" height="1" fill="#291009"/><rect x="57" y="15" width="7" height="1" fill="#F4D5AC"/><rect x="64" y="15" width="1" height="1" fill="#291009"/><rect x="65" y="15" width="1" height="1" fill="#FFF3DE"/><rect x="66" y="15" width="6" height="1" fill="#F4D5AC"/><rect x="72" y="15" width="1" height="1" fill="#291009"/><rect x="73" y="15" width="2" height="1" fill="#F4D5AC"/><rect x="75" y="15" width="1" height="1" fill="#291009"/><rect x="76" y="15" width="1" height="1" fill="#D56B20"/><rect x="77" y="15" width="1" height="1" fill="#FFF3DE"/><rect x="78" y="15" width="1" height="1" fill="#F4D5AC"/><rect x="79" y="15" width="2" height="1" fill="#291009"/><rect x="81" y="15" width="8" height="1" fill="#D56B20"/><rect x="89" y="15" width="1" height="1" fill="#291009"/><rect x="0" y="16" width="1" height="1" fill="#291009"/><rect x="1" y="16" width="9" height="1" fill="#D56B20"/><rect x="10" y="16" width="2" height="1" fill="#F4D5AC"/><rect x="12" y="16" width="1" height="1" fill="#291009"/><rect x="13" y="16" width="2" height="1" fill="#D56B20"/><rect x="15" y="16" width="2" height="1" fill="#F4D5AC"/><rect x="17" y="16" width="1" height="1" fill="#291009"/><rect x="18" y="16" width="1" height="1" fill="#D56B20"/><rect x="19" y="16" width="1" height="1" fill="#291009"/><rect x="20" y="16" width="2" height="1" fill="#F4D5AC"/><rect x="22" y="16" width="3" height="1" fill="#291009"/><rect x="25" y="16" width="2" height="1" fill="#F4D5AC"/><rect x="27" y="16" width="3" height="1" fill="#291009"/><rect x="30" y="16" width="2" height="1" fill="#F4D5AC"/><rect x="32" y="16" width="1" height="1" fill="#291009"/><rect x="33" y="16" width="2" height="1" fill="#F4D5AC"/><rect x="35" y="16" width="6" height="1" fill="#291009"/><rect x="41" y="16" width="2" height="1" fill="#F4D5AC"/><rect x="43" y="16" width="6" height="1" fill="#291009"/><rect x="49" y="16" width="2" height="1" fill="#F4D5AC"/><rect x="51" y="16" width="1" height="1" fill="#291009"/><rect x="52" y="16" width="2" height="1" fill="#D56B20"/><rect x="54" y="16" width="2" height="1" fill="#F4D5AC"/><rect x="56" y="16" width="1" height="1" fill="#291009"/><rect x="57" y="16" width="2" height="1" fill="#F4D5AC"/><rect x="59" y="16" width="6" height="1" fill="#291009"/><rect x="65" y="16" width="2" height="1" fill="#F4D5AC"/><rect x="67" y="16" width="6" height="1" fill="#291009"/><rect x="73" y="16" width="2" height="1" fill="#F4D5AC"/><rect x="75" y="16" width="1" height="1" fill="#291009"/><rect x="76" y="16" width="1" height="1" fill="#FFF3DE"/><rect x="77" y="16" width="1" height="1" fill="#F4D5AC"/><rect x="78" y="16" width="3" height="1" fill="#291009"/><rect x="81" y="16" width="8" height="1" fill="#D56B20"/><rect x="89" y="16" width="1" height="1" fill="#291009"/><rect x="0" y="17" width="1" height="1" fill="#291009"/><rect x="1" y="17" width="9" height="1" fill="#D56B20"/><rect x="10" y="17" width="2" height="1" fill="#F4D5AC"/><rect x="12" y="17" width="1" height="1" fill="#291009"/><rect x="13" y="17" width="2" height="1" fill="#D56B20"/><rect x="15" y="17" width="2" height="1" fill="#F4D5AC"/><rect x="17" y="17" width="1" height="1" fill="#291009"/><rect x="18" y="17" width="1" height="1" fill="#D56B20"/><rect x="19" y="17" width="1" height="1" fill="#291009"/><rect x="20" y="17" width="2" height="1" fill="#F4D5AC"/><rect x="22" y="17" width="3" height="1" fill="#291009"/><rect x="25" y="17" width="2" height="1" fill="#F4D5AC"/><rect x="27" y="17" width="3" height="1" fill="#FFF3DE"/><rect x="30" y="17" width="1" height="1" fill="#F4D5AC"/><rect x="31" y="17" width="2" height="1" fill="#291009"/><rect x="33" y="17" width="2" height="1" fill="#F4D5AC"/><rect x="35" y="17" width="4" height="1" fill="#FFF3DE"/><rect x="39" y="17" width="2" height="1" fill="#291009"/><rect x="41" y="17" width="2" height="1" fill="#F4D5AC"/><rect x="43" y="17" width="6" height="1" fill="#291009"/><rect x="49" y="17" width="2" height="1" fill="#F4D5AC"/><rect x="51" y="17" width="3" height="1" fill="#FFF3DE"/><rect x="54" y="17" width="2" height="1" fill="#F4D5AC"/><rect x="56" y="17" width="1" height="1" fill="#291009"/><rect x="57" y="17" width="2" height="1" fill="#F4D5AC"/><rect x="59" y="17" width="4" height="1" fill="#FFF3DE"/><rect x="63" y="17" width="2" height="1" fill="#291009"/><rect x="65" y="17" width="2" height="1" fill="#F4D5AC"/><rect x="67" y="17" width="6" height="1" fill="#291009"/><rect x="73" y="17" width="2" height="1" fill="#F4D5AC"/><rect x="75" y="17" width="1" height="1" fill="#FFF3DE"/><rect x="76" y="17" width="1" height="1" fill="#F4D5AC"/><rect x="77" y="17" width="3" height="1" fill="#291009"/><rect x="80" y="17" width="9" height="1" fill="#D56B20"/><rect x="89" y="17" width="1" height="1" fill="#291009"/><rect x="0" y="18" width="1" height="1" fill="#291009"/><rect x="1" y="18" width="9" height="1" fill="#D56B20"/><rect x="10" y="18" width="2" height="1" fill="#F4D5AC"/><rect x="12" y="18" width="1" height="1" fill="#291009"/><rect x="13" y="18" width="2" height="1" fill="#D56B20"/><rect x="15" y="18" width="2" height="1" fill="#F4D5AC"/><rect x="17" y="18" width="1" height="1" fill="#291009"/><rect x="18" y="18" width="2" height="1" fill="#D56B20"/><rect x="20" y="18" width="2" height="1" fill="#F4D5AC"/><rect x="22" y="18" width="1" height="1" fill="#291009"/><rect x="23" y="18" width="2" height="1" fill="#D56B20"/><rect x="25" y="18" width="6" height="1" fill="#F4D5AC"/><rect x="31" y="18" width="2" height="1" fill="#291009"/><rect x="33" y="18" width="6" height="1" fill="#F4D5AC"/><rect x="39" y="18" width="1" height="1" fill="#291009"/><rect x="40" y="18" width="1" height="1" fill="#D56B20"/><rect x="41" y="18" width="2" height="1" fill="#F4D5AC"/><rect x="43" y="18" width="1" height="1" fill="#291009"/><rect x="44" y="18" width="5" height="1" fill="#D56B20"/><rect x="49" y="18" width="7" height="1" fill="#F4D5AC"/><rect x="56" y="18" width="1" height="1" fill="#291009"/><rect x="57" y="18" width="6" height="1" fill="#F4D5AC"/><rect x="63" y="18" width="1" height="1" fill="#291009"/><rect x="64" y="18" width="1" height="1" fill="#D56B20"/><rect x="65" y="18" width="2" height="1" fill="#F4D5AC"/><rect x="67" y="18" width="1" height="1" fill="#291009"/><rect x="68" y="18" width="5" height="1" fill="#D56B20"/><rect x="73" y="18" width="3" height="1" fill="#F4D5AC"/><rect x="76" y="18" width="3" height="1" fill="#291009"/><rect x="79" y="18" width="10" height="1" fill="#D56B20"/><rect x="89" y="18" width="1" height="1" fill="#291009"/><rect x="0" y="19" width="1" height="1" fill="#291009"/><rect x="1" y="19" width="10" height="1" fill="#D56B20"/><rect x="11" y="19" width="1" height="1" fill="#F4D5AC"/><rect x="12" y="19" width="1" height="1" fill="#FFF3DE"/><rect x="13" y="19" width="1" height="1" fill="#D56B20"/><rect x="14" y="19" width="1" height="1" fill="#FFF3DE"/><rect x="15" y="19" width="1" height="1" fill="#F4D5AC"/><rect x="16" y="19" width="2" height="1" fill="#291009"/><rect x="18" y="19" width="2" height="1" fill="#D56B20"/><rect x="20" y="19" width="2" height="1" fill="#F4D5AC"/><rect x="22" y="19" width="1" height="1" fill="#291009"/><rect x="23" y="19" width="2" height="1" fill="#D56B20"/><rect x="25" y="19" width="2" height="1" fill="#F4D5AC"/><rect x="27" y="19" width="3" height="1" fill="#291009"/><rect x="30" y="19" width="1" height="1" fill="#F4D5AC"/><rect x="31" y="19" width="1" height="1" fill="#FFF3DE"/><rect x="32" y="19" width="1" height="1" fill="#D56B20"/><rect x="33" y="19" width="2" height="1" fill="#F4D5AC"/><rect x="35" y="19" width="5" height="1" fill="#291009"/><rect x="40" y="19" width="1" height="1" fill="#D56B20"/><rect x="41" y="19" width="2" height="1" fill="#F4D5AC"/><rect x="43" y="19" width="1" height="1" fill="#291009"/><rect x="44" y="19" width="5" height="1" fill="#D56B20"/><rect x="49" y="19" width="2" height="1" fill="#F4D5AC"/><rect x="51" y="19" width="3" height="1" fill="#291009"/><rect x="54" y="19" width="2" height="1" fill="#F4D5AC"/><rect x="56" y="19" width="1" height="1" fill="#291009"/><rect x="57" y="19" width="2" height="1" fill="#F4D5AC"/><rect x="59" y="19" width="5" height="1" fill="#291009"/><rect x="64" y="19" width="1" height="1" fill="#D56B20"/><rect x="65" y="19" width="2" height="1" fill="#F4D5AC"/><rect x="67" y="19" width="1" height="1" fill="#291009"/><rect x="68" y="19" width="5" height="1" fill="#D56B20"/><rect x="73" y="19" width="3" height="1" fill="#F4D5AC"/><rect x="76" y="19" width="1" height="1" fill="#FFF3DE"/><rect x="77" y="19" width="1" height="1" fill="#291009"/><rect x="78" y="19" width="11" height="1" fill="#D56B20"/><rect x="89" y="19" width="1" height="1" fill="#291009"/><rect x="0" y="20" width="1" height="1" fill="#291009"/><rect x="1" y="20" width="10" height="1" fill="#D56B20"/><rect x="11" y="20" width="2" height="1" fill="#F4D5AC"/><rect x="13" y="20" width="1" height="1" fill="#291009"/><rect x="14" y="20" width="2" height="1" fill="#F4D5AC"/><rect x="16" y="20" width="2" height="1" fill="#291009"/><rect x="18" y="20" width="2" height="1" fill="#D56B20"/><rect x="20" y="20" width="2" height="1" fill="#F4D5AC"/><rect x="22" y="20" width="1" height="1" fill="#291009"/><rect x="23" y="20" width="2" height="1" fill="#D56B20"/><rect x="25" y="20" width="2" height="1" fill="#F4D5AC"/><rect x="27" y="20" width="3" height="1" fill="#291009"/><rect x="30" y="20" width="2" height="1" fill="#F4D5AC"/><rect x="32" y="20" width="1" height="1" fill="#291009"/><rect x="33" y="20" width="2" height="1" fill="#F4D5AC"/><rect x="35" y="20" width="5" height="1" fill="#291009"/><rect x="40" y="20" width="1" height="1" fill="#D56B20"/><rect x="41" y="20" width="2" height="1" fill="#F4D5AC"/><rect x="43" y="20" width="1" height="1" fill="#291009"/><rect x="44" y="20" width="5" height="1" fill="#D56B20"/><rect x="49" y="20" width="2" height="1" fill="#F4D5AC"/><rect x="51" y="20" width="3" height="1" fill="#291009"/><rect x="54" y="20" width="2" height="1" fill="#F4D5AC"/><rect x="56" y="20" width="1" height="1" fill="#291009"/><rect x="57" y="20" width="2" height="1" fill="#F4D5AC"/><rect x="59" y="20" width="5" height="1" fill="#291009"/><rect x="64" y="20" width="1" height="1" fill="#D56B20"/><rect x="65" y="20" width="2" height="1" fill="#F4D5AC"/><rect x="67" y="20" width="1" height="1" fill="#291009"/><rect x="68" y="20" width="5" height="1" fill="#D56B20"/><rect x="73" y="20" width="2" height="1" fill="#F4D5AC"/><rect x="75" y="20" width="1" height="1" fill="#291009"/><rect x="76" y="20" width="1" height="1" fill="#F4D5AC"/><rect x="77" y="20" width="1" height="1" fill="#FFF3DE"/><rect x="78" y="20" width="11" height="1" fill="#D56B20"/><rect x="89" y="20" width="1" height="1" fill="#291009"/><rect x="0" y="21" width="1" height="1" fill="#291009"/><rect x="1" y="21" width="11" height="1" fill="#D56B20"/><rect x="12" y="21" width="1" height="1" fill="#F4D5AC"/><rect x="13" y="21" width="1" height="1" fill="#FFF3DE"/><rect x="14" y="21" width="1" height="1" fill="#F4D5AC"/><rect x="15" y="21" width="2" height="1" fill="#291009"/><rect x="17" y="21" width="1" height="1" fill="#D56B20"/><rect x="18" y="21" width="2" height="1" fill="#FFF3DE"/><rect x="20" y="21" width="2" height="1" fill="#F4D5AC"/><rect x="22" y="21" width="2" height="1" fill="#FFF3DE"/><rect x="24" y="21" width="1" height="1" fill="#D56B20"/><rect x="25" y="21" width="2" height="1" fill="#F4D5AC"/><rect x="27" y="21" width="3" height="1" fill="#FFF3DE"/><rect x="30" y="21" width="2" height="1" fill="#F4D5AC"/><rect x="32" y="21" width="1" height="1" fill="#291009"/><rect x="33" y="21" width="2" height="1" fill="#F4D5AC"/><rect x="35" y="21" width="5" height="1" fill="#FFF3DE"/><rect x="40" y="21" width="1" height="1" fill="#D56B20"/><rect x="41" y="21" width="2" height="1" fill="#F4D5AC"/><rect x="43" y="21" width="5" height="1" fill="#FFF3DE"/><rect x="48" y="21" width="1" height="1" fill="#D56B20"/><rect x="49" y="21" width="2" height="1" fill="#F4D5AC"/><rect x="51" y="21" width="1" height="1" fill="#291009"/><rect x="52" y="21" width="2" height="1" fill="#D56B20"/><rect x="54" y="21" width="2" height="1" fill="#F4D5AC"/><rect x="56" y="21" width="1" height="1" fill="#291009"/><rect x="57" y="21" width="2" height="1" fill="#F4D5AC"/><rect x="59" y="21" width="5" height="1" fill="#FFF3DE"/><rect x="64" y="21" width="1" height="1" fill="#D56B20"/><rect x="65" y="21" width="2" height="1" fill="#F4D5AC"/><rect x="67" y="21" width="5" height="1" fill="#FFF3DE"/><rect x="72" y="21" width="1" height="1" fill="#D56B20"/><rect x="73" y="21" width="2" height="1" fill="#F4D5AC"/><rect x="75" y="21" width="2" height="1" fill="#291009"/><rect x="77" y="21" width="1" height="1" fill="#F4D5AC"/><rect x="78" y="21" width="1" height="1" fill="#FFF3DE"/><rect x="79" y="21" width="10" height="1" fill="#D56B20"/><rect x="89" y="21" width="1" height="1" fill="#291009"/><rect x="0" y="22" width="1" height="1" fill="#291009"/><rect x="1" y="22" width="11" height="1" fill="#D56B20"/><rect x="12" y="22" width="3" height="1" fill="#F4D5AC"/><rect x="15" y="22" width="2" height="1" fill="#291009"/><rect x="17" y="22" width="1" height="1" fill="#D56B20"/><rect x="18" y="22" width="6" height="1" fill="#F4D5AC"/><rect x="24" y="22" width="1" height="1" fill="#291009"/><rect x="25" y="22" width="6" height="1" fill="#F4D5AC"/><rect x="31" y="22" width="2" height="1" fill="#291009"/><rect x="33" y="22" width="7" height="1" fill="#F4D5AC"/><rect x="40" y="22" width="1" height="1" fill="#291009"/><rect x="41" y="22" width="1" height="1" fill="#D56B20"/><rect x="42" y="22" width="6" height="1" fill="#F4D5AC"/><rect x="48" y="22" width="1" height="1" fill="#291009"/><rect x="49" y="22" width="2" height="1" fill="#F4D5AC"/><rect x="51" y="22" width="1" height="1" fill="#291009"/><rect x="52" y="22" width="2" height="1" fill="#D56B20"/><rect x="54" y="22" width="2" height="1" fill="#F4D5AC"/><rect x="56" y="22" width="1" height="1" fill="#291009"/><rect x="57" y="22" width="7" height="1" fill="#F4D5AC"/><rect x="64" y="22" width="1" height="1" fill="#291009"/><rect x="65" y="22" width="1" height="1" fill="#D56B20"/><rect x="66" y="22" width="6" height="1" fill="#F4D5AC"/><rect x="72" y="22" width="1" height="1" fill="#291009"/><rect x="73" y="22" width="2" height="1" fill="#F4D5AC"/><rect x="75" y="22" width="1" height="1" fill="#291009"/><rect x="76" y="22" width="1" height="1" fill="#D56B20"/><rect x="77" y="22" width="1" height="1" fill="#291009"/><rect x="78" y="22" width="1" height="1" fill="#F4D5AC"/><rect x="79" y="22" width="1" height="1" fill="#FFF3DE"/><rect x="80" y="22" width="9" height="1" fill="#D56B20"/><rect x="89" y="22" width="1" height="1" fill="#291009"/><rect x="0" y="23" width="1" height="1" fill="#291009"/><rect x="1" y="23" width="12" height="1" fill="#D56B20"/><rect x="13" y="23" width="3" height="1" fill="#291009"/><rect x="16" y="23" width="3" height="1" fill="#D56B20"/><rect x="19" y="23" width="6" height="1" fill="#291009"/><rect x="25" y="23" width="1" height="1" fill="#D56B20"/><rect x="26" y="23" width="7" height="1" fill="#291009"/><rect x="33" y="23" width="1" height="1" fill="#D56B20"/><rect x="34" y="23" width="7" height="1" fill="#291009"/><rect x="41" y="23" width="1" height="1" fill="#D56B20"/><rect x="42" y="23" width="7" height="1" fill="#291009"/><rect x="49" y="23" width="1" height="1" fill="#D56B20"/><rect x="50" y="23" width="2" height="1" fill="#291009"/><rect x="52" y="23" width="3" height="1" fill="#D56B20"/><rect x="55" y="23" width="2" height="1" fill="#291009"/><rect x="57" y="23" width="1" height="1" fill="#D56B20"/><rect x="58" y="23" width="7" height="1" fill="#291009"/><rect x="65" y="23" width="1" height="1" fill="#D56B20"/><rect x="66" y="23" width="7" height="1" fill="#291009"/><rect x="73" y="23" width="1" height="1" fill="#D56B20"/><rect x="74" y="23" width="2" height="1" fill="#291009"/><rect x="76" y="23" width="2" height="1" fill="#D56B20"/><rect x="78" y="23" width="3" height="1" fill="#291009"/><rect x="81" y="23" width="8" height="1" fill="#D56B20"/><rect x="89" y="23" width="1" height="1" fill="#291009"/><rect x="0" y="24" width="1" height="1" fill="#291009"/><rect x="1" y="24" width="12" height="1" fill="#D56B20"/><rect x="13" y="24" width="3" height="1" fill="#291009"/><rect x="16" y="24" width="3" height="1" fill="#D56B20"/><rect x="19" y="24" width="6" height="1" fill="#291009"/><rect x="25" y="24" width="1" height="1" fill="#D56B20"/><rect x="26" y="24" width="6" height="1" fill="#291009"/><rect x="32" y="24" width="2" height="1" fill="#D56B20"/><rect x="34" y="24" width="7" height="1" fill="#291009"/><rect x="41" y="24" width="2" height="1" fill="#D56B20"/><rect x="43" y="24" width="6" height="1" fill="#291009"/><rect x="49" y="24" width="1" height="1" fill="#D56B20"/><rect x="50" y="24" width="2" height="1" fill="#291009"/><rect x="52" y="24" width="3" height="1" fill="#D56B20"/><rect x="55" y="24" width="2" height="1" fill="#291009"/><rect x="57" y="24" width="1" height="1" fill="#D56B20"/><rect x="58" y="24" width="7" height="1" fill="#291009"/><rect x="65" y="24" width="2" height="1" fill="#D56B20"/><rect x="67" y="24" width="6" height="1" fill="#291009"/><rect x="73" y="24" width="1" height="1" fill="#D56B20"/><rect x="74" y="24" width="2" height="1" fill="#291009"/><rect x="76" y="24" width="3" height="1" fill="#D56B20"/><rect x="79" y="24" width="2" height="1" fill="#291009"/><rect x="81" y="24" width="8" height="1" fill="#D56B20"/><rect x="89" y="24" width="1" height="1" fill="#291009"/><rect x="0" y="25" width="1" height="1" fill="#291009"/><rect x="1" y="25" width="88" height="1" fill="#963B1F"/><rect x="89" y="25" width="1" height="1" fill="#291009"/><rect x="0" y="26" width="1" height="1" fill="#291009"/><rect x="1" y="26" width="2" height="1" fill="#FCB55A"/><rect x="3" y="26" width="2" height="1" fill="#5A3A1A"/><rect x="5" y="26" width="80" height="1" fill="#FCB55A"/><rect x="85" y="26" width="2" height="1" fill="#5A3A1A"/><rect x="87" y="26" width="2" height="1" fill="#FCB55A"/><rect x="89" y="26" width="1" height="1" fill="#291009"/><rect x="0" y="27" width="1" height="1" fill="#291009"/><rect x="1" y="27" width="2" height="1" fill="#D56B20"/><rect x="3" y="27" width="1" height="1" fill="#5A3A1A"/><rect x="4" y="27" width="1" height="1" fill="#963B1F"/><rect x="5" y="27" width="80" height="1" fill="#D56B20"/><rect x="85" y="27" width="1" height="1" fill="#5A3A1A"/><rect x="86" y="27" width="1" height="1" fill="#963B1F"/><rect x="87" y="27" width="2" height="1" fill="#D56B20"/><rect x="89" y="27" width="1" height="1" fill="#291009"/><rect x="0" y="28" width="1" height="1" fill="#291009"/><rect x="1" y="28" width="15" height="1" fill="#D56B20"/><rect x="16" y="28" width="7" height="1" fill="#963B1F"/><rect x="23" y="28" width="32" height="1" fill="#D56B20"/><rect x="55" y="28" width="8" height="1" fill="#963B1F"/><rect x="63" y="28" width="26" height="1" fill="#D56B20"/><rect x="89" y="28" width="1" height="1" fill="#291009"/><rect x="0" y="29" width="1" height="1" fill="#291009"/><rect x="1" y="29" width="88" height="1" fill="#603218"/><rect x="89" y="29" width="1" height="1" fill="#291009"/><rect x="1" y="30" width="88" height="1" fill="#291009"/></svg><span class="sign-underglow" aria-hidden="true"><i></i><i></i><i></i></span><span class="sign-lantern" aria-hidden="true" style="--w:25;--h:24;--cx:12;--top:0"><svg class="lantern-chain" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 25 24" shape-rendering="crispEdges" aria-hidden="true"><rect x="12" y="0" width="1" height="1" fill="#7A8AB9"/><rect x="12" y="1" width="1" height="1" fill="#5A6A99"/><rect x="12" y="2" width="1" height="1" fill="#7A8AB9"/><rect x="12" y="3" width="1" height="1" fill="#5A6A99"/></svg><span class="lantern-swing"><svg class="lantern-glow" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 25 24" shape-rendering="crispEdges" aria-hidden="true"><g class="flicker"><rect x="7" y="0" width="11" height="1" fill="#FF9F3A" fill-opacity="0.08"/><rect x="5" y="1" width="7" height="1" fill="#FF9F3A" fill-opacity="0.08"/><rect x="12" y="1" width="1" height="1" fill="#FFB547" fill-opacity="0.16"/><rect x="13" y="1" width="7" height="1" fill="#FF9F3A" fill-opacity="0.08"/><rect x="4" y="2" width="4" height="1" fill="#FF9F3A" fill-opacity="0.08"/><rect x="8" y="2" width="9" height="1" fill="#FFB547" fill-opacity="0.16"/><rect x="17" y="2" width="4" height="1" fill="#FF9F3A" fill-opacity="0.08"/><rect x="3" y="3" width="4" height="1" fill="#FF9F3A" fill-opacity="0.08"/><rect x="7" y="3" width="11" height="1" fill="#FFB547" fill-opacity="0.16"/><rect x="18" y="3" width="4" height="1" fill="#FF9F3A" fill-opacity="0.08"/><rect x="3" y="4" width="3" height="1" fill="#FF9F3A" fill-opacity="0.08"/><rect x="6" y="4" width="4" height="1" fill="#FFB547" fill-opacity="0.16"/><rect x="10" y="4" width="5" height="1" fill="#FFD86B" fill-opacity="0.30"/><rect x="15" y="4" width="4" height="1" fill="#FFB547" fill-opacity="0.16"/><rect x="19" y="4" width="3" height="1" fill="#FF9F3A" fill-opacity="0.08"/><rect x="2" y="5" width="3" height="1" fill="#FF9F3A" fill-opacity="0.08"/><rect x="5" y="5" width="3" height="1" fill="#FFB547" fill-opacity="0.16"/><rect x="8" y="5" width="9" height="1" fill="#FFD86B" fill-opacity="0.30"/><rect x="17" y="5" width="3" height="1" fill="#FFB547" fill-opacity="0.16"/><rect x="20" y="5" width="3" height="1" fill="#FF9F3A" fill-opacity="0.08"/><rect x="2" y="6" width="2" height="1" fill="#FF9F3A" fill-opacity="0.08"/><rect x="4" y="6" width="3" height="1" fill="#FFB547" fill-opacity="0.16"/><rect x="7" y="6" width="11" height="1" fill="#FFD86B" fill-opacity="0.30"/><rect x="18" y="6" width="3" height="1" fill="#FFB547" fill-opacity="0.16"/><rect x="21" y="6" width="2" height="1" fill="#FF9F3A" fill-opacity="0.08"/><rect x="1" y="7" width="3" height="1" fill="#FF9F3A" fill-opacity="0.08"/><rect x="4" y="7" width="3" height="1" fill="#FFB547" fill-opacity="0.16"/><rect x="7" y="7" width="11" height="1" fill="#FFD86B" fill-opacity="0.30"/><rect x="18" y="7" width="3" height="1" fill="#FFB547" fill-opacity="0.16"/><rect x="21" y="7" width="3" height="1" fill="#FF9F3A" fill-opacity="0.08"/><rect x="1" y="8" width="3" height="1" fill="#FF9F3A" fill-opacity="0.08"/><rect x="4" y="8" width="2" height="1" fill="#FFB547" fill-opacity="0.16"/><rect x="6" y="8" width="13" height="1" fill="#FFD86B" fill-opacity="0.30"/><rect x="19" y="8" width="2" height="1" fill="#FFB547" fill-opacity="0.16"/><rect x="21" y="8" width="3" height="1" fill="#FF9F3A" fill-opacity="0.08"/><rect x="1" y="9" width="3" height="1" fill="#FF9F3A" fill-opacity="0.08"/><rect x="4" y="9" width="2" height="1" fill="#FFB547" fill-opacity="0.16"/><rect x="6" y="9" width="13" height="1" fill="#FFD86B" fill-opacity="0.30"/><rect x="19" y="9" width="2" height="1" fill="#FFB547" fill-opacity="0.16"/><rect x="21" y="9" width="3" height="1" fill="#FF9F3A" fill-opacity="0.08"/><rect x="1" y="10" width="2" height="1" fill="#FF9F3A" fill-opacity="0.08"/><rect x="3" y="10" width="3" height="1" fill="#FFB547" fill-opacity="0.16"/><rect x="6" y="10" width="13" height="1" fill="#FFD86B" fill-opacity="0.30"/><rect x="19" y="10" width="3" height="1" fill="#FFB547" fill-opacity="0.16"/><rect x="22" y="10" width="2" height="1" fill="#FF9F3A" fill-opacity="0.08"/><rect x="1" y="11" width="3" height="1" fill="#FF9F3A" fill-opacity="0.08"/><rect x="4" y="11" width="2" height="1" fill="#FFB547" fill-opacity="0.16"/><rect x="6" y="11" width="13" height="1" fill="#FFD86B" fill-opacity="0.30"/><rect x="19" y="11" width="2" height="1" fill="#FFB547" fill-opacity="0.16"/><rect x="21" y="11" width="3" height="1" fill="#FF9F3A" fill-opacity="0.08"/><rect x="1" y="12" width="3" height="1" fill="#FF9F3A" fill-opacity="0.08"/><rect x="4" y="12" width="2" height="1" fill="#FFB547" fill-opacity="0.16"/><rect x="6" y="12" width="13" height="1" fill="#FFD86B" fill-opacity="0.30"/><rect x="19" y="12" width="2" height="1" fill="#FFB547" fill-opacity="0.16"/><rect x="21" y="12" width="3" height="1" fill="#FF9F3A" fill-opacity="0.08"/><rect x="1" y="13" width="3" height="1" fill="#FF9F3A" fill-opacity="0.08"/><rect x="4" y="13" width="3" height="1" fill="#FFB547" fill-opacity="0.16"/><rect x="7" y="13" width="11" height="1" fill="#FFD86B" fill-opacity="0.30"/><rect x="18" y="13" width="3" height="1" fill="#FFB547" fill-opacity="0.16"/><rect x="21" y="13" width="3" height="1" fill="#FF9F3A" fill-opacity="0.08"/><rect x="2" y="14" width="2" height="1" fill="#FF9F3A" fill-opacity="0.08"/><rect x="4" y="14" width="3" height="1" fill="#FFB547" fill-opacity="0.16"/><rect x="7" y="14" width="11" height="1" fill="#FFD86B" fill-opacity="0.30"/><rect x="18" y="14" width="3" height="1" fill="#FFB547" fill-opacity="0.16"/><rect x="21" y="14" width="2" height="1" fill="#FF9F3A" fill-opacity="0.08"/><rect x="2" y="15" width="3" height="1" fill="#FF9F3A" fill-opacity="0.08"/><rect x="5" y="15" width="3" height="1" fill="#FFB547" fill-opacity="0.16"/><rect x="8" y="15" width="9" height="1" fill="#FFD86B" fill-opacity="0.30"/><rect x="17" y="15" width="3" height="1" fill="#FFB547" fill-opacity="0.16"/><rect x="20" y="15" width="3" height="1" fill="#FF9F3A" fill-opacity="0.08"/><rect x="3" y="16" width="3" height="1" fill="#FF9F3A" fill-opacity="0.08"/><rect x="6" y="16" width="4" height="1" fill="#FFB547" fill-opacity="0.16"/><rect x="10" y="16" width="5" height="1" fill="#FFD86B" fill-opacity="0.30"/><rect x="15" y="16" width="4" height="1" fill="#FFB547" fill-opacity="0.16"/><rect x="19" y="16" width="3" height="1" fill="#FF9F3A" fill-opacity="0.08"/><rect x="3" y="17" width="4" height="1" fill="#FF9F3A" fill-opacity="0.08"/><rect x="7" y="17" width="11" height="1" fill="#FFB547" fill-opacity="0.16"/><rect x="18" y="17" width="4" height="1" fill="#FF9F3A" fill-opacity="0.08"/><rect x="4" y="18" width="4" height="1" fill="#FF9F3A" fill-opacity="0.08"/><rect x="8" y="18" width="9" height="1" fill="#FFB547" fill-opacity="0.16"/><rect x="17" y="18" width="4" height="1" fill="#FF9F3A" fill-opacity="0.08"/><rect x="5" y="19" width="7" height="1" fill="#FF9F3A" fill-opacity="0.08"/><rect x="12" y="19" width="1" height="1" fill="#FFB547" fill-opacity="0.16"/><rect x="13" y="19" width="7" height="1" fill="#FF9F3A" fill-opacity="0.08"/><rect x="7" y="20" width="11" height="1" fill="#FF9F3A" fill-opacity="0.08"/><rect x="9" y="21" width="7" height="1" fill="#FF9F3A" fill-opacity="0.08"/></g></svg><svg class="lantern-body" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 25 24" shape-rendering="crispEdges" aria-hidden="true"><rect x="12" y="4" width="1" height="1" fill="#4A4A5E"/><rect x="11" y="5" width="1" height="1" fill="#4A4A5E"/><rect x="12" y="5" width="2" height="1" fill="#2A2A3A"/><rect x="10" y="6" width="5" height="1" fill="#2A2A3A"/><rect x="10" y="7" width="1" height="1" fill="#2A2A3A"/><rect x="11" y="7" width="3" height="1" fill="#FFB547"/><rect x="14" y="7" width="1" height="1" fill="#2A2A3A"/><rect x="10" y="8" width="1" height="1" fill="#2A2A3A"/><rect x="11" y="8" width="3" height="1" fill="#FFD86B"/><rect x="14" y="8" width="1" height="1" fill="#2A2A3A"/><rect x="10" y="9" width="1" height="1" fill="#2A2A3A"/><rect x="11" y="9" width="3" height="1" fill="#FFD86B"/><rect x="14" y="9" width="1" height="1" fill="#2A2A3A"/><rect x="10" y="10" width="1" height="1" fill="#2A2A3A"/><rect x="11" y="10" width="3" height="1" fill="#FFD86B"/><rect x="14" y="10" width="1" height="1" fill="#2A2A3A"/><rect x="10" y="11" width="1" height="1" fill="#2A2A3A"/><rect x="11" y="11" width="3" height="1" fill="#FFB547"/><rect x="14" y="11" width="1" height="1" fill="#2A2A3A"/><rect x="10" y="12" width="1" height="1" fill="#4A4A5E"/><rect x="11" y="12" width="4" height="1" fill="#2A2A3A"/><rect x="11" y="13" width="3" height="1" fill="#2A2A3A"/><g class="flicker-core"><rect x="12" y="8" width="1" height="1" fill="#FFF6C8"/><rect x="12" y="9" width="1" height="1" fill="#FFF6C8"/><rect x="12" y="10" width="1" height="1" fill="#FFF6C8"/></g></svg></span></span></span></h1>
					</header>

					<div class="scene-slot">
						<div class="fireflies" aria-hidden="true"><i class="firefly big" style="left:10%;top:30%;animation-duration:14s;animation-delay:-0.0s"></i><i class="firefly" style="left:22%;top:62%;animation-duration:18s;animation-delay:-2.3s"></i><i class="firefly" style="left:35%;top:18%;animation-duration:16s;animation-delay:-4.6s"></i><i class="firefly big" style="left:62%;top:25%;animation-duration:20s;animation-delay:-6.9s"></i><i class="firefly" style="left:74%;top:58%;animation-duration:15s;animation-delay:-9.2s"></i><i class="firefly" style="left:86%;top:36%;animation-duration:19s;animation-delay:-11.5s"></i><i class="firefly big" style="left:48%;top:70%;animation-duration:17s;animation-delay:-13.8s"></i></div>
						<div class="scene-space" aria-hidden="true"></div>
						<div id="scene-dock" class="scene-dock">
							<div class="dock-frame">
								<div id="mascot-scene" class="scene" aria-hidden="true">
									<div id="scene-placeholder" class="scene-placeholder" hidden>animation</div>
								</div>
								<p id="dock-status" class="dock-status">No scan yet</p>
							</div>
						</div>
					</div>
					<div id="scene-sentinel" aria-hidden="true"></div>

					<main>
						<p class="intro">Find security issues and vulnerabilities in your codebase, then review suggested fixes.</p>

						<div class="actions-wrap"><div class="actions">
							<span class="run-wrap run-split-wrap"><span class="run-split"><button id="scan-button" class="pixel-button run-button run-main">Run scan</button><button id="scan-menu-button" class="pixel-button run-button run-caret" aria-haspopup="menu" aria-expanded="false" aria-controls="scan-menu" aria-label="More scan options"><svg class="caret-icon" viewBox="0 0 5 3" shape-rendering="crispEdges" aria-hidden="true"><rect x="0" y="0" width="5" height="1" fill="currentColor"/><rect x="1" y="1" width="3" height="1" fill="currentColor"/><rect x="2" y="2" width="1" height="1" fill="currentColor"/></svg></button></span><span id="scan-menu-pop" class="scan-menu-pop" hidden><span id="scan-menu" class="pixel-menu" role="menu" aria-label="Scan options"><button type="button" class="menu-item" role="menuitem" tabindex="-1" data-action="project">Scan whole project</button><button type="button" class="menu-item" role="menuitem" tabindex="-1" data-action="current" aria-disabled="true" aria-describedby="scan-current-tip">Scan current file</button><button type="button" class="menu-item" role="menuitem" tabindex="-1" data-action="choose">Choose files...</button></span><span id="scan-current-tip" class="pixel-tip menu-tip" role="tooltip">Open a .py, .js, .jsx, .ts, .tsx or .env file to scan it</span></span></span>
							<span class="run-wrap"><button id="dynamic-scan-button" class="pixel-button run-button is-unavailable" aria-disabled="true" aria-describedby="dynamic-scan-tip"><svg class="lock-icon" viewBox="0 0 5 5" shape-rendering="crispEdges" aria-hidden="true" hidden><rect x="1" y="0" width="3" height="1" fill="currentColor"/><rect x="0" y="1" width="1" height="1" fill="currentColor"/><rect x="4" y="1" width="1" height="1" fill="currentColor"/><rect x="0" y="2" width="5" height="1" fill="currentColor"/><rect x="0" y="3" width="2" height="1" fill="currentColor"/><rect x="3" y="3" width="2" height="1" fill="currentColor"/><rect x="0" y="4" width="5" height="1" fill="currentColor"/></svg>Dynamic Scan</button><span id="dynamic-scan-tip" class="pixel-tip" role="tooltip">Checking Docker...</span></span>
						</div></div>

						<!-- Show scanning progress beneath the Run scan button. -->
						<div id="scan-loading" hidden>
							<p id="scan-status" role="status">Scanning your codebase…</p>
							<div id="scan-track" class="health-bar" role="progressbar" aria-label="Scanning your codebase"></div>
							<div class="scan-meta" aria-hidden="true">
								<span>opengrep · trufflehog</span>
								<span id="scan-elapsed">00:00</span>
							</div>
						</div>

						<!-- Scan results. Hidden until results are available. -->
						<div id="scan-results" hidden>
							<section class="panel">
								<h2 class="panel-title">Summary</h2>
								<p id="findings-total"></p>
								<p id="all-clear" class="all-clear" hidden>Nothing dug up. Your code looks clean.</p>
								<p id="fixed-note" class="fixed-note" hidden></p>
								<div id="strip-section">
									<p class="bar-label">Total findings</p>
									<div id="findings-strip" class="health-bar" aria-label="Findings by issue type"></div>
								</div>
								<p id="last-scan" class="fixed-note" hidden></p>
							</section>

							<!-- Files. Hidden until there are files to show. -->
							<section id="files-section" class="panel" hidden>
								<h2 class="panel-title">Files</h2>
								<ul id="files-list" class="panel-list"></ul>
							</section>

							<section id="types-section" class="panel">
								<h2 class="panel-title">Issue types</h2>
								<ul id="findings-list" class="panel-list"></ul>
								<button id="types-toggle" class="types-toggle" hidden></button>
							</section>
						</div>
					</main>

					<script nonce="${nonce}">
						const vscode = acquireVsCodeApi();
						const scanButton = document.getElementById('scan-button');
						const dynamicScanButton = document.getElementById('dynamic-scan-button');

						const dynamicScanTip = document.getElementById('dynamic-scan-tip');
						const dynamicLock = dynamicScanButton.querySelector('.lock-icon');

						// Dynamic Scan stays in the unavailable style until the first Docker check reports back.
						function applyDynamicStatus(checked, available, reason) {
							const unavailable = !checked || !available;
							dynamicScanButton.classList.toggle('is-unavailable', unavailable);
							dynamicLock.toggleAttribute('hidden', !checked || available);
							dynamicScanTip.textContent = checked ? reason : 'Checking Docker...';
							if (unavailable) {
								dynamicScanButton.setAttribute('aria-disabled', 'true');
								dynamicScanButton.setAttribute('aria-describedby', 'dynamic-scan-tip');
							} else {
								dynamicScanButton.removeAttribute('aria-disabled');
								dynamicScanButton.removeAttribute('aria-describedby');
							}
						}

						dynamicScanButton.addEventListener('click', () => {
							if (dynamicScanButton.getAttribute('aria-disabled') === 'true') {
								return;
							}
							vscode.postMessage({ command: 'dynamicScan' });
						});

						// For animating the mascot when scanning or fixing is in progress.
						const mascotScene = document.getElementById('mascot-scene');
						const scenePlaceholder = document.getElementById('scene-placeholder');

						const animations = {
							scan: {
								image: new Image(),
								frames: 111,
								loopStart: 40,
								loopEnd: 74
							},
							fix: {
								image: new Image(),
								frames: 72,
								loopStart: 28,
								loopEnd: 36
							}
						};

						let animationTimer;
						let activeAnimation = null;
						let currentFrame = 1;

						let scanIsRunning = false;
						let fixIsRunning = false;
						let fixingPath = null;

						function makeFixingDots() {
							const dots = document.createElement('span');
							dots.className = 'fix-dots';
							dots.setAttribute('aria-hidden', 'true');
							dots.append(document.createElement('i'), document.createElement('i'), document.createElement('i'));
							return dots;
						}

						function applyBusyState() {
							const busy = scanIsRunning || fixIsRunning;

							scanButton.disabled = busy;
							scanButton.classList.toggle('is-scanning', scanIsRunning);
							dynamicScanButton.disabled = busy;
							scanMenuButton.disabled = busy;
							if (busy) {
								closeScanMenu(false);
							}
							scanButton.textContent = scanIsRunning
								? 'Scanning…'
								: 'Run scan';

							document.querySelectorAll('.fix-button').forEach(button => {
								const isFixing = fixIsRunning && button.dataset.path === fixingPath;
								button.disabled = busy;
								button.classList.toggle('is-fixing', isFixing);
								if (isFixing) {
									button.replaceChildren(makeFixingDots());
									button.title = 'Fixing...';
									button.setAttribute('aria-label', 'Fixing');
								} else {
									button.textContent = 'Fix';
									button.removeAttribute('title');
									button.setAttribute('aria-label', 'Fix ' + button.dataset.path);
								}
							});
						}

						function restoreSleeping() {
							clearInterval(animationTimer);
							animationTimer = undefined;
							activeAnimation = null;

							mascotScene.style.removeProperty('animation');
							mascotScene.style.removeProperty('background-image');
							mascotScene.style.removeProperty('background-size');
							mascotScene.style.removeProperty('background-position');
						}

						function showAnimationFrame() {
							const animation = animations[activeAnimation];
							const position =
								(currentFrame - 1) * 100 / (animation.frames - 1);

							mascotScene.style.backgroundPosition = '0% ' + position + '%';
						}

						function startAnimation(name) {
							const animation = animations[name];

							if (!animation.image.naturalWidth) {
								return;
							}

							if (activeAnimation === name && currentFrame <= animation.loopEnd) {
								return;
							}

							clearInterval(animationTimer);
							activeAnimation = name;
							currentFrame = 1;

							mascotScene.style.animation = 'none';
							mascotScene.style.backgroundImage =
								'url("' + animation.image.src + '")';
							mascotScene.style.backgroundSize =
								'100% ' + (animation.frames * 100) + '%';

							showAnimationFrame();

							animationTimer = setInterval(() => {
								const running = activeAnimation === 'scan'
									? scanIsRunning
									: fixIsRunning;

								if (currentFrame === animation.loopEnd && running) {
									currentFrame = animation.loopStart;
								} else if (currentFrame < animation.frames) {
									currentFrame += 1;
								} else {
									restoreSleeping();
									return;
								}

								showAnimationFrame();
							}, 100);
						}

						animations.scan.image.addEventListener('load', () => {
							if (scanIsRunning) {
								startAnimation('scan');
							}
						});

						animations.fix.image.addEventListener('load', () => {
							if (fixIsRunning) {
								startAnimation('fix');
							}
						});

						// Show the placeholder if the resting sheet is missing.
						const restingImage = new Image();
						restingImage.addEventListener('error', () => {
							scenePlaceholder.hidden = false;
						});
						restingImage.src = '${sceneUris.sleeping}';

						animations.scan.image.src = '${sceneUris.digging}';
						animations.fix.image.src = '${sceneUris.fixing}';

						// Night sparkles: appear one at a time in empty sky, never over content.
						const nightSky = document.querySelector('.night-sky');
						const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
						const sparkleCells = [[2, 0, '#BFE3FF'], [2, 1, '#BFE3FF'], [0, 2, '#BFE3FF'], [1, 2, '#BFE3FF'], [2, 2, '#FFFFFF'], [3, 2, '#BFE3FF'], [4, 2, '#BFE3FF'], [2, 3, '#BFE3FF'], [2, 4, '#BFE3FF']];
						const isNight = () => document.body.classList.contains('vscode-dark');
						const artPixel = () => (window.innerWidth >= 1008 ? 3 : window.innerWidth >= 688 ? 2 : 1) * 2;

						function findEmptySky(size) {
							const margin = 8;
							const blocked = Array.from(document.querySelectorAll('.title-sign, .sign-lantern, .moon, .scene, .intro, .actions, #scan-loading, .panel, .dock-frame, button'))
								.map(el => el.getBoundingClientRect())
								.filter(r => r.width > 0 && r.height > 0);
							const unit = artPixel();
							for (let tries = 0; tries < 30; tries++) {
								const x = Math.floor(Math.random() * (window.innerWidth - size) / unit) * unit;
								const y = Math.floor(Math.random() * (window.innerHeight - size) / unit) * unit;
								const clear = blocked.every(r => x + size + margin < r.left || x - margin > r.right || y + size + margin < r.top || y - margin > r.bottom);
								if (clear) {
									return { x, y };
								}
							}
							return null;
						}

						function addSparkle(isStatic) {
							const size = 5 * artPixel();
							const spot = findEmptySky(size);
							if (!spot) {
								return;
							}
							const svgNS = 'http://www.w3.org/2000/svg';
							const sparkle = document.createElementNS(svgNS, 'svg');
							sparkle.setAttribute('class', isStatic ? 'sparkle static' : 'sparkle');
							sparkle.setAttribute('viewBox', '0 0 5 5');
							sparkle.setAttribute('shape-rendering', 'crispEdges');
							sparkle.style.left = spot.x + 'px';
							sparkle.style.top = spot.y + 'px';
							for (const [cx, cy, fill] of sparkleCells) {
								const cell = document.createElementNS(svgNS, 'rect');
								cell.setAttribute('x', String(cx));
								cell.setAttribute('y', String(cy));
								cell.setAttribute('width', '1');
								cell.setAttribute('height', '1');
								cell.setAttribute('fill', fill);
								sparkle.appendChild(cell);
							}
							if (!isStatic) {
								sparkle.addEventListener('animationend', () => sparkle.remove());
							}
							nightSky.appendChild(sparkle);
						}

						function scheduleSparkle() {
							setTimeout(() => {
								if (isNight() && !reducedMotion.matches && nightSky.querySelectorAll('.sparkle:not(.static)').length < 3) {
									addSparkle(false);
								}
								scheduleSparkle();
							}, 1500 + Math.random() * 2500);
						}

						function placeStaticSparkles() {
							nightSky.querySelectorAll('.sparkle.static').forEach(el => el.remove());
							if (isNight() && reducedMotion.matches) {
								for (let i = 0; i < 3; i++) {
									addSparkle(true);
								}
							}
						}

						let sparkleSettle;
						function onSkyChange() {
							nightSky.querySelectorAll('.sparkle:not(.static):not(.leaving)').forEach(el => el.classList.add('leaving'));
							nightSky.querySelectorAll('.sparkle.static').forEach(el => el.remove());
							clearTimeout(sparkleSettle);
							sparkleSettle = setTimeout(placeStaticSparkles, 250);
						}

						// The moon stays put; it hides whenever text, buttons, panels or the compact bar would cross it.
						const moon = nightSky.querySelector('.moon');
						let moonFrame = 0;
						function updateMoon() {
							moonFrame = 0;
							const m = moon.getBoundingClientRect();
							const covered = Array.from(document.querySelectorAll('.scene, .scene-dock.compact, main > *'))
								.map(el => el.getBoundingClientRect())
								.some(r => r.width > 0 && r.height > 0 && r.left < m.right && r.right > m.left && r.top < m.bottom && r.bottom > m.top);
							moon.classList.toggle('covered', covered);
						}
						function queueMoonUpdate() {
							if (!moonFrame) {
								moonFrame = requestAnimationFrame(updateMoon);
							}
						}
						window.addEventListener('scroll', queueMoonUpdate, { passive: true });
						window.addEventListener('resize', queueMoonUpdate);
						new ResizeObserver(queueMoonUpdate).observe(document.body);
						new MutationObserver(queueMoonUpdate).observe(document.body, { attributes: true, attributeFilter: ['class'], subtree: true });
						updateMoon();

						window.addEventListener('scroll', onSkyChange, { passive: true });
						window.addEventListener('resize', onSkyChange);
						reducedMotion.addEventListener('change', onSkyChange);
						new MutationObserver(onSkyChange).observe(document.body, { attributes: true, attributeFilter: ['class'] });
						setTimeout(placeStaticSparkles, 300);
						scheduleSparkle();

						// Issue type colors: interpolated along these stops by position in the list.
						const colorStops = ['#E75B49', '#D56B20', '#FCB55A', '#B7C93D', '#8EAC28', '#3AAF7A'].map(hex => [
							parseInt(hex.slice(1, 3), 16),
							parseInt(hex.slice(3, 5), 16),
							parseInt(hex.slice(5, 7), 16)
						]);

						function colorAt(index, count) {
							const t = count > 1 ? index / (count - 1) : 0;
							const scaled = t * (colorStops.length - 1);
							const stop = Math.min(Math.floor(scaled), colorStops.length - 2);
							const f = scaled - stop;
							const rgb = colorStops[stop].map((value, channel) => Math.round(value + (colorStops[stop + 1][channel] - value) * f));
							return 'rgb(' + rgb.join(', ') + ')';
						}

						// Underscores and hyphens to spaces, first letter capitalized.
						function displayName(raw) {
							const spaced = raw.replace(/[_-]+/g, ' ').trim();
							return spaced.charAt(0).toUpperCase() + spaced.slice(1);
						}

						// Top 5 issue types unless expanded.
						const visibleTypes = 5;
						let showAllTypes = false;
						const typesToggle = document.getElementById('types-toggle');

						function applyTypesToggle() {
							const items = Array.from(document.querySelectorAll('#findings-list li'));
							items.forEach((item, index) => {
								item.hidden = !showAllTypes && index >= visibleTypes;
							});
							typesToggle.hidden = items.length <= visibleTypes;
							typesToggle.textContent = showAllTypes ? 'Show less' : 'Show all (' + items.length + ')';
							typesToggle.setAttribute('aria-expanded', String(showAllTypes));
						}

						typesToggle.addEventListener('click', () => {
							showAllTypes = !showAllTypes;
							applyTypesToggle();
						});

						// Shrink the sticky scene once the user scrolls past it.
						const sceneDock = document.getElementById('scene-dock');
						// The bar appears when the scene's bottom reaches the bar's height, so it only ever covers the scene it replaces.
						const sceneSentinel = document.getElementById('scene-sentinel');
						let compactBarHeight = 0;
						function measureCompactBar() {
							const wasCompact = sceneDock.classList.contains('compact');
							mascotScene.style.transition = 'none';
							sceneDock.classList.add('compact');
							compactBarHeight = sceneDock.offsetHeight;
							sceneDock.classList.toggle('compact', wasCompact);
							void sceneDock.offsetHeight;
							mascotScene.style.removeProperty('transition');
							document.documentElement.style.scrollPaddingTop = (compactBarHeight + 8) + 'px';
						}
						function updateCompactBar() {
							sceneDock.classList.toggle('compact', sceneSentinel.getBoundingClientRect().top < compactBarHeight);
						}
						measureCompactBar();
						updateCompactBar();
						window.addEventListener('scroll', updateCompactBar, { passive: true });
						window.addEventListener('resize', () => {
							measureCompactBar();
							updateCompactBar();
						});

						function makeBadge(value, color, unit) {
							const badge = document.createElement('span');
							badge.className = 'badge';
							badge.style.color = color;
							badge.setAttribute('aria-label', value + unit);
							const text = document.createElement('span');
							text.className = 'badge-text';
							text.textContent = String(value);
							badge.appendChild(text);
							return badge;
						}

						function makeSeg(on, color) {
							const seg = document.createElement('span');
							seg.className = on ? 'seg on' : 'seg';
							if (color) {
								seg.style.color = color;
							}
							return seg;
						}

						// Number of 8px segments (plus 2px gaps) that fit inside a bar's frame.
						const scanTrack = document.getElementById('scan-track');
						const findingsStrip = document.getElementById('findings-strip');
						const scanResults = document.getElementById('scan-results');
						function segmentCount(bar) {
							const width = bar.clientWidth - 4;
							return Math.max(8, Math.floor((width + 2) / 10));
						}

						// Status text in the compact header bar.
						const dockStatus = document.getElementById('dock-status');
						let resultStatus = 'No scan yet';

						// Splits the total bar between categories by their share of findings (largest remainder),
						// giving every category at least one segment.
						function blocksPerCategory(categories, total, segs) {
							const slots = Math.max(segs, categories.length);
							const exact = categories.map(category => category.count / total * slots);
							const blocks = exact.map(value => Math.max(1, Math.floor(value)));
							let left = slots - blocks.reduce((sum, value) => sum + value, 0);
							const order = exact
								.map((value, index) => ({ index, rest: value - Math.floor(value) }))
								.sort((a, b) => b.rest - a.rest);
							for (let i = 0; left > 0 && order.length > 0; i = (i + 1) % order.length, left--) {
								blocks[order[i].index]++;
							}
							for (let i = blocks.length - 1; left < 0 && i >= 0; i--) {
								while (blocks[i] > 1 && left < 0) {
									blocks[i]--;
									left++;
								}
							}
							return { slots, blocks };
						}

						let lastCategories = [];
						let lastTotal = 0;

						function drawFindingsStrip() {
							findingsStrip.replaceChildren();
							if (lastCategories.length === 0) {
								return;
							}
							const meter = blocksPerCategory(lastCategories, Math.max(lastTotal, 1), segmentCount(findingsStrip));
							findingsStrip.style.setProperty('--vc-segs', String(meter.slots));
							lastCategories.forEach((category, index) => {
								const color = colorAt(index, lastCategories.length);
								for (let i = 0; i < meter.blocks[index]; i++) {
									findingsStrip.appendChild(makeSeg(true, color));
								}
							});
						}

						// Progress segments light up one at a time while scanning.
						let progressTimer;
						function startProgress() {
							let step = 0;
							const tick = () => {
								const segs = segmentCount(scanTrack);
								if (scanTrack.children.length !== segs) {
									scanTrack.style.setProperty('--vc-segs', String(segs));
									scanTrack.replaceChildren(...Array.from({ length: segs }, () => makeSeg(false)));
									step = Math.min(step, segs);
								}
								Array.from(scanTrack.children).forEach((seg, index) => seg.classList.toggle('on', index < step));
								step = (step + 1) % (segs + 1);
							};
							clearInterval(progressTimer);
							tick();
							progressTimer = setInterval(tick, 300);
						}

						// Elapsed time under the progress bar.
						let elapsedTimer;
						function startElapsed() {
							const elapsed = document.getElementById('scan-elapsed');
							const started = Date.now();
							const tick = () => {
								const seconds = Math.floor((Date.now() - started) / 1000);
								elapsed.textContent = String(Math.floor(seconds / 60)).padStart(2, '0') + ':' + String(seconds % 60).padStart(2, '0');
							};
							clearInterval(elapsedTimer);
							tick();
							elapsedTimer = setInterval(tick, 1000);
						}

						// Keep segment sizes matched to the sidebar width.
						new ResizeObserver(() => {
							drawFindingsStrip();
						}).observe(document.querySelector('main'));

						// Adding event listeners for the scan button to send messages to the extension when clicked.
						scanButton.addEventListener('click', () => {
							vscode.postMessage({ command: 'scan' });
						});

						// Scan options menu on the RUN SCAN caret.
						const scanMenuButton = document.getElementById('scan-menu-button');
						const scanMenuPop = document.getElementById('scan-menu-pop');
						const scanMenu = document.getElementById('scan-menu');
						const scanMenuItems = Array.from(scanMenu.querySelectorAll('.menu-item'));
						const currentFileItem = scanMenu.querySelector('[data-action="current"]');

						function openScanMenu(focusIndex) {
							if (scanMenuButton.disabled) {
								return;
							}
							scanMenuPop.hidden = false;
							scanMenuButton.setAttribute('aria-expanded', 'true');
							scanMenuItems[focusIndex].focus();
						}

						function closeScanMenu(returnFocus) {
							if (scanMenuPop.hidden) {
								return;
							}
							scanMenuPop.hidden = true;
							scanMenuButton.setAttribute('aria-expanded', 'false');
							if (returnFocus) {
								scanMenuButton.focus();
							}
						}

						scanMenuButton.addEventListener('click', () => {
							if (scanMenuPop.hidden) {
								openScanMenu(0);
							} else {
								closeScanMenu(false);
							}
						});
						scanMenuButton.addEventListener('keydown', event => {
							if (event.key === 'ArrowDown') {
								event.preventDefault();
								openScanMenu(0);
							} else if (event.key === 'ArrowUp') {
								event.preventDefault();
								openScanMenu(scanMenuItems.length - 1);
							} else if (event.key === 'Escape') {
								closeScanMenu(true);
							}
						});
						scanMenu.addEventListener('keydown', event => {
							const index = scanMenuItems.indexOf(document.activeElement);
							const count = scanMenuItems.length;
							const moves = { ArrowDown: index + 1, ArrowUp: index - 1 + count, Home: 0, End: count - 1 };
							if (event.key in moves) {
								event.preventDefault();
								scanMenuItems[moves[event.key] % count].focus();
							} else if (event.key === 'Escape') {
								event.preventDefault();
								closeScanMenu(true);
							} else if (event.key === 'Tab') {
								closeScanMenu(false);
							}
						});
						scanMenuItems.forEach(item => {
							item.addEventListener('click', () => {
								if (item.getAttribute('aria-disabled') === 'true') {
									return;
								}
								closeScanMenu(true);
								const commands = { project: 'scan', current: 'scanCurrentFile', choose: 'chooseFiles' };
								vscode.postMessage({ command: commands[item.dataset.action] });
							});
						});
						document.addEventListener('pointerdown', event => {
							if (!event.target.closest('.run-split-wrap')) {
								closeScanMenu(false);
							}
						});
						window.addEventListener('blur', () => closeScanMenu(false));

						// "Scan current file" works only while a supported project file is open.
						function applyActiveFile(file) {
							if (file) {
								currentFileItem.removeAttribute('aria-disabled');
								currentFileItem.removeAttribute('aria-describedby');
							} else {
								currentFileItem.setAttribute('aria-disabled', 'true');
								currentFileItem.setAttribute('aria-describedby', 'scan-current-tip');
							}
						}

						// Adding a message listener to receive scan results from the extension and update the webview with the findings summary.
						window.addEventListener('message', event => {
							const message = event.data;

							if (message.type === 'fixState') {
								fixIsRunning = Boolean(message.fixing);

								if (fixIsRunning) {
									startAnimation('fix');
								} else {
									fixingPath = null;
								}

								applyBusyState();
								return;
							}

							if (message.type === 'activeFile') {
								applyActiveFile(message.file);
								return;
							}

							if (message.type === 'dockerStatus') {
								applyDynamicStatus(true, Boolean(message.available), String(message.reason || ''));
								return;
							}

							// Showing scan loading bar and disable the buttons while scanning.
							if (message.type === 'scanState') {
								scanIsRunning = Boolean(message.scanning);

								if (scanIsRunning) {
									startAnimation('scan');
									startElapsed();
									startProgress();
								} else {
									clearInterval(elapsedTimer);
									clearInterval(progressTimer);
								}
								dockStatus.textContent = scanIsRunning ? 'Scanning…' : resultStatus;

								document.getElementById('scan-loading').hidden =
									!scanIsRunning;

								applyBusyState();
								return;
							}

							// Ignoring messages that are not scan results and exiting the listener early.
							if (message.type !== 'scanResults') {
								return;
							}

							const total = document.getElementById('findings-total');
							const list = document.getElementById('findings-list');
							const files = message.summary.files || [];
							const findingCount = message.summary.totalFindings;
							const hasFindings = findingCount > 0;

							scanResults.hidden = false;
							list.replaceChildren();

							const scannedFiles = message.summary.scannedFiles;
							const lastScan = document.getElementById('last-scan');
							lastScan.hidden = false;
							lastScan.textContent = Array.isArray(scannedFiles)
								? 'Last scan: ' + scannedFiles.length + (scannedFiles.length === 1 ? ' file' : ' files')
								: 'Last scan: whole project';

							document.getElementById('all-clear').hidden = hasFindings;
							document.getElementById('strip-section').hidden = !hasFindings;
							document.getElementById('types-section').hidden = !hasFindings;

							// Summary: big number and a short caption.
							const number = document.createElement('span');
							number.className = hasFindings ? 'findings-number' : 'findings-number clean';
							number.textContent = String(findingCount);

							const caption = document.createElement('span');
							caption.textContent = hasFindings
								? (findingCount === 1 ? 'finding' : 'findings') + ' in ' + files.length + (files.length === 1 ? ' file' : ' files')
								: 'findings';

							total.replaceChildren(number, caption);

							// Files fixed and saved since the last scan are trusted, not re-scanned.
							const fixedCount = message.summary.fixedSinceScan || 0;
							const fixedNote = document.getElementById('fixed-note');
							fixedNote.hidden = fixedCount === 0;
							fixedNote.textContent = fixedCount + (fixedCount === 1 ? ' file' : ' files') + ' fixed since last scan · run a scan to confirm';

							resultStatus = findingCount + (findingCount === 1 ? ' finding' : ' findings') + ' · ' + files.length + (files.length === 1 ? ' file' : ' files');
							dockStatus.textContent = scanIsRunning ? 'Scanning…' : resultStatus;

							// Severity isn't in the summary, so most findings first.
							const categories = message.summary.categories
								.slice()
								.sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));

							lastCategories = categories;
							lastTotal = findingCount;
							drawFindingsStrip();

							let position = 0;
							for (const category of categories) {
								const item = document.createElement('li');
								const color = colorAt(position, categories.length);
								position++;

								// Row: color marker, name (rule ID on hover), count badge.
								const marker = document.createElement('span');
								marker.className = 'type-marker';
								marker.style.color = color;

								const name = document.createElement('span');
								name.className = 'type-name';
								name.textContent = displayName(category.name);
								name.title = category.name;

								const count = makeBadge(category.count, color, category.count === 1 ? ' finding' : ' findings');

								item.append(marker, name, count);
								list.appendChild(item);
							}
							applyTypesToggle();

							// Build the files list.
							const filesSection = document.getElementById('files-section');
							const filesList = document.getElementById('files-list');

							filesList.replaceChildren();
							filesSection.hidden = files.length === 0;

							files.forEach((file, fileIndex) => {
								const fileItem = document.createElement('li');

								const fileName = document.createElement('span');
								fileName.className = 'file-name';
								fileName.textContent = file.path.split('/').pop();
								fileName.title = file.path;

								// No per-file severity in the data, so badges follow the gradient by rank.
								const fileCount = makeBadge(file.count, colorAt(fileIndex, files.length), file.count === 1 ? ' issue' : ' issues');

								const fixButton = document.createElement('button');
								fixButton.className = 'pixel-button fix-button';
								fixButton.textContent = 'Fix';
								fixButton.dataset.path = file.path;
								fixButton.setAttribute('aria-label', 'Fix ' + file.path);

								// Ask the extension to fix this file .
								fixButton.addEventListener('click', () => {
									fixingPath = file.path;
									vscode.postMessage({ command: 'fix', file: file.path });
								});

								const filePath = document.createElement('span');
								filePath.className = 'file-path';
								filePath.textContent = file.path;
								filePath.title = file.path;

								const fileText = document.createElement('div');
								fileText.className = 'file-text';
								fileText.append(fileName, filePath);

								fileItem.append(fileText, fileCount, fixButton);
								filesList.appendChild(fileItem);
							});
							applyBusyState();
						});

						// Tell the extension the webview is ready so it can resend saved results.
						vscode.postMessage({ command: 'ready' });
					</script>
				</body>
    		</html>
		`;
	}

	// Update the scan state and tell the webview to show or hide the loading bar.
	private setScanning(scanning: boolean): void {
		this.scanning = scanning;

		this.view?.webview.postMessage({
			type: 'scanState', scanning
		});

		if (!scanning && this.fixedWhileScanning.length > 0) {
			const waiting = this.fixedWhileScanning.splice(0);
			void (async () => {
				for (const uri of waiting) {
					await this.applyFixedFile(uri);
				}
			})();
		}
	}

	// A file with an accepted fix was saved: trust the fix and update the sidebar and findings report.
	public markFixed(uri: vscode.Uri): void {
		if (this.scanning) {
			this.fixedWhileScanning.push(uri);
			return;
		}
		void this.applyFixedFile(uri);
	}

	private async applyFixedFile(uri: vscode.Uri): Promise<void> {
		const projectRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
		const reportFolder = projectRoot ? latestReportsByWorkspace.get(path.resolve(projectRoot)) : undefined;
		if (!projectRoot || !reportFolder || !this.latestSummary) {
			return;
		}

		const relativePath = path.relative(projectRoot, uri.fsPath).split(path.sep).join('/');
		if (!this.latestSummary.files.some(file => file.path === relativePath)) {
			return;
		}

		this.fixedSinceScan.add(relativePath);
		try {
			const summary = await loadReports(reportFolder, this.fixedSinceScan);
			summary.fixedSinceScan = this.fixedSinceScan.size;
			summary.scannedFiles = this.latestSummary.scannedFiles;
			this.latestSummary = summary;
			this.view?.webview.postMessage({
				type: 'scanResults',
				summary
			});
			await writeScanFindings(await ensureReportsFolder(projectRoot), projectRoot, reportFolder, {
				openPreview: false,
				skipFiles: this.fixedSinceScan,
				lastScan: this.lastScan
			});
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			vscode.window.showWarningMessage(`Fix saved, but the findings couldn't be updated: ${message}`);
		}
	}
	// Scans the given files, keeping only the ones Vibe Check can scan inside the open project.
	public async scanUris(uris: readonly vscode.Uri[]): Promise<void> {
		const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
		if (!root) {
			vscode.window.showErrorMessage('No workspace folder is open. Please open a folder and try again.');
			return;
		}
		const files = [...new Set(uris
			.filter(uri => uri.scheme === 'file')
			.map(uri => scannableRelativePath(root, uri.fsPath))
			.filter((file): file is string => file !== undefined))];
		if (files.length === 0) {
			vscode.window.showWarningMessage('Vibe Check can scan .py, .js, .jsx, .ts, .tsx and .env files inside the open project.');
			return;
		}
		await this.scan(files.sort());
	}

	// Lets the user pick supported files from the project, then scans them.
	public async chooseFilesToScan(): Promise<void> {
		const folder = vscode.workspace.workspaceFolders?.[0];
		if (!folder) {
			vscode.window.showErrorMessage('No workspace folder is open. Please open a folder and try again.');
			return;
		}
		const exclude = `**/{${SCAN_SKIP_DIRS.join(',')}}/**`;
		const found = [
			...await vscode.workspace.findFiles(new vscode.RelativePattern(folder, '**/*.{py,js,jsx,ts,tsx}'), exclude),
			...await vscode.workspace.findFiles(new vscode.RelativePattern(folder, '**/.env*'), exclude),
		];
		const files = [...new Set(found
			.map(uri => scannableRelativePath(folder.uri.fsPath, uri.fsPath))
			.filter((file): file is string => file !== undefined))].sort();
		if (files.length === 0) {
			vscode.window.showInformationMessage('No .py, .js, .jsx, .ts, .tsx or .env files found in this project.');
			return;
		}
		const active = vscode.window.activeTextEditor?.document.uri;
		const activeFile = active?.scheme === 'file' ? scannableRelativePath(folder.uri.fsPath, active.fsPath) : undefined;
		const picked = await vscode.window.showQuickPick(
			files.map(file => ({ label: file, picked: file === activeFile })),
			{ canPickMany: true, title: 'Vibe Check: Scan files', placeHolder: 'Choose files to scan (type to search)' }
		);
		if (picked?.length) {
			await this.scan(picked.map(item => item.label));
		}
	}

	// Tells the sidebar whether "Scan current file" can be used.
	public postActiveFile(): void {
		const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
		const active = vscode.window.activeTextEditor?.document.uri;
		const file = root && active?.scheme === 'file' ? scannableRelativePath(root, active.fsPath) : undefined;
		void this.view?.webview.postMessage({ type: 'activeFile', file: file ?? null });
	}

	private get runnerRoot(): string {
		return this.extensionMode === vscode.ExtensionMode.Development
			? path.resolve(this.extensionUri.fsPath, '..', '..')
			: path.join(this.extensionUri.fsPath, 'runtime');
	}

	public refreshDynamicStatus(): Promise<DynamicScanStatus> {
		if (!this.dynamicCheck) {
			this.dynamicCheck = checkDynamicScan(this.runnerRoot)
				.then(status => {
					this.dynamicStatus = status;
					this.postDynamicStatus();
					return status;
				})
				.finally(() => {
					this.dynamicCheck = undefined;
				});
		}
		return this.dynamicCheck;
	}

	private postDynamicStatus(): void {
		if (this.view && this.dynamicStatus) {
			void this.view.webview.postMessage({
				type: 'dockerStatus',
				available: this.dynamicStatus.available,
				reason: this.dynamicStatus.reason
			});
		}
	}

	private async runDynamicScan(): Promise<void> {
	if (this.scanning || this.dynamicStarting) {
		return;
	}

	// Re-check right before starting, since Docker may have stopped since the sidebar last checked.
	this.dynamicStarting = true;
	let status: DynamicScanStatus;
	try {
		status = await this.refreshDynamicStatus();
	} finally {
		this.dynamicStarting = false;
	}
	if (!status.available) {
		vscode.window.showWarningMessage(status.fix);
		return;
	}
	if (this.scanning) {
		return;
	}

	const projectRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
	if (!projectRoot || !vscode.workspace.isTrusted) {
		vscode.window.showErrorMessage('Dynamic scan unavailable. Open a trusted project folder first.');
		return;
	}

	const runnerRoot = this.runnerRoot;
	const runner = path.join(runnerRoot, 'extension', 'zap', 'zap_runner.py');
	this.setScanning(true);
	try {
		await new Promise<void>((resolve, reject) => {
			const usePrebuiltZap = vscode.workspace
				.getConfiguration('vibecheck')
				.get<boolean>('usePrebuiltZap', false);

			execFile(findPython(runnerRoot), [runner, projectRoot], {
				cwd: runnerRoot,
				env: usePrebuiltZap
					? { ...process.env, VIBECHECK_USE_PREBUILT_ZAP: '1' }
					: process.env,
			},
			(error, _stdout, stderr) => {
				if (error) {
						reject(new Error(stderr.trim() || error.message));
						return;
					}
					resolve();
				});
		});

		const reportFolder = await ensureReportsFolder(projectRoot);
		const normalReportFolder = latestReportsByWorkspace.get(path.resolve(projectRoot));
		await writeScanFindings(reportFolder, projectRoot, normalReportFolder);
	} catch (error) {
		console.error('[VibeCheck Dynamic Scan]', error);
		vscode.window.showErrorMessage('Dynamic scan unavailable. See the Debug Console for details.');
	} finally {
		this.setScanning(false);
	}
}
	// Creating Scan function to connect with opengrep and trufflehog runner.py files to scan the codebase for vulnerabilities.
	// files: project-relative paths to scan on their own; without it the whole project is scanned.
	public async scan(files?: string[]) {
		// Preliminary check to ensure that a workspace folder is open.
		const folders = vscode.workspace.workspaceFolders;
		if (!folders || folders.length === 0) {
			vscode.window.showErrorMessage('No workspace folder is open. Please open a folder and try again.');
			return;
		}
		if (files && (files.length === 0 || files.some(file => scannableRelativePath(folders[0].uri.fsPath, path.join(folders[0].uri.fsPath, file)) !== file))) {
			vscode.window.showErrorMessage('Vibe Check can only scan .py, .js, .jsx, .ts, .tsx and .env files inside the open project.');
			return;
		}

		// To prevent second scan from starting while one is already running.
		if (this.scanning) {
			vscode.window.showWarningMessage('A scan is already running.');
			return;
		}
		if (this.fixing) {
			vscode.window.showWarningMessage(
				'Wait for the fix to finish before scanning.'
			);
			return;
		}
		this.setScanning(true);

		// Displaying notification message in Debug Console to indicate that a scan has been requested.
		console.log('Preparing to scan the codebase...');

		// Starting target path at first workspace folder in selected codebase
		const targetPath = folders[0].uri.fsPath;

		// Locates the opengrep runner.py file in the opengrep directory relative to the extension's URI and constructs its file system path.
		let outputPath: string;
		let dockerReportPath: string;
		try {

			outputPath = await ensureReportsFolder(targetPath);
			dockerReportPath = mkdtempSync(
				path.join(realpathSync(os.tmpdir()), 'vibecheck-scan-')
			);
			if (files) {
				writeFileSync(path.join(dockerReportPath, 'include-paths.txt'), includePathsFile('/workspace', files), 'utf8');
			}
		} catch (error) {
			vscode.window.showErrorMessage(`Could not create scan report folder: ${error}`);
			this.setScanning(false);
			return;
		}

		const containerWorkspace = '/workspace';

		// Docker parses --mount as comma-separated fields. Quote the
		// whole source field so commas in a host path stay in the path.
		const mountSource = (hostPath: string): string =>
			`"source=${hostPath.replace(/"/g, '""')}"`;

		const dockerArgs = [
			'run', '--rm',
			'--network', 'none',
			'--memory', '1g',
			'--cpus', '2',
			'--mount', `type=bind,${mountSource(targetPath)},target=${containerWorkspace},readonly`,
			// Hide VibeCheck's own saved reports so old reports aren't scanned as findings.
			'--mount', `type=tmpfs,target=${containerWorkspace}/.vibecheck`,
			'--mount', `type=bind,${mountSource(dockerReportPath)},target=/reports`,
			'vibecheck-scanner:dev',
		];

		const opengrepScanner = spawn('docker', [
			...dockerArgs,
			'timeout', '--kill-after=10s', '5m',
			'python', 'extension/opengrep/runner.py',
			containerWorkspace, '--out', '/reports',
			...(files ? ['--files', ...files] : []),
		]);

		const trufflehogScanner = spawn('docker', [
			...dockerArgs,
			'timeout', '--kill-after=10s', '5m',
			'python', 'extension/trufflehog/trufflehog_runner.py',
			containerWorkspace, '--output', '/reports', '--no-verification',
			...(files ? ['--include-paths', '/reports/include-paths.txt'] : []),
		]);
		// Log the output of the runners to the debug console.
		opengrepScanner.stdout.on('data', data => {
			console.log('[Opengrep]',data.toString().trim());
		});

		trufflehogScanner.stdout.on('data', data => {
			console.log('[Trufflehog]',data.toString().trim());
		});

		// Log diagnostic output, which may include warnings or errors.
		opengrepScanner.stderr.on('data', data => {
			console.error('[Opengrep]',data.toString().trim());
		});
		trufflehogScanner.stderr.on('data', data => {
			console.error('[Trufflehog]',data.toString().trim());
		});

		let runnersCompleted = 0;
		let scanFailed = false;

		// Display a VS Code notification if runners cannot start.
		opengrepScanner.on('error', error => {
			scanFailed = true;
			vscode.window.showErrorMessage(`Could not start Opengrep runner: ${error.message}`);
		});
		trufflehogScanner.on('error', error => {
			scanFailed = true;
			vscode.window.showErrorMessage(`Could not start Trufflehog runner: ${error.message}`);
		});

		const markRunnerCompleted = async () => {
			runnersCompleted++;

			// Wait until both runners have completed.
			if (runnersCompleted !== 2) {
				return;
			}

			try {
				// Both scanners must succeed before loading their reports.
				if (scanFailed) {
					vscode.window.showErrorMessage('Scan failed. Both Opengrep and TruffleHog must complete successfully.');
					return;
				}
				const reports = new Map<string, Record<string, unknown> & { findings: Record<string, unknown>[] }>();
				for (const name of ['findings.json', 'trufflehog_report.json']) {
					const report = JSON.parse(readFileSync(path.join(dockerReportPath, name), 'utf8'));

					if (!Array.isArray(report?.findings)) {
						throw new Error(`${name} is missing its findings list.`);
					}

					for (const finding of report.findings) {
						if (typeof finding?.file !== 'string') {
							throw new Error(`${name} contains a finding without a file path.`);
						}

						const prefix = `${containerWorkspace}/`;
						const relativePath: string = finding.file.startsWith(prefix)
							? finding.file.slice(prefix.length)
							: finding.file;

						if (
							path.posix.isAbsolute(relativePath) ||
							path.win32.isAbsolute(relativePath) ||
							/[:\\\u0000]/.test(relativePath) ||
							relativePath.split('/').some(part => part === '' || part === '.' || part === '..')
						) {
							throw new Error(`${name} contains an invalid project-relative path.`);
						}

						finding.file = relativePath;
					}
					reports.set(name, report);
				}

				// A scan of chosen files keeps the previous findings for every other file.
				const previousFolder = files ? latestReportsByWorkspace.get(path.resolve(targetPath)) : undefined;
				if (files && previousFolder) {
					const scanned = new Set(files);
					const previous = (name: string) => JSON.parse(readFileSync(path.join(previousFolder, name), 'utf8'));
					reports.set('findings.json', mergeOpengrep(previous('findings.json'), reports.get('findings.json')!, scanned));
					reports.set('trufflehog_report.json', mergeTrufflehog(previous('trufflehog_report.json'), reports.get('trufflehog_report.json')!, scanned));
				}
				for (const [name, report] of reports) {
					writeFileSync(path.join(outputPath, name), JSON.stringify(report, null, 2), {
						encoding: 'utf8',
						flag: 'wx',
						mode: 0o600,
					});
				}

				// Re-scanned files are no longer just "fixed since last scan"; a whole-project scan clears every mark.
				if (files) {
					files.forEach(file => this.fixedSinceScan.delete(file));
				} else {
					this.fixedSinceScan.clear();
				}
				this.lastScan = { files, keptPrevious: Boolean(previousFolder) };
				const summary = await loadReports(outputPath, this.fixedSinceScan);
				if (this.fixedSinceScan.size > 0) {
					summary.fixedSinceScan = this.fixedSinceScan.size;
				}
				summary.scannedFiles = files;
				latestReportsByWorkspace.set(path.resolve(targetPath), outputPath);
				// Saves the scan results so they can be shown again later.
				this.latestSummary = summary;

				// Send the results to the sidebar.
				this.view?.webview.postMessage({
					type: 'scanResults',
					summary
				});

				console.log('Combined scan results:', JSON.stringify(summary, null, 2));
				try {
					await writeScanFindings(outputPath, targetPath, outputPath, {
						openPreview: true,
						skipFiles: this.fixedSinceScan,
						lastScan: this.lastScan
					});
				} catch (error) {
					const message = error instanceof Error ? error.message : String(error);
					vscode.window.showWarningMessage(`Scan finished, but the findings file couldn't be written: ${message}`);
				}
			
			} catch (error) {
				const message = error instanceof Error
					? error.message
					: String(error);

				vscode.window.showErrorMessage(
					`Could not load scan results: ${message}`
				);
			} finally {
				this.setScanning(false);
				try {
					rmSync(dockerReportPath, { recursive: true, force: true });
				} catch (error) {
					console.warn('Could not remove temporary Docker scan reports:', error);
				}
			}
		};

		// Closing the Opengrep scanner process and displaying appropriate messages in VS Code.
		opengrepScanner.once('close', (code, signal) => {
			if (code === 0) {
				console.log('Opengrep runner completed. View report at:', path.join(outputPath, 'findings.json'));
			} 
			else {
				scanFailed = true;
				console.error('Opengrep runner failed:', signal ? 'signal ' + signal : 'exit code ' + code);
			}
			void markRunnerCompleted();
		});

		// Closing the Trufflehog scanner process and displaying appropriate messages in VS Code.
		trufflehogScanner.once('close', (code, signal) => {
			if (code === 0 || code === 1) {
				console.log('Trufflehog runner completed. View report at:', path.join(outputPath, 'trufflehog_report.json'));
			} 
			else {
				scanFailed = true;
				console.error('Trufflehog runner failed:', signal ? 'signal ' + signal : 'exit code ' + code);
			}
			void markRunnerCompleted();
		});
	}

	// Fixes a file chosen from the sidebar's files list.
	public async fix(uri: vscode.Uri): Promise<void> {
		if (this.scanning) {
			vscode.window.showWarningMessage(
				'Wait for the scan to finish before fixing.'
			);
			return;
		}

		if (this.fixing) {
			vscode.window.showWarningMessage(
				'A fix is already running.'
			);
			return;
		}

		if (uri.scheme !== 'file') {
			vscode.window.showWarningMessage(
				'Open a saved local file first.'
			);
			return;
		}

		this.fixing = true;
		this.view?.webview.postMessage({
			type: 'fixState',
			fixing: true
		});

		try {
			await fixFile(uri, this.extensionUri.fsPath);
		} catch (error) {
			const message = error instanceof Error
				? error.message
				: String(error);

			vscode.window.showErrorMessage(
				`Could not fix ${path.basename(uri.fsPath)}: ${message}`
			);
		} finally {
			this.fixing = false;
			this.view?.webview.postMessage({
				type: 'fixState',
				fixing: false
			});
		}
	}

	// Fixes a file chosen from the sidebar's files list.
	private async fixFromSidebar(relativePath: string): Promise<void> {
		const folders = vscode.workspace.workspaceFolders;
		if (!folders || folders.length === 0) {
			vscode.window.showErrorMessage('No workspace folder is open.');
			return;
		}

		// Same folder the scan used, so the relative paths line up.
		const projectRoot = folders[0].uri.fsPath;
		const fullPath = path.resolve(projectRoot, relativePath);

		// Security check: refuse paths that point outside the project folder.
		const insideCheck = path.relative(projectRoot, fullPath);
		if (insideCheck.startsWith('..') || path.isAbsolute(insideCheck)) {
			vscode.window.showErrorMessage('VibeCheck will only fix files inside the open project.');
			return;
		}
		
		// Used for triggering fix animation
		await this.fix(vscode.Uri.file(fullPath));
	}
}

// Method called when VibeCheck extension is deactivated.
export function deactivate() {}
