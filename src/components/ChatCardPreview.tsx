import React, { useState } from 'react';
import { Bell, FileText, MapPin, ShieldCheck, Target } from 'lucide-react';
import { InteractiveCardRenderer, ResilientCardImage } from './InteractiveCards';
import { CenteredDialog } from './CenteredDialog';
import paperCover from '../assets/images/briefing_paper_systems_1795619568605.jpg';
import newsCover from '../assets/images/briefing_news_desk_1795619568085.jpg';

type Props = React.ComponentProps<typeof InteractiveCardRenderer>;
export function ChatCardPreview(props: Props) {
  const [open,setOpen]=useState(false);
  const card=props.card;
  const data=card.data;
  const title='title' in data?data.title:'name' in data?data.name:'卡片';
  let summary='';let visual:React.ReactNode=null;
  if(card.type==='briefing'){
    summary=card.data.summary;
    const supplied=card.data.imageUrl;
    const cover=!supplied||supplied.startsWith('/src/assets/')?(card.data.kind==='paper'?paperCover:newsCover):supplied;
    visual=<div className="relay-card-cover"><ResilientCardImage src={cover} alt={title} label="简报"/></div>;
  }else if(card.type==='goal'){
    const done=card.data.milestones.filter(item=>item.done).length,total=card.data.milestones.length;
    summary=card.data.notes||card.data.milestones.map(item=>item.text).join('；');
    visual=<div className="relay-card-visual"><Target/><div className="relay-card-progress" role="progressbar" aria-label="目标进度" aria-valuenow={done} aria-valuemin={0} aria-valuemax={Math.max(1,total)}><span style={{width:`${total?done/total*100:0}%`}}/></div><span>{done}/{total}</span></div>;
  }else if(card.type==='map'){
    summary=card.data.overview||card.data.routeSummary||card.data.address||'';
    visual=<div className="relay-card-map-visual" aria-label="路线预览"><svg viewBox="0 0 310 84" aria-hidden="true"><path d="M0 22h310M0 62h310M57 0v84M155 0v84M261 0v84" stroke="currentColor" opacity=".15"/><path d="M57 62h98V22h106" fill="none" stroke="currentColor" strokeWidth="4" strokeLinejoin="round"/><circle cx="57" cy="62" r="6"/><circle cx="261" cy="22" r="6"/></svg><MapPin/></div>;
  }else if(card.type==='reminder'){
    summary=[card.data.dueLabel,card.data.note].filter(Boolean).join(' · ');visual=<div className="relay-card-visual"><Bell/><span>{card.data.completed?'已完成':card.data.dueLabel}</span></div>;
  }else if(card.type==='approval'){
    summary=card.data.impactNote;visual=<div className="relay-card-visual"><ShieldCheck/><span>{card.data.status==='pending'?'等待确认':card.data.status==='approved'?'已批准':'已拒绝'}</span></div>;
  }else if(card.type==='file'){
    summary=card.data.previewText||card.data.path;visual=<div className="relay-card-visual"><FileText/><span>{card.data.name}</span></div>;
  }else{summary=card.data.summary||'';visual=<div className="relay-card-visual"><FileText/></div>}
  return <>
    <button type="button" className="relay-chat-card-preview" onClick={()=>setOpen(true)} aria-label={`查看卡片：${title}`}>
      {visual}<span className="relay-card-preview-body"><strong>{title}</strong>{summary&&<span className="relay-card-preview-summary">{summary}</span>}</span>
    </button>
    {open&&<CenteredDialog title={title} onClose={()=>setOpen(false)}><div className="relay-card-detail"><InteractiveCardRenderer {...props}
      onOpenBriefing={item=>{setOpen(false);props.onOpenBriefing(item)}}
      onAskAboutBriefing={item=>{setOpen(false);props.onAskAboutBriefing(item)}}
      onPreviewFile={file=>{setOpen(false);props.onPreviewFile(file)}}
      onAskAboutFile={file=>{setOpen(false);props.onAskAboutFile(file)}}
      onAskAboutMap={props.onAskAboutMap?item=>{setOpen(false);props.onAskAboutMap!(item)}:undefined}
      onExecuteDeviceAction={props.onExecuteDeviceAction?action=>{setOpen(false);props.onExecuteDeviceAction!(action)}:undefined}
      onOpenLightbox={props.onOpenLightbox?image=>{setOpen(false);props.onOpenLightbox!(image)}:undefined}
    /></div></CenteredDialog>}
  </>;
}
