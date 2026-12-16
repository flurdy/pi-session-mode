import { lstat, readdir, realpath, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { canonicalHome, canonicalPossiblyMissing, isWithin, normalizeToolPath, worktreeLeaseRuntimeDir } from "./path.ts";

export const MAX_FILE_GRANTS = 32;
export const MAX_FOLDER_GRANTS = 16;
export const MAX_FOLDER_SCAN_ENTRIES = 20_000;
export const MAX_ADMIN_SCAN_ENTRIES = 200_000;

export interface NestedRepository {
	root: string;
	marker: "directory" | "gitfile" | "symlink" | "other";
}

export interface AdminFolder {
	path: string;
	nestedRepositories: NestedRepository[];
}

export interface FolderScopeOptions {
	signal?: AbortSignal;
	runtimeDir?: string;
	home?: string;
	maxEntries?: number;
}

async function pathExists(path: string): Promise<boolean> {
	try { await lstat(path); return true; }
	catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
		throw error;
	}
}

export class GitOwnershipError extends Error {}

async function assertOutsideGitAdministration(start: string, signal?: AbortSignal): Promise<void> {
	let directory = start;
	while (true) {
		signal?.throwIfAborted();
		if (basename(directory) === ".git" || await pathExists(join(directory, ".git"))) {
			throw new GitOwnershipError("File is owned by or ambiguously overlaps a Git repository");
		}
		for (const marker of ["HEAD", "objects", "refs"]) {
			if (await pathExists(join(directory, marker))) throw new Error("File ambiguously overlaps Git administration");
		}
		const parent = dirname(directory);
		if (parent === directory) return;
		directory = parent;
	}
}

export async function resolveGrantFile(value: unknown, cwd: string, signal?: AbortSignal): Promise<string> {
	const requested = normalizeToolPath(value, cwd);
	if ([".git", "HEAD", "objects", "refs"].includes(basename(requested))) throw new Error("File name ambiguously overlaps Git administration");
	let existing = true;
	try { await lstat(requested); }
	catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		existing = false;
	}
	let canonical: string;
	if (existing) {
		canonical = await realpath(requested);
		const info = await stat(canonical);
		if (!info.isFile() || info.nlink !== 1) throw new Error("Expected a regular file with one link");
	} else {
		const parent = await realpath(dirname(requested));
		if (!(await stat(parent)).isDirectory()) throw new Error("File parent is not a directory");
		canonical = join(parent, basename(requested));
	}
	await assertOutsideGitAdministration(dirname(canonical), signal);
	signal?.throwIfAborted();
	return canonical;
}

async function scanNestedGit(folder: string, maxEntries: number, inventory: boolean, signal?: AbortSignal): Promise<NestedRepository[]> {
	const pending = [folder], repositories: NestedRepository[] = [];
	let entries = 0;
	while (pending.length) {
		signal?.throwIfAborted();
		const directory = pending.pop()!;
		for (const entry of await readdir(directory, { withFileTypes: true })) {
			signal?.throwIfAborted();
			if (++entries > maxEntries) throw new Error(`Folder has more than ${maxEntries} entries and is too large to verify; declare a narrower folder`);
			if (entry.name === ".git") {
				if (!inventory) throw new Error(`Folder contains a Git repository at ${JSON.stringify(directory)}; /grant-folder cannot cover repositories. Use run_admin for attended administrative data operations`);
				repositories.push({ root: directory, marker: entry.isDirectory() ? "directory" : entry.isFile() ? "gitfile" : entry.isSymbolicLink() ? "symlink" : "other" });
				continue;
			}
			if (entry.isDirectory()) pending.push(join(directory, entry.name));
		}
	}
	return repositories.sort((a, b) => a.root.localeCompare(b.root));
}

