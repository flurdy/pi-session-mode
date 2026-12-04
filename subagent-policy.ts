import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

// watchdog_diff only runs git diff/ls-files/rev-parse; contact_supervisor only messages the parent.
const READ_ONLY_TOOL_NAMES = new Set(["read", "grep", "find", "ls", "watchdog_diff", "contact_supervisor"]);
const EXTERNAL_READ_ONLY_ADAPTERS = new Map([
	["claude-code", { adapter: "claude-code", command: "claude" }],
	["codex-exec", { adapter: "codex-exec", command: "codex" }],
	["cursor-agent", { adapter: "cursor-agent", command: "cursor-agent" }],
]);
const READ_ONLY_AGENT_NAMES = ["reviewer", ...EXTERNAL_READ_ONLY_ADAPTERS.keys()];

export interface ResolvedSubagentDefinition {
	name?: unknown;
	source?: unknown;
	tools?: unknown;
	mcpDirectTools?: unknown;
	runner?: unknown;
	output?: unknown;
	outputMode?: unknown;
	extensions?: unknown;
	subagentOnlyExtensions?: unknown;
	allowNestedSubagents?: unknown;
}

export interface ReadOnlySubagentDiscoveryOptions {
	agentDir?: string;
	preferredProvider?: string;
	/** Child-only extensions trusted from user settings; read from the agent directory when omitted. */
	trustedSubagentOnlyExtensions?: readonly string[];
	discoverAgents?(cwd: string, provider?: string): Promise<ResolvedSubagentDefinition[]>;
}

function agentDirFromEnvironment(): string {
	const configured = process.env.PI_CODING_AGENT_DIR;
	const home = process.env.HOME || process.env.USERPROFILE || os.homedir();
	if (configured === "~") return home;
	if (configured?.startsWith("~/") || configured?.startsWith("~\\")) return path.join(home, configured.slice(2));
	return configured || path.join(home, ".pi", "agent");
}

async function discoverEffectiveAgents(cwd: string, agentDir: string, preferredProvider?: string): Promise<ResolvedSubagentDefinition[]> {
	const modulePath = path.join(agentDir, "npm", "node_modules", "pi-subagents", "src", "agents", "agents.js");
	const module = await import(pathToFileURL(modulePath).href) as { discoverAgents?: unknown };
	if (typeof module.discoverAgents !== "function") throw new Error("pi-subagents discovery API is unavailable");
	const result = module.discoverAgents(cwd, "both", preferredProvider) as { agents?: unknown; scope?: unknown } | undefined;
	if (!result || !Array.isArray(result.agents) || result.scope !== "both") {
		throw new Error("pi-subagents discovery API returned an incompatible result");
	}
	const agents = result.agents;
	return agents as ResolvedSubagentDefinition[];
}

/**
 * Only the user-level `subagents.defaultSubagentOnlyExtensions` list is trusted. Project settings can
 * override it, so a project list or an agent-declared list is accepted only when it is identical.
 */
async function userSubagentOnlyExtensions(agentDir: string): Promise<readonly string[]> {
	let settings: unknown;
	try {
		settings = JSON.parse(await readFile(path.join(agentDir, "settings.json"), "utf8"));
	} catch {
		return [];
	}
	const list = (settings as { subagents?: { defaultSubagentOnlyExtensions?: unknown } } | null)?.subagents?.defaultSubagentOnlyExtensions;
	return Array.isArray(list) && list.every((item) => typeof item === "string" && item.trim()) ? list.map((item: string) => item.trim()) : [];
}

function hasConfiguredArrayAuthority(value: unknown): boolean {
	return value !== undefined && (!Array.isArray(value) || value.length > 0);
}

function hasUntrustedExtensions(value: unknown, trusted: readonly string[]): boolean {
	if (!hasConfiguredArrayAuthority(value)) return false;
	return !Array.isArray(value) || value.length !== trusted.length || value.some((item, index) => item !== trusted[index]);
}

function hasAuthorityBeyondReadOnlyContract(agent: ResolvedSubagentDefinition, trustedExtensions: readonly string[]): boolean {
	return agent.output !== undefined
		|| agent.outputMode !== undefined
		|| hasConfiguredArrayAuthority(agent.extensions)
		|| hasUntrustedExtensions(agent.subagentOnlyExtensions, trustedExtensions)
		|| (agent.allowNestedSubagents !== undefined && agent.allowNestedSubagents !== false)
		|| hasConfiguredArrayAuthority(agent.mcpDirectTools);
}

function isReadOnlyContract(name: string, agent: ResolvedSubagentDefinition, trustedExtensions: readonly string[]): boolean {
	if (hasAuthorityBeyondReadOnlyContract(agent, trustedExtensions)) return false;
	if (name === "reviewer") {
		return agent.runner === undefined
			&& Array.isArray(agent.tools)
			&& agent.tools.length > 0
			&& agent.tools.every((tool) => typeof tool === "string" && READ_ONLY_TOOL_NAMES.has(tool));
	}
	const expected = EXTERNAL_READ_ONLY_ADAPTERS.get(name);
	if (!expected || !agent.runner || typeof agent.runner !== "object") return false;
	const runner = agent.runner as { type?: unknown; adapter?: unknown; command?: unknown; promptDelivery?: unknown };
	if (Object.keys(runner).some((key) => key !== "type" && key !== "adapter" && key !== "command" && key !== "promptDelivery")) return false;
	return runner.type === "external-cli"
		&& runner.adapter === expected.adapter
		&& runner.command === expected.command
		&& (runner.promptDelivery === undefined || runner.promptDelivery === "stdin")
		&& agent.tools === undefined;
}

export async function verifiedReadOnlySubagents(
	cwd: string,
	options: ReadOnlySubagentDiscoveryOptions = {},
): Promise<ReadonlySet<string>> {
	const agentDir = options.agentDir ?? agentDirFromEnvironment();
	const agents = await (options.discoverAgents ?? ((target, provider) => discoverEffectiveAgents(target, agentDir, provider)))(cwd, options.preferredProvider);
	const trustedExtensions = options.trustedSubagentOnlyExtensions ?? await userSubagentOnlyExtensions(agentDir);
	const verified = new Set<string>();
	for (const name of READ_ONLY_AGENT_NAMES) {
		const agent = agents.find((candidate) => candidate.name === name);
		if (agent && isReadOnlyContract(name, agent, trustedExtensions)) verified.add(name);
	}
	return verified;
}
