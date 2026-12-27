import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { acquireFileLease, acquireWorktreeLease, lockIdentity } from "./lease.ts";
import { contentionPollMs, registerSessionMode } from "./session-mode.ts";
import { ADDITION_TIMEOUT_MS } from "./scope.ts";

type Handler = (event: any, ctx: any) => any;
type DialogOptions = { timeout?: number; signal?: AbortSignal };
const IMPLICIT_CWD = { implicitCwd: true };
class Pi {
	tools = ["read", "bash", "edit", "write"];
	toolChanges = 0;
	flags = new Map<string, unknown>();
	commands = new Map<string, { handler: Handler }>();
	handlers = new Map<string, Handler>();
	entries: any[] = [];
	registerFlag() {}
	getFlag(name: string) { return this.flags.get(name); }
	registerCommand(name: string, value: { handler: Handler }) { this.commands.set(name, value); }
	registered = new Map<string, { execute: (...args: any[]) => Promise<any> }>();
	gitStatus = { code: 0, stdout: "", stderr: "" };
	registerTool(tool: { name: string; execute: (...args: any[]) => Promise<any> }) { this.registered.set(tool.name, tool); }
	on(name: string, value: Handler) { this.handlers.set(name, value); }
	getActiveTools() { return [...this.tools]; }
	setActiveTools(tools: string[]) { this.toolChanges++; this.tools = tools; }
	appendEntry(customType: string, data: unknown) { this.entries.push({ type: "custom", customType, data }); }
	async exec() { return this.gitStatus; }
}
async function fixture(run: (root: string, start: (flags?: Record<string, unknown>, entries?: any[]) => Promise<any>) => Promise<void>) {
	const root = await mkdtemp(join(tmpdir(), "session-scope-"));
	const sessions: any[] = [];
	try {
		for (const path of [root, join(root, "api"), join(root, "web")]) {
			await mkdir(path, { recursive: true });
			execFileSync("git", ["-C", path, "init", "-q", "-b", "main"]);
		}
		await run(root, async (flags = { plan: true }, entries = []) => {
			// `implicitCwd` restores the pre-lazy fresh default without adding a checkpoint to pi.entries.
			const { implicitCwd, ...piFlags } = flags as Record<string, unknown> & { implicitCwd?: boolean };
			const pi = new Pi(); pi.flags = new Map(Object.entries(piFlags)); pi.entries = entries;
			const restoredBase = implicitCwd ? [{ type: "custom", customType: "session-mode", data: { version: 2, mode: "implement", scope: { kind: "cwd" } } }] : [];
			const statuses = new Map<string, string>();
			const widgets = new Map<string, string[] | undefined>();
			const notices: string[] = [], acquired: string[] = [], acquiredFiles: string[] = [], confirmations: string[] = [];
			const selections: ({ title: string; options: string[] } & DialogOptions)[] = [], workingMessages: (string | undefined)[] = [];
			const waitTiming = { budgetsMs: [2000, 120_000, 240_000], pollMs: 10 };
			let confirmResult = true, confirmationHook: () => void | Promise<void> = () => {}, idle = true, pendingMessages = false;
			let acquireHook: (path: string, signal?: AbortSignal) => void | Promise<void> = () => {};
			let disabled = false;
			let fileResolution = (path: string) => path.startsWith("file://") ? fileURLToPath(path) : path;
			const sessionId = `session-${sessions.length}`;
			const ctx = { cwd: root, mode: "tui", hasUI: true, signal: undefined as AbortSignal | undefined, isIdle: () => idle, hasPendingMessages: () => pendingMessages, model: { provider: "test" },
				sessionManager: { getBranch: () => [...restoredBase, ...pi.entries], getSessionId: () => sessionId },
				ui: { theme: { fg: (_: string, value: string) => value }, setWidget: (key: string, value: string[] | undefined) => widgets.set(key, value), setStatus: (key: string, value: string) => statuses.set(key, value), setWorkingMessage: (message?: string) => workingMessages.push(message), notify: (text: string) => notices.push(text), confirm: async (_title: string, text: string) => { confirmations.push(text); await confirmationHook(); return confirmResult; } } };
			const controller = registerSessionMode(pi as never, {
				acquireLease: async (path, options) => { acquired.push(path); await acquireHook(path, options.signal); return acquireWorktreeLease(path, { ...options, runtimeDir: join(root, "runtime") }); },
				acquireFile: async (path, options) => { acquiredFiles.push(path); return acquireFileLease(path, { ...options, runtimeDir: join(root, "runtime"), resolveFile: async (file) => file }); },
				resolveFiles: async (paths) => [...new Set(paths.map(fileResolution))].sort(),
				isDisabled: () => disabled, readOnlySubagents: async () => new Set(),
				contentionWait: waitTiming,
			});
			const session = { pi, ctx, controller, statuses, widgets, notices, acquired, acquiredFiles, confirmations, selections, workingMessages,
				/** Without a select dialog (the default here) contention blocks at once, as in headless sessions. */
				setSelect: (choose?: (title: string, options: string[], opts: DialogOptions) => string | undefined | Promise<string | undefined>) => {
					(ctx.ui as Record<string, unknown>).select = choose && (async (title: string, options: string[], opts: DialogOptions = {}) => {
						selections.push({ title, options, ...opts });
						return choose(title, options, opts);
					});
				},
				/** `budgetMs` replaces the default (first) budget; `budgetsMs` replaces every offered choice. */
				setWaitTiming: ({ budgetMs, ...timing }: Partial<typeof waitTiming> & { budgetMs?: number }) => {
					Object.assign(waitTiming, timing);
					if (budgetMs !== undefined) waitTiming.budgetsMs = [budgetMs, ...waitTiming.budgetsMs.slice(1)];
				},
				setConfirm: (value: boolean) => { confirmResult = value; },
				setAcquireHook: (hook: typeof acquireHook) => { acquireHook = hook; },
				setDisabled: (value: boolean) => { disabled = value; },
				setConfirmationHook: (hook: () => void | Promise<void>) => { confirmationHook = hook; },
				setFileResolution: (resolve: (path: string) => string) => { fileResolution = resolve; },
				setIdle: (value: boolean) => { idle = value; },
				setPendingMessages: (value: boolean) => { pendingMessages = value; },
				command: async (name: string, args = "") => { const command = pi.commands.get(name); assert.ok(command); await command.handler(args, { ...ctx }); },
				tool: (name: string, input: unknown) => pi.handlers.get("tool_call")?.({ toolName: name, input }, ctx),
				release: async (params: Record<string, unknown> = {}) => JSON.parse((await pi.registered.get("release_scopes")!.execute("call", params, undefined, undefined, ctx)).content[0].text),
			};
			sessions.push(session);
			await pi.handlers.get("session_start")?.({}, ctx);
			return session;
		});
	} finally {
		for (const session of sessions) await session.pi.handlers.get("session_shutdown")?.({}, session.ctx);
		await rm(root, { recursive: true, force: true });
	}
}

test("explicit child scopes escape root contention and dynamically acquire native-write targets", async () => fixture(async (root, start) => {
	const rootWriter = await start(IMPLICIT_CWD);
	const child = await start();
	await child.command("implement", '"api"');
	assert.equal(child.controller.state, "implement");
	assert.deepEqual(child.acquired, [join(root, "api")]);
	assert.equal(await child.tool("write", { path: "api/new/file", content: "x" }), undefined);
	child.setIdle(false);
	const toolChanges = child.pi.toolChanges;
	assert.equal(await child.tool("edit", { path: "web/file", edits: [{ oldText: "a", newText: "b" }] }), undefined);
	assert.equal(child.pi.toolChanges, toolChanges);
	assert.deepEqual(child.controller.roots, [join(root, "api"), join(root, "web")]);
	assert.deepEqual(child.pi.entries.at(-1).data.scope.roots, child.controller.roots);
	assert.deepEqual(child.confirmations, []);
	assert.equal((await rootWriter.tool("write", { path: "api/file", content: "x" }))?.block, true);
	assert.match(child.statuses.get("session-mode-leases"), /^leases:2/);
}));

test("a native wrapper acquires every missing root atomically", async () => fixture(async (root, start) => {
	const session = await start(IMPLICIT_CWD);
	const toolsBefore = session.pi.toolChanges;
	const input = { tool_uses: [
		{ recipient_name: "functions.write", parameters: { path: "api/new", content: "x" } },
		{ recipient_name: "functions.write", parameters: { path: "web/new", content: "y" } },
	] };
	assert.equal(await session.tool("multi_tool_use.parallel", input), undefined);
	assert.deepEqual(session.controller.roots, [root, join(root, "api"), join(root, "web")]);
	assert.equal(session.pi.toolChanges, toolsBefore);
	assert.equal(session.pi.entries.length, 2);
}));

