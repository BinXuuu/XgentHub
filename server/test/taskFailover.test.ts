import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { setupIsolatedDb, waitFor } from "./helpers/testEnv.ts";
const env = setupIsolatedDb("task-failover");
const { db } = await import("../src/db/index.ts");
const { taskManager } = await import("../src/services/taskManager.ts");
const { createWorkspace } = await import("../src/services/workspaceService.ts");
const { createCustomAgent } = await import("../src/services/customAgentService.ts");
const { listSubtasks, listTaskRuns } = await import("../src/services/coreModelService.ts");
const { classifyFailoverError, validateFailoverPolicy, readFailoverState, parseFailoverPolicy } = await import("../src/services/taskFailoverService.ts");
const { rememberQuotaText, clearQuotaCacheForTests } = await import("../src/services/quotaPriorityService.ts");
const { waitForSnapshotsIdle } = await import("../src/services/workspaceSnapshotService.ts");
const fixture = path.resolve(import.meta.dirname, "fixtures/fake-failover.cjs");
let counter=0;
function agent(mode: string) {
 const log = path.join(env.root, `agent-${counter++}.jsonl`);
 const a = createCustomAgent({template:"cli",name:`failover-${counter}`,command:process.execPath,argsTemplate:`"${fixture}" ${mode} "${log}"`,stdinTemplate:"{prompt}",modelArgTemplate:"--model {model}"});
 return {...a,log};
}
function start(mode: string, policy: any, source: ReturnType<typeof agent>, root = agent("ok")) {
 const dir=path.join(env.root,`ws-${counter++}`);fs.mkdirSync(dir);
 const workspace=createWorkspace({name:"Failover Workspace",path:dir,allowedAgentKinds:["custom-cli"]});
 const task=taskManager.createTask({agentId:root.id,workspaceId:workspace.id,title:"额度中断接续",prompt:"原始需求",permissionMode:"supervised",autoAdvancePlan:true,failoverPolicy:policy,multiAgentPlan:{prompt:"原始需求",source:"llm",plannerAgentId:root.id,reasoning:"test",warnings:[],subtasks:[
 {index:1,title:"额度中断步骤",description:"",dependsOn:[],targetAgentId:source.id,skillIds:[],prompt:"只完成分配的工作，不重复已完成操作"},
 {index:2,title:"独立完成步骤",description:"",dependsOn:[],targetAgentId:root.id,skillIds:[],prompt:"独立步骤只执行一次"},
 {index:3,title:"后续依赖步骤",description:"",dependsOn:[1],targetAgentId:root.id,skillIds:[],prompt:"消费前一步结果"},
 ]},actor:"test"});
 return {task,root,dir,workspace};
}
function terminal(id: string) { return waitFor(()=>{const t=taskManager.getTask(id);return t && ["done","review","failed","stopped"].includes(t.status) && listTaskRuns(id).every(run=>run.finishedAt) ? t : null;},{timeoutMs:20000}); }
function entries(log: string) { return fs.existsSync(log)?fs.readFileSync(log,"utf8").trim().split("\n").filter(Boolean).map(line=>JSON.parse(line)):[]; }
after(async()=>{await new Promise(resolve=>setTimeout(resolve,300));await waitForSnapshotsIdle();db.close();env.cleanup();});

