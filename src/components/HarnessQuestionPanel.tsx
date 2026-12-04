import React, { useState } from 'react';
import { Loader2, MessageCircleQuestion } from 'lucide-react';
import type { HarnessAnswer, PendingHarnessQuestion, QuestionChannelState } from '../services/dshQuestions';
import { CenteredDialog } from './CenteredDialog';
import { MarkdownMessage } from './MarkdownMessage';

interface Props {
  state: QuestionChannelState;
  serverUrl: string;
  streaming: boolean;
  onAnswer: (key: string, answers: HarnessAnswer[]) => Promise<void>;
  onDismiss: (key: string) => Promise<void>;
  onHold: (key: string) => void;
}
export function HarnessQuestionPanel({ state, serverUrl, streaming, onAnswer, onDismiss, onHold }: Props) {
  const [openKey, setOpenKey] = useState('');
  const [drafts, setDrafts] = useState<Record<string, Record<string, HarnessAnswer>>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const open = state.questions.find(question => question.key === openKey);
  const update = (request: PendingHarnessQuestion, answer: HarnessAnswer) => {
    onHold(request.key); setError('');
    setDrafts(prev => ({ ...prev, [request.key]: { ...prev[request.key], [answer.id]: answer } }));
  };
  return <>
    {(state.questions.length > 0 || (state.status === 'unavailable' && streaming)) && <aside className="relay-question-dock" aria-live="polite">
      {state.questions.map(request => <button key={request.key} className="relay-question-summary" onClick={() => { setError(''); setOpenKey(request.key); onHold(request.key); }}>
        <MessageCircleQuestion/><span><strong>Agent 等待你的选择</strong><span>{request.questions[0].question}</span></span><span>回答</span>
      </button>)}
      {state.status === 'unavailable' && streaming && <div className="relay-question-warning">云端选择卡片通道不可用。<a href={serverUrl} target="_blank" rel="noopener noreferrer">在云端处理</a></div>}
    </aside>}
    {open && <CenteredDialog title="Agent 需要你的选择" onClose={() => setOpenKey('')}>
      <form className="relay-question-form" onSubmit={async event => {
        event.preventDefault(); if (busy) return;
        setBusy(true); setError('');
        try { await onAnswer(open.key, open.questions.map(q => drafts[open.key]?.[q.id] || { id: q.id, selected: [] })); setOpenKey(''); }
        catch (reason) { setError(reason instanceof Error ? reason.message : '提交失败，请重试'); }
        finally { setBusy(false); }
      }}>
        {open.questions.map(question => {
          const answer = drafts[open.key]?.[question.id] || { id: question.id, selected: [] };
          return <fieldset key={question.id} disabled={busy}>
            <legend>{question.header && <small>{question.header}</small>}{question.question}</legend>
            {question.detail && <MarkdownMessage content={question.detail} serverUrl={serverUrl}/>}
            <div className="relay-question-options">{question.options?.map(option => <label key={option.label}>
              <input type={question.multiSelect ? 'checkbox' : 'radio'} name={question.id} checked={answer.selected.includes(option.label)} onChange={() => update(open, { id: question.id, selected: question.multiSelect ? (answer.selected.includes(option.label) ? answer.selected.filter(label => label !== option.label) : [...answer.selected, option.label]) : [option.label], ...(question.multiSelect && answer.custom ? { custom: answer.custom } : {}) })}/>
              <span><strong>{option.label}</strong>{option.description && <span>{option.description}</span>}</span>
            </label>)}</div>
            {question.intent?.kind !== 'approval' && <textarea aria-label={`${question.header || question.question}：自定义回答`} placeholder={question.options?.length ? '或输入自己的回答…' : '输入回答…'} value={answer.custom || ''} onFocus={() => onHold(open.key)} onChange={event => update(open, { id: question.id, selected: question.multiSelect ? answer.selected : [], custom: event.target.value })}/>}
          </fieldset>;
        })}
        {error && <p role="alert" className="text-sm text-red-600">{error}</p>}
        <div className="relay-question-actions">
          {open.eventId && <button type="button" disabled={busy} onClick={async () => { setBusy(true); try { await onDismiss(open.key); setOpenKey(''); } catch (reason) { setError(reason instanceof Error ? reason.message : '取消失败'); } finally { setBusy(false); } }}>取消提问</button>}
          <button type="submit" disabled={busy}>{busy ? <Loader2 size={18} className="animate-spin"/> : '提交回答'}</button>
        </div>
      </form>
    </CenteredDialog>}
  </>;
}
