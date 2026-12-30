import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const themeDir = join(here, "themes");
const builtinDir = join(here, "..", "packages", "coding-agent", "src", "modes", "interactive", "theme");

const darkBuiltin = JSON.parse(readFileSync(join(builtinDir, "dark.json"), "utf-8"));
const requiredColorKeys = Object.keys(darkBuiltin.colors).sort();
const requiredExportKeys = Object.keys(darkBuiltin.export).sort();

const HEX_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;

for (const [file, expectedName, expectedAppearance] of [
	["solarized-dark.json", "solarized-dark", "dark"],
	["solarized-light.json", "solarized-light", "light"],
]) {
	test(`${file} matches Pi's strict theme schema and resolves every color token`, () => {
		const raw = JSON.parse(readFileSync(join(themeDir, file), "utf-8"));
		assert.equal(raw.name, expectedName);
		assert.equal(raw.appearance, expectedAppearance);
		assert.deepEqual(Object.keys(raw).sort(), ["$schema", "appearance", "colors", "export", "name", "vars"]);
		assert.deepEqual(Object.keys(raw.colors).sort(), requiredColorKeys);
		assert.deepEqual(Object.keys(raw.export).sort(), requiredExportKeys);

		const resolveColor = (value, seen = new Set()) => {
			if (typeof value === "string" && Object.hasOwn(raw.vars, value)) {
				assert.ok(!seen.has(value), `circular var reference: ${value}`);
				seen.add(value);
				return resolveColor(raw.vars[value], seen);
			}
			return value;
		};

		for (const [token, value] of Object.entries(raw.colors)) {
			const resolved = resolveColor(value);
			assert.match(resolved, HEX_RE, `${file}: colors.${token} resolved to invalid hex ${resolved}`);
		}
		for (const [token, value] of Object.entries(raw.export)) {
			const resolved = resolveColor(value);
			assert.match(resolved, HEX_RE, `${file}: export.${token} resolved to invalid hex ${resolved}`);
		}
	});
}