test("wrapper contention rolls back new roots and retains the old set", async () => fixture(async (root, start) => {
	const session = await start(IMPLICIT_CWD), holder = await start();
	await holder.command("implement", "web");
	const result = await session.tool("multi_tool_use.parallel", { tool_uses: [
		{ recipient_name: "functions.write", parameters: { path: "api/new", content: "x" } },
		{ recipient_name: "functions.write", parameters: { path: "web/new", content: "y" } },
	] });
	assert.equal(result?.block, true);
	assert.match(result.reason, /web/);
	assert.match(result.reason, /contended|held by another/i);
	assert.deepEqual(session.controller.roots, [root]);
	assert.deepEqual(session.pi.entries, []);
	const free = await acquireWorktreeLease(join(root, "api"), { runtimeDir: join(root, "runtime") });
	try { assert.equal(free.kind, "held"); }
	finally { if (free.kind === "held") await free.release(); }
}));

test("a wrapper containing an ungranted non-repository file takes no new leases", async () => fixture(async (root, start) => {
	const session = await start(IMPLICIT_CWD);
	const before = session.acquired.length;
	const result = await session.tool("multi_tool_use.parallel", { tool_uses: [
		{ recipient_name: "functions.write", parameters: { path: "api/new", content: "x" } },
		{ recipient_name: "functions.write", parameters: { path: join(dirname(root), "ungranted.json"), content: "x" } },
	] });
	assert.equal(result?.block, true);
	assert.deepEqual(session.controller.roots, [root]);
	assert.equal(session.acquired.length, before);
}));

test("dynamic additions support sibling repositories and aliases without losing exact-file selection", async () => fixture(async (root, start) => {
	const outside = await mkdtemp(join(tmpdir(), "dynamic-sibling-"));
	try {
		execFileSync("git", ["-C", outside, "init", "-q", "-b", "main"]);
		await symlink(outside, join(root, "alias"));
		const session = await start(IMPLICIT_CWD);
		const file = join(dirname(root), `${basename(root)}-config`);
		await session.command("grant-file", JSON.stringify(file));
		assert.equal(await session.tool("write", { path: "alias/new", content: "x" }), undefined);
		assert.deepEqual(session.controller.roots, [root, outside].sort());
		assert.deepEqual(session.controller.files, [file]);
		assert.equal(session.pi.entries.at(-1).data.version, 3);
		const entries = structuredClone(session.pi.entries);
		await session.command("plan");
		const restored = await start({}, entries);
		assert.deepEqual(restored.controller.roots, [root, outside].sort());
		assert.deepEqual(restored.controller.files, [file]);
	} finally { await rm(outside, { recursive: true, force: true }); }
}));

test("dynamic acquisition refuses a newly Git-owned exact-file grant", async () => fixture(async (root, start) => {
	const outside = await mkdtemp(join(tmpdir(), "dynamic-file-git-"));
	try {
		const file = join(outside, "config.json"); await writeFile(file, "{}");
		const session = await start(IMPLICIT_CWD);
		await session.command("grant-file", JSON.stringify(file));
		execFileSync("git", ["-C", outside, "init", "-q", "-b", "main"]);
		const before = session.acquired.length;
		const result = await session.tool("write", { path: file, content: "x" });
		assert.equal(result?.block, true);
		assert.match(result.reason, /overlaps an exact-file grant/);
		assert.equal(session.acquired.length, before);
		assert.deepEqual(session.controller.roots, [root]);
	} finally { await rm(outside, { recursive: true, force: true }); }
}));

test("a failed dynamic checkpoint retains old authority and blocks the write", async () => fixture(async (root, start) => {
	const session = await start(IMPLICIT_CWD);
	session.pi.appendEntry = () => { throw new Error("checkpoint unavailable"); };
	const result = await session.tool("write", { path: "api/new", content: "x" });
	assert.equal(result?.block, true);
	assert.match(result.reason, /checkpoint unavailable/);
	assert.deepEqual(session.controller.roots, [root]);
	assert.equal(session.controller.state, "implement");
	const free = await acquireWorktreeLease(join(root, "api"), { runtimeDir: join(root, "runtime") });
	try { assert.equal(free.kind, "held"); }
	finally { if (free.kind === "held") await free.release(); }
}));

test("a partial dynamic checkpoint restores conservatively while retaining live old scopes", async () => fixture(async (root, start) => {
	const session = await start(IMPLICIT_CWD);
	const append = session.pi.appendEntry.bind(session.pi);
	session.pi.appendEntry = (type: string, data: any) => {
		if (data.version === 2) throw new Error("second checkpoint failed");
		append(type, data);
	};
	const result = await session.tool("write", { path: "api/new", content: "x" });
	assert.equal(result?.block, true);
	assert.deepEqual(session.controller.roots, [root]);
	assert.deepEqual(session.pi.entries.at(-1).data, { version: 1, mode: "plan" });
	const restored = await start({}, structuredClone(session.pi.entries));
	assert.equal(restored.controller.state, "plan");
	assert.deepEqual(restored.acquired, []);
}));

test("dynamic expansion refuses to silently change an explicit selection origin", async () => fixture(async (root, start) => {
	const session = await start(); await session.command("implement", "api");
	session.ctx.cwd = join(root, "api");
	const result = await session.tool("write", { path: "../web/new", content: "x" });
	assert.equal(result?.block, true); assert.match(result.reason, /Origin cwd changed/);
	assert.deepEqual(session.acquired, [join(root, "api")]);
	assert.equal(session.pi.entries.at(-1).data.scope.originCwd, root);
}));

test("the production ten-second deadline cancels a stalled native acquisition", async () => fixture(async (root, start) => {
	const session = await start(IMPLICIT_CWD);
	session.setAcquireHook((_root: string, signal?: AbortSignal) => new Promise<void>((done) => {
		assert.ok(signal);
		if (signal.aborted) done();
		else signal.addEventListener("abort", () => done(), { once: true });
	}));
	const result = await session.tool("write", { path: "api/new", content: "x" });
	assert.equal(result?.block, true); assert.match(result.reason, /cancelled/);
	assert.deepEqual(session.controller.roots, [root]);
	assert.deepEqual(session.pi.entries, []);
}));

test("abort cancels dynamic acquisition and a simultaneous write is rejected as busy", async () => fixture(async (root, start) => {
	const session = await start(IMPLICIT_CWD);
	let begun!: () => void, finish!: () => void;
	const ready = new Promise<void>((resolve) => { begun = resolve; });
	const gate = new Promise<void>((resolve) => { finish = resolve; });
	session.setAcquireHook(async () => { begun(); await gate; });
	const controller = new AbortController(); session.ctx.signal = controller.signal;
	const pending = session.tool("write", { path: "api/new", content: "x" });
	await ready;
	const busy = await session.tool("write", { path: "web/new", content: "y" });
	assert.equal(busy?.block, true); assert.match(busy.reason, /busy/);
	controller.abort(); finish();
	const result = await pending;
	assert.equal(result?.block, true); assert.match(result.reason, /cancelled/);
	assert.deepEqual(session.controller.roots, [root]);
	assert.deepEqual(session.pi.entries, []);
}));

test("post-commit cancellation retains the committed selection for later file grants", async () => fixture(async (root, start) => {
	const session = await start(IMPLICIT_CWD);
	const controller = new AbortController(); session.ctx.signal = controller.signal;
	const append = session.pi.appendEntry.bind(session.pi);
	session.pi.appendEntry = (kind: string, data: any) => {
		append(kind, data);
		if (data.version === 2 && data.mode === "implement") queueMicrotask(() => controller.abort());
	};
	assert.equal((await session.tool("write", { path: "api/new", content: "x" }))?.block, true);
	assert.deepEqual(session.controller.roots, [root, join(root, "api")]);
	session.ctx.signal = undefined;
	await session.command("grant-file", JSON.stringify(join(dirname(root), `${basename(root)}-config.json`)));
	assert.deepEqual(session.pi.entries.at(-1).data.scope, { kind: "roots", roots: [root, join(root, "api")], originCwd: root });
}));

