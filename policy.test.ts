import assert from "node:assert/strict";
import test from "node:test";
import { homedir } from "node:os";
import { guardedToolBlockReason, implementPushCheck, isObviousMutation, lazyShellTargets, workspaceSyncCheck } from "./policy.ts";

test("guarded Bash recognizes standalone database help without exempting larger commands", () => {
	for (const command of ["bd dolt push --help", "bd migrate -h", "dolt sql --help", "dolt fetch --help"]) assert.equal(isObviousMutation(command), false, command);
	for (const command of ["bd dolt push --help; bd dolt push", "dolt fetch origin --help", "bd migrate --help && make push"]) assert.equal(isObviousMutation(command), true, command);
});

test("blocks direct writes while leaving reads available", () => {
	assert.match(guardedToolBlockReason("edit") ?? "", /guarded session/i);
	assert.match(guardedToolBlockReason("write") ?? "", /guarded session/i);
	assert.match(guardedToolBlockReason("powershell") ?? "", /guarded session/i);
	assert.match(guardedToolBlockReason("activate_pi_package") ?? "", /guarded session/i);
	assert.equal(guardedToolBlockReason("read"), undefined);
	assert.equal(guardedToolBlockReason("jira_issue"), undefined);
});

test("permits read-only subagent management and cancellation", () => {
	for (const action of [
		"list",
		"get",
		"models",
		"children.list",
		"guide",
		"validate",
		"status",
		"debug.run",
		"doctor",
		"interrupt",
		"stop",
		"dismiss",
	]) {
		assert.equal(guardedToolBlockReason("subagent", { action }), undefined, action);
	}
});

test("permits only verified direct read-only subagents", () => {
	const options = { readOnlySubagents: new Set(["reviewer", "claude-code"]) };
	assert.equal(guardedToolBlockReason("subagent", { agent: "reviewer", task: "Review" }, options), undefined);
	assert.equal(guardedToolBlockReason("subagent", { agent: "claude-code", task: "Challenge" }, options), undefined);
	assert.match(guardedToolBlockReason("subagent", { agent: "worker", task: "Review" }, options) ?? "", /not verified read-only/i);
	assert.match(guardedToolBlockReason("subagent", { agent: "reviewer", gate: "git status" }, options) ?? "", /host gate/i);
	assert.match(guardedToolBlockReason("subagent", { agent: "reviewer", output: "report.md" }, options) ?? "", /output path/i);
	assert.match(guardedToolBlockReason("subagent", { agent: "reviewer", worktree: true }, options) ?? "", /worktree/i);
	assert.match(guardedToolBlockReason("subagent", { agent: "reviewer", share: true }, options) ?? "", /remote sharing/i);
	assert.match(guardedToolBlockReason("subagent", { agent: "reviewer", cwd: "../other" }, options) ?? "", /cwd/i);
	assert.match(guardedToolBlockReason("subagent", { agent: "reviewer", agentScope: "user" }, options) ?? "", /agent scope/i);
});

test("checks authority-bearing launch options inside options as well as at the top level", () => {
	const options = { readOnlySubagents: new Set(["reviewer"]) };
	const launch = { agent: "reviewer", task: "Review" };
	assert.equal(guardedToolBlockReason("subagent", { ...launch, async: true, model: "provider/model", label: "Review docs", options: { context: "fresh", timeoutMs: 60_000 } }, options), undefined);
	for (const [extra, pattern] of [
		[{ options: { agentScope: "project" } }, /agent scope/i],
		[{ options: { share: true } }, /remote sharing/i],
		[{ options: { gate: "npm test" } }, /host gate/i],
		[{ options: { acceptance: { level: "verified" } } }, /host gate/i],
		[{ options: { sessionDir: "/tmp/x" } }, /output path/i],
		[{ options: { outputMode: "file-only" } }, /output path/i],
		[{ options: { machine: "remote" } }, /option 'machine'/i],
		[{ options: { agent: "worker" } }, /option 'agent'/i],
		[{ options: "invalid" }, /malformed/i],
		[{ isolation: "worktree" }, /worktree/i],
		[{ extensionBindings: {} }, /option 'extensionBindings'/i],
	] as const) {
		assert.match(guardedToolBlockReason("subagent", { ...launch, ...extra }, options) ?? "", pattern, JSON.stringify(extra));
	}
});

