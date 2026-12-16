import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args]);

/** A recipe repository whose plan and apply come from files outside it, so tests can state any plan. */
export async function plannedApplyFixture() {
	const base = await realpath(await mkdtemp(join(tmpdir(), "pi-planned-apply-")));
	const recipe = join(base, "recipe"), dotfiles = join(base, "dotfiles"), plain = join(base, "plain");
	const planFile = join(base, "plan.json"), script = join(base, "apply.sh");
	for (const repo of [recipe, dotfiles]) { await mkdir(repo); git(repo, "init", "-q", "-b", "main"); }
	await writeFile(join(recipe, "Makefile"), [
		"apply-all-plan: apply-plan", "apply-all: apply",
		"apply-plan:", "\t@cat \"$$APPLY_PLAN_FILE\"",
		"apply:", "\t@test \"$$(sha256sum < \"$$APPLY_PLAN_FILE\" | cut -d' ' -f1)\" = \"$(EXPECT_PLAN_SHA256)\"", "\t@sh \"$$APPLY_SCRIPT\"", "",
	].join("\n"));
	git(recipe, "add", "Makefile"); git(recipe, "commit", "-q", "-m", "recipe");
	await mkdir(join(dotfiles, "links")); await mkdir(plain);
	await symlink("../committed", join(dotfiles, "links", "old"));
	await writeFile(join(dotfiles, "notes.txt"), "tracked\n");
	git(dotfiles, "add", "."); git(dotfiles, "commit", "-q", "-m", "dotfiles");
	const env = { ...process.env, APPLY_PLAN_FILE: planFile, APPLY_SCRIPT: script };
	const links = join(dotfiles, "links"), plainLinks = join(plain, "links");
	const writePlan = async (plan: Record<string, unknown>) => {
		const text = `${JSON.stringify({ schemaVersion: "apply-plan/v1", installer: "fixture", unchanged: 3, ...plan }, null, 2)}\n`;
		await writeFile(planFile, text);
		return createHash("sha256").update(text).digest("hex");
	};
	/** Replaces a link with uncommitted changes, creates one beside it and one in a missing non-Git folder. */
	const mixedPlan = () => writePlan({
		destinations: [{ path: links, exists: true }, { path: plainLinks, exists: false }],
		operations: [
			{ action: "replace", path: join(links, "old"), target: "../next", currentTarget: "../edited" },
			{ action: "create", path: join(links, "new"), target: "../new" },
			{ action: "mkdir", path: plainLinks },
			{ action: "create", path: join(plainLinks, "new"), target: "../new" },
		],
	});
	await rm(join(links, "old")); await symlink("../edited", join(links, "old"));
	await writeFile(join(dotfiles, "notes.txt"), "unrelated uncommitted edit\n");
	await writeFile(script, [
		`ln -sfn ../next '${join(links, "old")}'`, `ln -s ../new '${join(links, "new")}'`,
		`mkdir -p '${plainLinks}'`, `ln -s ../new '${join(plainLinks, "new")}'`,
		`printf '%s' '${JSON.stringify({ schemaVersion: "apply-plan/v1", installer: "fixture", unchanged: 6, destinations: [{ path: links, exists: true }, { path: plainLinks, exists: true }], operations: [] })}' > '${planFile}'`, "",
	].join("\n"));
	return { base, recipe, dotfiles, plain, links, plainLinks, planFile, script, env, writePlan, mixedPlan, cleanup: () => rm(base, { recursive: true, force: true }) };
}
