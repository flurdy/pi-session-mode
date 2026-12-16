import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, readlink, realpath, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, normalize } from "node:path";
import { pathToFileURL } from "node:url";
import {
	ADMIN_DEFAULT_TIMEOUT_SECONDS, ADMIN_MAX_TIMEOUT_SECONDS, bindRepository, checkNestedOccupancy, executeAdminRun, nestedRepositories,
	resolveExecutable, runGit, type AdminRunDependencies, type AdminRunReceipt, type AdminRunStatus, type RepositoryBinding,
} from "./admin-run.ts";
import { GitOwnershipError, MAX_FOLDER_GRANTS, resolveAdminFolder, type AdminFolder } from "./file-scope.ts";
import { canonicalPossiblyMissing, isWithin } from "./path.ts";
import { resolveWriteRoot, safeDisplay } from "./scope.ts";

export const APPLY_PLAN_SCHEMA = "apply-plan/v1";
/** The installer's read-only plan command, run in its clean checkout before the confirmation. */
const PLAN_ARGV = ["make", "--no-print-directory", "-s", "apply-plan"];
const PLAN_TIMEOUT_MS = 30_000;
const MAX_PLAN_BYTES = 1024 * 1024;
const MAX_OPERATIONS = 2000;
const MAX_LISTED = 30;
const MAX_DIALOG_CHARS = 24_000;
const ACTIONS = ["create", "mkdir", "remove", "replace"] as const;
const GIT_ADMIN_NAMES = [".git", "HEAD", "objects", "refs"];

export interface PlannedApplyRequest { purpose: string; cwd: string; timeoutSeconds?: number; workspacePlan?: string }
interface WorkspacePlan {
	members: Array<{ name: string; root: string; head: string; sha256: string; count: number }>;
	excluded: Array<{ name: string; reason: string }>;
}
export interface ApplyPlanOperation { action: typeof ACTIONS[number]; path: string; target?: string; currentTarget?: string }
/** `worktree` is the canonical Git worktree owning the folder; absent for a non-Git folder. */
export interface PlannedDestination { path: string; exists: boolean; worktree?: string }

interface InspectedPlan {
	workspace?: WorkspacePlan;
	installer: string;
	sha256: string;
	operations: ApplyPlanOperation[];
	unchanged: number;
	destinations: PlannedDestination[];
	worktrees: string[];
	folders: AdminFolder[];
	/** Replaced or removed paths that already differ from their worktree's HEAD or are untracked. */
	uncommitted: string[];
	/** Uncommitted entries beneath this plan's destinations, per worktree. */
	gitStatus: Record<string, number>;
}

export interface PreparedPlannedApply extends InspectedPlan {
	purpose: string;
	cwd: string;
	repository: RepositoryBinding;
	executable: string;
	timeoutMs: number;
}

export interface PlannedApplyReceipt extends Omit<AdminRunReceipt, "schemaVersion" | "status" | "writes" | "sha256"> {
	schemaVersion: "planned-apply/v1";
	status: AdminRunStatus | "uptodate" | "preview";
	workspacePlan?: string;
	review?: string;
	workspace?: WorkspacePlan;
	installer?: string;
	/** SHA-256 of the confirmed plan document. */
	sha256?: string;
	worktrees?: string[];
	folders?: string[];
	operations?: Partial<Record<ApplyPlanOperation["action"], number>>;
	/** True when a plan taken after a successful run lists nothing further to do. */
	settled?: boolean;
	gitChanges?: Array<{ root: string; uncommittedBefore: number; uncommittedAfter: number }>;
}

export type PlannedApplyDependencies = Pick<AdminRunDependencies, "env" | "probeOccupancies">;

function refuse(message: string): never { throw new Error(message); }
const show = (value: string) => safeDisplay(JSON.stringify(value));
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const applyArgv = ({ sha256, workspace }: InspectedPlan) => ["make", workspace ? "apply-all" : "apply", `EXPECT_PLAN_SHA256=${sha256}`];

/** Bind the preview to the sources, executable and resolved ownership, not just the raw plan. */
export function workspaceFingerprint(plan: PreparedPlannedApply): string {
	return createHash("sha256").update(JSON.stringify([plan.purpose, plan.timeoutMs, plan.repository, plan.executable, plan.sha256, plan.destinations, plan.folders])).digest("hex");
}