test("holder loss during dynamic acquisition cannot revive implementation or saved authority", async () => fixture(async (root, start) => {
	const session = await start(IMPLICIT_CWD);
	let begun!: () => void, finish!: () => void;
	const ready = new Promise<void>((resolve) => { begun = resolve; });
	const gate = new Promise<void>((resolve) => { finish = resolve; });
	session.setAcquireHook(async () => { begun(); await gate; });
	const pending = session.tool("write", { path: "api/new", content: "x" });
	await ready;
	const metadata = JSON.parse(await readFile(join(root, "runtime", `${lockIdentity(root)}.json`), "utf8"));
	assert.equal(metadata.parentPid, process.pid);
	process.kill(metadata.pid, "SIGKILL");
	try {
		for (let i = 0; session.controller.state !== "lost" && i < 100; i++) await delay(10);
		assert.equal(session.controller.state, "lost");
	} finally { finish(); }
	assert.equal((await pending)?.block, true);
	assert.deepEqual(session.controller.roots, []);
	assert.equal(session.pi.entries.at(-1).data.mode, "plan");
}));

test("shutdown drains an in-hook acquisition and leaves no owned scopes", async () => fixture(async (_root, start) => {
	const session = await start(IMPLICIT_CWD);
	let begun!: () => void, finish!: () => void;
	const ready = new Promise<void>((resolve) => { begun = resolve; });
	const gate = new Promise<void>((resolve) => { finish = resolve; });
	session.setAcquireHook(async () => { begun(); await gate; });
	const pending = session.tool("write", { path: "api/new", content: "x" });
	await ready;
	const shutdown = session.pi.handlers.get("session_shutdown")?.({}, session.ctx);
	finish();
	assert.equal((await pending)?.block, true);
	await shutdown;
	assert.deepEqual(session.controller.roots, []);
	assert.deepEqual(session.pi.entries, []);
}));

test("reads, Bash, plan, conflict, and a disabled guard cannot add worktree leases", async () => fixture(async (root, start) => {
	const holder = await start(IMPLICIT_CWD);
	const before = holder.acquired.length;
	await holder.tool("read", { path: "api/new" });
	await holder.tool("bash", { command: "touch api/new" });
	assert.equal(holder.acquired.length, before);
	holder.setDisabled(true);
	assert.equal((await holder.tool("write", { path: "api/new", content: "x" }))?.block, true);
	assert.equal(holder.acquired.length, before);
	const conflict = await start(IMPLICIT_CWD);
	assert.equal((await conflict.tool("write", { path: "api/new", content: "x" }))?.block, true);
	assert.deepEqual(conflict.controller.roots, []);
	const plan = await start();
	assert.equal((await plan.tool("write", { path: "api/new", content: "x" }))?.block, true);
	assert.deepEqual(plan.acquired, []);
	holder.setDisabled(false);
	assert.deepEqual(holder.controller.roots, [root]);
}));

test("dynamic wrapper expansion enforces the combined 32-root limit before acquisition", async () => fixture(async (root, start) => {
	const session = await start(IMPLICIT_CWD);
	const calls = [];
	for (let index = 0; index < 32; index++) {
		const repo = join(root, `extra-${index}`); await mkdir(repo);
		execFileSync("git", ["-C", repo, "init", "-q", "-b", "main"]);
		calls.push({ recipient_name: "functions.write", parameters: { path: join(repo, "new"), content: "x" } });
	}
	const result = await session.tool("multi_tool_use.parallel", { tool_uses: calls });
	assert.equal(result?.block, true); assert.match(result.reason, /32/);
	assert.deepEqual(session.acquired, [root]);
	assert.deepEqual(session.controller.roots, [root]);
}));

test("post-acquisition revalidation blocks a retargeted symlink without acquiring its new owner", async () => fixture(async (root, start) => {
	const session = await start(IMPLICIT_CWD);
	const alias = join(root, "alias"); await symlink(join(root, "api"), alias);
	session.setAcquireHook(async () => { await rm(alias); await symlink(join(root, "web"), alias); });
	const result = await session.tool("write", { path: "alias/file", content: "x" });
	assert.equal(result?.block, true);
	assert.match(result.reason, /web/);
	assert.deepEqual(session.controller.roots, [root, join(root, "api")]);
	assert.deepEqual(session.acquired, [root, join(root, "api")]);
}));

test("exact-file grants are confirmed, persisted, inspectable and compose with worktree leases", async () => fixture(async (root, start) => {
	const session = await start();
	const file = join(dirname(root), `${basename(root)}-agent-config.json`);
	await session.command("grant-file", JSON.stringify(file));
	assert.equal(session.confirmations.length, 1);
	assert.ok(session.confirmations[0].includes(file));
	assert.equal(session.controller.state, "implement");
	assert.deepEqual(session.controller.roots, []);
	assert.deepEqual(session.controller.files, [file]);
	assert.match(session.statuses.get("session-mode-grants"), /^grants:1/);
	assert.match(session.widgets.get("session-mode-grants")?.join(" ") ?? "", /grants:1.*\/grants/);
	assert.equal(session.pi.tools.includes("write"), true);
	assert.equal(session.pi.entries.at(-1).data.version, 3);
	const grantedInput = { path: file, content: "value" };
	assert.equal(await session.tool("write", grantedInput), undefined);
	assert.equal(grantedInput.path, file);
	assert.match((await session.tool("edit", { path: `${file}.other` }))?.reason ?? "", /\/grant-file/);
	assert.equal((await session.tool("bash", { command: "touch /tmp/outside" }))?.block, true);
	assert.equal((await session.tool("write", { path: "api/new", content: "x" }))?.block, true);
	assert.deepEqual(session.controller.roots, []);
	await session.command("grants");
	assert.deepEqual(JSON.parse(session.notices.at(-1)).held, [file]);
	await session.command("implement");
	assert.deepEqual(session.controller.roots, [root]);
	assert.deepEqual(session.controller.files, [file]);
	assert.equal(session.pi.entries.at(-1).data.version, 3);
	assert.equal(await session.tool("bash", { command: "touch /tmp/outside" }), undefined);
	const prompt = await session.pi.handlers.get("before_agent_start")?.({ systemPrompt: "base" }, session.ctx);
	assert.match(prompt.systemPrompt, /Exact-file grants:/);
	assert.match(prompt.systemPrompt, /\/grant-file/);
	await session.command("plan");
	assert.deepEqual(session.controller.roots, []);
	assert.deepEqual(session.controller.files, []);
	assert.equal(session.statuses.get("session-mode-grants"), undefined);
	assert.equal(session.widgets.get("session-mode-grants"), undefined);
}));

test("declined and contended file grants remain guarded without exposing holder metadata", async () => fixture(async (root, start) => {
	const file = join(dirname(root), `${basename(root)}-agent-config.json`);
	const declined = await start(); declined.setConfirm(false);
	await declined.command("grant-file", JSON.stringify(file));
	assert.equal(declined.controller.state, "plan");
	assert.deepEqual(declined.acquiredFiles, []);
	const holder = await start(); await holder.command("grant-file", JSON.stringify(file));
	const contender = await start(); await contender.command("grant-file", JSON.stringify(file));
	assert.equal(contender.controller.state, "implement-blocked");
	assert.deepEqual(contender.controller.files, []);
	assert.match(contender.notices.at(-1), /another live session/);
	assert.doesNotMatch(contender.notices.at(-1), /sessionId|holderPid|parentPid/);
}));

test("combined selections restore exact-file grants without another prompt", async () => fixture(async (root, start) => {
	const file = join(dirname(root), `${basename(root)}-agent-config.json`);
	const first = await start(); await first.command("grant-file", JSON.stringify(file));
	const entries = JSON.parse(JSON.stringify(first.pi.entries));
	await first.pi.handlers.get("session_shutdown")?.({}, first.ctx);
	const restored = await start({}, entries);
	assert.equal(restored.confirmations.length, 0);
	assert.deepEqual(restored.controller.files, [file]);
	assert.equal(restored.controller.state, "implement");
}));

test("explicit startup flags replace restored exact-file grants", async () => fixture(async (root, start) => {
	const file = join(dirname(root), `${basename(root)}-restored-config.json`);
	const entries = [{ type: "custom", customType: "session-mode", data: { version: 3, mode: "implement", scope: { kind: "none" }, files: [file] } }];
	const cwd = await start({ implement: true }, structuredClone(entries));
	assert.deepEqual(cwd.controller.roots, [root]);
	assert.deepEqual(cwd.controller.files, []);
	assert.equal(cwd.pi.entries.at(-1).data.version, 2);
	await cwd.pi.handlers.get("session_shutdown")?.({}, cwd.ctx);
	const scoped = await start({ "lease-roots": '["web"]' }, structuredClone(entries));
	assert.deepEqual(scoped.controller.roots, [join(root, "web")]);
	assert.deepEqual(scoped.controller.files, []);
	assert.equal(scoped.pi.entries.at(-1).data.version, 2);
}));

