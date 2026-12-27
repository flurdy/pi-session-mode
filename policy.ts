import { homedir } from "node:os";
import { normalizeToolPath } from "./path.ts";

const GUARDED_TOOL_REASONS = new Map<string, string>([
	["edit", "Guarded session: direct file edits are disabled. Switch to /implement after acquiring the worktree lease."],
	["write", "Guarded session: direct file writes are disabled. Switch to /implement after acquiring the worktree lease."],
	["powershell", "Guarded session: PowerShell commands are disabled. Switch to /implement after acquiring the worktree lease."],
	["activate_pi_package", "Guarded session: Pi package activation requires live implement mode with a held worktree lease."],
	["run_admin", "Guarded session: run_admin needs a writable session. Ask the user for /lazy or /implement while idle; never switch modes yourself."],
	["apply_plan", "Guarded session: apply_plan needs a writable session. Ask the user for /lazy or /implement while idle; never switch modes yourself."],
]);

const READ_ONLY_SUBAGENT_ACTIONS = new Set([
	"list",
	"get",
	"models",
	"children.list",
	"guide",
	"validate",
	"mission.list",
	"mission.show",
	"lane.status",
	"refine.show",
	"inspector.status",
	"project.status",
	"status",
	"debug.run",
	"doctor",
	"watchdog.status",
	"watchdog.check",
	"watchdog.recommend-model",
	"schedule.list",
	"schedule.show",
	"schedule.history",
	"interrupt",
	"stop",
	"dismiss",
]);

const READ_ONLY_SUPERVISOR_ACTIONS = new Set(["list", "pending", "status"]);
const GUARDED_MUTATION_REASON = "Guarded session: obvious source, Git, package, system, or raw destructive/remote Beads command blocked. Source/Git/package/system changes need /implement scopes; /implement alone does not authorize destructive or remote actions. Local Beads triage needs no source lease; pass prose as literal quoted arguments. Workspace Beads synchronization runs exactly `make beads-sync` as its own Bash call, after its native confirmation.";
const WORKSPACE_SYNC_COMMAND = "make beads-sync";
const WORKSPACE_SYNC_REASON = "Guarded session: workspace Beads synchronization needs its own native confirmation. Run exactly `make beads-sync` as a single Bash call from the workspace root, without chaining, wrappers, options or variables; other forms stay blocked. Nothing ran.";
const MAKE_PUSH_REASON = "Guarded session: make push recipes are remote Git mutations that publish whatever tip exists at run time. Publish one exact, freshly confirmed commit with publish_commit instead; do not request /implement for publication or use Bash/make push fallbacks.";
const SUBAGENT_BLOCK_REASON = "Guarded session: this subagent operation may launch or control a writer in the current worktree. Use a verified read-only agent or switch to /implement.";

export interface GuardedToolPolicyOptions {
	readOnlySubagents?: ReadonlySet<string>;
	allowNativeWrites?: boolean;
	/** Writable lazy and file-only sessions may call run_admin and apply_plan; each applies its own confirmation and refusals. */
	allowAdminRuns?: boolean;
}

const FILE_MUTATION = /\b(?:rm|rmdir|mv|cp|mkdir|mktemp|touch|chmod|chown|chgrp|ln|tee|truncate|dd|shred|patch|rsync)\b/i;
const PANEL_SCRIPTS = new Set(["review-panel.sh", "openrouter-panel.sh", "review-panel-stdin.py"]);
const PANEL_BLOCK_REASON = "Guarded session: caller-file second-opinion panels are unsupported. Use the installed review-panel-stdin.py helper through its documented literal JSON pipe; it owns private scratch files without source leases. Panel selection and billing consent remain separate.";
// One fixed shell shape, not a general shell-path or /tmp-write exception.
const PRIVATE_PANEL_PIPE = /^printf '%s' '[^'\x00]*' \| python3 ~\/\.agents\/skills\/second-opinion\/scripts\/review-panel-stdin\.py$/;
// One fixed helper shape; the helper owns target, owner-key, hash and state validation.
const RELEASE_STATE_UPDATE = /^~\/\.agents\/skills\/release-manager\/scripts\/release-state update --owner (?:manager|maintenance) --expect (?:[0-9a-f]{64}|missing) --patch '[^'\x00-\x1f\x7f]*'$/;
const RELEASE_STATE_REASON = "Guarded session: release-state updates are eligible only as the exact documented command `~/.agents/skills/release-manager/scripts/release-state update --owner <manager|maintenance> --expect <sha256|missing> --patch '<literal JSON>'`. Encode apostrophes in JSON values as \\u0027; no environment prefixes, interpreters, alternate paths, option forms, extra arguments, chains or redirects. Release bookkeeping needs no source lease or /implement.";
const IN_PLACE_MUTATION = /\b(?:sed\s+(?:-[A-Za-z]*i[A-Za-z]*\b|--in-place\b)|perl\s+-[A-Za-z]*p?i[A-Za-z]*\b|tar\s+[^\n;&|]*-[A-Za-z]*x|unzip\b|vim?\b|nano\b|emacs\b|subl\b|code\s+[^\n;&|]*--wait\b)/i;
const PACKAGE_MUTATION =
	/\b(?:npm\s+(?:install|uninstall|update|ci|link|publish)|yarn\s+(?:add|remove|install|publish)|pnpm\s+(?:add|remove|install|update|publish)|pipx?\s+(?:install|uninstall)|cargo\s+(?:add|remove|install|uninstall|update|publish)|go\s+(?:get|install)|go\s+mod\s+(?:download|edit|init|tidy|vendor)|bundle\s+(?:install|update)|gem\s+(?:install|uninstall|update)|composer\s+(?:install|update|require|remove)|apt(?:-get)?\s+(?:install|remove|purge|update|upgrade)|brew\s+(?:install|uninstall|upgrade))\b/i;
