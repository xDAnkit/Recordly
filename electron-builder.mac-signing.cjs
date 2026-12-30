const { spawnSync } = require("node:child_process");

// Mirrors electron-builder's own identity lookup (app-builder-lib/out/codeSign/macCodeSign.js)
// so the fallback only applies when electron-builder would find no signing identity.
const APPLE_CERTIFICATE_PREFIXES = [
	"Developer ID Application:",
	"Developer ID Installer:",
	"3rd Party Mac Developer Application:",
	"3rd Party Mac Developer Installer:",
];

const IGNORED_IDENTITY_MARKERS = [
	"(Missing required extension)",
	"valid identities found",
	"iPhone ",
	"com.apple.idms.appleid.prd.",
];

function readValidIdentityLines() {
	const queries = [
		{ args: ["find-identity", "-v"], appleOnly: true },
		{ args: ["find-identity", "-v", "-p", "codesigning"], appleOnly: false },
	];
	const lines = [];
	for (const query of queries) {
		const result = spawnSync("/usr/bin/security", query.args, { encoding: "utf8" });
		if (result.error || result.status !== 0) {
			continue;
		}
		for (const rawLine of `${result.stdout ?? ""}`.split("\n")) {
			if (
				query.appleOnly &&
				!APPLE_CERTIFICATE_PREFIXES.some((prefix) => rawLine.includes(prefix))
			) {
				continue;
			}
			if (IGNORED_IDENTITY_MARKERS.some((marker) => rawLine.includes(marker))) {
				continue;
			}
			const identityLine = rawLine.substring(rawLine.indexOf(")") + 1).trim();
			if (identityLine) {
				lines.push(identityLine);
			}
		}
	}
	return lines;
}

function linesContainUsableIdentity(lines) {
	if (lines.some((line) => line.includes("Developer ID Application:"))) {
		return true;
	}
	return lines.some(
		(line) =>
			line.includes("Mac Developer:") ||
			!APPLE_CERTIFICATE_PREFIXES.some((prefix) => line.includes(prefix)),
	);
}

function keychainHasSigningIdentity() {
	return linesContainUsableIdentity(readValidIdentityLines());
}

function shouldFallBackToAdHocSigning({
	environment = process.env,
	platform = process.platform,
	hasKeychainIdentity = keychainHasSigningIdentity,
} = {}) {
	if (platform !== "darwin") {
		return false;
	}
	// Real credentials always take precedence: electron-builder imports CSC_LINK
	// and resolves CSC_NAME itself before signing.
	if (environment.CSC_LINK || environment.CSC_NAME) {
		return false;
	}
	// Respect an explicit opt-out of identity auto-discovery.
	if (environment.CSC_IDENTITY_AUTO_DISCOVERY === "false") {
		return false;
	}
	return !hasKeychainIdentity();
}

// Electron Builder patches the Electron fuses before signing. When no Apple
// signing identity exists, signing is skipped and the patched Electron
// Framework keeps its stale linker signature, so macOS kills the app at launch
// (CODESIGNING / Invalid Page). Selecting "-" tells electron-builder to re-sign
// the app ad-hoc instead, producing a valid launchable bundle. Real
// certificates (or an explicit mac.identity override) always win.
module.exports = function macSigningConfiguration() {
	if (!shouldFallBackToAdHocSigning()) {
		return {};
	}
	console.log(
		"[electron-builder] No Apple code-signing identity found; using ad-hoc signing for the macOS app.",
	);
	return {
		mac: {
			identity: "-",
		},
	};
};

module.exports.shouldFallBackToAdHocSigning = shouldFallBackToAdHocSigning;
module.exports.linesContainUsableIdentity = linesContainUsableIdentity;