test("headless, stale, busy and replaced confirmations cannot grant file authority", async () => fixture(async (root, start) => {
	const file = join(dirname(root), `${basename(root)}-headless-config.json`);
	const headless = await start(); headless.ctx.hasUI = false;
	await headless.command("grant-file", JSON.stringify(file));
	assert.deepEqual(headless.acquiredFiles, []);
	assert.equal(headless.controller.state, "plan");
	const rpc = await start(); rpc.ctx.mode = "rpc";
	await rpc.command("grant-file", JSON.stringify(file));
	assert.deepEqual(rpc.acquiredFiles, []);
	assert.deepEqual(rpc.confirmations, []);
	const stale = await start();
	stale.setConfirmationHook(() => stale.setFileResolution((path: string) => `${path}.changed`));
	await stale.command("grant-file", JSON.stringify(file));
	assert.deepEqual(stale.acquiredFiles, []);
	assert.equal(stale.controller.state, "plan");
	assert.match(stale.notices.at(-1), /identity|canonical files changed/i);
	const noLongerIdle = await start();
	noLongerIdle.setConfirmationHook(() => noLongerIdle.setIdle(false));
	await noLongerIdle.command("grant-file", JSON.stringify(file));
	assert.deepEqual(noLongerIdle.acquiredFiles, []);
	assert.equal(noLongerIdle.controller.state, "plan");
	assert.match(noLongerIdle.notices.at(-1), /busy/i);
	const replaced = await start();
	replaced.setConfirmationHook(async () => {
		await replaced.pi.handlers.get("session_shutdown")?.({}, replaced.ctx);
		await replaced.pi.handlers.get("session_start")?.({}, replaced.ctx);
	});
	await replaced.command("grant-file", JSON.stringify(file));
	assert.deepEqual(replaced.acquiredFiles, []);
	assert.equal(replaced.controller.state, "plan");
	assert.match(replaced.notices.at(-1), /session changed/i);
}));

test("confirmation quotes literal escapes distinctly from control characters", async () => fixture(async (_root, start) => {
	const session = await start(); session.setConfirm(false);
	const files = ["/tmp/config\n.json", "/tmp/config\\u000a.json"];
	await session.command("grant-file", files.map((file) => JSON.stringify(pathToFileURL(file).href)).join(" "));
	assert.equal(session.confirmations.length, 1);
	const display = session.confirmations[0];
	for (const file of files) assert.ok(display.includes(JSON.stringify(file)));
	assert.deepEqual(session.acquiredFiles, []);
}));

test("oversized confirmation payloads fail closed before prompting", async () => fixture(async (_root, start) => {
	const session = await start();
	const paths = Array.from({ length: 4 }, (_, index) => `/${String(index).repeat(3000)}`);
	await session.command("grant-file", paths.map((path) => JSON.stringify(path)).join(" "));
	assert.deepEqual(session.confirmations, []);
	assert.deepEqual(session.acquiredFiles, []);
	assert.equal(session.controller.state, "plan");
	assert.match(session.notices.at(-1), /confirmation scope is too large/i);
}));

test("plan supersedes an explicit worktree addition while origin resolution is pending", async () => fixture(async (_root, start) => {
	const session = await start();
	const adding = session.command("implement", "api");
	await session.command("plan");
	await adding;
	assert.equal(session.controller.state, "plan");
	assert.deepEqual(session.controller.roots, []);
	assert.equal(session.pi.entries.at(-1).data.mode, "plan");
}));

test("initial contention remains guarded with absent or malformed holder metadata", async () => fixture(async (root, start) => {
	const holder = await start(IMPLICIT_CWD);
	const metadataPath = join(root, "runtime", `${lockIdentity(root)}.json`);
	for (const metadata of [undefined, "not json", JSON.stringify({ pid: -1, sessionId: "untrusted-holder", root: "wrong-root" })]) {
		if (metadata === undefined) await rm(metadataPath, { force: true });
		else await writeFile(metadataPath, metadata);
		const contender = await start(IMPLICIT_CWD);
		assert.equal(contender.controller.state, "implement-blocked");
		assert.deepEqual(contender.controller.roots, []);
		assert.equal(contender.pi.tools.includes("write"), false);
		assert.match(contender.notices.at(-1), /another live session/);
		assert.doesNotMatch(contender.notices.at(-1), /retained|untrusted-holder|wrong-root|pid/);
		assert.ok(contender.notices.at(-1).includes(root));
		assert.equal(holder.controller.state, "implement");
		assert.deepEqual(holder.controller.roots, [root]);
	}
}));

test("additions preserve existing leases on conflict and /plan clears all selections", async () => fixture(async (root, start) => {
	const a = await start(), b = await start();
	await a.command("implement", "api");
	await b.command("implement", "web");
	await a.command("implement", "web");
	assert.equal(a.controller.state, "implement");
	assert.deepEqual(a.controller.roots, [join(root, "api")]);
	assert.match(a.notices.at(-1), /web/);
	assert.match(a.notices.at(-1), /another live session/);
	assert.match(a.notices.at(-1), /Existing valid leases are retained/);
	assert.doesNotMatch(a.notices.at(-1), /writes remain guarded|"holder"|"sessionId"/);
	await b.command("plan");
	await a.command("implement", "web");
	assert.deepEqual(a.controller.roots, [join(root, "api"), join(root, "web")]);
	const count = a.acquired.length;
	await a.command("implement");
	assert.equal(a.acquired.length, count);
	await a.command("leases");
	assert.match(a.notices.at(-1), /api/);
	await a.command("plan");
	assert.deepEqual(a.controller.roots, []);
	assert.deepEqual(a.pi.entries.at(-1).data, { version: 2, mode: "plan" });
}));

test("explicit lease inspection reports self-held locks without acquiring", async () => fixture(async (root, start) => {
	const session = await start();
	await session.command("implement", "api");
	const before = session.acquired.length;
	const runtime = join(root, "observer-runtime"), bin = join(root, "bin");
	await mkdir(runtime); await mkdir(bin);
	await symlink(join(root, "runtime"), join(runtime, `pi-session-guard-${process.getuid!()}`));
	const key = lockIdentity(join(root, "api"));
	const metadata = JSON.parse(await readFile(join(root, "runtime", `${key}.json`), "utf8"));
	const locks = { locks: [{ path: join(root, "runtime", `${key}.lock`), type: "FLOCK", mode: "WRITE", pid: metadata.pid }] };
	await writeFile(join(bin, "lslocks"), `#!${process.execPath}\nconsole.log(${JSON.stringify(JSON.stringify(locks))});\n`, { mode: 0o700 });
	const oldPath = process.env.PATH, oldRuntime = process.env.XDG_RUNTIME_DIR;
	try {
		process.env.PATH = `${bin}:${oldPath}`;
		process.env.XDG_RUNTIME_DIR = runtime;
		await session.command("leases", "api");
		const result = JSON.parse(session.notices.at(-1));
		assert.deepEqual(result.requested, [join(root, "api")]);
		assert.deepEqual(result.observations, [{ kind: "held", root: join(root, "api") }]);
		assert.equal(session.acquired.length, before);
	} finally {
		if (oldPath === undefined) delete process.env.PATH; else process.env.PATH = oldPath;
		if (oldRuntime === undefined) delete process.env.XDG_RUNTIME_DIR; else process.env.XDG_RUNTIME_DIR = oldRuntime;
	}
}));

test("an unavailable safe checkpoint stays guarded without recursive save retries", async () => fixture(async (_root, start) => {
	const session = await start();
	let saves = 0;
	session.pi.appendEntry = () => { saves++; throw new Error("checkpoint unavailable"); };
	await session.command("implement", "missing-root");
	assert.equal(session.controller.state, "plan");
	assert.equal(saves, 1);
	assert.ok(session.notices.some((message: string) => message.includes("could not be saved")));
	assert.doesNotMatch(session.notices.at(-1), /retained|another live session/);
	assert.match(session.notices.at(-1), /"kind":"invalid"/);
	assert.match(session.notices.at(-1), /writes remain guarded/);
}));

test("lease diagnostics escape terminal control characters", async () => fixture(async (_root, start) => {
	const session = await start();
	for (const control of ["\x1b", "\u009b"]) {
		await session.command("leases", `"missing${control}[31m"`);
		assert.doesNotMatch(session.notices.at(-1), /[\u0000-\u001f\u007f-\u009f]/);
	}
}));

