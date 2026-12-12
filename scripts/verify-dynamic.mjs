import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { access, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

const source = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const target = process.argv[2] ? resolve(process.argv[2]) : source;
const hostVersion = execFileSync("pi", ["--version"], { encoding: "utf8" }).trim();
const expectedVersion = process.env.PI_VERIFY_HOST_VERSION ?? JSON.parse(await readFile(join(source, "package.json"), "utf8")).devDependencies["@earendil-works/pi-coding-agent"];
assert.equal(hostVersion, expectedVersion, "Verify against the repository-pinned Pi host");
console.log(`Dynamic RPC host: Pi ${hostVersion}, Node ${process.version}`);
await mkdir(join(source, ".artifacts"), { recursive: true });
const base = await mkdtemp(join(source, ".artifacts", "dynamic-rpc-"));
const work = join(base, "workspace"), runtime = join(base, "runtime"), bin = join(base, "bin");
const repos = Object.fromEntries(["api", "web", "other", "one", "two", "slow"].map((name) => [name, join(base, name)]));
for (const path of [work, ...Object.values(repos), runtime, bin]) await mkdir(path);
for (const path of [work, ...Object.values(repos)]) execFileSync("git", ["-C", path, "init", "-q", "-b", "main"]);
await mkdir(join(work, "repos"));
for (const [name, path] of Object.entries(repos)) await symlink(path, join(work, "repos", name));
const slowKey = createHash("sha256").update(repos.slow).digest("hex");
const syncDispatched = join(base, "sync-dispatched");
for (const helper of ["make", "project-workspace"]) {
	await writeFile(join(bin, helper), `#!/bin/sh\nprintf dispatched > '${syncDispatched}'\nexit 99\n`, { mode: 0o700 });
}
const stdinHelper = process.env.PANEL_STDIN_HELPER;
const reviewerDispatched = join(base, "reviewer-dispatched");
if (stdinHelper) {
	await writeFile(join(bin, "claude"), `#!/bin/sh\ncat >/dev/null\nprintf fixture > '${reviewerDispatched}'\nprintf 'offline panel fixture review'\n`, { mode: 0o700 });
}
const releaseStateHelper = process.env.RELEASE_STATE_HELPER;
const panelDispatched = join(base, "panel-dispatched");
const panelArtifacts = join(base, "panel-artifacts");
await mkdir(panelArtifacts);
for (const helper of ["review-panel.sh", "openrouter-panel.sh"]) {
	await writeFile(join(bin, helper), `#!/bin/sh\nprintf dispatched > '${panelDispatched}'\nexit 99\n`, { mode: 0o700 });
}
const started = join(base, "slow-started");
const flock = execFileSync("which", ["flock"], { encoding: "utf8" }).trim();
await writeFile(join(bin, "flock"), `#!/bin/sh\ncase "$5" in *${slowKey}.lock) printf ready > '${started}'; sleep 0.5;; esac\nexec '${flock}' "$@"\n`, { mode: 0o700 });

async function until(predicate, label) {
	for (let i = 0; i < 2000; i++) { if (await predicate()) return; await delay(10); }
	throw new Error(`Timed out: ${label}`);
}
async function absent(path) { await assert.rejects(access(path)); }
const stopOffer = (event) => event.options.find((option) => option.startsWith("Stop"));
const waitOffer = (event) => event.options.find((option) => option.startsWith("Wait up to"));
const isOffer = (event) => event.type === "extension_ui_request" && event.method === "select";
class Client {
	pending = new Map(); events = []; sequence = 0; buffer = ""; stderr = "";
	/** Answers contention-wait offers; unknown select dialogs are cancelled. */
	selectAnswer = stopOffer;
	constructor(agent, flags) {
		this.child = spawn("pi", ["--mode", "rpc", "--offline", "--no-skills", "--no-context-files", "--no-approve", "--session", join(agent, "session.jsonl"), "--provider", "lease-fixture", "--model", "fixed", "-e", join(target, "index.ts"), "-e", join(source, "fixtures", "native-write-provider.ts"), ...flags], {
			cwd: work, env: { HOME: handoffHome ?? agent, PATH: `${bin}:${process.env.PATH}`, TERM: "xterm-256color", PI_CODING_AGENT_DIR: agent, XDG_RUNTIME_DIR: runtime, TMPDIR: panelArtifacts, PI_SKIP_VERSION_CHECK: "1", PI_TELEMETRY: "0" }, stdio: ["pipe", "pipe", "pipe"],
		});
		this.closed = new Promise((done) => this.child.once("close", done));
		this.child.stdout.setEncoding("utf8");
		this.child.stdout.on("data", (chunk) => {
			this.buffer += chunk;
			let newline;
			while ((newline = this.buffer.indexOf("\n")) >= 0) {
				const line = this.buffer.slice(0, newline).trim(); this.buffer = this.buffer.slice(newline + 1);
				if (!line) continue;
				const event = JSON.parse(line); this.events.push(event);
				if (event.type === "response") this.pending.get(event.id)?.(event);
				if (isOffer(event)) {
					const value = this.selectAnswer(event);
					this.child.stdin.write(`${JSON.stringify({ type: "extension_ui_response", id: event.id, ...(value === undefined ? { cancelled: true } : { value }) })}\n`);
				}
			}
		});
		this.child.stderr.on("data", (chunk) => { this.stderr = (this.stderr + chunk).slice(-8000); });
		this.child.stdin.on("error", () => {});
	}
	async send(type, args = {}) {
		const id = `request-${++this.sequence}`;
		let timer;
		const result = new Promise((done, fail) => {
			this.pending.set(id, done);
			timer = setTimeout(() => fail(new Error(`${type}: ${this.stderr}`)), 25000);
		});
		this.child.stdin.write(`${JSON.stringify({ id, type, ...args })}\n`);
		try { const response = await result; assert.equal(response.success, true, JSON.stringify(response)); return response.data; }
		finally { clearTimeout(timer); this.pending.delete(id); }
	}
	async turn(label, calls, abort = false) {
		const begin = this.events.length;
		await this.send("prompt", { message: `fixture:${JSON.stringify({ label, calls })}` });
		if (abort) { await until(() => access(started).then(() => true, () => false), "slow acquisition"); await this.send("abort"); }
		await until(() => this.events.slice(begin).some((event) => event.type === "agent_end"), `turn ${label}`);
		const events = this.events.slice(begin);
		assert.equal(events.some((event) => event.type === "extension_error"), false, JSON.stringify(events));
		return events.filter((event) => event.type === "tool_execution_end");
	}
	async notice(command, select) {
		const begin = this.events.length;
		await this.send("prompt", { message: command });
		const notice = this.events.slice(begin).find((event) => event.method === "notify" && select(event.message));
		assert.ok(notice, `Missing ${command}: ${this.stderr}`);
		return JSON.parse(notice.message);
	}
	async roots(expected) {
		const value = await this.notice("/leases", (message) => message.startsWith('{"state":'));
		assert.deepEqual(value.held, [...expected].sort());
	}
	async snapshot() { return this.notice("/fixture-snapshot", (message) => message.startsWith('{"fixtureSnapshot":')); }
	async stop() {
		if (this.child.exitCode !== null || this.child.signalCode !== null) return;
		this.child.kill("SIGTERM"); const force = setTimeout(() => this.child.kill("SIGKILL"), 5000);
		try { await this.closed; } finally { clearTimeout(force); }
	}
}
const clients = [];
const handoffHelper = process.env.HANDOFF_SAVE_HELPER;
const handoffHome = handoffHelper ? await mkdtemp(join(tmpdir(), "pi-handoff-rpc-")) : undefined;
async function launch(name, flags = []) {
	const agent = join(base, name); await mkdir(agent);
	if (stdinHelper) {
		const home = handoffHome ?? agent;
		const scripts = join(home, ".agents/skills/second-opinion/scripts");
		await mkdir(scripts, { recursive: true });
		for (const file of ["review-panel-stdin.py", "review-panel.sh", "openrouter-panel.sh"]) {
			await writeFile(join(scripts, file), await readFile(join(dirname(stdinHelper), file)), { mode: 0o700 });
		}
		await mkdir(join(home, ".agents/second-opinion"), { recursive: true });
		await writeFile(join(home, ".agents/second-opinion/config.json"), JSON.stringify({ version: 1, profiles: {
			fixture: { quorum: 1, routes: [{ id: "claude", kind: "local", agent: "claude", role: "offline fixture" }],
				limits: { maxParallel: 1, maxPromptBytes: 65536, maxOutputTokensPerModel: 2000, defaultTimeoutSeconds: 10 } },
		} }));
	}
	if (releaseStateHelper) {
		const scripts = join(handoffHome ?? agent, ".agents/skills/release-manager/scripts");
		await mkdir(scripts, { recursive: true });
		await writeFile(join(scripts, "release-state"), await readFile(releaseStateHelper), { mode: 0o700 });
	}
	await writeFile(join(agent, "settings.json"), JSON.stringify({ defaultProjectTrust: "never", enableInstallTelemetry: false }));
	const client = new Client(agent, flags); clients.push(client);
	const commands = (await client.send("get_commands")).commands;
	assert.ok(commands.some((command) => command.name === "fixture-snapshot"));
	return client;
}
const write = (path, content = "fixture") => ({ name: "write", arguments: { path, content } });
const parallel = (calls) => ({ name: "multi_tool_use.parallel", arguments: { tool_uses: calls.map((call) => ({ recipient_name: `functions.${call.name}`, parameters: call.arguments })) } });
const handoffRequest = (slug) => ({ name: "save_handoff", arguments: {
	date: "2026-09-23", time: "09:42", slug,
	content: `# Resume: ${slug} — 2026-09-23 09:42\n\n**Where to pick up:** /fixture\n**Jira:** —\n**Beads:** —\n**Deliverable:** —\n**PRs:** —\n**Context:**\n- Fixture.\n**Decisions so far:**\n- Save.\n**Working-copy risks:**\n- None.\n**Open threads:**\n- Resume.\n**Suggested next step:**\n- Verify.\n`,
} });
const receipt = (result) => { assert.equal(result.isError, false, JSON.stringify(result)); return JSON.parse(result.result.content[0].text); };
try {
	if (handoffHome) {
		await mkdir(join(handoffHome, ".agents/skills/wrap-up/scripts"), { recursive: true });
		await writeFile(join(handoffHome, ".agents/skills/wrap-up/scripts/save-handoff.py"), await readFile(handoffHelper));
		// Dotfiles-style Git ownership of ~/.agents must not relocate or block the fixed destination.
		execFileSync("git", ["init", "-q", join(handoffHome, ".agents")]);
	}
	// No startup flag: flags are reapplied on reload, which would replace the saved dynamic selection.
	const first = await launch("first"), peer = await launch("peer", ["--lease-roots", JSON.stringify([repos.web])]);
	await first.roots([]);
	await first.send("prompt", { message: "/implement" });
	await first.roots([work]); await peer.roots([repos.web]);
	const tools = (await first.snapshot()).tools;
	assert.ok(tools.includes("activate_pi_package"));
	assert.ok(tools.includes("save_handoff"));
	if (handoffHome) {
		const conflict = await launch("conflict", ["--implement"]);
		await conflict.roots([]);
		const [left, right] = await Promise.all([
			first.turn("handoff-implement", [handoffRequest("implementation")]),
			conflict.turn("handoff-conflict", [handoffRequest("conflict")]),
		]);
		assert.equal(receipt(left[0]).status, "saved"); assert.equal(receipt(right[0]).status, "saved");
		await first.roots([work]); await conflict.roots([]);
		await conflict.stop();
	}
	let results = await first.turn("activation-rpc-denied", [{ name: "activate_pi_package", arguments: { package: "session-mode", version: "v0.4.0", expectedCommit: "2".repeat(40) } }]);
	assert.equal(results.length, 1); assert.equal(results[0].isError, true);
	const adminMarker = join(base, "admin-marker");
	const adminRequest = { name: "run_admin", arguments: { purpose: "Dynamic refusal", cwd: base, writes: [join(base, "admin")], script: `touch '${adminMarker}'` } };
	assert.ok(tools.includes("run_admin"));
	results = await first.turn("admin-rpc-refused", [adminRequest]);
	assert.equal(results.length, 1);
	assert.equal(receipt(results[0]).status, "refused"); assert.match(receipt(results[0]).reason, /TUI/);
	await absent(adminMarker);
	await first.turn("selection-only", []);
	await first.roots([work]);
	results = await first.turn("native-write", [write("repos/api/new")]);
	assert.equal(results.length, 1); assert.equal(results[0].isError, false);
	assert.equal(await readFile(join(repos.api, "new"), "utf8"), "fixture");
	await first.roots([work, repos.api]);
	assert.deepEqual((await first.snapshot()).tools, tools);
	let offers = first.events.length;
	results = await first.turn("contention", [write("repos/web/blocked")]);
	assert.equal(results[0].isError, true); await absent(join(repos.web, "blocked"));
	assert.match(JSON.stringify(results[0].result), /Stop selected.*No write is pending/);
	const offer = first.events.slice(offers).find(isOffer);
	assert.match(offer.title, /held by another live session/); assert.equal(offer.timeout, 60000);
	await first.roots([work, repos.api]);
	results = await first.turn("atomic-conflict", [parallel([write("repos/other/no"), write("repos/web/no")])]);
	assert.equal(results[0].isError, true);
	await absent(join(repos.other, "no")); await absent(join(repos.web, "no"));
	await first.roots([work, repos.api]);
	first.selectAnswer = waitOffer;
	offers = first.events.length;
	const waiting = first.turn("contention-wait", [write("repos/web/waited")]);
	await until(() => first.events.slice(offers).some(isOffer), "contention wait offer");
	await peer.send("prompt", { message: "/plan" });
	results = await waiting;
	first.selectAnswer = stopOffer;
	assert.equal(results[0].isError, false, JSON.stringify(results));
	assert.equal(await readFile(join(repos.web, "waited"), "utf8"), "fixture");
	await first.roots([work, repos.api, repos.web]);
	results = await peer.turn("admin-plan-blocked", [adminRequest]);
	assert.equal(results[0].isError, true); await absent(adminMarker);
	results = await first.turn("atomic-success", [parallel([write("repos/other/yes"), write("repos/web/yes")])]);
	assert.equal(results[0].isError, false);
	assert.equal(await readFile(join(repos.other, "yes"), "utf8"), "fixture");
	assert.equal(await readFile(join(repos.web, "yes"), "utf8"), "fixture");
	results = await first.turn("sibling-preflights", [write("repos/one/a"), write("repos/two/b")]);
	assert.equal(results.length, 2); assert.ok(results.every((result) => result.isError === false));
	const held = [work, repos.api, repos.web, repos.other, repos.one, repos.two];
	await first.roots(held);
	const saved = (await first.snapshot()).saved.data;
	assert.deepEqual(saved.scope.roots, [...held].sort());
	assert.equal(saved.scope.originCwd, work);
	await first.send("prompt", { message: "/fixture-reload" });
	await first.roots(held);
	results = await first.turn("native-edit", [{ name: "edit", arguments: { path: "repos/api/new", edits: [{ oldText: "fixture", newText: "edited" }] } }]);
	assert.equal(results[0].isError, false);
	assert.equal(await readFile(join(repos.api, "new"), "utf8"), "edited");
	await first.turn("cancel", [write("repos/slow/no")], true);
	await first.roots(held); await absent(join(repos.slow, "no"));
	const snapshot = await first.snapshot(); assert.deepEqual(snapshot.tools, tools);
	await first.send("prompt", { message: "/plan" });
	await first.roots([]);
	const guarded = await first.turn("guarded", [write("repos/slow/guarded")]);
	assert.equal(guarded.length, 1); assert.equal(guarded[0].isError, true);
	await first.roots([]); await absent(join(repos.slow, "guarded"));
	const lazy = await launch("lazy");
	await lazy.roots([]);
	results = await lazy.turn("lazy-write", [write("repos/api/lazy")]);
	assert.equal(results[0].isError, false);
	await lazy.roots([repos.api]);
	assert.equal((await lazy.snapshot()).saved.data.scope.kind, "roots");
	const dirtyRelease = await lazy.turn("lazy-dirty-release", [{ name: "release_scopes", arguments: {} }]);
	assert.equal(dirtyRelease[0].isError, true); assert.match(JSON.stringify(dirtyRelease[0].result), /dirty worktrees/);
	await lazy.roots([repos.api]);
	const released = receipt((await lazy.turn("lazy-release", [{ name: "release_scopes", arguments: { allowDirty: true, reason: "disposable fixture file" } }]))[0]);
	assert.deepEqual(released.released, [repos.api]);
	await lazy.roots([]);
	assert.deepEqual((await lazy.snapshot()).saved.data, { version: 4, mode: "implement", scope: { kind: "lazy", originCwd: work } });
	await lazy.send("prompt", { message: "/fixture-reload" });
	await lazy.roots([]);
	const shell = (command) => ({ name: "bash", arguments: { command } });
	// The fixture base lives under the source checkout's .artifacts, so use a directory with no worktree.
	const outside = await lazy.turn("lazy-shell-outside", [shell("cd / && touch shell-outside")]);
	assert.equal(outside[0].isError, true); assert.match(JSON.stringify(outside[0].result), /no owning Git worktree/);
	await lazy.roots([]); await absent("/shell-outside");
	await peer.send("prompt", { message: `/implement ${repos.api}` });
	await peer.roots([repos.api]);
	const contended = await lazy.turn("lazy-shell-contended", [shell("cd repos/api && touch shell")]);
	assert.equal(contended[0].isError, true); assert.match(JSON.stringify(contended[0].result), /held by another live session/);
	await lazy.roots([]); await absent(join(repos.api, "shell"));
	await peer.send("prompt", { message: "/plan" });
	await peer.roots([]);
	const shellFirst = await lazy.turn("lazy-shell", [shell("cd repos/api && touch shell")]);
	assert.equal(shellFirst[0].isError, false, JSON.stringify(shellFirst));
	await access(join(repos.api, "shell"));
	await lazy.roots([repos.api]);
	assert.deepEqual((await lazy.snapshot()).saved.data.scope.roots, [repos.api]);
	await lazy.stop();
	console.log("Lazy RPC PASS: fresh start holds no lease, first native write takes only its member, dirty release refusal, explicit release to v4 lazy, reload stays lazy, shell mutation outside worktrees refused, shell-first contention stopped, then shell-first acquisition of its cd target.");
	if (handoffHome) {
		const input = handoffRequest("guarded-plan");
		const saved = receipt((await first.turn("handoff-plan", [input]))[0]);
		assert.equal(saved.status, "saved");
		assert.equal(await readFile(saved.path, "utf8"), input.arguments.content);
		assert.equal(receipt((await first.turn("handoff-collision", [input]))[0]).status, "collision");
		const overwritten = await first.turn("handoff-rpc-overwrite", [{ ...input, arguments: { ...input.arguments, overwriteSha256: saved.sha256 } }]);
		assert.equal(overwritten[0].isError, true); assert.match(JSON.stringify(overwritten[0].result), /interactive TUI confirmation/);
		await first.roots([]);
		await first.send("prompt", { message: "/fixture-reload" });
		assert.equal(receipt((await first.turn("handoff-after-reload", [handoffRequest("after-reload")]))[0]).status, "saved");
		await first.roots([]);
		console.log("Handoff RPC PASS: concurrent implementation/conflict saves, guarded-plan save, collision preservation, RPC overwrite denial, reload, no scope expansion; real helper in isolated HOME with Git-owned .agents.");
	} else console.log("Handoff RPC SKIP: set HANDOFF_SAVE_HELPER for cross-repository coverage.");
	const beforePanelArtifacts = await readdir(panelArtifacts);
	for (const [index, command] of [
		"review-panel.sh check --prompt-file repos/api/new",
		"bash review-panel.sh run-local --prompt-file repos/api/new",
		"env -i openrouter-panel.sh run --confirmed --prompt-file repos/api/new",
		"mktemp",
	].entries()) {
		const denied = await first.turn(`panel-denied-${index}`, [{ name: "bash", arguments: { command } }]);
		assert.equal(denied.length, 1); assert.equal(denied[0].isError, true);
		assert.match(JSON.stringify(denied[0].result), index < 3 ? /caller-file second-opinion panels are unsupported/i : /command blocked/i);
	}
	await absent(panelDispatched);
	if (stdinHelper) {
		const request = { version: 1, panel: "fixture", prompt: "Sanitized offline fixture." };
		const panelCall = (extra) => ({ name: "bash", arguments: { command:
			`printf '%s' '${JSON.stringify({ ...request, ...extra }).replaceAll("'", "\\u0027")}' | python3 ~/.agents/skills/second-opinion/scripts/review-panel-stdin.py`,
		} });
		const check = receipt((await first.turn("panel-stdin-check", [panelCall({ action: "check" })]))[0]);
		await absent(reviewerDispatched);
		const { panelSha256, promptSha256 } = check;
		const rows = receipt((await first.turn("panel-stdin-run", [panelCall({ action: "run-local", panelSha256, promptSha256 })]))[0]);
		assert.equal(rows[0].response, "offline panel fixture review");
		assert.equal(await readFile(reviewerDispatched, "utf8"), "fixture");
		const evaluation = receipt((await first.turn("panel-stdin-evaluate", [panelCall({ action: "evaluate", policy: "quorum", check, results: [rows] })]))[0]);
		assert.equal(evaluation.quorumMet, true);
		const malformed = await first.turn("panel-stdin-bad-path", [panelCall({ action: "check", output: "/tmp/not-allowed" })]);
		assert.equal(malformed[0].isError, true);
		assert.deepEqual(await readdir(panelArtifacts), beforePanelArtifacts);
		await first.roots([]);
		console.log("Private panel RPC PASS: actual native Bash dispatch in plan mode, real stdin transport/coordinator with stub reviewer, check/run/evaluate, input rejection, scratch cleanup, no source leases or provider requests.");
	} else console.log("Private panel RPC SKIP: set PANEL_STDIN_HELPER for cross-repository transport coverage.");
	if (releaseStateHelper) {
		await writeFile(join(work, ".gitignore"), ".release-state.json\n");
		const statePath = join(work, ".release-state.json");
		const releaseState = (args) => ({ name: "bash", arguments: { command: `~/.agents/skills/release-manager/scripts/release-state ${args}` } });
		const initial = receipt((await first.turn("release-state-read", [releaseState("read")]))[0]);
		assert.equal(initial.sha256, "missing");
		const manager = receipt((await first.turn("release-state-manager", [releaseState(`update --owner manager --expect missing --patch '{"quietStreak":1,"deferred":{"admin":{"note":"it\\u0027s rm and git push text"}}}'`)]))[0]);
		const maintenance = receipt((await first.turn("release-state-maintenance", [releaseState(`update --owner maintenance --expect ${manager.sha256} --patch '{"restartPending":{"admin":true}}'`)]))[0]);
		const saved = await readFile(statePath, "utf8");
		assert.deepEqual(JSON.parse(saved), { deferred: { admin: { note: "it's rm and git push text" } }, quietStreak: 1, restartPending: { admin: true } });
		assert.equal(maintenance.sha256, createHash("sha256").update(saved).digest("hex"));
		for (const [label, args, reason] of [
			["stale", `update --owner manager --expect ${manager.sha256} --patch '{"quietStreak":2}'`, /\\"status\\": \\"conflict\\"/],
			["foreign-key", `update --owner manager --expect ${maintenance.sha256} --patch '{"configApply":{}}'`, /manager may not patch: configApply/],
		]) {
			const refused = await first.turn(`release-state-${label}`, [releaseState(args)]);
			assert.equal(refused[0].isError, true);
			assert.match(JSON.stringify(refused[0].result), reason);
		}
		const exact = `update --owner manager --expect ${maintenance.sha256} --patch '{"quietStreak":3}'`;
		for (const [index, command] of [
			`env ~/.agents/skills/release-manager/scripts/release-state ${exact}`,
			`~/.agents/skills/release-manager/scripts/release-state ${exact}; touch repos/api/release-shell`,
		].entries()) {
			const denied = await first.turn(`release-state-denied-${index}`, [{ name: "bash", arguments: { command } }]);
			assert.equal(denied[0].isError, true);
			assert.match(JSON.stringify(denied[0].result), /release-state updates are eligible only/);
		}
		assert.equal(await readFile(statePath, "utf8"), saved);
		await absent(join(repos.api, "release-shell"));
		await first.roots([]);
		console.log("Release-state RPC PASS: actual native Bash in plan mode, real helper read plus manager and maintenance updates on an ignored fixture state file, helper conflict/owner refusals, non-exact shapes refused before dispatch, no source leases.");
	} else console.log("Release-state RPC SKIP: set RELEASE_STATE_HELPER for cross-repository bookkeeping coverage.");
	for (const [index, [command, reason]] of [
		["make beads-sync", /needs a native TUI confirmation; it is unavailable in RPC/],
		["project-workspace beads-sync --workspace .", /Run exactly `make beads-sync`/],
	].entries()) {
		const denied = await first.turn(`sync-denied-${index}`, [{ name: "bash", arguments: { command } }]);
		assert.equal(denied.length, 1); assert.equal(denied[0].isError, true);
		assert.match(JSON.stringify(denied[0].result), reason);
	}
	await absent(syncDispatched);
	assert.deepEqual(await readdir(panelArtifacts), beforePanelArtifacts);
	await first.roots([]);
	assert.equal((await first.snapshot()).saved.data.mode, "plan");
	const directPolicy = await first.turn("direct-packet", [{ name: "bash", arguments: { command: "printf '%s' 'sanitized direct peer packet'" } }]);
	assert.equal(directPolicy[0].isError, false);
	for (const client of clients) {
		assert.doesNotMatch(client.stderr, /Failed to load extension|Network is forbidden/);
		assert.equal(client.events.some((event) => event.type === "extension_error"), false);
		await client.stop();
	}
	const entries = (await readFile(join(base, "first", "session.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line));
	const calls = entries.flatMap((entry) => entry.type === "message" && entry.message.role === "assistant" ? entry.message.content.filter((part) => part.type === "toolCall") : []);
	const resultsInSession = entries.filter((entry) => entry.type === "message" && entry.message.role === "toolResult");
	assert.ok(calls.length >= 9);
	for (const call of calls) assert.equal(resultsInSession.filter((entry) => entry.message.toolCallId === call.id).length, 1, `Unpaired ${call.id}`);
	const locks = JSON.parse(execFileSync("lslocks", ["--json", "--output", "PATH"], { encoding: "utf8" }));
	assert.equal((locks.locks ?? []).some((row) => row.path?.startsWith(runtime)), false);
	console.log("Dynamic RPC PASS: real Pi native write/edit, atomic wrapper, sibling preflights, contention with a declined and an accepted attended wait, cancellation, v2 in-turn persistence and reload, paired tool results, unchanged active tools, selection-only no-op, guarded rejection, RPC package-activation denial, run_admin RPC refusal and plan block, caller-file panel and workspace-sync pre-dispatch refusal, optional private stdin panel coverage reported above, clean shutdown. Scripted fixture only; no external model requests or real CLI/auth/billing proof.");
} finally {
	for (const client of clients) await client.stop();
	await rm(base, { recursive: true, force: true });
	if (handoffHome) await rm(handoffHome, { recursive: true, force: true });
}