const GIT_GLOBAL_OPTION = /(?:-[A-Za-z]\s+\S+|--(?:git-dir|work-tree|namespace|super-prefix|config-env)\s+\S+|--[A-Za-z][\w-]*(?:=\S+)?)/;
const GIT_MUTATION = new RegExp(
	`\\bgit(?:\\s+${GIT_GLOBAL_OPTION.source})*\\s+(?:add|am|apply|bisect|branch\\s+(?!--(?:show-current|list|contains|merged|no-merged)\\b)|checkout|cherry-pick|clean|clone|commit|config\\s+(?!--get\\b|--get-all\\b|--list\\b)|fetch|gc|init|merge|mv|notes|pull|push|rebase|reflog\\s+expire|remote\\s+(?:add|remove|rename|set-url|set-head|prune|update)|reset|restore|revert|rm|stash|submodule\\s+(?:add|deinit|update)|switch|tag\\s+(?!-l\\b|--list\\b)|update-ref|worktree\\s+(?:add|move|remove|prune|repair|lock|unlock))\\b`,
	"i",
);
const BEADS_DESTRUCTIVE_OR_REMOTE =
	/\bbd\b[^\n;&|]*(?:\bdelete\b|\bpurge\b|\bmigrate\b|\bcleanup\b|\bdolt\s+(?:push|pull|fetch|reset|checkout|merge|remote)\b)/i;
const SYSTEM_MUTATION =
	/\b(?:sudo|su|kill|pkill|killall|reboot|shutdown)\b|\b(?:systemctl|service)\s+(?:\S+\s+)?(?:start|stop|restart|enable|disable)\b/i;
// The directory after a leading `bd -C` is never run: /abs/cargo before `update` is not `cargo update`.
// Only a plain literal operand qualifies, and it must be replaced before quoted text is blanked.
const BD_DIRECTORY_OPERAND =
	/((?:^|[;&|\n])[ \t]*bd(?:[ \t]+(?:--sandbox|--json|--readonly|--quiet|-q))*[ \t]+(?:-C[ \t]+|--directory(?:=|[ \t]+)))[A-Za-z0-9_./~@+:,-]+(?=\s|$)/g;
export const MAX_PARALLEL_DEPTH = 4;
const MAX_INSPECTION_DEPTH = 4;
export const SAFE_PARALLEL_TOOL_NAMES: ReadonlySet<string> = new Set([
	"read",
	"web_search",
	"source_check",
	"fetch_content",
	"get_search_content",
	"jira_issue",
	"confluence_page",
	"story_context",
	"figma_context",
	"figma_parse_url",
	"figma_auth_status",
	"figma_get_design_context",
	"figma_get_node_summary",
	"figma_get_implementation_context",
	"figma_extract_text",
	"figma_find_nodes_by_name",
	"figma_find_nodes_by_text",
	"figma_extract_assets",
	"figma_get_styles",
	"figma_get_variables",
	"figma_get_components",
	"figma_get_component_sets",
	"figma_get_comments",
	"figma_search_components",
	"figma_get_image_fills",
	"figma_get_file_raw",
	"figma_get_nodes_raw",
	"ask_user_question",
	"save_handoff",
	"bash",
	"subagent",
	"subagent_supervisor",
	"multi_tool_use.parallel",
]);
const DISCARDED_OUTPUT_REDIRECT = /(?:\d+|&)?>>?[ \t]*\/dev\/null(?=$|[\s;&|()<>])/g;
const FILE_DESCRIPTOR_DUPLICATION = /\d*>&(?:\d+|-)(?=$|[\s;&|()<>])/g;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Execution fields a verified read-only launch may set, inside `options` or at the top level. */
const READ_ONLY_EXECUTION_FIELDS = new Set([
	"context", "timeoutMs", "maxRuntimeMs", "toolTimeoutMs", "checkpointBeforeDeadlineMs",
	"toolBudget", "usageBudget", "maxOutput", "includeProgress", "artifacts", "chatProgress",
	"fast", "acceptance",
]);
const READ_ONLY_LAUNCH_FIELDS = new Set(["agent", "task", "workflow", "args", "async", "model", "label", "options", ...READ_ONLY_EXECUTION_FIELDS]);
const READ_ONLY_PARALLEL_CHILD_FIELDS = new Set(["agent", "task", "model", "label"]);
const LAUNCH_FIELD_REASONS = new Map([
	["cwd", "Alternate cwd is not allowed."],
	["agentScope", "Alternate agent scope is not allowed."],
	["gate", "Host gate commands are not allowed."],
	["acceptance", "Host gate commands are not allowed; only acceptance with level 'none' and a non-empty reason is allowed."],
	["fast", "Only fast: false is allowed for guarded launches."],
	["output", "Explicit output paths are not allowed."],
	["outputMode", "Explicit output paths are not allowed."],
	["sessionDir", "Explicit output paths are not allowed."],
	["worktree", "Managed worktree creation is not allowed."],
	["isolation", "Managed worktree creation is not allowed."],
	["share", "Remote sharing is not allowed."],
]);