test("restored canonical paths are not reinterpreted as user input", async () => fixture(async (root, start) => {
	const unusual = join(root, "api\u00a0");
	await mkdir(unusual);
	execFileSync("git", ["-C", unusual, "init", "-q", "-b", "main"]);
	const first = await start();
	await first.command("implement", JSON.stringify(pathToFileURL(unusual).href));
	assert.equal(first.controller.state, "implement");
	const entries = JSON.parse(JSON.stringify(first.pi.entries));
	await first.command("plan");
	const restored = await start({}, entries);
	assert.equal(restored.controller.state, "implement");
	assert.deepEqual(restored.controller.roots, [unusual]);
}));

test("scoped startup and restoration remain guarded on invalid input or changed origin", async () => fixture(async (root, start) => {
	const invalid = await start({ "lease-roots": "[]" });
	assert.equal(invalid.controller.state, "plan");
	assert.deepEqual(invalid.acquired, []);
	assert.match(invalid.notices.at(-1), /nonempty literal worktree paths/);
	assert.doesNotMatch(invalid.notices.at(-1), /retained|another live session/);
	const moved = await start({}, [{ type: "custom", customType: "session-mode", data: { version: 2, mode: "implement", scope: { kind: "roots", roots: [join(root, "api")], originCwd: "/elsewhere" } } }]);
	assert.equal(moved.controller.state, "plan");
	assert.deepEqual(moved.acquired, []);
	assert.match(moved.notices.at(-1), /origin cwd changed/);
	assert.doesNotMatch(moved.notices.at(-1), /retained|another live session/);
	const scoped = await start({ "lease-roots": '["web"]' });
	assert.equal(scoped.controller.state, "implement");
	assert.deepEqual(scoped.controller.roots, [join(root, "web")]);
	assert.equal(scoped.pi.entries.at(-2).data.mode, "plan");
	assert.equal(scoped.pi.entries.at(-1).data.version, 2);
}));

test("lazy workspace-root sessions take only their write target's member root and stay lazy on contention", async () => fixture(async (root, start) => {
	const a = await start({}), b = await start({}), c = await start({});
	for (const session of [a, b, c]) {
		assert.equal(session.controller.state, "lazy");
		assert.deepEqual(session.acquired, []);
		assert.deepEqual(session.pi.entries, [], "a fresh lazy default is not checkpointed");
		assert.equal(session.pi.tools.includes("write"), true);
		assert.equal(session.statuses.get("session-mode"), "lazy");
	}
	assert.equal(await a.tool("write", { path: "api/new", content: "x" }), undefined);
	assert.equal(await b.tool("edit", { path: "web/file", edits: [{ oldText: "a", newText: "b" }] }), undefined);
	assert.deepEqual(a.controller.roots, [join(root, "api")]);
	assert.deepEqual(b.controller.roots, [join(root, "web")]);
	assert.equal(a.controller.state, "implement");
	assert.deepEqual(a.pi.entries.at(-1).data.scope, { kind: "roots", roots: [join(root, "api")], originCwd: root });
	const blocked = await c.tool("write", { path: "api/other", content: "y" });
	assert.equal(blocked?.block, true);
	assert.match(blocked.reason, /held by another live session/);
	assert.match(blocked.reason, /remains lazy/);
	assert.equal(c.controller.state, "lazy");
	assert.deepEqual(c.controller.roots, []);
	assert.deepEqual(c.pi.entries, []);
	assert.equal(await c.tool("write", { path: "root-file", content: "z" }), undefined, "root files still take the root lease");
	assert.deepEqual(c.controller.roots, [root]);
	assert.equal((await a.tool("write", { path: "root-file", content: "z" }))?.block, true);
	assert.deepEqual(a.controller.roots, [join(root, "api")], "existing scopes are retained after root contention");
}));

test("lazy wrappers acquire every missing member atomically or nothing", async () => fixture(async (root, start) => {
	const holder = await start(); await holder.command("implement", "web");
	const session = await start({});
	const input = (paths: string[]) => ({ tool_uses: paths.map((path) => ({ recipient_name: "functions.write", parameters: { path, content: "x" } })) });
	const blocked = await session.tool("multi_tool_use.parallel", input(["api/new", "web/new"]));
	assert.equal(blocked?.block, true);
	assert.deepEqual(session.controller.roots, []);
	assert.equal(session.controller.state, "lazy");
	const free = await acquireWorktreeLease(join(root, "api"), { runtimeDir: join(root, "runtime") });
	try { assert.equal(free.kind, "held", "the rolled-back member is free"); }
	finally { if (free.kind === "held") await free.release(); }
	await holder.command("plan");
	assert.equal(await session.tool("multi_tool_use.parallel", input(["api/new", "web/new"])), undefined);
	assert.deepEqual(session.controller.roots, [join(root, "api"), join(root, "web")]);
}));

test("a recognized shell mutation in lazy mode acquires its target worktree without /implement", async () => fixture(async (root, start) => {
	const session = await start({});
	assert.equal(await session.tool("bash", { command: "git status" }), undefined);
	assert.equal((await session.tool("subagent", { agent: "worker", task: "edit" }))?.block, true);
	assert.deepEqual(session.acquired, [], "unblocked shell and subagent requests take no lease");
	const prompt = await session.pi.handlers.get("before_agent_start")?.({ systemPrompt: "base" }, session.ctx);
	assert.match(prompt.systemPrompt, /Lazy implementation: no worktree lease is held/);
	assert.match(prompt.systemPrompt, /recognized shell mutation acquires/i);
	assert.doesNotMatch(prompt.systemPrompt, /dummy edit/);
	assert.equal(await session.tool("bash", { command: "cd api && git commit -m allowed" }), undefined);
	assert.deepEqual(session.controller.roots, [join(root, "api")]);
	assert.equal(session.controller.state, "implement");
	assert.deepEqual(session.pi.entries.at(-1).data.scope, { kind: "roots", roots: [join(root, "api")], originCwd: root });
	assert.equal(await session.tool("bash", { command: "touch web/x" }), undefined, "once a root is held Bash follows the implement boundary");
	assert.deepEqual(session.controller.roots, [join(root, "api")], "no further shell acquisition once a root is held");
}));

test("lazy shell acquisition keeps blocks for non-repository targets, dedicated refusals, contention and plan", async () => fixture(async (root, start) => {
	const session = await start({});
	const outside = await session.tool("bash", { command: "cd / && touch x" });
	assert.equal(outside?.block, true);
	assert.match(outside.reason, /no owning Git worktree/);
	assert.match(outside.reason, /run_admin/);
	const makePush = await session.tool("bash", { command: "cd api && make push" });
	assert.match(makePush.reason, /publish_commit/);
	assert.equal((await session.tool("bash", { command: "make beads-sync; echo x" }))?.block, true);
	assert.equal((await session.tool("multi_tool_use.parallel", { tool_uses: [{ recipient_name: "functions.bash", parameters: { command: "touch x" } }] }))?.block, true);
	assert.deepEqual(session.acquired, [], "refused shell commands take no lease");
	const holder = await start(); await holder.command("implement", "api");
	const contended = await session.tool("bash", { command: "cd api && touch x" });
	assert.equal(contended?.block, true);
	assert.match(contended.reason, /held by another live session/);
	assert.match(contended.reason, /remains lazy/);
	assert.equal(session.controller.state, "lazy");
	assert.deepEqual(session.controller.roots, []);
	const plan = await start();
	assert.equal((await plan.tool("bash", { command: "cd web && touch x" }))?.block, true);
	assert.deepEqual(plan.acquired, []);
	await holder.command("plan");
	assert.equal(await session.tool("bash", { command: "cd api && touch x" }), undefined);
	assert.deepEqual(session.controller.roots, [join(root, "api")]);
}));

test("local updates of a tool-named Beads store need no lease while another session holds the source", async () => fixture(async (root, start) => {
	await start(IMPLICIT_CWD);
	const session = await start({});
	session.setSelect(choose(STOP));
	const store = join(root, "Cargo");
	for (const command of [
		`bd -C ${store} update fixture-1 --status open --notes "Returned to queue" --json`,
		`bd -C ${store} update fixture-1 --status=open --append-notes "Returned to queue" --json`,
	]) assert.equal(await session.tool("bash", { command }), undefined, command);
	assert.deepEqual(session.acquired, []);
	assert.deepEqual(session.selections, []);
	assert.equal(session.controller.state, "lazy");
	const write = await session.tool("write", { path: "source", content: "x" });
	assert.match(write.reason, /held by another live session/);
}));

