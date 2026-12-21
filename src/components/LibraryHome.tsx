import React from 'react';
import { FlaskConical, Wallet, Heart, Target } from 'lucide-react';

export type LibrarySection = 'research' | 'goals' | 'finance' | 'health';
export function LibraryHome({onSelect}:{onSelect:(section:LibrarySection)=>void}){
  return <section className="relay-library-home"><h1>资料库</h1><div className="relay-library-grid">
    {([
      ['research','科研',FlaskConical],['goals','目标',Target],['finance','财务',Wallet],['health','健康',Heart],
    ] as const).map(([key,label,Icon])=><button key={key} type="button" onClick={()=>onSelect(key)}><Icon/><span>{label}</span></button>)}
  </div></section>;
}
