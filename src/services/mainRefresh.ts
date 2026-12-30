export interface MainRoute {
  main: string;
  sessions: string[];
  generation: number;
  previous?: string;
  mobileRefresh?: boolean;
  refreshId?: string;
  status?: string;
  error?: { id: string; reason: string };
}

export function parseMainRoute(value: unknown): MainRoute {
  const r = value as MainRoute;
  if (!r?.main || !Number.isSafeInteger(r.generation) || !Array.isArray(r.sessions)
      || !r.sessions.includes(r.main)
      || !r.sessions.every(id => typeof id === 'string' && /^session-[a-f0-9-]{36}$/.test(id))) {
    throw new Error('主会话信息不完整，请重新打开菜单');
  }
  return r;
}

// Only the first request can start a switch. After a lost response, read back
// the committed generation and request ID instead of creating another session.
export async function refreshMain(
  before: MainRoute, id: string,
  call: (endpoint: string, args: Record<string, unknown>) => Promise<unknown>,
  wait = () => new Promise(resolve => setTimeout(resolve, 1200))
): Promise<MainRoute> {
  const deadline = Date.now() + 100000;
  for (let i = 0; i < 85 && Date.now() < deadline; i++) {
    if (i) await wait();
    let route: MainRoute;
    try {
      route = parseMainRoute(await (i === 0
        ? call('xiaojing/refresh', { id, main: before.main, generation: before.generation, confirm: true })
        : call('xiaojing/route', {})));
    } catch { continue; }
    if (route.refreshId === id && route.generation === before.generation + 1
        && route.previous === before.main && route.main !== before.main) return route;
    if (route.main !== before.main || route.generation !== before.generation || route.status === 'stale')
      throw new Error('主会话已变更，请重新打开菜单查看');
    const status = route.error?.id === id ? route.error.reason : route.status;
    if (status === 'busy') throw new Error('会话忙或有日程即将触发，请稍后再试');
    if (status === 'failed') throw new Error('交接未完成，当前主会话仍保留');
  }
  throw new Error('暂时无法确认刷新结果，请重新打开菜单查看主会话');
}