test("quota errors are distinct from code errors and configuration is an explicit whitelist",()=>{
 for(const text of ["You've hit your 5-hour limit","You’ve hit your usage limit","You exceeded your current quota","insufficient_quota","额度耗尽"]) assert.equal(classifyFailoverError(text)?.kind,"quota");
 assert.equal(classifyFailoverError("TypeError: a coding defect"),null);
 assert.equal(classifyFailoverError("HTTP 429 Too Many Requests")?.kind,"rate_limit");
 assert.equal(classifyFailoverError("Verification Required")?.kind,"authentication");
 assert.equal(classifyFailoverError("model_not_found")?.kind,"model");
 const workspace=createWorkspace({name:"validation",path:env.root,allowedAgentKinds:["custom-cli"]});
 assert.throws(()=>validateFailoverPolicy({mode:"auto",targets:[],maxSwitches:2},workspace),/至少授权/);
 assert.throws(()=>validateFailoverPolicy({mode:"auto",targets:[{agentId:"mock",model:null}],maxSwitches:2},workspace),/未授权/);
 assert.equal(validateFailoverPolicy({mode:"manual",targets:[{agentId:"removed-agent",model:null}],maxSwitches:2},workspace).mode,"manual","turning auto off remains possible after an Agent is deleted");
});

test("quota mid-step switches only the authorized step, hands over progress, then completes dependencies and summary",async()=>{
 const source=agent("quota"),backup=agent("ok"),root=agent("summary-quota");
 const {task,dir}=start("quota",{mode:"auto",targets:[{agentId:backup.id,model:"working-model"}],maxSwitches:2},source,root);
 const done=await terminal(task.id);assert.ok(["review","done"].includes(done.status));
 const runs=listTaskRuns(task.id),steps=listSubtasks(task.id);
 const target=steps.find(s=>s.title==="额度中断步骤")!;
 const attempts=runs.filter(run=>run.subtaskId===target.id);
 assert.deepEqual(attempts.map(run=>run.agentId),[source.id,backup.id], JSON.stringify({status:done.status,steps:steps.map(s=>({title:s.title,status:s.status,agent:s.assignedAgentId})),messages:taskManager.listMessages(task.id).filter(m=>m.role!=="user").map(m=>m.content)}));
 assert.equal(attempts[1].model,"working-model");
 assert.equal(fs.readFileSync(path.join(dir,"partial-progress.txt"),"utf8"),"already completed before quota exhaustion");
 const request=entries(backup.log).find(row=>row.prompt.includes("接续交接"));
 assert.match(request.prompt,/只完成分配的工作/);assert.match(request.prompt,/先检查工作区现状/);assert.match(request.prompt,/不要重复执行/);
 assert.equal(runs.filter(run=>run.subtaskId===steps.find(s=>s.title==="独立完成步骤")?.id).length,1);
 const summary=steps.find(s=>s.plannedPrompt==="__xgent_plan_summary__")!;
 assert.equal(summary.assignedAgentId,backup.id,"summary itself can use an authorized fallback");
 assert.ok(steps.filter(s=>s.parentSubtaskId).every(s=>["review","done"].includes(s.status)));
 assert.equal(taskManager.getTask(task.id)?.permissionMode,"supervised");
 assert.ok(readFailoverState(target.id).switches===1);
});

test("manual mode shows a switch hint without calling the authorized backup",async()=>{
 const source=agent("quota"),backup=agent("ok");const {task}=start("quota",{mode:"manual",targets:[{agentId:backup.id,model:null}],maxSwitches:2},source);
 const done=await terminal(task.id);assert.equal(done.status,"failed");
 assert.equal(entries(backup.log).length,0);
 assert.match(taskManager.listMessages(task.id).map(m=>m.content).join("\n"),/选择其他 Agent \/ 模型/);
});

test("switch budget is bounded, exhausted targets are not cycled and no outside Agent is invoked",async()=>{
 const source=agent("quota"),one=agent("quota"),two=agent("ok");
 const {task}=start("quota",{mode:"auto",targets:[{agentId:one.id,model:"one"},{agentId:two.id,model:"two"}],maxSwitches:1},source);
 assert.equal((await terminal(task.id)).status,"failed");
 assert.equal(entries(one.log).length,1);assert.equal(entries(two.log).length,0);
 assert.match(taskManager.listMessages(task.id).map(m=>m.content).join("\n"),/自动切换上限/);
});

