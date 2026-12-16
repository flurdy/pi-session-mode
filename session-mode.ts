import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { realpath } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { basename, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { acquireFileLease, acquireFolderLease, acquireWorktreeLease, IntentPool, type FileLeaseResult, type FolderLeaseResult, type HeldFolderLease, type WorktreeLeaseResult, type AcquireFolderLeaseOptions } from "./lease.ts";
import { adminRunDialog, adminRunReceiptBase, executeAdminRun, prepareAdminRun, recheckAdminRun, type AdminRunReceipt, type PreparedAdminRun } from "./admin-run.ts";
import { executePlannedApply, plannedApplyDialog, plannedApplyReceiptBase, preparePlannedApply, recheckPlannedApply, type PlannedApplyReceipt, type PreparedPlannedApply } from "./planned-apply.ts";
import { isWithin, normalizeToolPath } from "./path.ts";
import { OperationReservation } from "./reservation.ts";
import { LeaseSet, type HeldScopes, type LeaseSetResult, type ScopeSetRequest } from "./lease-set.ts";
import { probeWorktreeLeaseOccupancies } from "./lease-observer.ts";
import { inventoryHeldLeases, type LeaseInventory, type LeaseInventoryOptions } from "./lease-inventory.ts";
import { defaultPackageActivationDependencies, activatePreparedPackage, preparePackageActivation, type PackageActivationEvidence, type PackageActivationLaunchOptions, type PackageActivationRequest, type PreparedPackageActivation } from "./package-activation.ts";
import { guardedToolBlockReason, implementPushCheck, lazyShellTargets, workspaceSyncCheck, type ImplementPushCheck } from "./policy.ts";
import type { ApprovalBody } from "./approval-dialog.ts";
import { APPROVAL_WAIT_MS, attendedConfirm, ringTerminalBell, type ApprovalOutcome, type AttentionSignal } from "./attention.ts";
import { scopedWriteBlockReason } from "./scoped-policy.ts";
import { resolveExplicitFiles, resolveExplicitFolders } from "./file-scope.ts";
import { registerHandoffSave } from "./handoff-save.ts";
import { publicationWrapperBlockReason, registerCommitPublication } from "./commit-publication.ts";
import { ADDITION_TIMEOUT_MS, parseRootArguments, parseRootFlag, resolveExplicitRoots, resolveWriteRoot, safeDisplay, scopeStatus } from "./scope.ts";
import { restoreSelection, selectionEntries, selectionFiles, selectionFolders, type Selection, type WorktreeSelection } from "./selection.ts";
import { verifiedReadOnlySubagents } from "./subagent-policy.ts";
import { captureWorktreeDirtySnapshot, compareDirtySnapshots, type DirtySnapshotResult } from "./dirty-snapshot.ts";

export type SessionMode = "implement" | "plan";
export type SessionGuardState = "acquiring" | "implement" | "lazy" | "plan" | "implement-blocked" | "lost" | "unguarded";
export interface PackageActivationAdapter {
	prepare(request: PackageActivationRequest, signal?: AbortSignal): Promise<PreparedPackageActivation>;
	activate(request: PackageActivationRequest, prepared: PreparedPackageActivation, options?: PackageActivationLaunchOptions): Promise<PackageActivationEvidence>;
	acquireSettingsLease(file: string, options: { sessionId: string; signal?: AbortSignal; expectedFile?: string }): Promise<FileLeaseResult>;
}
export interface SessionModeDependencies {
	acquireLease(cwd: string, options: { sessionId: string; signal?: AbortSignal; expectedRoot?: string }): Promise<WorktreeLeaseResult>;
	acquireFile?(file: string, options: { sessionId: string; signal?: AbortSignal; expectedFile?: string }): Promise<FileLeaseResult>;
	acquireFolder?(dir: string, options: AcquireFolderLeaseOptions): Promise<FolderLeaseResult>;
	resolveFiles?(paths: string[], cwd: string, signal?: AbortSignal): Promise<string[]>;
	resolveFolders?(paths: string[], cwd: string, signal?: AbortSignal): Promise<string[]>;
	isDisabled(): boolean;
	readOnlySubagents(cwd: string, preferredProvider?: string): Promise<ReadonlySet<string>>;
	packageActivation?: PackageActivationAdapter;
	inventory?(options: LeaseInventoryOptions): Promise<LeaseInventory>;
	/** Wait bounds offered after native-write contention (the first is the default) and the minimum retry interval. */
	contentionWait?: { budgetsMs: readonly number[]; pollMs: number };
	/** How long attended approval dialogs wait for an answer before expiring. */
	approvalWaitMs?: number;
	/** Attention signal shown when a session-mode dialog starts waiting for the user. */
	attention?: AttentionSignal;
	/** Snapshots the uncommitted state of the worktree owning a path, for evidence-backed dirty release. */
	dirtySnapshot?(path: string, signal?: AbortSignal): Promise<DirtySnapshotResult>;
}
export interface SessionModeController {
	readonly mode: SessionMode;
	readonly state: SessionGuardState;
	readonly roots: readonly string[];
	readonly files: readonly string[];
	readonly folders: readonly string[];
}
interface Implementation {
	generation: number;
	key: string;
	requestedRoots: readonly string[];
	requestedFiles: readonly string[];
	requestedFolders: readonly string[];
	persist: boolean;
	/** A failed addition started from healthy lazy mode keeps lazy intent. */
	retainLazy: boolean;
	promise: Promise<void>;
}
const NATIVE_WRITE_TOOLS = new Set(["edit", "write", "multi_tool_use.parallel"]);
/** Entry types showing that an earlier process may already have run agent work in this session. */
const CONVERSATION_ENTRY_TYPES = new Set(["message", "custom_message", "compaction", "branch_summary"]);
type DirtyEvidence =
	| { root: string; verdict: "unchanged-since-startup"; entries: number; snapshotAt: string }
	| { root: string; verdict: "user-override"; unproven: string };
const CONTENTION_WAIT = { budgetsMs: [5 * 60_000, 30 * 60_000, 8 * 3_600_000], pollMs: 2_000 };
const CONTENTION_ATTEMPTS = 150, MAX_CONTENTION_POLL_MS = 30_000;
/** Retry spacing: about 150 attempts per budget, never below `minPollMs` nor above 30 seconds. */
export function contentionPollMs(budgetMs: number, minPollMs: number): number {
	return Math.max(minPollMs, Math.min(MAX_CONTENTION_POLL_MS, Math.round(budgetMs / CONTENTION_ATTEMPTS)));
}
const WAIT_OFFER_TIMEOUT_MS = 60_000;
const CONTENTION_GUIDANCE = "The user may be offered a bounded wait; if the write is still blocked, report it rather than retrying it automatically.";
function clock(ms: number): string {
	const seconds = Math.max(0, Math.ceil(ms / 1000));
	const pad = (value: number) => String(value).padStart(2, "0");
	if (seconds < 3600) return `${Math.floor(seconds / 60)}:${pad(seconds % 60)}`;
	return `${Math.floor(seconds / 3600)}:${pad(Math.floor(seconds / 60) % 60)}:${pad(seconds % 60)}`;
}
const WORKSPACE_SYNC_GUIDANCE = "Workspace Beads synchronization: only on an explicit user request, run exactly `make beads-sync` as its own Bash call; it opens one native confirmation in every guarded state and takes no lease, and other forms stay blocked. Never synchronize during list, resolver or triage workflows.";
const STATE_META: Record<SessionGuardState, { label: string; tone: "success" | "warning" | "error" }> = {
	acquiring: { label: "acquiring", tone: "warning" },
	implement: { label: "implement", tone: "success" },
	lazy: { label: "lazy", tone: "success" },
	plan: { label: "plan", tone: "warning" },
	"implement-blocked": { label: "conflict", tone: "error" },
	lost: { label: "lost", tone: "error" },
	unguarded: { label: "unguarded", tone: "error" },
};
function grantStatus(files: readonly string[], folders: readonly string[] = []): string {
	const names = [...files.map((file) => basename(file)), ...folders.map((folder) => `${basename(folder)}/`)]
		.map((name) => safeDisplay(JSON.stringify(name).slice(1, -1)));
	return `grants:${names.length}${names.length ? ` ${names.join(", ").slice(0, 100)}` : ""}`;
}
function boundedScopeList(values: readonly string[]): string {
	const visible: string[] = [];
	for (const value of values) {
		if (JSON.stringify([...visible, value]).length > 4000) break;
		visible.push(value);
	}
	return `${JSON.stringify(visible)}${visible.length < values.length ? ` (${values.length - visible.length} more; use the inspection command)` : ""}`;
}

export function registerSessionMode(pi: ExtensionAPI, dependencies: SessionModeDependencies = {
	acquireLease: acquireWorktreeLease,
	acquireFile: acquireFileLease,
	resolveFiles: resolveExplicitFiles,
	isDisabled: () => process.env.PI_SESSION_GUARD === "0",
	readOnlySubagents: (cwd, provider) => verifiedReadOnlySubagents(cwd, { preferredProvider: provider }),
}): SessionModeController {
	registerHandoffSave(pi);
	const reservation = new OperationReservation();
	const publication = registerCommitPublication(pi, {}, { ownLifecycle: false, reservation });
	let adminRun: { abort: AbortController; done: Promise<void> } | undefined;
	let contentionWait: AbortController | undefined;
	let mode: SessionMode = "implement";
	let state: SessionGuardState = "acquiring";
	let selection: Selection = { mode: "implement", scope: { kind: "cwd" } };
	let toolsBeforeGuard: string[] | undefined;
	let readOnlySubagents: ReadonlySet<string> = new Set();
	let discoveryFailed = false, warningShown = false, discoveryGeneration = 0;
	let generation = 0, shuttingDown = false;
	let currentContext: ExtensionContext | undefined;
	let implementation: Implementation | undefined;
	let dynamicAcquisition: symbol | undefined;
	let packageActivationOperation: symbol | undefined;
	let packageActivationDrain: Promise<void> | undefined;
	let releaseOperation: symbol | undefined;
	const activeWrites = new Set<string>();
	const dirtySnapshot = dependencies.dirtySnapshot ?? captureWorktreeDirtySnapshot;
	/** Uncommitted state of the startup cwd worktree, trusted only when captured before any tool ran. */
	let startupEvidence: DirtySnapshotResult = { kind: "unavailable", reason: "no session-startup snapshot" };
	let startupCapture: AbortController | undefined;
	let activityStarted = false;
	let lastFailure: { requested: readonly string[]; result: LeaseSetResult | string } | undefined;
	let activationDependencies: ReturnType<typeof defaultPackageActivationDependencies> | undefined;
	const defaultActivationDependencies = () => activationDependencies ??= defaultPackageActivationDependencies();
	const packageActivation: PackageActivationAdapter = dependencies.packageActivation ?? {
		prepare: (request, signal) => preparePackageActivation(request, defaultActivationDependencies(), signal),
		activate: (request, prepared, options) => activatePreparedPackage(request, prepared, defaultActivationDependencies(), options),
		acquireSettingsLease: (file, options) => acquireFileLease(file, options),
	};
	const leases = new LeaseSet(dependencies.acquireLease, resolveExplicitRoots, () => {
		generation++;
		adminRun?.abort.abort("lease lost: the session's scope leases were revoked");
		contentionWait?.abort("lease lost");
		mode = "plan";
		selection = { mode: "plan" };
		guardTools();
		const ctx = currentContext;
		if (!ctx || shuttingDown) return;
		setState(ctx, "lost");
		try { persistSelection(selection); } catch { /* Write authority is already revoked. */ }
		void refreshReadOnlySubagents(ctx).catch(() => {});
		notify(ctx, "A scope lease was lost. All worktree and file scopes are now guarded; reacquire explicitly.", "error");
	}, {
		acquireFile: dependencies.acquireFile ?? acquireFileLease,
		resolveFiles: dependencies.resolveFiles ?? resolveExplicitFiles,
		acquireFolder: dependencies.acquireFolder ?? acquireFolderLease,
		resolveFolders: dependencies.resolveFolders ?? ((paths, cwd, signal) => resolveExplicitFolders(paths, cwd, signal ? { signal } : {})),
		// An interrupted admin run may still be writing; keep every surviving scope locked until it has ended.
		holdReleaseOnLoss: () => adminRun?.done,
	});

	pi.registerFlag("plan", { description: "Start in guarded plan mode without leases", type: "boolean", default: false });
	pi.registerFlag("implement", { description: "Acquire the cwd worktree lease", type: "boolean", default: false });
	pi.registerFlag("lazy", { description: "Hold no worktree lease until the first native edit/write; overrides restored scopes", type: "boolean", default: false });
	pi.registerFlag("lease-roots", { description: "Explicit worktree roots as a JSON array; overrides restored scopes", type: "string" });

	const approvalWait = clock(dependencies.approvalWaitMs ?? APPROVAL_WAIT_MS);
	const approve = (ctx: ExtensionContext, title: string, message: string | ApprovalBody, signal?: AbortSignal): Promise<ApprovalOutcome> =>
		attendedConfirm(ctx, title, message, { ...(signal ? { signal } : {}), waitMs: dependencies.approvalWaitMs, attention: dependencies.attention });
	function notify(ctx: ExtensionContext, text: string, level: "info" | "warning" | "error" = "info"): void {
		const escaped = safeDisplay(text.slice(0, 12_000));
		const bounded = escaped.length > 12_000 || text.length > 12_000 ? `${escaped.slice(0, 11_970)} … (truncated)` : escaped;
		try { ctx.ui.notify(bounded, level); } catch { /* UI is not an authority boundary. */ }
	}
	function warnDiscovery(ctx: ExtensionContext): void {
		if (shuttingDown || !discoveryFailed || warningShown || !["plan", "lazy", "implement-blocked", "lost"].includes(state)) return;
		warningShown = true;
		notify(ctx, "Read-only subagent verification failed; direct agent launches remain blocked.", "warning");
	}
	function setState(ctx: ExtensionContext, next: SessionGuardState): void {
		state = next;
		const { label, tone } = STATE_META[next];
		try {
			const guarded = next === "lost" || next === "unguarded";
			ctx.ui.setStatus("session-mode-leases", scopeStatus(guarded ? [] : leases.roots));
			const files = guarded ? [] : leases.files, folders = guarded ? [] : leases.folders;
			const granted = files.length + folders.length > 0;
			ctx.ui.setStatus("session-mode-grants", granted ? grantStatus(files, folders) : undefined);
			ctx.ui.setStatus("session-mode", ctx.ui.theme.fg(tone, label));
			ctx.ui.setWidget("session-mode-grants", granted ? [`${grantStatus(files, folders)} — /grants for exact paths`] : undefined);
		} catch { /* State enforcement does not depend on rendering. */ }
		warnDiscovery(ctx);
	}
	function resetDiscovery(): void {
		discoveryGeneration++;
		readOnlySubagents = new Set();
		discoveryFailed = false;
		warningShown = false;
	}
	async function refreshReadOnlySubagents(ctx: ExtensionContext, provider = ctx.model?.provider): Promise<void> {
		const ticket = ++discoveryGeneration;
		try {
			const verified = await dependencies.readOnlySubagents(ctx.cwd, provider);
			if (ticket === discoveryGeneration) { readOnlySubagents = verified; discoveryFailed = false; }
		} catch {
			if (ticket === discoveryGeneration) { readOnlySubagents = new Set(); discoveryFailed = true; }
		}
		if (ticket === discoveryGeneration) warnDiscovery(ctx);
	}
	function guardTools(): void {
		toolsBeforeGuard ??= pi.getActiveTools();
		pi.setActiveTools(toolsBeforeGuard.filter((name) => name !== "edit" && name !== "write"));
	}
	function restoreTools(): void {
		if (!toolsBeforeGuard) return;
		pi.setActiveTools(toolsBeforeGuard);
		toolsBeforeGuard = undefined;
	}
	function unguarded(ctx: ExtensionContext): void { resetDiscovery(); restoreTools(); setState(ctx, "unguarded"); }
	function persistSelection(value: Selection): void {
		for (const entry of selectionEntries(value)) pi.appendEntry("session-mode", entry);
	}
	/**
	 * Snapshots the cwd worktree of a fresh process startup in the background. The result is evidence
	 * only if no tool or user shell command of this session started before it completed, so it predates
	 * every session action.
	 */
	function beginStartupSnapshot(reason: unknown, ctx: ExtensionContext): void {
		startupCapture?.abort(); startupCapture = undefined; activityStarted = false;
		const entries = typeof ctx.sessionManager.getEntries === "function" ? ctx.sessionManager.getEntries() : undefined;
		const untrusted = reason !== "startup" ? `the session started by ${typeof reason === "string" ? reason : "an unknown event"}, not a fresh process startup`
			: dependencies.isDisabled() ? "the session guard was disabled at startup"
			: !entries || entries.some((entry) => CONVERSATION_ENTRY_TYPES.has(entry.type)) ? "the session already had conversation history at startup"
			: undefined;
		if (untrusted) { startupEvidence = { kind: "unavailable", reason: untrusted }; return; }
		startupEvidence = { kind: "unavailable", reason: "the session-startup snapshot had not completed" };
		const capture = new AbortController();
		startupCapture = capture;
		const settle = (result: DirtySnapshotResult) => {
			if (startupCapture !== capture) return;
			startupCapture = undefined;
			startupEvidence = activityStarted ? { kind: "unavailable", reason: "a tool or user shell command started before the session-startup snapshot completed" } : result;
		};
		dirtySnapshot(ctx.cwd, capture.signal).then(settle, () => settle({ kind: "unavailable", reason: "the session-startup snapshot failed" }));
	}
	/** Proves a dirty root releasable only when its uncommitted state equals the trusted startup snapshot. */
	async function unchangedSinceStartup(root: string, signal?: AbortSignal): Promise<{ entries: number; snapshotAt: string } | { unproven: string }> {
		if (startupEvidence.kind !== "snapshot") return { unproven: startupEvidence.reason };
		const baseline = startupEvidence.snapshot;
		if (baseline.root !== root) return { unproven: "no session-startup snapshot covers this worktree" };
		const now = await dirtySnapshot(root, signal);
		if (now.kind !== "snapshot") return { unproven: now.reason };
		const comparison = compareDirtySnapshots(baseline, now.snapshot);
		return comparison.kind === "unchanged" ? { entries: comparison.entries, snapshotAt: baseline.takenAt } : { unproven: comparison.reason };
	}
	function current(ticket: number): boolean { return ticket === generation && !shuttingDown; }
	/** Lazy means implementation intent while no worktree lease is held. */
	function activeState(): "implement" | "lazy" {
		return selection.mode === "implement" && selection.scope.kind === "lazy" && leases.roots.length === 0 ? "lazy" : "implement";
	}
	function writable(): boolean {
		return (state === "implement" && leases.live) || (state === "lazy" && leases.roots.length === 0 && ((leases.files.length === 0 && leases.folders.length === 0) || leases.live));
	}
	function acquisitionEligible(): boolean {
		return !dependencies.isDisabled() && writable() && (state === "lazy" || leases.roots.length > 0);
	}
	function scopeBusy(): boolean {
		return shuttingDown || Boolean((implementation && current(implementation.generation)) || dynamicAcquisition || packageActivationOperation || releaseOperation || reservation.holder) || activeWrites.size > 0;
	}
	function rejectBusy(ctx: ExtensionContext): boolean {
		if (ctx.isIdle() && !ctx.hasPendingMessages()) return false;
		notify(ctx, "Cannot change session mode while Pi is busy.", "warning");
		return true;
	}
	async function failScope(
		ctx: ExtensionContext, result: LeaseSetResult | string, requested: readonly string[], ticket: number, persist: boolean,
		options: { legacyContention?: boolean; retainLazy?: boolean } = {},
	): Promise<void> {
		if (!current(ticket) || state === "lost") return;
		lastFailure = { requested, result };
		const retained = leases.live || (options.retainLazy === true && selection.mode === "implement" && selection.scope.kind === "lazy");
		if (retained) {
			mode = "implement";
			restoreTools();
			setState(ctx, activeState());
		} else {
			selection = options.legacyContention ? { mode: "implement", scope: { kind: "cwd" } } : { mode: "plan" };
			mode = selection.mode;
			guardTools();
			await refreshReadOnlySubagents(ctx);
			if (!current(ticket)) return;
			if (persist) {
				try { persistSelection(selection); }
				catch { notify(ctx, "Safe plan mode could not be saved; use --plan when restarting.", "error"); }
			}
			setState(ctx, typeof result !== "string" && result.kind === "contended" ? "implement-blocked" : "plan");
		}
		const authority = leases.live ? "Existing valid leases are retained." : retained ? "The session remains lazy; no worktree lease is held." : "No scope leases are held; writes remain guarded.";
		if (typeof result !== "string" && result.kind === "contended") {
			const value = "root" in result ? result.root : "file" in result ? result.file : result.dir;
			const escaped = safeDisplay(value);
			const target = JSON.stringify(escaped.length > 1000 ? `${escaped.slice(0, 970)} … (truncated)` : escaped);
			const via = "intent" in result && result.intent ? `, which holds the folder ${JSON.stringify(safeDisplay(result.intent).slice(0, 1000))}` : "";
			if ("root" in result) notify(ctx, `Worktree ${target} is held by another live session. ${authority} Use /leases to inspect, /plan for read-only work, or /implement <root> for a disjoint worktree.`, "warning");
			else if ("file" in result) notify(ctx, `Exact file ${target} is held by another live session${via}. ${authority} Use /grants to inspect, /plan for read-only work, or /grant-file <file> for a disjoint file.`, "warning");
			else notify(ctx, `Folder ${target} overlaps a grant held by another live session${via}. ${authority} Use /lease-holders to inspect or /plan for read-only work.`, "warning");
		} else {
			notify(ctx, `Scope acquisition failed: ${JSON.stringify(lastFailure)}. ${authority}`, "error");
		}
	}

	function selected(scope: WorktreeSelection, scopes: Pick<HeldScopes, "files" | "folders">): Selection {
		return { mode: "implement", scope, ...(scopes.files.length ? { files: scopes.files } : {}), ...(scopes.folders.length ? { folders: scopes.folders } : {}) };
	}
	function enterScopes(
		ctx: ExtensionContext,
		request: ScopeSetRequest,
		scopeFor: (scopes: HeldScopes, originCwd?: string) => WorktreeSelection,
		persist = false,
		expected?: { roots?: readonly string[]; files?: readonly string[]; folders?: readonly string[]; originCwd?: string },
		legacyImplicit = false,
	): Promise<void> {
		currentContext = ctx;
		const key = JSON.stringify([ctx.cwd, request, expected]);
		if (implementation && current(implementation.generation)) {
			if (implementation.key !== key) { notify(ctx, "Another scope transition is acquiring; try again when it finishes.", "warning"); return Promise.resolve(); }
			implementation.persist ||= persist;
			return implementation.promise;
		}
		const requestedRoots = request.worktrees.kind === "paths" ? request.worktrees.paths : request.worktrees.kind === "cwd" ? [ctx.cwd] : [];
		const operation: Implementation = { generation: ++generation, key, requestedRoots, requestedFiles: request.files, requestedFolders: request.folders ?? [], persist, retainLazy: state === "lazy", promise: undefined! };
		implementation = operation;
		operation.promise = doAcquire(ctx, request, scopeFor, operation, expected, legacyImplicit).finally(() => {
			if (implementation === operation) implementation = undefined;
		});
		return operation.promise;
	}
	async function doAcquire(
		ctx: ExtensionContext,
		request: ScopeSetRequest,
		scopeFor: (scopes: HeldScopes, originCwd?: string) => WorktreeSelection,
		operation: Implementation,
		expected?: { roots?: readonly string[]; files?: readonly string[]; folders?: readonly string[]; originCwd?: string },
		legacyImplicit = false,
	): Promise<void> {
		const ticket = operation.generation;
		mode = "implement"; guardTools(); setState(ctx, "acquiring");
		try {
			await leases.draining;
			if (!current(ticket)) return;
			if (dependencies.isDisabled()) {
				await leases.releaseAll();
				if (!current(ticket)) return;
				unguarded(ctx); notify(ctx, "Session guard disabled by PI_SESSION_GUARD=0.", "warning"); return;
			}
			const requested = [...operation.requestedRoots, ...operation.requestedFiles, ...operation.requestedFolders];
			const originCwd = request.worktrees.kind === "paths" ? await realpath(ctx.cwd) : undefined;
			if (!current(ticket)) return;
			if (expected?.originCwd !== undefined && originCwd !== expected.originCwd) {
				await failScope(ctx, "Restored origin cwd changed; select scopes explicitly", requested, ticket, true); return;
			}
			if (!current(ticket)) return;
			let candidate: Selection = selection;
			const result = await leases.addScopes(request, ctx.cwd, ctx.sessionManager.getSessionId(), (scopes) => {
				if (!current(ticket)) throw new Error("Scope transition superseded");
				candidate = selected(scopeFor(scopes, originCwd), scopes);
				if (operation.persist) persistSelection(candidate);
			}, expected && { ...(expected.roots ? { roots: expected.roots } : {}), ...(expected.files ? { files: expected.files } : {}), ...(expected.folders ? { folders: expected.folders } : {}) });
			if (!current(ticket)) return;
			if (result.kind === "held" && leases.live) {
				selection = candidate; lastFailure = undefined; mode = "implement";
				resetDiscovery(); restoreTools(); setState(ctx, activeState());
				if (state === "lazy") await refreshReadOnlySubagents(ctx);
			} else if (result.kind === "unguarded" && legacyImplicit && leases.files.length === 0 && leases.folders.length === 0) {
				selection = { mode: "implement", scope: { kind: "cwd" } };
				if (operation.persist) persistSelection(selection);
				unguarded(ctx); notify(ctx, `Session guard unavailable (${result.reason}). This session is unguarded.`, "error");
			} else {
				await failScope(ctx, result, requested, ticket, operation.persist, { legacyContention: legacyImplicit && result.kind === "contended", retainLazy: operation.retainLazy });
			}
		} catch (error) {
			if (current(ticket)) await failScope(ctx, error instanceof Error ? error.message : String(error), [...operation.requestedRoots, ...operation.requestedFiles, ...operation.requestedFolders], ticket, operation.persist, { retainLazy: operation.retainLazy });
		}
	}
	async function enterImplement(ctx: ExtensionContext, paths?: string[], persist = false): Promise<void> {
		if (paths === undefined && leases.roots.length > 0 && leases.live && state === "implement" && !dependencies.isDisabled()) return;
		if (paths === undefined) return enterScopes(ctx, { worktrees: { kind: "cwd" }, files: [] }, () => ({ kind: "cwd" }), persist, undefined, true);
		return enterScopes(ctx, { worktrees: { kind: "paths", paths }, files: [] }, (scopes, originCwd) => ({ kind: "roots", roots: scopes.roots, originCwd: originCwd! }), persist);
	}
	/** Grants keep held worktrees or lazy intent; otherwise they form a grant-only implementation scope. */
	function grantScope(): WorktreeSelection {
		return selection.mode === "implement" && (leases.roots.length > 0 || selection.scope.kind === "lazy") ? selection.scope : { kind: "none" };
	}
	function enterFiles(ctx: ExtensionContext, paths: string[], expectedFiles: readonly string[], persist = false): Promise<void> {
		const preserved = grantScope();
		return enterScopes(ctx, { worktrees: { kind: "none" }, files: paths }, () => preserved, persist, { files: expectedFiles });
	}
	function enterFolders(ctx: ExtensionContext, paths: string[], expectedFolders: readonly string[], persist = false): Promise<void> {
		const preserved = grantScope();
		return enterScopes(ctx, { worktrees: { kind: "none" }, files: [], folders: paths }, () => preserved, persist, { folders: expectedFolders });
	}
	/**
	 * Select lazy intent: release held worktree leases while keeping live exact-file grants, or
	 * reacquire restored grants. Returns the released roots when it completed without reacquisition.
	 */
	async function enterLazy(ctx: ExtensionContext, persist: boolean, restored?: { originCwd: string; files: readonly string[]; folders: readonly string[] }): Promise<readonly string[] | undefined> {
		currentContext = ctx;
		const ticket = ++generation;
		let originCwd: string;
		try { originCwd = await realpath(ctx.cwd); }
		catch (error) { await failScope(ctx, `Cannot resolve the lazy origin cwd: ${String(error)}`, [], ticket, persist); return; }
		if (!current(ticket)) return;
		if (restored && restored.originCwd !== originCwd) {
			await failScope(ctx, "Restored lazy origin cwd changed; reselect with /lazy, /implement or /grant-file", [], ticket, true);
			return;
		}
		const scope = { kind: "lazy", originCwd } as const;
		if (restored && (restored.files.length || restored.folders.length)) {
			const url = (path: string) => pathToFileURL(path).href;
			await enterScopes(ctx, { worktrees: { kind: "none" }, files: restored.files.map(url), folders: restored.folders.map(url) }, () => scope, true, { files: restored.files, folders: restored.folders });
			return;
		}
		const released = leases.roots;
		selection = selected(scope, leases.live ? { files: leases.files, folders: leases.folders } : { files: [], folders: [] });
		mode = "implement"; lastFailure = undefined;
		let checkpointFailed = false;
		if (persist) { try { persistSelection(selection); } catch { checkpointFailed = true; } }
		if (released.length) await leases.releaseWorktrees();
		if (!current(ticket)) return;
		restoreTools(); setState(ctx, activeState());
		if (checkpointFailed) notify(ctx, `Lazy mode could not be saved; use --lazy when restarting.${released.length ? " Worktree leases have been released." : ""}`, "error");
		await refreshReadOnlySubagents(ctx);
		return current(ticket) ? released : undefined;
	}
	async function reportDirty(ctx: ExtensionContext, roots: readonly string[], ticket: number, action: string): Promise<boolean> {
		for (const root of roots) {
			try {
				const result = await pi.exec("git", ["-C", root, "status", "--porcelain"], { timeout: 2000 });
				if (result.code === 0 && result.stdout.trim()) notify(ctx, `${action} with a dirty worktree: ${JSON.stringify(root)}; changes remain on disk.`, "warning");
			} catch { /* Dirty-state reporting is advisory. */ }
			if (!current(ticket)) return false;
		}
		return true;
	}
	function enterRestored(ctx: ExtensionContext, restored: Exclude<Selection, { mode: "plan" }>): Promise<void> {
		const files = [...selectionFiles(restored)], folders = [...selectionFolders(restored)];
		const worktrees: ScopeSetRequest["worktrees"] = restored.scope.kind === "roots"
			? { kind: "paths", paths: restored.scope.roots.map((root) => pathToFileURL(root).href) }
			: restored.scope.kind === "cwd" ? { kind: "cwd" } : { kind: "none" };
		return enterScopes(
			ctx,
			{ worktrees, files: files.map((file) => pathToFileURL(file).href), folders: folders.map((folder) => pathToFileURL(folder).href) },
			(scopes) => restored.scope.kind === "roots" ? { ...restored.scope, roots: scopes.roots } : restored.scope,
			restored.scope.kind === "roots" || files.length > 0 || folders.length > 0,
			{
				...(restored.scope.kind === "roots" ? { roots: restored.scope.roots, originCwd: restored.scope.originCwd } : {}),
				...(files.length ? { files } : {}),
				...(folders.length ? { folders } : {}),
			},
			worktrees.kind === "cwd" && files.length === 0 && folders.length === 0,
		);
	}

	pi.registerCommand("plan", {
		description: "Guard writes and release every worktree and file lease",
		handler: async (_args, ctx) => {
			if (rejectBusy(ctx)) return;
			currentContext = ctx;
			const ticket = ++generation;
			const roots = leases.roots;
			mode = "plan"; selection = { mode: "plan" }; lastFailure = undefined;
			guardTools(); setState(ctx, dependencies.isDisabled() ? "unguarded" : "plan");
			let checkpointFailure: { error: unknown } | undefined;
			try { persistSelection(selection); } catch (error) { checkpointFailure = { error }; }
			await leases.releaseAll();
			if (!current(ticket)) return;
			if (dependencies.isDisabled()) restoreTools();
			setState(ctx, dependencies.isDisabled() ? "unguarded" : "plan");
			if (checkpointFailure) {
				notify(ctx, "Plan mode could not be saved; use --plan when restarting. Leases have been released.", "error");
				throw checkpointFailure.error;
			}
			await refreshReadOnlySubagents(ctx);
			if (!current(ticket)) return;
			if (!(await reportDirty(ctx, roots.length ? roots : [ctx.cwd], ticket, "Entering plan mode"))) return;
			setState(ctx, dependencies.isDisabled() ? "unguarded" : "plan");
		},
	});
	pi.registerCommand("lazy", {
		description: "Release worktree leases, keep exact-file grants, and acquire a worktree only on the next native write",
		handler: async (_args, ctx) => {
			if (rejectBusy(ctx)) return;
			if (dependencies.isDisabled()) { notify(ctx, "Lazy mode is unavailable while the guard is disabled.", "warning"); return; }
			if (scopeBusy()) { notify(ctx, "Another scope transition is active; try again when it finishes.", "warning"); return; }
			const released = await enterLazy(ctx, true);
			if (released?.length) await reportDirty(ctx, released, generation, "Returning to lazy mode");
		},
	});
	pi.registerCommand("implement", {
		description: "Acquire cwd, or add explicitly named worktree roots",
		handler: async (args, ctx) => {
			if (rejectBusy(ctx)) return;
			try {
				const paths = parseRootArguments(args);
				await enterImplement(ctx, paths.length ? paths : undefined, true);
			} catch (error) {
				if ((implementation && current(implementation.generation)) || state === "lost") {
					lastFailure = { requested: [], result: String(error) };
					notify(ctx, `Scope error: ${String(error)}`, "error");
					return;
				}
				await failScope(ctx, String(error), [], ++generation, true, { retainLazy: state === "lazy" });
			}
		},
	});
	function registerGrantCommand(name: string, spec: {
		description: string; label: string; noun: string; title: string;
		body(display: string): string;
		resolve(paths: string[], cwd: string): Promise<string[]>;
		enter(ctx: ExtensionContext, paths: string[], expected: readonly string[]): Promise<void>;
	}): void {
		pi.registerCommand(name, {
			description: spec.description,
			handler: async (args, ctx) => {
				if (rejectBusy(ctx)) return;
				if (dependencies.isDisabled()) { notify(ctx, `${spec.label} grants are unavailable while the guard is disabled.`, "warning"); return; }
				if (ctx.mode !== "tui" || !ctx.hasUI) { notify(ctx, `${spec.label} grants require interactive TUI confirmation.`, "warning"); return; }
				const ticket = generation, sessionId = ctx.sessionManager.getSessionId();
				const confirmationCurrent = () => {
					try { return current(ticket) && currentContext?.sessionManager.getSessionId() === sessionId && ctx.sessionManager.getSessionId() === sessionId; }
					catch { return false; }
				};
				const sessionChanged = () => notify(ctx, `${spec.label} grant cancelled because the session changed.`, "warning");
				try {
					const paths = parseRootArguments(args);
					if (!paths.length) throw new Error(`Expected at least one ${spec.noun} path`);
					const expected = await spec.resolve(paths, ctx.cwd);
					if (!confirmationCurrent()) { sessionChanged(); return; }
					if (rejectBusy(ctx)) return;
					const display = expected.map((path) => safeDisplay(JSON.stringify(path))).join("\n");
					if (display.length > 10_000) throw new Error(`${spec.label} confirmation scope is too large`);
					const outcome = await approve(ctx, spec.title, spec.body(display), ctx.signal);
					if (outcome === "expired") { notify(ctx, `${spec.label} grant approval expired after ${approvalWait}; nothing was granted.`, "warning"); return; }
					if (outcome !== "approved") { notify(ctx, `${spec.label} grant cancelled.`); return; }
					if (!confirmationCurrent()) { sessionChanged(); return; }
					if (rejectBusy(ctx)) return;
					if (dependencies.isDisabled() || ctx.mode !== "tui" || !ctx.hasUI) { notify(ctx, `${spec.label} grant cancelled because the authorization context changed.`, "warning"); return; }
					await spec.enter(ctx, paths, expected);
				} catch (error) {
					if (!confirmationCurrent()) { sessionChanged(); return; }
					if ((implementation && current(implementation.generation)) || state === "lost") {
						lastFailure = { requested: [], result: String(error) };
						notify(ctx, `Grant error: ${String(error)}`, "error"); return;
					}
					await failScope(ctx, String(error), [], ++generation, true, { retainLazy: state === "lazy" });
				}
			},
		});
	}
	const resolveFolders = (paths: string[], cwd: string) => (dependencies.resolveFolders ?? ((values: string[], base: string) => resolveExplicitFolders(values, base)))(paths, cwd);
	registerGrantCommand("grant-file", {
		description: "Confirm and acquire exact non-repository file grants",
		label: "Exact-file", noun: "exact file", title: "Grant exact file writes?",
		body: (display) => `The native edit/write tools may change only these non-repository files while their leases remain held:\n\n${display}\n\nWith file-only scopes, obvious Bash, package, Git, system and writer-subagent mutations remain guarded. Other extensions, editors, users and machines are not confined.`,
		resolve: (paths, cwd) => (dependencies.resolveFiles ?? resolveExplicitFiles)(paths, cwd),
		enter: (ctx, paths, expected) => enterFiles(ctx, paths, expected, true),
	});
	registerGrantCommand("grant-folder", {
		description: "Confirm and acquire non-repository folder grants for native edit/write",
		label: "Folder", noun: "folder", title: "Grant folder writes?",
		body: (display) => `The native edit/write tools may create and change non-repository files beneath these folders while their leases remain held:\n\n${display}\n\nRepositories, symlink escapes, hardlinks and Git administration inside them stay excluded. This does not authorize Bash: without a worktree lease, obvious Bash, package, Git, system and writer-subagent mutations remain guarded, and run_admin needs its own confirmation per run. Other extensions, editors, users and machines are not confined.`,
		resolve: resolveFolders,
		enter: (ctx, paths, expected) => enterFolders(ctx, paths, expected, true),
	});
	async function heldGrantIdentity(value: string, cwd: string): Promise<string | undefined> {
		const held = [...leases.files, ...leases.folders];
		const requested = normalizeToolPath(value, cwd);
		const candidates = [requested, await realpath(requested).catch(() => undefined), await realpath(dirname(requested)).then((parent) => join(parent, basename(requested)), () => undefined)];
		return candidates.find((candidate) => candidate !== undefined && held.includes(candidate));
	}
	pi.registerCommand("revoke-grants", {
		description: "Release named (or all) exact-file and folder grants; worktree leases stay held",
		handler: async (args, ctx) => {
			if (rejectBusy(ctx)) return;
			if (scopeBusy()) { notify(ctx, "Another scope transition or operation is active; try again when it finishes.", "warning"); return; }
			try {
				const paths = parseRootArguments(args);
				const targets: string[] = [];
				for (const path of paths) {
					const identity = await heldGrantIdentity(path, ctx.cwd);
					if (!identity) { notify(ctx, `${safeDisplay(JSON.stringify(path))} is not a held grant; nothing was revoked. Use /grants to list them.`, "error"); return; }
					targets.push(identity);
				}
				if (!paths.length) targets.push(...leases.files, ...leases.folders);
				if (!targets.length) { notify(ctx, "No exact-file or folder grants are held."); return; }
				const ticket = ++generation;
				const remaining = { files: leases.files.filter((file) => !targets.includes(file)), folders: leases.folders.filter((folder) => !targets.includes(folder)) };
				const scope = selection.mode === "implement" ? selection.scope : { kind: "none" } as const;
				const grantOnly = leases.roots.length === 0 && scope.kind !== "lazy";
				const next: Selection = grantOnly && !remaining.files.length && !remaining.folders.length ? { mode: "plan" } : selected(scope, remaining);
				let checkpointFailed = false;
				try { persistSelection(next); } catch { checkpointFailed = true; }
				selection = next; lastFailure = undefined;
				await leases.releaseGrants(targets);
				if (!current(ticket)) return;
				if (next.mode === "plan") { mode = "plan"; guardTools(); setState(ctx, "plan"); await refreshReadOnlySubagents(ctx); }
				else setState(ctx, activeState());
				notify(ctx, `Revoked grants ${boundedScopeList(targets)}.${next.mode === "plan" ? " No scopes remain; the session is guarded in plan mode." : ""}`);
				if (checkpointFailed) notify(ctx, "Grants were revoked, but the selection could not be saved; restart with --plan or reselect scopes.", "error");
			} catch (error) { notify(ctx, `Revoke error: ${String(error)}`, "error"); }
		},
	});
	pi.registerCommand("grants", {
		description: "Show held exact-file and folder grants or inspect identities",
		handler: async (args, ctx) => {
			try {
				const paths = parseRootArguments(args);
				const inspected = paths.length
					? await (dependencies.resolveFiles ?? resolveExplicitFiles)(paths, ctx.cwd).catch(() => resolveFolders(paths, ctx.cwd))
					: undefined;
				const requested = implementation && current(implementation.generation) ? [...implementation.requestedFiles, ...implementation.requestedFolders] : undefined;
				notify(ctx, JSON.stringify({ state: STATE_META[state].label, held: leases.files, folders: leases.folders, requested, inspected, lastFailure }));
			} catch (error) { notify(ctx, `Grant inspection unavailable: ${String(error)}`, "error"); }
		},
	});
	pi.registerCommand("leases", {
		description: "Show held scopes or inspect explicit roots without acquiring",
		handler: async (args, ctx) => {
			try {
				const paths = parseRootArguments(args);
				const requested = paths.length ? await resolveExplicitRoots(paths, ctx.cwd) : implementation && current(implementation.generation) ? implementation.requestedRoots : undefined;
				const observations = paths.length ? await probeWorktreeLeaseOccupancies(requested!, { selfPid: -1 }) : undefined;
				notify(ctx, JSON.stringify({ state: STATE_META[state].label, held: leases.roots, requested, lastFailure, observations }));
			} catch (error) { notify(ctx, `Lease inspection unavailable: ${String(error)}`, "error"); }
		},
	});
	pi.registerCommand("lease-holders", {
		description: "Show every live local Pi session's held leases without acquiring",
		handler: async (_args, ctx) => {
			try {
				const inventory = await (dependencies.inventory ?? inventoryHeldLeases)({ signal: ctx.signal });
				const payload = { state: STATE_META[state].label, held: { worktrees: leases.roots, files: leases.files, folders: leases.folders }, inventory, omittedSessions: 0 };
				while (inventory.kind === "inventory" && JSON.stringify(payload).length > 10_000 && inventory.sessions.length > 1) {
					inventory.sessions.pop(); payload.omittedSessions++;
				}
				notify(ctx, JSON.stringify(payload));
			} catch (error) { notify(ctx, `Lease inventory unavailable: ${String(error)}`, "error"); }
		},
	});

	pi.registerTool({
		name: "activate_pi_package",
		label: "Activate Pi Package",
		description: "Update one already-installed, allowlisted user-level Pi Git package to an exact published version tag after verifying its expected commit and obtaining fresh TUI confirmation. This does not publish or reload anything.",
		promptSnippet: "Activate one reviewed, already-installed Pi Git package with explicit confirmation",
		promptGuidelines: ["Use activate_pi_package only after the user has separately published and verified the exact version tag and commit. Never use it for first installation, npm packages, project packages, branches, or reloads."],
		parameters: Type.Object({
			package: Type.String({ description: "Exact key from the user-owned package activation allowlist" }),
			version: Type.String({ description: "Strict version tag such as v0.4.0" }),
			expectedCommit: Type.String({ description: "Expected lowercase full 40-character commit SHA" }),
		}, { additionalProperties: false }),
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			if (packageActivationOperation) throw new Error("Another Pi package activation is already running");
			if (ctx.mode !== "tui" || !ctx.hasUI) throw new Error("Pi package activation requires interactive TUI confirmation");
			const ticket = generation;
			const sessionId = ctx.sessionManager.getSessionId();
			const eligible = () => {
				try {
					return current(ticket)
						&& currentContext?.sessionManager.getSessionId() === sessionId
						&& ctx.sessionManager.getSessionId() === sessionId
						&& ctx.mode === "tui" && ctx.hasUI
						&& state === "implement" && leases.live && leases.roots.length > 0
						&& !dependencies.isDisabled() && !implementation && !dynamicAcquisition && !releaseOperation && !reservation.holder && !signal?.aborted;
				} catch { return false; }
			};
			if (!eligible()) throw new Error("Pi package activation requires live implement mode with a held worktree lease and no scope transition");
			const operation = Symbol("package-activation");
			packageActivationOperation = operation;
			let finishActivation!: () => void;
			packageActivationDrain = new Promise<void>((done) => { finishActivation = done; });
			let settingsLease: Extract<FileLeaseResult, { kind: "held" }> | undefined;
			try {
				const request: PackageActivationRequest = {
					package: params.package,
					version: params.version,
					expectedCommit: params.expectedCommit,
				};
				const prepared = await packageActivation.prepare(request, signal);
				if (!eligible()) throw new Error("Pi package activation authorization context changed before confirmation");
				const display = prepared.display;
				const confirmation = [
					`Package: ${safeDisplay(JSON.stringify(display.package))}`,
					`Current: ${safeDisplay(JSON.stringify(display.currentSource))}`,
					`Current commit: ${safeDisplay(display.currentCommit)}`,
					`Requested: ${safeDisplay(JSON.stringify(display.requestedSource))}`,
					`Expected commit: ${safeDisplay(display.expectedCommit)}`,
					`User settings: ${safeDisplay(JSON.stringify(display.settingsPath))}`,
					`Managed checkout: ${safeDisplay(JSON.stringify(display.checkoutPath))}`,
					"",
					"Pi will update this checkout and may execute reviewed package/dependency install scripts. This does not reload the running session.",
				].join("\n");
				if (confirmation.length > 10_000) throw new Error("Pi package activation confirmation is too large");
				const outcome = await approve(ctx, "Activate pinned Pi package?", confirmation, signal);
				if (outcome !== "approved") {
					const text = outcome === "expired"
						? `Pi package activation approval expired after ${approvalWait}; no activation command was started.`
						: "Pi package activation cancelled; no activation command was started.";
					return { content: [{ type: "text" as const, text }], details: { status: "cancelled" } };
				}
				if (!eligible()) throw new Error("Pi package activation authorization context changed after confirmation");
				const acquired = await packageActivation.acquireSettingsLease(display.settingsPath, { sessionId, expectedFile: display.settingsPath, ...(signal ? { signal } : {}) });
				if (acquired.kind === "contended") throw new Error("Another Pi package activation or exact-file writer is already running");
				if (acquired.kind !== "held") throw new Error(`Pi package activation settings lease is unavailable (${acquired.reason})`);
				settingsLease = acquired;
				if (!eligible() || !settingsLease.alive) throw new Error("Pi package activation authorization context changed before process launch");
				const beforeLaunch = () => {
					if (!eligible() || !settingsLease?.alive) throw new Error("Pi package activation authorization context changed during final preflight");
				};
				const evidence = await packageActivation.activate(request, prepared, { ...(signal ? { signal } : {}), beforeLaunch });
				return { content: [{ type: "text" as const, text: JSON.stringify(evidence) }], details: evidence };
			} catch (error) {
				throw new Error(safeDisplay(String(error)).slice(0, 4000));
			} finally {
				try { await settingsLease?.release(); }
				finally {
					if (packageActivationOperation === operation) { packageActivationOperation = undefined; packageActivationDrain = undefined; }
					finishActivation();
				}
			}
		},
	});

	pi.registerTool({
		name: "release_scopes",
		label: "Release Scopes",
		description: "Release every held worktree lease and return to lazy implementation intent after the current task's work is committed and verified. Exact-file grants stay held. A dirty worktree releases only when its uncommitted changes are byte-identical to the snapshot taken at fresh session startup before any tool ran, or when allowDirty is true with a reason. Refuses while writes, scope transitions or shutdown are active, and changes nothing in plan, conflict, lost, file-only or unguarded sessions.",
		promptSnippet: "Release completed task worktree leases back to lazy mode",
		promptGuidelines: [
			"Use release_scopes only after the task's changes are committed or otherwise verified complete; a tracker close alone is not a reason to release.",
			"Never set allowDirty on your own: it needs the user's explicit decision and a short reason for leaving uncommitted changes unprotected. Call without it first; changes proven unchanged since session startup release without asking.",
			"A release_scopes refusal keeps every lease held; report it instead of retrying or working around it.",
		],
		executionMode: "sequential",
		parameters: Type.Object({
			allowDirty: Type.Optional(Type.Boolean({ description: "Release worktrees with uncommitted changes; requires reason" })),
			reason: Type.Optional(Type.String({ maxLength: 500, description: "Why dirty worktrees may be released; required with allowDirty" })),
		}, { additionalProperties: false }),
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const refuse = (text: string): never => { throw new Error(`${safeDisplay(text).slice(0, 4000)} Nothing was released.`); };
			if (scopeBusy()) refuse("Cannot release scopes while a write, scope transition, package activation, administrative run, publication, release or shutdown is active.");
			if (dependencies.isDisabled() || state === "unguarded") refuse("The session guard is disabled; there are no guarded scopes to release.");
			if (state === "lazy" && leases.roots.length === 0) {
				const details = { status: "lazy", released: [], files: leases.files, folders: leases.folders };
				return { content: [{ type: "text" as const, text: JSON.stringify(details) }], details };
			}
			if (state !== "implement" || !leases.live || leases.roots.length === 0) refuse(`release_scopes requires implement mode with held worktree leases, or lazy mode (current: ${STATE_META[state].label}).`);
			const allowDirty = params.allowDirty === true;
			const reason = typeof params.reason === "string" ? safeDisplay(params.reason.trim()).slice(0, 500) : "";
			if (allowDirty && !reason) refuse("allowDirty requires a nonempty reason.");
			const operation = Symbol("release-scopes");
			releaseOperation = operation;
			const ticket = generation, revision = leases.revision, roots = leases.roots;
			const unchanged = () => current(ticket) && state === "implement" && leases.live && leases.revision === revision && !signal?.aborted;
			try {
				const dirty: string[] = [];
				for (const root of roots) {
					let status: { code: number; stdout: string } | undefined;
					try { status = await pi.exec("git", ["-C", root, "status", "--porcelain"], { timeout: 2000, ...(signal ? { signal } : {}) }); }
					catch (error) { refuse(`Cannot check ${JSON.stringify(root)} for uncommitted changes: ${String(error)}.`); }
					if (!unchanged()) refuse("Scopes changed or the release was cancelled during checks.");
					if (status?.code !== 0) refuse(`Cannot check ${JSON.stringify(root)} for uncommitted changes (git exited ${String(status?.code)}).`);
					if (status?.stdout.trim()) dirty.push(root);
				}
				const evidence: DirtyEvidence[] = [];
				for (const root of dirty) {
					let proof: Awaited<ReturnType<typeof unchangedSinceStartup>> | undefined;
					try { proof = await unchangedSinceStartup(root, signal); }
					catch (error) { refuse(`Cannot compare ${JSON.stringify(root)} with the session-startup snapshot: ${String(error)}.`); }
					if (!unchanged() || !proof) refuse("Scopes changed or the release was cancelled during checks.");
					else evidence.push("unproven" in proof ? { root, verdict: "user-override", unproven: proof.unproven } : { root, verdict: "unchanged-since-startup", ...proof });
				}
				const overridden = evidence.flatMap((item) => item.verdict === "user-override" ? [item] : []);
				if (overridden.length && !allowDirty) {
					const reasons = [...new Set(overridden.map((item) => item.unproven))].join("; ").slice(0, 1000);
					refuse(`Refusing to release dirty worktrees ${boundedScopeList(overridden.map((item) => item.root))}: changes are not proven unchanged since session startup (${reasons}). Commit or stash first, or ask the user whether to release them anyway.`);
				}
				const originCwd = await realpath(ctx.cwd);
				if (!unchanged()) refuse("Scopes changed or the release was cancelled during checks.");
				const releaseTicket = ++generation;
				selection = selected({ kind: "lazy", originCwd }, { files: leases.files, folders: leases.folders });
				mode = "implement"; lastFailure = undefined;
				await leases.releaseWorktrees();
				if (!current(releaseTicket)) {
					const outcome = shuttingDown ? "shut down" : `is now ${STATE_META[state].label}`;
					throw new Error(safeDisplay(`Worktree leases ${boundedScopeList(roots)} were released, but the session ${outcome} before lazy mode was selected.`));
				}
				let checkpoint: "saved" | "failed" = "saved";
				try { persistSelection(selection); } catch { checkpoint = "failed"; }
				setState(ctx, activeState());
				void refreshReadOnlySubagents(ctx).catch(() => {});
				const cleared = evidence.flatMap((item) => item.verdict === "unchanged-since-startup" ? [item.root] : []);
				if (cleared.length) notify(ctx, `Released worktrees ${boundedScopeList(cleared)} whose uncommitted changes are unchanged since session startup.`, "info");
				if (overridden.length) notify(ctx, `Released dirty worktrees ${boundedScopeList(overridden.map((item) => item.root))} on request: ${reason}`, "warning");
				if (checkpoint === "failed") notify(ctx, "Worktree leases were released, but lazy mode could not be saved; use --lazy when restarting.", "error");
				const details = { status: "released", released: roots, dirty, ...(dirty.length ? { dirtyEvidence: evidence } : {}), ...(overridden.length ? { reason } : {}), files: leases.files, folders: leases.folders, checkpoint };
				return { content: [{ type: "text" as const, text: JSON.stringify(details) }], details };
			} finally {
				if (releaseOperation === operation) releaseOperation = undefined;
			}
		},
	});

	pi.registerTool({
		name: "run_admin",
		label: "Run Admin",
		description: "Run one exact bash script or argv command for administrative or installation work outside held worktrees, after a fresh native TUI confirmation that shows the full command, working directory and declared non-Git folders. Single use: the declared folders are leased for coordination, but effects are not confined to them. Refuses Git mutations, publication, remote synchronization and privilege escalation. Returns an admin-run/v1 receipt: ok, failed, declined, refused, stale or interrupted.",
		promptSnippet: "Run one confirmed administrative script or command outside held worktrees",
		promptGuidelines: [
			"Use run_admin for administrative or installation work whose effects fall outside held worktrees, such as migrating or linking files under ~/.agents. Never hand terminal commands back to the user or take an unrelated repository lease (by /implement, a native edit or a shell mutation) to run them instead.",
			"Prefer a short inspectable bash script, and declare every non-Git folder it changes in writes. For repository recipes use argv with cwd set to the clean recipe directory, never make -C.",
			"Declared run_admin folders may contain copied repositories (backups): they are disclosed in the dialog and refused only while another live session holds one. Declare the real folders; never omit a folder or restructure data to avoid the check.",
			"The native dialog is the user's approval of exactly that command once. Never retry a refused, stale, failed or interrupted run automatically; report it.",
			"run_admin refuses Git mutations, publication and remote synchronization: use /implement, publish_commit or the dedicated workflow instead.",
		],
		executionMode: "sequential",
		parameters: Type.Object({
			purpose: Type.String({ minLength: 1, maxLength: 300, description: "One-line reason shown in the confirmation" }),
			cwd: Type.String({ maxLength: 4096, description: "Absolute working directory; a repository-backed cwd must be clean" }),
			writes: Type.Array(Type.String({ maxLength: 4096 }), { minItems: 1, maxItems: 16, description: "Non-Git folders the run is expected to change; leased for coordination, not confinement" }),
			script: Type.Optional(Type.String({ maxLength: 16_384, description: "Bash script, at most 200 lines, run with bash --noprofile --norc -c" })),
			argv: Type.Optional(Type.Array(Type.String({ maxLength: 4096 }), { minItems: 1, maxItems: 32, description: "Command and arguments, run without a shell" })),
			timeoutSeconds: Type.Optional(Type.Integer({ minimum: 1, maximum: 900, description: "Deadline; default 120" })),
		}, { additionalProperties: false }),
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const result = (details: AdminRunReceipt) => ({ content: [{ type: "text" as const, text: JSON.stringify(details) }], details });
			const refused = (reason: string, prepared?: PreparedAdminRun) => result({ ...(prepared ? adminRunReceiptBase(prepared) : { schemaVersion: "admin-run/v1" as const }), status: "refused", reason: safeDisplay(reason).slice(0, 2000) });
			if (ctx.mode !== "tui" || !ctx.hasUI) return refused("run_admin requires interactive TUI confirmation; RPC, headless and child sessions cannot approve it.");
			if (dependencies.isDisabled() || state === "unguarded") return refused("The session guard is disabled; run_admin is unavailable.");
			if ((state !== "lazy" && state !== "implement") || !writable()) return refused(`run_admin needs a writable lazy or implement session (current: ${STATE_META[state].label}). Ask the user for /lazy or /implement while idle.`);
			if (scopeBusy()) return refused("Another write, scope transition, package activation, publication, administrative run, release or shutdown is active.");
			const release = reservation.tryReserve("admin run");
			if (!release) return refused(`Another session operation (${reservation.holder}) is already running.`);
			const ticket = generation, sessionId = ctx.sessionManager.getSessionId();
			const abort = new AbortController();
			let finish!: () => void;
			adminRun = { abort, done: new Promise<void>((done) => { finish = done; }) };
			const combined = signal ? AbortSignal.any([signal, abort.signal]) : abort.signal;
			const eligible = () => {
				try {
					return current(ticket) && currentContext?.sessionManager.getSessionId() === sessionId && ctx.sessionManager.getSessionId() === sessionId
						&& (state === "lazy" || state === "implement") && writable() && !dependencies.isDisabled() && !combined.aborted;
				} catch { return false; }
			};
			const held: HeldFolderLease[] = [];
			try {
				let prepared: PreparedAdminRun;
				try { prepared = await prepareAdminRun(params, {}, combined); }
				catch (error) { return refused(error instanceof Error ? error.message : String(error)); }
				const grants = [...leases.files, ...leases.folders];
				for (const { path } of prepared.writes) {
					const inside = grants.find((grant) => grant !== path && isWithin(grant, path));
					if (inside) return refused(`Declared folder ${JSON.stringify(path)} contains the held grant ${JSON.stringify(inside)}; revoke it first. Nothing ran.`, prepared);
				}
				if (!eligible()) return result({ ...adminRunReceiptBase(prepared), status: "stale", reason: "The session changed before confirmation; nothing ran." });
				const outcome = await approve(ctx, "Run this command once?", adminRunDialog(prepared), combined);
				if (outcome !== "approved") {
					const reason = { expired: `Approval wait of ${approvalWait} expired; nothing ran.`, cancelled: "Cancelled before approval; nothing ran.", declined: "Declined; nothing ran." }[outcome];
					return result({ ...adminRunReceiptBase(prepared), status: "declined", reason });
				}
				if (!eligible()) return result({ ...adminRunReceiptBase(prepared), status: "stale", reason: "The session changed during confirmation; nothing ran." });
				const pool = new IntentPool();
				for (const { path } of prepared.writes) {
					if (leases.folders.some((folder) => isWithin(path, folder))) continue;
					const lease = await (dependencies.acquireFolder ?? acquireFolderLease)(path, { sessionId, signal: combined, expectedDir: path, intentPool: pool, nestedGit: "inventory" });
					if (lease.kind === "held") {
						held.push(lease);
						void lease.lost.then(() => abort.abort(`lease lost for ${JSON.stringify(path)}`));
						continue;
					}
					const detail = lease.kind === "contended"
						? `Folder ${JSON.stringify(path)} overlaps a grant held by another live session${lease.intent ? ` through ${JSON.stringify(lease.intent)}` : ""}`
						: `Folder lease for ${JSON.stringify(path)} is unavailable: ${lease.detail ?? lease.reason}`;
					return refused(`${detail}. Nothing ran.`, prepared);
				}
				const changed = await recheckAdminRun(prepared, {}, combined);
				if (changed || !eligible() || held.some((lease) => lease.alive === false)) {
					return result({ ...adminRunReceiptBase(prepared), status: "stale", reason: `${changed ?? "The session or a declared lease changed before launch"}; nothing ran.` });
				}
				return result(await executeAdminRun(prepared, { signal: combined }));
			} finally {
				try { await Promise.all(held.map((lease) => lease.release())); }
				finally {
					release();
					if (adminRun?.abort === abort) adminRun = undefined;
					finish();
				}
			}
		},
	});

	pi.registerTool({
		name: "apply_plan",
		label: "Apply Plan",
		description: "Preview or apply a complete workspace plan with workspacePlan, or apply one plan-capable installer from its clean Git checkout, including when its destination folders lie inside other Git worktrees that run_admin refuses. Runs read-only make apply-plan (workspace: apply-all-plan). Execution shows a fresh native TUI confirmation, takes every destination worktree and folder lease or none, rechecks and runs make apply (workspace: apply-all) with EXPECT_PLAN_SHA256 once. Nothing is staged, committed, synced or reloaded; leases coordinate Pi sessions and do not confine the process. Returns a planned-apply/v1 receipt: preview, ok, failed, declined, refused, stale, interrupted or uptodate.",
		promptSnippet: "Apply one confirmed installer plan whose destinations may lie inside other Git worktrees",
		promptGuidelines: [
			"For attended workspace refresh use apply_plan with the clean workspace root and workspacePlan: 'preview' before network approval and again after sync. Only the fresh post-sync workspacePlan fingerprint may request native confirmation. No run_admin or Bash fallback.",
			"For single installers use apply_plan only for an installer checkout that provides `make apply-plan` (apply-plan/v1) and `make apply EXPECT_PLAN_SHA256=`, when a destination lies inside a Git worktree that run_admin refuses. Pass its clean checkout as cwd; the tool derives the destinations and leases itself.",
			"The native dialog is the user's approval of exactly that plan once. Never retry a refused, stale, failed or interrupted apply automatically, and never take an /implement lease or fall back to run_admin or Bash to get the same effect; report the receipt.",
			"apply_plan never stages or commits the destination worktree's changes and never reloads anything; report its gitChanges and leave them to the user.",
		],
		executionMode: "sequential",
		parameters: Type.Object({
			purpose: Type.String({ minLength: 1, maxLength: 300, description: "One-line reason shown in the confirmation" }),
			cwd: Type.String({ maxLength: 4096, description: "Absolute path of the clean installer or workspace checkout containing its Makefile" }),
			workspacePlan: Type.Optional(Type.String({ pattern: "^(preview|[0-9a-f]{64})$", description: "Workspace only: preview (read-only, no leases), or the returned post-sync fingerprint for attended execution" })),
			timeoutSeconds: Type.Optional(Type.Integer({ minimum: 1, maximum: 900, description: "Deadline for the apply; default 120" })),
		}, { additionalProperties: false }),
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const result = (details: PlannedApplyReceipt) => ({ content: [{ type: "text" as const, text: JSON.stringify(details) }], details });
			const refused = (reason: string, prepared?: PreparedPlannedApply) => result({ ...(prepared ? plannedApplyReceiptBase(prepared) : { schemaVersion: "planned-apply/v1" as const }), status: "refused", reason: safeDisplay(reason).slice(0, 2000) });
			if (ctx.mode !== "tui" || !ctx.hasUI) return refused("apply_plan requires interactive TUI confirmation; RPC, headless and child sessions cannot approve it.");
			if (dependencies.isDisabled() || state === "unguarded") return refused("The session guard is disabled; apply_plan is unavailable.");
			if ((state !== "lazy" && state !== "implement") || !writable()) return refused(`apply_plan needs a writable lazy or implement session (current: ${STATE_META[state].label}). Ask the user for /lazy or /implement while idle.`);
			if (scopeBusy()) return refused("Another write, scope transition, package activation, publication, administrative run, release or shutdown is active.");
			const release = reservation.tryReserve("admin run");
			if (!release) return refused(`Another session operation (${reservation.holder}) is already running.`);
			const ticket = generation, sessionId = ctx.sessionManager.getSessionId();
			const abort = new AbortController();
			let finish!: () => void;
			adminRun = { abort, done: new Promise<void>((done) => { finish = done; }) };
			const combined = signal ? AbortSignal.any([signal, abort.signal]) : abort.signal;
			const eligible = () => {
				try {
					return current(ticket) && currentContext?.sessionManager.getSessionId() === sessionId && ctx.sessionManager.getSessionId() === sessionId
						&& (state === "lazy" || state === "implement") && writable() && !dependencies.isDisabled() && !combined.aborted;
				} catch { return false; }
			};
			const held: Array<{ readonly alive?: boolean; lost: Promise<void>; release(): Promise<void> }> = [];
			const hold = (lease: typeof held[number], scope: string) => { held.push(lease); void lease.lost.then(() => abort.abort(`lease lost for ${JSON.stringify(scope)}`)); };
			try {
				let prepared: PreparedPlannedApply;
				try { prepared = await preparePlannedApply(params, {}, combined); }
				catch (error) { return refused(error instanceof Error ? error.message : String(error)); }
				const base = plannedApplyReceiptBase(prepared);
				if (params.workspacePlan === "preview") return result({ ...base, status: "preview", review: plannedApplyDialog(prepared) });
				if (params.workspacePlan !== base.workspacePlan) return result({ ...base, status: "stale", reason: "Workspace preview changed; nothing ran." });
				if (!prepared.operations.length) return result({ ...base, status: "uptodate", reason: `Nothing to apply: all ${prepared.unchanged} managed links already match the plan. Nothing ran.` });
				const grants = [...leases.files, ...leases.folders];
				for (const scope of [...prepared.worktrees, ...prepared.folders.map((folder) => folder.path)]) {
					const inside = grants.find((grant) => grant !== scope && isWithin(grant, scope));
					if (inside) return refused(`Destination scope ${JSON.stringify(scope)} contains the held grant ${JSON.stringify(inside)}; revoke it first. Nothing ran.`, prepared);
				}
				if (!eligible()) return result({ ...base, status: "stale", reason: "The session changed before confirmation; nothing ran." });
				const outcome = await approve(ctx, prepared.workspace ? "Apply this workspace plan once?" : "Apply this installer plan once?", plannedApplyDialog(prepared), combined);
				if (outcome !== "approved") {
					const reason = { expired: `Approval wait of ${approvalWait} expired; nothing ran.`, cancelled: "Cancelled before approval; nothing ran.", declined: "Declined; nothing ran." }[outcome];
					return result({ ...base, status: "declined", reason });
				}
				if (!eligible()) return result({ ...base, status: "stale", reason: "The session changed during confirmation; nothing ran." });
				// Every destination scope is leased before anything runs; the finally block unwinds a partial set.
				for (const root of prepared.worktrees) {
					if (leases.roots.includes(root)) continue;
					const lease = await dependencies.acquireLease(root, { sessionId, signal: combined, expectedRoot: root });
					if (lease.kind === "held") { hold(lease, root); continue; }
					const detail = lease.kind === "contended"
						? `Worktree ${JSON.stringify(root)} is held by another live session`
						: `Worktree lease for ${JSON.stringify(root)} is unavailable: ${lease.detail ?? lease.reason}`;
					return refused(`${detail}. Nothing ran.`, prepared);
				}
				const pool = new IntentPool();
				for (const { path } of prepared.folders) {
					if (leases.folders.some((folder) => isWithin(path, folder))) continue;
					const lease = await (dependencies.acquireFolder ?? acquireFolderLease)(path, { sessionId, signal: combined, expectedDir: path, intentPool: pool, nestedGit: "inventory" });
					if (lease.kind === "held") { hold(lease, path); continue; }
					const detail = lease.kind === "contended"
						? `Folder ${JSON.stringify(path)} overlaps a grant held by another live session${lease.intent ? ` through ${JSON.stringify(lease.intent)}` : ""}`
						: `Folder lease for ${JSON.stringify(path)} is unavailable: ${lease.detail ?? lease.reason}`;
					return refused(`${detail}. Nothing ran.`, prepared);
				}
				const changed = await recheckPlannedApply(prepared, {}, combined);
				if (changed || !eligible() || held.some((lease) => lease.alive === false)) {
					return result({ ...base, status: "stale", reason: `${changed ?? "The session or a destination lease changed before launch"}; nothing ran.` });
				}
				return result(await executePlannedApply(prepared, { signal: combined }));
			} finally {
				try { await Promise.all(held.map((lease) => lease.release())); }
				finally {
					release();
					if (adminRun?.abort === abort) adminRun = undefined;
					finish();
				}
			}
		},
	});

	/** One fresh native confirmation per raw push while a worktree lease leaves Bash otherwise unguarded. */
	async function confirmPush(ctx: ExtensionContext, push: Extract<ImplementPushCheck, { kind: "confirm" }>, ticket: number): Promise<string | undefined> {
		if (ctx.mode !== "tui" || !ctx.hasUI) return "Guarded session: a raw git push needs a native TUI confirmation; it is unavailable in RPC, JSON and print modes. Nothing ran.";
		const body = [
			`Command: ${safeDisplay(push.command)}`,
			`Working directory: ${safeDisplay(JSON.stringify(ctx.cwd))}`,
			`Flags: ${push.risky.join(", ") || "none"}`,
			"",
			"Approving lets this one Bash call run once; nothing is retried. Its effects are not confined to the push.",
		].join("\n");
		if (body.length > 10_000) return "Guarded session: this push command is too long to show for confirmation. Nothing ran.";
		const outcome = await approve(ctx, "Push to a remote?", body, ctx.signal);
		if (outcome !== "approved") {
			const why = { declined: "declined", expired: `approval expired after ${approvalWait}`, cancelled: "cancelled" }[outcome];
			return `Guarded session: push ${why}; nothing ran. Do not retry it automatically.`;
		}
		if (!current(ticket) || !writable() || leases.roots.length === 0) return "Guarded session: the session changed during push confirmation; nothing ran.";
		return undefined;
	}

	/** One fresh native confirmation per exact `make beads-sync` call, in plan, lazy and implement sessions alike. */
	async function confirmWorkspaceSync(ctx: ExtensionContext, command: string, ticket: number): Promise<string | undefined> {
		const eligible = () => state === "plan" || state === "lazy" || (state === "implement" && leases.live);
		if (!eligible()) return `Guarded session: workspace Beads sync is unavailable while the session is ${STATE_META[state].label}; nothing ran.`;
		if (ctx.mode !== "tui" || !ctx.hasUI) return "Guarded session: make beads-sync needs a native TUI confirmation; it is unavailable in RPC, JSON and print modes. Nothing ran.";
		const started = state;
		let directory = ctx.cwd;
		try { directory = await realpath(ctx.cwd); } catch { /* Shown as given; the recipe still runs in the session cwd. */ }
		const body = [
			`Command: ${command}`,
			`Working directory: ${safeDisplay(JSON.stringify(directory))}`,
			"",
			"Runs this directory's make beads-sync recipe once. In a project workspace it pulls, then pushes non-force, each unique Beads store through its configured remote, continuing after a failed store.",
			"This dialog does not inspect the recipe, store set or destinations; review make beads-sync-check first.",
			"Approving lets this one Bash call run once; nothing is retried and no lease is taken. Its effects are not confined to Beads.",
		].join("\n");
		const outcome = await approve(ctx, "Sync workspace Beads stores?", body, ctx.signal);
		if (outcome !== "approved") {
			const why = { declined: "declined", expired: `approval expired after ${approvalWait}`, cancelled: "cancelled" }[outcome];
			return `Guarded session: workspace Beads sync ${why}; nothing ran. Do not retry it automatically.`;
		}
		if (!current(ticket) || state !== started || !eligible()) return "Guarded session: the session changed during workspace sync confirmation; nothing ran.";
		return undefined;
	}

	function setWorkingMessage(ctx: ExtensionContext, message?: string): void {
		try { ctx.ui.setWorkingMessage(message); } catch { /* Progress rendering is not an authority boundary. */ }
	}
	/**
	 * Offer one attended wait, bounded by the duration chosen for this occurrence, after native-write
	 * contention. Each retry is the ordinary
	 * nonblocking acquisition with its own deadline and identity checks; nothing is queued, reserved
	 * or stolen, and any result other than worktree contention ends the wait. Returns undefined when
	 * no dialog can be shown; otherwise keeps the latest result and any reason the wait ended.
	 */
	async function waitForContention(
		ctx: ExtensionContext, initial: Extract<WorktreeLeaseResult, { kind: "contended" }>, retry: (signal: AbortSignal) => Promise<LeaseSetResult>,
		still: () => boolean, track: (signal: AbortSignal) => void,
	): Promise<{ result: LeaseSetResult; reason?: string } | undefined> {
		if (!ctx.hasUI || typeof ctx.ui.select !== "function") return undefined;
		const { budgetsMs, pollMs: minPollMs } = dependencies.contentionWait ?? CONTENTION_WAIT;
		const stop = new AbortController();
		contentionWait = stop;
		const turn = ctx.signal ? AbortSignal.any([ctx.signal, stop.signal]) : stop.signal;
		// The attended phase replaces the ten-second preflight deadline; each retry keeps its own.
		track(turn);
		const stopChoice = "Stop: block this write";
		const waits = budgetsMs.map((budget, index) => `Wait up to ${clock(budget)}${index === 0 ? " (default)" : ""}`);
		try {
			let choice: string | undefined;
			const offeredAt = performance.now();
			try {
				(dependencies.attention ?? ringTerminalBell)(ctx);
				choice = await ctx.ui.select(
					`Worktree ${safeDisplay(JSON.stringify(initial.root))} is held by another live session. Press Enter to start the highlighted wait, or Esc to block this write. If all requested worktrees free up during the wait, this write proceeds without asking again. No answer blocks the write.\nTime left to choose:`,
					[...waits, stopChoice], { timeout: WAIT_OFFER_TIMEOUT_MS, signal: turn });
			} catch { return { result: initial, reason: turn.aborted ? "wait offer was cancelled" : "wait offer unavailable" }; }
			if (turn.aborted) return { result: initial, reason: "wait offer was cancelled" };
			if (choice === undefined) {
				// Pi returns undefined for both Esc and timeout; report the observed deadline, not a guessed keypress.
				const reason = performance.now() - offeredAt >= WAIT_OFFER_TIMEOUT_MS
					? `no wait confirmed by the ${clock(WAIT_OFFER_TIMEOUT_MS)} offer deadline` : "wait offer dismissed without confirmation";
				return { result: initial, reason };
			}
			const selected = waits.indexOf(choice);
			if (selected < 0) return { result: initial, reason: choice === stopChoice ? "Stop selected" : "unrecognized choice" };
			const budgetMs = budgetsMs[selected], pollMs = contentionPollMs(budgetMs, minPollMs);
			const budget = AbortSignal.timeout(budgetMs), deadline = Date.now() + budgetMs;
			const waiting = AbortSignal.any([turn, budget]);
			track(waiting);
			let latest = initial;
			const progress = () => setWorkingMessage(ctx, `Waiting for worktree lease ${safeDisplay(basename(latest.root))}: ${clock(deadline - Date.now())} left. Esc cancels.`);
			progress();
			while (!waiting.aborted && still()) {
				const result = await retry(waiting);
				if (result.kind !== "contended" || !("root" in result)) {
					if (!waiting.aborted || result.kind === "held") return { result };
					break;
				}
				latest = result;
				progress();
				if (!(await sleep(pollMs, true, { signal: waiting }).catch(() => false))) break;
			}
			return { result: latest, reason: budget.aborted ? `waited ${clock(budgetMs)} without acquiring all requested worktrees` : "the wait was cancelled" };
		} finally {
			track(turn);
			setWorkingMessage(ctx, undefined);
			if (contentionWait === stop) contentionWait = undefined;
		}
	}

	async function acquireWriteTargets(tool: string, input: unknown, ctx: ExtensionContext): Promise<string | undefined> {
		if (!NATIVE_WRITE_TOOLS.has(tool) || !acquisitionEligible()) return;
		return acquireMissingRoots(ctx, "native-write", (missing, signal, unchanged) =>
			scopedWriteBlockReason(tool, input, ctx.cwd, leases.roots, { files: leases.files, folders: leases.folders, collectMissingRoots: missing, signal, isCurrent: unchanged }));
	}

	/** A lazy session's recognized shell mutation acquires its target worktrees like a native write. */
	async function acquireShellTargets(tool: string, input: unknown, ctx: ExtensionContext): Promise<string | undefined> {
		if (state !== "lazy" || leases.roots.length > 0 || !acquisitionEligible()) return;
		const targets = lazyShellTargets(tool, input, ctx.cwd);
		if (!targets) return;
		return acquireMissingRoots(ctx, "shell", async (missing, signal) => {
			for (const target of targets) {
				try { missing.add(await resolveWriteRoot(target, ctx.cwd, signal)); }
				catch {
					if (signal.aborted) return "Shell scope acquisition cancelled; nothing ran.";
					return safeDisplay(`Guarded session: ${JSON.stringify(target)} has no owning Git worktree, so this recognized shell mutation cannot acquire a lease and stays blocked. Use run_admin for administrative work outside repositories.`);
				}
			}
			return undefined;
		});
	}

	/**
	 * Dynamic acquisition shared by native writes and lazy shell mutations: `collect` names the canonical
	 * roots a call needs; missing ones are added in one transaction with the attended contention wait.
	 */
	async function acquireMissingRoots(
		ctx: ExtensionContext, label: "native-write" | "shell",
		collect: (missing: Set<string>, signal: AbortSignal, unchanged: () => boolean) => Promise<string | undefined>,
	): Promise<string | undefined> {
		if (dynamicAcquisition || releaseOperation || (implementation && current(implementation.generation))) return "Another scope acquisition or release is busy; write blocked.";
		const operation = Symbol(label);
		dynamicAcquisition = operation;
		const lazy = state === "lazy";
		const ticket = generation, revision = leases.revision;
		const missing = new Set<string>();
		const abort = ctx.signal;
		const deadline = AbortSignal.timeout(ADDITION_TIMEOUT_MS);
		let signal = abort ? AbortSignal.any([abort, deadline]) : deadline;
		const eligible = () => current(ticket) && acquisitionEligible() && !signal.aborted;
		const unchanged = () => eligible() && leases.revision === revision;
		try {
			const reason = await collect(missing, signal, unchanged);
			if (reason) return reason;
			if (!unchanged()) return `Scope changed or tool cancelled during ${label} validation; write blocked.`;
			if (!missing.size) return;
			for (const root of missing) {
				if (leases.files.some((file) => isWithin(file, root))) return `Worktree ${safeDisplay(JSON.stringify(root))} overlaps an exact-file grant; reselect scopes explicitly.`;
				if (leases.folders.some((folder) => isWithin(folder, root) || isWithin(root, folder))) return `Worktree ${safeDisplay(JSON.stringify(root))} overlaps a folder grant; reselect scopes explicitly.`;
			}
			const originCwd = await realpath(ctx.cwd);
			if (!unchanged()) return "Scope changed or tool cancelled before acquisition; write blocked.";
			if (selection.mode !== "implement") return "Implementation selection changed; write blocked.";
			if ((selection.scope.kind === "roots" || selection.scope.kind === "lazy") && selection.scope.originCwd !== originCwd) return "Origin cwd changed; reselect scopes explicitly.";
			const roots = [...missing].sort();
			let candidate: Selection = selection;
			const sessionId = ctx.sessionManager.getSessionId();
			const acquire = (attempt: AbortSignal) => leases.addScopes(
				{ worktrees: { kind: "paths", paths: roots.map((root) => pathToFileURL(root).href) }, files: [] },
				ctx.cwd, sessionId,
				(scopes) => {
					if (!unchanged()) throw new Error("Native-write acquisition superseded or cancelled");
					candidate = selected({ kind: "roots", roots: scopes.roots, originCwd }, scopes);
					persistSelection(candidate);
				},
				{ roots }, attempt,
			);
			let result = await acquire(signal), waited: string | undefined;
			if (result.kind === "contended" && "root" in result && unchanged()) {
				const outcome = await waitForContention(ctx, result, acquire,
					() => current(ticket) && acquisitionEligible() && leases.revision === revision,
					(active) => { signal = active; });
				if (outcome) { result = outcome.result; waited = outcome.reason; }
			}
			if (result.kind === "held" && current(ticket) && (state === "implement" || state === "lazy") && leases.live) {
				selection = candidate; lastFailure = undefined;
				setState(ctx, activeState());
			}
			if (!eligible()) return `Scope changed or tool cancelled during acquisition${waited ? ` (${waited})` : ""}; write blocked. No write is pending.`;
			if (result.kind !== "held") {
				lastFailure = { requested: roots, result };
				const detail = result.kind === "contended" && "root" in result
					? `Worktree ${JSON.stringify(result.root)} is held by another live session${waited ? ` (${waited})` : ""}`
					: `${result.kind}${"detail" in result ? `: ${result.detail}` : ""}`;
				return safeDisplay(`Dynamic lease acquisition blocked for ${boundedScopeList(roots)}: ${detail.slice(0, 2000)}. No write is pending. ${lazy ? "The session remains lazy with no new worktree lease." : "Existing valid scopes are retained."}`);
			}
		} catch (error) {
			const title = label === "shell" ? "Shell" : "Native-write";
			return safeDisplay(`${title} scope acquisition failed for ${boundedScopeList([...missing])}: ${String(error).slice(0, 2000)}. Write blocked.`);
		} finally {
			if (dynamicAcquisition === operation) dynamicAcquisition = undefined;
		}
	}

	pi.on("tool_call", async (event, ctx) => {
		const publicationReason = publicationWrapperBlockReason(event.toolName, event.input);
		if (publicationReason) return { block: true, reason: publicationReason };
		if (reservation.holder === "admin run" && NATIVE_WRITE_TOOLS.has(event.toolName)) return { block: true, reason: "An administrative run is active; native writes wait until it finishes." };
		if (state === "unguarded") return;
		const sync = workspaceSyncCheck(event.toolName, event.input);
		if (sync) {
			const syncReason = sync.kind === "block" ? sync.reason : await confirmWorkspaceSync(ctx, sync.command, generation);
			return syncReason ? { block: true, reason: syncReason } : undefined;
		}
		if (writable()) {
			const acquisitionReason = await acquireWriteTargets(event.toolName, event.input, ctx) ?? await acquireShellTargets(event.toolName, event.input, ctx);
			if (acquisitionReason) return { block: true, reason: acquisitionReason };
			const ticket = generation, revision = leases.revision;
			const reason = await scopedWriteBlockReason(event.toolName, event.input, ctx.cwd, leases.roots, { files: leases.files, folders: leases.folders, signal: ctx.signal, isCurrent: () => current(ticket) && writable() && revision === leases.revision });
			if (reason) return { block: true, reason };
			if (leases.roots.length === 0) {
				const guardedReason = guardedToolBlockReason(event.toolName, event.input, { readOnlySubagents, allowNativeWrites: true, allowAdminRuns: true });
				if (guardedReason) return { block: true, reason: guardedReason };
				return;
			}
			const push = implementPushCheck(event.toolName, event.input);
			const pushReason = push && (push.kind === "block" ? push.reason : await confirmPush(ctx, push, ticket));
			if (pushReason) return { block: true, reason: pushReason };
			return;
		}
		const reason = guardedToolBlockReason(event.toolName, event.input, { readOnlySubagents });
		if (reason) return { block: true, reason };
	});
	pi.on("user_bash", () => { activityStarted = true; });
	pi.on("tool_execution_start", (event) => {
		activityStarted = true;
		if (NATIVE_WRITE_TOOLS.has(event.toolName)) activeWrites.add(event.toolCallId);
	});
	pi.on("tool_execution_end", (event) => { activeWrites.delete(event.toolCallId); });
	pi.on("agent_settled", () => { activeWrites.clear(); });
	pi.on("model_select", (event, ctx) => {
		readOnlySubagents = new Set(); discoveryFailed = false;
		void refreshReadOnlySubagents(ctx, event.model.provider);
	});
	pi.on("before_agent_start", (event) => {
		if (state === "unguarded") return;
		const grants = `Exact-file grants: ${boundedScopeList(leases.files)}. Folder grants: ${boundedScopeList(leases.folders)}.`;
		const common = "Native writes to other non-repository files need explicit /grant-file or /grant-folder confirmation. For administrative or installation work outside held worktrees (for example linking or migrating files under ~/.agents), use run_admin: one native confirmation per exact command, never confined to its declared folders. Never hand terminal commands back to the user or take an unrelated repository lease (by /implement, a native edit or a shell mutation) to run it instead. Shell/script effects are not automatically scoped: never use them as a scope-expansion workaround. Reads, Beads claims, prose and subagent requests do not acquire leases. " + WORKSPACE_SYNC_GUIDANCE;
		const guidance = state === "lazy" && writable()
			? `Lazy implementation: no worktree lease is held yet. ${grants} The first native edit/write acquires only its target's canonical Git worktree, and a recognized shell mutation acquires the worktree of its literal cd/pushd or git -C directory, otherwise cwd; do not ask for /implement for these. Contention or unavailable identity blocks that call and the session stays lazy. ${CONTENTION_GUIDANCE} A shell mutation whose directory has no Git worktree stays blocked, as do make push and writer-subagent requests. ${common}`
			: state === "implement" && leases.live
			? `Leased worktrees: ${boundedScopeList(leases.roots)}. ${grants} ${leases.roots.length ? `Native edit/write calls can acquire and persist their canonical target worktree leases automatically; do not ask for a redundant /implement command for that supported path. Contention or unavailable identity blocks the write. ${CONTENTION_GUIDANCE} After the task's work is committed and verified, release_scopes returns held worktrees to lazy mode; it refuses dirty worktrees unless their changes are proven unchanged since session startup or the user explicitly allows them.` : "Grant-only sessions cannot auto-acquire worktrees and retain the bounded guarded shell/subagent policy; ask for /implement while idle before repository work."} ${common}`
			: "[GUARDED SESSION]\nDo not modify source files, Git, package or system state; ask the user to select /implement scopes first. Read-only analysis, safe subagent management and verified direct read-only reviewers are allowed.\nOrdinary local Beads triage means a local mutation in any resolver-proven owning store, not only cwd. Use bd -C <proven directory> for comments, create, update and close without /implement or a worktree lease. If ownership resolution is ambiguous, unavailable or not-found, write nothing; repository-specific tracker rules still win. Beads writes do not acquire source leases.\nVerify effective export, backup and synchronization side effects, not just command syntax or commented config examples. A configured Dolt remote alone does not make a local comment a sync request. Follow the applicable remote/destructive policy separately; /implement alone does not authorize remote or destructive actions. " + WORKSPACE_SYNC_GUIDANCE + "\nrun_admin and native writes need a writable session: ask the user for /lazy or /implement while idle; never switch modes yourself.";
		return { systemPrompt: `${event.systemPrompt}\n\n${guidance}\nException: save_handoff is a dedicated, fixed-destination handoff save operation available in every guard state without repository leases or /grant-file. Use it for wrap-up; it grants no native write or shell authority. Never substitute a Bash helper when this tool is missing or fails.\nException: publish_commit is the attended exact-commit publication tool, available in every guard state without a source lease. Each push needs its own fresh native confirmation; never ask for /implement to publish, and never fall back to Bash or make pushes when it is missing or refuses.` };
	});
	pi.on("session_start", async (event, ctx) => {
		publication.sessionStart(ctx);
		beginStartupSnapshot((event as { reason?: unknown } | undefined)?.reason, ctx);
		generation++; currentContext = ctx; shuttingDown = false; state = "acquiring"; activeWrites.clear();
		const restored = restoreSelection(ctx.sessionManager.getBranch());
		selection = restored?.selection ?? { mode: "plan" };
		const planFlag = pi.getFlag("plan") === true, lazyFlag = pi.getFlag("lazy") === true, implementFlag = pi.getFlag("implement") === true;
		const rootsFlag = pi.getFlag("lease-roots");
		const conflictingLazy = !planFlag && lazyFlag && (implementFlag || typeof rootsFlag === "string");
		mode = planFlag || conflictingLazy ? "plan" : restored ? selection.mode : "implement";
		if (dependencies.isDisabled()) { unguarded(ctx); notify(ctx, "Session guard disabled by PI_SESSION_GUARD=0.", "warning"); return; }
		if (planFlag || conflictingLazy) selection = { mode: "plan" };
		else if (typeof rootsFlag === "string") {
			try { await enterImplement(ctx, parseRootFlag(rootsFlag), true); }
			catch (error) { await failScope(ctx, String(error), [], ++generation, true); }
			return;
		} else if (implementFlag) {
			await enterImplement(ctx, undefined, true);
			return;
		} else if (lazyFlag || !restored) {
			await enterLazy(ctx, lazyFlag);
			return;
		}
		if (selection.mode === "plan") {
			mode = "plan"; guardTools(); await refreshReadOnlySubagents(ctx); setState(ctx, "plan");
			if (conflictingLazy) notify(ctx, "--lazy cannot be combined with --implement or --lease-roots; started in guarded plan mode. Restart with one mode flag.", "error");
			else if (restored?.invalid) notify(ctx, "Invalid restored scope; reselect worktrees with /implement or exact files with /grant-file.", "error");
		} else if (selection.scope.kind === "lazy") await enterLazy(ctx, false, { originCwd: selection.scope.originCwd, files: selectionFiles(selection), folders: selectionFolders(selection) });
		else await enterRestored(ctx, selection);
	});
	pi.on("session_shutdown", async (_event, ctx) => {
		shuttingDown = true; generation++; guardTools();
		adminRun?.abort.abort("session shutdown");
		contentionWait?.abort("session shutdown");
		startupCapture?.abort("session shutdown"); startupCapture = undefined;
		await Promise.all([packageActivationDrain, publication.sessionShutdown(), adminRun?.done]);
		await leases.releaseAll();
		resetDiscovery(); restoreTools();
		try { ctx.ui.setStatus("session-mode-leases", undefined); ctx.ui.setStatus("session-mode-grants", undefined); ctx.ui.setStatus("session-mode", undefined); ctx.ui.setWidget("session-mode-grants", undefined); } catch { /* Teardown is already complete. */ }
		currentContext = undefined;
	});
	return { get mode() { return mode; }, get state() { return state; }, get roots() { return leases.roots; }, get files() { return leases.files; }, get folders() { return leases.folders; } };
}