/** Runs the installer's plan command; read-only by its contract, which this cannot verify. */
function runPlan(executable: string, cwd: string, env: NodeJS.ProcessEnv, signal?: AbortSignal, workspace = false): Promise<Buffer> {
	return new Promise((resolve, reject) => {
		const args = PLAN_ARGV.slice(1);
		if (workspace) {
			if (["MAKEFLAGS", "MAKEFILES", "MFLAGS", "GNUMAKEFLAGS", "REPO", "EXPECT_PLAN_SHA256"].some((key) => env[key])) refuse("Workspace plans do not accept Make overrides");
			args[args.length - 1] = "apply-all-plan";
		}
		const child = spawn(executable, args, { cwd, argv0: PLAN_ARGV[0]!, stdio: ["ignore", "pipe", "pipe"], detached: true, env: { ...env, GIT_TERMINAL_PROMPT: "0" } });
		const chunks: Buffer[] = [];
		let size = 0, stderr = "", failure: string | undefined, settled = false;
		const kill = (reason: string) => {
			failure ??= reason;
			if (child.pid) try { process.kill(-child.pid, "SIGKILL"); } catch { /* Group already gone. */ }
		};
		const timer = setTimeout(() => kill(`timed out after ${PLAN_TIMEOUT_MS / 1000}s`), PLAN_TIMEOUT_MS);
		const onAbort = () => kill("was cancelled");
		const finish = (error?: Error) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
			if (error) reject(error); else resolve(Buffer.concat(chunks));
		};
		signal?.addEventListener("abort", onAbort, { once: true });
		if (signal?.aborted) onAbort();
		child.stdout.on("data", (chunk: Buffer) => {
			size += chunk.length;
			if (size > MAX_PLAN_BYTES) kill("printed more than 1 MiB"); else chunks.push(chunk);
		});
		child.stderr.on("data", (chunk) => { stderr = (stderr + String(chunk)).slice(-1000); });
		child.once("error", (error) => finish(new Error(`The plan command could not start: ${error.message}`)));
		child.once("close", (code) => {
			if (failure) return finish(new Error(`The plan command ${failure}`));
			if (code !== 0) return finish(new Error(`The plan command exited ${code}: ${stderr.trim().split("\n").at(-1) ?? ""}`));
			finish();
		});
	});
}

function planPath(value: unknown, label: string): string {
	if (typeof value !== "string" || value.length > 4096 || value.includes("\0") || !isAbsolute(value) || normalize(value) !== value || value === "/" || value.endsWith("/")) {
		refuse(`${label} must be an absolute normalized path`);
	}
	return value;
}

function linkTarget(value: unknown, label: string): string {
	if (typeof value !== "string" || !value || value.length > 4096 || value.includes("\0")) refuse(`${label} must name a link target`);
	return value;
}

function parseWorkspace(plan: Record<string, unknown>, repository: RepositoryBinding, total: number): WorkspacePlan {
	if (plan.installer !== "workspace" || !isRecord(plan.workspace) || plan.workspace.root !== repository.root || plan.workspace.head !== repository.head
		|| !Array.isArray(plan.members) || !plan.members.length || !Array.isArray(plan.excluded)) refuse("Invalid workspace plan or source identity");
	const names = new Set<string>();
	function unique(value: unknown): string {
		if (typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(value) || names.has(value)) refuse("Invalid or duplicate workspace member");
		names.add(value);
		return value;
	}
	const members = plan.members.map((item: unknown) => {
		if (!isRecord(item) || typeof item.head !== "string" || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(item.head)
			|| typeof item.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(item.sha256)
			|| typeof item.count !== "number" || !Number.isSafeInteger(item.count) || item.count < 0) refuse("Invalid workspace member binding");
		return { name: unique(item.name), root: planPath(item.root, "Member root"), head: item.head, sha256: item.sha256, count: item.count };
	});
	if (members.reduce((sum, item) => sum + item.count, 0) !== total) refuse("Workspace operation counts do not match");
	const excluded = plan.excluded.map((item: unknown) => {
		if (!isRecord(item) || typeof item.reason !== "string" || !item.reason || /[\x00-\x1f]/.test(item.reason)) refuse("Invalid workspace exclusion");
		return { name: unique(item.name), reason: item.reason };
	});
	return { members, excluded };
}

