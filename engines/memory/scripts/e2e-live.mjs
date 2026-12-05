#!/usr/bin/env node
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';

const exec = promisify(execFile);
const API = process.env.CATIZEN_API_URL || 'https://catizen-api.onrender.com';
const WEB = process.env.CATIZEN_WEB_URL || 'https://catizen.local';
const steps = [];
const toolLatencies = [];
const started = Date.now();
let temp;
let tokenA, tokenB, org, accountSession;
const fixes = [];
function record(step, pass, ms, detail) { steps.push({ step, pass, ms: Math.round(ms), detail }); }
async function timed(step, fn) {
  const start = Date.now();
  try { const detail = await fn(); record(step, true, Date.now() - start, detail); return detail; }
  catch (e) { record(step, false, Date.now() - start, String(e?.message || e).replace(/imn_[A-Za-z0-9_-]+/g, '[redacted]').replace(/Bearer\s+\S+/gi, 'Bearer [redacted]')); throw e; }
}
async function request(path, { token, session, ...init } = {}) {
  const headers = new Headers(init.headers);
  if (token) headers.set('authorization', `Bearer ${token}`);
  if (session) headers.set('x-catizen-session', session);
  if (init.body && !headers.has('content-type')) headers.set('content-type', 'application/json');
  const response = await fetch(new URL(path, API), { ...init, headers, signal: AbortSignal.timeout(90000), redirect: 'error' });
  const text = await response.text();
  let body; try { body = text ? JSON.parse(text) : null; } catch { body = text; }
  return { response, body };
}
async function apiOk(path, options) {
  const { response, body } = await request(path, options);
  if (!response.ok) throw new Error(`${options?.method || 'GET'} ${path}: HTTP ${response.status} ${JSON.stringify(body).slice(0, 500)}`);
  return body;
}
async function command(bin, args, env, timeout=120000) {
  try {
    const { stdout, stderr } = await exec(bin, args, { env: { ...process.env, ...env }, timeout, maxBuffer: 2e6 });
    return { stdout, stderr };
  } catch(error) {
    const detail=[error.stdout,error.stderr].filter(Boolean).join('\n').trim().slice(0,1200);
    throw new Error(`command exited ${error.code ?? error.signal ?? 'unknown'}${detail?`: ${detail}`:''}`);
  }
}
function baseEnv(machine) {
  const root = join(temp, machine);
  return { HOME: root, XDG_CONFIG_HOME: join(root, 'xdg-config'), CATIZEN_API_URL: undefined, CATIZEN_API_TOKEN: undefined,
    CATIZEN_DEVICE_POLL_MS: '500', CATIZEN_SIE_RERANK: '0', CATIZEN_FIX_DB: join(root, '.catizen', 'fixes.sqlite3') };
}
async function startLogin(env) {
  const child = spawn(globalThis.__catizenBin, ['auth','login','--no-browser','--api-url',API,'--web-url',WEB], { env: { ...process.env, ...env }, stdio: ['ignore','pipe','pipe'] });
  let output = '';
  child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
  child.stdout.on('data', x => output += x); child.stderr.on('data', x => output += x);
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline && !/One-time code:\s*([A-Z0-9-]+)/.test(output)) await new Promise(r => setTimeout(r, 100));
  const code = output.match(/One-time code:\s*([A-Z0-9-]+)/)?.[1];
  if (!code) { child.kill(); throw new Error(`CLI login did not print device code: ${output.slice(0, 1000)}`); }
  return { child, code, output: () => output };
}
async function finishLogin(login) {
  if(login.child.exitCode!==null) {
    if(login.child.exitCode===0) return login.output();
    throw new Error(`CLI login exited ${login.child.exitCode}`);
  }
  return new Promise((resolve,reject)=>{
    const timeout=setTimeout(()=>reject(new Error('CLI device login timed out')),90000);
    login.child.once('exit',code=>{
      clearTimeout(timeout);
      if(code===0) resolve(login.output());
      else reject(new Error(`CLI login exited ${code}`));
    });
  });
}
async function mcpStart(env) {
  const child = spawn(globalThis.__catizenBin, ['mcp'], { env: { ...process.env, ...env }, stdio: ['pipe','pipe','pipe'] });
  let buf='', stderr=''; const pending = new Map(); let next=1;
  child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
  child.stdout.on('data', chunk => { buf += chunk; for (;;) { const i=buf.indexOf('\n'); if (i<0) break; const line=buf.slice(0,i); buf=buf.slice(i+1); if(!line.trim()) continue; let msg; try{msg=JSON.parse(line)}catch{continue} if(msg.id && pending.has(msg.id)){pending.get(msg.id)(msg);pending.delete(msg.id);} } });
  child.stderr.on('data', x => stderr += x);
  const call = (method, params={}) => new Promise((resolve,reject)=>{ const id=next++; const timer=setTimeout(()=>{pending.delete(id);reject(new Error(`MCP ${method} timed out`));},90000); pending.set(id,m=>{clearTimeout(timer); if(m.error) reject(new Error(JSON.stringify(m.error))); else resolve(m.result);}); child.stdin.write(JSON.stringify({jsonrpc:'2.0',id,method,params})+'\n'); });
  await call('initialize',{protocolVersion:'2025-03-26',capabilities:{},clientInfo:{name:'e2e-live',version:'1.0.0'}});
  child.stdin.write(JSON.stringify({jsonrpc:'2.0',method:'notifications/initialized',params:{}})+'\n');
  const tools=await call('tools/list');
  return { child, call, tools: tools.tools || [], close:()=>child.kill(), stderr:()=>stderr };
}
async function tool(client,name,args) {
  const began=Date.now();
  const reply=await client.call('tools/call',{name,arguments:args});
  let data=reply.structuredContent;
  if(!data) { const txt=reply.content?.find(x=>x.type==='text')?.text; if(txt) try{data=JSON.parse(txt)}catch{} }
  if(reply.isError) throw new Error(`${name} returned MCP error ${JSON.stringify(data || reply).slice(0,500)}`);
  return { data, ms:Date.now()-began };
}
try {
  await timed('Production warm-up', async()=>{ const r=await fetch(API+'/healthz',{signal:AbortSignal.timeout(90000)}); if(!r.ok) throw new Error(`API health HTTP ${r.status}`); return `HTTP ${r.status}`; });
  temp=await mkdtemp(join(tmpdir(),'catizen-live-'));
  await timed('Install npm latest in temporary prefix',async()=>{ const prefix=join(temp,'npm-prefix'); await mkdir(prefix,{recursive:true}); await exec('npm',['install','--prefix',prefix,'catizen@latest'],{timeout:180000,maxBuffer:2e6}); const pkg=JSON.parse(await readFile(join(prefix,'node_modules','catizen','package.json'),'utf8')); if(!pkg.bin?.catizen) throw new Error('installed package has no catizen binary'); return `${pkg.name}@${pkg.version}`; });
  // Use the isolated npm installation for every CLI invocation.
  const prefix=join(temp,'npm-prefix'); const isolatedBin=join(prefix,'node_modules','.bin','catizen');
  globalThis.__catizenBin=isolatedBin;
  // Functions above intentionally resolve the binary dynamically from this binding.
  const id=randomBytes(6).toString('hex');
  const before=await timed('Read public community count before run',async()=>{ const data=await apiOk('/api/v1/community/fixes?limit=1'); const count=Number(data.total ?? data.count ?? data.fixes?.length ?? data.items?.length); if(!Number.isFinite(count)) throw new Error('community response has no count'); return count; });
  const email=`e2e-${id}@example.com`;
  await timed('Register private team account',async()=>{ const data=await apiOk('/api/v1/auth/register',{method:'POST',body:JSON.stringify({email,password:`Live-${id}-secure-pass`,displayName:'Catizen live E2E',orgKind:'team'})}); accountSession=data.sessionToken; org=data.organizations?.[0]; if(!accountSession||!org||org.kind!=='team'||org.shareFixesToCommunity!==false) throw new Error('registration did not return a private team org'); return {org:org.slug,sharing:org.shareFixesToCommunity}; });
  for (const [machine,key] of [['A','tokenA'],['B','tokenB']]) {
    const env=baseEnv(`machine-${machine}`); await mkdir(env.HOME,{recursive:true});
    let login; await timed(`Start browser device login machine ${machine}`,async()=>{login=await startLogin(env); return 'CLI displayed device code and verification URL';});
    await timed(`Approve device login machine ${machine}`,async()=>{ const data=await apiOk('/api/v1/auth/device/approve',{method:'POST',session:accountSession,body:JSON.stringify({userCode:login.code,orgId:org.id,approve:true})}); if(data.status!=='approved') throw new Error('device approval not accepted'); return data.status; });
    await timed(`Complete device login machine ${machine}`,async()=>{ const output=await finishLogin(login); const auth=JSON.parse(await readFile(join(env.XDG_CONFIG_HOME,'catizen','auth.json'),'utf8')); const mode=(await stat(join(env.XDG_CONFIG_HOME,'catizen','auth.json'))).mode&0o777; if(mode!==0o600||auth.org?.slug!==org.slug||auth.user?.email!==email) throw new Error(`auth file invalid mode=${mode.toString(8)} user/org mismatch`); globalThis[key]=auth.token; const status=await command(globalThis.__catizenBin,['auth','status','--json'],env); const payload=JSON.parse(status.stdout); if(payload.user?.email!==email||payload.org?.slug!==org.slug||!payload.valid) throw new Error('auth status user/org is invalid'); return {mode:mode.toString(8),org:org.slug,user:email,output:output.match(/Logged in as[^\n]*/)?.[0]||'login complete'}; });
  }
  const envA=baseEnv('machine-A'), envB=baseEnv('machine-B');
  const repo=join(temp,'repo'); await mkdir(repo,{recursive:true}); await exec('git',['init','-q',repo]);
  await timed('Initialize MCP and hooks',async()=>{ const r=await command(globalThis.__catizenBin,['init','--mcp','--hooks','--repo',repo],envA); const files=['.mcp.json','CLAUDE.md','AGENTS.md']; const found=[]; for(const f of files) if(await readFile(join(repo,f),'utf8').then(()=>true,()=>false)) found.push(f); if(found.length<2||!/(created|written)/.test(r.stdout)) throw new Error(`init output/files incomplete: ${r.stdout.slice(0,500)} ${found}`); return {files:found}; });
  await timed('Doctor MCP JSON',async()=>{const r=await command(globalThis.__catizenBin,['doctor','--mcp','--json','--repo',repo],envA); const data=JSON.parse(r.stdout); return {status:data.status,checks:data.checks?.map(x=>[x.id,x.status])};});
  const communitySearch=await timed('Community search for Axios negative timeout fix',async()=>{ const data=await apiOk('/api/v1/community/fixes'); const arr=data.items||[]; const match=arr.find(x=>JSON.stringify(x).toLowerCase().includes('axios')&&JSON.stringify(x).toLowerCase().includes('timeout')&&JSON.stringify(x).toLowerCase().includes('negative')); if(!match) throw new Error('no matching community axios timeout fix in community payload'); return {id:match.id,title:match.fix?.title||match.title}; });
  let mcpa,mcpb;
  await timed('Start MCP on machine A and list tools',async()=>{mcpa=await mcpStart(envA); globalThis.__mcpA=mcpa; const names=mcpa.tools.map(x=>x.name); for(const n of ['search_fixes','save_fix','report_fix_outcome','retire_fix']) if(!names.includes(n)) throw new Error(`missing MCP tool ${n}`); return names;});
  const publicResult=await timed('Rank known community fix in MCP search',async()=>{const x=await tool(mcpa,'search_fixes',{symptom:'Axios request with a negative timeout crashes Node with RangeError instead of rejecting the request',context:'Node.js axios HTTP client timeout validation'}); toolLatencies.push({step:'community search_fixes',ms:x.ms}); const c=x.data?.candidates||[]; if(!c.length||c[0].id!==communitySearch.id) throw new Error(`expected ${communitySearch.id} top, got ${c[0]?.id} ${c[0]?.title}`); return {id:c[0].id,title:c[0].title,latencyMs:x.ms,status:x.data.status};});
  const unique=`trace-${id}`;
  await timed('No strong match for novel bug',async()=>{const x=await tool(mcpa,'search_fixes',{symptom:`A fictional ${unique} queue throws after its watermark crosses 731`,context:`Synthetic retry cursor regression marker ${unique}`}); toolLatencies.push({step:'novel search_fixes',ms:x.ms}); if((x.data?.candidates||[]).some(c=>(c.score??0)>=0.7)) throw new Error('novel symptom produced strong candidate'); return {status:x.data.status,candidates:x.data.candidates?.length||0,latencyMs:x.ms};});
  const saved=await timed('Save novel synthetic fix',async()=>{const x=await tool(mcpa,'save_fix',{title:`Bound retry cursor update ${unique}`,symptom:`A queue worker throws after its ${unique} watermark crosses the configured boundary`,context:`Node.js worker queue with persisted retry cursor`,rootCause:`The worker advanced the persisted watermark before checking the retry window, so the next page resumed beyond pending entries.`,resolution:`Calculate the next cursor from the last successfully processed item, persist it only after the page completes, and keep the retry window inclusive of the first unprocessed item.`,verification:{check:'Synthetic unit regression verifies retries process each pending row once and resume at the first unprocessed cursor.',outcome:'passed'}}); toolLatencies.push({step:'save_fix',ms:x.ms}); if(!['SAVED','ALREADY_SAVED'].includes(x.data.status)||!x.data.id) throw new Error(JSON.stringify(x.data)); fixes.push(x.data.id); return {id:x.data.id,status:x.data.status,latencyMs:x.ms};});
  await timed('Start MCP on machine B and list tools',async()=>{mcpb=await mcpStart(envB); globalThis.__mcpB=mcpb; return mcpb.tools.map(x=>x.name);});
  const found=await timed('Machine B finds machine A fix across org',async()=>{let x; for(let i=0;i<8;i++){x=await tool(mcpb,'search_fixes',{symptom:`Worker resumes beyond pending retry jobs after saving its cursor too early`,context:`Persisted queue watermark bug involving ${unique}`}); if((x.data.candidates||[]).some(c=>c.id===saved.id))break; await new Promise(r=>setTimeout(r,1000));} toolLatencies.push({step:'cross machine search_fixes',ms:x.ms}); if(!(x.data.candidates||[]).some(c=>c.id===saved.id))throw new Error(`A's fix missing, sync=${x.data.sync}`); return {id:saved.id,status:x.data.status,latencyMs:x.ms};});
  await timed('Report fix outcome from machine B',async()=>{const x=await tool(mcpb,'report_fix_outcome',{id:saved.id,outcome:'helped'}); toolLatencies.push({step:'report_fix_outcome',ms:x.ms}); if(x.data.status!=='RECORDED') throw new Error(JSON.stringify(x.data)); return {status:x.data.status,latencyMs:x.ms};});
  await timed('Duplicate save dedupes',async()=>{const x=await tool(mcpb,'save_fix',{title:`Bound retry cursor update ${unique}`,symptom:`A queue worker throws after its ${unique} watermark crosses the configured boundary`,context:`Node.js worker queue with persisted retry cursor`,rootCause:`The worker advanced the persisted watermark before checking the retry window, so the next page resumed beyond pending entries.`,resolution:`Calculate the next cursor from the last successfully processed item, persist it only after the page completes, and keep the retry window inclusive of the first unprocessed item.`,verification:{check:'Synthetic unit regression verifies retries process each pending row once and resume at the first unprocessed cursor.',outcome:'passed'}}); toolLatencies.push({step:'duplicate save_fix',ms:x.ms}); if(x.data.status!=='ALREADY_SAVED'&&x.data.status!=='SIMILAR_EXISTS') throw new Error(JSON.stringify(x.data)); return {status:x.data.status,latencyMs:x.ms};});
  await timed('Retire fix and confirm excluded from search',async()=>{const a=await tool(mcpb,'retire_fix',{id:saved.id,reason:'Live E2E cleanup'}); await new Promise(r=>setTimeout(r,1000)); const b=await tool(mcpb,'search_fixes',{symptom:`Worker resumes beyond pending retry jobs after saving its cursor too early`,context:`Persisted queue watermark bug involving ${unique}`}); toolLatencies.push({step:'retire_fix',ms:a.ms},{step:'post-retire search_fixes',ms:b.ms}); if(a.data.status!=='RETIRED'||(b.data.candidates||[]).some(c=>c.id===saved.id)) throw new Error(`retire=${a.data.status}, stillFound=${(b.data.candidates||[]).some(c=>c.id===saved.id)}`); return {retireStatus:a.data.status,postSearch:b.data.status,latencyMs:a.ms};});
  await timed('Reject unauthenticated SIE proxy and fix feed',async()=>{const [sie,feed]=await Promise.all([request('/api/v1/sie/v1/models/'+encodeURIComponent('Snowflake/snowflake-arctic-embed-l-v2.0')),request('/api/v1/fixes')]); if(sie.response.status!==401||feed.response.status!==401) throw new Error(`SIE=${sie.response.status}, fixes=${feed.response.status}`); return {sie:sie.response.status,fixes:feed.response.status};});
  await timed('Logout machine A and reject its old token',async()=>{const r=await command(globalThis.__catizenBin,['auth','logout'],envA); const old=await request('/api/v1/fixes',{token:globalThis.tokenA}); if(old.response.status!==401) throw new Error(`revoked token got HTTP ${old.response.status}`); return {logout:r.stdout.trim().slice(0,120),oldTokenStatus:old.response.status};});
  await timed('Confirm public community count unchanged',async()=>{const data=await apiOk('/api/v1/community/fixes?limit=1'); const after=Number(data.total??data.count??data.fixes?.length??data.items?.length); if(after!==before) throw new Error(`community count changed ${before} -> ${after}`); return after;});
} catch (error) {
  // failure is reported below; cleanup still runs.
  if (!steps.some(s=>!s.pass)) record('Unexpected script failure',false,Date.now()-started,String(error?.message||error).replace(/imn_[A-Za-z0-9_-]+/g,'[redacted]'));
} finally {
  const cleanupStarted=Date.now();
  const cleanupErrors=[];
  for (const id of fixes) {
    let retired=false;
    for (const client of [globalThis.__mcpA,globalThis.__mcpB]) {
      try {
        if(client) {
          const result=await tool(client,'retire_fix',{id,reason:'Live E2E cleanup'});
          if(result.data.status==='RETIRED'||result.data.status==='ALREADY_RECORDED') {
            const state=await tool(client,'list_fixes',{includeRetired:true,limit:100});
            if(state.data.fixes?.some(fix=>fix.id===id&&fix.retiredReason)) retired=true;
          }
        }
      } catch {}
    }
    if(!retired) cleanupErrors.push(`could not confirm fix ${id.slice(0,19)} retired`);
  }
  if(globalThis.__catizenBin&&temp) {
    for(const machine of ['machine-A','machine-B']) {
      try { await command(globalThis.__catizenBin,['auth','logout'],baseEnv(machine),15000); }
      catch { cleanupErrors.push(`could not log out ${machine}`); }
    }
  }
  if(accountSession) {
    try {
      const {response}=await request('/api/v1/auth/logout',{method:'POST',session:accountSession});
      if(!response.ok) cleanupErrors.push(`registration session logout returned HTTP ${response.status}`);
    } catch { cleanupErrors.push('could not log out registration session'); }
    accountSession=undefined;
  }
  try { globalThis.__mcpA?.close(); globalThis.__mcpB?.close(); } catch {}
  if(temp) try { await rm(temp,{recursive:true,force:true}); } catch { cleanupErrors.push('could not remove temporary directory'); }
  record('Cleanup temporary data and sessions',cleanupErrors.length===0,Date.now()-cleanupStarted,cleanupErrors.length?cleanupErrors:'retired fixes, logged out both machines and registration session, removed temporary directory');
  for (const s of steps) delete s.secret;
  console.log(JSON.stringify({steps,toolLatencies,elapsedMs:Date.now()-started},null,2));
}
if(steps.some(s=>!s.pass)) process.exitCode=1;
