import assert from "node:assert/strict";
import test from "node:test";
import { APPROVAL_WAIT_MS, attendedConfirm, ringTerminalBell } from "./attention.ts";
import { reviewDialog, type Review } from "./fixtures/approval.ts";

type ConfirmOptions = { timeout?: number; signal?: AbortSignal };
function dialogContext(answer: (options: ConfirmOptions) => Promise<boolean>, mode = "tui") {
	const calls: ConfirmOptions[] = [];
	const ctx = { mode, ui: { confirm: async (_title: string, _message: string, options: ConfirmOptions = {}) => { calls.push(options); return answer(options); } } };
	return { ctx, calls };
}
const settle = (ms: number) => new Promise((done) => setTimeout(done, ms));

test("the shared approval wait is bounded and longer than the former one-minute dialogs", () => {
	assert.equal(APPROVAL_WAIT_MS, 10 * 60_000);
});

test("approval passes the bounded countdown and caller signal and signals attention once", async () => {
	const turn = new AbortController();
	const { ctx, calls } = dialogContext(async () => true);
	let bells = 0;
	assert.equal(await attendedConfirm(ctx, "Title", "Body", { signal: turn.signal, attention: () => { bells++; } }), "approved");
	assert.equal(calls.length, 1);
	assert.equal(calls[0]!.timeout, APPROVAL_WAIT_MS);
	assert.equal(calls[0]!.signal, turn.signal);
	await settle(5);
	assert.equal(bells, 1, "one attention signal per dialog and none after it closes");
});

test("the body is set apart from the title and the countdown gets its own line", async () => {
	const shown: string[] = [];
	const ctx = { mode: "tui", ui: { confirm: async (_title: string, message: string) => { shown.push(message); return false; } } };
	await attendedConfirm(ctx, "Title", "First\nLast: 30s", { attention: () => undefined });
	// Pi renders `${title}\n${message}` as one block and appends " (Ns)" to its last line.
	const rendered = `Title\n${shown[0]} (587s)`.split("\n");
	assert.deepEqual(rendered, ["Title", "", "First", "Last: 30s", " (587s)"]);
});

test("an explicit decline before the bound is declined, not expired", async () => {
	const { ctx } = dialogContext(async () => false);
	assert.equal(await attendedConfirm(ctx, "Title", "Body", { waitMs: 1_000, attention: () => undefined }), "declined");
});

test("no answer within the bound is expired and approves nothing", async () => {
	const { ctx } = dialogContext(async (options) => { await settle(options.timeout! + 5); return false; });
	assert.equal(await attendedConfirm(ctx, "Title", "Body", { waitMs: 20, attention: () => undefined }), "expired");
});

test("turn cancellation is reported as cancelled and never approves", async () => {
	const turn = new AbortController();
	const { ctx } = dialogContext(async () => { turn.abort(); return true; });
	assert.equal(await attendedConfirm(ctx, "Title", "Body", { signal: turn.signal, attention: () => undefined }), "cancelled");
	let shown = false;
	const closed = dialogContext(async () => { shown = true; return true; });
	assert.equal(await attendedConfirm(closed.ctx, "Title", "Body", { signal: turn.signal, attention: () => undefined }), "cancelled");
	assert.equal(shown, false, "an already-cancelled turn shows no dialog");
});

function pagedApproval(review: (dialog: Review) => void, waitMs = APPROVAL_WAIT_MS) {
	const { ctx } = dialogContext(async () => assert.fail("unexpected second dialog"));
	Object.assign(ctx.ui, { custom: reviewDialog(review) });
	const lines = Array.from({ length: 28 }, (_, i) => `│ echo step-${i + 1}`);
	return attendedConfirm(ctx, "Run this command once?", { summary: lines.join("\n"), details: "Binding" }, { waitMs, attention: () => undefined });
}

test("oversize decisions require paging to the end; resize restarts review and tiny screens cannot approve", async () => {
	const outcome = await pagedApproval(({ screen, key, answered }) => {
		assert.match(screen(28, 12), /Enlarge/);
		key("\r");
		assert.equal(answered(), false);
		assert.match(screen(40, 24), /→ review/);
		key("\r");
		assert.equal(answered(), false);
		key("\x1b[C");
		assert.doesNotMatch(screen(), /step-1\n/);
		assert.match(screen(48, 24), /step-1\n/);
		const pages = [screen()];
		while (!pages.at(-1)!.includes("step-28")) {
			assert.ok(pages.length < 5);
			key("\x1b[C");
			pages.push(screen());
		}
		assert.deepEqual([...pages.join("\n").matchAll(/step-(\d+)/g)].map((m) => Number(m[1])), Array.from({ length: 28 }, (_, i) => i + 1));
		key("\r");
	});
	assert.equal(outcome, "approved");
});

test("Esc and the original countdown still dismiss while reading details", async () => {
	assert.equal(await pagedApproval(({ screen, key }) => {
		key("\t");
		assert.match(screen(), /Binding/);
		key("\x1b");
	}), "declined");
	assert.equal(await pagedApproval(({ screen, key }) => {
		key("\t");
		assert.match(screen(), /\(1s\)/);
	}, 50), "expired");
});

test("the terminal bell is content-free and only written to an interactive TUI", () => {
	const writes: string[] = [];
	const original = { write: process.stdout.write, isTTY: process.stdout.isTTY };
	try {
		process.stdout.write = ((chunk: string) => { writes.push(chunk); return true; }) as typeof process.stdout.write;
		process.stdout.isTTY = true;
		ringTerminalBell({ mode: "rpc" });
		ringTerminalBell({ mode: "json" });
		assert.deepEqual(writes, [], "RPC and JSON stdout carry the protocol");
		ringTerminalBell({ mode: "tui" });
		assert.deepEqual(writes, ["\x07"]);
		process.stdout.isTTY = false;
		ringTerminalBell({ mode: "tui" });
		assert.deepEqual(writes, ["\x07"], "no bell into a redirected stream");
	} finally {
		process.stdout.write = original.write;
		process.stdout.isTTY = original.isTTY;
	}
});
