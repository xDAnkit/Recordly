import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";

const require = createRequire(import.meta.url);
const JSON5 = require("json5");
const macSigningConfiguration = require("../electron-builder.mac-signing.cjs");
const { linesContainUsableIdentity, shouldFallBackToAdHocSigning } = macSigningConfiguration;

describe("electron-builder macOS signing fallback", () => {
	it("treats Developer ID Application, Mac Developer, and custom certificates as usable identities", () => {
		expect(linesContainUsableIdentity([])).toBe(false);
		expect(
			linesContainUsableIdentity(['ABC "Developer ID Application: Recordly (TEAM123)"']),
		).toBe(true);
		expect(linesContainUsableIdentity(['ABC "Mac Developer: Local (TEAM123)"'])).toBe(true);
		expect(linesContainUsableIdentity(['ABC "Local Self-Signed"'])).toBe(true);
	});

	it("does not treat MAS-only certificates as usable mac identities", () => {
		expect(
			linesContainUsableIdentity([
				'ABC "3rd Party Mac Developer Application: Recordly (TEAM123)"',
			]),
		).toBe(false);
	});

	it("falls back to ad-hoc signing only on macOS without credentials or keychain identities", () => {
		const noIdentity = () => false;
		expect(
			shouldFallBackToAdHocSigning({
				platform: "darwin",
				environment: {},
				hasKeychainIdentity: noIdentity,
			}),
		).toBe(true);
		expect(
			shouldFallBackToAdHocSigning({
				platform: "darwin",
				environment: { CSC_LINK: "/tmp/cert.p12" },
				hasKeychainIdentity: noIdentity,
			}),
		).toBe(false);
		expect(
			shouldFallBackToAdHocSigning({
				platform: "darwin",
				environment: { CSC_NAME: "Developer ID Application: Recordly (TEAM123)" },
				hasKeychainIdentity: noIdentity,
			}),
		).toBe(false);
		expect(
			shouldFallBackToAdHocSigning({
				platform: "darwin",
				environment: { CSC_IDENTITY_AUTO_DISCOVERY: "false" },
				hasKeychainIdentity: noIdentity,
			}),
		).toBe(false);
		expect(
			shouldFallBackToAdHocSigning({
				platform: "darwin",
				environment: {},
				hasKeychainIdentity: () => true,
			}),
		).toBe(false);
		expect(
			shouldFallBackToAdHocSigning({
				platform: "win32",
				environment: {},
				hasKeychainIdentity: noIdentity,
			}),
		).toBe(false);
	});

	it("registers the fallback as the base electron-builder config parent", async () => {
		const base = JSON5.parse(
			await readFile(new URL("../electron-builder.json5", import.meta.url), "utf8"),
		);
		expect(base.extends).toBe("./electron-builder.mac-signing.cjs");
	});
});