async function resolveFolder(value: unknown, cwd: string, options: FolderScopeOptions, inventory: boolean): Promise<AdminFolder> {
	const { signal } = options;
	const requested = normalizeToolPath(value, cwd);
	let existing = true;
	try { await lstat(requested); }
	catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		existing = false;
	}
	let canonical: string;
	if (existing) {
		canonical = await realpath(requested);
		if (!(await stat(canonical)).isDirectory()) throw new Error("Expected a directory");
	} else {
		const parent = await realpath(dirname(requested));
		if (!(await stat(parent)).isDirectory()) throw new Error("Folder parent is not a directory");
		canonical = join(parent, basename(requested));
	}
	const home = options.home ?? await canonicalHome();
	if (dirname(canonical) === canonical || isWithin(home, canonical)) throw new Error("Folder scope is too broad: root, home and home ancestors cannot be granted");
	const runtime = await canonicalPossiblyMissing(options.runtimeDir ?? worktreeLeaseRuntimeDir());
	if (isWithin(canonical, runtime) || isWithin(runtime, canonical)) throw new Error("Folder scope overlaps the private lease runtime directory");
	if (basename(canonical) === ".git") throw new Error("Folder name overlaps Git administration");
	await assertOutsideGitAdministration(existing ? canonical : dirname(canonical), signal);
	const nestedRepositories = existing ? await scanNestedGit(canonical, options.maxEntries ?? (inventory ? MAX_ADMIN_SCAN_ENTRIES : MAX_FOLDER_SCAN_ENTRIES), inventory, signal) : [];
	signal?.throwIfAborted();
	return { path: canonical, nestedRepositories };
}

/** Native-write grants always reject nested repositories. */
export async function resolveGrantFolder(value: unknown, cwd: string, options: FolderScopeOptions = {}): Promise<string> {
	return (await resolveFolder(value, cwd, options, false)).path;
}

/** Admin data scopes disclose nested Git markers without following them or granting native-write authority. */
export async function resolveAdminFolder(value: unknown, cwd: string, options: FolderScopeOptions = {}): Promise<AdminFolder> {
	return resolveFolder(value, cwd, options, true);
}

export async function resolveAdminFolders(paths: string[], cwd: string, options: FolderScopeOptions = {}): Promise<AdminFolder[]> {
	if (!Array.isArray(paths) || paths.length === 0 || paths.length > MAX_FOLDER_GRANTS) throw new Error(`Expected 1–${MAX_FOLDER_GRANTS} folder paths`);
	const folders = new Map<string, AdminFolder>();
	for (const path of paths) {
		const folder = await resolveAdminFolder(path, cwd, options);
		folders.set(folder.path, folder);
	}
	return [...folders.values()].sort((a, b) => a.path.localeCompare(b.path));
}

/**
 * Canonical native-write target beneath a held folder grant. Missing parents may be created only inside
 * that grant (or create the granted missing leaf itself); symlink escapes, dangling links, hardlinks,
 * directories and Git administration shapes are rejected.
 */
export async function resolveFolderWrite(value: unknown, cwd: string, folders: readonly string[], signal?: AbortSignal): Promise<string> {
	const requested = normalizeToolPath(value, cwd);
	const missing: string[] = [];
	let existing = requested;
	while (true) {
		signal?.throwIfAborted();
		try { await lstat(existing); break; }
		catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT" || dirname(existing) === existing) throw error;
			missing.unshift(basename(existing));
			existing = dirname(existing);
		}
	}
	const anchor = await realpath(existing);
	const canonical = join(anchor, ...missing);
	if (missing.length === 0) {
		const info = await stat(canonical);
		if (!info.isFile() || info.nlink !== 1) throw new Error("Expected a regular file with one link");
	} else if (!(await stat(anchor)).isDirectory()) throw new Error("Nearest existing ancestor is not a directory");
	const covered = folders.some((folder) => canonical !== folder && isWithin(canonical, folder) && (isWithin(anchor, folder) || anchor === dirname(folder)));
	if (!covered) throw new Error("Target is not beneath a held folder grant");
	if ([".git", "HEAD", "objects", "refs"].includes(basename(canonical)) || missing.includes(".git")) throw new Error("Path overlaps Git administration");
	await assertOutsideGitAdministration(missing.length ? anchor : dirname(canonical), signal);
	signal?.throwIfAborted();
	return canonical;
}

export async function resolveExplicitFolders(paths: string[], cwd: string, options: FolderScopeOptions = {}): Promise<string[]> {
	if (!Array.isArray(paths) || paths.length === 0 || paths.length > MAX_FOLDER_GRANTS) throw new Error(`Expected 1–${MAX_FOLDER_GRANTS} folder paths`);
	const folders = new Set<string>();
	for (const path of paths) folders.add(await resolveGrantFolder(path, cwd, options));
	return [...folders].sort();
}

export async function resolveExplicitFiles(paths: string[], cwd: string, signal?: AbortSignal): Promise<string[]> {
	if (!Array.isArray(paths) || paths.length === 0 || paths.length > MAX_FILE_GRANTS) throw new Error(`Expected 1–${MAX_FILE_GRANTS} exact file paths`);
	const files = new Set<string>();
	for (const path of paths) files.add(await resolveGrantFile(path, cwd, signal));
	return [...files].sort();
}