function allowedLaunchValue(field: string, value: unknown): boolean {
	if (field === "fast") return value === false;
	if (field !== "acceptance") return true;
	return isRecord(value) && Object.keys(value).length === 2
		&& Object.hasOwn(value, "level") && value.level === "none"
		&& Object.hasOwn(value, "reason") && typeof value.reason === "string" && value.reason.trim().length > 0;
}

function launchFieldReason(fields: Record<string, unknown>, allowed: ReadonlySet<string>, prefix = ""): string | undefined {
	for (const [field, value] of Object.entries(fields)) {
		if (!allowed.has(field)) return `${prefix}${LAUNCH_FIELD_REASONS.get(field) ?? `Launch option '${field}' is not allowed.`}`;
		if (!allowedLaunchValue(field, value)) return `${prefix}${LAUNCH_FIELD_REASONS.get(field)}`;
	}
	return undefined;
}

function unverifiedAgentReason(agent: unknown, options: GuardedToolPolicyOptions, prefix = ""): string | undefined {
	if (typeof agent === "string" && options.readOnlySubagents?.has(agent)) return undefined;
	const verified = [...(options.readOnlySubagents ?? [])].sort().join(", ") || "none";
	return `${prefix}Agent '${String(agent ?? "unknown")}' is not verified read-only. Verified here: ${verified}.`;
}

/** A `parallel` batch is allowed only when every child is verified; one refusal blocks the whole call. */
function parallelBatchReason(input: Record<string, unknown>, options: GuardedToolPolicyOptions): string | undefined {
	if (input.agent !== undefined || input.task !== undefined) return "A workflow cannot be combined with a direct agent or task.";
	const args = input.args;
	if (!isRecord(args) || Object.keys(args).some((key) => key !== "tasks") || !Array.isArray(args.tasks) || args.tasks.length === 0) {
		return "Parallel workflow args must contain only a non-empty tasks array.";
	}
	for (const [index, child] of args.tasks.entries()) {
		const prefix = `Parallel child ${index + 1}: `;
		if (!isRecord(child)) return `${prefix}malformed task.`;
		const reason = launchFieldReason(child, READ_ONLY_PARALLEL_CHILD_FIELDS, prefix) ?? unverifiedAgentReason(child.agent, options, prefix);
		if (reason) return reason;
	}
	return undefined;
}

function subagentBlockReason(input: unknown, options: GuardedToolPolicyOptions): string | undefined {
	if (!isRecord(input)) return `${SUBAGENT_BLOCK_REASON} The call input is malformed.`;
	if (typeof input.action === "string") {
		return READ_ONLY_SUBAGENT_ACTIONS.has(input.action) ? undefined : SUBAGENT_BLOCK_REASON;
	}
	if (input.options !== undefined && !isRecord(input.options)) return `${SUBAGENT_BLOCK_REASON} The call options are malformed.`;
	const reason = launchFieldReason(input, READ_ONLY_LAUNCH_FIELDS)
		?? launchFieldReason(isRecord(input.options) ? input.options : {}, READ_ONLY_EXECUTION_FIELDS)
		?? (input.workflow === undefined
			? unverifiedAgentReason(input.agent, options)
			: input.workflow === "parallel"
				? parallelBatchReason(input, options)
				: "Only the named 'parallel' workflow is allowed; workflow scripts and other named workflows are not.");
	return reason ? `${SUBAGENT_BLOCK_REASON} ${reason}` : undefined;
}

function normalizedNestedToolName(recipientName: string): string {
	return recipientName.startsWith("functions.") ? recipientName.slice("functions.".length) : recipientName;
}