test("permits only explicit non-priority and no-gate values for guarded launches", () => {
	const policy = { readOnlySubagents: new Set(["reviewer"]) };
	const child = { agent: "reviewer", task: "Review docs" };
	const batch = { workflow: "parallel", args: { tasks: [child, child] } };
	const acceptance = { level: "none", reason: "Read-only prose review" };
	for (const launch of [child, batch]) {
		for (const wrap of [(fields: object) => fields, (fields: object) => ({ options: fields })]) {
			assert.equal(guardedToolBlockReason("subagent", { ...launch, ...wrap({ fast: false, acceptance }) }, policy), undefined);
			for (const fast of [true, "false", null]) {
				assert.match(guardedToolBlockReason("subagent", { ...launch, ...wrap({ fast }) }, policy) ?? "", /fast/i);
			}
			for (const value of [false, "none", { level: "none" }, { ...acceptance, reason: " " }, { ...acceptance, verify: [] }, { ...acceptance, review: {} }, { ...acceptance, level: "verified" }]) {
				assert.match(guardedToolBlockReason("subagent", { ...launch, ...wrap({ acceptance: value }) }, policy) ?? "", /host gate/i);
			}
		}
	}
	assert.match(guardedToolBlockReason("subagent", { ...batch, args: { tasks: [child, { ...child, fast: false }] } }, policy) ?? "", /Parallel child 2:.*fast/);
	assert.match(guardedToolBlockReason("subagent", { ...child, fast: false, options: { fast: true } }, policy) ?? "", /fast/i);
	assert.match(guardedToolBlockReason("subagent", { ...child, agent: "scout", options: { fast: false, acceptance } }, policy) ?? "", /not verified read-only/i);
});

test("permits a parallel batch only when every child is verified read-only", () => {
	const options = { readOnlySubagents: new Set(["reviewer", "claude-code"]) };
	const batch = (...tasks: unknown[]) => ({ workflow: "parallel", args: { tasks } });
	const child = (agent: string) => ({ agent, task: `Inspect with ${agent}`, label: "Inspect docs" });
	assert.equal(guardedToolBlockReason("subagent", batch(child("reviewer"), { ...child("claude-code"), model: "provider/model" }), options), undefined);
	assert.equal(guardedToolBlockReason("subagent", { ...batch(child("reviewer")), async: true, options: { context: "fresh" } }, options), undefined);

	const mixed = guardedToolBlockReason("subagent", batch(child("reviewer"), child("worker")), options) ?? "";
	assert.match(mixed, /Parallel child 2: Agent 'worker' is not verified read-only/);
	assert.match(mixed, /Verified here: claude-code, reviewer\./);
	assert.match(mixed, /\/implement/);
	for (const [input, pattern] of [
		[batch(child("reviewer"), { task: "No agent" }), /Parallel child 2: Agent 'unknown'/],
		[batch({ ...child("reviewer"), cwd: "../other" }), /Parallel child 1: Alternate cwd/],
		[batch({ ...child("reviewer"), output: "x.md" }), /Parallel child 1: Explicit output/],
		[batch("reviewer"), /Parallel child 1: malformed/],
		[batch(), /non-empty tasks/],
		[{ workflow: "parallel", args: { tasks: [child("reviewer")], concurrency: 2 } }, /only a non-empty tasks/],
		[{ ...batch(child("reviewer")), agent: "reviewer" }, /cannot be combined/],
		[{ ...batch(child("reviewer")), options: { share: true } }, /remote sharing/i],
	] as const) {
		assert.match(guardedToolBlockReason("subagent", input, options) ?? "", pattern, JSON.stringify(input));
	}
	for (const workflow of [true, "./lane.js", "review", "run-ci"]) {
		assert.match(guardedToolBlockReason("subagent", { workflow, args: { task: "Review" } }, options) ?? "", /Only the named 'parallel' workflow/, String(workflow));
	}
});

test("permits read-only supervisor inspection but blocks messages to children", () => {
	assert.equal(guardedToolBlockReason("subagent_supervisor", { action: "status" }), undefined);
	assert.match(guardedToolBlockReason("subagent_supervisor", { action: "reply", to: "worker", message: "continue" }) ?? "", /guarded session/i);
});

test("blocks writable subagent controls and dynamic workflows", () => {
	for (const input of [
		{ action: "create", agent: "reviewer" },
		{ action: "resume", id: "run-1", message: "continue" },
		{ action: "steer", id: "run-1", message: "edit it" },
		{ workflowScript: "return runs.run('review', { agent: 'reviewer', task: 'Review' })" },
		{ workflowScriptPath: "review.js" },
	]) {
		assert.match(guardedToolBlockReason("subagent", input, { readOnlySubagents: new Set(["reviewer"]) }) ?? "", /guarded session/i);
	}
});

