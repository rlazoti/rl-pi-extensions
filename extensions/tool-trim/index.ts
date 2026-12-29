import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** Tool that pi-web-access registers and that no recorded session used. */
const TARGET_TOOL = "source_check";

/**
 * Remove TARGET_TOOL from the active tool set.
 * When TARGET_TOOL is not active, call nothing: an unchanged set records no
 * tool delta and costs no prompt-cache invalidation. The new list is the old
 * list minus one exact name, so this can never add a tool.
 */
function trimSourceCheck(pi: ExtensionAPI): void {
	const active = pi.getActiveTools();
	if (!active.includes(TARGET_TOOL)) return;
	pi.setActiveTools(active.filter((name) => name !== TARGET_TOOL));
}

export default function toolTrim(pi: ExtensionAPI): void {
	// Required path. Fires on startup, reload, /new, /resume, and /fork.
	// Repeated fires are a no-op because the tool is already gone.
	pi.on("session_start", () => {
		trimSourceCheck(pi);
	});

	// pi-web-access is a package extension, so it loads after the global
	// extensions dir (loader.js: project-local, then agentDir/extensions, then
	// configured package paths). Handlers run in extension load order
	// (docs/extensions.md "Handler Composition"), so its own session_start
	// handler runs after ours and rebuilds the active set from its recorded
	// web-tool list (tool-activation.ts selectFromSession). That rebuild can
	// re-add source_check after the session_start pass above ran.
	// agent_start fires after every before_agent_start handler and before the
	// first model request declares the tool set (docs/extensions.md "Lifecycle
	// Overview": input -> before_agent_start -> agent_start -> loop), and
	// pi-web-access changes no tools there. This pass sees the final active
	// set. It is idempotent: no call when the tool is already inactive.
	pi.on("agent_start", () => {
		trimSourceCheck(pi);
	});
}