function parsePlan(bytes: Buffer, workspace?: RepositoryBinding): Pick<InspectedPlan, "installer" | "operations" | "unchanged" | "workspace" | "destinations"> {
	let plan: unknown;
	try { plan = JSON.parse(bytes.toString("utf8")); } catch { refuse("The plan command did not print one JSON document"); }
	if (!isRecord(plan) || plan.schemaVersion !== APPLY_PLAN_SCHEMA) refuse(`Expected an ${APPLY_PLAN_SCHEMA} document from make apply-plan`);
	const installer = typeof plan.installer === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(plan.installer) ? plan.installer : refuse("The plan names no valid installer");
	if (!Array.isArray(plan.destinations) || plan.destinations.length < 1 || plan.destinations.length > MAX_FOLDER_GRANTS) refuse(`The plan must list 1–${MAX_FOLDER_GRANTS} destination folders`);
	const destinations = plan.destinations.map((entry): PlannedDestination => {
		if (!isRecord(entry) || typeof entry.exists !== "boolean") refuse("Each plan destination needs a path and an exists flag");
		return { path: planPath(entry.path, "A plan destination"), exists: entry.exists };
	});
	const roots = new Set(destinations.map((destination) => destination.path));
	if (roots.size !== destinations.length || destinations.some((one) => destinations.some((other) => one !== other && isWithin(one.path, other.path)))) refuse("Plan destinations must be distinct and must not nest");
	if (!Array.isArray(plan.operations) || plan.operations.length > MAX_OPERATIONS) refuse(`The plan must list at most ${MAX_OPERATIONS} operations`);
	const seen = new Set<string>();
	const operations = plan.operations.map((entry): ApplyPlanOperation => {
		const action = isRecord(entry) ? ACTIONS.find((known) => known === entry.action) : undefined;
		if (!isRecord(entry) || !action) refuse("Unsupported plan operation; expected create, replace, remove or mkdir");
		const path = planPath(entry.path, "An operation path");
		if (seen.has(path)) refuse(`The plan lists ${show(path)} more than once`);
		seen.add(path);
		if (action === "mkdir") return roots.has(path) ? { action, path } : refuse(`mkdir ${show(path)} is outside the plan's destinations`);
		if (!roots.has(dirname(path))) refuse(`Operation path ${show(path)} is outside the plan's destinations`);
		if (GIT_ADMIN_NAMES.includes(basename(path))) refuse(`Operation path ${show(path)} overlaps Git administration`);
		return {
			action, path,
			...(action === "remove" ? {} : { target: linkTarget(entry.target, `${action} ${show(path)}`) }),
			...(action === "create" ? {} : { currentTarget: linkTarget(entry.currentTarget, `${action} ${show(path)}`) }),
		};
	});
	const unchanged = Number.isInteger(plan.unchanged) && (plan.unchanged as number) >= 0 ? plan.unchanged as number : refuse("The plan needs a non-negative unchanged count");
	if (!workspace && plan.members !== undefined) refuse("Workspace plans need an explicit workspace preview");
	return { installer, destinations, operations, unchanged, ...(workspace ? { workspace: parseWorkspace(plan, workspace, operations.length) } : {}) };
}

/** A planned link change must start from what the plan says is there now. */
async function assertCurrent(operation: ApplyPlanOperation): Promise<void> {
	if (operation.action === "mkdir") return;
	const info = await lstat(operation.path).catch((error: NodeJS.ErrnoException) => {
		if (error.code !== "ENOENT") throw error;
		return undefined;
	});
	const matches = operation.action === "create"
		? info === undefined
		: info?.isSymbolicLink() === true && await readlink(operation.path) === operation.currentTarget;
	if (!matches) refuse(`Planned ${operation.action} of ${show(operation.path)} no longer matches the filesystem; take a new plan`);
}

/** Absolute paths beneath `folders` that Git reports as changed or untracked in `root`. */
async function uncommittedBeneath(root: string, folders: readonly string[], signal?: AbortSignal): Promise<Set<string>> {
	const status = await runGit(["status", "--porcelain=v1", "-z", "--untracked-files=all", "--", ...folders.map((folder) => `:(literal)${folder}`)], root, signal);
	if (status.code !== 0) refuse(`Cannot read the Git status of ${show(root)}`);
	const paths = new Set<string>(), entries = status.stdout.split("\0");
	for (let index = 0; index < entries.length; index++) {
		const entry = entries[index]!;
		if (entry.length < 4) continue;
		paths.add(join(root, entry.slice(3)));
		if (/[RC]/.test(entry.slice(0, 2))) paths.add(join(root, entries[++index]!));
	}
	return paths;
}

