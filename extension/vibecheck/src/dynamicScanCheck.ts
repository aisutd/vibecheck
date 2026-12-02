import * as vscode from 'vscode';
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import * as path from 'node:path';
import { findPython } from './python';

// reason: short text for the sidebar tooltip. fix: longer message for VS Code notifications.
export interface DynamicScanStatus {
	available: boolean;
	reason: string;
	fix: string;
}

const ready: DynamicScanStatus = { available: true, reason: '', fix: '' };

function unavailable(reason: string, fix: string): DynamicScanStatus {
	return { available: false, reason, fix };
}

function tryRun(command: string, args: string[], timeout: number): Promise<{ ok: boolean; missing: boolean }> {
	return new Promise(resolve => {
		execFile(command, args, { timeout }, error => {
			resolve({ ok: !error, missing: (error as NodeJS.ErrnoException | null)?.code === 'ENOENT' });
		});
	});
}

// Checks everything extension/zap/zap_runner.py needs before it can run, in the order it needs them.
export async function checkDynamicScan(runnerRoot: string): Promise<DynamicScanStatus> {
	const projectRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
	if (!projectRoot || !vscode.workspace.isTrusted) {
		return unavailable(
			'Open a trusted project folder to enable Dynamic Scan',
			'Dynamic Scan needs a trusted project folder. Open your project folder and trust it, then try again.'
		);
	}

	const docker = await tryRun('docker', ['info'], 5000);
	if (docker.missing) {
		return unavailable(
			'Install Docker to enable Dynamic Scan',
			'Dynamic Scan needs Docker. Install Docker Desktop or Colima, start it, then try again.'
		);
	}
	if (!docker.ok) {
		return unavailable(
			'Start Docker to enable Dynamic Scan',
			'Dynamic Scan needs Docker running. Start Docker Desktop or Colima, then try again.'
		);
	}

	let dockerfile: string;
	try {
		dockerfile = await readFile(path.join(projectRoot, 'Dockerfile'), 'utf8');
	} catch {
		return unavailable(
			'No Dockerfile found in this project',
			'Dynamic Scan builds and runs your app from a Dockerfile in the project root. Add one, then try again.'
		);
	}
	if (!/^\s*EXPOSE\s+\d+/m.test(dockerfile)) {
		return unavailable(
			'Add an EXPOSE line to your Dockerfile to enable Dynamic Scan',
			'Dynamic Scan needs to know which port your app uses. Add a line like "EXPOSE 3000" to your Dockerfile, then try again.'
		);
	}

	const python = await tryRun(findPython(runnerRoot), ['--version'], 3000);
	if (!python.ok) {
		return unavailable(
			'Install Python 3 to enable Dynamic Scan',
			'Dynamic Scan runs a Python 3 script. Install Python 3, then try again.'
		);
	}

	if (vscode.workspace.getConfiguration('vibecheck').get<boolean>('usePrebuiltZap', false)) {
		const image = await tryRun('docker', ['image', 'inspect', 'vibecheck-zap:dev'], 5000);
		if (!image.ok) {
			return unavailable(
				'Build the vibecheck-zap:dev image or turn off Use Prebuilt Zap',
				'The "Use Prebuilt Zap" setting is on, but the vibecheck-zap:dev image is missing. Build it from extension/zap/Dockerfile.zap, or turn the setting off.'
			);
		}
	}

	return ready;
}