test("permits parallel composites only when every nested call is safe", () => {
	const options = { readOnlySubagents: new Set(["reviewer"]) };
	const safe = {
		tool_uses: [
			{ recipient_name: "functions.read", parameters: { path: "README.md" } },
			{ recipient_name: "functions.web_search", parameters: { query: "Pi extensions" } },
			{ recipient_name: "functions.subagent", parameters: { action: "status", id: "run-1" } },
		],
	};
	assert.equal(guardedToolBlockReason("multi_tool_use.parallel", safe, options), undefined);

	const blocked = {
		tool_uses: [
			...safe.tool_uses,
			{ recipient_name: "functions.subagent", parameters: { agent: "worker", task: "Review" } },
		],
	};
	assert.match(guardedToolBlockReason("multi_tool_use.parallel", blocked, options) ?? "", /nested call 4/i);
	assert.match(guardedToolBlockReason("multi_tool_use.parallel", { tool_uses: "invalid" }, options) ?? "", /malformed/i);
	assert.match(
		guardedToolBlockReason("multi_tool_use.parallel", { tool_uses: [{ recipient_name: "functions.unknown_writer", parameters: {} }] }, options) ?? "",
		/unknown nested tool/i,
	);
});


test("file-only policy permits prevalidated native writes but retains guarded nested mutations", () => {
	const write = { recipient_name: "functions.write", parameters: { path: "/config", content: "value" } };
	assert.equal(guardedToolBlockReason("write", write.parameters, { allowNativeWrites: true }), undefined);
	assert.equal(guardedToolBlockReason("multi_tool_use.parallel", { tool_uses: [write] }, { allowNativeWrites: true }), undefined);
	assert.ok(guardedToolBlockReason("multi_tool_use.parallel", {
		tool_uses: [write, { recipient_name: "functions.bash", parameters: { command: "touch /tmp/outside" } }],
	}, { allowNativeWrites: true }));
});

test("fails closed at the parallel nesting limit", () => {
	let nested: unknown = { recipient_name: "functions.read", parameters: { path: "README.md" } };
	for (let depth = 0; depth < 5; depth += 1) nested = { recipient_name: "multi_tool_use.parallel", parameters: { tool_uses: [nested] } };
	assert.match(
		guardedToolBlockReason("multi_tool_use.parallel", { tool_uses: [nested] }) ?? "",
		/excessively nested/i,
	);
});

test("blocks obvious file, package, Git, and remote Beads mutations", () => {
	for (const command of [
		"rm -f result.txt",
		"printf done > result.txt",
		"cat input >> result.txt",
		"npm install lodash",
		"cargo add serde",
		"sed -i 's/old/new/' file.ts",
		"perl -pi -e 's/old/new/' file.ts",
		"git commit -m done",
		"git switch main",
		"git remote set-url origin elsewhere",
		"git --git-dir=.git --work-tree=. add file.ts",
		"git --git-dir='.git' --work-tree '.' add file.ts",
		"git --no-optional-locks commit -m done",
		"bash -c 'printf owned > tracked.txt'",
		"sh -c \"git commit -m nope\"",
		"bash -lc 'rm -f tracked.txt'",
		"env bash -c 'npm install lodash'",
		"bash --rcfile /tmp/empty -c 'rm -f tracked.txt'",
		"exec 3<>tracked.txt",
		"bd delete ai-tools-1",
		"bd dolt push",
		"bd -C \"/a b\" --json dolt push --remote origin",
		"bd --db=/x dolt pull",
		"bd dolt fetch",
	]) {
		assert.equal(isObviousMutation(command), true, command);
	}
});

test("permits reads and ordinary local Beads triage", () => {
	for (const command of [
		"git status --short",
		"git diff --check",
		"rg session-mode pi",
		"bd -C /tmp/repo show ai-tools-1 --json --readonly",
		"bd -C /tmp/repo create 'Clarify guard' --type task",
		"bd -C /tmp/repo update ai-tools-1 --append-notes note",
		"bd -C /tmp/repo close ai-tools-1",
	]) {
		assert.equal(isObviousMutation(command), false, command);
	}
});

