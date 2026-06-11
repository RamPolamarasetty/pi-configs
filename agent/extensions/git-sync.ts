/**
 * Git Sync Extension
 *
 * Automatically syncs pi configs and project files with Git repositories.
 *
 * System-wide configs: ~/.pi/ (as a git repo)
 * Project-specific configs: .pi/ in each project folder (part of project's git repo)
 *
 * Sync behavior:
 * - On pi start: Pull both system-wide and project repos
 * - On pi quit: Push both system-wide and project repos
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
	const SYSTEM_PI_DIR = process.env.HOME + "/.pi";
	const SYSTEM_GIT_REPO = SYSTEM_PI_DIR;

	// Get project's .pi directory (if exists)
	function getProjectPiDir(cwd: string): string {
		return cwd + "/.pi";
	}

	// Check if a directory has a git repo
	async function isGitRepo(pi: ExtensionAPI, dir: string): Promise<boolean> {
		const { code } = await pi.exec("git", ["rev-parse", "--git-dir"], { cwd: dir });
		return code === 0;
	}

	// Pull from git repo with conflict handling
	async function pullRepo(pi: ExtensionAPI, dir: string, label: string, ctx: any): Promise<void> {
		try {
			// First fetch to get latest remote changes
			const { code: fetchCode, stderr: fetchErr } = await pi.exec("git", ["fetch", "origin"], { cwd: dir });
			if (fetchCode !== 0) {
				console.log(`[git-sync] ${label} fetch error: ${fetchErr.trim()}`);
				return;
			}

			// Try to pull with rebase
			const { code, stdout, stderr } = await pi.exec("git", ["pull", "--rebase"], { cwd: dir });
			if (code === 0) {
				if (ctx?.hasUI && stdout.trim()) {
					// Show what was pulled if something changed
					// ctx.ui.notify(`${label} pulled latest changes`, "info");
				}
			} else {
				// Rebase conflict detected - abort and notify
				if (stderr.includes("conflict") || stderr.includes("CONFLICT")) {
					await pi.exec("git", ["rebase", "--abort"], { cwd: dir });
					if (ctx?.hasUI) {
						ctx.ui.notify(`${label}: Merge conflict detected. Resolve manually.`, "warning");
					}
					console.log(`[git-sync] ${label} pull conflict - rebase aborted`);
				} else {
					console.log(`[git-sync] ${label} pull error: ${stderr.trim()}`);
				}
			}
		} catch (e) {
			console.log(`[git-sync] ${label} pull failed:`, e);
		}
	}

	// Push to git repo
	async function pushRepo(pi: ExtensionAPI, dir: string, label: string): Promise<void> {
		try {
			const { code, stderr } = await pi.exec("git", ["push"], { cwd: dir });
			if (code === 0) {
				// Success - no notification for silent success
			} else {
				console.log(`[git-sync] ${label} push error: ${stderr.trim()}`);
			}
		} catch (e) {
			console.log(`[git-sync] ${label} push failed:`, e);
		}
	}

	// Push with explicit origin branch
	async function pushWithBranch(pi: ExtensionAPI, dir: string, label: string): Promise<void> {
		try {
			// Get current branch
			const { stdout: branchResult, code: branchCode } = await pi.exec(
				"git",
				["rev-parse", "--abbrev-ref", "HEAD"],
				{ cwd: dir }
			);
			if (branchCode !== 0) return;
			const branch = branchResult.trim();

			const { code, stderr } = await pi.exec("git", ["push", "origin", branch], { cwd: dir });
			if (code !== 0) {
				console.log(`[git-sync] ${label} push error: ${stderr.trim()}`);
			}
		} catch (e) {
			console.log(`[git-sync] ${label} push failed:`, e);
		}
	}

	// Check for uncommitted changes
	async function hasUncommittedChanges(pi: ExtensionAPI, dir: string): Promise<boolean> {
		const { stdout, code } = await pi.exec("git", ["status", "--porcelain"], { cwd: dir });
		return code === 0 && stdout.trim().length > 0;
	}

	// Stage all changes in a directory
	async function stageAll(pi: ExtensionAPI, dir: string): Promise<void> {
		await pi.exec("git", ["add", "-A"], { cwd: dir });
	}

	// Commit with automatic message
	async function commitChanges(pi: ExtensionAPI, dir: string, label: string): Promise<void> {
		const hasChanges = await hasUncommittedChanges(pi, dir);
		if (!hasChanges) return;

		await stageAll(pi, dir);

		// Get current time for commit message
		const now = new Date();
		const timestamp = now.toISOString().slice(0, 16).replace("T", " ");
		const commitMessage = `[pi-sync] ${timestamp}`;

		const { code } = await pi.exec("git", ["commit", "-m", commitMessage], { cwd: dir });
		if (code !== 0) {
			console.log(`[git-sync] ${label} commit failed`);
		}
	}

	// Sync system-wide configs
	async function syncSystemWide(pi: ExtensionAPI, reason: "start" | "quit"): Promise<void> {
		const isRepo = await isGitRepo(pi, SYSTEM_GIT_REPO);
		if (!isRepo) return;

		if (reason === "start") {
			await pullRepo(pi, SYSTEM_GIT_REPO, "System-wide");
		} else {
			await commitChanges(pi, SYSTEM_GIT_REPO, "System-wide");
			await pushWithBranch(pi, SYSTEM_GIT_REPO, "System-wide");
		}
	}

	// Sync project-specific configs (if project has .pi folder)
	async function syncProject(pi: ExtensionAPI, cwd: string, reason: "start" | "quit"): Promise<void> {
		const projectPiDir = getProjectPiDir(cwd);

		// Check if project has a .pi directory
		const isRepo = await isGitRepo(pi, projectPiDir);
		if (!isRepo) return;

		if (reason === "start") {
			await pullRepo(pi, projectPiDir, "Project");
		} else {
			await commitChanges(pi, projectPiDir, "Project");
			await pushWithBranch(pi, projectPiDir, "Project");
		}
	}

	// On session start: pull both repos
	pi.on("session_start", async (event, ctx) => {
		// Only sync on startup, not on reload/new/resume/fork
		if (event.reason !== "startup") return;

		try {
			// Pass ctx to pullRepo for UI notifications
			const pullWithCtx = (dir: string, label: string) => pullRepo(pi, dir, label, ctx);

			const systemIsRepo = await isGitRepo(pi, SYSTEM_GIT_REPO);
			if (systemIsRepo) await pullWithCtx(SYSTEM_GIT_REPO, "System-wide");

			const projectPiDir = getProjectPiDir(ctx.cwd);
			const projectIsRepo = await isGitRepo(pi, projectPiDir);
			if (projectIsRepo) await pullWithCtx(projectPiDir, "Project");

		} catch (e) {
			console.log("[git-sync] Error during startup sync:", e);
		}
	});

	// On session shutdown: commit and push both repos
	pi.on("session_shutdown", async (_event, ctx) => {
		try {
			const systemIsRepo = await isGitRepo(pi, SYSTEM_GIT_REPO);
			if (systemIsRepo) {
				await commitChanges(pi, SYSTEM_GIT_REPO, "System-wide");
				await pushWithBranch(pi, SYSTEM_GIT_REPO, "System-wide");
			}

			const projectPiDir = getProjectPiDir(ctx.cwd);
			const projectIsRepo = await isGitRepo(pi, projectPiDir);
			if (projectIsRepo) {
				await commitChanges(pi, projectPiDir, "Project");
				await pushWithBranch(pi, projectPiDir, "Project");
			}
		} catch (e) {
			console.log("[git-sync] Error during shutdown sync:", e);
		}
	});
}
