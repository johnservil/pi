import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Loader } from "../src/components/loader.ts";
import { ScrollView } from "../src/components/scroll-view.ts";
import { VStack } from "../src/components/v-stack.ts";
import type { Terminal } from "../src/terminal.ts";
import { type Component, Container, getActiveTargetedRender } from "../src/tui.ts";
import { TuiAltScreen } from "../src/tui-alt-screen.ts";

class RecordingTerminal implements Terminal {
	columns = 80;
	rows = 10;
	writes: string[] = [];

	start(_onInput: (data: string) => void, _onResize: () => void): void {}
	stop(): void {}
	async drainInput(): Promise<void> {}
	write(data: string): void {
		this.writes.push(data);
	}
	get kittyProtocolActive(): boolean {
		return false;
	}
	moveBy(_lines: number): void {}
	hideCursor(): void {}
	showCursor(): void {}
	clearLine(): void {}
	clearFromCursor(): void {}
	clearScreen(): void {}
	setTitle(_title: string): void {}
	setProgress(_active: boolean): void {}
	setProgramStatus(): void {}
}

class CountingLine implements Component {
	renderCalls = 0;
	text: string;

	constructor(text: string) {
		this.text = text;
	}

	invalidate(): void {}

	render(_width: number): string[] {
		this.renderCalls++;
		return [this.text];
	}
}

function flushRender(ms = 25): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

