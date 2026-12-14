import { ExtensionSelectorComponent, type ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { matchesKey, Text } from "@earendil-works/pi-tui";

export interface ApprovalBody { summary: string; details: string }

export function fullText(body: ApprovalBody): string {
	return `${body.summary}\n\nDetails:\n${body.details}`;
}

/** Keep one native selector (including its countdown) alive throughout review. */
export function selectApproval(
	ui: Pick<ExtensionUIContext, "custom">, title: string, body: ApprovalBody, choices: string[],
	{ signal, timeout }: { signal?: AbortSignal; timeout?: number },
): Promise<string | undefined> {
	return ui.custom<string | undefined>((tui, theme, kb, done) => {
		if (signal?.aborted) {
			done(undefined);
			return { render: () => [], invalidate() {} };
		}
		const dismiss = () => done(undefined);
		let details = false, page = 0, last = 0, canSelect = false;
		let columns = 0, rows = 0;
		const selector = new ExtensionSelectorComponent(title, choices, (choice) => {
			if (canSelect) done(choice);
		}, dismiss, { tui, timeout });
		const summary = new Text(body.summary, 1, 0);
		const extra = new Text(body.details, 1, 0);
		signal?.addEventListener("abort", dismiss, { once: true });
		return {
			render(width) {
				if (width !== columns || rows !== tui.terminal.rows) {
					page = 0;
					columns = width;
					rows = tui.terminal.rows;
					// Keep a 40-character object ID together on a 40-column terminal.
					summary.setPaddingX(width < 42 ? 0 : 1);
				}
				const footer = selector.render(width).filter((line) => line.trim());
				const size = rows - footer.length - 2; // border and navigation hint
				if (size < 1 || width < 32) {
					canSelect = false;
					return new Text("Enlarge to review or Esc to cancel", 0, 0).render(width).slice(0, rows);
				}
				const lines = (details ? extra : summary).render(width);
				last = Math.max(0, Math.ceil(lines.length / size) - 1);
				page = Math.min(page, last);
				canSelect = !details && page === last;
				const label = details ? "Details" : "Review";
				const pages = last ? ` ${page + 1}/${last + 1}` : "";
				const hint = details ? "Tab back to review" : canSelect ? "Tab details" : "→ review to end · Tab details";
				return [
					theme.fg("accent", `─ ${label}${pages} `.padEnd(width, "─")),
					...lines.slice(page * size, (page + 1) * size),
					theme.fg("muted", last && (details || canSelect) ? ` ← → pages · ${hint}` : ` ${hint}`),
					...footer,
				];
			},
			handleInput(data) {
				if (matchesKey(data, "tab")) { details = !details; page = 0; }
				else if (matchesKey(data, "left") || kb.matches(data, "tui.select.pageUp")) page = Math.max(0, page - 1);
				else if (matchesKey(data, "right") || kb.matches(data, "tui.select.pageDown")) page = Math.min(last, page + 1);
				else {
					if (canSelect || kb.matches(data, "tui.select.cancel")) selector.handleInput(data);
					return;
				}
				canSelect = false;
				tui.requestRender();
			},
			invalidate() { summary.invalidate(); extra.invalidate(); selector.invalidate(); },
			dispose() { signal?.removeEventListener("abort", dismiss); selector.dispose(); },
		};
	}, { overlay: true, overlayOptions: { width: "100%", anchor: "bottom-center" }, blocked: { kind: "permission", message: title } });
}
