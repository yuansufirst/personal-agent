import React from 'react';
import { FlaskConical, Wallet, Heart, FolderOpen, Monitor, Smartphone } from 'lucide-react';

export type LibrarySection='research'|'finance'|'health'|'files'|'devices'|'phone';
export function LibraryHome({onSelect}:{onSelect:(section:LibrarySection)=>void}){
  return <section className="relay-library-home"><h1>Library</h1><div className="relay-library-grid">
    {([
      ['research','科研',FlaskConical],['finance','财务',Wallet],['health','健康',Heart],
      ['files','文件',FolderOpen],['devices','设备',Monitor],['phone','手机',Smartphone],
    ] as const).map(([key,label,Icon])=><button key={key} type="button" onClick={()=>onSelect(key)}><Icon/><span>{label}</span></button>)}
  </div></section>;
}
