import readline from "node:readline";
import { createSkillFileHandler, loadSkillReadGrants, SKILL_GRANTS_ENV } from "./skillFiles.ts";

// Persisted/global MCP configs contain only this registry path, never a reusable access_id.
const handle = createSkillFileHandler(id => loadSkillReadGrants(process.env[SKILL_GRANTS_ENV] ?? "", id));
const input = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
input.on("line", line => {
  try {
    const message = JSON.parse(line);
    void handle(message).then(reply => { if (reply) process.stdout.write(`${JSON.stringify(reply)}\n`); });
  } catch {
    process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Invalid JSON" } })}\n`);
  }
});