test("permits cross-store local triage with mutation words in quoted prose", () => {
	for (const command of [
		"bd -C /abs/other-store comments add fixture-1 'rm file; git push > out && npm install; delete purge migrate cleanup'",
		"bd -C /abs/other-store create 'Clarify delete and purge' --type task",
		'bd -C /abs/other-store update fixture-1 --append-notes "git commit | tee file; cleanup"',
		"bd -C /abs/other-store close fixture-1 --reason 'Document bash -c commands and source writes'",
	]) {
		assert.equal(guardedToolBlockReason("bash", { command }), undefined, command);
	}
});

test("local triage does not exempt chained or shell-wrapped source and destructive commands", () => {
	for (const command of [
		"bd -C /abs/other-store comments add fixture-1 'note' && git -C /abs/other-store commit -m no",
		"bd -C /abs/other-store update fixture-1 --append-notes 'note'; rm -f tracked.txt",
		"bd -C /abs/other-store close fixture-1; bd -C /abs/other-store delete fixture-2",
		"bd -C /abs/other-store comments add fixture-1 'note' > tracked.txt",
		"bash -c 'bd -C /abs/other-store comments add fixture-1 note && npm install lodash'",
		'sh -lc "bd -C /abs/other-store update fixture-1 --append-notes note; bd purge"',
	]) {
		assert.match(guardedToolBlockReason("bash", { command }) ?? "", /blocked/, command);
	}
});

test("a Beads store path named like a tool is an operand, not a command", () => {
	for (const command of [
		"bd -C /abs/Cargo update fixture-1 --status open --notes \"Returned to queue\" --json",
		"bd --sandbox -C /abs/cargo update fixture-1 --status=open --append-notes note",
		"bd --directory=/abs/npm update fixture-1 --status open",
		"bd -C /abs/cleanup update fixture-1 --status open",
		"bd -C /abs/cargo update fixture-1 --status open && bd -C /abs/cargo update fixture-2 --status open",
	]) {
		assert.equal(guardedToolBlockReason("bash", { command }), undefined, command);
	}
	for (const command of [
		"cargo update",
		"bd -C /abs/cargo update fixture-1 --status open; cargo update",
		"bd -C /abs/cargo update fixture-1 --status open > tracked.txt",
		"bd -C /abs/cargo delete fixture-1",
		"bd -C /abs/cargo dolt push",
		'bd -C "/abs/store" delete fixture-1',
		"bd -C '/abs/store' purge",
		"bd -C $(rm -rf x) update fixture-1",
		"bd -C {/abs/store,delete} fixture-1",
		"bd -C /abs/store\"\" delete fixture-1",
	]) {
		assert.match(guardedToolBlockReason("bash", { command }) ?? "", /blocked/, command);
	}
});

test("guarded workspace synchronization blocks mutations but permits previews and prose", () => {
	for (const command of [
		"make beads-sync", "gmake -C /workspace beads-sync", "make 'beads-sync'",
		"project-workspace beads-sync --workspace /workspace",
		"env -C /workspace make beads-sync", "command make beads-sync", "exec project-workspace beads-sync",
		"bash -lc 'cd /workspace && make beads-sync'", "make beads-sync-check; make beads-sync",
		"project-workspace beads-sync; echo --dry-run",
	]) assert.match(guardedToolBlockReason("bash", { command }) ?? "", /blocked/, command);
	for (const command of [
		"make beads-sync-check", "project-workspace beads-sync --workspace /workspace --dry-run",
		"echo 'make beads-sync'", "bd -C /store comments add fixture-1 'make beads-sync'",
	]) assert.equal(guardedToolBlockReason("bash", { command }), undefined, command);
});

test("only the exact standalone make beads-sync is offered a native confirmation", () => {
	for (const command of ["make beads-sync", "  make beads-sync\n"]) {
		assert.deepEqual(workspaceSyncCheck("bash", { command }), { kind: "confirm", command: "make beads-sync" }, command);
	}
	for (const command of [
		"make beads-sync; echo x", "make beads-sync && echo done", "gmake beads-sync", "make -C /workspace beads-sync",
		"make beads-sync REMOTE=other", "make 'beads-sync'", "env -C /workspace make beads-sync", "command make beads-sync",
		"bash -lc 'make beads-sync'", "project-workspace beads-sync --workspace .", "make beads-sync-check; make beads-sync",
	]) {
		const check = workspaceSyncCheck("bash", { command });
		assert.equal(check?.kind, "block", command);
		assert.match(check && "reason" in check ? check.reason : "", /exactly `make beads-sync`/, command);
	}
	const parallel = workspaceSyncCheck("multi_tool_use.parallel", { tool_uses: [{ recipient_name: "functions.bash", parameters: { command: "make beads-sync" } }] });
	assert.equal(parallel?.kind, "block");
	for (const command of ["make beads-sync-check", "project-workspace beads-sync --workspace . --dry-run", "echo 'make beads-sync'", "make sync", "git status"]) {
		assert.equal(workspaceSyncCheck("bash", { command }), undefined, command);
	}
	assert.equal(workspaceSyncCheck("read", { path: "Makefile" }), undefined);
});