function parallelBlockReason(input: unknown, options: GuardedToolPolicyOptions, depth: number): string | undefined {
	if (!isRecord(input) || !Array.isArray(input.tool_uses) || input.tool_uses.length === 0 || depth >= MAX_PARALLEL_DEPTH) {
		return "Guarded session: malformed or excessively nested parallel tool call blocked.";
	}
	for (const [index, nested] of input.tool_uses.entries()) {
		if (!isRecord(nested) || typeof nested.recipient_name !== "string" || !isRecord(nested.parameters)) {
			return `Guarded session: malformed nested call ${index + 1} blocked.`;
		}
		const toolName = normalizedNestedToolName(nested.recipient_name);
		const allowedNativeWrite = options.allowNativeWrites === true && (toolName === "edit" || toolName === "write");
		if (!allowedNativeWrite && !SAFE_PARALLEL_TOOL_NAMES.has(toolName)) return `Guarded session: unknown nested tool '${toolName}' blocked.`;
		const reason = guardedToolBlockReason(toolName, nested.parameters, options, depth + 1);
		if (reason) return `Guarded session: nested call ${index + 1} blocked. ${reason}`;
	}
	return undefined;
}

export function guardedToolBlockReason(
	toolName: string,
	input?: unknown,
	options: GuardedToolPolicyOptions = {},
	depth = 0,
): string | undefined {
	const directReason = GUARDED_TOOL_REASONS.get(toolName);
	const allowed = (options.allowNativeWrites === true && (toolName === "edit" || toolName === "write")) || (options.allowAdminRuns === true && (toolName === "run_admin" || toolName === "apply_plan"));
	if (directReason && !allowed) return directReason;
	if (toolName === "bash") {
		const command = isRecord(input) ? input.command : undefined;
		if (typeof command !== "string") return undefined;
		if (PRIVATE_PANEL_PIPE.test(command) || RELEASE_STATE_UPDATE.test(command)) return undefined;
		if (hasCommand(command, isPanelCommand)) return PANEL_BLOCK_REASON;
		if (hasCommand(command, isMakePushCommand)) return MAKE_PUSH_REASON;
		if (!isObviousMutation(command)) return undefined;
		return hasCommand(command, isReleaseStateUpdate) ? RELEASE_STATE_REASON : GUARDED_MUTATION_REASON;
	}
	if (toolName === "subagent") return subagentBlockReason(input, options);
	if (toolName === "subagent_supervisor") {
		const action = isRecord(input) ? input.action : undefined;
		return typeof action === "string" && READ_ONLY_SUPERVISOR_ACTIONS.has(action) ? undefined : SUBAGENT_BLOCK_REASON;
	}
	if (toolName === "multi_tool_use.parallel") return parallelBlockReason(input, options, depth);
	return undefined;
}

