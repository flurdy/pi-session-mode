import assert from "node:assert/strict";
import { readlink, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { git, plannedApplyFixture } from "./fixtures/planned-apply.ts";
import { executePlannedApply, plannedApplyDialog, preparePlannedApply, recheckPlannedApply } from "./planned-apply.ts";

test("prepares a plan across a dirty Git worktree and a non-Git folder, then applies exactly it", async () => {
	const fixture = await plannedApplyFixture();
	try {
		const sha256 = await fixture.mixedPlan();
		const prepared = await preparePlannedApply({ purpose: "Refresh links", cwd: fixture.recipe }, { env: fixture.env });
		assert.equal(prepared.sha256, sha256);
		assert.deepEqual(prepared.worktrees, [fixture.dotfiles]);
		assert.deepEqual(prepared.folders.map((folder) => folder.path), [fixture.plainLinks]);
		assert.deepEqual(prepared.uncommitted, [join(fixture.links, "old")], "an unrelated dirty file is not a planned path");
		const dialog = plannedApplyDialog(prepared);
		for (const pattern of [/Purpose: Refresh links/, /make apply EXPECT_PLAN_SHA256=[0-9a-f]{64}/, /2 create, 1 mkdir, 1 replace/, /3 managed links unchanged/, /Uncommitted Git changes at replaced or removed paths \(1\)/, /currently -> "\.\.\/edited"/, /Git worktree/, /do not confine/, /Nothing is staged, committed/]) assert.match(dialog, pattern);
		assert.ok(dialog.includes(fixture.dotfiles) && dialog.includes(fixture.plainLinks));
		assert.equal(await recheckPlannedApply(prepared, { env: fixture.env }), undefined);

		const receipt = await executePlannedApply(prepared, { env: fixture.env });
		assert.equal(receipt.status, "ok", JSON.stringify(receipt));
		assert.equal(receipt.schemaVersion, "planned-apply/v1");
		assert.equal(receipt.settled, true);
		assert.deepEqual(receipt.operations, { create: 2, mkdir: 1, replace: 1 });
		assert.deepEqual(receipt.gitChanges, [{ root: fixture.dotfiles, uncommittedBefore: 1, uncommittedAfter: 2 }]);
		assert.equal(await readlink(join(fixture.links, "old")), "../next");
		assert.equal(await readlink(join(fixture.plainLinks, "new")), "../new");
		assert.equal(git(fixture.dotfiles, "diff", "--cached", "--name-only").toString(), "", "nothing is staged");
	} finally { await fixture.cleanup(); }
});

test("a plan that changed after confirmation is stale, and the installer refuses a mismatched digest itself", async () => {
	const fixture = await plannedApplyFixture();
	try {
		await fixture.mixedPlan();
		const prepared = await preparePlannedApply({ purpose: "Refresh links", cwd: fixture.recipe }, { env: fixture.env });
		await fixture.writePlan({ destinations: [{ path: fixture.links, exists: true }], operations: [{ action: "create", path: join(fixture.links, "other"), target: "../other" }] });
		assert.match(await recheckPlannedApply(prepared, { env: fixture.env }) ?? "", /plan changed after confirmation/);
		const receipt = await executePlannedApply(prepared, { env: fixture.env });
		assert.equal(receipt.status, "failed");
		assert.equal(await readlink(join(fixture.links, "old")), "../edited", "nothing was applied");
	} finally { await fixture.cleanup(); }
});

test("refuses plans and recipes it cannot bind before any dialog", async () => {
	const fixture = await plannedApplyFixture();
	try {
		const { links, plain, recipe, env } = fixture;
		const prepare = (cwd = recipe) => preparePlannedApply({ purpose: "Refresh links", cwd }, { env });
		const one = (operation: Record<string, unknown>, destinations = [{ path: links, exists: true }]) => fixture.writePlan({ destinations, operations: [operation] });
		await symlink(links, join(plain, "alias"));
		const cases: Array<[string, () => Promise<unknown>, RegExp]> = [
			["wrong schema", () => fixture.writePlan({ schemaVersion: "other/v9", destinations: [], operations: [] }), /apply-plan\/v1/],
			["outside destinations", () => one({ action: "create", path: join(plain, "stray"), target: "x" }), /outside the plan's destinations/],
			["nested below a destination", () => one({ action: "create", path: join(links, "deep", "stray"), target: "x" }), /outside the plan's destinations/],
			["relative path", () => one({ action: "create", path: "links/new", target: "x" }), /absolute normalized path/],
			["Git administration name", () => one({ action: "create", path: join(fixture.dotfiles, ".git"), target: "x" }, [{ path: fixture.dotfiles, exists: true }]), /Git administration/],
			["unknown action", () => one({ action: "chmod", path: join(links, "old") }), /Unsupported plan operation/],
			["replace of a different link", () => one({ action: "replace", path: join(links, "old"), target: "x", currentTarget: "../not-current" }), /no longer matches the filesystem/],
			["create over an existing entry", () => one({ action: "create", path: join(links, "old"), target: "x" }), /no longer matches the filesystem/],
			["symlinked destination", () => one({ action: "create", path: join(plain, "alias", "new"), target: "x" }, [{ path: join(plain, "alias"), exists: true }]), /not a canonical path/],
			["destination in the recipe repository", () => one({ action: "create", path: join(recipe, "new"), target: "x" }, [{ path: recipe, exists: true }]), /installer's own repository/],
			["nested destinations", () => fixture.writePlan({ destinations: [{ path: plain, exists: true }, { path: join(plain, "inner"), exists: false }], operations: [] }), /must not nest/],
		];
		for (const [name, arrange, pattern] of cases) {
			await arrange();
			await assert.rejects(prepare(), pattern, name);
		}
		await fixture.mixedPlan();
		await assert.rejects(prepare(plain), /clean Git checkout/, "a recipe outside Git is not bound");
		await rm(fixture.planFile);
		await assert.rejects(prepare(), /plan command exited/);
		await fixture.mixedPlan();
		await writeFile(join(recipe, "untracked"), "x");
		await assert.rejects(prepare(), /must be clean/);
	} finally { await fixture.cleanup(); }
});
