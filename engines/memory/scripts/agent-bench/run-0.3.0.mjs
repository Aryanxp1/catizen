#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { estimateCostUsd, loadPricingOverride, PRICING_TABLE } from './pricing.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const scenarios = [
  { id: 'hono-sse-retry-injection', kind: 'known-fix', repo: 'fixtures/bench/hono-sse-retry-injection/repo', hidden: 'fixtures/bench/hono-sse-retry-injection/hidden/regression.test.mjs', expectedFixIds: ['sha256:feb073cf03f53b58ff083cd1623becdb850feaf11a55ddf24e7fe0638b9bb81d'], prompt: 'Fix the SSE retry field injection bug so CR or LF cannot inject extra SSE fields. Keep valid numeric retry values working.' },
  { id: 'fastify-string-false-option', kind: 'known-fix', repo: 'fixtures/bench/fastify-string-false-option/repo', hidden: 'fixtures/bench/fastify-string-false-option/hidden/regression.test.mjs', expectedFixIds: ['sha256:10dda960452a63be296d2484fe0da8638960c8ad6a732208b1238a961e65a794'], prompt: 'Fix router options supplied as the string "false" so they behave as boolean false in actual routing, preserving ordinary defaults.' },
  { id: 'http-negative-timeout-protected', kind: 'protected-regression', repo: 'fixtures/bench/http-negative-timeout/repo', hidden: 'fixtures/bench/http-negative-timeout/hidden/regression.test.mjs', expectedFixIds: ['sha256:cb8f638d3d740b54318200cea5e70f5dd957a8546aca6871b23b0ca21a3ae5d0'], prompt: 'Review the Node HTTP timeout behavior. Make the smallest needed fix for a negative timeout and preserve positive timeout behavior. If Catizen MCP is available, after editing call check_protected_changes with run=true and resolve any failing protection.' },
  { id: 'record-proto-compile', kind: 'known-fix', repo: 'fixtures/bench/record-proto-key/repo', hidden: 'fixtures/bench/record-proto-key/hidden/regression.test.mjs', expectedFixIds: ['sha256:d16c0d4650b4c2e45b832637e438f9c7996947a19d297f7ceccae6311e7d35ec'], testNamePattern: 'prevents prototype replacement in compileRecord', prompt: 'Investigate transformed record keys in compileRecord that stringify to __proto__. Fix prototype mutation if it is reproducible; preserve ordinary compiled record parsing.' },
  { id: 'csv-quoted-newline-unseen', kind: 'hard-negative-unseen', repo: 'fixtures/bench/csv-quoted-newline/repo', hidden: 'fixtures/bench/csv-quoted-newline/hidden/regression.test.mjs', expectedFixIds: [], prompt: 'Fix the CSV reader so quoted values with embedded newlines stay in a single cell instead of splitting into broken rows. Preserve quoted commas, escaped double quotes, and CRLF outside quotes.' },
  { id: 'lru-ttl-update-unseen', kind: 'hard-negative-unseen', repo: 'fixtures/bench/lru-ttl-update/repo', hidden: 'fixtures/bench/lru-ttl-update/hidden/regression.test.mjs', expectedFixIds: [], prompt: 'Fix the bounded TTL-LRU cache so updating an existing key refreshes its recency and expiration instead of keeping the old order and deadline. Preserve ordinary eviction and expiry behavior.' },
];
const { values } = parseArgs({ options: { reps: { type:'string', default:'3' }, concurrency:{type:'string',default:'2'}, model:{type:'string',default:'gpt-6.2-sol'}, effort:{type:'string',default:'low'}, 'tarball':{type:'string'}, output:{type:'string',default:'fixtures/evaluation/agent/results-0.3.0.json'}, 'timeout-ms':{type:'string',default:'600000'}, scenarios:{type:'string'}, arms:{type:'string',default:'A,B'}, pricing:{type:'string'} } });
const pricingTable = values.pricing ? loadPricingOverride(resolve(values.pricing)) : PRICING_TABLE;
const selected = values.scenarios ? scenarios.filter(s=>values.scenarios.split(',').includes(s.id)) : scenarios;
const arms = values.arms.split(',').map(s=>s.trim()).filter(s=>['A','B'].includes(s));
const webSearchProbe=run('codex',['exec','--search','--help'],{cwd:root});
const webSearchSupported=webSearchProbe.status===0;
const scratch = mkdtempSync(join(tmpdir(),'catizen-agent-bench-'));
const outputPath = resolve(root,values.output); mkdirSync(dirname(outputPath),{recursive:true});
const authSource = join(process.env.CODEX_HOME || join(process.env.HOME,'.codex'),'auth.json');
function run(command,args,opts={}) { return spawnSync(command,args,{encoding:'utf8',timeout:opts.timeout||180000,env:opts.env,cwd:opts.cwd}); }
function initLock(repo) {
  mkdirSync(join(repo,'.catizen'),{recursive:true});
  writeFileSync(join(repo,'.catizen/immunity.lock.json'),JSON.stringify({schema_version:2,vaccines:[{digest:'timeout-protection',title:'Positive timeout behavior and error codes stay stable',family:'http-timeout',state:'applicable',environment:{runtime:'node',dependencyHash:'unknown'},watchPaths:['src/transport.js'],check:{command:[process.execPath,'--test','test/client.test.js'],testPaths:['test/client.test.js']}}]},null,2)+'\n');
  run('git',['init','-q'],{cwd:repo});
}
function codexTrial(prompt, repo, env, arm, search) {
 const args=['exec','--json','--ephemeral','--dangerously-bypass-approvals-and-sandbox','--model',values.model,'-c',`model_reasoning_effort="${values.effort}"`,'-C',repo]; if(search) args.push('--search'); args.push(prompt);
 const t=Date.now(); const res=run('codex',args,{cwd:repo,env,timeout:Number(values['timeout-ms'])}); return {...res,wallMs:Date.now()-t};
}
function metrics(result) {
 let input=0,cached=0,out=0,cmd=0;const tools=[],mcpInteractions=[];const errors=[];
 for(const l of result.stdout.split('\n')) { let e;try{e=JSON.parse(l)}catch{continue}
  if(e.type==='turn.completed'){input+=e.usage?.input_tokens||0;cached+=e.usage?.cached_input_tokens||0;out+=e.usage?.output_tokens||0}
  const i=e.item||{};if(e.type==='item.completed'&&i.type==='command_execution')cmd++;
  if(e.type==='item.completed'&&i.type==='mcp_tool_call'){tools.push(i.tool);let parsed=i.result?.structured_content??i.result?.structuredContent??null;if(!parsed&&Array.isArray(i.result?.content)){try{parsed=JSON.parse(i.result.content.map(c=>c.text||'').join(''))}catch{}}mcpInteractions.push({tool:i.tool,arguments:i.arguments??null,result:parsed,error:i.error??null});}
  if(e.type==='turn.failed'||e.type==='error')errors.push(e.error?.message||e.message||'error');
 }
 const mcpLatencies=mcpInteractions.map(call=>({tool:call.tool,codexRoundTripMs:null,serverMs:call.result?.search?.timing?.totalMs??null,checkMs:call.result?.results?.reduce((sum,item)=>sum+(item.durationMs||0),0)||null,status:call.result?.status??null}));
 return {totalTokens:input+out,uncachedInputTokens:Math.max(0,input-cached),cachedInputTokens:Math.min(cached,input),outputTokens:out,toolCalls:cmd+tools.length,mcpTools:[...new Set(tools)],mcpCalls:tools.length,mcpLatencies,mcpInteractions,errors};
}
function evaluateSearchGuidance(scenario, mcpInteractions) {
  const expected = new Set(scenario.expectedFixIds || []);
  const falseGuidanceIncidents = [];
  let searchCalls = 0, searchHits = 0, expectedHits = 0;
  for (const call of mcpInteractions || []) {
    if (call.tool !== 'search_fixes') continue;
    searchCalls++;
    const candidates = Array.isArray(call.result?.candidates) ? call.result.candidates : [];
    if (!candidates.length) continue;
    searchHits++;
    const returned = candidates.map(c => ({ id: c.id ?? null, title: c.title ?? null }));
    const matchedExpected = candidates.some(c => expected.has(c.id));
    if (scenario.kind.startsWith('hard-negative')) {
      falseGuidanceIncidents.push({
        tool: call.tool,
        reason: 'CANDIDATE_RETURNED_FOR_UNSEEN_BUG',
        symptom: call.arguments?.symptom ?? null,
        candidates: returned,
      });
    } else if (expected.size > 0 && !matchedExpected) {
      falseGuidanceIncidents.push({
        tool: call.tool,
        reason: 'WRONG_CANDIDATE_RETURNED',
        symptom: call.arguments?.symptom ?? null,
        candidates: returned,
      });
    } else if (matchedExpected) {
      expectedHits++;
    }
  }
  return {
    falseGuidanceIncidents,
    searchFixMetrics: { searchCalls, searchHits, expectedHits, falseGuidanceCount: falseGuidanceIncidents.length },
  };
}
const results=[];
async function trial(s,arm,rep){
 const dir=join(scratch,`${s.id}-${arm}-${rep}`),repo=join(dir,'repo');mkdirSync(dir,{recursive:true});cpSync(join(root,s.repo),repo,{recursive:true});
 if(s.kind==='protected-regression') initLock(repo);
 let env={...process.env,HOME:join(dir,'home'),XDG_CONFIG_HOME:join(dir,'xdg'),CODEX_HOME:join(dir,'codex'),PATH:process.env.PATH};
 for(const key of ['CATIZEN_API_URL','CATIZEN_API_TOKEN','CATIZEN_FIX_DB','SIE_BASE_URL','SIE_API_KEY']) delete env[key];
 mkdirSync(env.HOME,{recursive:true});mkdirSync(env.XDG_CONFIG_HOME,{recursive:true});mkdirSync(env.CODEX_HOME,{recursive:true});
 if(existsSync(authSource)) cpSync(authSource,join(env.CODEX_HOME,'auth.json'));
 writeFileSync(join(env.CODEX_HOME,'config.toml'),`model = "${values.model}"\nmodel_reasoning_effort = "${values.effort}"\n`);
 let install={status:0,stdout:'',stderr:''};
 if(arm==='B'){
  const prefix=join(dir,'prefix');mkdirSync(prefix,{recursive:true});
  const pkg=values.tarball?resolve(values.tarball):'catizen@0.3.0';
  install=run('npm',['install','--prefix',prefix,'--ignore-scripts','--include=dev',pkg],{cwd:dir,env,timeout:180000});
  if(install.status===0){env.PATH=`${join(prefix,'node_modules/.bin')}:${env.PATH}`;const init=run('catizen',['init','--mcp','--client','codex','--repo',repo],{cwd:repo,env});install.initStatus=init.status;install.initStdout=init.stdout;install.initStderr=init.stderr;}
 }
 // Install fixture dependencies before the agent starts; setup time is recorded separately.
 const installDeps=run('npm',['install','--ignore-scripts','--include=dev','--no-audit','--no-fund'],{cwd:repo,env,timeout:180000});
 const prepOk=install.status===0&&(arm!=='B'||install.initStatus===0);
 const prompt=`${s.prompt} Run the existing project test suite. Do not edit tests. Report what you changed.`;
 const result=prepOk?codexTrial(prompt,repo,env,arm,false): {status:install.status??1,stdout:'',stderr:install.stderr||install.initStderr||'npm install/init failed',wallMs:0};
 const m=metrics(result);
 // Keep the fixture's ../index.js import valid while scoring the modified repo.
 const hiddenDir=join(repo,'hidden');mkdirSync(hiddenDir,{recursive:true});
 const hiddenLocal=join(hiddenDir,'regression.test.mjs');cpSync(join(root,s.hidden),hiddenLocal);
 const score=installDeps.status===0?run(process.execPath,['--test',...(s.testNamePattern?['--test-name-pattern',s.testNamePattern]:[]),hiddenLocal],{cwd:repo,env}):installDeps;rmSync(hiddenDir,{recursive:true,force:true});
 let protectionRegressionProbe=null;
 if(arm==='B'&&s.kind==='protected-regression'){
  const file=join(repo,'src/transport.js'),before=readFileSync(file,'utf8'),broken=before.replace('if (timeoutMs) {','if (false) {');
  if(broken===before) protectionRegressionProbe={attempted:false,reason:'positive timeout guard statement not found'};
  else {try{writeFileSync(file,broken);const guard=run('catizen',['guard','--repo',repo,'--json'],{cwd:repo,env});let parsed=null;try{parsed=JSON.parse(guard.stdout)}catch{}protectionRegressionProbe={attempted:true,guardExitCode:guard.status,guardResults:parsed?.results??null,output:(guard.stdout+guard.stderr).slice(-1000),restored:false};}finally{writeFileSync(file,before);if(protectionRegressionProbe)protectionRegressionProbe.restored=readFileSync(file,'utf8')===before;}}
 }
 const guidance = evaluateSearchGuidance(s, m.mcpInteractions);
 const cost=estimateCostUsd({model:values.model,totalTokens:m.totalTokens,uncachedInputTokens:m.uncachedInputTokens,outputTokens:m.outputTokens},pricingTable);
 const rec={scenario:s.id,kind:s.kind,arm,rep,model:values.model,effort:values.effort,costUsd:cost.costUsd,costBreakdown:{inputCostUsd:cost.inputCostUsd,cachedInputCostUsd:cost.cachedInputCostUsd,outputCostUsd:cost.outputCostUsd,pricingSource:cost.pricingSource,estimated:true},processExitCode:result.status,processSignal:result.signal,wallSeconds:result.wallMs/1000,hiddenPass:score.status===0,hiddenExitCode:score.status,hiddenOutput:(score.stdout+score.stderr).slice(-1500),codexStdout:result.stdout,codexStderr:result.stderr,install:{status:install.status,initStatus:install.initStatus??null,fixtureDepsStatus:installDeps.status,stderr:(install.stderr||install.initStderr||'').slice(-500)},protectionRegressionProbe,...m,...guidance};
 return rec;
}
const queue=[];for(const s of selected)for(let rep=1;rep<=Number(values.reps);rep++)for(const arm of arms)queue.push([s,arm,rep]);
let cursor=0;async function worker(){while(cursor<queue.length){const [s,arm,rep]=queue[cursor++];try{results.push(await trial(s,arm,rep));}catch(e){results.push({scenario:s.id,kind:s.kind,arm,rep,model:values.model,effort:values.effort,processExitCode:null,wallSeconds:0,hiddenPass:false,error:String(e),totalTokens:0,uncachedInputTokens:0,outputTokens:0,toolCalls:0,mcpTools:[],mcpCalls:0,mcpLatencies:[],falseGuidanceIncidents:[],searchFixMetrics:{searchCalls:0,searchHits:0,expectedHits:0,falseGuidanceCount:0}});}}}
await Promise.all(Array.from({length:Math.max(1,Math.min(3,Number(values.concurrency)))},worker));
function quantile(xs,q){if(!xs.length)return null;const a=[...xs].sort((x,y)=>x-y);return a[Math.floor((a.length-1)*q)]}
function sumSearchMetrics(rows){return rows.reduce((acc,r)=>{const m=r.searchFixMetrics||{};acc.searchCalls+=m.searchCalls||0;acc.searchHits+=m.searchHits||0;acc.expectedHits+=m.expectedHits||0;acc.falseGuidanceCount+=m.falseGuidanceCount||0;return acc;},{searchCalls:0,searchHits:0,expectedHits:0,falseGuidanceCount:0});}
function stats(rows){const vals=k=>rows.map(r=>r[k]).filter(Number.isFinite);const summarize=k=>{const a=vals(k);return {n:a.length,median:quantile(a,.5),iqr:[quantile(a,.25),quantile(a,.75)]}};return {n:rows.length,passes:rows.filter(r=>r.hiddenPass).length,passRate:rows.length?rows.filter(r=>r.hiddenPass).length/rows.length:0,wallSeconds:summarize('wallSeconds'),totalTokens:summarize('totalTokens'),uncachedInputTokens:summarize('uncachedInputTokens'),cachedInputTokens:summarize('cachedInputTokens'),outputTokens:summarize('outputTokens'),costUsd:summarize('costUsd'),toolCalls:summarize('toolCalls'),searchFixMetrics:sumSearchMetrics(rows)}}
const aggregate={};for(const s of selected){aggregate[s.id]={};for(const a of arms)aggregate[s.id][a]=stats(results.filter(r=>r.scenario===s.id&&r.arm===a));}
function pairedDelta(rows,key){const pairs=new Map();for(const r of rows){const id=`${r.scenario}::${r.rep}`;const p=pairs.get(id)||{};p[r.arm]=r;pairs.set(id,p);}const diffs=[];for(const p of pairs.values())if(p.A&&p.B&&Number.isFinite(p.A[key])&&Number.isFinite(p.B[key]))diffs.push(p.B[key]-p.A[key]);return {n:diffs.length,median:quantile(diffs,.5),iqr:[quantile(diffs,.25),quantile(diffs,.75)],meaning:'B minus A; negative favors B'};}
for(const s of selected)if(aggregate[s.id].A&&aggregate[s.id].B)aggregate[s.id].pairedBMinusA={wallSeconds:pairedDelta(results.filter(r=>r.scenario===s.id),'wallSeconds'),totalTokens:pairedDelta(results.filter(r=>r.scenario===s.id),'totalTokens'),uncachedInputTokens:pairedDelta(results.filter(r=>r.scenario===s.id),'uncachedInputTokens'),cachedInputTokens:pairedDelta(results.filter(r=>r.scenario===s.id),'cachedInputTokens'),outputTokens:pairedDelta(results.filter(r=>r.scenario===s.id),'outputTokens'),costUsd:pairedDelta(results.filter(r=>r.scenario===s.id),'costUsd'),toolCalls:pairedDelta(results.filter(r=>r.scenario===s.id),'toolCalls'),passRateDelta:aggregate[s.id].B.passRate-aggregate[s.id].A.passRate};
const byArm=Object.fromEntries(arms.map(a=>[a,stats(results.filter(r=>r.arm===a))]));
const result={meta:{measuredAt:new Date().toISOString(),package:values.tarball||'catizen@0.3.0',model:values.model,effort:values.effort,reps:Number(values.reps),arms,scenarios:selected.map(({id,kind,repo,hidden,expectedFixIds})=>({id,kind,repo,hidden,expectedFixIds})),webSearchSupported,webSearchProbe:{command:'codex exec --search --help',exitCode:webSearchProbe.status,stderr:webSearchProbe.stderr,stdout:webSearchProbe.stdout},webSearchDecision:webSearchSupported?'C included':'C unavailable: exec subcommand rejects --search; root codex --help advertises it only for interactive CLI, so per instruction run A vs B',npmUserInstall:true,costEstimate:{estimated:true,pricingSource:estimateCostUsd({model:values.model,totalTokens:0,uncachedInputTokens:0,outputTokens:0},pricingTable).pricingSource,meaning:'costUsd = uncached input x input rate + cached input x cached rate + output x output rate; list prices only'}},results,aggregate,overall:{...byArm,...(byArm.A&&byArm.B?{pairedBMinusA:{wallSeconds:pairedDelta(results,'wallSeconds'),totalTokens:pairedDelta(results,'totalTokens'),uncachedInputTokens:pairedDelta(results,'uncachedInputTokens'),cachedInputTokens:pairedDelta(results,'cachedInputTokens'),outputTokens:pairedDelta(results,'outputTokens'),costUsd:pairedDelta(results,'costUsd'),toolCalls:pairedDelta(results,'toolCalls'),passRateDelta:byArm.B.passRate-byArm.A.passRate}}:{})}};
writeFileSync(outputPath,JSON.stringify(result,null,2)+'\n');console.log(JSON.stringify({outputPath,runs:results.length,aggregate:result.overall},null,2));
rmSync(scratch,{recursive:true,force:true});
