import React, { useEffect, useRef } from 'react';
import { Archive, FlaskConical, FolderOpen, Heart, Monitor, Settings2, Smartphone, Target, Wallet, X } from 'lucide-react';
import { NavChatIcon, NavFeedsIcon } from './AppIcons';
import type { TabKey } from '../types/relay';

export type SpaceDestination = 'home' | 'finance' | 'device' | 'environment' | 'library';
type Destination = { tab: TabKey; section?: SpaceDestination };
type MenuItem = Destination & { label:string; Icon:React.ElementType };
const primary = [
  { tab: 'chat', label: '聊天', Icon: NavChatIcon },
  { tab: 'research', label: '动态', Icon: NavFeedsIcon },
] as const;
const secondary = [
  { label: '科研', tab: 'lab', Icon: FlaskConical },
  { label: '目标', tab: 'goals', Icon: Target },
  { label: '财务', tab: 'space', section: 'finance', Icon: Wallet },
  { label: '健康', tab: 'health', Icon: Heart },
  { label: '文件', tab: 'space', section: 'library', Icon: FolderOpen },
  { label: '资料库', tab: 'space', section: 'home', Icon: Archive },
] satisfies (Destination & { label: string; Icon: React.ElementType })[];
const connections = [
  { label: '设备', tab: 'space', section: 'environment', Icon: Monitor },
  { label: '手机', tab: 'space', section: 'device', Icon: Smartphone },
] satisfies (Destination & { label: string; Icon: React.ElementType })[];
interface Props {
  activeTab: TabKey;
  activeSection: SpaceDestination;
  onNavigate: (tab: TabKey, section?: SpaceDestination) => void;
}
export function PrimaryNavigation({ activeTab, onNavigate }: Pick<Props,'activeTab'|'onNavigate'>) {
  return <nav className="relay-bottom-nav relay-primary-nav" aria-label="主导航">
    {primary.map(({tab,label,Icon}) => <button key={tab} type="button" aria-label={label} title={label} aria-current={activeTab===tab ? 'page' : undefined} onClick={()=>onNavigate(tab)}>
      <Icon active={activeTab===tab} className={activeTab===tab ? 'relay-nav-active' : 'relay-nav-inactive'}/>
    </button>)}
  </nav>;
}
export function NavigationMenu({activeTab,activeSection,onNavigate,name,avatar,onSettings,onClose,footer}:Props & {
  name:string; avatar:string; onSettings:()=>void; onClose?:()=>void; footer?:React.ReactNode;
}) {
  const menu = useRef<HTMLDivElement>(null);
  useEffect(()=>{
    if (!onClose) return;
    const previous=document.activeElement as HTMLElement|null;
    menu.current?.querySelector<HTMLButtonElement>('[aria-label="关闭菜单"]')?.focus();
    return ()=>previous?.focus();
  },[Boolean(onClose)]);
  const isActive = (item:Destination) => activeTab===item.tab && (item.tab!=='space' || activeSection===item.section);
  const rows = (items:MenuItem[]) => items.map(item=><button key={item.label} type="button" className="relay-menu-row" aria-current={isActive(item)?'page':undefined} onClick={()=>onNavigate(item.tab,item.section)}><item.Icon/><span>{item.label}</span></button>);
  return <div ref={menu} className="relay-navigation-menu" onKeyDown={event=>{
    if(!onClose)return;
    if(event.key==='Escape'){event.preventDefault();onClose();}
    if(event.key==='Tab'){
      const buttons=[...menu.current!.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')];
      const first=buttons[0],last=buttons.at(-1);
      if(event.shiftKey&&document.activeElement===first){event.preventDefault();last?.focus();}
      else if(!event.shiftKey&&document.activeElement===last){event.preventDefault();first?.focus();}
    }
  }}>
    <header><button type="button" className="relay-menu-profile" onClick={onSettings}><img src={avatar} alt=""/><strong>{name}</strong></button>{onClose&&<button type="button" className="relay-icon-button" aria-label="关闭菜单" onClick={onClose}><X/></button>}</header>
    <div className="relay-menu-scroll"><nav aria-label="主要页面">{primary.map(({tab,label,Icon})=><button key={tab} type="button" className="relay-menu-row" aria-current={activeTab===tab?'page':undefined} onClick={()=>onNavigate(tab)}><Icon active={activeTab===tab}/><span>{label}</span></button>)}</nav>
      <nav aria-label="资料与记录"><h2>资料与记录</h2>{rows(secondary)}</nav>
      <nav aria-label="连接与设备"><h2>连接与设备</h2>{rows(connections)}</nav>
    </div>
    <footer><button type="button" className="relay-menu-row" onClick={onSettings}><Settings2/><span>设置</span></button>{footer}</footer>
  </div>;
}