function unquoteGitGlobalOptionValues(command: string): string {
	return command.replace(
		/(--(?:git-dir|work-tree|namespace|super-prefix|config-env))(=|\s+)(["'])([^"']*)\3/g,
		"$1$2$4",
	);
}

function withoutQuotedText(command: string): string {
	let quote: "'" | '"' | undefined;
	let escaped = false;
	let result = "";
	for (const character of command) {
		if (escaped) {
			result += quote ? " " : character;
			escaped = false;
			continue;
		}
		if (character === "\\" && quote !== "'") {
			escaped = true;
			result += quote ? " " : character;
			continue;
		}
		if (quote) {
			if (character === quote) quote = undefined;
			result += " ";
			continue;
		}
		if (character === "'" || character === '"') {
			quote = character;
			result += " ";
			continue;
		}
		result += character;
	}
	return result;
}

function shellWords(command: string, keepSeparators = false): string[] {
	const words: string[] = [];
	let word = "";
	let started = false;
	let quote: "'" | '"' | undefined;
	let escaped = false;
	const push = () => {
		if (started) words.push(word);
		word = "";
		started = false;
	};
	for (const character of command) {
		if (escaped) {
			word += character;
			started = true;
			escaped = false;
			continue;
		}
		if (character === "\\" && quote !== "'") {
			escaped = true;
			started = true;
			continue;
		}
		if (quote) {
			if (character === quote) quote = undefined;
			else word += character;
			started = true;
			continue;
		}
		if (character === "'" || character === '"') {
			quote = character;
			started = true;
			continue;
		}
		if (/\s/.test(character) || /[;&|()]/.test(character)) {
			push();
			if (keepSeparators && /[;&|()\n]/.test(character)) words.push(";");
			continue;
		}
		word += character;
		started = true;
	}
	push();
	return words;
}

function databaseMutation(command: string): boolean {
	const words = shellWords(command);
	const sqlIsReadOnly = (sql: string) => /^(?:SELECT|SHOW|DESCRIBE|EXPLAIN)\s/i.test(sql.trim())
		&& !/;|\bCALL\b|\bDOLT_(?:PUSH|PULL|FETCH|MERGE|RESET|CHECKOUT|COMMIT|REMOTE|BACKUP|BRANCH|CLEAN|GC)\s*\(/i.test(sql);
	for (let index = 0; index < words.length; index++) {
		const executable = words[index]?.split("/").at(-1);
		if (executable !== "bd" && executable !== "dolt") continue;
		let start = index + 1;
		while (words[start]?.startsWith("-")) {
			const option = words[start++]!;
			if (["-C", "--directory", "--db", "--actor", "--dolt-auto-commit", "--data-dir", "--use-db", "--host", "--port", "--user", "--password"].includes(option) || (executable === "dolt" && option === "--profile")) start++;
		}
		const operation = words[start];
		if (executable === "bd") {
			if (operation === "federation" && words[start + 1] !== "list-peers") return true;
			if (operation === "vc" && words[start + 1] === "merge") return true;
			if (operation === "sql" && !sqlIsReadOnly(words[start + 1] ?? "")) return true;
		} else {
			if (["push", "pull", "fetch", "reset", "checkout", "merge", "remote", "backup", "commit", "init", "clone", "clean", "gc", "branch", "conflicts", "rebase", "filter-branch", "sql-server"].includes(operation ?? "")) return true;
			if (operation === "sql") {
				const args = words.slice(start + 1);
				const queryIndex = args.findIndex((word) => word === "-q" || word === "--query");
				const query = queryIndex >= 0 ? args[queryIndex + 1] : args.find((word) => word.startsWith("--query="))?.slice(8);
				if (!query || !sqlIsReadOnly(query)) return true;
			}
		}
	}
	return false;
}

function shellOptionValueCount(executable: string, option: string): number {
	if (/^--(?:rcfile|init-file)=/.test(option)) return 0;
	if (option === "--rcfile" || option === "--init-file") return 1;
	if ((executable === "bash" || executable === "zsh") && (option === "-o" || option === "+o" || option === "-O" || option === "+O")) return 1;
	if (executable === "fish" && (option === "-C" || option === "--init-command")) return 1;
	return 0;
}

function constantShellPayloads(command: string): string[] {
	const shells = new Set(["bash", "sh", "zsh", "dash", "fish"]);
	const words = shellWords(command);
	const payloads: string[] = [];
	for (let index = 0; index < words.length; index += 1) {
		const executable = words[index]?.split("/").at(-1);
		if (!executable || !shells.has(executable)) continue;
		for (let optionIndex = index + 1; optionIndex < words.length; optionIndex += 1) {
			const option = words[optionIndex];
			if (!option?.startsWith("-") || option === "-" || option === "--") break;
			if (/^-[A-Za-z]*c[A-Za-z]*$/.test(option)) {
				const payload = words[optionIndex + 1];
				if (payload !== undefined) payloads.push(payload);
				break;
			}
			optionIndex += shellOptionValueCount(executable, option);
		}
	}
	return payloads;
}

function isPanelCommand(words: string[]): boolean {
	let index = 0;
	while (index < words.length) {
		if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[index]!)) { index++; continue; }
		const executable = words[index++]!.split("/").at(-1)!;
		if (["env", "command", "exec"].includes(executable)) {
			while (words[index]?.startsWith("-")) {
				const option = words[index++];
				if (executable === "env" && (option === "-u" || option === "--unset" || option === "-C" || option === "--chdir")) index++;
			}
			continue;
		}
		if (["bash", "sh", "zsh", "dash", "fish"].includes(executable)) {
			while (words[index]?.startsWith("-")) {
				const option = words[index++]!;
				if (/^-[A-Za-z]*c[A-Za-z]*$/.test(option)) return false; // Constant payloads are checked separately.
				index += shellOptionValueCount(executable, option);
			}
			return PANEL_SCRIPTS.has(words[index]?.split("/").at(-1) ?? "");
		}
		if (/^python(?:3(?:\.\d+)?)?$/.test(executable)) {
			return words.slice(index).some((word) => PANEL_SCRIPTS.has(word.split("/").at(-1) ?? ""));
		}
		return PANEL_SCRIPTS.has(executable);
	}
	return false;
}

function isReleaseStateUpdate(words: string[]): boolean {
	return words.some((word, index) => word.split("/").at(-1) === "release-state" && words[index + 1] === "update");
}

// Reserved words that may precede a command within one separator-delimited segment.
const SHELL_KEYWORDS = new Set(["if", "then", "else", "elif", "do", "while", "until", "!", "{", "}", "time"]);

/** The command a word list actually runs after keywords, assignments and env/command/exec prefixes. */
export function invokedCommand(words: string[]): { executable: string; args: string[] } | undefined {
	let index = 0;
	while (index < words.length) {
		if (SHELL_KEYWORDS.has(words[index]!) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[index]!)) { index++; continue; }
		const executable = words[index++]!.split("/").at(-1)!;
		if (["env", "command", "exec"].includes(executable)) {
			while (words[index]?.startsWith("-")) {
				const option = words[index++];
				if (executable === "env" && ["-u", "--unset", "-C", "--chdir"].includes(option!)) index++;
			}
			continue;
		}
		return { executable, args: words.slice(index) };
	}
	return undefined;
}

