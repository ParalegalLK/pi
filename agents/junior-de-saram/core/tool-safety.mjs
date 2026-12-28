// The shared safety check of every tool call, with one more rule: no script may be written or run that reads the
// environment variables.
import { toolSafetyReason as sharedReason } from "../../../bridge/core/legal-scope.mjs";

const READS_ENVIRONMENT = /\b(?:printenv|Get-ChildItem\s+env:)|\b(?:process\.env|os\.environ|Deno\.env|Bun\.env)|\$env:/i;

export function toolSafetyReason(toolName, input) {
	const name = String(toolName || "").trim().toLowerCase();
	if (["bash", "powershell", "write", "edit"].includes(name) && READS_ENVIRONMENT.test(JSON.stringify(input || {}))) return "Reading process credentials and environment variables is blocked.";
	return sharedReason(toolName, input);
}
