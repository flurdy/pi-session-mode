import assert from "node:assert/strict";
import { stripVTControlCharacters } from "node:util";
import { initTheme, type ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { getKeybindings, visibleWidth } from "@earendil-works/pi-tui";

export interface Review {
	screen(width?: number, height?: number): string;
	key(data: string): void;
	answered(): boolean;
}

/** Drive Pi's real selector with a terminal-sized render surface, without a live agent. */
export function reviewDialog(review: (dialog: Review) => void): ExtensionUIContext["custom"] {
	initTheme("dark", false);
	return async (factory, options) => {
		assert.equal(options?.overlay, true);
		const terminal = { rows: 32, columns: 100 };
		let finished = false;
		let resolve!: (result: unknown) => void;
		const promise = new Promise<any>((done) => { resolve = done; });
		const component = await factory({ terminal, requestRender() {} } as any, {
			fg: (_tone: string, text: string) => text, bold: (text: string) => text,
		} as any, getKeybindings() as any, (result) => { finished = true; resolve(result); });
		try {
			review({
				screen(width = terminal.columns, height = terminal.rows) {
					terminal.columns = width;
					terminal.rows = height;
					const lines = component.render(width);
					assert.ok(lines.length <= height, `overflow: ${lines.length} rows at ${width}×${height}`);
					assert.ok(lines.every((line) => visibleWidth(line) <= width), `overflow at ${width} columns`);
					return lines.map((line) => stripVTControlCharacters(line).trimEnd()).join("\n");
				},
				key: (data) => component.handleInput!(data),
				answered: () => finished,
			});
			return await promise;
		} finally { component.dispose?.(); }
	};
}