test("exact make beads-sync asks one native confirmation in plan, lazy and implement sessions and takes no lease", async () => fixture(async (root, start) => {
	const lazy = await start({});
	assert.equal(await lazy.tool("bash", { command: "make beads-sync" }), undefined);
	assert.equal(lazy.confirmations.length, 1);
	assert.match(lazy.confirmations[0], /Command: make beads-sync/);
	assert.match(lazy.confirmations[0], /does not inspect the recipe, store set or destinations/);
	assert.deepEqual(lazy.acquired, [], "approval takes no lease");
	assert.equal(lazy.controller.state, "lazy");

	const plan = await start();
	assert.equal(plan.controller.state, "plan");
	plan.setConfirm(false);
	const declined = await plan.tool("bash", { command: "make beads-sync" });
	assert.equal(declined?.block, true);
	assert.match(declined.reason, /workspace Beads sync declined; nothing ran/);
	plan.setConfirm(true);
	assert.equal(await plan.tool("bash", { command: "make beads-sync" }), undefined);
	assert.equal(plan.controller.state, "plan");

	const implement = await start(); await implement.command("implement", "api");
	assert.equal(implement.controller.state, "implement");
	assert.equal(await implement.tool("bash", { command: "make beads-sync" }), undefined);
	assert.equal(implement.confirmations.length, 1, "a held lease no longer skips the confirmation");
	const chained = await implement.tool("bash", { command: "make beads-sync; echo x" });
	assert.equal(chained?.block, true);
	assert.match(chained.reason, /exactly `make beads-sync`/);
	const parallel = await implement.tool("multi_tool_use.parallel", { tool_uses: [{ recipient_name: "functions.bash", parameters: { command: "make beads-sync" } }] });
	assert.equal(parallel?.block, true);
	assert.equal(implement.confirmations.length, 1, "refused forms open no dialog");

	const headless = await start({}); headless.ctx.hasUI = false;
	const blocked = await headless.tool("bash", { command: "make beads-sync" });
	assert.equal(blocked?.block, true);
	assert.match(blocked.reason, /native TUI confirmation/);
	assert.deepEqual(headless.confirmations, []);
}));

test("a lazy shell push acquires its worktree and still needs its own confirmation", async () => fixture(async (root, start) => {
	const session = await start({});
	session.setConfirm(false);
	const declined = await session.tool("bash", { command: "git -C web push origin main" });
	assert.equal(declined?.block, true);
	assert.match(declined.reason, /push declined; nothing ran/);
	assert.deepEqual(session.controller.roots, [join(root, "web")]);
}));

test("release_scopes returns completed member roots to lazy so another session can take them", async () => fixture(async (root, start) => {
	const a = await start({}), b = await start({});
	assert.equal(await a.tool("write", { path: "api/new", content: "x" }), undefined);
	const blocked = await b.tool("write", { path: "api/new", content: "y" });
	assert.equal(blocked?.block, true);
	const released = await a.release();
	assert.deepEqual(released, { status: "released", released: [join(root, "api")], dirty: [], files: [], folders: [], checkpoint: "saved" });
	assert.equal(a.controller.state, "lazy");
	assert.deepEqual(a.controller.roots, []);
	assert.deepEqual(a.pi.entries.at(-1).data, { version: 4, mode: "implement", scope: { kind: "lazy", originCwd: root } });
	const lazyEntries = structuredClone(a.pi.entries);
	assert.equal(await b.tool("write", { path: "api/new", content: "y" }), undefined);
	assert.deepEqual(b.controller.roots, [join(root, "api")]);
	const again = await a.tool("write", { path: "api/next", content: "z" });
	assert.equal(again?.block, true);
	assert.equal(a.controller.state, "lazy");
	assert.equal(await a.tool("write", { path: "web/next", content: "z" }), undefined, "the next bead can take a different member");
	const restored = await start({}, lazyEntries);
	assert.equal(restored.controller.state, "lazy", "a restored lazy checkpoint holds no worktree");
	assert.deepEqual(restored.acquired, []);
}));

test("release_scopes releases multiple dirty roots together, leaves their Git state untouched and lets another session acquire them", async () => fixture(async (root, start) => {
	const api = join(root, "api"), web = join(root, "web");
	const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { encoding: "utf8" });
	await writeFile(join(api, "tracked.ts"), "one\n"); await writeFile(join(api, "partial.ts"), "one\n");
	git(api, "add", "."); git(api, "commit", "-qm", "base");
	await writeFile(join(api, "tracked.ts"), "pre-existing edit\n");
	await writeFile(join(api, "partial.ts"), "committed part\n"); git(api, "commit", "-qm", "partial", "--", "partial.ts");
	await writeFile(join(api, "staged.ts"), "staged\n"); git(api, "add", "staged.ts");
	await writeFile(join(web, "untracked.ts"), "new\n");
	const gitState = (cwd: string) => [git(cwd, "status", "--porcelain=v2", "-z", "--untracked-files=all"), git(cwd, "stash", "list"), git(cwd, "ls-files", "-s"), git(cwd, "log", "--format=%H", "--all")];
	const before = [gitState(api), gitState(web)];

	const a = await start({ lazy: true }), b = await start({ lazy: true });
	a.pi.exec = async (command: string, args: string[]) => {
		try { return { code: 0, stdout: execFileSync(command, args, { encoding: "utf8" }), stderr: "" }; }
		catch (error) { return { code: (error as { status?: number }).status ?? 1, stdout: "", stderr: "" }; }
	};
	assert.equal(await a.tool("write", { path: "api/next", content: "x" }), undefined);
	assert.equal(await a.tool("write", { path: "web/next", content: "x" }), undefined);
	assert.deepEqual(a.controller.roots, [api, web]);
	await a.pi.handlers.get("agent_settled")?.({}, a.ctx);
	assert.deepEqual(a.controller.roots, [api, web], "settling never releases automatically");
	assert.equal((await b.tool("write", { path: "api/other", content: "y" }))?.block, true);

	const released = await a.release();
	const warning = `Released dirty worktrees ${JSON.stringify([api, web])}: uncommitted changes remain on disk and other sessions can now acquire these worktrees.`;
	assert.deepEqual(released, { status: "released", released: [api, web], dirty: [api, web], warning, files: [], folders: [], checkpoint: "saved" });
	assert.ok(a.notices.includes(warning));
	assert.equal(a.controller.state, "lazy");
	assert.deepEqual([gitState(api), gitState(web)], before, "working files, index, stashes and refs are unchanged");
	assert.equal(await b.tool("write", { path: "api/other", content: "y" }), undefined);
	assert.deepEqual(b.controller.roots, [api]);
}));

test("lazy intent composes with exact-file grants across release and restoration", async () => fixture(async (root, start) => {
	const file = join(dirname(root), `${basename(root)}-lazy-config.json`);
	const session = await start({});
	await session.command("grant-file", JSON.stringify(file));
	assert.equal(session.controller.state, "lazy");
	assert.deepEqual(session.controller.files, [file]);
	assert.deepEqual(session.pi.entries.at(-1).data, { version: 4, mode: "implement", scope: { kind: "lazy", originCwd: root }, files: [file] });
	assert.equal(await session.tool("write", { path: file, content: "{}" }), undefined);
	assert.deepEqual(session.controller.roots, [], "a granted file needs no worktree");
	assert.equal((await session.tool("bash", { command: "cd / && touch tmp/outside" }))?.block, true, "a file grant gives no shell authority outside worktrees");
	assert.deepEqual(session.controller.roots, []);
	assert.equal(await session.tool("write", { path: "api/new", content: "x" }), undefined);
	assert.deepEqual(session.controller.roots, [join(root, "api")]);
	assert.equal(session.pi.entries.at(-1).data.version, 3);
	await session.release();
	assert.deepEqual(session.controller.files, [file], "release keeps exact-file grants");
	assert.equal(session.controller.state, "lazy");
	const entries = structuredClone(session.pi.entries);
	await session.pi.handlers.get("session_shutdown")?.({}, session.ctx);
	const restored = await start({}, entries);
	assert.equal(restored.controller.state, "lazy");
	assert.deepEqual(restored.controller.files, [file]);
	assert.deepEqual(restored.controller.roots, []);
	assert.equal(restored.confirmations.length, 0);
	await restored.command("lazy");
	assert.deepEqual(restored.controller.files, [file], "/lazy keeps grants while /plan clears them");
	await restored.command("plan");
	assert.deepEqual(restored.controller.files, []);
}));

