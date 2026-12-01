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

	// Registering the fix diff provider
	registerFixDiff(context);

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
			}
		});

		webviewView.onDidDispose(() => {listener.dispose();});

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
							--vc-bg: var(--vscode-sideBar-background, var(--vscode-editor-background));
							--vc-fg: var(--vscode-foreground);
							--vc-muted: var(--vscode-descriptionForeground);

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
							--vc-panel: #2B211C;
							--vc-panel-hi: color-mix(in srgb, #F4D5AC 8%, transparent);
							--vc-panel-text: var(--vc-fg);
							--vc-panel-muted: var(--vc-muted);
							--vc-card: #3A2C24;
							--vc-card-hover: color-mix(in srgb, #3A2C24 88%, #F4D5AC);
							--vc-bar-bg: #2B211C;
							--vc-row-line: color-mix(in srgb, #F4D5AC 8%, transparent);
							--vc-link: #3AAF7A;
							--vc-clean-text: #47AC73;
							--vc-number: #F4D5AC;
							--vc-number-shadow: #1E1C21;
							--vc-seg-empty: color-mix(in srgb, #3F5B11 40%, transparent);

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
							background: var(--vc-bg);
						}
						body.vscode-light,
						body.vscode-high-contrast-light {
							--vc-panel: #E9C9A0;
							--vc-panel-hi: color-mix(in srgb, #FFFFFF 45%, transparent);
							--vc-panel-text: #291009;
							--vc-panel-muted: color-mix(in srgb, #291009 70%, #F4D5AC);
							--vc-card: #F4D5AC;
							--vc-card-hover: color-mix(in srgb, #F4D5AC 70%, #FFFFFF);
							--vc-bar-bg: #E9C9A0;
							--vc-row-line: color-mix(in srgb, #291009 15%, transparent);
							--vc-link: #277A56;
							--vc-clean-text: #277A56;
							--vc-number: #963B1F;
							--vc-number-shadow: #FCB55A;
							--vc-seg-empty: color-mix(in srgb, #3F5B11 22%, transparent);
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

						/* Header: pixel-art title sign at 2 art pixels per scene pixel, never wider than the scene */
						.header {
							padding-top: 24px;
						}
						.title {
							margin: 0;
							line-height: 0;
							text-align: center;
						}
						.title-sign {
							width: calc(128 * var(--px));
							max-width: 100%;
							height: auto;
						}

						/* Scene slot: keeps the full scene's space so nothing jumps when the bar pins */
						.scene-slot {
							position: relative;
							container-type: inline-size;
							margin: 8px -24px 0;
						}
						.scene-space,
						.scene-dock {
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
							.scene-space, .scene-dock {--vc-scene-w: 320px;}
						}
						@container (min-width: 688px) {
							.scene-space, .scene-dock {--vc-scene-w: 640px;}
						}
						@container (min-width: 1008px) {
							.scene-space, .scene-dock {--vc-scene-w: 960px;}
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
							border: var(--px) solid var(--vc-ink);
							background: var(--vc-panel);
							box-shadow:
								inset var(--px) var(--px) 0 var(--vc-panel-hi),
								var(--px) var(--px) 0 var(--vc-ink);
						}
						.scene-dock.compact .scene {
							width: calc(320px / 3);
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
						.pixel-button:hover:not(:disabled) {
							--vc-face: #2F8A62;
						}
						.pixel-button:active:not(:disabled) {
							transform: translateY(var(--px));
						}
						.pixel-button:focus-visible {
							outline: 1px solid var(--vc-teal);
							outline-offset: 2px;
						}
						.pixel-button:disabled {
							opacity: 0.4;
							cursor: default;
						}
						.pixel-button.is-fixing:disabled {
							--vc-face: #1B5A3F;
							opacity: 1;
							box-shadow: none;
							cursor: progress;
						}

						.actions {
							display: flex;
							flex-wrap: wrap;
							justify-content: center;
							gap: 0.75rem;
							margin-top: 16px;
						}
						.run-button {
							display: block;
							flex: 1 1 10rem;
							min-width: 0;
							max-width: 15rem;
							margin: 0;
							min-height: 2.75rem;
							font-size: 16px;
						}
						.fix-button {
							--vc-step: var(--bpx);
							width: calc(48 * var(--bpx));
							height: calc(13 * var(--bpx));
							padding: 0;
							border-width: var(--bpx);
							box-shadow:
								inset calc(-1 * var(--bpx)) calc(-1 * var(--bpx)) 0 #1B5A3F,
								inset var(--bpx) var(--bpx) 0 #47AC73;
							font-size: calc(8 * var(--bpx));
							text-shadow: var(--bpx) var(--bpx) 0 #1B5A3F;
							justify-self: end;
						}
						.fix-button:active:not(:disabled) {
							transform: translateY(var(--bpx));
							box-shadow:
								inset var(--bpx) var(--bpx) 0 #1B5A3F,
								inset calc(-1 * var(--bpx)) calc(-1 * var(--bpx)) 0 #47AC73;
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
							margin-top: 32px;
						}
						.panel {
							position: relative;
							padding: 24px 12px 12px;
							border: var(--px) solid var(--vc-ink);
							background: var(--vc-panel);
							box-shadow:
								inset var(--px) var(--px) 0 var(--vc-panel-hi),
								var(--px) var(--px) 0 var(--vc-ink);
							color: var(--vc-panel-text);
						}
						.panel + .panel {
							margin-top: 32px;
						}
						.panel-title {
							position: absolute;
							top: -12px;
							left: 8px;
							margin: 0;
							padding: 3px 6px 3px 7px;
							border: var(--px) solid var(--vc-ink);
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
							border: var(--px) solid var(--vc-ink);
							background: var(--vc-card);
						}
						#files-list li + li {
							margin-top: 8px;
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
							outline: 1px solid var(--vc-teal);
							outline-offset: 2px;
						}
					</style>
				</head>

				<body>
					<header class="header">
						<h1 class="title" role="img" aria-label="VibeCheck"><svg class="title-sign" xmlns="http://www.w3.org/2000/svg" viewBox="3 2 64 19" shape-rendering="crispEdges" aria-hidden="true"><rect x="4" y="2" width="62" height="1" fill="#291009"/><rect x="3" y="3" width="1" height="1" fill="#291009"/><rect x="4" y="3" width="62" height="1" fill="#FCB55A"/><rect x="66" y="3" width="1" height="1" fill="#291009"/><rect x="3" y="4" width="1" height="1" fill="#291009"/><rect x="4" y="4" width="4" height="1" fill="#D56B20"/><rect x="8" y="4" width="5" height="1" fill="#963B1F"/><rect x="13" y="4" width="37" height="1" fill="#D56B20"/><rect x="50" y="4" width="6" height="1" fill="#963B1F"/><rect x="56" y="4" width="10" height="1" fill="#D56B20"/><rect x="66" y="4" width="1" height="1" fill="#291009"/><rect x="3" y="5" width="1" height="1" fill="#291009"/><rect x="4" y="5" width="62" height="1" fill="#963B1F"/><rect x="66" y="5" width="1" height="1" fill="#291009"/><rect x="3" y="6" width="1" height="1" fill="#291009"/><rect x="4" y="6" width="62" height="1" fill="#FCB55A"/><rect x="66" y="6" width="1" height="1" fill="#291009"/><rect x="3" y="7" width="1" height="1" fill="#291009"/><rect x="4" y="7" width="62" height="1" fill="#D56B20"/><rect x="66" y="7" width="1" height="1" fill="#291009"/><rect x="3" y="8" width="1" height="1" fill="#291009"/><rect x="4" y="8" width="4" height="1" fill="#D56B20"/><rect x="8" y="8" width="1" height="1" fill="#F4D5AC"/><rect x="9" y="8" width="3" height="1" fill="#D56B20"/><rect x="12" y="8" width="1" height="1" fill="#F4D5AC"/><rect x="13" y="8" width="2" height="1" fill="#D56B20"/><rect x="15" y="8" width="3" height="1" fill="#F4D5AC"/><rect x="18" y="8" width="2" height="1" fill="#D56B20"/><rect x="20" y="8" width="4" height="1" fill="#F4D5AC"/><rect x="24" y="8" width="2" height="1" fill="#D56B20"/><rect x="26" y="8" width="5" height="1" fill="#F4D5AC"/><rect x="31" y="8" width="2" height="1" fill="#D56B20"/><rect x="33" y="8" width="3" height="1" fill="#F4D5AC"/><rect x="36" y="8" width="2" height="1" fill="#D56B20"/><rect x="38" y="8" width="1" height="1" fill="#F4D5AC"/><rect x="39" y="8" width="3" height="1" fill="#D56B20"/><rect x="42" y="8" width="1" height="1" fill="#F4D5AC"/><rect x="43" y="8" width="1" height="1" fill="#D56B20"/><rect x="44" y="8" width="5" height="1" fill="#F4D5AC"/><rect x="49" y="8" width="2" height="1" fill="#D56B20"/><rect x="51" y="8" width="3" height="1" fill="#F4D5AC"/><rect x="54" y="8" width="2" height="1" fill="#D56B20"/><rect x="56" y="8" width="1" height="1" fill="#F4D5AC"/><rect x="57" y="8" width="3" height="1" fill="#D56B20"/><rect x="60" y="8" width="1" height="1" fill="#F4D5AC"/><rect x="61" y="8" width="5" height="1" fill="#D56B20"/><rect x="66" y="8" width="1" height="1" fill="#291009"/><rect x="3" y="9" width="1" height="1" fill="#291009"/><rect x="4" y="9" width="4" height="1" fill="#D56B20"/><rect x="8" y="9" width="1" height="1" fill="#F4D5AC"/><rect x="9" y="9" width="1" height="1" fill="#291009"/><rect x="10" y="9" width="2" height="1" fill="#D56B20"/><rect x="12" y="9" width="1" height="1" fill="#F4D5AC"/><rect x="13" y="9" width="1" height="1" fill="#291009"/><rect x="14" y="9" width="2" height="1" fill="#D56B20"/><rect x="16" y="9" width="1" height="1" fill="#F4D5AC"/><rect x="17" y="9" width="2" height="1" fill="#291009"/><rect x="19" y="9" width="1" height="1" fill="#D56B20"/><rect x="20" y="9" width="1" height="1" fill="#F4D5AC"/><rect x="21" y="9" width="3" height="1" fill="#291009"/><rect x="24" y="9" width="1" height="1" fill="#F4D5AC"/><rect x="25" y="9" width="1" height="1" fill="#D56B20"/><rect x="26" y="9" width="1" height="1" fill="#F4D5AC"/><rect x="27" y="9" width="5" height="1" fill="#291009"/><rect x="32" y="9" width="1" height="1" fill="#F4D5AC"/><rect x="33" y="9" width="1" height="1" fill="#D56B20"/><rect x="34" y="9" width="2" height="1" fill="#291009"/><rect x="36" y="9" width="1" height="1" fill="#F4D5AC"/><rect x="37" y="9" width="1" height="1" fill="#D56B20"/><rect x="38" y="9" width="1" height="1" fill="#F4D5AC"/><rect x="39" y="9" width="1" height="1" fill="#291009"/><rect x="40" y="9" width="2" height="1" fill="#D56B20"/><rect x="42" y="9" width="1" height="1" fill="#F4D5AC"/><rect x="43" y="9" width="1" height="1" fill="#291009"/><rect x="44" y="9" width="1" height="1" fill="#F4D5AC"/><rect x="45" y="9" width="5" height="1" fill="#291009"/><rect x="50" y="9" width="1" height="1" fill="#F4D5AC"/><rect x="51" y="9" width="1" height="1" fill="#D56B20"/><rect x="52" y="9" width="2" height="1" fill="#291009"/><rect x="54" y="9" width="1" height="1" fill="#F4D5AC"/><rect x="55" y="9" width="1" height="1" fill="#D56B20"/><rect x="56" y="9" width="1" height="1" fill="#F4D5AC"/><rect x="57" y="9" width="1" height="1" fill="#291009"/><rect x="58" y="9" width="1" height="1" fill="#D56B20"/><rect x="59" y="9" width="1" height="1" fill="#F4D5AC"/><rect x="60" y="9" width="1" height="1" fill="#D56B20"/><rect x="61" y="9" width="1" height="1" fill="#291009"/><rect x="62" y="9" width="4" height="1" fill="#D56B20"/><rect x="66" y="9" width="1" height="1" fill="#291009"/><rect x="3" y="10" width="1" height="1" fill="#291009"/><rect x="4" y="10" width="4" height="1" fill="#D56B20"/><rect x="8" y="10" width="1" height="1" fill="#F4D5AC"/><rect x="9" y="10" width="1" height="1" fill="#291009"/><rect x="10" y="10" width="2" height="1" fill="#D56B20"/><rect x="12" y="10" width="1" height="1" fill="#F4D5AC"/><rect x="13" y="10" width="1" height="1" fill="#291009"/><rect x="14" y="10" width="2" height="1" fill="#D56B20"/><rect x="16" y="10" width="1" height="1" fill="#F4D5AC"/><rect x="17" y="10" width="1" height="1" fill="#291009"/><rect x="18" y="10" width="2" height="1" fill="#D56B20"/><rect x="20" y="10" width="1" height="1" fill="#F4D5AC"/><rect x="21" y="10" width="1" height="1" fill="#291009"/><rect x="22" y="10" width="2" height="1" fill="#D56B20"/><rect x="24" y="10" width="1" height="1" fill="#F4D5AC"/><rect x="25" y="10" width="1" height="1" fill="#291009"/><rect x="26" y="10" width="1" height="1" fill="#F4D5AC"/><rect x="27" y="10" width="1" height="1" fill="#291009"/><rect x="28" y="10" width="4" height="1" fill="#D56B20"/><rect x="32" y="10" width="1" height="1" fill="#F4D5AC"/><rect x="33" y="10" width="1" height="1" fill="#291009"/><rect x="34" y="10" width="3" height="1" fill="#D56B20"/><rect x="37" y="10" width="1" height="1" fill="#291009"/><rect x="38" y="10" width="1" height="1" fill="#F4D5AC"/><rect x="39" y="10" width="1" height="1" fill="#291009"/><rect x="40" y="10" width="2" height="1" fill="#D56B20"/><rect x="42" y="10" width="1" height="1" fill="#F4D5AC"/><rect x="43" y="10" width="1" height="1" fill="#291009"/><rect x="44" y="10" width="1" height="1" fill="#F4D5AC"/><rect x="45" y="10" width="1" height="1" fill="#291009"/><rect x="46" y="10" width="4" height="1" fill="#D56B20"/><rect x="50" y="10" width="1" height="1" fill="#F4D5AC"/><rect x="51" y="10" width="1" height="1" fill="#291009"/><rect x="52" y="10" width="3" height="1" fill="#D56B20"/><rect x="55" y="10" width="1" height="1" fill="#291009"/><rect x="56" y="10" width="1" height="1" fill="#F4D5AC"/><rect x="57" y="10" width="1" height="1" fill="#291009"/><rect x="58" y="10" width="1" height="1" fill="#F4D5AC"/><rect x="59" y="10" width="1" height="1" fill="#D56B20"/><rect x="60" y="10" width="1" height="1" fill="#291009"/><rect x="61" y="10" width="5" height="1" fill="#D56B20"/><rect x="66" y="10" width="1" height="1" fill="#291009"/><rect x="3" y="11" width="1" height="1" fill="#291009"/><rect x="4" y="11" width="4" height="1" fill="#D56B20"/><rect x="8" y="11" width="1" height="1" fill="#F4D5AC"/><rect x="9" y="11" width="1" height="1" fill="#291009"/><rect x="10" y="11" width="2" height="1" fill="#D56B20"/><rect x="12" y="11" width="1" height="1" fill="#F4D5AC"/><rect x="13" y="11" width="1" height="1" fill="#291009"/><rect x="14" y="11" width="2" height="1" fill="#D56B20"/><rect x="16" y="11" width="1" height="1" fill="#F4D5AC"/><rect x="17" y="11" width="1" height="1" fill="#291009"/><rect x="18" y="11" width="2" height="1" fill="#D56B20"/><rect x="20" y="11" width="4" height="1" fill="#F4D5AC"/><rect x="24" y="11" width="1" height="1" fill="#D56B20"/><rect x="25" y="11" width="1" height="1" fill="#291009"/><rect x="26" y="11" width="4" height="1" fill="#F4D5AC"/><rect x="30" y="11" width="2" height="1" fill="#D56B20"/><rect x="32" y="11" width="1" height="1" fill="#F4D5AC"/><rect x="33" y="11" width="1" height="1" fill="#291009"/><rect x="34" y="11" width="4" height="1" fill="#D56B20"/><rect x="38" y="11" width="5" height="1" fill="#F4D5AC"/><rect x="43" y="11" width="1" height="1" fill="#291009"/><rect x="44" y="11" width="4" height="1" fill="#F4D5AC"/><rect x="48" y="11" width="2" height="1" fill="#D56B20"/><rect x="50" y="11" width="1" height="1" fill="#F4D5AC"/><rect x="51" y="11" width="1" height="1" fill="#291009"/><rect x="52" y="11" width="4" height="1" fill="#D56B20"/><rect x="56" y="11" width="2" height="1" fill="#F4D5AC"/><rect x="58" y="11" width="1" height="1" fill="#D56B20"/><rect x="59" y="11" width="1" height="1" fill="#291009"/><rect x="60" y="11" width="6" height="1" fill="#D56B20"/><rect x="66" y="11" width="1" height="1" fill="#291009"/><rect x="3" y="12" width="1" height="1" fill="#291009"/><rect x="4" y="12" width="4" height="1" fill="#D56B20"/><rect x="8" y="12" width="1" height="1" fill="#F4D5AC"/><rect x="9" y="12" width="1" height="1" fill="#291009"/><rect x="10" y="12" width="2" height="1" fill="#D56B20"/><rect x="12" y="12" width="1" height="1" fill="#F4D5AC"/><rect x="13" y="12" width="1" height="1" fill="#291009"/><rect x="14" y="12" width="2" height="1" fill="#D56B20"/><rect x="16" y="12" width="1" height="1" fill="#F4D5AC"/><rect x="17" y="12" width="1" height="1" fill="#291009"/><rect x="18" y="12" width="2" height="1" fill="#D56B20"/><rect x="20" y="12" width="1" height="1" fill="#F4D5AC"/><rect x="21" y="12" width="3" height="1" fill="#291009"/><rect x="24" y="12" width="1" height="1" fill="#F4D5AC"/><rect x="25" y="12" width="1" height="1" fill="#D56B20"/><rect x="26" y="12" width="1" height="1" fill="#F4D5AC"/><rect x="27" y="12" width="4" height="1" fill="#291009"/><rect x="31" y="12" width="1" height="1" fill="#D56B20"/><rect x="32" y="12" width="1" height="1" fill="#F4D5AC"/><rect x="33" y="12" width="1" height="1" fill="#291009"/><rect x="34" y="12" width="4" height="1" fill="#D56B20"/><rect x="38" y="12" width="1" height="1" fill="#F4D5AC"/><rect x="39" y="12" width="3" height="1" fill="#291009"/><rect x="42" y="12" width="1" height="1" fill="#F4D5AC"/><rect x="43" y="12" width="1" height="1" fill="#291009"/><rect x="44" y="12" width="1" height="1" fill="#F4D5AC"/><rect x="45" y="12" width="4" height="1" fill="#291009"/><rect x="49" y="12" width="1" height="1" fill="#D56B20"/><rect x="50" y="12" width="1" height="1" fill="#F4D5AC"/><rect x="51" y="12" width="1" height="1" fill="#291009"/><rect x="52" y="12" width="4" height="1" fill="#D56B20"/><rect x="56" y="12" width="1" height="1" fill="#F4D5AC"/><rect x="57" y="12" width="1" height="1" fill="#291009"/><rect x="58" y="12" width="1" height="1" fill="#F4D5AC"/><rect x="59" y="12" width="7" height="1" fill="#D56B20"/><rect x="66" y="12" width="1" height="1" fill="#291009"/><rect x="3" y="13" width="1" height="1" fill="#291009"/><rect x="4" y="13" width="5" height="1" fill="#D56B20"/><rect x="9" y="13" width="1" height="1" fill="#F4D5AC"/><rect x="10" y="13" width="1" height="1" fill="#D56B20"/><rect x="11" y="13" width="1" height="1" fill="#F4D5AC"/><rect x="12" y="13" width="1" height="1" fill="#D56B20"/><rect x="13" y="13" width="1" height="1" fill="#291009"/><rect x="14" y="13" width="2" height="1" fill="#D56B20"/><rect x="16" y="13" width="1" height="1" fill="#F4D5AC"/><rect x="17" y="13" width="1" height="1" fill="#291009"/><rect x="18" y="13" width="2" height="1" fill="#D56B20"/><rect x="20" y="13" width="1" height="1" fill="#F4D5AC"/><rect x="21" y="13" width="1" height="1" fill="#291009"/><rect x="22" y="13" width="2" height="1" fill="#D56B20"/><rect x="24" y="13" width="1" height="1" fill="#F4D5AC"/><rect x="25" y="13" width="1" height="1" fill="#291009"/><rect x="26" y="13" width="1" height="1" fill="#F4D5AC"/><rect x="27" y="13" width="1" height="1" fill="#291009"/><rect x="28" y="13" width="4" height="1" fill="#D56B20"/><rect x="32" y="13" width="1" height="1" fill="#F4D5AC"/><rect x="33" y="13" width="1" height="1" fill="#291009"/><rect x="34" y="13" width="2" height="1" fill="#D56B20"/><rect x="36" y="13" width="1" height="1" fill="#F4D5AC"/><rect x="37" y="13" width="1" height="1" fill="#D56B20"/><rect x="38" y="13" width="1" height="1" fill="#F4D5AC"/><rect x="39" y="13" width="1" height="1" fill="#291009"/><rect x="40" y="13" width="2" height="1" fill="#D56B20"/><rect x="42" y="13" width="1" height="1" fill="#F4D5AC"/><rect x="43" y="13" width="1" height="1" fill="#291009"/><rect x="44" y="13" width="1" height="1" fill="#F4D5AC"/><rect x="45" y="13" width="1" height="1" fill="#291009"/><rect x="46" y="13" width="4" height="1" fill="#D56B20"/><rect x="50" y="13" width="1" height="1" fill="#F4D5AC"/><rect x="51" y="13" width="1" height="1" fill="#291009"/><rect x="52" y="13" width="2" height="1" fill="#D56B20"/><rect x="54" y="13" width="1" height="1" fill="#F4D5AC"/><rect x="55" y="13" width="1" height="1" fill="#D56B20"/><rect x="56" y="13" width="1" height="1" fill="#F4D5AC"/><rect x="57" y="13" width="1" height="1" fill="#291009"/><rect x="58" y="13" width="1" height="1" fill="#D56B20"/><rect x="59" y="13" width="1" height="1" fill="#F4D5AC"/><rect x="60" y="13" width="6" height="1" fill="#D56B20"/><rect x="66" y="13" width="1" height="1" fill="#291009"/><rect x="3" y="14" width="1" height="1" fill="#291009"/><rect x="4" y="14" width="6" height="1" fill="#D56B20"/><rect x="10" y="14" width="1" height="1" fill="#F4D5AC"/><rect x="11" y="14" width="1" height="1" fill="#D56B20"/><rect x="12" y="14" width="1" height="1" fill="#291009"/><rect x="13" y="14" width="2" height="1" fill="#D56B20"/><rect x="15" y="14" width="3" height="1" fill="#F4D5AC"/><rect x="18" y="14" width="2" height="1" fill="#D56B20"/><rect x="20" y="14" width="4" height="1" fill="#F4D5AC"/><rect x="24" y="14" width="1" height="1" fill="#D56B20"/><rect x="25" y="14" width="1" height="1" fill="#291009"/><rect x="26" y="14" width="5" height="1" fill="#F4D5AC"/><rect x="31" y="14" width="2" height="1" fill="#D56B20"/><rect x="33" y="14" width="3" height="1" fill="#F4D5AC"/><rect x="36" y="14" width="1" height="1" fill="#D56B20"/><rect x="37" y="14" width="1" height="1" fill="#291009"/><rect x="38" y="14" width="1" height="1" fill="#F4D5AC"/><rect x="39" y="14" width="1" height="1" fill="#291009"/><rect x="40" y="14" width="2" height="1" fill="#D56B20"/><rect x="42" y="14" width="1" height="1" fill="#F4D5AC"/><rect x="43" y="14" width="1" height="1" fill="#291009"/><rect x="44" y="14" width="5" height="1" fill="#F4D5AC"/><rect x="49" y="14" width="2" height="1" fill="#D56B20"/><rect x="51" y="14" width="3" height="1" fill="#F4D5AC"/><rect x="54" y="14" width="1" height="1" fill="#D56B20"/><rect x="55" y="14" width="1" height="1" fill="#291009"/><rect x="56" y="14" width="1" height="1" fill="#F4D5AC"/><rect x="57" y="14" width="1" height="1" fill="#291009"/><rect x="58" y="14" width="2" height="1" fill="#D56B20"/><rect x="60" y="14" width="1" height="1" fill="#F4D5AC"/><rect x="61" y="14" width="5" height="1" fill="#D56B20"/><rect x="66" y="14" width="1" height="1" fill="#291009"/><rect x="3" y="15" width="1" height="1" fill="#291009"/><rect x="4" y="15" width="7" height="1" fill="#D56B20"/><rect x="11" y="15" width="1" height="1" fill="#291009"/><rect x="12" y="15" width="4" height="1" fill="#D56B20"/><rect x="16" y="15" width="3" height="1" fill="#291009"/><rect x="19" y="15" width="2" height="1" fill="#D56B20"/><rect x="21" y="15" width="4" height="1" fill="#291009"/><rect x="25" y="15" width="2" height="1" fill="#D56B20"/><rect x="27" y="15" width="5" height="1" fill="#291009"/><rect x="32" y="15" width="2" height="1" fill="#D56B20"/><rect x="34" y="15" width="3" height="1" fill="#291009"/><rect x="37" y="15" width="2" height="1" fill="#D56B20"/><rect x="39" y="15" width="1" height="1" fill="#291009"/><rect x="40" y="15" width="3" height="1" fill="#D56B20"/><rect x="43" y="15" width="1" height="1" fill="#291009"/><rect x="44" y="15" width="1" height="1" fill="#D56B20"/><rect x="45" y="15" width="5" height="1" fill="#291009"/><rect x="50" y="15" width="2" height="1" fill="#D56B20"/><rect x="52" y="15" width="3" height="1" fill="#291009"/><rect x="55" y="15" width="2" height="1" fill="#D56B20"/><rect x="57" y="15" width="1" height="1" fill="#291009"/><rect x="58" y="15" width="3" height="1" fill="#D56B20"/><rect x="61" y="15" width="1" height="1" fill="#291009"/><rect x="62" y="15" width="4" height="1" fill="#D56B20"/><rect x="66" y="15" width="1" height="1" fill="#291009"/><rect x="3" y="16" width="1" height="1" fill="#291009"/><rect x="4" y="16" width="62" height="1" fill="#963B1F"/><rect x="66" y="16" width="1" height="1" fill="#291009"/><rect x="3" y="17" width="1" height="1" fill="#291009"/><rect x="4" y="17" width="62" height="1" fill="#FCB55A"/><rect x="66" y="17" width="1" height="1" fill="#291009"/><rect x="3" y="18" width="1" height="1" fill="#291009"/><rect x="4" y="18" width="10" height="1" fill="#D56B20"/><rect x="14" y="18" width="5" height="1" fill="#963B1F"/><rect x="19" y="18" width="35" height="1" fill="#D56B20"/><rect x="54" y="18" width="5" height="1" fill="#963B1F"/><rect x="59" y="18" width="7" height="1" fill="#D56B20"/><rect x="66" y="18" width="1" height="1" fill="#291009"/><rect x="3" y="19" width="1" height="1" fill="#291009"/><rect x="4" y="19" width="62" height="1" fill="#603218"/><rect x="66" y="19" width="1" height="1" fill="#291009"/><rect x="4" y="20" width="62" height="1" fill="#291009"/></svg></h1>
					</header>

					<div class="scene-slot">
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

						<div class="actions">
							<button id="scan-button" class="pixel-button run-button">Run scan</button>
							<button id="dynamic-scan-button" class="pixel-button run-button">Dynamic Scan</button>
						</div>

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

						dynamicScanButton.addEventListener('click', () => {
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

						function applyBusyState() {
							const busy = scanIsRunning || fixIsRunning;

							scanButton.disabled = busy;
							dynamicScanButton.disabled = busy;
							scanButton.textContent = scanIsRunning
								? 'Scanning…'
								: 'Run scan';

							document.querySelectorAll('.fix-button').forEach(button => {
								const isFixing = fixIsRunning && button.dataset.path === fixingPath;
								button.disabled = busy;
								button.classList.toggle('is-fixing', isFixing);
								button.textContent = isFixing ? 'Fixing…' : 'Fix';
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
						new IntersectionObserver(([entry]) => {
							sceneDock.classList.toggle('compact', !entry.isIntersecting && entry.boundingClientRect.top < 0);
						}).observe(document.getElementById('scene-sentinel'));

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
			this.latestSummary = summary;
			this.view?.webview.postMessage({
				type: 'scanResults',
				summary
			});
			await writeScanFindings(await ensureReportsFolder(projectRoot), projectRoot, reportFolder, {
				openPreview: false,
				skipFiles: this.fixedSinceScan
			});
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			vscode.window.showWarningMessage(`Fix saved, but the findings couldn't be updated: ${message}`);
		}
	}
	private async runDynamicScan(): Promise<void> {
	if (this.scanning) {
		return;
	}

	const projectRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
	if (!projectRoot || !vscode.workspace.isTrusted) {
		vscode.window.showErrorMessage('Dynamic scan unavailable. Open a trusted project folder first.');
		return;
	}

	const runnerRoot = this.extensionMode === vscode.ExtensionMode.Development
		? path.resolve(this.extensionUri.fsPath, '..', '..')
		: path.join(this.extensionUri.fsPath, 'runtime');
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
	public async scan() {
		// Preliminary check to ensure that a workspace folder is open.
		const folders = vscode.workspace.workspaceFolders;
		if (!folders || folders.length === 0) {
			vscode.window.showErrorMessage('No workspace folder is open. Please open a folder and try again.');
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
		]);

		const trufflehogScanner = spawn('docker', [
			...dockerArgs,
			'timeout', '--kill-after=10s', '5m',
			'python', 'extension/trufflehog/trufflehog_runner.py',
			containerWorkspace, '--output', '/reports', '--no-verification',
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

					writeFileSync(path.join(outputPath, name), JSON.stringify(report, null, 2), {
						encoding: 'utf8',
						flag: 'wx',
						mode: 0o600,
					});
				}

				const summary = await loadReports(outputPath);
				latestReportsByWorkspace.set(path.resolve(targetPath), outputPath);
				this.fixedSinceScan.clear();
				// Saves the scan results so they can be shown again later.
				this.latestSummary = summary;

				// Send the results to the sidebar.
				this.view?.webview.postMessage({
					type: 'scanResults',
					summary
				});

				console.log('Combined scan results:', JSON.stringify(summary, null, 2));
				try {
					await writeScanFindings(outputPath, targetPath);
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