test("ordinary code errors never trigger automatic model switching",async()=>{
 const source=agent("code-error"),backup=agent("ok");const {task}=start("code-error",{mode:"auto",targets:[{agentId:backup.id,model:null}],maxSwitches:2},source);
 assert.equal((await terminal(task.id)).status,"failed");assert.equal(entries(backup.log).length,0);
});

test("an explicitly authorized alternate model on the same Agent can continue",async()=>{
 const source=agent("model-quota");const {task}=start("model-quota",{mode:"auto",targets:[{agentId:source.id,model:"working-model"}],maxSwitches:1},source);
 assert.ok(["review","done"].includes((await terminal(task.id)).status));
 const attempts=listTaskRuns(task.id).filter(r=>r.agentId===source.id);
 assert.equal(attempts.length,2);assert.equal(attempts[1].model,"working-model");
});

test("user stop prevents automatic continuation",async()=>{
 const source=agent("slow-quota"),backup=agent("ok");const {task}=start("slow-quota",{mode:"auto",targets:[{agentId:backup.id,model:null}],maxSwitches:2},source);
 await waitFor(()=>listTaskRuns(task.id).find(r=>r.agentId===source.id && r.status==="running")??null,{timeoutMs:10000});
 await taskManager.stopTask(task.id,"test");await terminal(task.id);
 assert.equal(entries(backup.log).length,0);assert.equal(taskManager.getTask(task.id)?.autoAdvancePlan,false);
});


test("a CLI returning only a quota rejection with exit zero cannot be treated as completed",async()=>{
 const source=agent("quota-success"),backup=agent("ok");
 const {task}=start("quota-success",{mode:"auto",targets:[{agentId:backup.id,model:"working-model"}],maxSwitches:1},source);
 assert.ok(["review","done"].includes((await terminal(task.id)).status));
 assert.equal(listTaskRuns(task.id).find(run=>run.agentId===source.id)?.status,"failed");
 assert.equal(entries(backup.log).length,1);
});

test("revoking automatic authorization while a run is in progress prevents switching",async()=>{
 const source=agent("slow-quota"),backup=agent("ok");
 const {task}=start("slow-quota",{mode:"auto",targets:[{agentId:backup.id,model:null}],maxSwitches:2},source);
 await waitFor(()=>listTaskRuns(task.id).find(run=>run.agentId===source.id && run.status==="running")??null,{timeoutMs:10000});
 taskManager.setFailoverPolicy(task.id,{mode:"manual",targets:[],maxSwitches:2},"test");
 assert.equal((await terminal(task.id)).status,"failed");
 assert.equal(entries(backup.log).length,0);
 const row=db.prepare("SELECT failover_policy FROM tasks WHERE id=?").get(task.id) as any;
 assert.equal(JSON.parse(row.failover_policy).mode,"manual");
});


test("a queued durable fallback cannot run after its target authorization is removed",async()=>{
 const source=agent("quota"),backup=agent("ok");
 const {task}=start("quota",{mode:"manual",targets:[],maxSwitches:2},source);
 await terminal(task.id);
 const failed=listSubtasks(task.id).find(step=>step.title==="额度中断步骤")!;
 const oldRun=listTaskRuns(task.id).find(run=>run.subtaskId===failed.id)!;
 db.prepare("UPDATE subtasks SET status='queued', assigned_agent_id=?, model=?, failover_state=? WHERE id=?").run(backup.id,"queued-model",JSON.stringify({switches:1,attempted:[],sourceRunId:oldRun.id,handledRunId:oldRun.id,reason:"额度不足"}),failed.id);
 taskManager.setAutoAdvancePlan(task.id,false,"test");
 taskManager.setFailoverPolicy(task.id,{mode:"manual",targets:[],maxSwitches:2},"test");
 taskManager.setAutoAdvancePlan(task.id,true,"test");
 assert.equal(entries(backup.log).length,0);
 assert.equal(listSubtasks(task.id).find(step=>step.id===failed.id)?.status,"failed");
 assert.match(taskManager.listMessages(task.id).map(message=>message.content).join("\n"),/自动接续授权已变更/);
});


