import assert from 'node:assert/strict';
import test from 'node:test';
import { chatMessagePresentation, replyConnectionFailure } from '../src/services/chatConnection';
import { mergeHistoryLists } from '../src/services/dshMuxClient';
import type { ChatMessage } from '../src/types/relay';

const partial:ChatMessage={id:'reply',role:'assistant',content:'已经收到的正文',timestamp:'12:00',turnId:136,streaming:true};
test('a connection failure preserves received text and stores its technical detail separately',()=>{
  const failed=replyConnectionFailure(partial,new Error('HTTP 504 tunnel request timeout'));
  assert.equal(failed.content,partial.content);
  assert.equal(failed.streaming,false);
  assert.equal(failed.connectionError,'HTTP 504 tunnel request timeout');
  assert.equal(chatMessagePresentation(failed).content,partial.content);
});
test('failed empty replies and legacy errors never render network logs as assistant prose',()=>{
  const failed=replyConnectionFailure({...partial,content:''},new Error('socket disconnected'));
  assert.equal(failed.content,'');assert.ok(failed.connectionError);
  const legacy=chatMessagePresentation({...partial,content:'连接云端 Agent 遇到问题：HTTP 502'});
  assert.equal(legacy.content,'');assert.equal(legacy.connectionError,'HTTP 502');
});
test('confirmed recovery clears the failure and retains receipt evidence even with shorter text',()=>{
  const failed=replyConnectionFailure(partial,new Error('offline'));
  const complete:ChatMessage={...partial,content:'完整回复',streaming:false,seq:2514,
    replyReceipt:{serverUrl:'https://relay.example',sessionId:'s',turnId:136,messageSeq:2514,turnEndSeq:2516}};
  const merged=mergeHistoryLists([failed],[complete],true)[0];
  assert.equal(merged.connectionError,undefined);
  assert.equal(merged.content,'完整回复');
  assert.deepEqual(merged.replyReceipt,complete.replyReceipt);
  assert.equal(replyConnectionFailure(complete,new Error('late socket failure')),complete);
});
test('a connection failure never rewrites user messages',()=>{
  const user:ChatMessage={...partial,role:'user'};
  assert.equal(replyConnectionFailure(user,new Error('offline')),user);
});
