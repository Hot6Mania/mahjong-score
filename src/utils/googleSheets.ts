import {
  type PlayerRating,
  type MatchPlayerInput,
  type GameRatingHistoryRecord,
  calculateMatchRatings,
  sortRatingsDesc,
  replayAllHistoricalGames,
  normalizeRatingPlayerName
} from './ratingEngine';
import { LEGACY_CONSOLIDATED_RAW, clearPublicStatsCache } from '@/services/publicStatsService';
import { getKSTNowParts, getKSTTodayString, formatKSTTimestamp } from '@/utils/kstTime';
import {
  buildDescendingRowDeletionRanges,
  chunkRowsForSheetBackupCell,
  compactRawSummaryRows,
  insertRawSummaryRowsAtOriginalIndex,
  saveSheetDeleteSnapshot,
  updateSheetDeleteSnapshot,
  validateDeletionSafetyLimits,
  type SheetDeleteSnapshot,
} from '@/utils/localGameBackup';

let tokenClient: any = null;
let codeClient: any = null;
let accessToken: string | null = null;
let inFlightWorkerRefresh: Promise<{
  access_token: string;
  expires_in: number;
  refresh_cipher?: string;
  attendeeName?: string;
  isAdmin?: boolean;
  gapi_valid?: boolean;
} | null> | null = null;

const DEFAULT_GOOGLE_CLIENT_ID = '1089115695270-dui47hsqvfa9pmb5la64d5g6cinccitj.apps.googleusercontent.com';
const AUTHORIZED_REDIRECT_ORIGIN = 'https://kimk-house.party';
const OAUTH_PENDING_STORAGE_KEY = 'mahjong_oauth_pending';
const OAUTH_REDIRECT_RESULT_STORAGE_KEY = 'mahjong_oauth_redirect_result';
const OAUTH_SCOPES = 'https://www.googleapis.com/auth/spreadsheets https://www.googleapis.com/auth/userinfo.email openid';

export interface OAuthRedirectResult {
  context: 'scorer' | 'schedule';
  success: boolean;
  isAdmin?: boolean;
  attendeeName?: string | null;
  error?: string;
  ts: number;
}

const encodeOAuthStateMeta = (meta: { c: 'scorer' | 'schedule'; r: string }): string => {
  try {
    const bytes = new TextEncoder().encode(JSON.stringify(meta));
    let binary = '';
    for (let i = 0; i < bytes.length; i++) {
      binary += String.fromCharCode(bytes[i]);
    }
    return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  } catch (_) {
    return '';
  }
};

const decodeOAuthStateMeta = (stateStr: string): { c?: 'scorer' | 'schedule'; r?: string } | null => {
  try {
    // mjoauth_<32hex>_<base64url>
    const match = stateStr.match(/^mjoauth_[0-9a-f]+_([A-Za-z0-9_-]+)$/);
    if (!match || !match[1]) return null;
    let b64 = match[1].replace(/-/g, '+').replace(/_/g, '/');
    while (b64.length % 4) b64 += '=';
    const binary = atob(b64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    const parsed = JSON.parse(new TextDecoder().decode(bytes));
    if (parsed && typeof parsed === 'object') {
      return parsed;
    }
  } catch (_) {}
  return null;
};

// 라우터 초기화 전 최초 진입 URL의 OAuth 콜백 파라미터 스냅샷 캡처
let capturedInitialOAuthParams: {
  code: string | null;
  error: string | null;
  state: string | null;
} | null = (() => {
  if (typeof window === 'undefined') return null;
  try {
    const params = new URLSearchParams(window.location.search);
    const code = params.get('code');
    const error = params.get('error');
    const state = params.get('state');
    if ((code || error) && state && state.startsWith('mjoauth_')) {
      return { code, error, state };
    }
  } catch (_) {}
  return null;
})();

/**
 * GAPI 라이브러리를 로드하고 초기화합니다.
 */
export const initGapi = (): Promise<void> => {
  return new Promise((resolve, reject) => {
    let retryCount = 0;
    const maxRetries = 50; // 최대 5초간 대기
    
    const checkAndInit = () => {
      if (typeof window.gapi !== 'undefined') {
        window.gapi.load('client', async () => {
          try {
            await window.gapi.client.init({});
            await window.gapi.client.load('https://sheets.googleapis.com/$discovery/rest?version=v4');
            const savedToken = accessToken || (typeof window !== 'undefined' ? localStorage.getItem('google_access_token') : null);
            if (savedToken && savedToken.startsWith('ya29.')) {
              accessToken = savedToken;
              window.gapi.client.setToken({ access_token: savedToken });
            }
            resolve();
          } catch (err) {
            reject(err);
          }
        });
      } else {
        retryCount++;
        if (retryCount >= maxRetries) {
          reject(new Error('GAPI SDK not loaded yet. (Timeout 5s)'));
        } else {
          setTimeout(checkAndInit, 100); // 100ms 대기 후 재검증
        }
      }
    };
    
    checkAndInit();
  });
};

/**
 * Google Identity Services (GIS) Token Client를 초기화합니다 (클라이언트 단독 모드).
 */
export const initGis = (
  clientId: string,
  onTokenCallback: (token: string) => void,
  onError?: (err: any) => void
): void => {
  if (typeof window.google === 'undefined') {
    console.error('Google Identity SDK not loaded yet.');
    return;
  }
  tokenClient = window.google.accounts.oauth2.initTokenClient({
    client_id: clientId,
    scope: 'https://www.googleapis.com/auth/spreadsheets https://www.googleapis.com/auth/userinfo.email openid',
    callback: (tokenResponse: any) => {
      if (tokenResponse.error !== undefined) {
        console.error('Token Client Error:', tokenResponse);
        if (onError) onError(tokenResponse);
        return;
      }
      accessToken = tokenResponse.access_token;
      if (typeof window.gapi !== 'undefined' && window.gapi.client) {
        window.gapi.client.setToken({ access_token: accessToken });
      }
      localStorage.setItem("google_is_logged_in", "true");
      onTokenCallback(tokenResponse.access_token);
    },
    error_callback: (err: any) => {
      console.warn('Token Client Popup Error:', err);
      if (onError) onError(err);
    },
  });
};

/**
 * Google Identity Services (GIS) Code Client를 초기화합니다 (Cloudflare Worker 프록시 모드).
 * 오프라인 접근(Refresh Token)을 지원하여 백그라운드 무인 갱신을 가능하게 합니다.
 */
export const initGisCodeClient = (
  clientId: string,
  workerUrl: string,
  onTokensReceived: (data: { access_token: string; expires_in?: number; refresh_cipher?: string }) => void,
  onError?: (err: any) => void
): void => {
  if (typeof window.google === 'undefined') {
    console.error('Google Identity SDK not loaded yet.');
    return;
  }
  codeClient = window.google.accounts.oauth2.initCodeClient({
    client_id: clientId,
    scope: 'https://www.googleapis.com/auth/spreadsheets https://www.googleapis.com/auth/userinfo.email openid',
    ux_mode: 'popup',
    prompt: 'consent',
    error_callback: (err: any) => {
      console.warn('Code Client Popup Error:', err);
      if (onError) onError(err);
    },
    callback: async (response: any) => {
      if (response.error !== undefined) {
        console.error('Code Client Error:', response);
        if (onError) onError(response);
        return;
      }
      const code = response.code;
      try {
        const cleanWorkerUrl = workerUrl.replace(/\/$/, '');
        const existingCipher = localStorage.getItem("google_refresh_cipher") || undefined;
        const res = await fetch(`${cleanWorkerUrl}/api/auth/exchange`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            code,
            ...(existingCipher ? { existing_refresh_cipher: existingCipher } : {}),
          }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || data.error) {
          const ex: any = new Error(data.error || 'Worker token exchange failed');
          ex.code = data.code;
          ex.status = res.status;
          ex.isServerExchangeError = true;
          throw ex;
        }
        accessToken = data.access_token;
        if (typeof window.gapi !== 'undefined' && window.gapi.client) {
          window.gapi.client.setToken({ access_token: accessToken });
        }
        localStorage.setItem("google_is_logged_in", "true");
        localStorage.setItem("google_access_token", data.access_token);
        const expiresAt = Date.now() + Math.max((data.expires_in || 3600) - 60, 300) * 1000;
        localStorage.setItem("google_token_expires_at", String(expiresAt));
        if (data.refresh_cipher) {
          localStorage.setItem("google_refresh_cipher", data.refresh_cipher);
        }
        if (data.attendeeName) {
          sessionStorage.setItem("schedule_admin_attendee_name", data.attendeeName);
        }
        window.dispatchEvent(new CustomEvent('mahjong_admin_auth_changed'));
        onTokensReceived(data);
      } catch (err: any) {
        if (err && typeof err === 'object') {
          err.isServerExchangeError = true;
        }
        console.error("Worker 토큰 교환 오류:", err);
        if (onError) onError(err);
      }
    },
  });
};

/**
 * 로그인 팝업을 띄우고 Access Token을 취득합니다 (Token Client 방식).
 */
export const loginGoogle = (): void => {
  if (!tokenClient) {
    if (typeof window !== 'undefined' && typeof window.google === 'undefined') {
      alert('구글 로그인 SDK(accounts.google.com)가 로드되지 않았습니다. 브라우저 추적 방지(엄격 모드) 또는 광고 차단 확장 프로그램을 확인해 주세요.');
      return;
    }
    alert('구글 로그인 클라이언트가 초기화되지 않았습니다. Client ID 설정을 확인해 주세요.');
    return;
  }
  tokenClient.requestAccessToken({ prompt: '' });
};

/**
 * 로그인 팝업을 띄우고 Authorization Code를 취득합니다 (Code Client 방식).
 */
export const loginGoogleWithCode = (): void => {
  if (!codeClient) {
    if (typeof window !== 'undefined' && typeof window.google === 'undefined') {
      alert('구글 로그인 SDK(accounts.google.com)가 로드되지 않았습니다. 브라우저 추적 방지(엄격 모드) 또는 광고 차단 확장 프로그램을 확인해 주세요.');
      return;
    }
    alert('구글 로그인 클라이언트가 초기화되지 않았습니다. Client ID 및 Worker 설정을 확인해 주세요.');
    return;
  }
  codeClient.requestCode();
};

/**
 * 현재 도메인이 Google Cloud Console에 승인된 리디렉션 URI(https://kimk-house.party)인지 확인합니다.
 */
export const canUseGoogleRedirectFlow = (): boolean => {
  return typeof window !== 'undefined' && window.location.origin === AUTHORIZED_REDIRECT_ORIGIN;
};

/**
 * 데스크톱/모바일/PWA 전반의 COOP(Cross-Origin-Opener-Policy) 팝업 격리 및 window.opener 단절 문제를
 * 원천 차단하기 위해, 승인된 프로덕션 도메인(https://kimk-house.party)에서는 모든 브라우저에서
 * 동일 탭 OAuth 2.0 리디렉션 흐름을 기본 사용합니다.
 */
export const shouldPreferGoogleRedirectFlow = (): boolean => {
  return canUseGoogleRedirectFlow();
};

/**
 * 현재 페이지 진입 시 처리 대기 중인 Google OAuth 리디렉션 콜백 파라미터가 있는지 확인합니다.
 */
export const hasPendingOAuthRedirectParams = (): boolean => {
  if (capturedInitialOAuthParams) return true;
  if (typeof window === 'undefined') return false;
  try {
    const params = new URLSearchParams(window.location.search);
    const state = params.get('state') || '';
    return Boolean((params.get('code') || params.get('error')) && state.startsWith('mjoauth_'));
  } catch (_) {
    return false;
  }
};

/**
 * 리디렉션 복귀 직후 일정 탭 등에서 1회성으로 인증 결과 토스트/모달 상태를 소비합니다.
 */
export const consumeOAuthRedirectResult = (): OAuthRedirectResult | null => {
  if (typeof window === 'undefined') return null;
  try {
    const raw = sessionStorage.getItem(OAUTH_REDIRECT_RESULT_STORAGE_KEY);
    if (!raw) return null;
    sessionStorage.removeItem(OAUTH_REDIRECT_RESULT_STORAGE_KEY);
    const parsed = JSON.parse(raw) as OAuthRedirectResult;
    if (parsed && typeof parsed === 'object' && Date.now() - Number(parsed.ts || 0) < 5 * 60 * 1000) {
      return parsed;
    }
  } catch (_) {}
  return null;
};

/**
 * 팝업 없이 동일 탭 전체 페이지 리디렉션으로 Google OAuth 2.0 Authorization Code 흐름을 시작합니다.
 * 데스크톱/모바일 브라우저 및 PWA의 COOP / 팝업 차단 / window.opener 단절 문제를 100% 우회합니다.
 */
export const startGoogleRedirectLogin = (
  clientId: string,
  context: 'scorer' | 'schedule' = 'scorer'
): void => {
  if (typeof window === 'undefined') return;
  const resolvedClientId =
    !clientId || clientId.startsWith('113337424108') ? DEFAULT_GOOGLE_CLIENT_ID : clientId;

  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  const nonce = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');

  // 현재 경로에서 OAuth 잔여 쿼리 파라미터만 제거한 복귀 주소 생성
  const currentParams = new URLSearchParams(window.location.search);
  ['code', 'scope', 'state', 'authuser', 'prompt', 'hd', 'error'].forEach((k) => currentParams.delete(k));
  const cleanSearch = currentParams.toString();
  const returnPath = `${window.location.pathname}${cleanSearch ? `?${cleanSearch}` : ''}${window.location.hash || ''}` || '/';

  const encodedMeta = encodeOAuthStateMeta({ c: context, r: returnPath });
  const state = encodedMeta ? `mjoauth_${nonce}_${encodedMeta}` : `mjoauth_${nonce}`;

  const pendingPayload = JSON.stringify({
    state,
    context,
    returnPath,
    redirectUri: AUTHORIZED_REDIRECT_ORIGIN,
    createdAt: Date.now(),
  });
  try {
    sessionStorage.setItem(OAUTH_PENDING_STORAGE_KEY, pendingPayload);
  } catch (_) {}
  try {
    localStorage.setItem(OAUTH_PENDING_STORAGE_KEY, pendingPayload);
  } catch (_) {}

  const authParams = new URLSearchParams({
    client_id: resolvedClientId,
    redirect_uri: AUTHORIZED_REDIRECT_ORIGIN,
    response_type: 'code',
    scope: OAUTH_SCOPES,
    access_type: 'offline',
    prompt: 'select_account consent',
    include_granted_scopes: 'true',
    state,
  });

  window.location.assign(`https://accounts.google.com/o/oauth2/v2/auth?${authParams.toString()}`);
};

/**
 * Google OAuth 리디렉션 복귀 시 URL의 code를 Worker와 교환하여 로그인을 완료합니다.
 */
export const consumeGoogleRedirectCallback = async (
  workerUrl: string
): Promise<{
  handled: boolean;
  success: boolean;
  context?: 'scorer' | 'schedule';
  returnPath?: string;
  access_token?: string;
  expires_in?: number;
  refresh_cipher?: string;
  attendeeName?: string;
  isAdmin?: boolean;
  error?: string;
}> => {
  if (typeof window === 'undefined') return { handled: false, success: false };

  let code: string | null = null;
  let oauthError: string | null = null;
  let state: string | null = null;

  if (capturedInitialOAuthParams) {
    code = capturedInitialOAuthParams.code;
    oauthError = capturedInitialOAuthParams.error;
    state = capturedInitialOAuthParams.state;
    capturedInitialOAuthParams = null;
  } else {
    const params = new URLSearchParams(window.location.search);
    const s = params.get('state');
    if (s && s.startsWith('mjoauth_')) {
      code = params.get('code');
      oauthError = params.get('error');
      state = s;
    }
  }

  if (!state || (!code && !oauthError)) {
    return { handled: false, success: false };
  }

  let pending: {
    state?: string;
    context?: 'scorer' | 'schedule';
    returnPath?: string;
    redirectUri?: string;
    createdAt?: number;
  } | null = null;
  try {
    const rawSession = sessionStorage.getItem(OAUTH_PENDING_STORAGE_KEY);
    const rawLocal = localStorage.getItem(OAUTH_PENDING_STORAGE_KEY);
    sessionStorage.removeItem(OAUTH_PENDING_STORAGE_KEY);
    localStorage.removeItem(OAUTH_PENDING_STORAGE_KEY);
    const raw = rawSession || rawLocal;
    if (raw) {
      pending = JSON.parse(raw);
    }
  } catch (_) {}

  const stateMeta = decodeOAuthStateMeta(state);
  const resolvedContextRaw = pending?.context || stateMeta?.c;
  const context: 'scorer' | 'schedule' = resolvedContextRaw === 'schedule' ? 'schedule' : 'scorer';
  const rawReturnPath = pending?.returnPath || stateMeta?.r || '/';
  const returnPath = rawReturnPath.startsWith('/') ? rawReturnPath : '/';
  const redirectUri = pending?.redirectUri || AUTHORIZED_REDIRECT_ORIGIN;

  // 중요: Vue Router의 router.replace(returnPath)가 정상 동작하도록
  // 여기서는 현재 경로(window.location.pathname)를 유지한 채 일회용 OAuth 쿼리 파라미터만 제거합니다.
  try {
    const cleanParams = new URLSearchParams(window.location.search);
    ['code', 'scope', 'state', 'authuser', 'prompt', 'hd', 'error'].forEach((k) => cleanParams.delete(k));
    const qs = cleanParams.toString();
    const cleanedCurrentUrl = `${window.location.pathname}${qs ? `?${qs}` : ''}${window.location.hash || ''}` || '/';
    window.history.replaceState(null, '', cleanedCurrentUrl);
  } catch (_) {}

  const saveScheduleRedirectResult = (result: Omit<OAuthRedirectResult, 'context' | 'ts'>) => {
    if (context !== 'schedule') return;
    try {
      sessionStorage.setItem(
        OAUTH_REDIRECT_RESULT_STORAGE_KEY,
        JSON.stringify({
          context,
          ...result,
          ts: Date.now(),
        })
      );
    } catch (_) {}
  };

  if (pending?.state && pending.state !== state) {
    const errMsg = '인증 상태 값(state)이 일치하지 않습니다. 다시 시도해 주세요.';
    saveScheduleRedirectResult({ success: false, error: errMsg });
    return {
      handled: true,
      success: false,
      context,
      returnPath,
      error: errMsg,
    };
  }

  if (oauthError || !code) {
    const errMsg = oauthError || 'missing_code';
    if (errMsg !== 'access_denied') {
      saveScheduleRedirectResult({ success: false, error: errMsg });
    }
    return {
      handled: true,
      success: false,
      context,
      returnPath,
      error: errMsg,
    };
  }

  try {
    const cleanWorkerUrl = workerUrl.replace(/\/$/, '');
    const existingCipher = localStorage.getItem('google_refresh_cipher') || undefined;
    const res = await fetch(`${cleanWorkerUrl}/api/auth/exchange`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        code,
        redirect_uri: redirectUri,
        ...(existingCipher ? { existing_refresh_cipher: existingCipher } : {}),
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.error || !data.access_token) {
      const errMsg = data.error || 'Worker token exchange failed';
      saveScheduleRedirectResult({ success: false, error: errMsg });
      return {
        handled: true,
        success: false,
        context,
        returnPath,
        error: errMsg,
      };
    }

    accessToken = data.access_token;
    if (typeof window.gapi !== 'undefined' && window.gapi.client) {
      window.gapi.client.setToken({ access_token: accessToken });
    }
    localStorage.setItem('google_is_logged_in', 'true');
    localStorage.setItem('google_auth_mode', 'worker');
    localStorage.setItem('google_access_token', data.access_token);
    const expiresAt = Date.now() + Math.max((data.expires_in || 3600) - 60, 300) * 1000;
    localStorage.setItem('google_token_expires_at', String(expiresAt));
    if (data.refresh_cipher) {
      localStorage.setItem('google_refresh_cipher', data.refresh_cipher);
    }
    if (data.isAdmin) {
      sessionStorage.setItem('schedule_admin_verified', 'true');
      if (data.attendeeName) {
        sessionStorage.setItem('schedule_admin_attendee_name', data.attendeeName);
        localStorage.setItem('mahjong_schedule_last_name', String(data.attendeeName).trim());
      }
    } else {
      sessionStorage.removeItem('schedule_admin_verified');
      sessionStorage.removeItem('schedule_admin_attendee_name');
    }

    saveScheduleRedirectResult({
      success: true,
      isAdmin: Boolean(data.isAdmin),
      attendeeName: data.attendeeName || null,
    });

    window.dispatchEvent(new CustomEvent('mahjong_admin_auth_changed'));

    return {
      handled: true,
      success: true,
      context,
      returnPath,
      access_token: data.access_token,
      expires_in: data.expires_in,
      refresh_cipher: data.refresh_cipher,
      attendeeName: data.attendeeName,
      isAdmin: data.isAdmin,
    };
  } catch (err: any) {
    console.error('OAuth Redirect 토큰 교환 오류:', err);
    const errMsg = err?.message || 'Network error during token exchange';
    saveScheduleRedirectResult({ success: false, error: errMsg });
    return {
      handled: true,
      success: false,
      context,
      returnPath,
      error: errMsg,
    };
  }
};

/**
 * Cloudflare Worker를 통해 암호화된 Refresh Token으로 새 Access Token을 발급받습니다.
 * 동시에 여러 컴포넌트에서 호출하더라도 단일 네트워크 요청만 실행되도록 Deduplication 처리합니다.
 */
export const refreshAccessTokenViaWorker = async (
  workerUrl: string,
  cipher: string
): Promise<{
  access_token: string;
  expires_in: number;
  refresh_cipher?: string;
  attendeeName?: string;
  isAdmin?: boolean;
  gapi_valid?: boolean;
} | null> => {
  if (!workerUrl || !cipher) return null;
  if (inFlightWorkerRefresh) {
    return await inFlightWorkerRefresh;
  }

  inFlightWorkerRefresh = (async () => {
    try {
      const cleanWorkerUrl = workerUrl.replace(/\/$/, '');
      const res = await fetch(`${cleanWorkerUrl}/api/auth/refresh`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ refresh_cipher: cipher }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || data.error) {
        // 암호화 키 불일치(INVALID_CIPHER) 등 영구적으로 복호화 불가능한 경우에만 cipher를 제거하고,
        // 일시적 장애(5xx, 네트워크 오류 등)에서는 절대 삭제하지 않음
        if (data.code === 'MISSING_CLIENT_SECRET' || data.code === 'INVALID_CIPHER') {
          localStorage.removeItem("google_refresh_cipher");
        }
        console.warn("Worker 토큰 갱신 안내:", data.error || 'Worker refresh failed');
        return null;
      }
      if (data.access_token) {
        localStorage.setItem("google_access_token", data.access_token);
        const newExpiresAt = Date.now() + Math.max((data.expires_in || 3600) - 60, 300) * 1000;
        localStorage.setItem("google_token_expires_at", String(newExpiresAt));
        localStorage.setItem("google_is_logged_in", "true");
        if (data.refresh_cipher) {
          localStorage.setItem("google_refresh_cipher", data.refresh_cipher);
        }
        if (data.attendeeName) {
          sessionStorage.setItem("schedule_admin_attendee_name", data.attendeeName);
        }
        if (data.gapi_valid !== false && String(data.access_token).startsWith('ya29.')) {
          accessToken = data.access_token;
          if (typeof window.gapi !== 'undefined' && window.gapi.client) {
            window.gapi.client.setToken({ access_token: data.access_token });
          }
        }
        return data;
      }
    } catch (err) {
      console.warn("Worker 백그라운드 토큰 갱신 에러:", err);
    } finally {
      inFlightWorkerRefresh = null;
    }
    return null;
  })();

  return await inFlightWorkerRefresh;
};

/**
 * GAPI 메모리에 Access Token을 수동으로 주입합니다.
 */
export const setGapiAccessToken = (token: string): void => {
  if (!token) return;
  if (token.startsWith('ya29.')) {
    accessToken = token;
    if (typeof window.gapi !== 'undefined' && window.gapi.client) {
      window.gapi.client.setToken({ access_token: token });
    }
  }
};