test("a provider location refusal cannot count as completed and uses only authorized fallback",async()=>{
 const source=agent("location-success"),backup=agent("ok");
 const {task}=start("location-success",{mode:"auto",targets:[{agentId:backup.id,model:"working-model"}],maxSwitches:1},source);
 assert.ok(["review","done"].includes((await terminal(task.id)).status));
 const rejected=listTaskRuns(task.id).find(run=>run.agentId===source.id)!;
 assert.equal(rejected.status,"failed");
 assert.match(rejected.error || "",/地区或账号资格/);
 assert.equal(entries(backup.log).length,1);
});

function startPlain(main: ReturnType<typeof agent>, policy: any) {
 const dir=path.join(env.root,`ws-${counter++}`);fs.mkdirSync(dir);
 const workspace=createWorkspace({name:"Coordinator Workspace",path:dir,allowedAgentKinds:["custom-cli"]});
 return taskManager.createTask({agentId:main.id,workspaceId:workspace.id,title:"总管家额度中断",prompt:"",permissionMode:"supervised",failoverPolicy:policy,actor:"test"});
}

test("coordinator failover: the main Agent running out of quota hands off to the next authorized one, with the earlier conversation",async()=>{
 const main=agent("quota"),backup=agent("ok");
 const other=agent("ok");
 // 子 Agent 名单和总管家名单不一样：总管家只在自己的名单里换
 const task=startPlain(main,{mode:"manual",targets:[{agentId:other.id,model:null}],coordinatorTargets:[{agentId:main.id,model:null},{agentId:backup.id,model:"working-model"}],maxSwitches:2});
 taskManager.sendMessage(task.id,"检查这个文件项目的进度",[],"test");
 await waitFor(()=>entries(backup.log).length?true:null,{timeoutMs:20000,description:"backup called"});
 await terminal(task.id);
 const request=entries(backup.log)[0];
 assert.equal(request.model,"working-model");
 assert.match(request.prompt,/【用户】检查这个文件项目的进度/);
 assert.match(request.prompt,/没能做完/);
 assert.equal(taskManager.getTask(task.id)?.agentId,backup.id,"the task now belongs to the backup Agent");
 assert.match(taskManager.listMessages(task.id).map(m=>m.content).join("\n"),/已自动换成/);
 assert.equal(entries(other.log).length,0,"the sub-Agent list is not used for the coordinator");
});

test("coordinator failover is off while the coordinator's own list is empty, even if the sub-Agent list auto-switches",async()=>{
 const main=agent("quota"),backup=agent("ok");
 const task=startPlain(main,{mode:"auto",coordinatorTargets:[],targets:[{agentId:backup.id,model:null}],maxSwitches:2});
 taskManager.sendMessage(task.id,"做点什么",[],"test");
 assert.equal((await terminal(task.id)).status,"failed");
 assert.equal(entries(backup.log).length,0);
});

test("old policies with the single coordinator switch keep working: the coordinator list is the old shared list; big lists are accepted",()=>{
 const old=parseFailoverPolicy(JSON.stringify({mode:"auto",coordinator:true,targets:[{agentId:"a",model:null}],maxSwitches:2}));
 assert.deepEqual(old.coordinatorTargets,[{agentId:"a",model:null}]);
 assert.deepEqual(parseFailoverPolicy(JSON.stringify({mode:"manual",targets:[],maxSwitches:2})).coordinatorTargets,[]);
 const many=Array.from({length:162},(_,i)=>({agentId:"a",model:`m${i}`}));
 assert.equal(parseFailoverPolicy(JSON.stringify({mode:"auto",targets:many,maxSwitches:2})).targets.length,162);
});

