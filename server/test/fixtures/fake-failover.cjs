const fs = require("node:fs");
const path = require("node:path");
const [mode, logFile, ...extra] = process.argv.slice(2);
const prompt = fs.readFileSync(0, "utf8");
const model = extra[extra.indexOf("--model") + 1] || null;
fs.appendFileSync(logFile, JSON.stringify({mode,model,prompt}) + "\n");
function execute() {
 if (mode === "quota-success") { console.log("You've hit your 5-hour limit"); return; }
 if (mode === "location-success") { console.log("⚠ FAILED_PRECONDITION (code 400): User location is not supported for the API use."); return; }
 if (mode === "quota" || (mode === "summary-quota" && prompt.includes("现在由你作为总负责人收尾")) || (mode === "model-quota" && model !== "working-model")) {
   fs.writeFileSync(path.join(process.cwd(), "partial-progress.txt"), "already completed before quota exhaustion");
   console.log("You've hit your 5-hour limit · resets later"); process.exitCode = 1;
 } else if (mode === "code-error") { console.log("TypeError: ordinary business logic error"); process.exitCode = 1; }
 else console.log("Completed safely: " + mode + " / " + model);
}
if (mode === "slow-quota") setTimeout(() => { console.log("insufficient_quota"); process.exitCode=1; }, 2500);
else execute();
