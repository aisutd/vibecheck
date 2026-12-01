// Imports 'vscode' module that contains VS Code extension API and reference it with the alias vscode in your code below
import * as vscode from 'vscode';
import { execFile } from "child_process";
import { registerFixDiff, showFix, pendingRescan } from "./fixDiff";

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

	const provider = new VibeCheckSidebar(context.extensionUri);

	context.subscriptions.push(
		vscode.window.registerWebviewViewProvider(VibeCheckSidebar.viewType, provider)
	);

	// Method for scanning codebase using opengrep and trufflehog
	context.subscriptions.push(
		vscode.commands.registerCommand('vibecheck.scan', () => provider.scan())
	);

	// Registering the fix diff provider
	registerFixDiff(context);

	// Re-scan after a file with an accepted fix is saved.
	context.subscriptions.push(
		vscode.workspace.onDidSaveTextDocument(document => {
			if (pendingRescan.delete(document.uri.fsPath)) {
				provider.requestRescan();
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

	// A re-scan requested while a scan or fix was running.
	private rescanQueued = false;

	// Used to trigger animation when fixing set to true
	private fixing = false;

	// Constructor for the VibeCheckSidebar class that takes an extensionUri parameter and assigns it to a private member variable
	constructor(private readonly extensionUri: vscode.Uri) {}
	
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
		
		// Resting image when scan is not running.
		const restingUri = webviewView.webview.asWebviewUri(
			vscode.Uri.joinPath(this.extensionUri, 'media', 'resting.png')
		);

		// Dig animation when scan is running.
		const digUri = webviewView.webview.asWebviewUri(
			vscode.Uri.joinPath(this.extensionUri, 'media', 'scan.png')
		);

		// Fix animation when clicking fix button
		const fixUri = webviewView.webview.asWebviewUri(
			vscode.Uri.joinPath(this.extensionUri, 'media', 'fix.png')
		);

		// HTML content for the webview.
		webviewView.webview.html = `
			<!DOCTYPE html>
			<html lang="en">
				<head>
					<meta charset="UTF-8">
					<meta name="viewport" content="width=device-width, initial-scale=1.0">
					<title>VibeCheck</title>

					<!-- Adding CSS styles for the webview -->
					<style>
						body {
							padding: 16px;
							font-family: var(--vscode-font-family);
							font-size: var(--vscode-font-size);
							color: var(--vscode-foreground);
							background: var(--vscode-sideBar-background);
						}
						p {
							line-height: 1.5;
						}
						/* Styling for the action buttons in the webview */
						.actions {
							display: flex;
							flex-direction: column;
							align-items: center;
							gap: 10px;
							margin-top: 16px;
						}
						.actions button {
							box-sizing: border-box;
							width:100%;
							max-width: 320px;
							height: 25px;
							padding: 0 12px;
							border: 1px solid transparent;
							border-radius: 6px;
							font: inherit;
							cursor: pointer;
							background: #32B985;
							color: #10251C;
						}
						.actions button:hover {
                			background: #40C995;
          	  			}
            			.actions button:focus-visible {
                			outline: 2px solid var(--vscode-focusBorder);
                			outline-offset: 2px;
            			}
            			.actions button[hidden] {
                			display: none;
            			}
						.actions button:disabled {
							opacity: 0.5;
							cursor: not-allowed;
						}
						/* Styling for the findings list and its elements */
						.findings-header {
							display: flex;
							justify-content: space-between;
							padding: 0;
							margin-bottom: 10px;
							font-size: 12px;
							color: var(--vscode-descriptionForeground);
						}
						#findings-list {
							padding: 0;
							margin: 0;
						}
						#findings-list li {
							list-style: none;
							position: relative;
							isolation: isolate;
							box-sizing: border-box;
							min-height: 44px;
							padding: 12px 10px;
							margin: 0 0 8px;
						}
						.finding-label {
							display: flex;
							align-items: center;
							justify-content: space-between;
							gap: 14px;
							font-size: 14px;
							line-height: 1.45;
						}
						.finding-name {
							min-width: 0;
							overflow-wrap: anywhere;
						}
						.finding-count {
							flex-shrink: 0;
							font-weight: 600;
							font-variant-numeric: tabular-nums;
						}
						.finding-bar {
							position: absolute;
							top: 0;
							bottom: 0;
							left: 0;
							z-index: -1;
							border-radius: 3px;
							background: #D97879;
							opacity: 0.17;
						}
						#findings-total {
							display: flex;
							align-items: baseline;
							flex-wrap: wrap;
							gap: 8px;
							margin: 16px 0 20px;
						}
						.findings-number {
							font-size: 25px;
							font-weight: 600;
							line-height: 1;
							font-variant-numeric: tabular-nums;
						}
						#scan-results {
							margin-top: 28px;
						}
						#scan-results .actions {
							margin-top: 28px;
						}
						/* Styling for the summary horizontal bar chart and its elements */
						.distribution-caption {
							font-size: 12px;
							color: var(--vscode-descriptionForeground);
							margin: 0 0 6px;
						}
						/* Hides the findings strip and header when there are no findings to display */
						#findings-strip[hidden] {
							display: none;
						}
						.findings-header[hidden] {
							display: none;
						}
						#findings-strip {
							display: flex;
							height: 14px;
							border-radius: 4px;
							overflow: hidden;
							margin-bottom: 20px;
						}
						.finding-swatch {
							width: 8px;
							height: 8px;
							border-radius: 2px;
							flex-shrink: 0;
						}
						.finding-name {
							flex: 1;
							min-width: 0;
							overflow-wrap: anywhere;
						}
					    /* For the files list with a Fix button */
						#files-section {
							margin-top: 24px;
						}
						#files-section[hidden] {
							display: none;
						}
						#files-list {
							padding: 0;
							margin: 0;
						}
						#files-list li {
							list-style: none;
							display: flex;
							align-items: center;
							gap: 10px;
							box-sizing: border-box;
							min-height: 40px;
							padding: 8px 10px;
							margin: 0 0 8px;
							border-radius: 3px;
							background: var(--vscode-editorWidget-background);
						}
						.file-name {
							flex: 1;
							min-width: 0;
							overflow-wrap: anywhere;
							font-size: 14px;
						}
						.file-count {
							flex-shrink: 0;
							font-size: 12px;
							color: var(--vscode-descriptionForeground);
							font-variant-numeric: tabular-nums;
						}
						.fix-button {
							flex-shrink: 0;
							height: 22px;
							padding: 0 12px;
							border: 1px solid transparent;
							border-radius: 6px;
							font: inherit;
							font-size: 12px;
							cursor: pointer;
							background: #32B985;
							color: #10251C;
						}
						.fix-button:hover {
							background: #40C995;
						}
						.fix-button:focus-visible {
							outline: 2px solid var(--vscode-focusBorder);
							outline-offset: 2px;
						}
						/* Styling for the scan progress bar and its elements */
						#scan-loading {
							width: 100%;
							max-width: 320px;
							margin: 24px auto 0;
						}
						#scan-status {
							margin: 0 0 10px;
							font-size: 12px;
						}
						.scan-track {
							height: 8px;
							background: rgba(50, 185, 133, 0.15);
							border-radius: 4px;
							overflow: hidden;
						}
						.scan-moving-bar {
							width: 35%;
							height: 100%;
							background: #32B985;
							border-radius: 4px;
							animation: scan-slide 1.6s ease-in-out infinite;
						}
						@keyframes scan-slide {
							from {transform: translateX(-100%);}
							to {transform: translateX(286%);}
						}
						@media (prefers-reduced-motion: reduce) {
							.scan-moving-bar {animation: none; transform: translateX(93%);}
						}
						.resting-scene {
							width: 100%;
							max-width: 320px;
							aspect-ratio: 320 / 144;
							margin: 16px auto 0;
							background-image: url('${restingUri}');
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
					</style>
				</head>

				<body>
					<img 
						src="${logoUri}" 
						alt="VibeCheck" 
						style="width: 240px; max-width: 100%; height: auto;"
					>
					<p>Find security issues and vulnerabilities in your codebase, then review suggested fixes.</p>
					
					<div class = "actions">
            			<button id = "scan-button">Run scan</button>
        			</div>

					<div id="mascot-scene" class="resting-scene" aria-hidden="true"></div>

					<!-- Show scanning progress beneath the Run scan button. -->
					<div id="scan-loading" hidden>
						<p id="scan-status" role="status">Scanning your codebase…</p>

						<div class="scan-track"
							role="progressbar"
							aria-label="Scanning your codebase">
							<div class="scan-moving-bar"></div>
						</div>
					</div>

					<!-- Section to display summarized horizontal bar chart and findings with their counts. Hidden by default until scan results are available. -->
					<section id="scan-results" hidden>
						<h2>Scan results</h2>
						<p id = "findings-total"></p>
						<p class = "distribution-caption">Total findings</p>
						<div id = "findings-strip" aria-label = "Findings by issue type"></div>
						<div class = "findings-header">
							<span>Issue type</span>
							<span>Count</span>
						</div>
						<ul id="findings-list"></ul>

						<!-- Files Hidden until there are files to show. -->
						<div id="files-section" hidden>
							<div class="findings-header">
								<span>File</span>
							</div>
							<ul id="files-list"></ul>
						</div>
					</section>

					<!-- Adding listener for button clicks to trigger scan edit command -->
					<script>
						const vscode = acquireVsCodeApi();
						const scanButton = document.getElementById('scan-button');

						// For animating the mascot when scanning is in progress.
						const mascotScene = document.getElementById('mascot-scene');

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

						function applyBusyState() {
							const busy = scanIsRunning || fixIsRunning;

							scanButton.disabled = busy;
							scanButton.textContent = scanIsRunning
								? 'Scanning…'
								: 'Run scan';

							document.querySelectorAll('.fix-button').forEach(button => {
								button.disabled = busy;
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

						animations.scan.image.src = '${digUri}';
						animations.fix.image.src = '${fixUri}';

						// Predefined colors for different issue types in the findings summary.
						const issueColors = ['#809FE3', '#D97879', '#B19ADD', '#D8AC67', '#78B7C5', '#CF91B3', '#A3D9A5', '#E0B0FF', '#FFB347', '#FF6961', '#77DD77', '#CBAACB', '#FDFD96', '#AEC6CF', '#FFDAB9'];

						// Map to store the assigned color for each unique issue type based on its scanner and name.
						const colorByIssue = new Map();

						function getIssueColor(category) {
							const key = category.scanner + ':' + category.name;

							if (!colorByIssue.has(key)) {
								const color = issueColors[colorByIssue.size % issueColors.length];
								colorByIssue.set(key, color);
							}
							
							return colorByIssue.get(key);
						}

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
								}

								applyBusyState();
								return;
							}

							// Showing scan loading bar and disable the buttons while scanning.
							if (message.type === 'scanState') {
								scanIsRunning = Boolean(message.scanning);

								if (scanIsRunning) {
									startAnimation('scan');
								}

								document.getElementById('scan-loading').hidden =
									!scanIsRunning;

								applyBusyState();
								return;
							}

							// Ignoring messages that are not scan results and exiting the listener early.
							if (message.type !== 'scanResults') {
								return;
							}

							const results = document.getElementById('scan-results');
							const total = document.getElementById('findings-total');
							const list = document.getElementById('findings-list');

							// Show the scan results section and clear any previous findings.
							results.hidden = false;
							list.replaceChildren();

							// Hides the findings strip and header when there are no findings to display. Replaces the findings strip with a new one to ensure it is empty before adding new segments.
							const strip = document.getElementById('findings-strip');
							strip.replaceChildren();

							// Evaluates whether findings exist. Strip remains hidden if there are no findings, and the findings header is also hidden. If findings exist, the findings strip and header are shown.
							const hasFindings = message.summary.totalFindings > 0;
							strip.hidden = !hasFindings;

							document.querySelector('.distribution-caption').hidden = !hasFindings;
							document.querySelector('.findings-header').hidden = !hasFindings;

							const findingCount = message.summary.totalFindings;

							const number = document.createElement('span');
							number.className = 'findings-number';
							number.textContent = String(findingCount);

							const caption = document.createElement('span');
							caption.textContent = findingCount === 1
								? 'finding detected'
								: 'findings detected';

							total.replaceChildren(number, caption);

							// Loop through each category of findings and create a list item with a colored bar, label, and count for each finding type.
							for (const category of message.summary.categories) {
								// Create a list item for each finding category, colored bar representing the share of findings.
								const item = document.createElement('li');
								const color = getIssueColor(category);
								const percentage = category.count / message.summary.totalFindings * 100;

								// Create a segment for the findings strip that represents the share of findings for this category.
								const segment = document.createElement('div');
								segment.style.width = percentage + '%';
								segment.style.background = color;
								segment.setAttribute('aria-label', category.name + ': ' + category.count + ' findings');
								strip.appendChild(segment);

								// For small colored square in findings list.
								const swatch = document.createElement('span');
								swatch.className = 'finding-swatch';
								swatch.style.background = color;
								swatch.setAttribute('aria-hidden', 'true');

								// Adding label, name, and count for each finding category in the findings list. Capitalizing first character for readability.
								const label = document.createElement('div');
								label.className = 'finding-label';
								const readableName = category.name.replace(/-/g, ' ');
								const displayName = readableName.charAt(0).toUpperCase() + readableName.slice(1);
								const name = document.createElement('span');
								name.className = 'finding-name';
								name.textContent = displayName;
								
								// Adding count for each finding category in the findings list.
								const count = document.createElement('span');
								count.className = 'finding-count';
								count.textContent = String(category.count);
								count.setAttribute('aria-label', category.count + ' findings');

								label.append(swatch, name, count);

								const bar = document.createElement('div');
								bar.className = 'finding-bar';
								bar.style.width = percentage + '%';
								bar.style.background = color;
								bar.setAttribute('aria-hidden', 'true');

								item.append(bar, label);
								list.appendChild(item);
							}

							// Build the files list.
							const filesSection = document.getElementById('files-section');
							const filesList = document.getElementById('files-list');
							const files = message.summary.files || [];

							filesList.replaceChildren();
							filesSection.hidden = files.length === 0;

							for (const file of files) {
								const fileItem = document.createElement('li');

								const fileName = document.createElement('span');
								fileName.className = 'file-name';
								fileName.textContent = file.path;
								fileName.title = file.path;

								const fileCount = document.createElement('span');
								fileCount.className = 'file-count';
								fileCount.textContent = file.count + (file.count === 1 ? ' issue' : ' issues');

								const fixButton = document.createElement('button');
								fixButton.className = 'fix-button';
								fixButton.textContent = 'Fix';
								fixButton.setAttribute('aria-label', 'Fix ' + file.path);

								// Ask the extension to fix this file .
								fixButton.addEventListener('click', () => {
									vscode.postMessage({ command: 'fix', file: file.path });
								});

								fileItem.append(fileName, fileCount, fixButton);
								filesList.appendChild(fileItem);
							}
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

		if (!scanning) {
			this.runQueuedRescan();
		}
	}

	// Asks for a re-scan; if a scan or fix is busy, one re-scan runs after it.
	public requestRescan(): void {
		if (this.scanning || this.fixing) {
			this.rescanQueued = true;
			return;
		}
		void this.scan({ auto: true });
	}

	private runQueuedRescan(): void {
		if (!this.rescanQueued || this.scanning || this.fixing) {
			return;
		}
		this.rescanQueued = false;
		setTimeout(() => this.requestRescan(), 0);
	}

	// Creating Scan function to connect with opengrep and trufflehog runner.py files to scan the codebase for vulnerabilities.
	// auto: a re-scan after a saved fix; it never opens or focuses a preview.
	public async scan(options: { auto?: boolean } = {}) {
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
				// Saves the scan results so they can be shown again later.
				this.latestSummary = summary;

				// Send the results to the sidebar.
				this.view?.webview.postMessage({
					type: 'scanResults',
					summary
				});

				console.log('Combined scan results:', JSON.stringify(summary, null, 2));
				try {
					await writeScanFindings(outputPath, { openPreview: !options.auto });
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
			this.runQueuedRescan();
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