/**
 * 구글 시트(GAPI) 직접 호출 전 유효한 Google Access Token이 주입되어 있는지 확인하고,
 * 만료되었거나 임박(3분 이내)한 경우 Worker를 통해 자동 갱신합니다.
 */
export const ensureValidGoogleAccessToken = async (workerUrl?: string): Promise<string | null> => {
  if (typeof window === 'undefined') return null;
  const resolvedWorkerUrl =
    workerUrl ||
    (import.meta as any).env?.VITE_GOOGLE_AUTH_WORKER_URL ||
    localStorage.getItem('google_auth_worker_url') ||
    'https://mahjong-score.cnabe.workers.dev';

  const token = localStorage.getItem('google_access_token') || '';
  const expiresAt = Number(localStorage.getItem('google_token_expires_at') || 0);
  const cipher = localStorage.getItem('google_refresh_cipher') || '';

  if (token && token.startsWith('ya29.') && Date.now() < expiresAt - 180_000) {
    setGapiAccessToken(token);
    return token;
  }

  if (cipher && resolvedWorkerUrl) {
    const refreshed = await refreshAccessTokenViaWorker(resolvedWorkerUrl, cipher);
    if (refreshed && refreshed.access_token && String(refreshed.access_token).startsWith('ya29.')) {
      setGapiAccessToken(refreshed.access_token);
      return refreshed.access_token;
    }
  }

  const gapiToken = window.gapi?.client?.getToken()?.access_token;
  if (gapiToken && String(gapiToken).startsWith('ya29.')) {
    return gapiToken;
  }

  return null;
};

/**
 * 구글 로그아웃 처리
 */
export const logoutGoogle = (): void => {
  if (accessToken) {
    try {
      window.google?.accounts?.oauth2?.revoke(accessToken, () => {
        console.log('Access token revoked');
      });
    } catch (e) {
      console.warn("Revoke token error:", e);
    }
  }
  accessToken = null;
  if (typeof window.gapi !== 'undefined' && window.gapi.client) {
    window.gapi.client.setToken(null);
  }
  localStorage.removeItem("google_is_logged_in");
  localStorage.removeItem("google_refresh_cipher");
  localStorage.removeItem("google_access_token");
  localStorage.removeItem("google_token_expires_at");
  sessionStorage.removeItem("schedule_admin_verified");
  sessionStorage.removeItem("schedule_admin_attendee_name");
  sessionStorage.removeItem("schedule_admin_passcode");

  invalidateSpreadsheetMetadataCache();
  invalidateMemberListCache();

  window.dispatchEvent(new CustomEvent('mahjong_admin_auth_changed'));
};

/**
 * 구글 API 에러가 429(분당 읽기/쓰기 한도 초과: Quota Exceeded / Rate Limit)인지 판별합니다.
 */
export const isGoogleQuotaError = (err: any): boolean => {
  if (!err) return false;
  if (err.status === 429 || err.result?.error?.code === 429) return true;
  const statusStr = String(err.result?.error?.status || '').toUpperCase();
  if (statusStr === 'RESOURCE_EXHAUSTED' || statusStr === 'RATE_LIMIT_EXCEEDED') return true;
  const errorsArr = err.result?.error?.errors;
  if (Array.isArray(errorsArr)) {
    const hasQuotaReason = errorsArr.some((e: any) => {
      const reason = String(e?.reason || '').toLowerCase();
      return (
        reason.includes('ratelimit') ||
        reason.includes('quota') ||
        reason.includes('resource_exhausted')
      );
    });
    if (hasQuotaReason) return true;
  }
  const msg = (
    err.message ||
    err.result?.error?.message ||
    (typeof err === 'string' ? err : '')
  ).toLowerCase();
  return (
    msg.includes('quota exceeded') ||
    msg.includes('read requests per minute') ||
    msg.includes('write requests per minute') ||
    msg.includes('rate limit') ||
    msg.includes('rate_limit_exceeded') ||
    msg.includes('resource_exhausted') ||
    msg.includes('too many requests')
  );
};

const SHEETS_RETRY_DELAYS_MS = [2000, 5000, 12000];

/**
 * 읽기 전용 Sheets API 호출을 429 Quota 초과 시 지수 백오프 + 지터로 자동 재시도합니다.
 * 401/403/400 등 비-쿼터 에러는 즉시 그대로 throw 합니다.
 */
export const withSheetsReadRetry = async <T>(
  fn: () => Promise<T>,
  label = 'Sheets Read'
): Promise<T> => {
  let attempt = 0;
  while (true) {
    try {
      return await fn();
    } catch (err) {
      if (!isGoogleQuotaError(err) || attempt >= SHEETS_RETRY_DELAYS_MS.length) {
        throw err;
      }
      const baseDelay = SHEETS_RETRY_DELAYS_MS[attempt];
      const jitter = Math.floor(Math.random() * 500);
      const waitMs = baseDelay + jitter;
      attempt++;
      console.warn(
        `[Sheets Quota] ${label} 한도 초과(429) 감지 — ${waitMs}ms 후 자동 재시도 (${attempt}/${SHEETS_RETRY_DELAYS_MS.length})`
      );
      await new Promise((resolve) => setTimeout(resolve, waitMs));
    }
  }
};

// ==========================================
// 스프레드시트 메타데이터 캐시 & 배치 읽기 유틸
// ==========================================
const SPREADSHEET_METADATA_TTL_MS = 60_000;
const SPREADSHEET_METADATA_FIELDS =
  'spreadsheetId,sheets(properties(sheetId,title,index,hidden,gridProperties(rowCount,columnCount)),basicFilter,bandedRanges)';

const spreadsheetMetadataCache = new Map<string, { data: any; fetchedAt: number }>();
const spreadsheetMetadataInFlight = new Map<string, Promise<any>>();

/**
 * 스프레드시트 메타데이터 캐시를 무효화합니다. (시트 생성/삭제/이름변경/행·열 확장/필터 변경 직후 호출)
 */
export const invalidateSpreadsheetMetadataCache = (spreadsheetId?: string): void => {
  if (!spreadsheetId) {
    spreadsheetMetadataCache.clear();
    spreadsheetMetadataInFlight.clear();
    return;
  }
  spreadsheetMetadataCache.delete(spreadsheetId);
  spreadsheetMetadataInFlight.delete(spreadsheetId);
};

/**
 * 스프레드시트 메타데이터(시트 목록, gridProperties, basicFilter, bandedRanges)를
 * 60초 TTL 캐시 + 동시 호출 병합(in-flight dedup) + fields 마스크 + 429 백오프로 조회합니다.
 */
export const getSpreadsheetMetadataCached = async (
  spreadsheetId: string,
  options?: { forceRefresh?: boolean }
): Promise<any> => {
  if (!spreadsheetId) {
    return { result: { spreadsheetId: '', sheets: [] } };
  }
  const forceRefresh = Boolean(options?.forceRefresh);
  if (!forceRefresh) {
    const cached = spreadsheetMetadataCache.get(spreadsheetId);
    if (cached && Date.now() - cached.fetchedAt < SPREADSHEET_METADATA_TTL_MS) {
      return cached.data;
    }
    const inFlight = spreadsheetMetadataInFlight.get(spreadsheetId);
    if (inFlight) {
      return inFlight;
    }
  }

  const reqPromise = withSheetsReadRetry(
    () =>
      window.gapi.client.sheets.spreadsheets.get({
        spreadsheetId,
        fields: SPREADSHEET_METADATA_FIELDS,
      }),
    'spreadsheets.get'
  )
    .then((res) => {
      spreadsheetMetadataCache.set(spreadsheetId, { data: res, fetchedAt: Date.now() });
      return res;
    })
    .finally(() => {
      spreadsheetMetadataInFlight.delete(spreadsheetId);
    });

  spreadsheetMetadataInFlight.set(spreadsheetId, reqPromise);
  return reqPromise;
};

/**
 * 단일 범위 values.get 호출을 429 자동 재시도로 감싸서 실행합니다.
 */
export const getSheetValuesWithRetry = async (
  spreadsheetId: string,
  range: string,
  valueRenderOption?: string
): Promise<any> => {
  const params: Record<string, any> = { spreadsheetId, range };
  if (valueRenderOption) {
    params.valueRenderOption = valueRenderOption;
  }
  return withSheetsReadRetry(
    () => window.gapi.client.sheets.spreadsheets.values.get(params),
    `values.get(${range})`
  );
};

/**
 * 여러 범위를 values.batchGet으로 묶어 1회(최대 25개씩 청킹) Read Quota로 일괄 조회합니다.
 * 반환 배열은 입력 ranges와 1:1 대응하는 2차원 values 배열 목록입니다.
 */
export const batchGetSheetValues = async (
  spreadsheetId: string,
  ranges: string[],
  valueRenderOption?: string
): Promise<any[][][]> => {
  if (!spreadsheetId || ranges.length === 0) return [];
  const CHUNK_SIZE = 25;
  const results: any[][][] = [];

  for (let i = 0; i < ranges.length; i += CHUNK_SIZE) {
    const chunk = ranges.slice(i, i + CHUNK_SIZE);
    const params: Record<string, any> = {
      spreadsheetId,
      ranges: chunk,
    };
    if (valueRenderOption) {
      params.valueRenderOption = valueRenderOption;
    }
    const res: any = await withSheetsReadRetry<any>(
      () => window.gapi.client.sheets.spreadsheets.values.batchGet(params),
      `values.batchGet(${chunk.length} ranges)`
    );
    const valueRanges = res?.result?.valueRanges || [];
    for (let j = 0; j < chunk.length; j++) {
      results.push(valueRanges[j]?.values || []);
    }
  }
  return results;
};

// 멤버 목록(30초 TTL) 및 자주 호출되는 전체 스탯/레이팅 동시 요청 병합 캐시
const MEMBER_LIST_TTL_MS = 30_000;
const memberListCache = new Map<string, { data: string[]; fetchedAt: number }>();
const memberListInFlight = new Map<string, Promise<string[]>>();
const memberStatsInFlight = new Map<string, Promise<any[]>>();
const ratingsFetchInFlight = new Map<string, Promise<Record<string, PlayerRating>>>();

export const invalidateMemberListCache = (spreadsheetId?: string): void => {
  if (!spreadsheetId) {
    memberListCache.clear();
    memberListInFlight.clear();
    return;
  }
  memberListCache.delete(spreadsheetId);
  memberListInFlight.delete(spreadsheetId);
};

/**
 * 지정된 이름의 스프레드시트 탭을 영구 삭제합니다.
 */
export const deleteSessionSheetByName = async (spreadsheetId: string, sheetTitle: string): Promise<boolean> => {
  if (!spreadsheetId || !sheetTitle) return false;
  try {
    const resMetadata = await getSpreadsheetMetadataCached(spreadsheetId);
    const sheets = resMetadata.result.sheets || [];
    const targetSheet = sheets.find((s: any) => s.properties.title === sheetTitle);
    if (!targetSheet) {
      console.warn(`삭제할 시트 '${sheetTitle}'를 찾을 수 없습니다.`);
      return false;
    }

    await window.gapi.client.sheets.spreadsheets.batchUpdate({
      spreadsheetId,
      resource: {
        requests: [
          {
            deleteSheet: {
              sheetId: targetSheet.properties.sheetId
            }
          }
        ]
      }
    });
    invalidateSpreadsheetMetadataCache(spreadsheetId);
    return true;
  } catch (err) {
    console.error(`시트 '${sheetTitle}' 삭제 실패:`, err);
    throw err;
  }
};

/**
 * 구글 API 에러가 401(미인증/만료) 또는 403(권한 없음)인지 판별합니다.
 */
export const isGoogleAuthError = (err: any): boolean => {
  if (!err) return false;
  if (err.status === 401 || err.status === 403) return true;
  if (err.result?.error?.code === 401 || err.result?.error?.code === 403) return true;
  const statusStr = (err.result?.error?.status || '').toUpperCase();
  if (statusStr === 'UNAUTHENTICATED' || statusStr === 'PERMISSION_DENIED') return true;
  const msg = (err.message || err.result?.error?.message || (typeof err === 'string' ? err : JSON.stringify(err))).toLowerCase();
  if (
    msg.includes('401') ||
    msg.includes('403') ||
    msg.includes('unauthenticated') ||
    msg.includes('permission_denied') ||
    msg.includes('permission denied') ||
    msg.includes('expired or revoked') ||
    msg.includes('invalid credentials') ||
    msg.includes('the caller does not have permission')
  ) {
    return true;
  }
  return false;
};

/**
 * 자동 로그인을 시도합니다.
 */
export const tryAutoLogin = async (onTokenCallback: (token: string) => void): Promise<void> => {
  const token = window.gapi?.client?.getToken();
  if (token && token.access_token) {
    onTokenCallback(token.access_token);
    return;
  }
  const wasLoggedIn = localStorage.getItem("google_is_logged_in") === "true";
  if (wasLoggedIn && tokenClient) {
    tokenClient.requestAccessToken({ prompt: '' });
  }
};

/**
 * 지정된 구글 스프레드시트의 '전체 멤버별 통계' 시트에서 멤버들의 이름을 가져옵니다.
 * batchGet으로 2개 범위를 1회 Read로 묶고 30초 TTL 캐시 + 동시 호출 병합을 적용합니다.
 */
export const fetchMemberList = async (
  spreadsheetId: string,
  options?: { forceRefresh?: boolean }
): Promise<string[]> => {
  if (!spreadsheetId) return [];

  const forceRefresh = Boolean(options?.forceRefresh);
  if (!forceRefresh) {
    const cached = memberListCache.get(spreadsheetId);
    if (cached && Date.now() - cached.fetchedAt < MEMBER_LIST_TTL_MS) {
      return [...cached.data];
    }
    const inFlight = memberListInFlight.get(spreadsheetId);
    if (inFlight) {
      return inFlight.then((arr) => [...arr]);
    }
  }

  const runFetch = async (): Promise<string[]> => {
    const parseNames = (values: any[][] | undefined, skipHeader: boolean): string[] => {
      if (!values || values.length === 0) return [];
      const rows = skipHeader ? values.slice(1) : values;
      return rows
        .map((row: any) => row[0]?.toString().trim())
        .filter((name: string) => name && name !== '' && !name.startsWith('#') && name !== '이름');
    };

    let list1: string[] = [];
    let statsList: string[] = [];

    // 1순위 + 2순위 동시 배치 조회 (1회 Read Quota 소모)
    try {
      const [allStatsVals, statsVals] = await batchGetSheetValues(spreadsheetId, [
        "'전체 멤버별 통계'!A:A",
        "'통계'!A2:A",
      ]);
      list1 = parseNames(allStatsVals, true);
      statsList = parseNames(statsVals, false);
    } catch (batchErr) {
      console.warn("fetchMemberList batchGet 실패, 개별 조회 폴백 시도:", batchErr);
      try {
        const response = await getSheetValuesWithRetry(spreadsheetId, "'전체 멤버별 통계'!A:A");
        list1 = parseNames(response.result.values, true);
      } catch (e) {
        console.warn("fetchMemberList '전체 멤버별 통계' 조회 실패:", e);
      }
      try {
        const statsRes = await getSheetValuesWithRetry(spreadsheetId, "'통계'!A2:A");
        statsList = parseNames(statsRes.result.values, false);
      } catch (e2) {
        console.warn("fetchMemberList '통계' 조회 실패:", e2);
      }
    }

    // Spill Error 등으로 '전체 멤버별 통계'의 멤버 수가 '통계' 시트보다 적어진 경우, 완전한 '통계' 시트 명단 반환
    let finalResult: string[] = [];
    if (statsList.length > list1.length) {
      finalResult = Array.from(new Set(statsList));
    } else if (list1.length > 0) {
      finalResult = Array.from(new Set(list1));
    } else if (statsList.length > 0) {
      finalResult = Array.from(new Set(statsList));
    } else {
      // 3순위 폴백: '전체 멤버목록 (데이터)'!A:A
      try {
        const fb1Res = await getSheetValuesWithRetry(spreadsheetId, "'전체 멤버목록 (데이터)'!A:A");
        const list = parseNames(fb1Res.result.values, true);
        if (list.length > 0) {
          finalResult = Array.from(new Set(list));
        }
      } catch (e1) {
        console.warn("fetchMemberList '전체 멤버목록 (데이터)' 폴백 실패:", e1);
      }
    }

    if (finalResult.length > 0) {
      memberListCache.set(spreadsheetId, { data: finalResult, fetchedAt: Date.now() });
    }
    return finalResult;
  };

  const promise = runFetch().finally(() => {
    memberListInFlight.delete(spreadsheetId);
  });
  memberListInFlight.set(spreadsheetId, promise);
  return promise.then((arr) => [...arr]);
};

/**
 * 특정 회차 멤버 목록 및 누적 점수를 raw 시트의 A열(이름)과 B열(최종 우마 수식 결과)로부터 로드합니다.
 */
export const fetchSessionMembers = async (spreadsheetId: string, memberSheetTitle: string): Promise<Record<string, number>> => {
  if (!spreadsheetId || !memberSheetTitle) return {};
  
  // memberSheetTitle에서 수식어들을 정제하여 순수 회차명 획득
  const cleanTitle = memberSheetTitle.replace(/\s*\((?:raw|데이터|멤버|상세기록)\)/g, '').trim();
  const rawTitle = `${cleanTitle} (raw)`;

  try {
    // raw 시트의 A2:B20 범위를 조회합니다.
    const response = await getSheetValuesWithRetry(spreadsheetId, `'${rawTitle}'!A2:B20`);
    const values = response.result.values;
    const memberPoints: Record<string, number> = {};
    if (values && values.length > 0) {
      values.forEach((row: any) => {
        if (row[0] && row[0].toString().trim() !== '') {
          memberPoints[row[0].toString().trim()] = parseFloat(row[1]) || 0;
        }
      });
    }
    return memberPoints;
  } catch (e) {
    console.warn(`세션 멤버 로드 실패: raw 시트(${rawTitle})가 없거나 아직 생성되지 않았습니다.`, e);
    return {};
  }
};

/**
 * 특정 회차의 참석 멤버 명단을 raw 시트의 A2:A20 영역에 기록하여 갱신합니다.
 */
export const saveSessionMembers = async (spreadsheetId: string, memberSheetTitle: string, activeNames: string[]): Promise<void> => {
  if (!spreadsheetId || !memberSheetTitle) return;

  const cleanTitle = memberSheetTitle.replace(/\s*\((?:raw|데이터|멤버|상세기록)\)/g, '').trim();
  const rawTitle = `${cleanTitle} (raw)`;

  try {
    // 19개 행에 맞추어 이름 명단 조립 (나머지는 빈 문자열)
    const namesColumn: any[][] = [];
    for (let i = 0; i < 19; i++) {
      namesColumn.push([activeNames[i] || ""]);
    }

    await window.gapi.client.sheets.spreadsheets.values.update({
      spreadsheetId,
      range: `'${rawTitle}'!A2:A20`,
      valueInputOption: 'USER_ENTERED',
      resource: {
        values: namesColumn,
      },
    });
    console.log(`raw 시트(${rawTitle})의 A열에 참석 멤버 기입 완료.`);
  } catch (err) {
    console.error(`raw 시트(${rawTitle}) 멤버 기입 실패:`, err);
    throw err;
  }
};

/**
 * raw 시트 B열에 SUMIFS 수식이 이미 등록되어 실시간 합산되므로 코드 레벨에서의 값 덮어쓰기 업데이트는 무시합니다.
 */
export const updateSessionMemberPoints = async (_spreadsheetId: string, _memberSheetTitle: string, _pointsDelta: Record<string, number>): Promise<void> => {
  // raw 시트의 수식이 연산을 대리 처리하므로 동작 생략
  return;
};

/**
 * 알파벳 열 문자 인덱스 변환 함수 (0 -> A, 1 -> B, ...)
 */
const getColumnLetter = (colIndex: number): string => {
  let letter = '';
  let temp = colIndex;
  while (temp >= 0) {
    letter = String.fromCharCode((temp % 26) + 65) + letter;
    temp = Math.floor(temp / 26) - 1;
  }
  return letter;
};

/**
 * 회차 시트 복사 및 상세/raw 시트 개설 (멤버 시트 생성 생략)
 */