test("guarded sessions treat make push recipes as remote Git mutations", () => {
	for (const command of [
		"make git-push account", "gmake -C /letterbox git-push web", "make push", "make release_push",
		"env -C /letterbox make git-push", "bash -lc 'cd /letterbox && make git-push apikey'", "make test && make push:prod",
	]) assert.match(guardedToolBlockReason("bash", { command }) ?? "", /publish_commit/, command);
	for (const command of ["make test", "make pushover", "echo 'make git-push'", "bd -C /store comments add fixture-1 'make git-push'"]) {
		assert.equal(guardedToolBlockReason("bash", { command }), undefined, command);
	}
});

test("raw Beads remote and destructive commands remain guarded", () => {
	for (const command of [
		"bash -c 'bd -C /abs/other-store dolt fetch'",
		"bd -C /abs/other-store dolt remote add origin file:///tmp/other",
		"bd -C /abs/other-store dolt push --force",
		"bd -C /store federation status --peer origin --readonly",
		"bd --profile federation status --peer origin",
		"bd --json -C '/a b' federation sync --peer origin",
		"bd vc merge 'remote/main'",
		"bd sql \"CALL DOLT_PUSH('--force','origin','main')\"",
		"dolt --data-dir '/a b' push --force origin main",
		"dolt sql -q \"CALL DOLT_FETCH('origin')\"",
		"bash -lc 'bd federation status --peer origin'",
	]) assert.match(guardedToolBlockReason("bash", { command }) ?? "", /blocked/, command);
});

test("mutation diagnostics separate source authority from destructive and remote approval", () => {
	const reason = guardedToolBlockReason("bash", { command: "bd delete fixture-1" }) ?? "";
	assert.match(reason, /\/implement alone does not authorize destructive or remote actions/);
	assert.match(reason, /Local Beads triage needs no source lease/);
	assert.doesNotMatch(reason, /Use \/implement first/);
});

test("does not mistake comparison operators, quoted prose, or read-only shell payloads for mutations", () => {
	for (const command of [
		"test 3 -gt 2",
		"printf '%s\\n' 'render width > 80'",
		"printf '%s\\n' 'bash -c \"rm file\"'",
		"printf '%s\\n' 'git --git-dir=.git add file.ts'",
		"rg 'value >> 2' docs",
		"bash -c 'git status --short'",
		"bash --rcfile /tmp/empty -c 'git status --short'",
	]) {
		assert.equal(isObviousMutation(command), false, command);
	}
});

test("permits exact discard and file-descriptor redirects in read-only diagnostics", () => {
	for (const command of [
		"git worktree list --porcelain 2>/dev/null",
		"bd -C /tmp/repo show ai-tools-1 2> /dev/null",
		"find /tmp -type f 2>/dev/null | sort",
		"ls -ld /run/user/1000/pi-session-guard-1000/*.lock 2>/dev/null",
		"2>/dev/null rg session-mode pi",
		"command -v lslocks >/dev/null && lslocks",
		"printf done 1>/dev/null",
		"printf done &>/dev/null",
		"printf done 2>>/dev/null",
		"printf done 3>/dev/null",
		"printf done >/dev/null 2>&1",
		"printf done 2>&1",
	]) {
		assert.equal(isObviousMutation(command), false, command);
	}
});

test("continues to block real and dynamic redirect targets", () => {
	for (const command of [
		"printf done 2>/dev/null.bak",
		"printf done 2>/dev/null$TARGET",
		"printf done 2>/dev/null~",
		"printf done 2>/tmp/errors.log",
		"printf done &>output.log",
		"printf done 2>&$TARGET",
		"cat input 2>/dev/null > output.txt",
	]) {
		assert.equal(isObviousMutation(command), true, command);
	}
});

test("fails closed when shell payload inspection exceeds its nesting limit", () => {
	let command = "git status --short";
	for (let depth = 0; depth < 5; depth += 1) command = `bash -c ${JSON.stringify(command)}`;
	assert.equal(isObviousMutation(command), true);
});

test("leaves unknown commands outside the bounded policy", () => {
	assert.equal(isObviousMutation("custom-generator --apply"), false);
});

