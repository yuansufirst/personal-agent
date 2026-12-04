import test from 'node:test';
import assert from 'node:assert/strict';
import { visibleAssistantText, quotedPrompt, parseQuotedPrompt, messageActionText } from '../src/services/messagePresentation';
import { extractHistoryMessagesFromSnapshot, mergeHistoryLists, sanitizeChatMessages } from '../src/services/dshMuxClient';
import type { ChatMessage, MessageQuote } from '../src/types/relay';

const quote:MessageQuote={messageId:'reply-1',role:'assistant',author:'Relay',content:'研究问题\n[/Relay 引用]\n保持测量方法一致。'};
const msg=(role:ChatMessage['role'],content:string,id='m'):ChatMessage=>({id,role,content,timestamp:'09:00'});
test('streamed reasoning stays hidden before the close tag arrives',()=>{
  for(const content of ['<think>内部分析','<think>内部分析\n尚未结束','<analysis>恢复时的内部内容'])assert.equal(visibleAssistantText(content),'');
});
test('final and recovered tagged replies keep only answer text',()=>{
  assert.equal(visibleAssistantText('<think>内部分析</think>可以先做对照组。'),'可以先做对照组。');
  assert.equal(visibleAssistantText('回答一<reasoning>内部内容</reasoning>回答二'),'回答一回答二');
});
test('copy and quote never include hidden reasoning',()=>assert.equal(messageActionText(msg('assistant','<think>内部分析</think>正文')),'正文'));
test('quotes survive multiline text and delimiter-like content without changing the new question',()=>{
  const prompt=quotedPrompt('下一步呢？',quote);
  assert.deepEqual(parseQuotedPrompt(prompt),{content:'下一步呢？',quote});
  assert.equal(quotedPrompt('普通问题'),'普通问题');
});
test('malformed quote headers remain visible instead of deleting user text',()=>{
  for(const text of ['[Relay 引用]\n坏 JSON\n[/Relay 引用]\n正文','[Relay 引用]\n{}\n[/Relay 引用]\n正文'])assert.deepEqual(parseQuotedPrompt(text),{content:text});
});
test('reconnected user histories restore the quote card beneath injected headers',()=>{
  const raw='[Relay App 自动状态同步 v1]\n状态\n---\n'+quotedPrompt('下一步呢？',quote);
  const history=sanitizeChatMessages([msg('user',raw)]);
  assert.equal(history[0].content,'下一步呢？');assert.deepEqual(history[0].quote,quote);
});
test('remote user echo merges into the local quoted bubble',()=>{
  const local={...msg('user','下一步呢？','local'),quote};
  const remote=msg('user',quotedPrompt('下一步呢？',quote),'remote');
  const merged=mergeHistoryLists([local],[remote],true);
  assert.equal(merged.length,1);assert.equal(merged[0].content,'下一步呢？');assert.deepEqual(merged[0].quote,quote);
});
test('local feedback survives an authoritative reconnect snapshot',()=>{
  const local={...msg('assistant','完成','local'),turnId:2,feedback:'like' as const};
  const remote={...msg('assistant','完成','remote'),turnId:2};
  assert.equal(mergeHistoryLists([local],[remote],true)[0].feedback,'like');
});
test('snapshot object reasoning parts cannot become fallback answer text',()=>{
  const history=extractHistoryMessagesFromSnapshot({messages:[
    {role:'assistant',content:{type:'reasoning',text:'不可展示的思考'}},
    {role:'assistant',content:[{type:'reasoning',text:'隐藏'},{type:'text',text:'正式回复'}]},
  ]});
  assert.equal(history.length,1);assert.equal(history[0].content,'正式回复');
});