const isMake = (executable: string) => executable === "make" || executable === "gmake";

// Word-based, so quoted subcommands such as git "push" are recognized; prose arguments of other commands are not.
function isGitMutationCommand(words: string[]): boolean {
	const invoked = invokedCommand(words);
	return invoked?.executable === "git" && GIT_MUTATION.test(["git", ...invoked.args.map((arg) => arg.replace(/\s+/g, "_"))].join(" "));
}

function isWorkspaceSyncCommand(words: string[]): boolean {
	const invoked = invokedCommand(words);
	if (!invoked) return false;
	if (isMake(invoked.executable)) return invoked.args.includes("beads-sync");
	return invoked.executable === "project-workspace" && invoked.args[0] === "beads-sync" && !invoked.args.slice(1).includes("--dry-run");
}

// Bounded recognition of conventional push targets, not recipe confinement.
function isMakePushCommand(words: string[]): boolean {
	const invoked = invokedCommand(words);
	return Boolean(invoked && isMake(invoked.executable)
		&& invoked.args.some((arg) => !arg.startsWith("-") && !arg.includes("=") && /(?:^|[-_:.])push(?:$|[-_:.])/i.test(arg)));
}

// Git options before the subcommand that consume the next word.
const GIT_VALUE_OPTIONS = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--super-prefix", "--config-env"]);

function gitPushArgs(words: string[]): string[] | undefined {
	const invoked = invokedCommand(words);
	if (invoked?.executable !== "git") return undefined;
	for (let index = 0; index < invoked.args.length; index++) {
		const arg = invoked.args[index]!;
		if (GIT_VALUE_OPTIONS.has(arg)) index++;
		else if (!arg.startsWith("-")) return arg === "push" ? invoked.args.slice(index + 1) : undefined;
	}
	return undefined;
}

const RISKY_PUSH_FORMS: ReadonlyArray<[string, (arg: string) => boolean]> = [
	["force", (arg) => /^(?:-f|--force(?:-with-lease|-if-includes)?(?:=.*)?|\+.+)$/.test(arg)],
	["delete", (arg) => arg === "-d" || arg === "--delete" || /^:./.test(arg)],
	["mirror", (arg) => arg === "--mirror"],
	["tags", (arg) => arg === "--tags" || arg === "--follow-tags"],
];

const PARALLEL_PUSH_REASON = "Guarded session: a push inside a parallel tool wrapper cannot be confirmed. Run git push as its own Bash call, or publish an exact commit with publish_commit.";
export type ImplementPushCheck = { kind: "block"; reason: string } | { kind: "confirm"; command: string; risky: string[] };

/**
 * Push handling once a worktree lease is held, where the guarded Bash policy no longer runs.
 * Recognizable raw `git push` invocations need one native confirmation each; make push recipes stay
 * blocked. Word-based and bounded like the rest of this policy: aliases, variables and scripts that
 * push are not seen, so this is a confirmation step, not a complete detector of remote effects.
 */
export function implementPushCheck(toolName: string, input: unknown, depth = 0): ImplementPushCheck | undefined {
	if (toolName === "multi_tool_use.parallel") {
		if (!isRecord(input) || !Array.isArray(input.tool_uses) || depth >= MAX_PARALLEL_DEPTH) return undefined;
		for (const nested of input.tool_uses) {
			if (!isRecord(nested) || typeof nested.recipient_name !== "string") continue;
			if (implementPushCheck(normalizedNestedToolName(nested.recipient_name), nested.parameters, depth + 1)) return { kind: "block", reason: PARALLEL_PUSH_REASON };
		}
		return undefined;
	}
	const command = toolName === "bash" && isRecord(input) ? input.command : undefined;
	if (typeof command !== "string") return undefined;
	if (hasCommand(command, isMakePushCommand)) return { kind: "block", reason: MAKE_PUSH_REASON };
	const pushes: string[][] = [];
	hasCommand(command, (words) => { const args = gitPushArgs(words); if (args) pushes.push(args); return false; });
	return pushes.length ? { kind: "confirm", command, risky: RISKY_PUSH_FORMS.filter(([, matches]) => pushes.flat().some(matches)).map(([form]) => form) } : undefined;
}

export type WorkspaceSyncCheck = { kind: "block"; reason: string } | { kind: "confirm"; command: string };

/**
 * Workspace Beads synchronization in every guarded state. Only the exact standalone command is offered
 * a native confirmation; every other recognized form, including one inside a parallel wrapper, stays
 * blocked. Word-based and bounded: renamed targets and scripts that sync are not seen.
 */