test("implement-mode push check asks to confirm recognizable raw git pushes and flags risky forms", () => {
	const bash = (command: string) => implementPushCheck("bash", { command });
	for (const command of [
		"git push",
		"git push -u origin feat/x",
		"git -C /repo -c push.default=simple push origin main",
		"cd repo && git push",
		"env GIT_SSH_COMMAND=ssh git push",
		"bash -c 'git push origin main'",
		'git "push"',
	]) assert.deepEqual(bash(command), { kind: "confirm", command, risky: [] }, command);
	for (const [command, risky] of [
		["git push -f", ["force"]],
		["git push --force-with-lease origin feat/x", ["force"]],
		["git push origin +main", ["force"]],
		["git push origin :old", ["delete"]],
		["git push --delete origin old", ["delete"]],
		["git push --mirror backup", ["mirror"]],
		["git push --tags", ["tags"]],
	] as const) assert.deepEqual(bash(command), { kind: "confirm", command, risky }, command);
	for (const command of [
		"git status",
		"git log --grep push",
		"git -c push.default=simple status",
		"echo git push",
		"bd comments add fixture-1 'git push'",
	]) assert.equal(bash(command), undefined, command);
	assert.equal(implementPushCheck("read", { path: "git push" }), undefined);
});

test("lazy shell mutations target their literal cd, pushd and git -C directories, otherwise cwd", () => {
	const targets = (command: string) => lazyShellTargets("bash", { command }, "/w");
	for (const [command, expected] of [
		["touch x", ["/w"]],
		["npm install left-pad", ["/w"]],
		["cd api && touch x", ["/w/api"]],
		["cd /abs/repo && git commit -m x", ["/abs/repo"]],
		["cd api && cd sub && touch x", ["/w/api", "/w/api/sub"]],
		["cd -P api; touch x", ["/w/api"]],
		["pushd api; touch x", ["/w/api"]],
		["git -C web add .", ["/w/web"]],
		["cd api && git -C ../web commit -m x", ["/w/api", "/w/web"]],
		["bash -c 'cd api && touch x'", ["/w/api"]],
		['cd "$DIR" && touch x', ["/w"]],
		["cd $(pwd)/api && touch x", ["/w"]],
		["cd - && touch x", ["/w"]],
		["cd && touch x", [homedir()]],
		["cd ~/repo && touch x", [`${homedir()}/repo`]],
	] as const) assert.deepEqual(targets(command), expected, command);
});

test("lazy shell acquisition never applies to unblocked commands or dedicated refusals", () => {
	for (const command of [
		"git status",
		"cd api && ls",
		"bd comments add fixture-1 'rm file > out'",
		"make push",
		"git push && make push",
		"make beads-sync",
		"project-workspace beads-sync --workspace .",
		"~/.agents/skills/second-opinion/scripts/review-panel.sh check --panel focused",
		"env ~/.agents/skills/release-manager/scripts/release-state update --owner manager --expect missing --patch '{}'",
	]) assert.equal(lazyShellTargets("bash", { command }, "/w"), undefined, command);
	assert.equal(lazyShellTargets("multi_tool_use.parallel", { tool_uses: [{ recipient_name: "functions.bash", parameters: { command: "touch x" } }] }, "/w"), undefined);
	assert.equal(lazyShellTargets("bash", { command: 7 }, "/w"), undefined);
});

test("implement-mode push check blocks make push recipes and pushes inside parallel wrappers", () => {
	for (const command of ["make push", "make -C repo release-push", "git push && make push"]) {
		const check = implementPushCheck("bash", { command });
		assert.equal(check?.kind, "block", command);
		assert.match(check?.kind === "block" ? check.reason : "", /publish_commit/);
	}
	const parallel = (command: string) => implementPushCheck("multi_tool_use.parallel", {
		tool_uses: [{ recipient_name: "functions.read", parameters: { path: "a" } }, { recipient_name: "functions.bash", parameters: { command } }],
	});
	const nested = parallel("git push origin main");
	assert.equal(nested?.kind, "block");
	assert.match(nested?.kind === "block" ? nested.reason : "", /own Bash call/);
	assert.equal(parallel("git status"), undefined);
	const deep = { tool_uses: [{ recipient_name: "multi_tool_use.parallel", parameters: { tool_uses: [{ recipient_name: "functions.bash", parameters: { command: "git push" } }] } }] };
	assert.equal(implementPushCheck("multi_tool_use.parallel", deep)?.kind, "block");
});