async function inspectPlan(cwd: string, repository: RepositoryBinding, executable: string, dependencies: PlannedApplyDependencies, signal?: AbortSignal, workspace = false): Promise<InspectedPlan> {
	const bytes = await runPlan(executable, cwd, dependencies.env ?? process.env, signal, workspace);
	const plan = parsePlan(bytes, workspace ? repository : undefined);
	const destinations: PlannedDestination[] = [], folders: AdminFolder[] = [];
	for (const destination of plan.destinations) {
		if (workspace && destination.path.split("/").some((part) => GIT_ADMIN_NAMES.includes(part))) refuse(`Destination ${show(destination.path)} overlaps Git administration`);
		if (await canonicalPossiblyMissing(destination.path) !== destination.path) refuse(`Destination ${show(destination.path)} is not a canonical path`);
		if (await stat(destination.path).then((info) => info.isDirectory(), () => false) !== destination.exists) refuse(`Destination ${show(destination.path)} no longer matches the filesystem; take a new plan`);
		const url = pathToFileURL(destination.path).href;
		let folderError = "";
		const folder = await resolveAdminFolder(url, "/", signal ? { signal } : {}).catch((error) => {
			if (workspace && !(error instanceof GitOwnershipError)) throw error;
			folderError = error instanceof Error ? error.message : String(error);
			return undefined;
		});
		if (folder) { folders.push(folder); destinations.push(destination); continue; }
		const worktree = await resolveWriteRoot(url, "/", signal).catch(() => refuse(`Destination ${show(destination.path)} is neither a leasable non-Git folder nor inside a Git worktree: ${folderError}`));
		if (workspace && !isWithin(destination.path, worktree)) refuse("Git ownership does not cover the destination");
		if (plan.workspace?.members.some((member) => member.root === worktree)) refuse(`Destination ${show(destination.path)} belongs to a member checkout`);
		if (worktree === repository.root) refuse(`Destination ${show(destination.path)} is inside the installer's own repository`);
		destinations.push({ ...destination, worktree });
	}
	await checkNestedOccupancy(folders, dependencies, signal);
	for (const operation of plan.operations) await assertCurrent(operation);
	const worktrees = [...new Set(destinations.flatMap((destination) => destination.worktree ?? []))].sort();
	const rewritten = new Set(plan.operations.filter((operation) => workspace || operation.action === "replace" || operation.action === "remove").map((operation) => operation.path));
	const uncommitted: string[] = [], gitStatus: Record<string, number> = {};
	for (const root of worktrees) {
		const dirty = await uncommittedBeneath(root, destinations.filter((destination) => destination.worktree === root).map((destination) => destination.path), signal);
		gitStatus[root] = dirty.size;
		uncommitted.push(...[...dirty].filter((path) => rewritten.has(path)));
	}
	if (workspace && uncommitted.length) refuse(`Uncommitted changes at planned workspace paths: ${uncommitted.map(show).join(", ")}; nothing applied`);
	return { ...plan, sha256: createHash("sha256").update(bytes).digest("hex"), destinations, worktrees, folders, uncommitted: uncommitted.sort(), gitStatus };
}

