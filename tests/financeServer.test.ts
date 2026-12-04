import assert from 'node:assert/strict';
import test, { beforeEach, afterEach } from 'node:test';
import { createServer } from 'node:http';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { createFinanceApi, createDeepSeekFinanceAnalyzer, validateFinanceEvent } from '../server/finance-api.mjs';

let directory: string, api: any, server: any, base: string, analyzed: any[], allow: boolean;
let analyzeImpl: (event: any, options: any) => Promise<any>;
const event = (suffix = 'a') => ({ id:'payment_'+suffix.repeat(64), channel:'wechat', direction:'expense', amountMinor:50000, currency:'CNY', occurredAt:Date.now()-1000, category:'uncategorized', sourcePackage:'com.tencent.mm' });
const until = async (predicate: () => Promise<boolean>) => { for(let i=0;i<100;i++){if(await predicate())return;await new Promise(resolve=>setTimeout(resolve,10));}assert.fail('finance worker did not settle'); };
const post = (item: any, key = item.id) => fetch(base+'/api/finance/events',{method:'POST',headers:{'Content-Type':'application/json','Idempotency-Key':key},body:JSON.stringify({schemaVersion:1,event:item})});
const insights = async () => (await (await fetch(base+'/api/finance/insights')).json()) as any;
beforeEach(async () => {
  directory=await mkdtemp(join(tmpdir(),'relay-finance-test-')); analyzed=[]; allow=true;
  analyzeImpl=async ()=>({summary:'单笔支出500元，缺少用途信息，暂不细分。'});
  api=await createFinanceApi({directory,authorize:async()=>allow,analyze:async(item: any,options: any)=>{analyzed.push(item);return analyzeImpl(item,options);},retryBaseMs:20});
  server=createServer((request,response)=>{void api.handler(request,response).then((handled: boolean)=>{if(!handled){response.writeHead(404);response.end();}});});
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));base=`http://127.0.0.1:${server.address().port}`;
});
afterEach(async () => { await api.close();server.closeAllConnections();await new Promise<void>(resolve=>server.close(resolve));assert.ok(resolve(directory).startsWith(resolve(tmpdir())+sep+'relay-finance-test-'));await rm(directory,{recursive:true,force:true}); });

test('large expense is persisted before receipt and appears only through the finance insight endpoint', async () => {
  const item=event(),response=await post(item),receipt=await response.json() as any;
  assert.equal(response.status,202);assert.equal(receipt.eventId,item.id);assert.equal(receipt.receiptId,item.id);assert.equal(receipt.accepted,true);
  const stored=JSON.parse(await readFile(join(directory,item.id+'.json'),'utf8'));assert.equal(stored.event.amountMinor,50000);
  await until(async()=> (await insights()).items.length===1);
  assert.equal(analyzed.length,1);assert.equal((await insights()).items[0].eventId,item.id);
  assert.equal('sessionId' in analyzed[0],false);assert.equal('prompt' in analyzed[0],false);
});
test('small expenses, income and foreign currency never enter the cloud analysis queue', async () => {
  for(const change of [{amountMinor:49999},{direction:'income'},{currency:'USD'},{category:'food'}]) assert.equal((await post({...event(),...change})).status,400);
  assert.equal(analyzed.length,0);assert.deepEqual(await readdir(directory),[]);
});
test('concurrent retransmissions share one durable receipt and one analysis', async () => {
  const item=event(),responses=await Promise.all(Array.from({length:4},()=>post(item)));
  assert.ok(responses.every(response=>[200,202].includes(response.status)));
  await until(async()=> (await insights()).items.length===1);assert.equal(analyzed.length,1);
  assert.equal((await post({...item,amountMinor:60000})).status,409);
});
test('authentication is required on both upload and result reads', async () => {
  allow=false;assert.equal((await post(event())).status,403);assert.equal((await fetch(base+'/api/finance/insights')).status,403);
  assert.equal(analyzed.length,0);await assert.rejects(createFinanceApi({directory,analyze:async()=>({summary:'x'})} as any),/authorize/);
});
test('unrecognized raw fields and account numbers are not forwarded to the model', async () => {
  await post({...event(),rawNotification:'银行卡号6222000012345678，验证码123456',sessionId:'chat-session'});
  await until(async()=>analyzed.length===1);assert.equal('rawNotification' in analyzed[0],false);assert.equal('sessionId' in analyzed[0],false);
});
test('analysis failure is retried outside the chat and completes once the provider recovers', async () => {
  let calls=0;analyzeImpl=async()=>{if(++calls===1)throw new Error('temporary failure');return {summary:'用途不足，保持未分类。'};};
  await post(event());await until(async()=> (await insights()).items.length===1);assert.equal(calls,2);
});
test('completed insights and deduplication survive server restart', async () => {
  const item=event();await post(item);await until(async()=> (await insights()).items.length===1);await api.close();
  api=await createFinanceApi({directory,authorize:async()=>true,analyze:async()=>{throw new Error('must not analyze completed item again');}});
  assert.equal((await post(item)).status,200);assert.equal((await insights()).items.length,1);assert.equal(analyzed.length,1);
});
test('requires matching idempotency identity and validates integer amounts', async () => {
  assert.equal((await post(event(),'wrong-identity')).status,400);
  assert.throws(()=>validateFinanceEvent({schemaVersion:1,event:{...event(),amountMinor:50000.2}}),/invalid/);
  assert.equal(analyzed.length,0);
});
test('stateless model adapter sends facts in a separate request without conversation identifiers', async () => {
  let request: any;
  const analyze=createDeepSeekFinanceAnalyzer({apiKey:'fixture-key',model:'fixture-model',fetchImplementation:async(url: any,init: any)=>{request={url:String(url),...init};return new Response(JSON.stringify({choices:[{message:{content:'{"summary":"单笔支出500元，暂无用途信息。"}'}}]}));}});
  const result=await analyze(event());assert.match(result.summary,/500/);
  const body=JSON.parse(request.body);assert.equal(request.url,'https://api.deepseek.com/chat/completions');assert.equal(body.messages.length,2);
  assert.equal(body.thinking.type,'disabled');assert.equal('sessionId' in body,false);assert.equal(request.redirect,'error');
});
