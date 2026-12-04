import assert from 'node:assert/strict';
import test from 'node:test';
import { createRegistry,defineCapability,loadRegistry } from '../desktop/providers/botkins/capabilities/index.mjs';
import { usageEvents } from '../desktop/providers/botkins/capabilities/usage.capability.mjs';
import { imagesFor } from '../desktop/providers/botkins/capabilities/images.capability.mjs';
import { Admission } from '../desktop/providers/botkins/capabilities/steering.capability.mjs';
import { mcpIdentity } from '../desktop/providers/botkins/capabilities/mcp.capability.mjs';

test('registry rejects duplicate ids, methods, event owners and tool names',()=>{
  for(const pair of [[{id:'a'},{id:'a'}],...['host','events'].map(key=>['a','b'].map(id=>({id,[key]:{dup(){}}})))]) assert.throws(()=>createRegistry(pair),/Duplicate/);
  const registry=createRegistry(['a','b'].map(id=>defineCapability({id,tools:()=>[{name:'dup'}]})));
  assert.throws(()=>registry.tools({turn:{}},new Set()),/Duplicate/);
});

test('applies can narrow but cannot widen the workspace tool allowlist',async()=>{
  const registry=await loadRegistry();
  const tools=['update_plan','skill_read','read_note'].map((name,i)=>({name,family:['plan','skills','botkins-tools'][i]}));
  const ctx={turn:{sourcesOnly:true,tools},host:async(method,args)=>({method,args})};
  const result=registry.tools(ctx,new Set(tools.map(t=>t.name)));
  assert.deepEqual(result.map(t=>t.name),['read_note']);assert.deepEqual(registry.tools(ctx,new Set()),[]);
  assert.deepEqual(await result[0].execute('id',{n:1}),{method:'call',args:{toolName:'read_note',toolCallId:'id',input:{n:1}}});
});

test('usage defaults absent counters and reports first token latency only once',()=>{
  const s={turn:{firstTokenMs:12},model:{model:'x'},agentSession:{model:{contextWindow:2048}}};
  const [usage,context]=usageEvents({output:8},s);assert.equal(usage.data.firstTokenMs,12);assert.equal(context.data.currentTokens,8);
  assert.equal(usageEvents({},s)[0].data.firstTokenMs,undefined);
});

test('steered images use the same attachment filter and admission flushes once',()=>{
  const image={type:'image',data:'YQ==',mimeType:'image/png'};
  assert.deepEqual(imagesFor({attachments:[{},image]}),[image]);
  const buffer=new Admission(),events=[]; buffer.push(1);buffer.finish(false,x=>events.push(x));buffer.push(2);buffer.finish(true,x=>events.push(x));buffer.finish(true,x=>events.push(x));assert.deepEqual(events,[2]);
});

test('MCP identity uses the original registered label for a hyphenated server',()=>{
  const s={agentSession:{getToolDefinition:()=>({label:'team-notes/find-thing'})}};
  assert.deepEqual(mcpIdentity(s,{name:'short',sourceInfo:{path:'<inline:mcp>'},namespace:{aliases:['team-notes']}}),{server:'team-notes',tool:'find-thing'});
});