describe("TuiAltScreen requestComponentRender", () => {
	it("re-renders only the targeted footer subtree and skips sibling transcript containers", async () => {
		const terminal = new RecordingTerminal();
		const tui = new TuiAltScreen(terminal, false);

		const chatLine = new CountingLine("transcript line 1");
		const chat = new Container();
		chat.addChild(chatLine);
		const doc = new Container();
		doc.addChild(chat);
		const scroll = new ScrollView(doc, { follow: "end", primary: true });

		const footerLine = new CountingLine("12:00");
		const footerContainer = new Container();
		footerContainer.addChild(footerLine);

		const root = new VStack([
			{ component: scroll, basis: 0, grow: 1, minSize: 1 },
			{ component: footerContainer, basis: "auto", minSize: 1 },
		]);

		tui.setLayoutRoot(root);
		tui.start();
		tui.renderNow();

		assert.equal(chatLine.renderCalls, 1);
		assert.equal(footerLine.renderCalls, 1);
		assert.equal(tui.getScreenLines()[terminal.rows - 1]?.includes("12:00"), true);

		// Mutate only the footer and request a targeted render.
		terminal.writes = [];
		footerLine.text = "12:01";
		tui.requestComponentRender(footerLine);
		await flushRender();

		assert.equal(chatLine.renderCalls, 1, "unchanged transcript must not re-render");
		assert.equal(footerLine.renderCalls, 2, "targeted footer must re-render once");
		assert.equal(tui.getScreenLines()[terminal.rows - 1]?.includes("12:01"), true);
		assert.equal(terminal.writes.length > 0, true, "updated footer line must flush to terminal");

		tui.stop();
	});

	it("still performs a full content render when requestRender() is also called before the frame", async () => {
		const terminal = new RecordingTerminal();
		const tui = new TuiAltScreen(terminal, false);

		const chatLine = new CountingLine("msg 1");
		const chat = new Container();
		chat.addChild(chatLine);
		const scroll = new ScrollView(chat, { follow: "end", primary: true });

		const footerLine = new CountingLine("12:00");
		const footerContainer = new Container();
		footerContainer.addChild(footerLine);

		const root = new VStack([
			{ component: scroll, basis: 0, grow: 1, minSize: 1 },
			{ component: footerContainer, basis: "auto", minSize: 1 },
		]);

		tui.setLayoutRoot(root);
		tui.start();
		tui.renderNow();

		chatLine.text = "msg 2";
		footerLine.text = "12:01";
		tui.requestComponentRender(footerLine);
		tui.requestRender();
		await flushRender();

		assert.equal(chatLine.renderCalls, 2, "full requestRender() must supersede targeted render");
		assert.equal(footerLine.renderCalls, 2);
		assert.equal(tui.getScreenLines().some((l) => l.includes("msg 2")), true);
		assert.equal(tui.getScreenLines()[terminal.rows - 1]?.includes("12:01"), true);

		tui.stop();
	});

	it("falls back safely to full render when a targeted component is inside a custom non-Container wrapper", async () => {
		const terminal = new RecordingTerminal();
		const tui = new TuiAltScreen(terminal, false);

		const chatLine = new CountingLine("chat");
		const scroll = new ScrollView(chatLine, { follow: "end", primary: true });

		const innerFooter = new CountingLine("12:00");
		const customWrapper: Component = {
			invalidate() {},
			render(width) {
				return innerFooter.render(width);
			},
		};

		const root = new VStack([
			{ component: scroll, basis: 0, grow: 1, minSize: 1 },
			{ component: customWrapper, basis: "auto", minSize: 1 },
		]);

		tui.setLayoutRoot(root);
		tui.start();
		tui.renderNow();

		innerFooter.text = "12:01";
		tui.requestComponentRender(innerFooter);
		await flushRender();

		assert.equal(innerFooter.renderCalls, 2, "custom wrapper must not drop updates");
		assert.equal(tui.getScreenLines()[terminal.rows - 1]?.includes("12:01"), true);

		tui.stop();
	});

	it("scopes focused component keyboard input and Loader ticks to their own subtrees", async () => {
		let onInputCb: ((data: string) => void) | undefined;
		class InputRecordingTerminal extends RecordingTerminal {
			override start(onInput: (data: string) => void, _onResize: () => void): void {
				onInputCb = onInput;
			}
		}
		const terminal = new InputRecordingTerminal();
		const tui = new TuiAltScreen(terminal, false);

		const chatLine = new CountingLine("transcript line 1");
		const chat = new Container();
		chat.addChild(chatLine);
		const scroll = new ScrollView(chat, { follow: "end", primary: true });

		const loader = new Loader(tui, (s) => s, (s) => s, "Working...");
		const statusContainer = new Container();
		statusContainer.addChild(loader);

		class TypingBox extends CountingLine {
			handleInput(data: string): void {
				this.text += data;
			}
		}
		const editor = new TypingBox("> ");
		const editorContainer = new Container();
		editorContainer.addChild(editor);

		const root = new VStack([
			{ component: scroll, basis: 0, grow: 1, minSize: 1 },
			{ component: statusContainer, basis: "auto", minSize: 1 },
			{ component: editorContainer, basis: "auto", minSize: 1 },
		]);

		tui.setLayoutRoot(root);
		tui.setFocus(editor);
		tui.start();
		tui.renderNow();

		assert.equal(chatLine.renderCalls, 1);
		assert.equal(editor.renderCalls, 1);

		let embeddedLoader: Loader | undefined;
		try {
			// Simulate typing 3 characters: transcript must stay cached (renderCalls === 1).
			onInputCb?.("a");
			await flushRender(5);
			onInputCb?.("b");
			await flushRender(5);
			onInputCb?.("c");
			await flushRender(5);

			assert.equal(chatLine.renderCalls, 1, "typing must not re-render unchanged transcript");
			assert.equal(editor.renderCalls, 4, "focused editor must re-render on each keystroke");
			assert.equal(tui.getScreenLines()[terminal.rows - 1]?.includes("> abc"), true);

			// Wait for at least one Loader spinner tick: transcript must still stay cached.
			await flushRender(110);
			assert.equal(chatLine.renderCalls, 1, "Loader spinner ticks must not re-render unchanged transcript");

			loader.stop();

			// Embedded Loader (not in any Container, e.g. rendered inside editor top border):
			// renderTarget routes construction and ticks to editorContainer without touching transcript.
			embeddedLoader = new Loader(tui, (s) => s, (s) => s, "Embedded...", { renderTarget: editor });
			const editorCallsBefore = editor.renderCalls;
			await flushRender(110);
			assert.equal(chatLine.renderCalls, 1, "embedded Loader ticks must not re-render unchanged transcript");
			assert.equal(editor.renderCalls > editorCallsBefore, true, "embedded Loader must re-render host editor");
		} finally {
			loader.stop();
			embeddedLoader?.stop();
			tui.stop();
		}
	});

	it("skips untouched historical children inside chatContainer when updating a streaming Container child", async () => {
		const terminal = new RecordingTerminal();
		const tui = new TuiAltScreen(terminal, false);

		const chat = new Container();
		const history: CountingLine[] = [];
		for (let i = 0; i < 100; i++) {
			const msg = new CountingLine(`history message ${i}`);
			history.push(msg);
			chat.addChild(msg);
		}

		// Active streaming message is itself a Container with an inner child (like AssistantMessageComponent).
		const streamingBody = new CountingLine("partial reply");
		const streamingMsg = new Container();
		streamingMsg.addChild(streamingBody);
		chat.addChild(streamingMsg);

		const doc = new Container();
		const header = new CountingLine("header");
		doc.addChild(header);
		doc.addChild(chat);
		const scroll = new ScrollView(doc, { follow: "end", primary: true });

		const footerLine = new CountingLine("12:00");
		const footerContainer = new Container();
		footerContainer.addChild(footerLine);

		const root = new VStack([
			{ component: scroll, basis: 0, grow: 1, minSize: 1 },
			{ component: footerContainer, basis: "auto", minSize: 1 },
		]);

		tui.setLayoutRoot(root);
		tui.start();
		tui.renderNow();

		assert.equal(header.renderCalls, 1);
		assert.equal(footerLine.renderCalls, 1);
		assert.equal(streamingBody.renderCalls, 1);
		for (const h of history) assert.equal(h.renderCalls, 1);

		// Stream 5 token updates to streamingMsg via requestComponentRender(streamingMsg).
		for (let k = 1; k <= 5; k++) {
			streamingBody.text = `partial reply token ${k}`;
			tui.requestComponentRender(streamingMsg);
			await flushRender(20);
		}

		assert.equal(header.renderCalls, 1, "document header must stay cached");
		assert.equal(footerLine.renderCalls, 1, "footer must stay cached");
		for (let i = 0; i < history.length; i++) {
			assert.equal(history[i]!.renderCalls, 1, `historical message ${i} must not re-render during streaming`);
		}
		assert.equal(streamingBody.renderCalls, 6, "streaming leaf Container must re-render its own child each update");
		assert.equal(tui.getScreenLines().some((l) => l.includes("partial reply token 5")), true);

		tui.stop();
	});

	it("evicts VStack dock when editor grows even under dual mountInteractiveTui membership, and exposes getActiveTargetedRender()", async () => {
		const terminal = new RecordingTerminal();
		const tui = new TuiAltScreen(terminal, false);

		const chatLine = new CountingLine("transcript");
		const chat = new Container();
		chat.addChild(chatLine);
		const doc = new Container();
		doc.addChild(chat);
		const scroll = new ScrollView(doc, { follow: "end", primary: true });

		class GrowingEditor implements Component {
			lines = ["> line 1"];
			renderCalls = 0;
			sawScope = false;
			invalidate(): void {}
			render(_width: number): string[] {
				this.renderCalls++;
				if (getActiveTargetedRender()?.leaves.has(this)) this.sawScope = true;
				return this.lines;
			}
		}
		const editor = new GrowingEditor();
		const editorContainer = new Container();
		editorContainer.addChild(editor);
		const footer = new CountingLine("footer");
		const footerContainer = new Container();
		footerContainer.addChild(footer);

		const dock = new VStack([
			{ component: editorContainer, shrink: 1, minSize: 1 },
			{ component: footerContainer, shrink: 1, minSize: 1 },
		]);
		const root = new VStack([
			{ component: scroll, basis: 0, grow: 1, shrink: 1, minSize: 1 },
			{ component: dock, basis: "auto", grow: 0, shrink: 1, minSize: 1 },
		]);

		// Mirror InteractiveMode.mountInteractiveTui: add containers to tui as well as dock!
		tui.addChild(doc);
		tui.addChild(editorContainer);
		tui.addChild(footerContainer);
		tui.setLayoutRoot(root);
		tui.start();
		tui.renderNow();

		assert.equal(chatLine.renderCalls, 1);

		// Editor wraps from 1 line to 2 lines: dock MUST be evicted so both lines appear,
		// while transcript stays completely cached.
		editor.lines = ["> line 1", "> line 2"];
		tui.requestComponentRender(editor);
		await flushRender(20);

		assert.equal(chatLine.renderCalls, 1, "transcript must stay cached when editor wraps");
		assert.equal(editor.sawScope, true, "getActiveTargetedRender() must be visible during targeted render");
		const screen = tui.getScreenLines();
		assert.equal(screen.some((l) => l.includes("> line 1")), true);
		assert.equal(screen.some((l) => l.includes("> line 2")), true);

		tui.stop();
	});
});