/** Validates and binds one planned apply before confirmation. Throws a refusal message; nothing is applied. */
export async function preparePlannedApply(request: PlannedApplyRequest, dependencies: PlannedApplyDependencies = {}, signal?: AbortSignal): Promise<PreparedPlannedApply> {
	const purpose = typeof request.purpose === "string" ? request.purpose.trim() : "";
	if (!purpose || purpose.length > 300 || /[\u0000-\u001f\u007f-\u009f]/.test(purpose)) refuse("Expected a one-line purpose of 1–300 characters");
	if (typeof request.cwd !== "string" || !isAbsolute(request.cwd)) refuse("cwd must be an absolute directory path");
	const cwd = await realpath(request.cwd).catch(() => refuse(`cwd ${JSON.stringify(request.cwd)} does not exist`));
	if (!(await stat(cwd)).isDirectory()) refuse("cwd must be a directory");
	const timeoutSeconds = request.timeoutSeconds ?? ADMIN_DEFAULT_TIMEOUT_SECONDS;
	if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds > ADMIN_MAX_TIMEOUT_SECONDS) refuse(`timeoutSeconds must be an integer from 1 to ${ADMIN_MAX_TIMEOUT_SECONDS}`);
	const repository = await bindRepository(cwd, signal) ?? refuse("apply_plan needs cwd to be the installer's clean Git checkout, so the reviewed recipe is the one that runs");
	const executable = await resolveExecutable("make", dependencies.env ?? process.env);
	const workspace = request.workspacePlan !== undefined;
	if (workspace && (cwd !== repository.root || !/^(preview|[0-9a-f]{64})$/.test(request.workspacePlan!))) refuse("Expected a workspace root and preview or its fingerprint");
	const prepared: PreparedPlannedApply = { purpose, cwd, repository, executable, timeoutMs: timeoutSeconds * 1000, ...await inspectPlan(cwd, repository, executable, dependencies, signal, workspace) };
	if (plannedApplyDialog(prepared).length > MAX_DIALOG_CHARS) refuse("The confirmation would be too large to review");
	return prepared;
}

function operationCounts(operations: readonly ApplyPlanOperation[]): Partial<Record<ApplyPlanOperation["action"], number>> {
	const counts: Partial<Record<ApplyPlanOperation["action"], number>> = {};
	for (const action of ACTIONS) {
		const count = operations.filter((operation) => operation.action === action).length;
		if (count) counts[action] = count;
	}
	return counts;
}

function describe(operation: ApplyPlanOperation): string {
	const from = operation.currentTarget ? ` (currently -> ${show(operation.currentTarget)})` : "";
	return `  ${operation.action} ${show(operation.path)}${operation.target ? ` -> ${show(operation.target)}` : ""}${from}`;
}

function listed(lines: string[]): string[] {
	return lines.length > MAX_LISTED ? [...lines.slice(0, MAX_LISTED), `  … ${lines.length - MAX_LISTED} more`] : lines;
}

/** Decision facts first: what changes, what already has uncommitted changes, which scopes are leased. */
export function plannedApplyDialog(prepared: PreparedPlannedApply): string {
	const counts = Object.entries(operationCounts(prepared.operations)).map(([action, count]) => `${count} ${action}`).join(", ");
	const uncommitted = prepared.operations.filter((operation) => prepared.uncommitted.includes(operation.path));
	const nested = nestedRepositories(prepared.folders);
	const lines = [
		`Purpose: ${safeDisplay(prepared.purpose)}`,
		`Command: ${applyArgv(prepared).join(" ")}`,
		`Installer: ${prepared.installer}, in ${show(prepared.cwd)}`,
		"",
		`Planned changes: ${counts}; ${prepared.unchanged} managed links unchanged.`,
	];
	if (prepared.workspace) {
		let index = 0;
		for (const member of prepared.workspace.members) {
			lines.push(`${member.name} at ${member.head.slice(0, 12)} in ${show(member.root)} (${member.count} changes)`,
				...prepared.operations.slice(index, index + member.count).map(describe));
			index += member.count;
		}
		lines.push("Excluded:", ...prepared.workspace.excluded.map(({ name, reason }) => `  ${name}: ${safeDisplay(reason)}`),
			"Sequential, not atomic: stops at first failure. Earlier changes remain. No rollback or restart.");
	} else lines.push(...listed(prepared.operations.map(describe)));
	if (uncommitted.length) lines.push("", `Uncommitted Git changes at replaced or removed paths (${uncommitted.length}); approving overwrites them:`, ...listed(uncommitted.map(describe)));
	lines.push("", "Destinations:", ...prepared.destinations.map((destination) =>
		`  ${show(destination.path)} (${destination.exists ? "exists" : "missing"}): ${destination.worktree ? `Git worktree ${show(destination.worktree)}` : "non-Git folder"}`));
	if (nested.length) lines.push(`  ${nested.length} nested Git repositories inside the non-Git folders are treated as data; no lease is taken on them.`);
	lines.push(
		"",
		`Approving runs this installer once, only if its plan is still exactly this one. Leases on ${prepared.worktrees.length} worktree(s) and ${prepared.folders.length} folder(s) are held until it exits; they coordinate Pi sessions and do not confine the process.`,
		"Nothing is staged, committed, synced or reloaded.",
		"",
		"Details:",
		`  Plan: ${APPLY_PLAN_SCHEMA}, sha256 ${prepared.sha256}`,
		`  Executable: ${show(prepared.executable)}`,
		`  Repository: ${show(prepared.repository.root)} at ${prepared.repository.head.slice(0, 12)}, clean. Ignored files, PATH tools and user configuration remain trusted inputs.`,
		`  Timeout: ${prepared.timeoutMs / 1000}s. Stdin is closed; nothing is retried.`,
	);
	return lines.join("\n");
}