export function workspaceSyncCheck(toolName: string, input: unknown, depth = 0): WorkspaceSyncCheck | undefined {
	if (toolName === "multi_tool_use.parallel") {
		if (!isRecord(input) || !Array.isArray(input.tool_uses) || depth >= MAX_PARALLEL_DEPTH) return undefined;
		for (const nested of input.tool_uses) {
			if (!isRecord(nested) || typeof nested.recipient_name !== "string") continue;
			if (workspaceSyncCheck(normalizedNestedToolName(nested.recipient_name), nested.parameters, depth + 1)) return { kind: "block", reason: WORKSPACE_SYNC_REASON };
		}
		return undefined;
	}
	const command = toolName === "bash" && isRecord(input) ? input.command : undefined;
	if (typeof command !== "string" || !hasCommand(command, isWorkspaceSyncCommand)) return undefined;
	return command.trim() === WORKSPACE_SYNC_COMMAND ? { kind: "confirm", command: WORKSPACE_SYNC_COMMAND } : { kind: "block", reason: WORKSPACE_SYNC_REASON };
}

const CHANGE_DIRECTORY = new Set(["cd", "pushd"]);

/**
 * Directories a command works in, from literal cd/pushd and git -C arguments, tracking cd along the
 * chain. A word with expansions, globs or `-` cannot be resolved and stands for the session cwd.
 * A heuristic for choosing which worktree to coordinate, not a confinement of the command's effects.
 */