const choose = (pattern: RegExp) => (_title: string, options: string[]) => options.find((option) => pattern.test(option));
const WAIT = /^Wait up to/, STOP = /^Stop/;
async function until(predicate: () => boolean, label: string): Promise<void> {
	for (let i = 0; i < 500; i++) { if (predicate()) return; await delay(10); }
	assert.fail(`Timed out waiting for ${label}`);
}
async function stillHeld(root: string, path: string): Promise<void> {
	const probe = await acquireWorktreeLease(path, { runtimeDir: join(root, "runtime") });
	try { assert.equal(probe.kind, "contended", `${path} stays held`); }
	finally { if (probe.kind === "held") await probe.release(); }
}

test("an accepted contention wait acquires the released worktree, then allows the write", async () => fixture(async (root, start) => {
	const holder = await start(); await holder.command("implement", "api");
	const session = await start({});
	session.setSelect(choose(WAIT));
	session.setWaitTiming({ budgetMs: 5000 });
	const pending = session.tool("write", { path: "api/new", content: "x" });
	await until(() => session.acquired.length >= 3, "repeated attempts");
	assert.equal(session.selections.length, 1);
	const [offer] = session.selections;
	assert.match(offer.title, /api.*held by another live session/);
	assert.match(offer.title, /Press Enter to start the highlighted wait/);
	assert.match(offer.title, /proceeds without asking again/);
	assert.match(offer.title, /Time left to choose:$/);
	assert.deepEqual(offer.options, ["Wait up to 0:05 (default)", "Wait up to 2:00", "Wait up to 4:00", "Stop: block this write"]);
	assert.equal(offer.timeout, 60_000); assert.ok(offer.signal);
	assert.equal(session.controller.state, "lazy", "waiting changes no state");
	assert.deepEqual(session.pi.entries, []);
	assert.ok(session.workingMessages.some((message: string | undefined) => /^Waiting for worktree lease api: \d+:\d\d left/.test(message ?? "")));
	const busy = await session.tool("write", { path: "web/new", content: "y" });
	assert.equal(busy?.block, true); assert.match(busy.reason, /busy/);
	await assert.rejects(session.release(), /Cannot release scopes/);
	await holder.command("plan");
	assert.equal(await pending, undefined);
	assert.deepEqual(session.controller.roots, [join(root, "api")]);
	assert.equal(session.controller.state, "implement");
	assert.deepEqual(session.pi.entries.at(-1).data.scope, { kind: "roots", roots: [join(root, "api")], originCwd: root });
	assert.equal(session.workingMessages.at(-1), undefined, "progress is cleared");
	await stillHeld(root, join(root, "api"));
}));

test("declined, dismissed and dialog-less contention blocks at once without retrying", async () => fixture(async (_root, start) => {
	const holder = await start(); await holder.command("implement", "api");
	const session = await start({});
	for (const [answer, label] of [[choose(STOP), "Stop selected"], [async () => undefined, "offer dismissed"], [async () => "Wait up to 8:00:00", "unrecognized choice"], [async () => { throw new Error("dialog failed"); }, "offer unavailable"]] as const) {
		session.setSelect(answer);
		const attempts = session.acquired.length;
		const blocked = await session.tool("write", { path: "api/new", content: label });
		assert.equal(blocked?.block, true, label);
		assert.ok(blocked.reason.includes(label), blocked.reason);
		assert.match(blocked.reason, /No write is pending/);
		assert.equal(session.acquired.length, attempts + 1, `${label} makes no retry`);
	}
	assert.equal(session.selections.length, 4);
	session.setSelect(choose(WAIT));
	session.ctx.hasUI = false;
	const headless = await session.tool("write", { path: "api/new", content: "z" });
	assert.equal(headless?.block, true); assert.doesNotMatch(headless.reason, /offered wait/);
	assert.equal(session.selections.length, 4, "headless sessions are never offered a wait");
	assert.equal(session.controller.state, "lazy");
	assert.deepEqual(session.controller.roots, []);
	assert.deepEqual(session.pi.entries, []);
	const prompt = await session.pi.handlers.get("before_agent_start")?.({ systemPrompt: "base" }, session.ctx);
	assert.match(prompt.systemPrompt, /offered a bounded wait; if the write is still blocked, report it rather than retrying/);
}));

test("an offer unanswered at its deadline blocks without polling", async (t) => fixture(async (_root, start) => {
	const holder = await start(); await holder.command("implement", "api");
	const session = await start({});
	let now = 0;
	t.mock.method(performance, "now", () => now);
	session.setSelect(async (_title: string, _options: string[], opts: DialogOptions) => { now += opts.timeout!; return undefined; });
	const blocked = await session.tool("write", { path: "api/new", content: "x" });
	assert.equal(blocked?.block, true);
	assert.match(blocked.reason, /no wait confirmed by the 1:00 offer deadline/);
	assert.match(blocked.reason, /No write is pending/);
	assert.equal(session.acquired.length, 1);
	assert.deepEqual(session.controller.roots, []);
}));

test("an unreleased worktree ends the wait at its bound and leaves the holder untouched", async () => fixture(async (root, start) => {
	const holder = await start(); await holder.command("implement", "api");
	const session = await start({});
	session.setSelect(choose(WAIT));
	session.setWaitTiming({ budgetMs: 150 });
	const began = Date.now();
	const blocked = await session.tool("write", { path: "api/new", content: "x" });
	assert.equal(blocked?.block, true);
	assert.match(blocked.reason, /held by another live session \(waited 0:01 without acquiring all requested worktrees\)/);
	assert.ok(Date.now() - began >= 150);
	assert.ok(session.acquired.length > 2, "the wait retried");
	assert.equal(session.controller.state, "lazy");
	assert.deepEqual(session.controller.roots, []);
	assert.deepEqual(session.pi.entries, []);
	assert.deepEqual(holder.controller.roots, [join(root, "api")]);
	await stillHeld(root, join(root, "api"));
}));

test("the offer lists the production durations with five minutes first and Stop last", async () => fixture(async (_root, start) => {
	const holder = await start(); await holder.command("implement", "api");
	const session = await start({});
	session.setWaitTiming({ budgetsMs: [5 * 60_000, 30 * 60_000, 8 * 3_600_000] });
	session.setSelect(choose(STOP));
	assert.equal((await session.tool("write", { path: "api/new", content: "x" }))?.block, true);
	assert.deepEqual(session.selections[0].options,
		["Wait up to 5:00 (default)", "Wait up to 30:00", "Wait up to 8:00:00", "Stop: block this write"]);
}));

test("a longer selected wait outlasts the default bound and drives the countdown", async () => fixture(async (root, start) => {
	const holder = await start(); await holder.command("implement", "api");
	const session = await start({});
	session.setWaitTiming({ budgetsMs: [100, 1500], pollMs: 10 });
	session.setSelect(choose(/^Wait up to 0:02$/));
	let settled = false;
	const pending = session.tool("write", { path: "api/new", content: "x" }).finally(() => { settled = true; });
	await delay(400);
	assert.equal(settled, false, "the longer choice keeps waiting past the default bound");
	assert.ok(session.workingMessages.some((message: string | undefined) => message === "Waiting for worktree lease api: 0:02 left. Esc cancels."));
	await holder.command("plan");
	assert.equal(await pending, undefined);
	assert.deepEqual(session.controller.roots, [join(root, "api")]);
	await stillHeld(root, join(root, "api"));
}));

test("the selected budget, not the default, bounds an unreleased wait", async () => fixture(async (root, start) => {
	const holder = await start(); await holder.command("implement", "api");
	const session = await start({});
	session.setWaitTiming({ budgetsMs: [50, 400], pollMs: 10 });
	session.setSelect(choose(/^Wait up to 0:01$/));
	const began = Date.now();
	const blocked = await session.tool("write", { path: "api/new", content: "x" });
	assert.equal(blocked?.block, true);
	assert.match(blocked.reason, /held by another live session \(waited 0:01 without acquiring all requested worktrees\)/);
	assert.ok(Date.now() - began >= 400, "the default 50 ms bound did not end the wait");
	assert.deepEqual(session.controller.roots, []);
	assert.deepEqual(holder.controller.roots, [join(root, "api")]);
}));

test("retry spacing grows with the selected budget and stays bounded", () => {
	assert.equal(contentionPollMs(5 * 60_000, 2_000), 2_000, "the default keeps its two-second cadence");
	assert.equal(contentionPollMs(30 * 60_000, 2_000), 12_000);
	assert.equal(contentionPollMs(8 * 3_600_000, 2_000), 30_000);
	assert.equal(contentionPollMs(100, 10), 10);
});