// 「按额度排序」实测：真的起命令行进程、真的报额度用完，额度文字用和各 Agent 读到的同一种格式喂进去
function bjTime(offsetMs: number) {
 const p=Object.fromEntries(new Intl.DateTimeFormat("en-CA",{timeZone:"Asia/Shanghai",year:"numeric",month:"2-digit",day:"2-digit",hour:"2-digit",minute:"2-digit",hourCycle:"h23"}).formatToParts(new Date(Date.now()+offsetMs)).map(x=>[x.type,x.value]));
 return {codex:`${p.year}/${p.month}/${p.day} ${p.hour}:${p.minute}`,claude:`${Number(p.month)}月${Number(p.day)}日 ${p.hour}:${p.minute}（Asia/Shanghai）`};
}
const DAY=86_400_000;

test("order by quota: a split step hands over to the account whose quota resets first, not the first one in the list",async()=>{
 clearQuotaCacheForTests();
 const source=agent("quota"),late=agent("ok"),early=agent("ok");
 rememberQuotaText(late.id,`本周额度：剩余 80%，${bjTime(10*DAY).codex} 重置`);
 rememberQuotaText(early.id,`当前会话：剩余 70%，${bjTime(DAY/24).claude} 重置\n本周额度：剩余 60%，${bjTime(DAY).claude} 重置`);
 const {task}=start("quota",{mode:"auto",orderByQuota:true,targets:[{agentId:late.id,model:null},{agentId:early.id,model:null}],maxSwitches:2},source);
 assert.ok(["review","done"].includes((await terminal(task.id)).status));
 assert.equal(entries(early.log).filter(r=>r.prompt.includes("接续交接")).length,1,"the account resetting tomorrow takes over");
 assert.equal(entries(late.log).length,0,"the account resetting in 10 days is left alone");
 assert.match(taskManager.listMessages(task.id).map(m=>m.content).join("\n"),new RegExp(`已自动切换至 ${early.name}`));
});

test("order by quota off: the same quota data, but the list order is kept",async()=>{
 clearQuotaCacheForTests();
 const source=agent("quota"),late=agent("ok"),early=agent("ok");
 rememberQuotaText(late.id,`本周额度：剩余 80%，${bjTime(10*DAY).codex} 重置`);
 rememberQuotaText(early.id,`本周额度：剩余 60%，${bjTime(DAY).codex} 重置`);
 const {task}=start("quota",{mode:"auto",targets:[{agentId:late.id,model:null},{agentId:early.id,model:null}],maxSwitches:2},source);
 assert.ok(["review","done"].includes((await terminal(task.id)).status));
 assert.equal(entries(late.log).filter(r=>r.prompt.includes("接续交接")).length,1);
 assert.equal(entries(early.log).length,0);
});

test("order by quota for the coordinator: an account almost out of quota goes last, one with unknown quota after subscriptions",async()=>{
 clearQuotaCacheForTests();
 const main=agent("quota"),low=agent("ok"),unknown=agent("ok"),good=agent("ok");
 rememberQuotaText(low.id,`当前会话：剩余 5%，${bjTime(DAY/24).codex} 重置\n本周额度：剩余 90%，${bjTime(DAY).codex} 重置`);
 rememberQuotaText(good.id,`本周额度：剩余 50%，${bjTime(5*DAY).codex} 重置`);
 const task=startPlain(main,{mode:"manual",targets:[],orderByQuota:true,coordinatorTargets:[{agentId:main.id,model:null},{agentId:low.id,model:null},{agentId:unknown.id,model:null},{agentId:good.id,model:null}],maxSwitches:2});
 taskManager.sendMessage(task.id,"检查进度",[],"test");
 await waitFor(()=>entries(good.log).length?true:null,{timeoutMs:20000,description:"good called"});
 await terminal(task.id);
 assert.equal(taskManager.getTask(task.id)?.agentId,good.id);
 assert.equal(entries(low.log).length,0,"the account with 5% left is not picked while others are available");
 assert.equal(entries(unknown.log).length,0,"unknown quota ranks after a subscription with quota");
 clearQuotaCacheForTests();
});