function shellTargetDirectories(command: string, cwd: string, depth = 0): string[] {
	const targets = new Set<string>();
	if (depth < MAX_INSPECTION_DEPTH) {
		for (const payload of constantShellPayloads(command)) for (const dir of shellTargetDirectories(payload, cwd, depth + 1)) targets.add(dir);
	}
	let current = cwd;
	const resolveDirectory = (word: string | undefined) => {
		if (word === undefined) return homedir();
		if (word === "-" || /[$`*?[\]{}]/.test(word)) return cwd;
		try { return normalizeToolPath(word, current); } catch { return cwd; }
	};
	const segment: string[] = [];
	for (const word of [...shellWords(command, true), ";"]) {
		if (word !== ";") { segment.push(word); continue; }
		const invoked = invokedCommand(segment);
		segment.length = 0;
		if (!invoked) continue;
		if (CHANGE_DIRECTORY.has(invoked.executable)) {
			current = resolveDirectory(invoked.args.find((arg) => !/^-[A-Za-z]+$/.test(arg)));
			targets.add(current);
		} else if (invoked.executable === "git") {
			for (let index = 0; index < invoked.args.length; index++) {
				const arg = invoked.args[index]!;
				if (arg === "-C") targets.add(resolveDirectory(invoked.args[++index]));
				else if (GIT_VALUE_OPTIONS.has(arg)) index++;
				else if (!arg.startsWith("-")) break;
			}
		}
	}
	return [...targets];
}

/**
 * Directories whose worktrees a lazy session acquires for a Bash command the guarded policy blocks
 * only as an ordinary recognized mutation; undefined when the command is not blocked or keeps a
 * dedicated refusal (make push, workspace sync, panels, release-state shapes, parallel wrappers).
 */
export function lazyShellTargets(toolName: string, input: unknown, cwd: string): string[] | undefined {
	if (toolName !== "bash" || !isRecord(input) || typeof input.command !== "string") return undefined;
	if (guardedToolBlockReason(toolName, input) !== GUARDED_MUTATION_REASON || hasCommand(input.command, isWorkspaceSyncCommand)) return undefined;
	const targets = shellTargetDirectories(input.command, cwd);
	return targets.length ? targets : [cwd];
}

function hasCommand(command: string, matches: (words: string[]) => boolean, depth = 0): boolean {
	if (depth < MAX_INSPECTION_DEPTH && constantShellPayloads(command).some((payload) => hasCommand(payload, matches, depth + 1))) return true;
	const words: string[] = [];
	for (const word of [...shellWords(command, true), ";"]) {
		if (word === ";") {
			if (matches(words)) return true;
			words.length = 0;
		} else words.push(word);
	}
	return false;
}

// Match the whole literal probe, not arbitrary gh extensions, operands, wrappers or shell fragments.
const HELP_COMMAND_PATHS = new Set([
	"gh pr create", "gh release create", "gh repo create",
	"bd init", "bd migrate", "bd dolt push", "bd dolt pull", "bd dolt fetch", "bd dolt remote",
	"dolt sql", "dolt fetch", "dolt push", "dolt pull", "dolt remote",
]);

function isStandaloneHelpProbe(command: string): boolean {
	const words = command.split(/[ \t]+/).filter(Boolean);
	if (words[1] === "help") {
		if (words[0] === "bd") return words.length === 3 && /^[a-z][a-z0-9-]*$/.test(words[2]!);
		return words[0] === "gh" && HELP_COMMAND_PATHS.has(["gh", ...words.slice(2)].join(" "));
	}
	const flag = words.pop();
	return (flag === "--help" || flag === "-h") && HELP_COMMAND_PATHS.has(words.join(" "));
}

function isObviousMutationAtDepth(command: string, depth: number): boolean {
	if (depth === 0 && isStandaloneHelpProbe(command)) return false;
	const payloads = constantShellPayloads(command);
	if (payloads.length > 0 && depth >= MAX_INSPECTION_DEPTH) return true;
	if (payloads.some((payload) => isObviousMutationAtDepth(payload, depth + 1))) return true;
	const inspectable = withoutQuotedText(unquoteGitGlobalOptionValues(command.replace(BD_DIRECTORY_OPERAND, "$1.")))
		.replace(DISCARDED_OUTPUT_REDIRECT, " ")
		.replace(FILE_DESCRIPTOR_DUPLICATION, " ");
	return (
		/(^|[^<])>>?/.test(inspectable) ||
		/\d*<>/.test(inspectable) ||
		FILE_MUTATION.test(inspectable) ||
		IN_PLACE_MUTATION.test(inspectable) ||
		PACKAGE_MUTATION.test(inspectable) ||
		GIT_MUTATION.test(inspectable) ||
		hasCommand(command, isGitMutationCommand) ||
		BEADS_DESTRUCTIVE_OR_REMOTE.test(inspectable) ||
		databaseMutation(command) ||
		hasCommand(command, isWorkspaceSyncCommand) ||
		SYSTEM_MUTATION.test(inspectable)
	);
}

export function isObviousMutation(command: string): boolean {
	return isObviousMutationAtDepth(command, 0);
}

const ADMIN_GIT_REASON = "run_admin refuses Git mutations: repository changes need /implement, and publication uses publish_commit.";
const ADMIN_REMOTE_REASON = "run_admin refuses publication, remote synchronization and raw Beads/Dolt remote or destructive commands; they keep their dedicated, separately approved paths.";
const ADMIN_PRIVILEGE_REASON = "run_admin cannot escalate privileges; sudo-style prompts are unsupported with closed stdin.";
const PRIVILEGE_ESCALATION = /\b(?:sudo|su|doas|pkexec|run0)\b/;
const isGitHubCli = (words: string[]) => invokedCommand(words)?.executable === "gh";

/** Bounded refusal for attended admin runs. Recognizable shapes only: it is not a complete detector of Git or remote effects. */
export function adminRunRefusal(command: string, depth = 0): string | undefined {
	if (depth === 0 && isStandaloneHelpProbe(command)) return undefined;
	for (const payload of constantShellPayloads(command)) {
		const reason = depth >= MAX_INSPECTION_DEPTH ? ADMIN_REMOTE_REASON : adminRunRefusal(payload, depth + 1);
		if (reason) return reason;
	}
	const inspectable = withoutQuotedText(unquoteGitGlobalOptionValues(command));
	if (GIT_MUTATION.test(inspectable) || hasCommand(command, isGitMutationCommand)) return ADMIN_GIT_REASON;
	if (BEADS_DESTRUCTIVE_OR_REMOTE.test(inspectable) || databaseMutation(command) || [isWorkspaceSyncCommand, isMakePushCommand, isGitHubCli].some((matches) => hasCommand(command, matches))) return ADMIN_REMOTE_REASON;
	if (PRIVILEGE_ESCALATION.test(inspectable)) return ADMIN_PRIVILEGE_REASON;
	return undefined;
}

const NO_CLOBBER = (arg: string) => arg === "--no-clobber" || arg.startsWith("--update=none") || /^-[A-Za-z]*n[A-Za-z]*$/.test(arg);
function destructive(words: string[]): boolean {
	const invoked = invokedCommand(words);
	if (!invoked) return false;
	const { executable, args } = invoked;
	if (["rm", "rmdir", "unlink", "shred", "truncate", "dd"].includes(executable)) return true;
	if (executable === "mv" || executable === "cp") return !args.some(NO_CLOBBER);
	if (executable === "ln") return args.some((arg) => arg === "--force" || /^-[A-Za-z]*f/.test(arg));
	if (["chmod", "chown", "chgrp"].includes(executable)) return args.some((arg) => arg === "--recursive" || /^-[A-Za-z]*R/.test(arg));
	if (executable === "find") return args.includes("-delete") || args.includes("-exec");
	if (executable === "rsync") return args.some((arg) => arg.startsWith("--delete") || arg.startsWith("--remove-source-files"));
	return false;
}

/** Advisory: lines with recognizable deleting, overwriting or recursive permission commands, shown verbatim (bounded) in the confirmation. */
export function destructiveCommandLines(script: string): string[] {
	const flagged: string[] = [];
	for (const line of script.split("\n")) {
		const overwrite = /(^|[^<>])>(?![>&])/.test(withoutQuotedText(line).replace(DISCARDED_OUTPUT_REDIRECT, " ").replace(FILE_DESCRIPTOR_DUPLICATION, " "));
		if ((overwrite || hasCommand(line, destructive)) && line.trim()) flagged.push(line.trim().slice(0, 200));
		if (flagged.length === 20) break;
	}
	return flagged;
}