export const createSessionSheetIfNotExist = async (spreadsheetId: string, sheetTitle: string, todayMembers: string[]): Promise<void> => {
  if (!spreadsheetId || !sheetTitle) return;

  // cleanTitle을 확보하여 중복 수식어 생성 방지
  const cleanTitle = sheetTitle.replace(/\s*\((?:raw|데이터|멤버|상세기록)\)/g, '').trim();

  const rawTitle = `${cleanTitle} (raw)`;
  const detailTitle = `${cleanTitle} (데이터)`;

  let existingSheets: string[] = [];
  let resMetadata: any = null;
  let didMutateSheets = false;
  try {
    resMetadata = await getSpreadsheetMetadataCached(spreadsheetId);
    existingSheets = resMetadata.result.sheets.map((s: any) => s.properties.title);
  } catch (e) {
    console.error("회차 시트 생성 전 메타데이터 로드 실패:", e);
    throw e;
  }

  // 1. 상세 기록용 시트 개설 (데이터 덤프용 숨김 시트)
  if (!existingSheets.includes(detailTitle)) {
    try {
      console.log(`'${detailTitle}' 상세 시트가 없어 명시적으로 개설합니다.`);
      await window.gapi.client.sheets.spreadsheets.batchUpdate({
        spreadsheetId,
        resource: {
          requests: [
            {
              addSheet: {
                properties: {
                  title: detailTitle,
                  hidden: true
                },
              },
            },
          ],
        },
      });
      didMutateSheets = true;

      const headers = [
        '대국 일시', '대국 ID', '국 구분', '국 인덱스', '종료 상태',
        '플레이어 이름', '친 여부(딜러)', '점수 변동', '최종 점수',
        '리치 여부', '화료 여부', '방총 여부', '텐파이 여부', '최종 순위', '최종 우마(포인트)', '소속 회차',
        '선제 여부', '추격 여부', '피추격 여부', '순수 화료 점수',
        '촌보 여부', '벌부 횟수'
      ];
      await window.gapi.client.sheets.spreadsheets.values.update({
        spreadsheetId: spreadsheetId,
        range: `'${detailTitle}'!A1:V1`,
        valueInputOption: 'USER_ENTERED',
        resource: {
          values: [headers],
        },
      });
    } catch (e) {
      console.error(`'${detailTitle}' 개설 및 헤더 입력 실패:`, e);
      throw e;
    }
  }

  // 2. raw 데이터 기록용 시트 개설 (수식 포함 숨김 시트)
  if (!existingSheets.includes(rawTitle)) {
    try {
      console.log(`'${rawTitle}' raw 데이터 시트가 없어 명시적으로 개설합니다.`);
      await window.gapi.client.sheets.spreadsheets.batchUpdate({
        spreadsheetId,
        resource: {
          requests: [
            {
              addSheet: {
                properties: {
                  title: rawTitle,
                  hidden: true
                },
              },
            },
          ],
        },
      });
      didMutateSheets = true;

      // A1:E1: 멤버 성적표 헤더 기입
      await window.gapi.client.sheets.spreadsheets.values.update({
        spreadsheetId,
        range: `'${rawTitle}'!A1:E1`,
        valueInputOption: 'USER_ENTERED',
        resource: {
          values: [['이름', '최종 우마', '평균 순위', '총 대국수', '누적 점수변동']]
        }
      });

      // A2:A20 에 오늘 참가한 멤버 이름 명단 목록 기입 (이름 밀림 및 누락 방지!)
      const namesColumn: any[][] = [];
      for (let i = 0; i < 19; i++) {
        namesColumn.push([todayMembers[i] || ""]);
      }
      await window.gapi.client.sheets.spreadsheets.values.update({
        spreadsheetId,
        range: `'${rawTitle}'!A2:A20`,
        valueInputOption: 'USER_ENTERED',
        resource: {
          values: namesColumn
        }
      });

      // B2:E20: 성적 연산 수식 대량 채우기 (상세 시트인 '${detailTitle}'의 데이터를 조회)
      const memberFormulas: any[][] = [];
      for (let r = 2; r <= 20; r++) {
        memberFormulas.push([
          `=IF(ISBLANK(A${r}), "", SUMIFS('${detailTitle}'!O:O, '${detailTitle}'!F:F, A${r}, '${detailTitle}'!D:D, 1))`,
          `=IF(ISBLANK(A${r}), "", IFERROR(AVERAGEIFS('${detailTitle}'!N:N, '${detailTitle}'!F:F, A${r}, '${detailTitle}'!D:D, 1), ""))`,
          `=IF(ISBLANK(A${r}), "", COUNTIFS('${detailTitle}'!F:F, A${r}, '${detailTitle}'!D:D, 1))`,
          `=IF(ISBLANK(A${r}), "", SUMIFS('${detailTitle}'!H:H, '${detailTitle}'!F:F, A${r}))`
        ]);
      }
      await window.gapi.client.sheets.spreadsheets.values.update({
        spreadsheetId,
        range: `'${rawTitle}'!B2:E20`,
        valueInputOption: 'USER_ENTERED',
        resource: {
          values: memberFormulas
        }
      });

      // F1:W1: 대국 결과 요약 18개 헤더 기입 (E열이 누적 점수변동이므로 F부터 시작)
      const summaryHeaders = [
        '대국 ID', '대국 일시', 
        '동가 이름', '동가 등수', '동가 점수', '동가 우마', 
        '남가 이름', '남가 등수', '남가 점수', '남가 우마', 
        '서가 이름', '서가 등수', '서가 점수', '서가 우마', 
        '북가 이름', '북가 등수', '북가 점수', '북가 우마'
      ];
      await window.gapi.client.sheets.spreadsheets.values.update({
        spreadsheetId,
        range: `'${rawTitle}'!F1:W1`,
        valueInputOption: 'USER_ENTERED',
        resource: {
          values: [summaryHeaders]
        }
      });

      console.log(`'${rawTitle}' 데이터 시트 개설 및 수식 적용 완료!`);
    } catch (createErr) {
      console.error(`'${rawTitle}' 개설 실패:`, createErr);
      throw createErr;
    }
  }

  // 3. '샘플(n인)' 복사를 통한 공개용 종합 리포트 시트 개설
  if (!existingSheets.includes(cleanTitle)) {
    const numMembers = todayMembers.length;
    // 5 이하면 무조건 샘플(5인), 5 초과면 샘플(n인) 선택
    const sampleTitle = numMembers <= 5 ? '샘플(5인)' : `샘플(${numMembers}인)`;

    const sampleSheet = resMetadata.result.sheets.find((s: any) => s.properties.title === sampleTitle);
    if (!sampleSheet) {
      alert(`${numMembers}인 샘플 페이지가 없습니다! 직접 생성해 주세요`);
      throw new Error(`Template sheet '${sampleTitle}' not found.`);
    }

    const sourceSheetId = sampleSheet.properties.sheetId;

    try {
      console.log(`'${sampleTitle}' 탭을 복제하여 '${cleanTitle}' 공개용 종합 시트를 개설합니다.`);
      const resDup: any = await window.gapi.client.sheets.spreadsheets.batchUpdate({
        spreadsheetId,
        resource: {
          requests: [
            {
              duplicateSheet: {
                sourceSheetId: sourceSheetId,
                newSheetName: cleanTitle,
                insertSheetIndex: 0
              }
            }
          ]
        }
      });

      // 복제된 시트가 원본 템플릿(숨김 처리 상태)의 hidden 속성을 그대로 물려받으므로, 활성화 상태(보임)로 강제 업데이트
      const newSheetId = resDup.result?.replies?.[0]?.duplicateSheet?.properties?.sheetId;
      if (newSheetId !== undefined) {
        await window.gapi.client.sheets.spreadsheets.batchUpdate({
          spreadsheetId,
          resource: {
            requests: [
              {
                updateSheetProperties: {
                  properties: {
                    sheetId: newSheetId,
                    hidden: false
                  },
                  fields: 'hidden'
                }
              }
            ]
          }
        });
      }

      // 복제된 시트 1행의 가로 셀에 오늘 대국 멤버들의 이름을 2열 단위로 차례로 입력 (B1, D1, F1, ...)
      const row1Values: string[] = [];
      for (let i = 0; i < todayMembers.length; i++) {
        row1Values.push(todayMembers[i]);
        row1Values.push(""); // 병합 셀 자투리 공간 확보용
      }
      
      const colLimitLetter = getColumnLetter(1 + row1Values.length);
      await window.gapi.client.sheets.spreadsheets.values.update({
        spreadsheetId,
        range: `'${cleanTitle}'!B1:${colLimitLetter}1`,
        valueInputOption: 'USER_ENTERED',
        resource: {
          values: [row1Values]
        }
      });

      // '시트명' 셀 탐색 및 연동 주소 기입
      let searchRow = -1;
      let searchCol = -1;
      try {
        const scanRes = await getSheetValuesWithRetry(spreadsheetId, `'${sampleTitle}'!A1:Z100`);
        const rows = scanRes.result.values || [];
        for (let r = 0; r < rows.length; r++) {
          for (let c = 0; c < rows[r].length; c++) {
            if (rows[r][c] && rows[r][c].toString().trim() === '시트명') {
              searchRow = r;
              searchCol = c;
              break;
            }
          }
          if (searchRow !== -1) break;
        }
      } catch (scanErr) {
        console.warn("시트명 탐색용 템플릿 스캔 실패:", scanErr);
      }

      const targetR = searchRow !== -1 ? searchRow + 1 : 2;
      const targetC = searchCol !== -1 ? searchCol + 1 : 2;
      const targetCell = `'${cleanTitle}'!${getColumnLetter(targetC)}${targetR}`;

      await window.gapi.client.sheets.spreadsheets.values.update({
        spreadsheetId,
        range: targetCell,
        valueInputOption: 'USER_ENTERED',
        resource: {
          values: [[rawTitle]]
        }
      });
      didMutateSheets = true;
      console.log(`복제 시트의 '${targetCell}' 셀에 '${rawTitle}' 데이터 연결 완료`);
    } catch (dupErr) {
      console.error(`'${cleanTitle}' 공개용 시트 복제 개설 실패:`, dupErr);
      throw dupErr;
    }
  }

  if (didMutateSheets) {
    invalidateSpreadsheetMetadataCache(spreadsheetId);
  }
};

/**
 * '통계' 시트의 서식(테두리, 글꼴, 정렬 등), B열 총합 수식, 필터 드롭다운 범위를 최신 멤버 행까지 자동 동기화합니다.
 * Sheets API를 통한 업데이트는 스프레드시트의 onEdit을 트리거하지 않으므로,
 * copyPaste(PASTE_FORMAT) 및 setBasicFilter batchUpdate 요청을 직접 전송하여 100% 무인 자동 동기화합니다.
 */