test("turn cancellation and shutdown end a wait or an open offer promptly", async () => fixture(async (root, start) => {
	const holder = await start(); await holder.command("implement", "api");
	const session = await start({});
	session.setSelect(choose(/^Wait up to 4:00$/));
	session.setWaitTiming({ budgetMs: 60_000, pollMs: 50 });
	const turn = new AbortController(); session.ctx.signal = turn.signal;
	const pending = session.tool("write", { path: "api/new", content: "x" });
	await until(() => session.acquired.length >= 2, "waiting");
	turn.abort();
	const cancelled = await pending;
	assert.equal(cancelled?.block, true); assert.match(cancelled.reason, /wait was cancelled.*No write is pending/);
	session.ctx.signal = undefined;
	session.setSelect((_title: string, _options: string[], opts: DialogOptions) => new Promise<undefined>((resolve) => opts.signal?.addEventListener("abort", () => resolve(undefined), { once: true })));
	const offered = session.tool("write", { path: "api/new", content: "y" });
	await until(() => session.selections.length === 2, "second offer");
	await session.pi.handlers.get("session_shutdown")?.({}, session.ctx);
	const stopped = await offered;
	assert.equal(stopped?.block, true); assert.match(stopped.reason, /offer was cancelled.*No write is pending/);
	assert.deepEqual(session.controller.roots, []);
	assert.deepEqual(session.pi.entries, []);
	await stillHeld(root, join(root, "api"));
}));

test("losing an existing lease while waiting ends the wait without reviving authority", async () => fixture(async (root, start) => {
	const holder = await start(); await holder.command("implement", "api");
	const session = await start(IMPLICIT_CWD);
	session.setSelect(choose(WAIT));
	session.setWaitTiming({ budgetMs: 60_000, pollMs: 50 });
	const pending = session.tool("write", { path: "api/new", content: "x" });
	await until(() => session.acquired.length >= 3, "waiting");
	const metadata = JSON.parse(await readFile(join(root, "runtime", `${lockIdentity(root)}.json`), "utf8"));
	process.kill(metadata.pid, "SIGKILL");
	assert.equal((await pending)?.block, true);
	assert.equal(session.controller.state, "lost");
	assert.equal(session.selections[0].signal.aborted, true, "loss aborts the offer/turn signal, not only the polling condition");
	assert.deepEqual(session.controller.roots, []);
	assert.equal(session.pi.entries.at(-1).data.mode, "plan");
	await stillHeld(root, join(root, "api"));
}));

test("a non-contention failure while waiting is reported instead of retried", async () => fixture(async (_root, start) => {
	const holder = await start(); await holder.command("implement", "api");
	const session = await start({});
	session.setSelect(choose(WAIT));
	session.setWaitTiming({ budgetMs: 60_000 });
	session.setAcquireHook(() => { if (session.acquired.length >= 3) throw new Error("simulated lease failure"); });
	const blocked = await session.tool("write", { path: "api/new", content: "x" });
	assert.equal(blocked?.block, true);
	assert.match(blocked.reason, /invalid: simulated lease failure/);
	assert.equal(session.acquired.length, 3, "no retry after a non-contention result");
	assert.equal(session.controller.state, "lazy");
	assert.deepEqual(session.controller.roots, []);
}));

test("two waiters race for a released worktree: exactly one acquires it and nothing is stolen", async () => fixture(async (root, start) => {
	const holder = await start(); await holder.command("implement", "api");
	const waiters = [await start({}), await start({})];
	for (const waiter of waiters) { waiter.setSelect(choose(WAIT)); waiter.setWaitTiming({ budgetMs: 1500, pollMs: 5 }); }
	const pending = waiters.map((waiter, index) => waiter.tool("write", { path: `api/${index}`, content: "x" }));
	await until(() => waiters.every((waiter) => waiter.acquired.length >= 3), "both waiting");
	await holder.command("plan");
	const results = await Promise.all(pending);
	const winners = waiters.filter((_waiter, index) => results[index] === undefined);
	assert.equal(winners.length, 1, "exactly one waiter acquires the worktree");
	const loser = waiters.find((waiter) => !winners.includes(waiter))!;
	assert.match(results[waiters.indexOf(loser)].reason, /held by another live session \(waited/);
	assert.deepEqual(winners[0].controller.roots, [join(root, "api")]);
	assert.deepEqual(loser.controller.roots, []);
	assert.equal(loser.controller.state, "lazy");
	await stillHeld(root, join(root, "api"));
}));

test("offers and accepted waits can outlive the original ten-second preflight deadline", async () => fixture(async (root, start) => {
	const holder = await start(); await holder.command("implement", "api web");
	const offered = await start({}), waiting = await start({});
	let accept!: () => void;
	const gate = new Promise<void>((resolve) => { accept = resolve; });
	offered.setSelect(async (title: string, options: string[]) => { await gate; return choose(WAIT)(title, options); });
	waiting.setSelect(choose(WAIT));
	for (const session of [offered, waiting]) session.setWaitTiming({ budgetMs: 30_000, pollMs: 100 });
	const began = Date.now();
	const pending = [offered.tool("write", { path: "api/new", content: "x" }), waiting.tool("write", { path: "web/new", content: "y" })];
	await until(() => offered.selections.length === 1 && waiting.workingMessages.length >= 2, "offer and accepted wait");
	try {
		await delay(ADDITION_TIMEOUT_MS + 100);
		assert.ok(Date.now() - began > ADDITION_TIMEOUT_MS);
		assert.equal(offered.selections[0].signal.aborted, false, "the offer has its own sixty-second deadline");
		assert.deepEqual(offered.pi.entries, []); assert.deepEqual(waiting.pi.entries, []);
		await holder.command("plan");
	} finally { accept(); }
	assert.deepEqual(await Promise.all(pending), [undefined, undefined]);
	assert.deepEqual(offered.controller.roots, [join(root, "api")]);
	assert.deepEqual(waiting.controller.roots, [join(root, "web")]);
	assert.deepEqual(waiting.pi.entries.at(-1).data.scope.roots, [join(root, "web")]);
}));

test("multi-root contention reports the latest blocked worktree and rolls back other additions", async () => fixture(async (root, start) => {
	const apiHolder = await start(); await apiHolder.command("implement", "api");
	const webHolder = await start(); await webHolder.command("implement", "web");
	const session = await start(IMPLICIT_CWD);
	session.setSelect(choose(WAIT)); session.setWaitTiming({ budgetMs: 1000, pollMs: 20 });
	const pending = session.tool("multi_tool_use.parallel", { tool_uses: ["api/new", "web/new"].map((path) => ({
		recipient_name: "functions.write", parameters: { path, content: "x" },
	})) });
	await until(() => session.workingMessages.some((message: string | undefined) => message?.startsWith("Waiting for worktree lease api:")), "first blocked root");
	await apiHolder.command("plan");
	await until(() => session.workingMessages.some((message: string | undefined) => message?.startsWith("Waiting for worktree lease web:")), "next blocked root");
	const blocked = await pending;
	assert.equal(blocked?.block, true);
	assert.match(blocked.reason, /Worktree ".*\/web" is held by another live session \(waited/);
	assert.equal(session.selections.length, 1, "one offer covers the entire original root set");
	assert.deepEqual(session.controller.roots, [root], "the original scope stays held");
	assert.deepEqual(session.pi.entries, [], "no partial acquisition was saved");
	await stillHeld(root, root); await stillHeld(root, join(root, "web"));
	const free = await acquireWorktreeLease(join(root, "api"), { runtimeDir: join(root, "runtime") });
	try { assert.equal(free.kind, "held", "free roots are rolled back after each unsuccessful retry"); }
	finally { if (free.kind === "held") await free.release(); }
}));

test("shutdown aborts an accepted wait without waiting for the next polling interval", { timeout: 3000 }, async () => fixture(async (root, start) => {
	const holder = await start(); await holder.command("implement", "api");
	const session = await start({});
	session.setSelect(choose(WAIT)); session.setWaitTiming({ budgetMs: 60_000, pollMs: 60_000 });
	const pending = session.tool("write", { path: "api/new", content: "x" });
	await until(() => session.workingMessages.length >= 2, "accepted wait sleeping");
	await session.pi.handlers.get("session_shutdown")?.({}, session.ctx);
	assert.equal((await pending)?.block, true);
	assert.equal(session.selections[0].signal.aborted, true);
	assert.deepEqual(session.controller.roots, []); assert.deepEqual(session.pi.entries, []);
	assert.equal(session.workingMessages.at(-1), undefined);
	await stillHeld(root, join(root, "api"));
}));