export function plannedApplyReceiptBase(prepared: PreparedPlannedApply): Omit<PlannedApplyReceipt, "status"> {
	return {
		schemaVersion: "planned-apply/v1",
		purpose: prepared.purpose,
		cwd: prepared.cwd,
		installer: prepared.installer,
		sha256: prepared.sha256,
		argv: applyArgv(prepared),
		...(prepared.workspace ? { workspace: prepared.workspace, workspacePlan: workspaceFingerprint(prepared) } : {}),
		worktrees: prepared.worktrees,
		folders: prepared.folders.map((folder) => folder.path),
		operations: operationCounts(prepared.operations),
	};
}

/** Rebinds everything shown in the confirmation, including a fresh plan; returns the first change, if any. */
export async function recheckPlannedApply(prepared: PreparedPlannedApply, dependencies: PlannedApplyDependencies = {}, signal?: AbortSignal): Promise<string | undefined> {
	try {
		if (await realpath(prepared.cwd) !== prepared.cwd) return "The working directory changed after confirmation";
		if (JSON.stringify(await bindRepository(prepared.cwd, signal)) !== JSON.stringify(prepared.repository)) return "The installer's repository changed after confirmation";
		if (await resolveExecutable("make", dependencies.env ?? process.env) !== prepared.executable) return "The make executable changed after confirmation";
		const current = await inspectPlan(prepared.cwd, prepared.repository, prepared.executable, dependencies, signal, !!prepared.workspace);
		if (current.sha256 !== prepared.sha256) return "The apply plan changed after confirmation";
		const scope = (plan: InspectedPlan) => JSON.stringify([plan.destinations, plan.folders, plan.uncommitted]);
		if (scope(current) !== scope(prepared)) return "A destination's ownership or Git state changed after confirmation";
		return undefined;
	} catch (error) {
		return `Recheck failed: ${error instanceof Error ? error.message : String(error)}`;
	}
}

/** Runs the installer bound to the confirmed plan, then reports whether it settled and what Git now shows. */
export async function executePlannedApply(prepared: PreparedPlannedApply, options: { signal?: AbortSignal; env?: NodeJS.ProcessEnv } = {}): Promise<PlannedApplyReceipt> {
	const { schemaVersion: _schema, writes: _writes, sha256: _sha256, ...run } = await executeAdminRun({
		purpose: prepared.purpose, cwd: prepared.cwd, repository: prepared.repository, writes: [], destructive: [], timeoutMs: prepared.timeoutMs,
		command: { kind: "argv", executable: prepared.executable, argv: applyArgv(prepared) },
	}, options);
	const receipt: PlannedApplyReceipt = { ...plannedApplyReceiptBase(prepared), ...run };
	if (run.status === "ok") {
		const settled = await runPlan(prepared.executable, prepared.cwd, options.env ?? process.env, options.signal, !!prepared.workspace)
			.then((bytes) => parsePlan(bytes, prepared.workspace ? prepared.repository : undefined).operations.length === 0).catch(() => undefined);
		if (settled !== undefined) receipt.settled = settled;
	}
	try {
		receipt.gitChanges = await Promise.all(prepared.worktrees.map(async (root) => ({
			root, uncommittedBefore: prepared.gitStatus[root] ?? 0,
			uncommittedAfter: (await uncommittedBeneath(root, prepared.destinations.filter((destination) => destination.worktree === root).map((destination) => destination.path))).size,
		})));
	} catch { /* Reporting only: the run's own status stands. */ }
	return receipt;
}