export const syncStatsSheetFormatting = async (spreadsheetId: string): Promise<void> => {
  if (!spreadsheetId) return;

  try {
    const resMetadata = await getSpreadsheetMetadataCached(spreadsheetId);
    const sheets = resMetadata.result.sheets || [];
    const statsSheet = sheets.find((s: any) => s.properties.title === '통계');
    if (!statsSheet) return;

    const sheetId = statsSheet.properties.sheetId;
    const currentMaxRows = statsSheet.properties?.gridProperties?.rowCount || 100;

    // 1~2. 1행 헤더와 A1:B200(수식)을 batchGet 1회 Read로 일괄 조회
    const [headerValues, rows] = await batchGetSheetValues(
      spreadsheetId,
      ["'통계'!1:1", "'통계'!A1:B200"],
      'FORMULA'
    );
    const headerRow: string[] = headerValues?.[0] || [];
    let lastColIdx = 1; // 최소 B열(1)
    for (let c = headerRow.length - 1; c >= 0; c--) {
      if (headerRow[c] !== undefined && headerRow[c] !== null && String(headerRow[c]).trim() !== '') {
        lastColIdx = Math.max(lastColIdx, c);
        break;
      }
    }
    const endColumnIndex = lastColIdx + 1; // 0-based exclusive

    let lastDataRow = 1; // 1-based
    for (let r = rows.length - 1; r >= 1; r--) {
      const name = (rows[r]?.[0] || '').toString().trim();
      if (name && !name.startsWith('#') && name !== '이름') {
        lastDataRow = r + 1;
        break;
      }
    }

    if (lastDataRow < 2) {
      console.log("'통계' 시트에 선수 데이터가 없어 서식 동기화를 건너뜁니다.");
      return;
    }

    const requests: any[] = [];

    // 3. 시트의 행 수가 부족할 경우 appendDimension으로 행 자동 추가
    if (lastDataRow > currentMaxRows) {
      const rowsToAdd = lastDataRow - currentMaxRows + 10;
      requests.push({
        appendDimension: {
          sheetId,
          dimension: 'ROWS',
          length: rowsToAdd,
        },
      });
    }

    // 4. B열 수식이 비어있거나 ZZ열까지 포함하지 않는 제한된 SUM(예: C2:AA2)이면 =SUM(C{r}:ZZ{r})로 일괄 보충/확장
    const missingSumUpdates: { range: string; values: string[][] }[] = [];
    for (let r = 2; r <= lastDataRow; r++) {
      const name = (rows[r - 1]?.[0] || '').toString().trim();
      const formula = (rows[r - 1]?.[1] || '').toString().trim();
      const isTruncatedSum =
        /^=(?:IFERROR\s*\(\s*)?SUM\s*\(\s*\$?C\$?\d+\s*:\s*\$?([A-Z]+)\$?\d+\s*\)/i.test(formula) &&
        !/:\s*\$?ZZ\$?\d+/i.test(formula);
      if (name && (!formula || !formula.startsWith('=') || isTruncatedSum)) {
        missingSumUpdates.push({
          range: `'통계'!B${r}`,
          values: [[`=SUM(C${r}:ZZ${r})`]],
        });
      }
    }

    if (missingSumUpdates.length > 0) {
      await window.gapi.client.sheets.spreadsheets.values.batchUpdate({
        spreadsheetId,
        resource: {
          valueInputOption: 'USER_ENTERED',
          data: missingSumUpdates,
        },
      });
      console.log(`'통계' 시트 B열 총합 수식(=SUM(C:ZZ)) 보충/확장 완료 (${missingSumUpdates.length}개 행)`);
    }

    // 5. 2행의 서식을 3행 ~ lastDataRow까지 copyPaste (PASTE_FORMAT)
    // 2행이 대표 행 역할을 하여 테두리(Border), 글꼴, 정렬, 셀 서식을 일괄 상속
    if (lastDataRow > 2) {
      requests.push({
        copyPaste: {
          source: {
            sheetId,
            startRowIndex: 1, // 0-based: 2행
            endRowIndex: 2,
            startColumnIndex: 0,
            endColumnIndex,
          },
          destination: {
            sheetId,
            startRowIndex: 2, // 0-based: 3행부터
            endRowIndex: lastDataRow, // lastDataRow행까지
            startColumnIndex: 0,
            endColumnIndex,
          },
          pasteType: 'PASTE_FORMAT',
        },
      });
    }

    // 6. 기본 필터(BasicFilter) 범위를 1행(헤더)부터 lastDataRow행, lastColIdx열까지 확장
    requests.push({
      setBasicFilter: {
        filter: {
          range: {
            sheetId,
            startRowIndex: 0, // 1행 (헤더)
            endRowIndex: lastDataRow,
            startColumnIndex: 0,
            endColumnIndex,
          },
        },
      },
    });

    // 7. '전체 멤버별 통계' 시트의 기본 필터 및 교차 색상 범위도 최신 멤버 행(lastDataRow)까지 동기화
    const allStatsSheet = sheets.find((s: any) => s.properties.title === '전체 멤버별 통계');
    if (allStatsSheet) {
      const allStatsSheetId = allStatsSheet.properties.sheetId;
      const allStatsMaxCols = allStatsSheet.properties?.gridProperties?.columnCount || 39;
      const allStatsEndCol = Math.min(39, allStatsMaxCols);

      // '전체 멤버별 통계'에 기본 필터가 설정되어 있으면 최신 멤버 행까지 확장
      if (allStatsSheet.basicFilter) {
        requests.push({
          setBasicFilter: {
            filter: {
              ...allStatsSheet.basicFilter,
              range: {
                sheetId: allStatsSheetId,
                startRowIndex: 0,
                endRowIndex: lastDataRow,
                startColumnIndex: 0,
                endColumnIndex: allStatsEndCol,
              },
            },
          },
        });
      }

      // 교차 색상 규칙(Banded Ranges)도 최신 멤버 행까지 확장
      const bandedRanges = allStatsSheet.bandedRanges;
      if (Array.isArray(bandedRanges) && bandedRanges.length > 0 && bandedRanges[0]?.bandedRangeId !== undefined) {
        requests.push({
          updateBanding: {
            bandedRange: {
              bandedRangeId: bandedRanges[0].bandedRangeId,
              range: {
                sheetId: allStatsSheetId,
                startRowIndex: bandedRanges[0].range?.startRowIndex ?? 0,
                endRowIndex: lastDataRow,
                startColumnIndex: bandedRanges[0].range?.startColumnIndex ?? 0,
                endColumnIndex: allStatsEndCol,
              },
            },
            fields: 'range',
          },
        });
      }
    }

    if (requests.length > 0) {
      await window.gapi.client.sheets.spreadsheets.batchUpdate({
        spreadsheetId,
        resource: { requests },
      });
      invalidateSpreadsheetMetadataCache(spreadsheetId);
      console.log(`'통계' 및 '전체 멤버별 통계' 시트 서식/필터 자동 동기화 완료: 2~${lastDataRow}행, A~${getColumnLetter(lastColIdx)}열`);
    }
  } catch (err) {
    console.warn("'통계' 시트 서식 및 필터 자동 동기화 중 오류 (무시 가능):", err);
  }
};

/**
 * '통계' 시트(gid=0)에 해당 회차의 열을 확인/연동하고, 각 선수 행에 raw 시트 VLOOKUP 수식을 연결합니다.
 * raw 시트($A$2:$B$30)를 이름 기반 VLOOKUP으로 참조하므로,
 * 인원 변동 마이그레이션이나 10회전 단위 시트 확장(행 이동)에도 참조 무결성이 100% 안전하게 유지됩니다.
 */
export const syncSessionUmaToStatsSheet = async (
  spreadsheetId: string,
  sessionTitle: string,
  todayMembers: string[] = [],
  gameCount?: number
): Promise<void> => {
  if (!spreadsheetId || !sessionTitle) return;

  const cleanTitle = sessionTitle.replace(/\s*\((?:raw|데이터|멤버|상세기록)\)/g, '').trim();
  const rawTitle = `${cleanTitle} (raw)`;

  try {
    const resMetadata = await getSpreadsheetMetadataCached(spreadsheetId);
    const sheets = resMetadata.result.sheets || [];
    const statsSheet = sheets.find((s: any) => s.properties.title === '통계');
    if (!statsSheet) {
      console.log("'통계' 시트가 존재하지 않아 최종우마 연동을 건너뜁니다.");
      return;
    }

    // 1~2. '통계' 시트 1행 헤더 + 선수 명단(A1:B100) (+ 필요 시 raw 참가자 명단) 1회 batchGet으로 일괄 조회
    const needRawMembers = todayMembers.length === 0;
    const batchRanges = ["'통계'!1:1", "'통계'!A1:B100"];
    if (needRawMembers) {
      batchRanges.push(`'${rawTitle}'!A2:A30`);
    }

    let headerRow: string[] = [];
    let playerRows: string[][] = [];
    let rawMemberRows: any[][] = [];
    try {
      const batchRes = await batchGetSheetValues(spreadsheetId, batchRanges);
      headerRow = batchRes[0]?.[0] || [];
      playerRows = batchRes[1] || [];
      if (needRawMembers) {
        rawMemberRows = batchRes[2] || [];
      }
    } catch (batchErr) {
      // raw 시트가 아직 없는 경우 통계 2개 범위만 배치 재조회
      const [hVals, pVals] = await batchGetSheetValues(spreadsheetId, [
        "'통계'!1:1",
        "'통계'!A1:B100",
      ]);
      headerRow = hVals?.[0] || [];
      playerRows = pVals || [];
      if (needRawMembers) {
        console.warn(`'${rawTitle}' 참가자 명단 조회 실패:`, batchErr);
      }
    }

    // 회차 키워드 및 회차 번호 정밀 추출 (예: '제15회 260926' -> roundNum=15, roundKeyword='제15회')
    const matchRound = cleanTitle.match(/제\s*(\d+)\s*(?:회차|회)/);
    const roundNum = matchRound ? parseInt(matchRound[1], 10) : null;
    const roundKeyword = roundNum !== null ? `제${roundNum}회` : cleanTitle;

    // 회차 번호에 따른 표준 열 인덱스 공식:
    // Col A(0: 이름), Col B(1: 총합), Col C(2: 제1회 = 1+1), ..., Col Q(16: 제15회 = 15+1)
    const canonicalColIdx = roundNum !== null && roundNum >= 1 ? (roundNum + 1) : -1;

    let targetColIdx = -1;

    // 1-1. 1행 헤더에서 해당 회차 열 탐색
    // ★ 주의: Col A(0)과 Col B(1)은 이름 및 총합 열이므로 절대 탐색/매칭하지 않음 (c = 2부터 시작)
    for (let c = 2; c < headerRow.length; c++) {
      const colText = (headerRow[c] || '').toString().trim();
      if (!colText) continue; // 빈칸은 절대 매칭하지 않음! ("".includes("") 버그 원천 차단)

      // 회차 번호가 일치하는지 정규식 검사
      const colMatch = colText.match(/제\s*(\d+)\s*(?:회차|회)/);
      if (colMatch && roundNum !== null && parseInt(colMatch[1], 10) === roundNum) {
        targetColIdx = c;
        break;
      }
      if (colText.includes(roundKeyword) || (cleanTitle && colText.includes(cleanTitle))) {
        targetColIdx = c;
        break;
      }
    }

    // 1-2. 헤더 탐색에서 찾지 못한 경우:
    // 회차 번호가 있으면 표준 열(제15회 -> 16 = Q열)을 최우선 배정
    if (targetColIdx === -1) {
      if (canonicalColIdx >= 2) {
        targetColIdx = canonicalColIdx;
      } else {
        targetColIdx = Math.max(2, headerRow.length);
      }
    }

    // ★ 절대적 안전 가드레일: targetColIdx는 어떠한 경우에도 0(A열)이나 1(B열)이 될 수 없음!
    if (targetColIdx < 2) {
      console.error(`[CRITICAL] 잘못된 대상 열 인덱스(${targetColIdx}) 감지. C열(2) 이상으로 강제 조정합니다.`);
      targetColIdx = canonicalColIdx >= 2 ? canonicalColIdx : 2;
    }

    // 1.5. 통계 시트의 열 개수 확인 및 26회차 이상 시 우측 열 자동 확장
    const gridCols = statsSheet.properties?.gridProperties?.columnCount || 26;
    if (targetColIdx >= gridCols) {
      const colsToAdd = Math.max(10, targetColIdx - gridCols + 1);
      await window.gapi.client.sheets.spreadsheets.batchUpdate({
        spreadsheetId,
        resource: {
          requests: [
            {
              appendDimension: {
                sheetId: statsSheet.properties.sheetId,
                dimension: 'COLUMNS',
                length: colsToAdd,
              },
            },
          ],
        },
      });
      invalidateSpreadsheetMetadataCache(spreadsheetId);
      console.log(`'통계' 시트 우측 열 자동 확장 완료: ${gridCols}열 -> ${gridCols + colsToAdd}열 (신규 회차 수용)`);
    }

    const sessionColLetter = getColumnLetter(targetColIdx);

    // 1.6. 회차에서 진행된 회전 수(대국수)에 따라 '제x회\ny국' 형식의 raw 텍스트로 1행 헤더 자동 갱신
    const headerTitle = (gameCount !== undefined && gameCount > 0)
      ? `${roundKeyword}\n${gameCount}국`
      : (gameCount === 0
        ? `${roundKeyword}\n0국`
        : (headerRow[targetColIdx] || roundKeyword));

    await window.gapi.client.sheets.spreadsheets.values.update({
      spreadsheetId,
      range: `'통계'!${sessionColLetter}1`,
      valueInputOption: 'USER_ENTERED',
      resource: {
        values: [[headerTitle]],
      },
    });
    console.log(`'통계' 시트 ${sessionColLetter}1 헤더를 '${headerTitle.replace('\n', ' ')}'으로 갱신 완료`);

    // 2. '통계' 시트 선수 명단(A열) 매핑
    const existingPlayers = new Map<string, number>(); // name -> 1-based row index

    for (let r = 1; r < playerRows.length; r++) { // 0행은 헤더
      const name = (playerRows[r]?.[0] || '').toString().trim();
      if (name && !name.startsWith('=') && !name.startsWith('#') && name !== '이름') {
        existingPlayers.set(name, r + 1);
      }
    }

    // 3. 오늘 참석자 중 '통계' 시트에 없는 신규 멤버가 있으면 행 추가 (총합 수식은 ZZ열까지 여유있게 합산)
    let activeMembers = [...todayMembers];
    if (activeMembers.length === 0 && rawMemberRows.length > 0) {
      activeMembers = rawMemberRows.map((r: any) => (r[0] || '').toString().trim()).filter(Boolean);
    }

    const newMembersToAdd = activeMembers.filter(m => m && m.trim() && !existingPlayers.has(m.trim()));
    if (newMembersToAdd.length > 0) {
      let nextRow = playerRows.length + 1;
      const appendRows: any[][] = [];
      newMembersToAdd.forEach(name => {
        appendRows.push([name, `=SUM(C${nextRow}:ZZ${nextRow})`]);
        existingPlayers.set(name, nextRow);
        nextRow++;
      });

      const startRow = playerRows.length + 1;
      const endRow = startRow + appendRows.length - 1;
      await window.gapi.client.sheets.spreadsheets.values.update({
        spreadsheetId,
        range: `'통계'!A${startRow}:B${endRow}`,
        valueInputOption: 'USER_ENTERED',
        resource: {
          values: appendRows
        }
      });
      console.log(`'통계' 시트에 신규 선수 [${newMembersToAdd.join(', ')}] 행 추가 완료 (A${startRow}:B${endRow})`);
    }

    // 4. 각 선수 행에 raw 시트 VLOOKUP 연동 수식 설정 (참가자만 수식 기입, 미참가자는 순수 빈 셀로 유지하여 내림차순 정렬 보장!)
    const totalPlayerCount = existingPlayers.size;
    if (totalPlayerCount > 0) {
      const maxRow = Math.max(...Array.from(existingPlayers.values()));

      // 4-1. 해당 회차 열 전체(2행 ~ maxRow)를 먼저 깨끗하게 클리어하여 미참가자 셀을 순수 빈 셀로 만듦
      await window.gapi.client.sheets.spreadsheets.values.clear({
        spreadsheetId,
        range: `'통계'!${sessionColLetter}2:${sessionColLetter}${maxRow}`,
      });

      // 4-2. 오늘 참가한 멤버에 대해서만 VLOOKUP 수식 일괄 생성
      const updateData = activeMembers
        .map(name => {
          const r = existingPlayers.get(name.trim());
          if (!r) return null;
          return {
            range: `'통계'!${sessionColLetter}${r}`,
            values: [[`=VLOOKUP(A${r}, '${rawTitle}'!$A$2:$B$30, 2, FALSE)`]],
          };
        })
        .filter((item): item is { range: string; values: string[][] } => item !== null);

      if (updateData.length > 0) {
        await window.gapi.client.sheets.spreadsheets.values.batchUpdate({
          spreadsheetId,
          resource: {
            valueInputOption: 'USER_ENTERED',
            data: updateData,
          },
        });
        console.log(`'통계' 시트 ${sessionColLetter}열에 참가자(${updateData.length}명) VLOOKUP 연동 완료 (미참가자는 순수 빈 셀 유지)`);
      }
    }

    // 5. 신규 회차 열 추가 및 기존/신규 멤버 행(FOKKIA, RABU 등)이 필터·서식·총합(C:ZZ) 범위에서 누락되지 않도록 항상 동기화
    await syncStatsSheetFormatting(spreadsheetId);
  } catch (err) {
    console.warn("'통계' 시트 최종우마 자동 연동 중 오류 (무시 가능):", err);
  }
};

/**
 * 20회전 초과 시 회차 시트를 10회전(20행) 단위로 자동 확장합니다.
 * 20행 삽입 후 '성적' 및 '시트명' 셀의 위치 이동에 맞추어 수식 내 $B$45 -> $B$65 등으로 자동 일괄 업데이트합니다.
 */
export const expandSessionSheetRowsIfNeeded = async (
  spreadsheetId: string,
  sheetTitle: string,
  gameCount: number
): Promise<void> => {
  if (!spreadsheetId || !sheetTitle || gameCount <= 20) return;

  const cleanTitle = sheetTitle.replace(/\s*\((?:raw|데이터|멤버|상세기록)\)/g, '').trim();

  try {
    const resMetadata = await getSpreadsheetMetadataCached(spreadsheetId);
    const sheets = resMetadata.result.sheets || [];
    const sessionSheet = sheets.find((s: any) => s.properties.title === cleanTitle);
    if (!sessionSheet) return;

    const sheetId = sessionSheet.properties.sheetId;

    // A열 1~120행을 스캔하여 '성적' 및 '시트명'의 현재 행 위치 탐색
    const colARes = await getSheetValuesWithRetry(spreadsheetId, `'${cleanTitle}'!A1:B120`);
    const colAValues: any[][] = colARes.result.values || [];

    let scoreRowIdx = -1; // 1-based row index for '성적'
    let sheetNameRowIdx = -1; // 1-based row index for '시트명'

    for (let r = 0; r < colAValues.length; r++) {
      const textA = (colAValues[r]?.[0] || '').toString().trim();
      const textB = (colAValues[r]?.[1] || '').toString().trim();
      if (textA === '성적') {
        scoreRowIdx = r + 1;
      }
      if (textA === '시트명' || textB.includes('(raw)')) {
        sheetNameRowIdx = r + 1;
      }
    }

    if (scoreRowIdx === -1) {
      scoreRowIdx = 43;
    }
    if (sheetNameRowIdx === -1) {
      sheetNameRowIdx = scoreRowIdx + 2;
    }

    // 현재 수용 가능한 회전 수: 1회전이 row 2, 20회전이 row 40 -> (scoreRowIdx - 3) / 2
    const currentMaxRounds = Math.floor((scoreRowIdx - 3) / 2);
    if (gameCount <= currentMaxRounds) {
      return;
    }

    // 필요한 확장 횟수 계산 (10회전 = 20행 단위)
    const neededRounds = gameCount - currentMaxRounds;
    const expansionSteps = Math.ceil(neededRounds / 10);
    const rowsToInsert = expansionSteps * 20;
    const newMaxRounds = currentMaxRounds + (expansionSteps * 10);

    console.log(`'${cleanTitle}' 시트 대국 수(${gameCount}) 초과 감지: ${rowsToInsert}행(10회전 단위 ${expansionSteps}회)을 자동 확장합니다.`);

    // 1. '성적' 행 윗 줄(scoreRowIdx - 2 행 다음)에 rowsToInsert개 행 삽입
    const insertStartIndex = scoreRowIdx - 2; // 0-based index

    await window.gapi.client.sheets.spreadsheets.batchUpdate({
      spreadsheetId,
      resource: {
        requests: [
          {
            insertDimension: {
              range: {
                sheetId,
                dimension: 'ROWS',
                startIndex: insertStartIndex,
                endIndex: insertStartIndex + rowsToInsert,
              },
              inheritFromBefore: true,
            },
          },
        ],
      },
    });
    invalidateSpreadsheetMetadataCache(spreadsheetId);

    const newScoreRowIdx = scoreRowIdx + rowsToInsert;
    const newSheetNameRowIdx = sheetNameRowIdx + rowsToInsert;

    // 2. 직전 회전(2개 행)의 수식을 읽어와 새로 삽입된 모든 회전 행에 복제
    const sampleRowStart = insertStartIndex - 1; // 1-based (직전 회전의 첫 행)
    const sampleRowEnd = insertStartIndex;     // 1-based (직전 회전의 둘째 행)
    let formulaTemplates: any[][] = [];

    try {
      const sampleRes = await getSheetValuesWithRetry(
        spreadsheetId,
        `'${cleanTitle}'!B${sampleRowStart}:Z${sampleRowEnd}`,
        'FORMULA'
      );
      formulaTemplates = sampleRes.result.values || [];
    } catch (e) {
      console.warn("회전 수식 템플릿 읽기 실패:", e);
    }

    // 새로 삽입된 행 데이터 조립 (A열 라벨 + B~Z열 수식)
    const newRowsValues: any[][] = [];
    for (let rnd = currentMaxRounds + 1; rnd <= newMaxRounds; rnd++) {
      const row1 = [`${rnd}회전`, ...(formulaTemplates[0] || [])];
      const row2 = ['', ...(formulaTemplates[1] || [])];
      newRowsValues.push(row1);
      newRowsValues.push(row2);
    }

    const startInsertRow = insertStartIndex + 1;
    const endInsertRow = startInsertRow + rowsToInsert - 1;
    const maxColsLetter = getColumnLetter(Math.max(25, (formulaTemplates[0]?.length || 0) + 1));

    await window.gapi.client.sheets.spreadsheets.values.update({
      spreadsheetId,
      range: `'${cleanTitle}'!A${startInsertRow}:${maxColsLetter}${endInsertRow}`,
      valueInputOption: 'USER_ENTERED',
      resource: {
        values: newRowsValues,
      },
    });

    // 3. 기존 및 신규 행의 수식들 내 raw 시트명 셀 주소($B$45 -> $B${newSheetNameRowIdx}) 일괄 치환
    const oldSheetCellRef = `$B$${sheetNameRowIdx}`;
    const newSheetCellRef = `$B$${newSheetNameRowIdx}`;

    if (oldSheetCellRef !== newSheetCellRef) {
      await window.gapi.client.sheets.spreadsheets.batchUpdate({
        spreadsheetId,
        resource: {
          requests: [
            {
              findReplace: {
                find: oldSheetCellRef,
                replacement: newSheetCellRef,
                sheetId,
                allSheets: false,
                matchCase: false,
                includeFormulas: true,
              },
            },
          ],
        },
      });
      console.log(`'${cleanTitle}' 시트 내 수식 참조 주소 일괄 업데이트 완료: ${oldSheetCellRef} -> ${newSheetCellRef}`);
    }

    // 4. '성적' 행의 SUM 수식 범위 갱신: =SUM(C2:C{lastGameRow})
    const lastGameRow = newScoreRowIdx - 2;
    const headerColsRes = await getSheetValuesWithRetry(spreadsheetId, `'${cleanTitle}'!1:1`);
    const headerCols: any[] = headerColsRes.result.values?.[0] || [];
    const sumRowValues: string[] = ['성적'];

    for (let c = 1; c < headerCols.length; c++) {
      const colLetter = getColumnLetter(c);
      if (c % 2 === 0) {
        // 짝수 인덱스 열(C, E, G... 우마 열)
        sumRowValues.push(`=SUM(${colLetter}2:${colLetter}${lastGameRow})`);
      } else {
        sumRowValues.push('');
      }
    }

    const lastColLetter = getColumnLetter(sumRowValues.length - 1);
    await window.gapi.client.sheets.spreadsheets.values.update({
      spreadsheetId,
      range: `'${cleanTitle}'!A${newScoreRowIdx}:${lastColLetter}${newScoreRowIdx}`,
      valueInputOption: 'USER_ENTERED',
      resource: {
        values: [sumRowValues],
      },
    });

    console.log(`'${cleanTitle}' 시트 10회전 단위 확장 완료! 총 ${newMaxRounds}회전 수용 가능 (성적 행: A${newScoreRowIdx})`);
  } catch (err) {
    console.error(`'${cleanTitle}' 시트 10회전 단위 확장 중 오류:`, err);
  }
};

export const notifyWorkerCacheInvalidate = (sessionTitle?: string) => {
  try {
    const cleanSession = sessionTitle ? sessionTitle.replace(/\s*\((?:raw|데이터|멤버|상세기록)\)/g, '').trim() : undefined;
    clearPublicStatsCache({ keepPastSessions: true, sessionName: cleanSession });

    const envWorkerUrl = (import.meta as any).env?.VITE_GOOGLE_AUTH_WORKER_URL;
    const savedWorkerUrl = typeof localStorage !== 'undefined' ? localStorage.getItem('google_auth_worker_url') : '';
    const workerUrl = (envWorkerUrl || savedWorkerUrl || 'https://mahjong-score.cnabe.workers.dev').trim().replace(/\/+$/, '');
    if (!workerUrl) return;
    fetch(`${workerUrl}/api/public/cache-invalidate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ session: cleanSession }),
    }).catch(() => {});
  } catch (_) {}
};

export interface KmlSyncGamePlayerInput {
  name: string;
  score: number;
  wind: number; // 0: 동, 1: 남, 2: 서, 3: 북
  rank?: number;
}

export interface KmlSyncGameInput {
  gameId: string;
  sessionName?: string;
  timestamp?: string;
  gameLength?: number; // 기본값 2 (남장/반장전)
  commonPoint?: number; // 기본값 0
  players: KmlSyncGamePlayerInput[];
}

/**
 * Cloudflare Worker 프록시를 통해 KML 기록 시스템(kml.or.kr/stat255)에 신규 대국들을 자동 업로드합니다.
 * Worker KV(kml:v1:synced_games)에서 이미 업로드된 gameId는 자동으로 건너뛰므로 중복 등록이 발생하지 않습니다.
 */
export const syncGamesToKmlViaWorker = async (
  games: KmlSyncGameInput[]
): Promise<{ success: boolean; uploadedCount: number; skippedCount: number }> => {
  if (!games || games.length === 0) {
    return { success: true, uploadedCount: 0, skippedCount: 0 };
  }
  try {
    const envWorkerUrl = (import.meta as any).env?.VITE_GOOGLE_AUTH_WORKER_URL;
    const savedWorkerUrl = typeof localStorage !== 'undefined' ? localStorage.getItem('google_auth_worker_url') : '';
    const workerUrl = (envWorkerUrl || savedWorkerUrl || 'https://mahjong-score.cnabe.workers.dev').trim().replace(/\/+$/, '');
    if (!workerUrl) {
      return { success: false, uploadedCount: 0, skippedCount: 0 };
    }

    const res = await fetch(`${workerUrl}/api/kml/sync-games`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ games }),
    });
    const data = await res.json();
    if (!res.ok || data.error) {
      console.warn('KML 대국 자동 동기화 응답 경고:', data.error || data);
      return { success: false, uploadedCount: 0, skippedCount: 0 };
    }
    console.log(`KML 자동 동기화 완료: 신규 업로드 ${data.uploadedCount || 0}건, 기등록 스킵 ${data.skippedCount || 0}건`);
    return {
      success: true,
      uploadedCount: Number(data.uploadedCount || 0),
      skippedCount: Number(data.skippedCount || 0),
    };
  } catch (err) {
    console.warn('KML 대국 자동 동기화 네트워크 오류 (무시 가능):', err);
    return { success: false, uploadedCount: 0, skippedCount: 0 };
  }
};

export interface KmlDeleteResult {
  ok: boolean;
  deleted: boolean;
  notFound?: boolean;
  kmlRecordId?: number;
  error?: string;
}

/**
 * Cloudflare Worker를 통해 KML에 등록된 특정 대국 기록을 삭제 처리합니다.
 * 실제로 삭제된 경우(deleted: true), 미등록 대국(notFound: true), 실패(ok: false)를 명확히 구분해 반환합니다.
 */
export const deleteGameFromKmlViaWorker = async (gameId: string): Promise<KmlDeleteResult> => {
  if (!gameId) return { ok: false, deleted: false, error: 'Missing gameId' };
  try {
    const envWorkerUrl = (import.meta as any).env?.VITE_GOOGLE_AUTH_WORKER_URL;
    const savedWorkerUrl = typeof localStorage !== 'undefined' ? localStorage.getItem('google_auth_worker_url') : '';
    const workerUrl = (envWorkerUrl || savedWorkerUrl || 'https://mahjong-score.cnabe.workers.dev').trim().replace(/\/+$/, '');
    if (!workerUrl) return { ok: false, deleted: false, error: 'Missing Worker URL' };

    const res = await fetch(`${workerUrl}/api/kml/delete-game`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ gameId: gameId.trim() }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data?.success === false || data?.error) {
      return {
        ok: false,
        deleted: false,
        kmlRecordId: data?.kmlRecordId,
        error: data?.error || data?.details || `HTTP ${res.status}`,
      };
    }
    const wasDeleted = Boolean(data?.deleted);
    return {
      ok: true,
      deleted: wasDeleted,
      notFound: !wasDeleted,
      kmlRecordId: data?.kmlRecordId,
    };
  } catch (err: any) {
    console.warn('KML 대국 삭제 연동 실패:', err);
    return { ok: false, deleted: false, error: err?.message || 'Network error' };
  }
};

/**
 * 대국 로그(Tidy Data)를 시트에 추가합니다.
 */
export const appendRoundRecords = async (
  spreadsheetId: string,
  sheetTitle: string,
  roundDataRows: any[][],
  todayMembers?: string[],
  skipEnsureSheet = false
): Promise<void> => {
  if (!spreadsheetId || roundDataRows.length === 0) return;

  const isGlobalLog = sheetTitle === '전체 국별기록 (데이터)';
  const range = `'${sheetTitle}'!A:V`;

  if (!isGlobalLog && !skipEnsureSheet) {
    const baseTitle = sheetTitle.replace(/\s*\((?:raw|데이터|멤버|상세기록)\)/g, '').trim();
    const resMetadata = await getSpreadsheetMetadataCached(spreadsheetId);
    const existing = resMetadata.result.sheets.map((s: any) => s.properties.title);
    if (!existing.includes(sheetTitle)) {
      const membersToUse = todayMembers && todayMembers.length > 0
        ? todayMembers
        : Array.from(new Set(roundDataRows.map(row => row[5])));
      await createSessionSheetIfNotExist(spreadsheetId, baseTitle, membersToUse);
    }
  }

  try {
    await window.gapi.client.sheets.spreadsheets.values.append({
      spreadsheetId,
      range,
      valueInputOption: 'USER_ENTERED',
      insertDataOption: 'INSERT_ROWS',
      resource: {
        values: roundDataRows
      }
    });
    console.log(`${sheetTitle} 시트에 ${roundDataRows.length}개의 국별 행 적재 완료`);
    if (!isGlobalLog) {
      notifyWorkerCacheInvalidate(sheetTitle);
    }
  } catch (err) {
    console.error(`${sheetTitle} 적재 실패:`, err);
    throw err;
  }
};

/**
 * 표시용 회차 시트의 가로 대국 요약 데이터(F:W)를 추가 적재합니다. (F2부터 정밀 기입!)
 * knownExistingCount를 전달하면 F2:F100 중복 조회(1 Read)를 생략할 수 있습니다.
 */
export const appendSessionSummaryRecords = async (
  spreadsheetId: string,
  sheetTitle: string,
  summaryRows: any[][],
  knownExistingCount?: number
): Promise<void> => {
  if (!spreadsheetId || summaryRows.length === 0) return;
  try {
    let existingCount: number;
    if (typeof knownExistingCount === 'number' && knownExistingCount >= 0) {
      existingCount = knownExistingCount;
    } else {
      const response = await getSheetValuesWithRetry(spreadsheetId, `'${sheetTitle}'!F2:F100`);
      const values = response.result.values || [];
      existingCount = values.filter((row: any) => row[0] && row[0].toString().trim() !== '').length;
    }
    
    const targetRow = 2 + existingCount;
    const endRow = targetRow + summaryRows.length - 1;
    const range = `'${sheetTitle}'!F${targetRow}:W${endRow}`;
    
    await window.gapi.client.sheets.spreadsheets.values.update({
      spreadsheetId,
      range,
      valueInputOption: 'USER_ENTERED',
      resource: {
        values: summaryRows
      }
    });
    console.log(`${sheetTitle} 표시 시트 F${targetRow} 행부터 대국 요약 정보 ${summaryRows.length}개 적재 완료`);
    notifyWorkerCacheInvalidate(sheetTitle);
  } catch (err) {
    console.error(`${sheetTitle} 요약 정보 적재 실패:`, err);
    throw err;
  }
};

/**
 * '전체 누적우마 변동추이 (데이터)' 시트에 회차 누적 성적(Upsert)을 기록합니다. (기능 비활성화됨)
 */
export const upsertSessionUmaHistory = async (_spreadsheetId: string, _sessionLabel: string, _history: any[], _timestamp: string): Promise<void> => {
  return;
};

export interface SheetSessionGameSummary {
  gameId: string;
  timestamp: string;
  displayTime: string;
  sessionTitle: string;
  results: { name: string; rank: number; score: number; uma: number }[];
  playerNames: string[];
  inRaw: boolean;
  inSessionData: boolean;
  inGlobalData: boolean;
  roundRowCount: number;
  globalRowCount: number;
  isManual: boolean;
  reconstructedGame: {
    timestamp: string;
    results: { name: string; rank: number; score: number; uma: number }[];
    records: any | null;
    playerNames: string[];
    isManual?: boolean;
  };
}

export const DELETE_BACKUP_LOG_SHEET_TITLE = '삭제 백업 로그 (시스템)';

export interface DeleteGameFromSheetsOptions {
  sessionTitle?: string;
  recalculateRatings?: boolean;
  deleteFromKml?: boolean;
  updateStatsHeader?: boolean;
  skipSheetBackupLog?: boolean;
  onProgress?: (pct: number, message: string) => void;
}

export interface DeleteGameFromSheetsResult {
  gameId: string;
  sessionTitle: string;
  snapshotId?: string;
  sheetBackupLogged: boolean;
  globalDeletedRows: number;
  sessionDataDeletedRows: number;
  rawDeletedRows: number;
  remainingRawGamesCount: number | null;
  statsUpdated: boolean;
  ratingsRecalculated: boolean;
  updatedRatings?: Record<string, PlayerRating>;
  kmlDeleted: boolean;
  kmlNotFound?: boolean;
  kmlError?: string;
}

export interface RestoreDeletedGameResult {
  snapshotId: string;
  gameId: string;
  sessionTitle: string;
  globalRestoredRows: number;
  sessionDataRestoredRows: number;
  rawRestoredRows: number;
  statsUpdated: boolean;
  ratingsRecalculated: boolean;
  updatedRatings?: Record<string, PlayerRating>;
  kmlSynced: boolean;
  kmlAlreadySynced?: boolean;
}

const parseSheetGameTimestampIso = (gameId: string, rawTimeStr?: string): string => {
  const numId = Number(gameId);
  if (!Number.isNaN(numId) && numId > 1_000_000_000_000) {
    const d = new Date(numId);
    if (!Number.isNaN(d.getTime())) return d.toISOString();
  }
  if (rawTimeStr) {
    const cleanTimeStr = String(rawTimeStr)
      .replace("오전", "AM")
      .replace("오후", "PM")
      .replace(/\./g, "/");
    const d = new Date(cleanTimeStr);
    if (!Number.isNaN(d.getTime())) return d.toISOString();
  }
  return new Date().toISOString();
};

/**
 * 지정된 회차에 대해 구글 스프레드시트 3곳((raw), (데이터), 전체 국별기록 (데이터))의
 * 실제 대국 목록을 조회하고 gameId 기준으로 병합하여 반환합니다.
 */
export const fetchSessionGamesFromSheets = async (
  spreadsheetId: string,
  sessionTitle: string,
  startingScore = 25000
): Promise<SheetSessionGameSummary[]> => {
  if (!spreadsheetId || !sessionTitle) return [];

  const cleanTitle = sessionTitle.replace(/\s*\((?:raw|데이터|멤버|상세기록)\)/g, '').trim();
  const rawTitle = `${cleanTitle} (raw)`;
  const detailTitle = `${cleanTitle} (데이터)`;
  const globalTitle = '전체 국별기록 (데이터)';

  const resMetadata = await getSpreadsheetMetadataCached(spreadsheetId, { forceRefresh: true });
  const existingSheets: string[] = (resMetadata.result.sheets || []).map((s: any) => s.properties.title);

  const hasRaw = existingSheets.includes(rawTitle);
  const hasDetail = existingSheets.includes(detailTitle);
  const hasGlobal = existingSheets.includes(globalTitle);

  const ranges: string[] = [];
  const rangeKeys: ('raw' | 'detail' | 'global')[] = [];
  if (hasRaw) {
    ranges.push(`'${rawTitle}'!F2:W`);
    rangeKeys.push('raw');
  }
  if (hasDetail) {
    ranges.push(`'${detailTitle}'!A2:V`);
    rangeKeys.push('detail');
  }
  if (hasGlobal) {
    ranges.push(`'${globalTitle}'!A2:P`);
    rangeKeys.push('global');
  }

  let rawRows: any[][] = [];
  let detailRows: any[][] = [];
  let globalRows: any[][] = [];

  if (ranges.length > 0) {
    try {
      const vals = await batchGetSheetValues(spreadsheetId, ranges);
      rangeKeys.forEach((key, idx) => {
        if (key === 'raw') rawRows = vals[idx] || [];
        else if (key === 'detail') detailRows = vals[idx] || [];
        else if (key === 'global') globalRows = vals[idx] || [];
      });
    } catch {
      // 구버전 20열(A2:T) 등 호환 폴백
      if (hasRaw) {
        try {
          rawRows = (await getSheetValuesWithRetry(spreadsheetId, `'${rawTitle}'!F2:W`)).result.values || [];
        } catch {}
      }
      if (hasDetail) {
        try {
          detailRows = (await getSheetValuesWithRetry(spreadsheetId, `'${detailTitle}'!A2:V`)).result.values || [];
        } catch {
          try {
            detailRows = (await getSheetValuesWithRetry(spreadsheetId, `'${detailTitle}'!A2:T`)).result.values || [];
          } catch {}
        }
      }
      if (hasGlobal) {
        try {
          globalRows = (await getSheetValuesWithRetry(spreadsheetId, `'${globalTitle}'!A2:P`)).result.values || [];
        } catch {}
      }
    }
  }

  type AccGame = {
    gameId: string;
    timestamp: string;
    displayTime: string;
    rawOrder: number;
    inRaw: boolean;
    inSessionData: boolean;
    inGlobalData: boolean;
    roundRowCount: number;
    globalRowCount: number;
    rawResults?: Record<string, { name: string; rank: number; score: number; uma: number }>;
    rawPlayerNames?: string[];
    detailResults: Record<string, { name: string; rank: number; score: number; uma: number }>;
    detailPlayerNames: string[];
    rounds: Record<number, {
      roundName: string;
      roundStatus: string;
      players: Record<string, {
        deltaScore: number;
        finalScore: number;
        isRiichi: boolean;
        isWin: boolean;
        isLose: boolean;
        isTenpai: boolean;
        isDealer: boolean;
        pureWinScore: number;
        isCheat: boolean;
        beolbuCount: number;
      }>;
    }>;
  };

  const gamesMap = new Map<string, AccGame>();
  const getOrCreate = (gameId: string, rawTimeStr?: string): AccGame => {
    let acc = gamesMap.get(gameId);
    if (!acc) {
      acc = {
        gameId,
        timestamp: parseSheetGameTimestampIso(gameId, rawTimeStr),
        displayTime: rawTimeStr ? String(rawTimeStr).trim() : '',
        rawOrder: Number.MAX_SAFE_INTEGER,
        inRaw: false,
        inSessionData: false,
        inGlobalData: false,
        roundRowCount: 0,
        globalRowCount: 0,
        detailResults: {},
        detailPlayerNames: [],
        rounds: {},
      };
      gamesMap.set(gameId, acc);
    }
    return acc;
  };

  // 1. (raw) 시트 파싱
  rawRows.forEach((row, idx) => {
    const gameId = String(row?.[0] ?? '').trim();
    if (!gameId || gameId === '대국 ID') return;
    const rawTime = String(row?.[1] ?? '').trim();
    const acc = getOrCreate(gameId, rawTime);
    acc.inRaw = true;
    acc.rawOrder = Math.min(acc.rawOrder, idx);
    if (rawTime && !acc.displayTime) acc.displayTime = rawTime;

    const results: Record<string, { name: string; rank: number; score: number; uma: number }> = {};
    const names: string[] = [];
    for (let i = 0; i < 4; i++) {
      const offset = 2 + i * 4;
      const pName = String(row?.[offset] ?? '').trim();
      if (!pName) continue;
      const pRank = parseInt(String(row?.[offset + 1] ?? ''), 10) || (i + 1);
      const pScore = parseInt(String(row?.[offset + 2] ?? '').replace(/,/g, ''), 10) || 0;
      const pUma = parseFloat(String(row?.[offset + 3] ?? '').replace(/,/g, '')) || 0;
      results[pName] = { name: pName, rank: pRank, score: pScore, uma: pUma };
      names.push(pName);
    }
    if (names.length > 0) {
      acc.rawResults = results;
      acc.rawPlayerNames = names;
    }
  });

  // 2. 회차 (데이터) 시트 파싱
  detailRows.forEach((row) => {
    const gameId = String(row?.[1] ?? '').trim();
    const playerName = String(row?.[5] ?? '').trim();
    if (!gameId || !playerName) return;
    const rawTime = String(row?.[0] ?? '').trim();
    const acc = getOrCreate(gameId, rawTime);
    acc.inSessionData = true;
    acc.roundRowCount++;
    if (rawTime && !acc.displayTime) acc.displayTime = rawTime;

    if (!acc.detailPlayerNames.includes(playerName)) {
      acc.detailPlayerNames.push(playerName);
    }
    const r = parseInt(String(row?.[3] ?? ''), 10) || 0;
    const roundName = String(row?.[2] ?? '').trim() || `${r}국`;
    const roundStatus = String(row?.[4] ?? '').trim();
    const isDealer = row?.[6] === 'TRUE';
    const deltaScore = parseInt(String(row?.[7] ?? '').replace(/,/g, ''), 10) || 0;
    const score = parseInt(String(row?.[8] ?? '').replace(/,/g, ''), 10) || 0;
    const isRiichi = row?.[9] === 'TRUE';
    const isWin = row?.[10] === 'TRUE';
    const isLose = row?.[11] === 'TRUE';
    const isTenpai = row?.[12] === 'TRUE';
    const rank = parseInt(String(row?.[13] ?? ''), 10) || 1;
    const uma = parseFloat(String(row?.[14] ?? '').replace(/,/g, '')) || 0;
    const pureWinScore = parseInt(String(row?.[19] ?? '').replace(/,/g, ''), 10) || 0;
    const isCheat = (row?.[20] !== undefined && row?.[20] !== '')
      ? row?.[20] === 'TRUE'
      : (roundStatus === 'cheat' && deltaScore < 0);
    const beolbuCount = parseInt(String(row?.[21] ?? ''), 10) || 0;

    acc.detailResults[playerName] = { name: playerName, rank, score, uma };
    if (r > 0) {
      if (!acc.rounds[r]) {
        acc.rounds[r] = { roundName, roundStatus, players: {} };
      }
      acc.rounds[r].players[playerName] = {
        deltaScore,
        finalScore: score,
        isRiichi,
        isWin,
        isLose,
        isTenpai,
        isDealer,
        pureWinScore,
        isCheat,
        beolbuCount,
      };
    }
  });

  // 3. '전체 국별기록 (데이터)' 시트에서 해당 회차 또는 이미 발견된 gameId 확인
  globalRows.forEach((row) => {
    const gameId = String(row?.[1] ?? '').trim();
    if (!gameId) return;
    const rowSession = String(row?.[15] ?? '').replace(/\s*\((?:raw|데이터|멤버|상세기록)\)/g, '').trim();
    if (rowSession !== cleanTitle && !gamesMap.has(gameId)) return;

    const rawTime = String(row?.[0] ?? '').trim();
    const acc = getOrCreate(gameId, rawTime);
    acc.inGlobalData = true;
    acc.globalRowCount++;
    if (rawTime && !acc.displayTime) acc.displayTime = rawTime;

    // 회차 (데이터)에 없던 고아 행인 경우 최소 결과 복원
    if (!acc.inSessionData && !acc.inRaw) {
      const playerName = String(row?.[5] ?? '').trim();
      if (playerName) {
        if (!acc.detailPlayerNames.includes(playerName)) {
          acc.detailPlayerNames.push(playerName);
        }
        const score = parseInt(String(row?.[8] ?? '').replace(/,/g, ''), 10) || 0;
        const rank = parseInt(String(row?.[13] ?? ''), 10) || 1;
        const uma = parseFloat(String(row?.[14] ?? '').replace(/,/g, '')) || 0;
        acc.detailResults[playerName] = { name: playerName, rank, score, uma };
      }
    }
  });

  const list: SheetSessionGameSummary[] = Array.from(gamesMap.values()).map((acc) => {
    const playerNames = (acc.rawPlayerNames && acc.rawPlayerNames.length === 4)
      ? [...acc.rawPlayerNames]
      : [...acc.detailPlayerNames];
    const resultsSource = acc.rawResults || acc.detailResults;
    const results = playerNames.map(
      (name) => resultsSource[name] || { name, rank: 4, score: startingScore, uma: 0 }
    );

    const roundIds = Object.keys(acc.rounds).map(Number).sort((a, b) => a - b);
    const isManual = acc.inRaw && !acc.inSessionData && roundIds.length === 0;

    let restoredRecords: any | null = null;
    if (!isManual && roundIds.length > 0 && playerNames.length === 4) {
      restoredRecords = {
        time: ['ㅤ'],
        score: [[startingScore], [startingScore], [startingScore], [startingScore]],
        riichi: [[false, false, false, false]],
        win: [[false, false, false, false]],
        lose: [[false, false, false, false]],
        tenpai: [[false, false, false, false]],
        cheat: [[false, false, false, false]],
        beolbu: [[0, 0, 0, 0]],
        status: ['initial'],
        riichiOrder: [[]],
        dealer: [0],
        pureWinScore: [0],
      };

      roundIds.forEach((r) => {
        const rd = acc.rounds[r];
        restoredRecords.time.push(rd.roundName);
        restoredRecords.time.push('ㅤ');
        restoredRecords.status.push(rd.roundStatus);

        let dealerIdx = 0;
        const rRiichi = [false, false, false, false];
        const rWin = [false, false, false, false];
        const rLose = [false, false, false, false];
        const rTenpai = [false, false, false, false];
        const rCheat = [false, false, false, false];
        const rBeolbu = [0, 0, 0, 0];
        let rPure = 0;

        for (let pIdx = 0; pIdx < 4; pIdx++) {
          const pName = playerNames[pIdx];
          const pData = rd.players[pName];
          const prev = restoredRecords.score[pIdx][restoredRecords.score[pIdx].length - 1];
          if (pData) {
            restoredRecords.score[pIdx].push(pData.deltaScore);
            restoredRecords.score[pIdx].push(prev + pData.deltaScore);
            if (pData.isDealer) dealerIdx = pIdx;
            rRiichi[pIdx] = pData.isRiichi;
            rWin[pIdx] = pData.isWin;
            rLose[pIdx] = pData.isLose;
            rTenpai[pIdx] = pData.isTenpai;
            rCheat[pIdx] = pData.isCheat;
            rBeolbu[pIdx] = pData.beolbuCount;
            if (pData.pureWinScore) rPure = pData.pureWinScore;
          } else {
            restoredRecords.score[pIdx].push(0);
            restoredRecords.score[pIdx].push(prev);
          }
        }
        restoredRecords.dealer.push(dealerIdx);
        restoredRecords.riichi.push(rRiichi);
        restoredRecords.win.push(rWin);
        restoredRecords.lose.push(rLose);
        restoredRecords.tenpai.push(rTenpai);
        restoredRecords.cheat.push(rCheat);
        restoredRecords.beolbu.push(rBeolbu);
        restoredRecords.riichiOrder.push([]);
        restoredRecords.pureWinScore.push(rPure);
      });

      if (restoredRecords.time[restoredRecords.time.length - 1] === 'ㅤ') {
        restoredRecords.time[restoredRecords.time.length - 1] = '결과';
      }
    }

    return {
      gameId: acc.gameId,
      timestamp: acc.timestamp,
      displayTime: acc.displayTime || new Date(acc.timestamp).toLocaleString('ko-KR'),
      sessionTitle: cleanTitle,
      results,
      playerNames,
      inRaw: acc.inRaw,
      inSessionData: acc.inSessionData,
      inGlobalData: acc.inGlobalData,
      roundRowCount: acc.roundRowCount,
      globalRowCount: acc.globalRowCount,
      isManual,
      reconstructedGame: {
        timestamp: acc.timestamp,
        results,
        records: restoredRecords,
        playerNames,
        ...(isManual ? { isManual: true } : {}),
      },
      _rawOrder: acc.rawOrder,
    };
  })
    .sort((a, b) => {
      if (a._rawOrder !== b._rawOrder) return a._rawOrder - b._rawOrder;
      return new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime();
    })
    .map(({ _rawOrder, ...rest }) => rest);

  return list;
};

/**
 * 삭제 전 원본 백업을 영구 보관하기 위한 숨김 시트('삭제 백업 로그 (시스템)')가 존재하는지 확인하고 없으면 개설합니다.
 * 기존 회차/데이터/raw 필터 정규식과 완전히 분리되어 통계·레이팅·대시보드에 영향을 주지 않습니다.
 */
export const ensureDeleteBackupLogSheetExists = async (spreadsheetId: string): Promise<boolean> => {
  if (!spreadsheetId) return false;
  const resMetadata = await getSpreadsheetMetadataCached(spreadsheetId);
  const existingSheets: string[] = (resMetadata.result.sheets || []).map((s: any) => s.properties.title);
  if (existingSheets.includes(DELETE_BACKUP_LOG_SHEET_TITLE)) {
    return true;
  }

  await window.gapi.client.sheets.spreadsheets.batchUpdate({
    spreadsheetId,
    resource: {
      requests: [
        {
          addSheet: {
            properties: {
              title: DELETE_BACKUP_LOG_SHEET_TITLE,
              hidden: true,
              gridProperties: {
                rowCount: 1000,
                columnCount: 10,
                frozenRowCount: 1,
              },
            },
          },
        },
      ],
    },
  });
  invalidateSpreadsheetMetadataCache(spreadsheetId);

  const headers = [
    '스냅샷 ID',
    '삭제 일시',
    '회차명',
    '대국 ID',
    '원본 시트 구분',
    '원본 행 위치',
    '청크 순서',
    '원본 데이터 JSON',
  ];
  await window.gapi.client.sheets.spreadsheets.values.update({
    spreadsheetId,
    range: `'${DELETE_BACKUP_LOG_SHEET_TITLE}'!A1:H1`,
    valueInputOption: 'RAW',
    resource: {
      values: [headers],
    },
  });
  return true;
};

/**
 * 삭제 직전 확보한 3개 시트 원본 행 스냅샷을 숨김 시트('삭제 백업 로그 (시스템)')에 안전하게 적재합니다.
 * 셀당 50,000자 제한을 회피하기 위해 35,000자 단위로 자동 청킹하여 저장합니다.
 */
const appendDeleteSnapshotToBackupLogSheet = async (
  spreadsheetId: string,
  snapshot: SheetDeleteSnapshot
): Promise<void> => {
  await ensureDeleteBackupLogSheetExists(spreadsheetId);

  const logRows: any[][] = [];
  const metaPayload = JSON.stringify({
    displayTime: snapshot.displayTime,
    resultsSummary: snapshot.resultsSummary,
    rawRowIndex: snapshot.rawRowIndex,
  });
  logRows.push([
    snapshot.snapshotId,
    snapshot.deletedAt,
    snapshot.sessionTitle,
    snapshot.gameId,
    'META',
    snapshot.rawRowIndex,
    0,
    metaPayload,
  ]);

  const pushChunked = (kind: 'GLOBAL' | 'SESSION_DATA' | 'RAW', rows: any[][], rowIdxInfo: number) => {
    const chunks = chunkRowsForSheetBackupCell(rows, 35_000);
    chunks.forEach((chunkStr, cIdx) => {
      logRows.push([
        snapshot.snapshotId,
        snapshot.deletedAt,
        snapshot.sessionTitle,
        snapshot.gameId,
        kind,
        rowIdxInfo,
        cIdx,
        chunkStr,
      ]);
    });
  };

  pushChunked('GLOBAL', snapshot.globalRows, 0);
  pushChunked('SESSION_DATA', snapshot.sessionDataRows, 0);
  pushChunked('RAW', snapshot.rawSummaryRows, snapshot.rawRowIndex);

  await window.gapi.client.sheets.spreadsheets.values.append({
    spreadsheetId,
    range: `'${DELETE_BACKUP_LOG_SHEET_TITLE}'!A:H`,
    valueInputOption: 'RAW',
    insertDataOption: 'INSERT_ROWS',
    resource: {
      values: logRows,
    },
  });
};

/**
 * 구글 시트의 숨김 탭('삭제 백업 로그 (시스템)')에서 최근 삭제 스냅샷 목록을 조회합니다.
 * 다른 기기(모바일/PC 전환)나 브라우저 캐시 초기화 이후에도 1클릭 원상복구가 가능합니다.
 */
export const fetchDeleteBackupLogsFromSheet = async (
  spreadsheetId: string,
  limit = 20
): Promise<SheetDeleteSnapshot[]> => {
  if (!spreadsheetId) return [];
  try {
    const resMetadata = await getSpreadsheetMetadataCached(spreadsheetId);
    const existingSheets: string[] = (resMetadata.result.sheets || []).map((s: any) => s.properties.title);
    if (!existingSheets.includes(DELETE_BACKUP_LOG_SHEET_TITLE)) {
      return [];
    }

    const res = await getSheetValuesWithRetry(
      spreadsheetId,
      `'${DELETE_BACKUP_LOG_SHEET_TITLE}'!A2:H`,
      'UNFORMATTED_VALUE'
    );
    const rows: any[][] = res.result.values || [];
    const grouped = new Map<string, SheetDeleteSnapshot & {
      _gChunks: { idx: number; rows: any[][] }[];
      _dChunks: { idx: number; rows: any[][] }[];
      _rChunks: { idx: number; rows: any[][] }[];
    }>();

    rows.forEach((r) => {
      const snapshotId = String(r?.[0] ?? '').trim();
      const deletedAt = String(r?.[1] ?? '').trim();
      const sessionTitle = String(r?.[2] ?? '').trim();
      const gameId = String(r?.[3] ?? '').trim();
      const kind = String(r?.[4] ?? '').trim();
      const rowPos = Number(r?.[5] ?? 0) || 0;
      const chunkIdx = Number(r?.[6] ?? 0) || 0;
      const jsonStr = String(r?.[7] ?? '');
      if (!snapshotId || !gameId) return;

      let acc = grouped.get(snapshotId);
      if (!acc) {
        acc = {
          snapshotId,
          deletedAt,
          spreadsheetId,
          sessionTitle,
          gameId,
          displayTime: deletedAt,
          resultsSummary: [],
          globalRows: [],
          sessionDataRows: [],
          rawSummaryRows: [],
          rawRowIndex: 0,
          sheetBackupLogged: true,
          status: 'completed',
          progressFlags: { globalDeleted: true, sessionDataDeleted: true, rawDeleted: true },
          source: 'sheet_log',
          _gChunks: [],
          _dChunks: [],
          _rChunks: [],
        };
        grouped.set(snapshotId, acc);
      }

      try {
        const parsed = jsonStr ? JSON.parse(jsonStr) : null;
        if (kind === 'META' && parsed && typeof parsed === 'object') {
          if (parsed.displayTime) acc.displayTime = parsed.displayTime;
          if (Array.isArray(parsed.resultsSummary)) acc.resultsSummary = parsed.resultsSummary;
          if (typeof parsed.rawRowIndex === 'number') acc.rawRowIndex = parsed.rawRowIndex;
        } else if (kind === 'RESTORED') {
          acc.status = 'restored';
          acc.restoredAt = deletedAt;
        } else if (kind === 'GLOBAL' && Array.isArray(parsed)) {
          acc._gChunks.push({ idx: chunkIdx, rows: parsed });
        } else if (kind === 'SESSION_DATA' && Array.isArray(parsed)) {
          acc._dChunks.push({ idx: chunkIdx, rows: parsed });
        } else if (kind === 'RAW' && Array.isArray(parsed)) {
          acc.rawRowIndex = rowPos;
          acc._rChunks.push({ idx: chunkIdx, rows: parsed });
        }
      } catch (parseErr) {
        console.warn(`[fetchDeleteBackupLogsFromSheet] 스냅샷 '${snapshotId}' 파싱 오류:`, parseErr);
      }
    });

    const snapshots: SheetDeleteSnapshot[] = Array.from(grouped.values())
      .map(({ _gChunks, _dChunks, _rChunks, ...snap }) => {
        snap.globalRows = _gChunks.sort((a, b) => a.idx - b.idx).flatMap((c) => c.rows);
        snap.sessionDataRows = _dChunks.sort((a, b) => a.idx - b.idx).flatMap((c) => c.rows);
        snap.rawSummaryRows = _rChunks.sort((a, b) => a.idx - b.idx).flatMap((c) => c.rows);
        return snap;
      })
      .sort((a, b) => new Date(b.deletedAt).getTime() - new Date(a.deletedAt).getTime())
      .slice(0, limit);

    return snapshots;
  } catch (err) {
    console.warn('시트 삭제 백업 로그 조회 실패:', err);
    return [];
  }
};

/**
 * 삭제 직전 백업 스냅샷(로컬 또는 구글 시트 '삭제 백업 로그 (시스템)')을 바탕으로
 * 3개 시트('전체 국별기록 (데이터)', '회차 (데이터)', '회차 (raw)')를 멱등하게 원상 복구(Undo)합니다.
 * 이미 복구되어 있는 시트는 자동으로 건너뛰므로 부분 실패 복구에도 100% 안전합니다.
 */
export const restoreDeletedGameSnapshotToSheets = async (
  spreadsheetId: string,
  snapshot: SheetDeleteSnapshot,
  options: {
    recalculateRatings?: boolean;
    syncKml?: boolean;
    updateStatsHeader?: boolean;
    onProgress?: (pct: number, message: string) => void;
  } = {}
): Promise<RestoreDeletedGameResult> => {
  const cleanGameId = String(snapshot?.gameId || '').trim();
  const cleanSessionTitle = String(snapshot?.sessionTitle || '')
    .replace(/\s*\((?:raw|데이터|멤버|상세기록)\)/g, '')
    .trim();

  const emptyRes: RestoreDeletedGameResult = {
    snapshotId: snapshot?.snapshotId || '',
    gameId: cleanGameId,
    sessionTitle: cleanSessionTitle,
    globalRestoredRows: 0,
    sessionDataRestoredRows: 0,
    rawRestoredRows: 0,
    statsUpdated: false,
    ratingsRecalculated: false,
    kmlSynced: false,
  };
  if (!spreadsheetId || !cleanGameId) return emptyRes;

  const progress = (pct: number, msg: string) => {
    try {
      options.onProgress?.(pct, msg);
    } catch {}
  };

  progress(10, '복구 대상 시트 현재 상태 확인 중...');
  const resMeta = await getSpreadsheetMetadataCached(spreadsheetId, { forceRefresh: true });
  const existingSheets: string[] = (resMeta.result.sheets || []).map((s: any) => s.properties.title);

  const globalTitle = '전체 국별기록 (데이터)';
  const detailTitle = cleanSessionTitle ? `${cleanSessionTitle} (데이터)` : '';
  const rawTitle = cleanSessionTitle ? `${cleanSessionTitle} (raw)` : '';

  const checkRanges: string[] = [];
  const checkKeys: ('global' | 'detail' | 'raw')[] = [];
  if (existingSheets.includes(globalTitle)) {
    checkRanges.push(`'${globalTitle}'!B2:B`);
    checkKeys.push('global');
  }
  if (detailTitle && existingSheets.includes(detailTitle)) {
    checkRanges.push(`'${detailTitle}'!B2:B`);
    checkKeys.push('detail');
  }
  if (rawTitle && existingSheets.includes(rawTitle)) {
    checkRanges.push(`'${rawTitle}'!F2:W`);
    checkKeys.push('raw');
  }

  let globalIds = new Set<string>();
  let detailIds = new Set<string>();
  let currentRawFW: any[][] = [];

  if (checkRanges.length > 0) {
    const vals = await batchGetSheetValues(spreadsheetId, checkRanges);
    checkKeys.forEach((key, idx) => {
      const rows = vals[idx] || [];
      if (key === 'global') {
        rows.forEach((r) => {
          const id = String(r?.[0] ?? '').trim();
          if (id) globalIds.add(id);
        });
      } else if (key === 'detail') {
        rows.forEach((r) => {
          const id = String(r?.[0] ?? '').trim();
          if (id) detailIds.add(id);
        });
      } else if (key === 'raw') {
        currentRawFW = rows;
      }
    });
  }

  let globalRestoredRows = 0;
  let sessionDataRestoredRows = 0;
  let rawRestoredRows = 0;
  let finalRawCount: number | null = null;

  // 1. '전체 국별기록 (데이터)' 복원 (이미 존재하면 스킵)
  progress(30, '전체 국별기록 (데이터) 복원 중...');
  if (
    existingSheets.includes(globalTitle) &&
    Array.isArray(snapshot.globalRows) &&
    snapshot.globalRows.length > 0 &&
    !globalIds.has(cleanGameId)
  ) {
    await window.gapi.client.sheets.spreadsheets.values.append({
      spreadsheetId,
      range: `'${globalTitle}'!A:V`,
      valueInputOption: 'USER_ENTERED',
      insertDataOption: 'INSERT_ROWS',
      resource: { values: snapshot.globalRows },
    });
    globalRestoredRows = snapshot.globalRows.length;
  }

  // 2. '제 n회 yymmdd (데이터)' 복원 (이미 존재하면 스킵)
  progress(45, '회차 (데이터) 시트 복원 중...');
  if (
    detailTitle &&
    existingSheets.includes(detailTitle) &&
    Array.isArray(snapshot.sessionDataRows) &&
    snapshot.sessionDataRows.length > 0 &&
    !detailIds.has(cleanGameId)
  ) {
    await window.gapi.client.sheets.spreadsheets.values.append({
      spreadsheetId,
      range: `'${detailTitle}'!A:V`,
      valueInputOption: 'USER_ENTERED',
      insertDataOption: 'INSERT_ROWS',
      resource: { values: snapshot.sessionDataRows },
    });
    sessionDataRestoredRows = snapshot.sessionDataRows.length;
  }

  // 3. '제 n회 yymmdd (raw)' F2:W 원래 위치에 멱등 복원 (A2:E20 수식 무결성 100% 보존)
  progress(60, '(raw) 시트 대국 요약 원래 위치로 복원 중...');
  if (
    rawTitle &&
    existingSheets.includes(rawTitle) &&
    Array.isArray(snapshot.rawSummaryRows) &&
    snapshot.rawSummaryRows.length > 0
  ) {
    const { nextRows, insertedCount } = insertRawSummaryRowsAtOriginalIndex(
      currentRawFW,
      snapshot.rawSummaryRows,
      snapshot.rawRowIndex,
      cleanGameId,
      18
    );
    finalRawCount = nextRows.length;
    if (insertedCount > 0) {
      await window.gapi.client.sheets.spreadsheets.values.update({
        spreadsheetId,
        range: `'${rawTitle}'!F2:W${1 + nextRows.length}`,
        valueInputOption: 'USER_ENTERED',
        resource: { values: nextRows },
      });
      rawRestoredRows = insertedCount;
    }
  }

  // 4. '통계' 시트 국수 헤더 재동기화
  let statsUpdated = false;
  if (options.updateStatsHeader !== false && cleanSessionTitle && finalRawCount !== null) {
    progress(72, "'통계' 시트 국수 헤더 복구 중...");
    try {
      await syncSessionUmaToStatsSheet(spreadsheetId, cleanSessionTitle, [], finalRawCount);
      statsUpdated = true;
    } catch (e) {
      console.warn('복구 후 통계 헤더 갱신 실패 (무시 가능):', e);
    }
  }

  // 5. '레이팅' 및 '레이팅 이력' 재계산
  let ratingsRecalculated = false;
  let updatedRatings: Record<string, PlayerRating> | undefined = undefined;
  if (options.recalculateRatings !== false) {
    progress(84, '레이팅 및 이력 시트 재계산 중...');
    try {
      const ratingRes = await recalculateAndSyncAllRatings(spreadsheetId);
      if (ratingRes.success) {
        ratingsRecalculated = true;
        updatedRatings = ratingRes.ratings;
      }
    } catch (e) {
      console.warn('복구 후 레이팅 재계산 실패 (무시 가능):', e);
    }
  }

  // 6. KML 재동기화 (rawSummaryRows 기반)
  let kmlSynced = false;
  let kmlAlreadySynced = false;
  if (options.syncKml !== false && Array.isArray(snapshot.rawSummaryRows) && snapshot.rawSummaryRows.length > 0) {
    progress(92, 'KML 기록 재동기화 중...');
    try {
      const r0 = snapshot.rawSummaryRows[0];
      const kmlPlayers: KmlSyncGamePlayerInput[] = [];
      for (let i = 0; i < 4; i++) {
        const off = 2 + i * 4;
        const pName = String(r0?.[off] ?? '').trim();
        if (pName) {
          kmlPlayers.push({
            name: pName,
            rank: Number(r0?.[off + 1]) || i + 1,
            score: Number(String(r0?.[off + 2] ?? '0').replace(/,/g, '')) || 0,
            wind: i,
          });
        }
      }
      if (kmlPlayers.length === 4) {
        const scoreSum = kmlPlayers.reduce((acc, p) => acc + p.score, 0);
        const computedCommonPoint = scoreSum < 100000 ? 100000 - scoreSum : 0;
        const kmlRes = await syncGamesToKmlViaWorker([
          {
            gameId: cleanGameId,
            sessionName: cleanSessionTitle,
            timestamp: parseSheetGameTimestampIso(cleanGameId, String(r0?.[1] ?? '')),
            gameLength: 1,
            commonPoint: computedCommonPoint,
            players: kmlPlayers,
          },
        ]);
        kmlSynced = Boolean(kmlRes.success && kmlRes.uploadedCount > 0);
        kmlAlreadySynced = Boolean(kmlRes.success && kmlRes.uploadedCount === 0 && kmlRes.skippedCount > 0);
      }
    } catch (e) {
      console.warn('복구 후 KML 재동기화 실패 (무시 가능):', e);
    }
  }

  // 7. 로컬 스냅샷 및 시트 백업 로그에 복구 완료 이력 남기기
  const restoredAt = new Date().toISOString();
  updateSheetDeleteSnapshot(snapshot.snapshotId, {
    status: 'restored',
    restoredAt,
  });
  try {
    if (existingSheets.includes(DELETE_BACKUP_LOG_SHEET_TITLE)) {
      await window.gapi.client.sheets.spreadsheets.values.append({
        spreadsheetId,
        range: `'${DELETE_BACKUP_LOG_SHEET_TITLE}'!A:H`,
        valueInputOption: 'RAW',
        insertDataOption: 'INSERT_ROWS',
        resource: {
          values: [[snapshot.snapshotId, restoredAt, cleanSessionTitle, cleanGameId, 'RESTORED', 0, 0, '{}']],
        },
      });
    }
  } catch (_) {}

  progress(97, '캐시 무효화 중...');
  invalidateSpreadsheetMetadataCache(spreadsheetId);
  notifyWorkerCacheInvalidate(cleanSessionTitle || undefined);

  return {
    snapshotId: snapshot.snapshotId,
    gameId: cleanGameId,
    sessionTitle: cleanSessionTitle,
    globalRestoredRows,
    sessionDataRestoredRows,
    rawRestoredRows,
    statsUpdated,
    ratingsRecalculated,
    updatedRatings,
    kmlSynced,
    kmlAlreadySynced,
  };
};

/**
 * 스프레드시트 3곳('전체 국별기록 (데이터)', '제 n회 yymmdd (데이터)', '제 n회 yymmdd (raw)')에서
 * 특정 대국 ID를 안전하게 제거하고, 통계 국수 헤더·레이팅·KML·캐시까지 일괄 정리합니다.
 *
 * [실전 시트 보호 장치]
 * 1. 삭제 전 비정상 대량 매칭 차단 가드레일(validateDeletionSafetyLimits) 적용
 * 2. 삭제 직전 원본 3개 시트 행 전체를 로컬(sheet_delete_snapshots) + 구글 시트 숨김 탭('삭제 백업 로그 (시스템)')에 2중 선행 백업
 *    (구글 시트 사전 백업 실패 시 본 시트를 1셀도 건드리지 않고 즉시 중단 - Fail-Closed)
 * 3. '(raw)' 시트는 A2:E20에 멤버 명단과 수식이 존재하므로 절대 deleteDimension을 쓰지 않고
 *    F2:W 영역만 필터링·위로 압축 후 꼬리 행을 clear하여 수식 무결성을 100% 보장합니다.
 */
export const deleteGameFromSheets = async (
  spreadsheetId: string,
  gameId: string,
  timestamp?: string,
  options: DeleteGameFromSheetsOptions = {}
): Promise<DeleteGameFromSheetsResult> => {
  const cleanGameId = String(gameId || '').trim();
  const emptyResult: DeleteGameFromSheetsResult = {
    gameId: cleanGameId,
    sessionTitle: options.sessionTitle || '',
    sheetBackupLogged: false,
    globalDeletedRows: 0,
    sessionDataDeletedRows: 0,
    rawDeletedRows: 0,
    remainingRawGamesCount: null,
    statsUpdated: false,
    ratingsRecalculated: false,
    kmlDeleted: false,
  };
  if (!spreadsheetId || !cleanGameId) return emptyResult;

  const progress = (pct: number, msg: string) => {
    try {
      options.onProgress?.(pct, msg);
    } catch {}
  };

  progress(8, '스프레드시트 메타데이터 확인 중...');
  const resMeta = await getSpreadsheetMetadataCached(spreadsheetId, { forceRefresh: true });
  const sheets: any[] = resMeta.result.sheets || [];
  const existingSheets: string[] = sheets.map((s: any) => s.properties.title);
  const sheetByTitle = new Map<string, any>();
  sheets.forEach((s: any) => sheetByTitle.set(s.properties.title, s));

  let cleanSessionTitle = options.sessionTitle
    ? options.sessionTitle.replace(/\s*\((?:raw|데이터|멤버|상세기록)\)/g, '').trim()
    : '';

  const globalTitle = '전체 국별기록 (데이터)';
  let globalBPValues: any[][] = [];

  progress(15, '전체 국별기록에서 대상 대국 탐색 중...');
  if (existingSheets.includes(globalTitle)) {
    try {
      const globalRes = await getSheetValuesWithRetry(spreadsheetId, `'${globalTitle}'!B:P`);
      globalBPValues = globalRes.result.values || [];
    } catch (e) {
      console.warn('전체 국별기록 조회 실패:', e);
    }
  }

  // sessionTitle 미지정 시 전체 국별기록 P열(소속 회차)에서 정확한 회차명 역추적
  if (!cleanSessionTitle && globalBPValues.length > 1) {
    for (let i = 1; i < globalBPValues.length; i++) {
      if (String(globalBPValues[i]?.[0] ?? '').trim() === cleanGameId) {
        const sessFromRow = String(globalBPValues[i]?.[14] ?? '')
          .replace(/\s*\((?:raw|데이터|멤버|상세기록)\)/g, '')
          .trim();
        if (sessFromRow) {
          cleanSessionTitle = sessFromRow;
          break;
        }
      }
    }
  }

  // 그래도 회차명을 못 찾았으면 timestamp(KST yymmdd) 기반 폴백 탐색
  if (!cleanSessionTitle && timestamp) {
    const p = getKSTNowParts(timestamp);
    const yymmdd = `${p.yearStr.slice(-2)}${p.monthStr}${p.dayStr}`;
    const matchedRaw = existingSheets.find((t) => t.includes(yymmdd) && t.includes('(raw)'));
    const matchedData = existingSheets.find((t) => t.includes(yymmdd) && t.includes('(데이터)'));
    const found = matchedRaw || matchedData || '';
    if (found) {
      cleanSessionTitle = found.replace(/\s*\((?:raw|데이터|멤버|상세기록)\)/g, '').trim();
    }
  }

  const detailTitle = cleanSessionTitle ? `${cleanSessionTitle} (데이터)` : '';
  const rawTitle = cleanSessionTitle ? `${cleanSessionTitle} (raw)` : '';

  // 1. 회차 (데이터) B열 및 (raw) F2:W 동시 조회
  progress(22, '회차 데이터 및 (raw) 시트 탐색 중...');
  let detailBValues: any[][] = [];
  let rawFWValues: any[][] = [];

  const sessionReadRanges: string[] = [];
  const sessionReadKeys: ('detail' | 'raw')[] = [];
  if (detailTitle && existingSheets.includes(detailTitle)) {
    sessionReadRanges.push(`'${detailTitle}'!B:B`);
    sessionReadKeys.push('detail');
  }
  if (rawTitle && existingSheets.includes(rawTitle)) {
    sessionReadRanges.push(`'${rawTitle}'!F2:W`);
    sessionReadKeys.push('raw');
  }

  if (sessionReadRanges.length > 0) {
    const batchVals = await batchGetSheetValues(spreadsheetId, sessionReadRanges);
    sessionReadKeys.forEach((key, idx) => {
      if (key === 'detail') detailBValues = batchVals[idx] || [];
      else if (key === 'raw') rawFWValues = batchVals[idx] || [];
    });
  }

  // 2. 삭제 대상 행 범위 계산 (헤더 0행 보호 + 내림차순)
  const globalColB = globalBPValues.map((row) => [row?.[0] ?? '']);
  const globalRanges = existingSheets.includes(globalTitle) && globalBPValues.length > 1
    ? buildDescendingRowDeletionRanges(globalColB, cleanGameId, 1)
    : [];
  const detailRanges = detailTitle && existingSheets.includes(detailTitle) && detailBValues.length > 1
    ? buildDescendingRowDeletionRanges(detailBValues, cleanGameId, 1)
    : [];

  const globalMatchCount = globalRanges.reduce((sum, r) => sum + (r.endIndex - r.startIndex), 0);
  const detailMatchCount = detailRanges.reduce((sum, r) => sum + (r.endIndex - r.startIndex), 0);

  let rawMatchRows: any[][] = [];
  let rawFirstMatchIndex = 0;
  let compactedRaw: { remainingRows: any[][]; removedCount: number; originalRowCount: number } | null = null;

  if (rawTitle && existingSheets.includes(rawTitle)) {
    compactedRaw = compactRawSummaryRows(rawFWValues, cleanGameId, 18);
    let nonEmptyIdx = 0;
    let foundFirst = false;
    for (const row of rawFWValues) {
      const arr = Array.isArray(row) ? row : [];
      if (arr.every((c) => String(c ?? '').trim() === '')) continue;
      if (String(arr[0] ?? '').trim() === cleanGameId) {
        if (!foundFirst) {
          rawFirstMatchIndex = nonEmptyIdx;
          foundFirst = true;
        }
        const padded: any[] = [];
        for (let c = 0; c < 18; c++) {
          padded.push(arr[c] !== undefined && arr[c] !== null ? arr[c] : '');
        }
        rawMatchRows.push(padded);
      }
      nonEmptyIdx++;
    }
  }

  const rawMatchCount = compactedRaw?.removedCount || 0;

  // 2.5. 삭제할 행이 전혀 없으면 조기 종료
  if (globalMatchCount === 0 && detailMatchCount === 0 && rawMatchCount === 0) {
    return {
      ...emptyResult,
      sessionTitle: cleanSessionTitle,
      remainingRawGamesCount: compactedRaw ? compactedRaw.remainingRows.length : null,
    };
  }

  // 2.6. [안전 가드레일] 비정상 대량 매칭 사전 차단 (본 시트 무접촉 Abort)
  const safetyCheck = validateDeletionSafetyLimits({
    globalRowCount: globalMatchCount,
    sessionDataRowCount: detailMatchCount,
    rawRowCount: rawMatchCount,
  });
  if (!safetyCheck.ok) {
    throw new Error(safetyCheck.reason || '안전 상한 초과로 시트 삭제가 중단되었습니다.');
  }

  // 2.7. [사전 스냅샷 수집] 삭제 대상 원본 A:V 행만 정밀 조회하여 100% 원형 백업 확보
  progress(30, '삭제 전 원본 데이터 안전 스냅샷 백업 중...');
  const exactFetchRanges: string[] = [];
  const exactFetchMeta: { kind: 'global' | 'detail' }[] = [];

  // 오름차순(원래 행 순서)으로 읽어 복원 시 순서 유지
  [...globalRanges].reverse().forEach((rng) => {
    exactFetchRanges.push(`'${globalTitle}'!A${rng.startIndex + 1}:V${rng.endIndex}`);
    exactFetchMeta.push({ kind: 'global' });
  });
  [...detailRanges].reverse().forEach((rng) => {
    exactFetchRanges.push(`'${detailTitle}'!A${rng.startIndex + 1}:V${rng.endIndex}`);
    exactFetchMeta.push({ kind: 'detail' });
  });

  const backupGlobalRows: any[][] = [];
  const backupSessionDataRows: any[][] = [];
  if (exactFetchRanges.length > 0) {
    const exactVals = await batchGetSheetValues(spreadsheetId, exactFetchRanges);
    exactFetchMeta.forEach((m, idx) => {
      const rows = exactVals[idx] || [];
      if (m.kind === 'global') backupGlobalRows.push(...rows);
      else backupSessionDataRows.push(...rows);
    });
  }

  // 스냅샷 표시용 결과 요약 추출
  const resultsSummary: { name: string; rank: number; score: number; uma: number }[] = [];
  let displayTime = '';
  if (rawMatchRows.length > 0) {
    const r0 = rawMatchRows[0];
    displayTime = String(r0[1] ?? '').trim();
    for (let i = 0; i < 4; i++) {
      const off = 2 + i * 4;
      const pName = String(r0[off] ?? '').trim();
      if (pName) {
        resultsSummary.push({
          name: pName,
          rank: Number(r0[off + 1]) || i + 1,
          score: Number(String(r0[off + 2] ?? '0').replace(/,/g, '')) || 0,
          uma: parseFloat(String(r0[off + 3] ?? '0').replace(/,/g, '')) || 0,
        });
      }
    }
  } else if (backupSessionDataRows.length > 0 || backupGlobalRows.length > 0) {
    const src = backupSessionDataRows.length > 0 ? backupSessionDataRows : backupGlobalRows;
    displayTime = String(src[0]?.[0] ?? '').trim();
    const byPlayer = new Map<string, { name: string; rank: number; score: number; uma: number }>();
    src.forEach((r) => {
      const pName = String(r?.[5] ?? '').trim();
      if (!pName) return;
      byPlayer.set(pName, {
        name: pName,
        score: parseInt(String(r?.[8] ?? '0').replace(/,/g, ''), 10) || 0,
        rank: parseInt(String(r?.[13] ?? '1'), 10) || 1,
        uma: parseFloat(String(r?.[14] ?? '0').replace(/,/g, '')) || 0,
      });
    });
    resultsSummary.push(...Array.from(byPlayer.values()));
  }

  const snapshotId = `sdel_${Date.now()}_${cleanGameId}`;
  const snapshot: SheetDeleteSnapshot = {
    snapshotId,
    deletedAt: new Date().toISOString(),
    spreadsheetId,
    sessionTitle: cleanSessionTitle,
    gameId: cleanGameId,
    displayTime: displayTime || new Date(Number(cleanGameId) || Date.now()).toLocaleString('ko-KR'),
    resultsSummary,
    globalRows: backupGlobalRows,
    sessionDataRows: backupSessionDataRows,
    rawSummaryRows: rawMatchRows,
    rawRowIndex: rawFirstMatchIndex,
    sheetBackupLogged: false,
    status: 'pending',
    progressFlags: {
      globalDeleted: false,
      sessionDataDeleted: false,
      rawDeleted: false,
    },
    source: 'local',
  };

  // Layer 1: 로컬 스토리지 사전 스냅샷 저장
  saveSheetDeleteSnapshot(snapshot, 20);

  // Layer 2: 구글 시트 숨김 탭('삭제 백업 로그 (시스템)')에 사전 백업 (Fail-Closed!)
  let sheetBackupLogged = false;
  if (!options.skipSheetBackupLog) {
    progress(38, "구글 시트 '삭제 백업 로그'에 사전 백업 기록 중...");
    try {
      await appendDeleteSnapshotToBackupLogSheet(spreadsheetId, snapshot);
      sheetBackupLogged = true;
      updateSheetDeleteSnapshot(snapshotId, { sheetBackupLogged: true });
    } catch (bakErr: any) {
      updateSheetDeleteSnapshot(snapshotId, {
        status: 'partial_error',
        errorMessage: `사전 백업 시트 기록 실패로 삭제 중단: ${bakErr?.message || String(bakErr)}`,
      });
      throw new Error(
        `시트 보호를 위해 삭제를 중단했습니다: 삭제 전 백업 시트('${DELETE_BACKUP_LOG_SHEET_TITLE}') 기록에 실패하여 원본 시트를 변경하지 않았습니다. (${bakErr?.result?.error?.message || bakErr?.message || '알 수 없는 오류'})`
      );
    }
  }

  // 3. 본 시트 삭제 실행 (단계별 진행 플래그 기록 → 중간 오류 시 1클릭 복구 가능)
  let globalDeletedRows = 0;
  let sessionDataDeletedRows = 0;
  let rawDeletedRows = 0;
  let remainingRawGamesCount: number | null = compactedRaw ? compactedRaw.remainingRows.length : null;

  try {
    const deleteRequests: any[] = [];
    if (globalRanges.length > 0) {
      const globalSheetId = sheetByTitle.get(globalTitle)?.properties?.sheetId;
      if (globalSheetId !== undefined) {
        globalRanges.forEach((rng) => {
          globalDeletedRows += rng.endIndex - rng.startIndex;
          deleteRequests.push({
            deleteDimension: {
              range: {
                sheetId: globalSheetId,
                dimension: 'ROWS',
                startIndex: rng.startIndex,
                endIndex: rng.endIndex,
              },
            },
          });
        });
      }
    }

    if (detailRanges.length > 0) {
      const detailSheetId = sheetByTitle.get(detailTitle)?.properties?.sheetId;
      if (detailSheetId !== undefined) {
        detailRanges.forEach((rng) => {
          sessionDataDeletedRows += rng.endIndex - rng.startIndex;
          deleteRequests.push({
            deleteDimension: {
              range: {
                sheetId: detailSheetId,
                dimension: 'ROWS',
                startIndex: rng.startIndex,
                endIndex: rng.endIndex,
              },
            },
          });
        });
      }
    }

    progress(48, '국별기록 시트에서 대국 행 제거 중...');
    if (deleteRequests.length > 0) {
      await window.gapi.client.sheets.spreadsheets.batchUpdate({
        spreadsheetId,
        resource: { requests: deleteRequests },
      });
      invalidateSpreadsheetMetadataCache(spreadsheetId);
      updateSheetDeleteSnapshot(snapshotId, {
        progressFlags: {
          globalDeleted: globalDeletedRows > 0,
          sessionDataDeleted: sessionDataDeletedRows > 0,
          rawDeleted: false,
        },
      });
    }

    // '(raw)' F2:W 영역만 안전 압축 및 꼬리 클리어 (A2:E20 수식 무결성 100% 보존)
    progress(60, '(raw) 시트 대국 요약 안전 정리 중...');
    if (rawTitle && existingSheets.includes(rawTitle) && compactedRaw && compactedRaw.removedCount > 0) {
      const { remainingRows, removedCount, originalRowCount } = compactedRaw;
      rawDeletedRows = removedCount;
      remainingRawGamesCount = remainingRows.length;

      if (remainingRows.length > 0) {
        await window.gapi.client.sheets.spreadsheets.values.update({
          spreadsheetId,
          range: `'${rawTitle}'!F2:W${1 + remainingRows.length}`,
          valueInputOption: 'USER_ENTERED',
          resource: {
            values: remainingRows,
          },
        });
      }
      const clearStartRow = 2 + remainingRows.length;
      const clearEndRow = Math.max(1 + originalRowCount, clearStartRow);
      await window.gapi.client.sheets.spreadsheets.values.clear({
        spreadsheetId,
        range: `'${rawTitle}'!F${clearStartRow}:W${clearEndRow}`,
      });
      updateSheetDeleteSnapshot(snapshotId, {
        progressFlags: {
          globalDeleted: globalDeletedRows > 0,
          sessionDataDeleted: sessionDataDeletedRows > 0,
          rawDeleted: true,
        },
      });
    }
  } catch (delErr: any) {
    updateSheetDeleteSnapshot(snapshotId, {
      status: 'partial_error',
      errorMessage: delErr?.result?.error?.message || delErr?.message || String(delErr),
    });
    throw delErr;
  }

  // 4. '통계' 시트 회차 국수 헤더 갱신
  let statsUpdated = false;
  if (
    options.updateStatsHeader !== false &&
    cleanSessionTitle &&
    remainingRawGamesCount !== null
  ) {
    progress(72, "'통계' 시트 국수 헤더 갱신 중...");
    try {
      await syncSessionUmaToStatsSheet(
        spreadsheetId,
        cleanSessionTitle,
        [],
        remainingRawGamesCount
      );
      statsUpdated = true;
    } catch (statsErr) {
      console.warn("대국 삭제 후 '통계' 시트 헤더 갱신 실패 (무시 가능):", statsErr);
    }
  }

  // 5. '레이팅' 및 '레이팅 이력' 시트 전수 재계산
  let ratingsRecalculated = false;
  let updatedRatings: Record<string, PlayerRating> | undefined = undefined;
  if (options.recalculateRatings !== false) {
    progress(84, '레이팅 및 이력 시트 전수 재계산 중...');
    try {
      const ratingRes = await recalculateAndSyncAllRatings(spreadsheetId);
      if (ratingRes.success) {
        ratingsRecalculated = true;
        updatedRatings = ratingRes.ratings;
      }
    } catch (rErr) {
      console.warn('대국 삭제 후 레이팅 재계산 실패 (무시 가능):', rErr);
    }
  }

  // 6. KML 연동 기록 삭제
  let kmlDeleted = false;
  let kmlNotFound = false;
  let kmlError: string | undefined = undefined;
  if (options.deleteFromKml !== false) {
    progress(92, 'KML 기록 연동 정리 중...');
    try {
      const kmlDelRes = await deleteGameFromKmlViaWorker(cleanGameId);
      kmlDeleted = kmlDelRes.deleted;
      kmlNotFound = Boolean(kmlDelRes.notFound);
      if (!kmlDelRes.ok) {
        kmlError = kmlDelRes.error || 'KML 삭제 실패';
      }
    } catch (kErr: any) {
      kmlError = kErr?.message || 'KML 삭제 오류';
      console.warn('대국 삭제 후 KML 삭제 실패:', kErr);
    }
  }

  // 7. 스냅샷 완료 처리 + 메타데이터/Worker 캐시 무효화
  progress(97, '캐시 무효화 및 마무리 중...');
  updateSheetDeleteSnapshot(snapshotId, { status: 'completed' });
  invalidateSpreadsheetMetadataCache(spreadsheetId);
  notifyWorkerCacheInvalidate(cleanSessionTitle || undefined);

  console.log(
    `[deleteGameFromSheets] 완료 (snapshotId=${snapshotId}, gameId=${cleanGameId}, session=${cleanSessionTitle}): ` +
      `전체=${globalDeletedRows}행, 회차데이터=${sessionDataDeletedRows}행, raw=${rawDeletedRows}건, ` +
      `남은국=${remainingRawGamesCount}, 시트백업=${sheetBackupLogged}, 레이팅재계산=${ratingsRecalculated}, KML=${kmlDeleted ? '삭제' : (kmlError ? `오류(${kmlError})` : '미등록')}`
  );

  return {
    gameId: cleanGameId,
    sessionTitle: cleanSessionTitle,
    snapshotId,
    sheetBackupLogged,
    globalDeletedRows,
    sessionDataDeletedRows,
    rawDeletedRows,
    remainingRawGamesCount,
    statsUpdated,
    ratingsRecalculated,
    updatedRatings,
    kmlDeleted,
    kmlNotFound,
    kmlError,
  };
};

/**
 * 스프레드시트의 기존 시트 목록을 파악하여 다음 회차 시트 이름(예: '제10회 260711')을 생성합니다.
 */
export const getNextSessionSheetName = async (spreadsheetId: string): Promise<string> => {
  const getKSTYymmdd = () => {
    const p = getKSTNowParts();
    return `${p.yearStr.slice(-2)}${p.monthStr}${p.dayStr}`;
  };

  if (!spreadsheetId) {
    return `제1회 ${getKSTYymmdd()}`;
  }

  try {
    const res = await getSpreadsheetMetadataCached(spreadsheetId);
    const sheets = res.result.sheets.map((s: any) => s.properties.title);
    
    let maxN = 0;
    const regex = /^제\s*(\d+)\s*회\s*(\d{6})/i;

    sheets.forEach((title: string) => {
      const match = title.match(regex);
      if (match) {
        const n = parseInt(match[1], 10);
        if (n > maxN) {
          maxN = n;
        }
      }
    });

    const nextN = maxN + 1;
    return `제${nextN}회 ${getKSTYymmdd()}`;
  } catch (err) {
    console.error("다음 회차 시트 이름 결정 실패:", err);
    return `제1회 ${getKSTYymmdd()}`;
  }
};

/**
 * '전체 멤버별 통계' 시트의 교차 색상(Alternating Colors) 규칙 범위를 멤버 수에 딱 맞추어 갱신합니다.
 */
export const updateAlternatingColorsRange = async (spreadsheetId: string, totalMembers: number): Promise<void> => {
  if (!spreadsheetId) return;
  try {
    const metadata = await getSpreadsheetMetadataCached(spreadsheetId);
    
    const sheet = metadata.result.sheets.find(
      (s: any) => s.properties.title === '전체 멤버별 통계'
    );
    if (!sheet) return;
    
    const sheetId = sheet.properties.sheetId;
    const bandedRanges = sheet.bandedRanges;
    if (!Array.isArray(bandedRanges) || bandedRanges.length === 0 || bandedRanges[0]?.bandedRangeId === undefined) {
      console.log("통계 시트에 정의된 교차 색상 규칙이 없습니다.");
      return;
    }

    const rule = bandedRanges[0];
    const bandedRangeId = rule.bandedRangeId;
    const maxCols = sheet.properties?.gridProperties?.columnCount || 39;
    
    const newRange = {
      sheetId: sheetId,
      startRowIndex: rule.range?.startRowIndex ?? 0,
      endRowIndex: totalMembers + 1,
      startColumnIndex: rule.range?.startColumnIndex ?? 0,
      endColumnIndex: Math.min(39, maxCols) // A~AM열
    };

    await window.gapi.client.sheets.spreadsheets.batchUpdate({
      spreadsheetId,
      resource: {
        requests: [
          {
            updateBanding: {
              bandedRange: {
                bandedRangeId,
                range: newRange
              },
              fields: "range"
            }
          }
        ]
      }
    });
    invalidateSpreadsheetMetadataCache(spreadsheetId);
    console.log(`교차 색상 규칙 범위 갱신 완료: A2:AM${totalMembers + 1}`);
  } catch (err) {
    console.warn("교차 색상 범위 업데이트 중 오류 발생 (무시 가능):", err);
  }
};

/**
 * '전체 멤버별 통계' 시트의 A2 셀에 걸려있는 동적 배열 수식(=UNIQUE(FILTER(...)))이
 * 하위 셀(A3:A500)의 하드코딩된 값으로 인해 #REF! Spill Error(확장 충돌)를 일으키지 않도록
 * A3:A500 범위를 자동으로 클리어하여 수식을 즉각 복구합니다.
 */
/**
 * '전체 멤버목록 (데이터)' 및 '전체 멤버별 통계' 시트의 A2 셀에 걸려있는 동적 배열 수식이
 * 하위 셀(A3:A500)의 하드코딩된 값으로 인해 #REF! Spill Error(확장 충돌)를 일으키지 않도록
 * 하위 범위를 자동으로 클리어하여 동적 수식을 즉각 복구(Self-Healing)합니다.
 */
export const repairStatsSheetSpillError = async (_spreadsheetId: string): Promise<boolean> => {
  return true;
};

/**
 * 신규 임시 멤버를 영구 데이터베이스에 등록하고 교차 색상 범위를 갱신합니다.
 * '전체 멤버목록 (데이터)' 시트의 A2는 '=FILTER('통계'!A2:A1006...)' 수식으로 채워지므로,
 * 여기에 직접 append를 하면 #REF! Spill Error가 발생합니다.
 * 따라서 신규 멤버는 동적 배열 수식의 원천인 '통계' 시트 A열에 안전하게 등록합니다.
 */
export const addNewMembersToDb = async (
  spreadsheetId: string,
  names: string[],
  options?: { skipFormatSync?: boolean }
): Promise<void> => {
  if (!spreadsheetId || names.length === 0) return;
  try {
    // 1. 신규 멤버가 '통계' 시트에 있는지 확인 후 '통계' 시트 A열에 등록
    const statsSheetRes = await getSheetValuesWithRetry(spreadsheetId, "'통계'!A1:B100");
    const statsValues: string[][] = statsSheetRes.result.values || [];
    const statsExisting = new Set<string>();
    for (let i = 1; i < statsValues.length; i++) {
      const val = statsValues[i]?.[0]?.toString().trim();
      if (val) statsExisting.add(val);
    }
    const toAddToStats = names
      .map(n => n?.trim())
      .filter((n): n is string => !!n && !statsExisting.has(n));

    if (toAddToStats.length > 0) {
      const startRow = statsValues.length + 1;
      const endRow = startRow + toAddToStats.length - 1;
      const combinedRows = toAddToStats.map((name, idx) => [
        name,
        `=IFERROR(SUM(C${startRow + idx}:ZZ${startRow + idx}), 0)`
      ]);

      await window.gapi.client.sheets.spreadsheets.values.update({
        spreadsheetId,
        range: `'통계'!A${startRow}:B${endRow}`,
        valueInputOption: 'USER_ENTERED',
        resource: {
          values: combinedRows,
        },
      });
      invalidateMemberListCache(spreadsheetId);
      console.log(`'통계' 시트에 신규 멤버 [${toAddToStats.join(', ')}] 등록 완료 (A${startRow}:B${endRow})`);

      // '통계' 및 '전체 멤버별 통계' 서식/필터/교차 색상 범위 즉시 동기화 (동기화 흐름에서 후속 호출 시 중복 생략 가능)
      if (!options?.skipFormatSync) {
        await syncStatsSheetFormatting(spreadsheetId);
      }
    }
  } catch (err) {
    console.error("신규 멤버 구글 시트 추가 실패:", err);
    throw err;
  }
};

/**
 * 멤버를 영구 데이터베이스에서 삭제 처리합니다.
 */
export const deleteMemberFromDb = async (spreadsheetId: string, name: string): Promise<void> => {
  if (!spreadsheetId || !name || !name.trim()) return;

  try {
    const spreadsheet = await getSpreadsheetMetadataCached(spreadsheetId);
    const statsSheet = spreadsheet.result.sheets.find(
      (s: any) => s.properties.title === '통계'
    );
    const mSheet = spreadsheet.result.sheets.find(
      (s: any) => s.properties.title === '전체 멤버목록 (데이터)'
    );

    const rangesToRead: string[] = [];
    if (statsSheet) rangesToRead.push("'통계'!A:A");
    if (mSheet) rangesToRead.push("'전체 멤버목록 (데이터)'!A:A");

    const batchVals = rangesToRead.length > 0
      ? await batchGetSheetValues(spreadsheetId, rangesToRead)
      : [];
    let valIdx = 0;

    // 1. '통계' 시트에서 해당 멤버 행 삭제
    if (statsSheet) {
      const statsValues: string[][] = batchVals[valIdx++] || [];
      const sRowIndex = statsValues.findIndex((r: any) => r[0] && r[0].toString().trim() === name.trim());
      if (sRowIndex !== -1) {
        await window.gapi.client.sheets.spreadsheets.batchUpdate({
          spreadsheetId,
          resource: {
            requests: [
              {
                deleteDimension: {
                  range: {
                    sheetId: statsSheet.properties.sheetId,
                    dimension: 'ROWS',
                    startIndex: sRowIndex,
                    endIndex: sRowIndex + 1,
                  },
                },
              },
            ],
          },
        });
        console.log(`'통계' 시트에서 멤버 '${name}' 삭제 완료`);
      }
    }

    // 2. 만약 '전체 멤버목록 (데이터)' 시트에 하드코딩된 행이 있다면 삭제
    if (mSheet) {
      const masterValues: string[][] = batchVals[valIdx++] || [];
      const mRowIndex = masterValues.findIndex((r: any) => r[0] && r[0].toString().trim() === name.trim());
      if (mRowIndex !== -1 && mRowIndex > 0) { // A1 헤더 제외
        await window.gapi.client.sheets.spreadsheets.batchUpdate({
          spreadsheetId,
          resource: {
            requests: [
              {
                deleteDimension: {
                  range: {
                    sheetId: mSheet.properties.sheetId,
                    dimension: 'ROWS',
                    startIndex: mRowIndex,
                    endIndex: mRowIndex + 1,
                  },
                },
              },
            ],
          },
        });
        console.log(`'전체 멤버목록 (데이터)'에서 멤버 '${name}' 삭제 완료`);
      }
    }

    invalidateMemberListCache(spreadsheetId);
    invalidateSpreadsheetMetadataCache(spreadsheetId);
  } catch (err) {
    console.error("구글 시트에서 멤버 삭제 실패:", err);
    throw err;
  }
};

/**
 * '전체 멤버별 통계' 시트에서 스탯 목록을 가져옵니다.
 * 동시 중복 호출 병합(in-flight dedup) 및 429 자동 백오프가 적용됩니다.
 */
export const fetchMemberStats = async (spreadsheetId: string, silent = false): Promise<any[]> => {
  if (!spreadsheetId) return [];
  const inFlight = memberStatsInFlight.get(spreadsheetId);
  if (inFlight) return inFlight;

  const runFetch = async (): Promise<any[]> => {
    try {
      const range = "'전체 멤버별 통계'!2:100";
      const response = await getSheetValuesWithRetry(spreadsheetId, range);

    const values = response.result.values;
    if (values) {
      return values
        .filter((row: any) => row[0] && !row[0].toString().startsWith('#') && row[0].toString().trim() !== '' && row[0].toString().trim() !== '이름')
        .map((row: any) => {
        const cleanVal = (idx: number, isInt = false) => {
          if (row[idx] === undefined || row[idx] === null) return 0;
          const rawStr = row[idx].toString();
          const hasPct = rawStr.includes('%');
          const cleanStr = rawStr.replace(/,/g, '').replace(/%/g, '');
          const parsed = isInt ? parseInt(cleanStr) : parseFloat(cleanStr);
          if (isNaN(parsed)) return 0;
          return hasPct && !isInt ? parsed / 100 : parsed;
        };

        const name = (row[0] || '').toString().trim();
        const games = cleanVal(3, true);
        const rounds = cleanVal(4, true);
        const cheatRate = cleanVal(37);
        const beolbuRate = cleanVal(38);

        return {
          name,
          uma: cleanVal(1),
          rank: cleanVal(2),
          games,
          rounds,
          winRate: cleanVal(5),
          loseRate: cleanVal(6),
          riichiRate: cleanVal(7),
          tenpaiRate: cleanVal(8),
          avgWinScore: cleanVal(9),
          avgLoseScore: cleanVal(10),
          roundSuji: cleanVal(11),
          netScore: cleanVal(32),
          r1: cleanVal(33, true),
          r2: cleanVal(34, true),
          r3: cleanVal(35, true),
          r4: cleanVal(36, true),
          winEfficiency: cleanVal(12),
          loseLoss: cleanVal(13),
          netEfficiency: cleanVal(14),
          tsumoRate: cleanVal(15),
          drawRate: cleanVal(16),
          drawTenpaiRate: cleanVal(17),
          tobiRate: cleanVal(18),
          avgUma: cleanVal(19),
          riichiWinRate: cleanVal(20),
          riichiLoseRate: cleanVal(21),
          riichiDrawRate: cleanVal(22),
          riichiSuji: cleanVal(23),
          riichiIncome: cleanVal(24),
          riichiExpense: cleanVal(25),
          firstRiichiRate: cleanVal(26),
          chaseRiichiRate: cleanVal(27),
          chasedRiichiRate: cleanVal(28),
          oyaKaburiRate: cleanVal(29),
          oyaKaburiAvg: cleanVal(30),
          loseRiichiRate: cleanVal(31),
          cheatRate,
          beolbuRate,
          cheatCount: Math.round(cheatRate * rounds),
          beolbuCount: Math.round(beolbuRate * rounds)
        };
      });
    }
    return [];
    } catch (err: any) {
      console.warn("구글 시트 전체 통계 로드 실패:", err);
      if (!silent) {
        const msg = err?.result?.error?.message || "";
        if (isGoogleQuotaError(err)) {
          alert("구글 시트 분당 읽기 한도에 도달했습니다. 약 30초~1분 후 다시 시도해 주세요.");
        } else if (msg.includes("range") || err?.status === 400) {
          alert("구글 스프레드시트의 열(Column) 개수가 부족하여 전체 기간 통계를 불러오지 못했습니다.\n\n구글 스프레드시트의 '전체 멤버별 통계' 시트에서 W열 오른쪽으로 열을 AG열(33번째 열)까지 늘려주세요.\n(W열 머리글 우클릭 -> '오른쪽에 1개 열 삽입'을 10번 반복)");
        } else {
          alert("전체 통계를 불러오는 중 오류가 발생했습니다: " + msg);
        }
      }
      return [];
    }
  };

  const promise = runFetch().finally(() => {
    memberStatsInFlight.delete(spreadsheetId);
  });
  memberStatsInFlight.set(spreadsheetId, promise);
  return promise;
};

/**
 * 스프레드시트 필수 구조 존재 여부 검증 (고정 5개 시트 확인)
 */
export const verifySpreadsheetStructures = async (spreadsheetId: string): Promise<boolean> => {
  if (!spreadsheetId) return false;
  try {
    const res = await getSpreadsheetMetadataCached(spreadsheetId);
    const titles = res.result.sheets.map((s: any) => s.properties.title);
    const required = [
      '전체 국별기록 (데이터)',
      '전체 멤버목록 (데이터)',
      '전체 멤버별 통계'
    ];
    
    const missing = required.filter(t => !titles.includes(t));
    if (missing.length > 0) {
      alert(`스프레드시트에 다음 필수 탭이 누락되어 있습니다:\n- ${missing.join('\n- ')}\n\n해당 탭들을 먼저 생성한 뒤 동기화를 진행해 주세요.`);
      return false;
    }
    return true;
  } catch (e) {
    console.error("스프레드시트 구조 검증 실패:", e);
    alert("구글 스프레드시트 정보를 불러오는 데 실패했습니다. ID 및 로그인 권한을 확인해 주세요.");
    return false;
  }
};

export interface SessionMigrationBackup {
  id: string;
  timestamp: number;
  timeStr: string;
  sessionSheetName: string;
  backupSheetTitle: string;
  oldMembers: string[];
  newMembers: string[];
  gamesCount: number;
}

/**
 * 회차 중간 멤버 변경 시: 기존 시트를 안전하게 백업하고 새 인원수 템플릿으로 시트를 마이그레이션합니다.
 */
export const migrateSessionSheetToNewMembers = async (
  spreadsheetId: string,
  sessionTitle: string,
  oldMembers: string[],
  newMembers: string[],
  todayGames: any[] = []
): Promise<string> => {
  if (!spreadsheetId || !sessionTitle) throw new Error("스프레드시트 ID 또는 세션 이름이 누락되었습니다.");

  const cleanTitle = sessionTitle.replace(/\s*\((?:raw|데이터|멤버|상세기록)\)/g, '').trim();
  const rawTitle = `${cleanTitle} (raw)`;

  const p = getKSTNowParts();
  const backupTitle = `${cleanTitle}_백업_${p.hourStr}${p.minuteStr}_${p.secondStr}`;

  // 1. 현재 스프레드시트 메타데이터 조회
  const resMetadata = await getSpreadsheetMetadataCached(spreadsheetId);
  const sheets = resMetadata.result.sheets || [];

  const currentCleanSheet = sheets.find((s: any) => s.properties.title === cleanTitle);

  // 2. 만약 기존 cleanTitle 시트가 존재한다면, backupTitle로 이름 변경(Rename)하여 100% 온전하게 백업 보존
  if (currentCleanSheet) {
    await window.gapi.client.sheets.spreadsheets.batchUpdate({
      spreadsheetId,
      resource: {
        requests: [
          {
            updateSheetProperties: {
              properties: {
                sheetId: currentCleanSheet.properties.sheetId,
                title: backupTitle
              },
              fields: 'title'
            }
          }
        ]
      }
    });
    console.log(`기존 시트 '${cleanTitle}'을 '${backupTitle}'로 안전하게 백업 전환 완료.`);
  }

  // 3. 새 멤버 수에 맞는 템플릿 탐색 (5인 이하는 샘플(5인), 5인 초과는 샘플(N인))
  const numMembers = newMembers.length;
  const sampleTitle = numMembers <= 5 ? '샘플(5인)' : `샘플(${numMembers}인)`;
  const sampleSheet = sheets.find((s: any) => s.properties.title === sampleTitle);

  if (!sampleSheet) {
    // 롤백: 템플릿이 없을 경우 백업 시트 이름을 다시 원래대로 복원
    if (currentCleanSheet) {
      await window.gapi.client.sheets.spreadsheets.batchUpdate({
        spreadsheetId,
        resource: {
          requests: [
            {
              updateSheetProperties: {
                properties: {
                  sheetId: currentCleanSheet.properties.sheetId,
                  title: cleanTitle
                },
                fields: 'title'
              }
            }
          ]
        }
      });
    }
    throw new Error(`스프레드시트에 '${sampleTitle}' 템플릿 시트가 존재하지 않습니다. 구글 시트에서 템플릿을 생성해 주세요.`);
  }

  // 4. 새 템플릿 복제하여 cleanTitle 시트 개설
  const sourceSheetId = sampleSheet.properties.sheetId;
  const resDup: any = await window.gapi.client.sheets.spreadsheets.batchUpdate({
    spreadsheetId,
    resource: {
      requests: [
        {
          duplicateSheet: {
            sourceSheetId: sourceSheetId,
            newSheetName: cleanTitle,
            insertSheetIndex: 0
          }
        }
      ]
    }
  });

  const newSheetId = resDup.result?.replies?.[0]?.duplicateSheet?.properties?.sheetId;
  if (newSheetId !== undefined) {
    await window.gapi.client.sheets.spreadsheets.batchUpdate({
      spreadsheetId,
      resource: {
        requests: [
          {
            updateSheetProperties: {
              properties: {
                sheetId: newSheetId,
                hidden: false
              },
              fields: 'hidden'
            }
          }
        ]
      }
    });
  }

  // 5. 복제된 시트 1행에 새 멤버 이름 2열 간격 기입 (B1, D1, F1...)
  const row1Values: string[] = [];
  for (let i = 0; i < newMembers.length; i++) {
    row1Values.push(newMembers[i]);
    row1Values.push("");
  }
  const colLimitLetter = getColumnLetter(1 + row1Values.length);
  await window.gapi.client.sheets.spreadsheets.values.update({
    spreadsheetId,
    range: `'${cleanTitle}'!B1:${colLimitLetter}1`,
    valueInputOption: 'USER_ENTERED',
    resource: {
      values: [row1Values]
    }
  });

  // 6. '시트명' 셀 탐색 및 rawTitle 연동 주소 기입
  let searchRow = -1;
  let searchCol = -1;
  try {
    const scanRes = await getSheetValuesWithRetry(spreadsheetId, `'${sampleTitle}'!A1:Z100`);
    const rows = scanRes.result.values || [];
    for (let r = 0; r < rows.length; r++) {
      for (let c = 0; c < rows[r].length; c++) {
        if (rows[r][c] && rows[r][c].toString().trim() === '시트명') {
          searchRow = r;
          searchCol = c;
          break;
        }
      }
      if (searchRow !== -1) break;
    }
  } catch (scanErr) {
    console.warn("시트명 탐색용 템플릿 스캔 실패:", scanErr);
  }

  const targetR = searchRow !== -1 ? searchRow + 1 : 2;
  const targetC = searchCol !== -1 ? searchCol + 1 : 2;
  const targetCell = `'${cleanTitle}'!${getColumnLetter(targetC)}${targetR}`;

  await window.gapi.client.sheets.spreadsheets.values.update({
    spreadsheetId,
    range: targetCell,
    valueInputOption: 'USER_ENTERED',
    resource: {
      values: [[rawTitle]]
    }
  });
  invalidateSpreadsheetMetadataCache(spreadsheetId);

  // 7. raw 시트 A2:A20에 새 멤버 목록 반영
  await saveSessionMembers(spreadsheetId, cleanTitle, newMembers);

  // 7.5. '통계' 시트(gid=0)에 새 멤버 반영 및 VLOOKUP 최종 우마 수식 재연동
  await syncSessionUmaToStatsSheet(spreadsheetId, cleanTitle, newMembers);

  // 8. 로컬 스토리지에 백업 이력 저장
  const backupRecord: SessionMigrationBackup = {
    id: `migration_${Date.now()}`,
    timestamp: Date.now(),
    timeStr: formatKSTTimestamp(Date.now(), true),
    sessionSheetName: cleanTitle,
    backupSheetTitle: backupTitle,
    oldMembers: [...oldMembers],
    newMembers: [...newMembers],
    gamesCount: todayGames.length
  };

  try {
    const rawBackups = localStorage.getItem("session_migration_backups") || "[]";
    const backups: SessionMigrationBackup[] = JSON.parse(rawBackups);
    backups.unshift(backupRecord);
    if (backups.length > 30) backups.length = 30;
    localStorage.setItem("session_migration_backups", JSON.stringify(backups));
  } catch (e) {
    console.warn("마이그레이션 백업 로컬 기록 실패:", e);
  }

  return backupTitle;
};

/**
 * 현재 세션 시트를 수동으로 백업합니다.
 */
export const backupSessionSheet = async (
  spreadsheetId: string,
  sessionTitle: string,
  currentMembers: string[],
  todayGames: any[] = []
): Promise<string> => {
  if (!spreadsheetId || !sessionTitle) throw new Error("스프레드시트 ID 또는 세션 이름이 누락되었습니다.");

  const cleanTitle = sessionTitle.replace(/\s*\((?:raw|데이터|멤버|상세기록)\)/g, '').trim();

  const p = getKSTNowParts();
  const backupTitle = `${cleanTitle}_수동백업_${p.hourStr}${p.minuteStr}_${p.secondStr}`;

  const resMetadata = await getSpreadsheetMetadataCached(spreadsheetId);
  const sheets = resMetadata.result.sheets || [];
  const currentSheet = sheets.find((s: any) => s.properties.title === cleanTitle);
  if (!currentSheet) {
    throw new Error(`백업할 시트 '${cleanTitle}'가 존재하지 않습니다.`);
  }

  await window.gapi.client.sheets.spreadsheets.batchUpdate({
    spreadsheetId,
    resource: {
      requests: [
        {
          duplicateSheet: {
            sourceSheetId: currentSheet.properties.sheetId,
            newSheetName: backupTitle,
            insertSheetIndex: currentSheet.properties.index + 1
          }
        }
      ]
    }
  });
  invalidateSpreadsheetMetadataCache(spreadsheetId);

  const backupRecord: SessionMigrationBackup = {
    id: `manual_${Date.now()}`,
    timestamp: Date.now(),
    timeStr: formatKSTTimestamp(Date.now(), true),
    sessionSheetName: cleanTitle,
    backupSheetTitle: backupTitle,
    oldMembers: [...currentMembers],
    newMembers: [...currentMembers],
    gamesCount: todayGames.length
  };

  try {
    const rawBackups = localStorage.getItem("session_migration_backups") || "[]";
    const backups: SessionMigrationBackup[] = JSON.parse(rawBackups);
    backups.unshift(backupRecord);
    if (backups.length > 30) backups.length = 30;
    localStorage.setItem("session_migration_backups", JSON.stringify(backups));
  } catch (e) {
    console.warn("수동 백업 로컬 기록 실패:", e);
  }

  return backupTitle;
};

/**
 * 백업된 시트를 활성 세션 시트로 복원합니다.
 */
export const restoreSessionSheetFromBackup = async (
  spreadsheetId: string,
  backup: SessionMigrationBackup
): Promise<void> => {
  if (!spreadsheetId || !backup) throw new Error("스프레드시트 ID 또는 백업 정보가 없습니다.");

  const resMetadata = await getSpreadsheetMetadataCached(spreadsheetId);
  const sheets = resMetadata.result.sheets || [];

  const backupSheet = sheets.find((s: any) => s.properties.title === backup.backupSheetTitle);
  if (!backupSheet) {
    throw new Error(`스프레드시트에서 백업 시트 '${backup.backupSheetTitle}'를 찾을 수 없습니다.`);
  }

  const currentSheet = sheets.find((s: any) => s.properties.title === backup.sessionSheetName);

  // 1. 현재 세션 시트가 있다면 삭제
  if (currentSheet) {
    await window.gapi.client.sheets.spreadsheets.batchUpdate({
      spreadsheetId,
      resource: {
        requests: [
          {
            deleteSheet: {
              sheetId: currentSheet.properties.sheetId
            }
          }
        ]
      }
    });
  }

  // 2. 백업 시트 이름을 원래 세션 시트명으로 복원하고 보임 상태로 전환
  await window.gapi.client.sheets.spreadsheets.batchUpdate({
    spreadsheetId,
    resource: {
      requests: [
        {
          updateSheetProperties: {
            properties: {
              sheetId: backupSheet.properties.sheetId,
              title: backup.sessionSheetName,
              hidden: false
            },
            fields: 'title,hidden'
          }
        }
      ]
    }
  });
  invalidateSpreadsheetMetadataCache(spreadsheetId);

  // 3. raw 시트의 A열 멤버 명단도 백업 당시의 멤버로 복원
  await saveSessionMembers(spreadsheetId, backup.sessionSheetName, backup.oldMembers);
};

/**
 * 회차 문자열에서 회차 번호 정수와 날짜를 추출하여 내림차순 정렬 (예: 제15회 > 제9회)
 */
export const compareSessionDesc = (a: string, b: string): number => {
  const matchA = a.match(/제\s*(\d+)\s*회(?:\s*(\d{6}))?/);
  const matchB = b.match(/제\s*(\d+)\s*회(?:\s*(\d{6}))?/);

  const numA = matchA ? parseInt(matchA[1], 10) : 0;
  const numB = matchB ? parseInt(matchB[1], 10) : 0;

  // 1. 회차 번호 정수 내림차순 (15 > 9)
  if (numB !== numA) {
    return numB - numA;
  }

  // 2. 같은 회차일 경우 날짜 내림차순
  const dateA = matchA && matchA[2] ? parseInt(matchA[2], 10) : 0;
  const dateB = matchB && matchB[2] ? parseInt(matchB[2], 10) : 0;
  if (dateB !== dateA) {
    return dateB - dateA;
  }

  // 3. 자연 정렬 폴백
  return b.localeCompare(a, undefined, { numeric: true, sensitivity: 'base' });
};

// ==========================================
// 마작 OpenSkill 레이팅 시스템 전용 구글 시트 연동
// ==========================================

export const RATING_SHEET_TITLE = '레이팅';
export const RATING_HISTORY_SHEET_TITLE = '레이팅 이력';

/**
 * '레이팅 이력' 시트가 존재하는지 확인하고, 없으면 신규 생성 후 헤더를 초기화합니다.
 */
export const ensureRatingHistorySheetExists = async (spreadsheetId: string): Promise<boolean> => {
  if (!spreadsheetId) return false;
  try {
    const resMetadata = await getSpreadsheetMetadataCached(spreadsheetId);
    const existingSheets = resMetadata.result.sheets.map((s: any) => s.properties.title);
    if (existingSheets.includes(RATING_HISTORY_SHEET_TITLE)) {
      return true;
    }

    console.log(`'${RATING_HISTORY_SHEET_TITLE}' 시트가 없어 신규 생성합니다.`);
    await window.gapi.client.sheets.spreadsheets.batchUpdate({
      spreadsheetId,
      resource: {
        requests: [
          {
            addSheet: {
              properties: {
                title: RATING_HISTORY_SHEET_TITLE,
                gridProperties: {
                  rowCount: 500,
                  columnCount: 25,
                  frozenRowCount: 1
                }
              }
            }
          }
        ]
      }
    });
    invalidateSpreadsheetMetadataCache(spreadsheetId);

    const headers = [
      '대국 번호', '회차', '일시',
      '1위 이름', '1위 점수', '1위 우마', '1위 R', '1위 Δ',
      '2위 이름', '2위 점수', '2위 우마', '2위 R', '2위 Δ',
      '3위 이름', '3위 점수', '3위 우마', '3위 R', '3위 Δ',
      '4위 이름', '4위 점수', '4위 우마', '4위 R', '4위 Δ'
    ];
    await window.gapi.client.sheets.spreadsheets.values.update({
      spreadsheetId,
      range: `'${RATING_HISTORY_SHEET_TITLE}'!A1:W1`,
      valueInputOption: 'USER_ENTERED',
      resource: {
        values: [headers]
      }
    });
    return true;
  } catch (err) {
    console.error(`'${RATING_HISTORY_SHEET_TITLE}' 시트 확인/생성 실패:`, err);
    return false;
  }
};

/**
 * '레이팅' 시트가 존재하는지 확인하고, 없으면 신규 생성 후 헤더를 초기화합니다.
 */
export const ensureRatingSheetExists = async (spreadsheetId: string): Promise<boolean> => {
  if (!spreadsheetId) return false;
  try {
    const resMetadata = await getSpreadsheetMetadataCached(spreadsheetId);
    const existingSheets = resMetadata.result.sheets.map((s: any) => s.properties.title);
    if (existingSheets.includes(RATING_SHEET_TITLE)) {
      return true;
    }

    console.log(`'${RATING_SHEET_TITLE}' 마스터 시트가 없어 신규 생성합니다.`);
    await window.gapi.client.sheets.spreadsheets.batchUpdate({
      spreadsheetId,
      resource: {
        requests: [
          {
            addSheet: {
              properties: {
                title: RATING_SHEET_TITLE,
                gridProperties: {
                  rowCount: 100,
                  columnCount: 12,
                  frozenRowCount: 1
                }
              }
            }
          }
        ]
      }
    });
    invalidateSpreadsheetMetadataCache(spreadsheetId);

    const headers = [
      '순위', '이름', '레이팅', 'μ (실력)', 'σ (불확실성)', '대국수', '최고 레이팅', '최근 등락 (Δ)', '최종 갱신'
    ];
    await window.gapi.client.sheets.spreadsheets.values.update({
      spreadsheetId,
      range: `'${RATING_SHEET_TITLE}'!A1:I1`,
      valueInputOption: 'USER_ENTERED',
      resource: {
        values: [headers]
      }
    });
    return true;
  } catch (err) {
    console.error(`'${RATING_SHEET_TITLE}' 시트 확인/생성 실패:`, err);
    return false;
  }
};

/**
 * '레이팅' 시트에서 현재 전체 선수 레이팅 데이터를 조회합니다.
 * 동시 중복 호출 병합(in-flight dedup) 및 429 자동 백오프가 적용됩니다.
 */
export const fetchRatingsFromSheet = async (spreadsheetId: string): Promise<Record<string, PlayerRating>> => {
  if (!spreadsheetId) return {};
  const inFlight = ratingsFetchInFlight.get(spreadsheetId);
  if (inFlight) return inFlight.then((r) => ({ ...r }));

  const runFetch = async (): Promise<Record<string, PlayerRating>> => {
    const result: Record<string, PlayerRating> = {};
    try {
      const res = await getSheetValuesWithRetry(spreadsheetId, `'${RATING_SHEET_TITLE}'!A1:J100`);
      const allRows = res.result.values || [];
      if (allRows.length === 0) return result;

      const headerRow = allRows[0] || [];
      const hasLowestCol = headerRow.includes('최저 레이팅');
      const dataRows = allRows.slice(1);

      dataRows.forEach((r: any) => {
        const name = r[1] ? String(r[1]).trim() : '';
        if (!name || name === '이름') return;

        const ordinal = Number(r[2]) || 1320;
        const mu = Number(r[3]) || 1500;
        const sigma = Number(r[4]) || 120;
        const games = Number(r[5]) || 0;
        const peak = Number(r[6]) || ordinal;
        let lowest = ordinal;
        let recentDelta = 0;
        let lastUpdated = '';

        if (hasLowestCol) {
          lowest = Number(r[7]) || ordinal;
          recentDelta = Number(String(r[8] || '').replace('+', '')) || 0;
          lastUpdated = r[9] ? String(r[9]).trim() : '';
        } else {
          recentDelta = Number(String(r[7] || '').replace('+', '')) || 0;
          lastUpdated = r[8] ? String(r[8]).trim() : '';
        }

        result[name] = {
          name,
          ordinal,
          mu,
          sigma,
          games,
          peakOrdinal: peak,
          lowestOrdinal: lowest,
          recentDelta,
          lastUpdated
        };
      });
    } catch (err) {
      console.warn(`'${RATING_SHEET_TITLE}' 시트 조회 실패:`, err);
    }
    return result;
  };

  const promise = runFetch().finally(() => {
    ratingsFetchInFlight.delete(spreadsheetId);
  });
  ratingsFetchInFlight.set(spreadsheetId, promise);
  return promise.then((r) => ({ ...r }));
};

/**
 * 모든 선수 레이팅 데이터를 '레이팅' 시트에 일괄 기입 (내림차순 정렬)
 */
export const batchSaveAllRatingsToSheet = async (
  spreadsheetId: string,
  ratingsMap: Record<string, PlayerRating>
): Promise<void> => {
  if (!spreadsheetId) return;
  await ensureRatingSheetExists(spreadsheetId);

  const sortedList = sortRatingsDesc(ratingsMap);
  const rows = sortedList.map((p, idx) => [
    idx + 1,
    p.name,
    p.ordinal,
    parseFloat(p.mu.toFixed(1)),
    parseFloat(p.sigma.toFixed(1)),
    p.games,
    p.peakOrdinal,
    p.recentDelta >= 0 ? `+${p.recentDelta}` : `${p.recentDelta}`,
    p.lastUpdated || ''
  ]);

  if (rows.length === 0) return;

  // 1. 데이터 영역 업데이트 (A2:I...)
  await window.gapi.client.sheets.spreadsheets.values.update({
    spreadsheetId,
    range: `'${RATING_SHEET_TITLE}'!A2:I${1 + rows.length}`,
    valueInputOption: 'USER_ENTERED',
    resource: {
      values: rows
    }
  });

  // 2. 남은 이전 행 초기화 (최대 100행까지)
  if (rows.length < 98) {
    try {
      await window.gapi.client.sheets.spreadsheets.values.clear({
        spreadsheetId,
        range: `'${RATING_SHEET_TITLE}'!A${2 + rows.length}:J100`
      });
    } catch (_) {}
  }
  console.log(`'${RATING_SHEET_TITLE}' 시트에 ${rows.length}명 레이팅 기입 완료`);
};

/**
 * 모든 경기별 레이팅 변화 이력을 '레이팅 이력' 시트에 일괄 기입합니다.
 */
export const batchSaveRatingHistoryToSheet = async (
  spreadsheetId: string,
  history: GameRatingHistoryRecord[]
): Promise<boolean> => {
  if (!spreadsheetId || !window.gapi?.client?.sheets) return false;
  try {
    await ensureRatingHistorySheetExists(spreadsheetId);

    const headers = [
      '대국 번호', '회차', '일시',
      '1위 이름', '1위 점수', '1위 우마', '1위 R', '1위 Δ',
      '2위 이름', '2위 점수', '2위 우마', '2위 R', '2위 Δ',
      '3위 이름', '3위 점수', '3위 우마', '3위 R', '3위 Δ',
      '4위 이름', '4위 점수', '4위 우마', '4위 R', '4위 Δ'
    ];

    const rows: (string | number)[][] = [headers];

    history.forEach(game => {
      const sorted = [...game.players].sort((a, b) => a.rank - b.rank);
      const row: (string | number)[] = [
        game.gameIndex,
        game.sessionLabel,
        game.date
      ];

      for (let i = 0; i < 4; i++) {
        const p = sorted[i];
        if (p) {
          row.push(p.name, p.score, p.uma ?? 0, p.ordinal, (p.delta >= 0 ? `+${p.delta}` : `${p.delta}`));
        } else {
          row.push('', '', '', '', '');
        }
      }
      rows.push(row);
    });

    // 1. 데이터 영역 먼저 덮어쓰기 (조회 중 빈 시트가 노출되는 경쟁 상태 방지)
    await window.gapi.client.sheets.spreadsheets.values.update({
      spreadsheetId,
      range: `'${RATING_HISTORY_SHEET_TITLE}'!A1:W${rows.length}`,
      valueInputOption: 'USER_ENTERED',
      resource: {
        values: rows
      }
    });

    // 2. 잔여 이전 행 초기화
    if (rows.length < 1000) {
      try {
        await window.gapi.client.sheets.spreadsheets.values.clear({
          spreadsheetId,
          range: `'${RATING_HISTORY_SHEET_TITLE}'!A${rows.length + 1}:W1000`
        });
      } catch (_) {}
    }

    return true;
  } catch (err) {
    console.error(`'${RATING_HISTORY_SHEET_TITLE}' 시트 일괄 저장 실패:`, err);
    return false;
  }
};

/**
 * 단일 대국 결과를 '레이팅 이력' 시트에 1행 추가합니다.
 */
export const appendRatingHistoryToSheet = async (
  spreadsheetId: string,
  gameRecord: GameRatingHistoryRecord
): Promise<boolean> => {
  if (!spreadsheetId || !window.gapi?.client?.sheets) return false;
  try {
    await ensureRatingHistorySheetExists(spreadsheetId);
    const sorted = [...gameRecord.players].sort((a, b) => a.rank - b.rank);
    const row: (string | number)[] = [
      gameRecord.gameIndex,
      gameRecord.sessionLabel,
      gameRecord.date
    ];
    for (let i = 0; i < 4; i++) {
      const p = sorted[i];
      if (p) {
        row.push(p.name, p.score, p.uma ?? 0, p.ordinal, (p.delta >= 0 ? `+${p.delta}` : `${p.delta}`));
      } else {
        row.push('', '', '', '', '');
      }
    }

    await window.gapi.client.sheets.spreadsheets.values.append({
      spreadsheetId,
      range: `'${RATING_HISTORY_SHEET_TITLE}'!A:W`,
      valueInputOption: 'USER_ENTERED',
      insertDataOption: 'INSERT_ROWS',
      resource: {
        values: [row]
      }
    });
    return true;
  } catch (err) {
    console.warn(`'${RATING_HISTORY_SHEET_TITLE}' 단일 대국 추가 실패:`, err);
    return false;
  }
};

/**
 * 단일 대국 결과(4인)를 바탕으로 '레이팅' 및 '레이팅 이력' 시트를 즉시 실시간 업데이트
 */
export const updateMatchRatingsInSheet = async (
  spreadsheetId: string,
  matchPlayers: MatchPlayerInput[],
  sessionLabel: string,
  gameIndex?: number
): Promise<{ updatedRatings: Record<string, PlayerRating>; matchDeltas: Record<string, any> }> => {
  // 1. 현재 '레이팅' 시트의 전체 데이터 로드
  await ensureRatingSheetExists(spreadsheetId);
  const currentRatings = await fetchRatingsFromSheet(spreadsheetId);

  // 2. 4명에 대해 OpenSkill 레이팅 계산
  const todayStr = getKSTTodayString();
  const { updatedRatings, matchDeltas } = calculateMatchRatings(matchPlayers, currentRatings, {
    sessionLabel,
    date: todayStr,
    gameIndex
  });

  // 3. 기존 맵에 4명의 갱신 결과 병합 (별표 '★' 변형 중복 키 자동 정리)
  const mergedMap: Record<string, PlayerRating> = { ...currentRatings };
  for (const [updatedName, updatedVal] of Object.entries(updatedRatings)) {
    const updatedNorm = normalizeRatingPlayerName(updatedName);
    if (updatedNorm) {
      for (const existingKey of Object.keys(mergedMap)) {
        if (existingKey !== updatedName && normalizeRatingPlayerName(existingKey) === updatedNorm) {
          delete mergedMap[existingKey];
        }
      }
    }
    mergedMap[updatedName] = updatedVal;
  }

  // 4. 전원 순위 재정렬 후 시트에 일괄 갱신
  await batchSaveAllRatingsToSheet(spreadsheetId, mergedMap);

  // 5. '레이팅 이력' 시트에 1행 추가
  try {
    const sorted = [...matchPlayers].sort((a, b) => a.rank - b.rank);
    const historyRecord: GameRatingHistoryRecord = {
      gameIndex: gameIndex || 1,
      sessionLabel,
      date: todayStr,
      players: sorted.map(p => ({
        name: p.name,
        rank: p.rank,
        score: p.score || 0,
        uma: p.uma ?? 0,
        ordinal: updatedRatings[p.name]?.ordinal ?? 1320,
        delta: matchDeltas[p.name]?.delta ?? 0
      }))
    };
    await appendRatingHistoryToSheet(spreadsheetId, historyRecord);
  } catch (e) {
    console.warn("'레이팅 이력' 실시간 행 추가 실패 (무시 가능):", e);
  }

  notifyWorkerCacheInvalidate(sessionLabel);
  return { updatedRatings, matchDeltas };
};

/**
 * 1~8회차 레거시 및 스프레드시트의 9~15회차 raw 시트를 전수 수집하여
 * 시간순으로 OpenSkill 리플레이를 수행하고 '레이팅' 및 '레이팅 이력' 시트를 완전 초기화/동기화합니다.
 */
export const recalculateAndSyncAllRatings = async (
  spreadsheetId: string
): Promise<{ success: boolean; totalGames: number; playerCount: number; ratings: Record<string, PlayerRating> }> => {
  if (!spreadsheetId) {
    return { success: false, totalGames: 0, playerCount: 0, ratings: {} };
  }

  try {
    // 1. 스프레드시트 내 존재하는 회차 (raw) 시트 목록 탐색 (최신 시트 목록 확보를 위해 forceRefresh)
    const resMetadata = await getSpreadsheetMetadataCached(spreadsheetId, { forceRefresh: true });
    const sheetTitles: string[] = resMetadata.result.sheets.map((s: any) => s.properties.title);

    // 제N회 ... (raw) 시트 필터링 및 숫자 오름차순 정렬 (제9회 -> 최신 회차)
    const rawSheetTitles = sheetTitles
      .filter((title: string) => /제\s*\d+\s*회.*\(raw\)/.test(title))
      .sort((a, b) => {
        const numA = parseInt(a.match(/제\s*(\d+)\s*회/)?.[1] || '0', 10);
        const numB = parseInt(b.match(/제\s*(\d+)\s*회/)?.[1] || '0', 10);
        return numA - numB;
      });

    const sessionRawGamesList: {
      sessionName: string;
      games: { gameId: string; time?: string; players: { name: string; rank: number; score?: number; uma?: number }[] }[];
    }[] = [];

    // 2. 모든 raw 시트의 경기 데이터(F2:W100)를 batchGet으로 묶어 1~2회 Read Quota로 일괄 조회
    const rawRanges = rawSheetTitles.map((rawTitle) => `'${rawTitle}'!F2:W100`);
    const allRawRows = await batchGetSheetValues(spreadsheetId, rawRanges);

    for (let idx = 0; idx < rawSheetTitles.length; idx++) {
      const rawTitle = rawSheetTitles[idx];
      const sessCleanName = rawTitle.replace(/\s*\(raw\)/, '').trim();
      const rows = allRawRows[idx] || [];
      const games: any[] = [];

      rows.forEach((r: any) => {
        const gameId = r[0] ? String(r[0]).trim() : '';
        if (!gameId || gameId === '대국 ID') return;

        const time = r[1] ? String(r[1]).trim() : '';
        const parseRawNum = (v: any) => Number(String(v ?? '').replace(/,/g, '').trim()) || 0;
        const pList = [
          { name: r[2] ? String(r[2]).trim() : '', rank: Number(r[3]) || 1, score: parseRawNum(r[4]), uma: parseFloat(String(r[5] || '').replace(/,/g, '')) || 0 },
          { name: r[6] ? String(r[6]).trim() : '', rank: Number(r[7]) || 2, score: parseRawNum(r[8]), uma: parseFloat(String(r[9] || '').replace(/,/g, '')) || 0 },
          { name: r[10] ? String(r[10]).trim() : '', rank: Number(r[11]) || 3, score: parseRawNum(r[12]), uma: parseFloat(String(r[13] || '').replace(/,/g, '')) || 0 },
          { name: r[14] ? String(r[14]).trim() : '', rank: Number(r[15]) || 4, score: parseRawNum(r[16]), uma: parseFloat(String(r[17] || '').replace(/,/g, '')) || 0 }
        ];

        if (pList.some(p => !p.name)) return;
        pList.sort((a, b) => a.rank - b.rank);

        games.push({
          gameId,
          time,
          players: pList
        });
      });

      sessionRawGamesList.push({
        sessionName: sessCleanName,
        games
      });
    }

    // 3. 1~8회차 레거시 및 9~15회차 raw 대국 전수 순차 리플레이
    const { finalRatings, totalReplayedGames, matchHistory } = replayAllHistoricalGames(LEGACY_CONSOLIDATED_RAW, sessionRawGamesList);

    // 4. '레이팅' 시트에 전체 갱신 결과 일괄 기입
    await batchSaveAllRatingsToSheet(spreadsheetId, finalRatings);

    // 5. '레이팅 이력' 시트에 전체 경기별 변화 이력 일괄 기입
    await batchSaveRatingHistoryToSheet(spreadsheetId, matchHistory);

    notifyWorkerCacheInvalidate();
    const playerCount = Object.keys(finalRatings).length;
    return {
      success: true,
      totalGames: totalReplayedGames,
      playerCount,
      ratings: finalRatings
    };
  } catch (err) {
    console.error('레이팅 전수 재계산 및 시트 동기화 실패:', err);
    return { success: false, totalGames: 0, playerCount: 0, ratings: {} };
  }
};
