import { normalizeConfig, type EventStatePayload, type LiveStatePayload } from '@/utils/knuNpmScoring';

/**
 * 2026 KNU X NPM MAHJONG TEAM LEAGUE 정적 아카이브 데이터 로더
 * - 대회 종료(2026-11-28, 전체 42경기 완료) 이후 Cloudflare Worker API 호출 및 폴링을 완전히 제거하고,
 *   코드 스플릿된 정적 JSON 스냅샷을 로드합니다.
 */
let cachedStaticState: EventStatePayload | null = null;

export async function loadStaticEventState(): Promise<EventStatePayload> {
  if (cachedStaticState) return cachedStaticState;
  const mod = await import('@/data/knuNpm2026FinalState.json');
  const raw: any = mod.default ?? mod;
  cachedStaticState = {
    updatedAt: Number(raw?.updatedAt || 0),
    config: normalizeConfig(raw?.config),
    results: raw?.results && typeof raw.results === 'object' ? raw.results : {},
    auditLog: [],
    serverTime: Number(raw?.updatedAt || 0),
  };
  return cachedStaticState;
}

export async function fetchEventState(): Promise<EventStatePayload> {
  return loadStaticEventState();
}

export async function fetchLiveState(): Promise<LiveStatePayload> {
  const st = await loadStaticEventState();
  return {
    updatedAt: st.updatedAt,
    liveGames: {},
    serverTime: st.updatedAt,
  };
}
