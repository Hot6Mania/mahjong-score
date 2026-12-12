<script setup lang="ts">
import Player from "@/components/Player.vue"
import Panel from "@/components/Panel.vue"
import Modal from "@/components/modals/Modal.vue"
import StatsDashboardView from "@/views/StatsDashboardView.vue"
import KnuNpmEventView from "@/views/KnuNpmEventView.vue"
import EventLiveMonitorView from "@/views/EventLiveMonitorView.vue"
import SeatEditPreviewView from "@/views/SeatEditPreviewView.vue"
import { reactive, onMounted, onUnmounted, watch, ref, computed } from "vue"
import { useRouter, useRoute } from "vue-router"
import { useI18n } from "vue-i18n"
import { getShortNames } from "@/utils/nameAbbreviation"
import { isKnuNpmEventMode, isKnuNpmLiveMonitorPath, isKnuNpmSandboxMode, KNU_NPM_EVENT_TITLE } from "@/utils/eventMode"
import { DEFAULT_ROUND_TIMER, EVENT_PLAYER_MAP, formatEventPlayerName, getMatchKey, type EventRoundTimer, type EventScoringConfig } from "@/data/knuNpm2026"
import {
  clearLiveTableState,
  fetchEventStateIfChanged,
  getSyncedNowMs,
  submitTableResult,
  subscribeEventStateUpdates,
  updateSandboxQuickTimer,
  upsertLiveTableState,
} from "@/services/knuNpmEventService"
import type { EventLocale } from "@/locales/knuNpmEvent"
import {
  computeRoundTimerDisplay,
  distributeLeftoverRiichi,
  normalizeRoundTimer,
  splitPointTenths,
  type CompactRoundRecords,
  type LiveTableState,
} from "@/utils/knuNpmScoring"
import { initGapi, initGis, initGisCodeClient, loginGoogle, loginGoogleWithCode, logoutGoogle, setGapiAccessToken, canUseGoogleRedirectFlow, shouldPreferGoogleRedirectFlow, hasPendingOAuthRedirectParams, startGoogleRedirectLogin, consumeGoogleRedirectCallback, fetchMemberList, fetchSessionMembers, saveSessionMembers, updateSessionMemberPoints, createSessionSheetIfNotExist, appendRoundRecords, appendSessionSummaryRecords, upsertSessionUmaHistory, deleteGameFromSheets, restoreDeletedGameSnapshotToSheets, getNextSessionSheetName, compareSessionDesc, addNewMembersToDb, deleteMemberFromDb, fetchMemberStats, verifySpreadsheetStructures, refreshAccessTokenViaWorker, migrateSessionSheetToNewMembers, backupSessionSheet, restoreSessionSheetFromBackup, syncSessionUmaToStatsSheet, syncStatsSheetFormatting, expandSessionSheetRowsIfNeeded, fetchRatingsFromSheet, updateMatchRatingsInSheet, recalculateAndSyncAllRatings, notifyWorkerCacheInvalidate, syncGamesToKmlViaWorker, isGoogleAuthError, isGoogleQuotaError, getSpreadsheetMetadataCached, batchGetSheetValues, getSheetValuesWithRetry, type SessionMigrationBackup, type KmlSyncGameInput } from "@/utils/googleSheets"
import {
  CURRENT_GAME_BACKUP_ID_KEY,
  ensureGameInPermanentBackup,
  generateAutoBackupId,
  getGameIdFromTimestamp,
  markAutoBackupAsRecorded,
  resolveNonCollidingTimestamp,
  upsertAutoGameBackup,
  type AutoBackupReason,
  type AutoGameBackupEntry,
  type SheetDeleteSnapshot,
} from "@/utils/localGameBackup"
import { calculateMatchRatings, normalizeRatingPlayerName, type PlayerRating, type MatchDeltaResult } from "@/utils/ratingEngine"
import { fetchPublicRatings } from "@/services/publicStatsService"
import type { GoogleInfo, Player as PlayerInterface, Option as OptionType, Records as RecordsType, PanelInfo as PanelInfoType } from "@/types/types.d"
import { secureShuffle, getSecureRandomInt } from "@/utils/random"

/**i18n 속성 가져오기*/
const { t, locale } = useI18n()

/**라우터 가져오기*/
const router = useRouter()
const route = useRoute()
const isEventMode = computed(() => isKnuNpmEventMode(route.path));
const isEventSandbox = computed(() => isKnuNpmSandboxMode(route.path));
const isEventLiveMonitor = computed(() => isKnuNpmLiveMonitorPath(route.path));
const isSeatEditPreview = computed(
  () => route.path === '/preview/seat-edit' || route.path === '/knu-npm-2026/preview/seat-edit'
);
const isEventCloudSaving = ref(false);
const eventLiveSyncStatus = ref<'idle' | 'syncing' | 'synced' | 'error'>('idle');
const eventLiveLastSyncedAt = ref<number>(0);
const eventLiveSyncDirty = ref(false);
let eventLiveRetryTimer: ReturnType<typeof setTimeout> | null = null;
let eventLiveRetryAttempt = 0;
const EVENT_LIVE_RETRY_DELAYS_MS = [3000, 8000, 15000, 30000, 45000];
const EVENT_ACTIVE_SESSION_KEY = 'knu_npm_2026_active_session_v1';

const resolveInitialEventLocale = (): EventLocale => {
  if (typeof window !== 'undefined') {
    const qLang = new URLSearchParams(window.location.search || '').get('lang');
    if (qLang === 'en' || qLang === 'ja' || qLang === 'ko') return qLang;
    const saved = localStorage.getItem('knu_npm_2026_lang');
    if (saved === 'en' || saved === 'ja' || saved === 'ko') return saved;
  }
  return 'en';
};

const eventLocale = ref<EventLocale>(resolveInitialEventLocale());
const isEventScorerVisible = ref(false);
const isEventSubmitting = ref(false);
const isEventSubmitted = ref(false);

interface ActiveEventMatch {
  round: number;
  table: number;
  key: string;
  seatPlayerIds: [number, number, number, number];
  sandbox: boolean;
  config: EventScoringConfig;
  priorPoints: [number, number, number, number];
}
const activeEventMatch = ref<ActiveEventMatch | null>(null);

const eventSeatChomboCounts = computed<[number, number, number, number]>(() => {
  const counts: [number, number, number, number] = [0, 0, 0, 0];
  if (!isEventMode.value || !Array.isArray(records.cheat)) return counts;
  for (let i = 1; i < records.cheat.length; i++) {
    const row = records.cheat[i];
    if (!Array.isArray(row)) continue;
    for (let s = 0; s < 4; s++) {
      if (row[s] === true) counts[s] += 1;
    }
  }
  return counts;
});

const eventSeatDisplayTotalPoints = computed<[number, number, number, number]>(() => {
  const m = activeEventMatch.value;
  if (!m) return [0, 0, 0, 0];
  const penUnit = Math.abs(m.config.chomboPenalty ?? 20);
  return [0, 1, 2, 3].map((idx) =>
    Number((Number(m.priorPoints[idx] || 0) - eventSeatChomboCounts.value[idx] * penUnit).toFixed(1))
  ) as [number, number, number, number];
});

const eventSeatChomboPenalties = computed<[number, number, number, number]>(() => {
  const m = activeEventMatch.value;
  const penUnit = Math.abs(m?.config.chomboPenalty ?? 20);
  return [0, 1, 2, 3].map((idx) => -(eventSeatChomboCounts.value[idx] * penUnit)) as [number, number, number, number];
});

const eventMatchLabel = computed(() => {
  const m = activeEventMatch.value;
  if (!m) return '';
  return m.sandbox ? `[TEST] R${m.round} · T${m.table}` : `R${m.round} · T${m.table}`;
});

// KNU-NPM 라운드 제한시간 동기화 상태 (기본 표기 ON, 기본 50+0국)
const showEventTimer = ref<boolean>(
  typeof window !== 'undefined' ? localStorage.getItem('knu_npm_2026_show_timer') !== 'false' : true
);
const activeEventTimer = ref<EventRoundTimer>({ ...DEFAULT_ROUND_TIMER });
const eventTimerStateUpdatedAt = ref<number>(0);
const eventTimerNowTick = ref<number>(Date.now());
const eventTimeUpAtHandCount = ref<number | null>(null);
const eventTimeUpTimerId = ref<number>(0);

const getCompletedNonChomboHandsCount = (): number => {
  if (!Array.isArray(records.status) || records.status.length <= 1) return 0;
  let cnt = 0;
  for (let i = 1; i < records.status.length; i++) {
    const st = records.status[i];
    if (st && st !== 'cheat' && st !== 'beolbu') cnt++;
  }
  return cnt;
};

const eventTimerComputed = computed(() => {
  void eventTimerNowTick.value;
  const m = activeEventMatch.value;
  if (!isEventMode.value || !m) return null;
  const tmr = normalizeRoundTimer(activeEventTimer.value);
  if (tmr.status === 'idle') return null;
  return computeRoundTimerDisplay(tmr, getSyncedNowMs(m.sandbox));
});

const eventTimerBadge = computed(() => {
  if (!showEventTimer.value) return null;
  const disp = eventTimerComputed.value;
  if (!disp) return null;
  const loc = eventLocale.value;
  const matchRound = activeEventMatch.value?.round;
  const ruleLabel = matchRound && disp.round !== matchRound ? `R${disp.round} · ${disp.ruleTag}` : disp.ruleTag;
  if (disp.isExpired) {
    const completed = getCompletedNonChomboHandsCount();
    const base = eventTimeUpAtHandCount.value ?? completed;
    const elapsedHands = Math.max(0, completed - base);
    if (disp.extraHands === 1 && elapsedHands === 0) {
      return {
        text: '⏰ 00:00',
        sub: loc === 'ja' ? 'あと1局 (50+1)' : loc === 'ko' ? '+1국 남음' : '+1 HAND',
        severity: 'expired' as const,
        paused: disp.status === 'paused',
      };
    }
    return {
      text: '⏰ 00:00',
      sub: loc === 'ja' ? '最終局' : loc === 'ko' ? '마지막 국' : 'FINAL HAND',
      severity: 'expired' as const,
      paused: disp.status === 'paused',
    };
  }
  return {
    text: `${disp.status === 'paused' ? '⏸' : '⏱'} ${disp.formatted}`,
    sub: ruleLabel,
    severity: disp.severity,
    paused: disp.status === 'paused',
  };
});

const isTimeUpFinishPromptOpen = ref(false);

const isEventTimeLimitExpiredNow = (): boolean => {
  if (!isEventMode.value || !activeEventMatch.value) return false;
  const tmr = normalizeRoundTimer(activeEventTimer.value);
  if (tmr.status !== 'running' || tmr.endsAt === null) {
    return false;
  }
  const nowMs = getSyncedNowMs(activeEventMatch.value.sandbox);
  if (nowMs < tmr.endsAt) return false;
  const completedNow = getCompletedNonChomboHandsCount();
  if (eventTimeUpAtHandCount.value === null) {
    eventTimeUpAtHandCount.value = Math.max(0, completedNow - 1);
    eventTimeUpTimerId.value = tmr.updatedAt;
  }
  return true;
};

const timeUpPromptInfo = computed(() => {
  const loc = eventLocale.value;
  const tmr = normalizeRoundTimer(activeEventTimer.value);
  const completed = getCompletedNonChomboHandsCount();
  const base = eventTimeUpAtHandCount.value ?? completed;
  const handsAfter = Math.max(0, completed - base);
  const is501StillExtra = tmr.extraHands === 1 && handsAfter < 2;

  if (loc === 'ja') {
    return {
      title: `⏰ 制限時間終了（${tmr.durationMinutes}+${tmr.extraHands}局）`,
      body: is501StillExtra
        ? '現在 +1局 ルール適用中です。「続行」で次の最終1局へ進むか、「対局終了」で結果画面へ移動できます。'
        : '制限時間終了後の局が完了しました。「対局終了」を押すと結果画面へ移動します（続行も可能）。',
      continueBtn: '▶ 続行する',
      finishBtn: '🏁 対局終了（結果へ）',
    };
  }
  if (loc === 'ko') {
    return {
      title: `⏰ 제한시간 종료 (${tmr.durationMinutes}+${tmr.extraHands}국)`,
      body: is501StillExtra
        ? '현재 +1국 규칙 적용 중입니다. 계속 진행하여 추가 1국을 플레이하거나, 지금 수동으로 경기를 종료할 수 있습니다.'
        : '시간 종료 후 국이 완료되었습니다. 경기를 종료하고 결과 기록창으로 이동할까요? (계속 진행 가능)',
      continueBtn: '▶ 계속 진행',
      finishBtn: '🏁 경기 종료 (결과창)',
    };
  }
  return {
    title: `⏰ Time Up (${tmr.durationMinutes}+${tmr.extraHands})`,
    body: is501StillExtra
      ? '+1 Hand rule is active. Continue to play the final extra hand, or finish the match manually now.'
      : 'A hand has finished after time expired. Finish the match now to open the Result Sheet, or continue playing.',
    continueBtn: '▶ Continue',
    finishBtn: '🏁 Finish Match',
  };
});

const finishEventMatchManually = () => {
  isTimeUpFinishPromptOpen.value = false;
  if (!isEventMode.value || !activeEventMatch.value) return;
  if (records.time.length > 0 && records.time[records.time.length - 1] === 'ㅤ') {
    records.time[records.time.length - 1] = '결과';
  }
  persistEventScorerSessionToLocal();
  syncEventLiveCheckpoint(false);
  showModal('result_sheet');
};

const handleFinishEventEarly = async () => {
  if (!isEventMode.value || !activeEventMatch.value) return;
  if (isGameFinished.value) {
    showModal('result_sheet');
    return;
  }
  const msg =
    eventLocale.value === 'ja'
      ? '現在の持ち点で対局を途中終了し、結果画面へ移動しますか？'
      : eventLocale.value === 'ko'
        ? '현재 점수로 경기를 조기 종료하고 결과 기록창으로 이동할까요?'
        : 'Finish this match early with the current scores and open the Result Sheet?';
  if (await showConfirm(msg)) {
    finishEventMatchManually();
  }
};

let eventTimerTickInterval: ReturnType<typeof setInterval> | null = null;
let eventTimerSyncTimeout: ReturnType<typeof setTimeout> | null = null;
let unsubscribeEventTimerBroadcast: (() => void) | null = null;
let isSyncingEventTimer = false;
let lastAnnouncedTimerStartId = 0;

const applyIncomingEventTimer = (rawTimer: EventRoundTimer | undefined, nextConfig?: EventScoringConfig) => {
  const prev = normalizeRoundTimer(activeEventTimer.value);
  const next = normalizeRoundTimer(rawTimer);
  activeEventTimer.value = next;
  eventTimerNowTick.value = Date.now();
  if (nextConfig && activeEventMatch.value) {
    activeEventMatch.value = { ...activeEventMatch.value, config: nextConfig };
  }
  if (
    isEventScorerVisible.value &&
    next.status === 'running' &&
    next.updatedAt > 0 &&
    next.updatedAt !== lastAnnouncedTimerStartId &&
    (prev.status !== 'running' || prev.updatedAt !== next.updatedAt)
  ) {
    lastAnnouncedTimerStartId = next.updatedAt;
    const tag = `${next.durationMinutes}+${next.extraHands}`;
    const msg =
      eventLocale.value === 'ja'
        ? `⏱ 第${next.round}回戦タイマー開始！（${tag}）`
        : eventLocale.value === 'ko'
          ? `⏱ R${next.round} 라운드 타이머 시작! (${tag})`
          : `⏱ R${next.round} round timer started! (${tag})`;
    triggerToast(msg);
  }
};

const getEventTimerPollDelayMs = (): number => {
  const st = normalizeRoundTimer(activeEventTimer.value).status;
  // 대기/일시정지 상태에서는 운영진 시작을 즉시(최대 2.5초 내) 포착, 진행 중에는 로컬 카운트다운이 돌므로 10초 간격으로 무료 티어 한도 절감
  return st === 'running' ? 10000 : 2500;
};

const clearEventTimerSyncSchedule = () => {
  if (eventTimerSyncTimeout) {
    clearTimeout(eventTimerSyncTimeout);
    eventTimerSyncTimeout = null;
  }
};

const scheduleNextEventTimerSync = () => {
  clearEventTimerSyncSchedule();
  if (!isEventMode.value || !isEventScorerVisible.value || !activeEventMatch.value) return;
  eventTimerSyncTimeout = setTimeout(async () => {
    await syncEventTimerFromServer();
    scheduleNextEventTimerSync();
  }, getEventTimerPollDelayMs());
};

const syncEventTimerFromServer = async () => {
  const m = activeEventMatch.value;
  if (!isEventMode.value || !isEventScorerVisible.value || !m) return;
  if (typeof document !== 'undefined' && document.hidden) return;
  if (isSyncingEventTimer) return;
  isSyncingEventTimer = true;
  try {
    const res = await fetchEventStateIfChanged(m.sandbox, eventTimerStateUpdatedAt.value);
    if (!res.unchanged) {
      eventTimerStateUpdatedAt.value = res.state.updatedAt;
      applyIncomingEventTimer(res.state.config.roundTimer, res.state.config);
    }
  } catch {} finally {
    isSyncingEventTimer = false;
  }
};

const handleEventScorerWakeSync = () => {
  if (typeof document !== 'undefined' && document.hidden) return;
  if (!isEventMode.value || !isEventScorerVisible.value || !activeEventMatch.value) return;
  syncEventTimerFromServer();
  if (!isEventSubmitted.value && (eventLiveSyncDirty.value || eventLiveLastSyncedAt.value === 0)) {
    syncEventLiveCheckpoint(false);
  }
};

const handleEventScorerOnlineSync = () => {
  if (!isEventMode.value || !activeEventMatch.value || isEventSubmitted.value) return;
  if (eventLiveSyncDirty.value || eventLiveSyncStatus.value === 'error' || eventLiveLastSyncedAt.value === 0) {
    syncEventLiveCheckpoint(false);
  }
};

const syncEventScorerUrlQuery = async (matchKey: string | null, fallbackRound = 1) => {
  if (!isEventMode.value) return;
  const nextQuery: Record<string, string> = {};
  for (const [k, v] of Object.entries(route.query)) {
    if (typeof v === 'string' && v) nextQuery[k] = v;
  }
  if (matchKey) {
    delete nextQuery.tab;
    delete nextQuery.round;
    delete nextQuery.player;
    nextQuery.view = 'scorer';
    nextQuery.match = matchKey;
  } else {
    delete nextQuery.view;
    delete nextQuery.match;
    if (!nextQuery.tab) nextQuery.tab = 'schedule';
    if (nextQuery.tab === 'schedule' && !nextQuery.round) {
      nextQuery.round = String(fallbackRound);
    }
  }
  await router.replace({ path: route.path, query: nextQuery }).catch(() => {});
};

watch(
  isEventMode,
  (evMode) => {
    if (unsubscribeEventTimerBroadcast) {
      unsubscribeEventTimerBroadcast();
      unsubscribeEventTimerBroadcast = null;
    }
    if (evMode) {
      unsubscribeEventTimerBroadcast = subscribeEventStateUpdates(({ state: incoming, sandbox }) => {
        if (Boolean(sandbox) !== Boolean(isEventSandbox.value)) return;
        eventTimerStateUpdatedAt.value = Math.max(eventTimerStateUpdatedAt.value, Number(incoming.updatedAt || 0));
        applyIncomingEventTimer(incoming.config?.roundTimer, incoming.config);
      });
    }
  },
  { immediate: true }
);

watch(
  () => [isEventMode.value, isEventScorerVisible.value, activeEventMatch.value?.key, activeEventMatch.value?.sandbox] as const,
  ([evMode, visible]) => {
    if (eventTimerTickInterval) {
      clearInterval(eventTimerTickInterval);
      eventTimerTickInterval = null;
    }
    clearEventTimerSyncSchedule();
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', handleEventScorerWakeSync);
    }
    if (typeof window !== 'undefined') {
      window.removeEventListener('focus', handleEventScorerWakeSync);
      window.removeEventListener('online', handleEventScorerOnlineSync);
    }
    if (evMode && visible && activeEventMatch.value) {
      eventTimerStateUpdatedAt.value = 0;
      eventTimerNowTick.value = Date.now();
      const initialTimer = normalizeRoundTimer(activeEventTimer.value);
      if (initialTimer.status === 'running' && initialTimer.updatedAt > 0) {
        lastAnnouncedTimerStartId = initialTimer.updatedAt;
      }
      syncEventTimerFromServer().finally(() => {
        scheduleNextEventTimerSync();
      });
      if (typeof document !== 'undefined') {
        document.addEventListener('visibilitychange', handleEventScorerWakeSync);
      }
      if (typeof window !== 'undefined') {
        window.addEventListener('focus', handleEventScorerWakeSync);
        window.addEventListener('online', handleEventScorerOnlineSync);
      }
      eventTimerTickInterval = setInterval(() => {
        eventTimerNowTick.value = Date.now();
        const disp = eventTimerComputed.value;
        if (!disp) {
          if (eventTimeUpAtHandCount.value !== null) {
            eventTimeUpAtHandCount.value = null;
            eventTimeUpTimerId.value = 0;
          }
          return;
        }
        if (!disp.isExpired) {
          if (eventTimeUpAtHandCount.value !== null) {
            eventTimeUpAtHandCount.value = null;
            eventTimeUpTimerId.value = 0;
            persistEventScorerSessionToLocal();
          }
          return;
        }
        if (
          disp.status === 'running' &&
          disp.isExpired &&
          !isGameFinished.value &&
          (eventTimeUpAtHandCount.value === null || eventTimeUpTimerId.value !== activeEventTimer.value.updatedAt)
        ) {
          eventTimeUpAtHandCount.value = getCompletedNonChomboHandsCount();
          eventTimeUpTimerId.value = activeEventTimer.value.updatedAt;
          persistEventScorerSessionToLocal();
          const msg =
            disp.extraHands === 1
              ? eventLocale.value === 'ja'
                ? '⏰ 制限時間終了！現在の局＋次の1局が最終局です（+1局）'
                : eventLocale.value === 'ko'
                  ? '⏰ 시간 종료! 현재 국 종료 후 +1국이 마지막 국입니다.'
                  : '⏰ Time up! +1 more hand after this hand (50+1).'
              : eventLocale.value === 'ja'
                ? '⏰ 制限時間終了！現在進行中の局が最終局です（+0局）'
                : eventLocale.value === 'ko'
                  ? '⏰ 시간 종료! 현재 진행 중인 국이 마지막 국입니다.'
                  : '⏰ Time up! This hand is the final hand (50+0).';
          triggerToast(msg);
        }
      }, 1000);
    }
  },
  { immediate: true }
);

watch(
  () => route.query.view,
  (v) => {
    if (isEventMode.value && isEventScorerVisible.value && v !== 'scorer') {
      isEventScorerVisible.value = false;
    }
  }
);

onUnmounted(() => {
  if (eventTimerTickInterval) clearInterval(eventTimerTickInterval);
  clearEventTimerSyncSchedule();
  if (eventLiveRetryTimer) {
    clearTimeout(eventLiveRetryTimer);
    eventLiveRetryTimer = null;
  }
  if (unsubscribeEventTimerBroadcast) unsubscribeEventTimerBroadcast();
  if (autoBackupPeriodicTimer) {
    clearInterval(autoBackupPeriodicTimer);
    autoBackupPeriodicTimer = null;
  }
  if (typeof document !== 'undefined') {
    document.removeEventListener('visibilitychange', handleEventScorerWakeSync);
    document.removeEventListener('visibilitychange', handleVisibilityAutoBackup);
  }
  if (typeof window !== 'undefined') {
    window.removeEventListener('focus', handleEventScorerWakeSync);
    window.removeEventListener('online', handleEventScorerOnlineSync);
    window.removeEventListener('pagehide', handlePageHideAutoBackup);
  }
});

const setEventLocale = (loc: EventLocale, syncUrl = true) => {
  eventLocale.value = loc;
  locale.value = loc;
  if (typeof document !== 'undefined') {
    document.documentElement.setAttribute('lang', loc);
  }
  try {
    localStorage.setItem('knu_npm_2026_lang', loc);
  } catch {}
  if (activeEventMatch.value) {
    activeEventMatch.value.seatPlayerIds.forEach((pid, idx) => {
      players[idx].name = formatEventPlayerName(EVENT_PLAYER_MAP[pid] ?? pid, loc, 'compact');
    });
  }
  if (syncUrl && isEventMode.value && route.query.lang !== loc) {
    router.replace({
      path: route.path,
      query: { ...route.query, lang: loc },
    }).catch(() => {});
  }
};

watch(
  () => route.query.lang,
  (qLang) => {
    if (!isEventMode.value) return;
    if ((qLang === 'en' || qLang === 'ja' || qLang === 'ko') && qLang !== eventLocale.value) {
      setEventLocale(qLang, false);
    }
  }
);

const isStatsRoute = computed(() => {
  if (isEventMode.value) return false;
  const path = route.path;
  const locPath = typeof window !== 'undefined' ? window.location.pathname : '';
  return (
    path === '/dashboard' || path.startsWith('/dashboard') || path === '/stats' || path.startsWith('/stats') ||
    locPath === '/dashboard' || locPath.startsWith('/dashboard') || locPath === '/stats' || locPath.startsWith('/stats')
  );
});

const shouldUseStatsBodyMode = computed(() => isStatsRoute.value || (isEventMode.value && !isEventScorerVisible.value));

watch([shouldUseStatsBodyMode, isEventMode], ([bodyStats, evMode]) => {
  if (typeof document !== 'undefined') {
    document.body.classList.toggle('stats-mode', !!bodyStats);
    if (evMode) {
      document.title = KNU_NPM_EVENT_TITLE;
    } else if (!bodyStats) {
      document.title = t('pageTitle');
    }
  }
}, { immediate: true });

// 원클릭 대국 기록 + 동기화 상태 관리
const isSyncingGame = ref(false)
const isGameSynced = ref(false)
const isProcessingOAuthRedirect = ref<boolean>(hasPendingOAuthRedirectParams())

/**data 정의*/
// 로컬 스토리지에 백업된 대국 데이터가 있는지 확인하고 복원
const savedPlayers = localStorage.getItem("mahjong_players");
let initialPlayers: PlayerInterface[] = [
  {seat: "Down",  name: "▼", wind: "東", rank: 0, realRank: 1,
    displayScore: 25000, effectScore: NaN, gapScore: NaN, deltaScore: 0,
    isRiichi: false, isWin: false, isLose: false, isTenpai: false, isNagashi: false, isCheat: false, beolbuCount: 0, shortName: ""},
  {seat: "Right", name: "▶", wind: "南", rank: 0, realRank: 1,
    displayScore: 25000, effectScore: NaN, gapScore: NaN, deltaScore: 0,
    isRiichi: false, isWin: false, isLose: false, isTenpai: false, isNagashi: false, isCheat: false, beolbuCount: 0, shortName: ""},
  {seat: "Up",    name: "▲", wind: "西", rank: 0, realRank: 1,
    displayScore: 25000, effectScore: NaN, gapScore: NaN, deltaScore: 0,
    isRiichi: false, isWin: false, isLose: false, isTenpai: false, isNagashi: false, isCheat: false, beolbuCount: 0, shortName: ""},
  {seat: "Left",  name: "◀", wind: "北", rank: 0, realRank: 1,
    displayScore: 25000, effectScore: NaN, gapScore: NaN, deltaScore: 0,
    isRiichi: false, isWin: false, isLose: false, isTenpai: false, isNagashi: false, isCheat: false, beolbuCount: 0, shortName: ""}
];
if (savedPlayers) {
  try {
    const parsed = JSON.parse(savedPlayers);
    if (Array.isArray(parsed) && parsed.length === 4) {
      initialPlayers = parsed.map(p => ({
        ...p,
        isCheat: Boolean(p.isCheat),
        beolbuCount: Number(p.beolbuCount || 0),
        effectScore: (p.effectScore === null || p.effectScore === undefined) ? NaN : Number(p.effectScore),
        gapScore: (p.gapScore === null || p.gapScore === undefined) ? NaN : Number(p.gapScore)
      }));
    }
  } catch (e) {
    console.error("Failed to parse saved players", e);
  }
}
const players = reactive<PlayerInterface[]>(initialPlayers);

// 오픈스킬 레이팅 캐시 및 관리 상태
const ratingsMap = ref<Record<string, PlayerRating>>({});
try {
  const rawRatings = localStorage.getItem("mahjong_ratings");
  if (rawRatings) {
    ratingsMap.value = JSON.parse(rawRatings);
  }
} catch (e) {}

// 직전 저장된 대국의 레이팅 변동 스냅샷 (결과창 표시 및 이중 계산 방지용)
const lastGameRatingDeltas = ref<Record<string, MatchDeltaResult> | null>(null);
try {
  const rawDeltas = localStorage.getItem("last_game_rating_deltas");
  if (rawDeltas) {
    lastGameRatingDeltas.value = JSON.parse(rawDeltas);
  }
} catch (e) {}

const findRatingEntry = (map: Record<string, PlayerRating>, name: string): PlayerRating | undefined => {
  if (!name) return undefined;
  if (map[name]) return map[name];
  const norm = normalizeRatingPlayerName(name);
  if (!norm) return undefined;
  if (map[norm]) return map[norm];
  for (const [k, val] of Object.entries(map)) {
    if (normalizeRatingPlayerName(k) === norm) return val;
  }
  return undefined;
};

// 플레이어 이름 변경 시 레이팅 실시간 동기화
watch(() => players.map(p => p.name), (names) => {
  names.forEach((name, idx) => {
    const found = findRatingEntry(ratingsMap.value, name);
    if (found) {
      players[idx].rating = found.ordinal;
    } else {
      delete players[idx].rating;
    }
  });
}, { immediate: true, deep: true });

const loadRatings = async () => {
  try {
    const raw = localStorage.getItem("mahjong_ratings");
    if (raw) {
      ratingsMap.value = JSON.parse(raw);
    }
  } catch (e) {}

  try {
    const publicRatings = await fetchPublicRatings(googleInfo.spreadsheetId || undefined);
    if (publicRatings && Object.keys(publicRatings).length > 0) {
      ratingsMap.value = publicRatings;
      localStorage.setItem("mahjong_ratings", JSON.stringify(publicRatings));
    }
  } catch (e) {
    console.warn("공개 레이팅 리플레이 로드 실패:", e);
  }

  if (googleInfo.isLoggedIn && googleInfo.spreadsheetId) {
    const migKey = `mahjong_rating_formula_v31_star_norm_${googleInfo.spreadsheetId}`;
    if (!localStorage.getItem(migKey)) {
      recalculateAndSyncAllRatings(googleInfo.spreadsheetId)
        .then((res) => {
          if (res && res.ratings && Object.keys(res.ratings).length > 0) {
            ratingsMap.value = res.ratings;
            localStorage.setItem("mahjong_ratings", JSON.stringify(res.ratings));
            localStorage.setItem(migKey, "true");
            players.forEach(p => {
              const found = findRatingEntry(res.ratings, p.name);
              if (found) {
                p.rating = found.ordinal;
              }
            });
          }
        })
        .catch((err) => {
          console.warn("백그라운드 별표 통합 레이팅 시트 자동 마이그레이션 실패:", err);
        });
    } else {
      try {
        const sheetRatings = await fetchRatingsFromSheet(googleInfo.spreadsheetId);
        if (sheetRatings && Object.keys(sheetRatings).length > 0) {
          ratingsMap.value = sheetRatings;
          localStorage.setItem("mahjong_ratings", JSON.stringify(sheetRatings));
        }
      } catch (e) {
        console.warn("구글 시트 레이팅 데이터 로드 실패:", e);
      }
    }
  }

  players.forEach(p => {
    const found = findRatingEntry(ratingsMap.value, p.name);
    if (found) {
      p.rating = found.ordinal;
    }
  });
};

const scoringState = reactive({ // 점수계산 요소
  whoWin: -1, // 현재 점수 입력하는 플레이어
  whoLose: -1, // 현재 방총 플레이어
  whoCheat: -1, // 현재 촌보 플레이어
  whoBeolbu: -1, // 현재 벌부 플레이어
  isFao: false, // 책임지불 유무
  whoFao: -1, // 현재 책임지불하는 플레이어
  inputFan: 0, // 현재 점수 (판)
  inputBu: 2, // 현재 점수 (부)
  inputFao: -1, // 현재 책임지불 점수 (판)
})

const savedPanelInfo = localStorage.getItem("mahjong_panelInfo");
const panelInfo = reactive<PanelInfoType>(savedPanelInfo ? JSON.parse(savedPanelInfo) : {
  wind: "東", // 현재 장풍
  round: 1, // 현재 국
  riichi: 0, // 현재 누적 리치봉
  renchan: 0, // 현재 누적 연장봉
})

const dice = reactive({ // 주사위
  value: [1, 6], // 값
  wallDirection: [false, false, false, false], // 주사위 값에 따른 패산방향
})

const seatTile = reactive({ // 자리정하기 타일
  value: ["東", "南", "西", "北"], // 랜덤 타일값
  isOpened: [false, false, false, false], // 타일이 공개되었는지
})

const savedRecords = localStorage.getItem("mahjong_records");
const loadedRecords = savedRecords ? JSON.parse(savedRecords) : {};
const records = reactive<RecordsType>({
  time: loadedRecords.time || ["ㅤ"], // 시간
  score: loadedRecords.score || [[25000],[25000],[25000],[25000]], // 점수
  riichi: loadedRecords.riichi || [[false, false, false, false]], // 리치 횟수
  win: loadedRecords.win || [[false, false, false, false]], // 화료 횟수
  lose: loadedRecords.lose || [[false, false, false, false]], // 방총 횟수
  tenpai: loadedRecords.tenpai || [[false, false, false, false]], // 텐파이 여부
  cheat: loadedRecords.cheat || [[false, false, false, false]], // 국별 촌보 여부
  beolbu: loadedRecords.beolbu || [[0, 0, 0, 0]], // 국별 벌부 횟수
  status: loadedRecords.status || ["initial"], // 국 상태
  riichiOrder: loadedRecords.riichiOrder || [[]], // 리치 순서
  dealer: loadedRecords.dealer || [0], // 오야/동가 플레이어 인덱스
})

const defaultOption: OptionType = {
  startingScore: 25000, // 시작 점수
  returnScore: 30000, // 반환 점수
  rankUma: [20, 10, -10, -20], // 순위 우마 기본값 변경
  roundMangan: false, // 절상만관
  tobi: true, // 들통
  cheatScore: false, // 촌보 지불 점수
  riichiPayout: true, // 남은 공탁금 처리
  alwaysShowRank: false, // 등수 상시 표시
  sekiOrder: true, // 동점 석순 기준
  powerSaving: false, // 절전 모드
  ratingDisplayMode: 'side', // 레이팅 표기 ('side' | 'top' | 'off')
};
const savedOption = localStorage.getItem("mahjong_option");
const loadSavedOption = (): OptionType => {
  if (!savedOption) return defaultOption;
  try {
    const parsed = JSON.parse(savedOption);
    let ratingMode: 'side' | 'top' | 'off' = 'side';
    if (parsed.ratingDisplayMode && ['side', 'top', 'off'].includes(parsed.ratingDisplayMode)) {
      ratingMode = parsed.ratingDisplayMode;
    } else if (parsed.showRating === false) {
      ratingMode = 'off';
    } else if (parsed.showRating === true) {
      ratingMode = 'side';
    }

    return {
      ...defaultOption,
      ...parsed,
      startingScore: Number(parsed.startingScore ?? defaultOption.startingScore),
      returnScore: Number(parsed.returnScore ?? defaultOption.returnScore),
      rankUma: Array.isArray(parsed.rankUma) ? parsed.rankUma.map(Number) : defaultOption.rankUma,
      powerSaving: !!parsed.powerSaving,
      ratingDisplayMode: ratingMode,
    };
  } catch (e) {
    return defaultOption;
  }
};
const option = reactive<OptionType>(loadSavedOption());

watch(() => option.powerSaving, (newVal) => {
  if (newVal) {
    document.documentElement.classList.add("power-saving");
  } else {
    document.documentElement.classList.remove("power-saving");
  }
}, { immediate: true });
const modalInfo = reactive({ // 모달창
  isOpen: false, // on/off
  type: "", // 종류
  status: "", // 라운드 형태 - 론 쯔모 일반유국 특수유국
})
const DEFAULT_WORKER_URL = import.meta.env.VITE_GOOGLE_AUTH_WORKER_URL || "https://mahjong-score.cnabe.workers.dev";
const googleInfo = reactive<GoogleInfo>({ // 구글 연동 정보
  clientId: localStorage.getItem("google_client_id") || "1089115695270-dui47hsqvfa9pmb5la64d5g6cinccitj.apps.googleusercontent.com", // 구글 클라이언트 ID
  spreadsheetId: localStorage.getItem("google_spreadsheet_id") || "", // 구글 스프레드시트 ID
  workerUrl: DEFAULT_WORKER_URL, // Cloudflare Worker 인증 프록시 URL (시스템 상수로 고정)
  isLoggedIn: false, // 로그인 여부
  syncMode: (localStorage.getItem("sync_mode") as 'local' | 'google') || 'local', // 연동 모드 (기본값 로컬)
  memberList: [], // 멤버 전체 목록
  todayMembers: JSON.parse(localStorage.getItem("today_members") || "[]"), // 오늘 참가할 멤버 풀 (쿠키/스토리지 보존)
  selectedMembers: [] // 선택된 멤버 4명
})

// 회차 수집 및 팝업 제어 변수들
const isShowChooseSessionPopup = ref(false)  // 설정에서 '기존 회차'를 클릭했을 때의 팝업
const isShowSessionChoosePopup = ref(false)  // 로그인 성공 직후 뜨는 기존/신규 분기 선택 팝업
const validGoogleSessions = ref<string[]>([])
const isLoadingSessions = ref(false)
const selectedSessionToLoad = ref("")
// 커스텀 Confirm 다이얼로그 (주소창 방지용)
const confirmState = reactive({
  isOpen: false,
  message: "",
  resolve: null as ((val: boolean) => void) | null
})

const showConfirm = (message: string): Promise<boolean> => {
  return new Promise((resolve) => {
    confirmState.message = message;
    confirmState.resolve = resolve;
    confirmState.isOpen = true;
  });
}

const handleConfirm = (result: boolean) => {
  confirmState.isOpen = false;
  if (confirmState.resolve) {
    confirmState.resolve(result);
    confirmState.resolve = null;
  }
}

// 구글 연동 오류 상세 표시용 모달 상태
const errorModalState = reactive({
  isOpen: false,
  title: "",
  message: ""
})

const showErrorModal = (title: string, err: any) => {
  errorModalState.title = title;
  let errMsg = "";
  if (err instanceof Error) {
    errMsg = `${err.name}: ${err.message}\n${err.stack || ""}`;
  } else if (typeof err === 'object') {
    try {
      errMsg = JSON.stringify(err, null, 2);
    } catch (e) {
      errMsg = String(err);
    }
  } else {
    errMsg = String(err);
  }

  if (isGoogleAuthError(err)) {
    errMsg = `[안내] 구글 인증 만료 또는 편집 권한(401/403) 오류입니다.\n로그인 문제일 수 있으니 상단 메뉴에서 재로그인 해주세요.\n\n-- 상세 로그 --\n${errMsg}`;
  } else if (isGoogleQuotaError(err)) {
    errMsg = `[안내] 구글 시트 분당 읽기 한도(429 Quota Exceeded)에 도달했습니다.\n약 30초~1분 후 다시 시도해 주세요.\n\n-- 상세 로그 --\n${errMsg}`;
  }

  errorModalState.message = errMsg;
  errorModalState.isOpen = true;
}

const copyErrorMessage = () => {
  if (!errorModalState.message) return;
  navigator.clipboard.writeText(errorModalState.message);
  triggerToast("오류 메시지가 클립보드에 복사되었습니다.");
}

// 백그라운드 토큰 만료 전(10분 전) 무인 자동 갱신 타이머
let autoRefreshTimer: any = null;
const setupAutoRefreshTimer = () => {
  if (autoRefreshTimer) clearInterval(autoRefreshTimer);
  autoRefreshTimer = setInterval(async () => {
    const isLogged = localStorage.getItem("google_is_logged_in") === "true";
    const workerUrl = googleInfo.workerUrl || DEFAULT_WORKER_URL;
    if (!isLogged || !workerUrl) return;
    const cipher = localStorage.getItem("google_refresh_cipher");
    if (!cipher) return;
    const currentToken = localStorage.getItem("google_access_token") || "";
    const expiresAt = Number(localStorage.getItem("google_token_expires_at") || 0);
    // 만료 10분 전(또는 이미 지난 경우, 혹은 유효한 ya29 토큰이 아닌 경우) 백그라운드 갱신
    if (expiresAt === 0 || !currentToken.startsWith("ya29.") || Date.now() > expiresAt - 10 * 60 * 1000) {
      console.log("토큰 만료 임박(10분 전) 또는 만료됨: Worker를 통해 백그라운드 무인 갱신 시도...");
      const res = await refreshAccessTokenViaWorker(workerUrl, cipher);
      if (res && res.access_token && res.gapi_valid !== false && String(res.access_token).startsWith("ya29.")) {
        localStorage.setItem("google_access_token", res.access_token);
        const newExpiresAt = Date.now() + Math.max((res.expires_in || 3600) - 60, 300) * 1000;
        localStorage.setItem("google_token_expires_at", newExpiresAt.toString());
        setGapiAccessToken(res.access_token);
        console.log("Worker를 통한 구글 토큰 백그라운드 자동 갱신 완료.");
        window.dispatchEvent(new CustomEvent('mahjong_admin_auth_changed'));
      }
    }
  }, 60 * 1000); // 1분마다 주기적 체크
};

// 구글 로그인 세션 자동 복원 (Keep Logged In)
const restoreGoogleSessionIfValid = async () => {
  const keep = localStorage.getItem("keep_logged_in") !== "false";
  const token = localStorage.getItem("google_access_token");
  const expiresAt = Number(localStorage.getItem("google_token_expires_at") || 0);
  const hasValidCachedGapiToken = Boolean(token && token.startsWith("ya29.") && Date.now() < expiresAt);

  // 1. Worker 프록시 + Refresh Cipher가 있는 경우
  if (keep && googleInfo.workerUrl && localStorage.getItem("google_refresh_cipher")) {
    const cipher = localStorage.getItem("google_refresh_cipher")!;
    // 기존 캐시 Google OAuth 토큰(ya29.*)이 아직 유효하면 즉시 재사용
    if (hasValidCachedGapiToken && token) {
      setGapiAccessToken(token);
      googleInfo.isLoggedIn = true;
      const savedSyncMode = localStorage.getItem("sync_mode");
      if (savedSyncMode === "google") {
        googleInfo.syncMode = "google";
      }
      if (googleInfo.spreadsheetId) {
        await loadMemberList();
        try {
          const stats = await fetchMemberStats(googleInfo.spreadsheetId);
          googleMemberStats.value = stats;
        } catch (e) {
          console.warn("세션 복원 중 통계 로드 실패:", e);
        }
        await loadRatings();
      }
      setupAutoRefreshTimer();
      console.log("구글 세션(Worker 연동 캐시) 복원 완료.");
      return;
    }

    // 캐시 토큰이 없거나 만료된 경우 Worker를 통해 백그라운드 즉시 갱신
    console.log("Worker를 통해 백그라운드 토큰 자동 복원 시도...");
    const refreshRes = await refreshAccessTokenViaWorker(googleInfo.workerUrl, cipher);
    if (
      refreshRes &&
      refreshRes.access_token &&
      refreshRes.gapi_valid !== false &&
      String(refreshRes.access_token).startsWith("ya29.")
    ) {
      localStorage.setItem("google_access_token", refreshRes.access_token);
      const newExpiresAt = Date.now() + Math.max((refreshRes.expires_in || 3600) - 60, 300) * 1000;
      localStorage.setItem("google_token_expires_at", newExpiresAt.toString());
      setGapiAccessToken(refreshRes.access_token);
      googleInfo.isLoggedIn = true;
      const savedSyncMode = localStorage.getItem("sync_mode");
      if (savedSyncMode === "google") {
        googleInfo.syncMode = "google";
      }
      if (googleInfo.spreadsheetId) {
        await loadMemberList();
        try {
          const stats = await fetchMemberStats(googleInfo.spreadsheetId);
          googleMemberStats.value = stats;
        } catch (e) {
          console.warn("세션 복원 중 통계 로드 실패:", e);
        }
        await loadRatings();
      }
      setupAutoRefreshTimer();
      console.log("Worker를 통한 구글 세션 백그라운드 자동 복원 완료.");
      window.dispatchEvent(new CustomEvent('mahjong_admin_auth_changed'));
      return;
    }
  }

  // 2. 일반 클라이언트 단독 모드 (유효한 Google OAuth 토큰 유효기간 내일 때 복원)
  if (keep && hasValidCachedGapiToken && token) {
    try {
      setGapiAccessToken(token);
      
      googleInfo.isLoggedIn = true;
      const savedSyncMode = localStorage.getItem("sync_mode");
      if (savedSyncMode === "google") {
        googleInfo.syncMode = "google";
      }

      if (googleInfo.spreadsheetId) {
        await loadMemberList();
        try {
          const stats = await fetchMemberStats(googleInfo.spreadsheetId);
          googleMemberStats.value = stats;
        } catch (e) {
          console.warn("세션 복원 중 통계 로드 실패:", e);
        }
        await loadRatings();
      }
      console.log("구글 로그인 상태가 로컬 캐시를 통해 성공적으로 유지/복원되었습니다.");
    } catch (err) {
      console.warn("구글 자동 로그인 세션 복원 실패:", err);
      localStorage.removeItem("google_access_token");
      localStorage.removeItem("google_token_expires_at");
    }
  }
}
// 차트 시각화 전용 데이터 소스 상태
const chartPlayers = ref<any[]>([])
const chartRecords = ref<any>({ score: [], time: [] })

// 구글 스프레드시트로부터 회차 목록(기본/raw 탭이 완비된 리스트) 수집
const loadGoogleSessions = async () => {
  if (!googleInfo.isLoggedIn || !googleInfo.spreadsheetId) {
    validGoogleSessions.value = [];
    return;
  }
  isLoadingSessions.value = true;
  try {
    const res = await getSpreadsheetMetadataCached(googleInfo.spreadsheetId);
    const sheetTitles: string[] = res.result.sheets.map((s: any) => s.properties.title);
    
    // 1. 모든 시트 탭 명칭에서 접미사 (raw, 데이터, 멤버, 상세기록)를 제거하여 순수 회차 타이틀 후보군 도출
    const titleCandidates = new Set<string>();
    sheetTitles.forEach((t: string) => {
      const clean = t.replace(/\s*\((?:raw|데이터|멤버|상세기록)\)/gi, '').trim();
      if (/^제\s*\d+\s*회(?:\s*\d{6,8})?$/i.test(clean)) {
        titleCandidates.add(clean);
      }
    });

    // 2. 각 회차 후보 중 (raw) 시트 또는 메인 시트가 존재하는 유효 탭 수집
    const validList: string[] = [];
    titleCandidates.forEach(cleanTitle => {
      const hasRaw = sheetTitles.some((t: string) => {
        const cleanT = t.replace(/\s+/g, ' ').trim().toLowerCase();
        return cleanT === `${cleanTitle} (raw)`.toLowerCase() ||
               cleanT === `${cleanTitle}(raw)`.toLowerCase();
      });
      const hasMain = sheetTitles.includes(cleanTitle);

      if (hasRaw || hasMain) {
        validList.push(cleanTitle);
      }
    });
    
    // 3. 최신 회차가 위로 오도록 숫자 기준 내림차순 정렬 (제16회 > 제9회)
    validList.sort(compareSessionDesc);
    validGoogleSessions.value = validList;
    if (validList.length > 0) {
      selectedSessionToLoad.value = validList[0];
    } else {
      selectedSessionToLoad.value = "";
    }
  } catch (err) {
    console.error("구글 시트 회차 수집 실패:", err);
    validGoogleSessions.value = [];
  } finally {
    isLoadingSessions.value = false;
  }
};

// 로컬 모드용 오늘 누적 포인트 맵
const localPoints = reactive<Record<string, number>>(
  JSON.parse(localStorage.getItem("today_members_points") || "{}")
)

// 오늘 개별 회전 기록 이력
const todayGamesHistory = reactive<any[]>(
  JSON.parse(localStorage.getItem("today_games_history") || "[]")
)

// 대국 종료 여부
const isGameFinished = computed(() => {
  return records.time.length > 0 && records.time[records.time.length - 1] === '결과';
});

// 현재 대국 결과 기록 여부
const isGameSaved = ref(localStorage.getItem("is_game_saved") === "true");

// 미기록 대국 유실 방지용 자동 백업 상태 (1대국 1슬롯 Upsert)
const currentGameAutoBackupId = ref<string>(localStorage.getItem(CURRENT_GAME_BACKUP_ID_KEY) || "");
const backupRefreshNonce = ref(0);
let autoBackupPeriodicTimer: ReturnType<typeof setInterval> | null = null;
let lastAutoBackupHash = "";

// 총 우마 X 버튼 클릭 시 구글 연동 상태 3-옵션 제거 선택 다이얼로그 상태
const invalidateDialog = reactive<{
  isOpen: boolean;
  index: number;
  game: any | null;
}>({
  isOpen: false,
  index: -1,
  game: null,
});

const computeCurrentStandingsResults = () => {
  const oka = (option.returnScore * 4 - option.startingScore * 4) / 1000;
  const playerRanks = players.map((p, idx) => {
    const myScore = p.displayScore;
    return players.filter((x, j) => {
      if (x.displayScore > myScore) return true;
      if (option.sekiOrder && x.displayScore === myScore && j < idx) return true;
      return false;
    }).length + 1;
  });

  return players.map((p, idx) => {
    let myScore = p.displayScore;
    const rank = playerRanks[idx];
    const tiedIndices = option.sekiOrder
      ? [idx]
      : players.map((_, j) => j).filter((j) => playerRanks[j] === rank);
    const cnt = tiedIndices.length;
    const posInGroup = Math.max(0, tiedIndices.indexOf(idx));

    let umaSum = 0;
    for (let i = 0; i < cnt; i++) {
      umaSum += Number(option.rankUma[rank + i - 1]);
    }
    if (rank === 1) {
      umaSum += oka;
      if (option.riichiPayout && panelInfo.riichi > 0) {
        const riichiShares = distributeLeftoverRiichi(panelInfo.riichi, cnt);
        myScore += riichiShares[posInGroup] ?? 0;
      }
    }
    const umaShares = splitPointTenths(umaSum, cnt);
    const uma = umaShares[posInGroup] ?? 0;
    const point = parseFloat(((myScore - option.returnScore) / 1000 + uma).toFixed(1));

    return {
      name: p.name,
      score: myScore,
      uma: point,
      rank,
    };
  });
};

const buildBoardStateHash = () => {
  const scoresPart = players.map((p) => `${p.name}:${p.displayScore}:${p.wind}:${p.isRiichi ? 1 : 0}`).join("|");
  return `${records.time.length}|${panelInfo.wind}${panelInfo.round}-${panelInfo.renchan}-${panelInfo.riichi}|${isGameFinished.value ? 1 : 0}|${isGameSaved.value ? 1 : 0}|${scoresPart}`;
};

const captureCurrentGameAutoBackup = (reason: AutoBackupReason) => {
  if (isEventMode.value) return;
  // 최소 1국 이상 진행된 대국만 백업 (초기 동1국 빈 판 제외)
  if (!records.time || records.time.length <= 1) return;

  const stateHash = buildBoardStateHash();
  if (reason === "periodic" && stateHash === lastAutoBackupHash) {
    return;
  }

  try {
    if (!currentGameAutoBackupId.value) {
      currentGameAutoBackupId.value = generateAutoBackupId();
      localStorage.setItem(CURRENT_GAME_BACKUP_ID_KEY, currentGameAutoBackupId.value);
    }

    const roundsCount = Math.max(0, (records.riichi?.length || 1) - 1);
    let lastRoundLabel = `${panelInfo.wind}${panelInfo.round}局 ${panelInfo.renchan}本場`;
    if (isGameFinished.value) {
      const lastRecordedRound = records.time.length >= 2 ? records.time[records.time.length - 2] : "";
      lastRoundLabel = lastRecordedRound ? `${lastRecordedRound} (종료)` : "대국 종료";
    } else if (records.time.length >= 2 && records.time[records.time.length - 2]) {
      lastRoundLabel = `${records.time[records.time.length - 2]} → ${panelInfo.wind}${panelInfo.round}局 ${panelInfo.renchan}本場`;
    }

    const nowIso = new Date().toISOString();
    const entry: AutoGameBackupEntry = {
      autoBackupId: currentGameAutoBackupId.value,
      timestamp: nowIso,
      updatedAt: nowIso,
      sessionName: currentSessionSheetName.value || "",
      roundsCount,
      lastRoundLabel,
      isFinished: Boolean(isGameFinished.value),
      isRecorded: Boolean(isGameSaved.value),
      backupReason: reason,
      results: computeCurrentStandingsResults(),
      playerNames: players.map((p) => p.name),
      records: JSON.parse(JSON.stringify(records)),
      playersSnapshot: JSON.parse(JSON.stringify(players)),
      panelInfoSnapshot: JSON.parse(JSON.stringify(panelInfo)),
      riichiOrderSnapshot: [...riichiOrder.value],
    };

    upsertAutoGameBackup(entry, 30);
    lastAutoBackupHash = stateHash;
    backupRefreshNonce.value++;
  } catch (e) {
    console.warn("로컬 자동 백업 저장 실패:", e);
  }
};

const handleVisibilityAutoBackup = () => {
  if (typeof document !== "undefined" && document.visibilityState === "hidden") {
    captureCurrentGameAutoBackup("visibility");
  }
};

const handlePageHideAutoBackup = () => {
  captureCurrentGameAutoBackup("visibility");
};

const animateRank = ref(false);
const activeGapSeat = ref<string | null>(null);
const isPanelMenuOpen = ref(false);

const isSaving = ref(false);
const syncProgress = ref(0);
const syncLoaderTitle = ref("구글 스프레드시트 일괄 동기화 중...");
const googleMemberStats = ref<any[]>([]);
const currentSessionSheetName = ref(localStorage.getItem("current_session_sheet_name") || "");
const isScoreRolling = ref(false); // 점수 이동 및 순위 연출 중 플래그 (리치 등 상호작용 차단)
const closedSessions = ref<string[]>(JSON.parse(localStorage.getItem("mahjong_closed_sessions") || "[]"));
const openedSessions = ref<string[]>(JSON.parse(localStorage.getItem("mahjong_opened_sessions") || "[]"));

// 현재 활성 회차가 종료/마감된 회차인지 판정
const isSessionClosed = computed(() => {
  const cur = currentSessionSheetName.value;
  if (!cur) return false;
  // 1. 수동 마감 목록에 포함된 경우
  if (closedSessions.value.includes(cur)) return true;
  // 2. 수동 마감 해제(오픈) 목록에 포함된 경우
  if (openedSessions.value.includes(cur)) return false;
  // 3. 구글 시트에서 수집된 유효 회차 목록 중 최신 회차가 아닌 과거 회차를 불러온 경우 기본 마감
  if (validGoogleSessions.value.length > 0 && validGoogleSessions.value[0] !== cur) {
    return true;
  }
  return false;
});

// 회차 마감 / 마감 해제 토글 함수
const toggleCloseCurrentSession = () => {
  const cur = currentSessionSheetName.value;
  if (!cur) return;
  if (isSessionClosed.value) {
    // 마감 상태 -> 마감 해제
    const cIdx = closedSessions.value.indexOf(cur);
    if (cIdx > -1) closedSessions.value.splice(cIdx, 1);
    if (!openedSessions.value.includes(cur)) openedSessions.value.push(cur);
    triggerToast(`'${cur}' 회차 마감이 해제되었습니다.`);
  } else {
    // 진행 중 상태 -> 마감 처리
    const oIdx = openedSessions.value.indexOf(cur);
    if (oIdx > -1) openedSessions.value.splice(oIdx, 1);
    if (!closedSessions.value.includes(cur)) closedSessions.value.push(cur);
    triggerToast(`'${cur}' 회차가 마감(종료) 처리되었습니다.`);
  }
  localStorage.setItem("mahjong_closed_sessions", JSON.stringify(closedSessions.value));
  localStorage.setItem("mahjong_opened_sessions", JSON.stringify(openedSessions.value));
};

const isShowSpreadsheetIdPrompt = ref(false);
const tempPromptSpreadsheetUrl = ref("");
const isSyncAfterPrompt = ref(false);

const toast = reactive({
  show: false,
  message: "",
  type: "success"
});

const triggerToast = (msg: string, type = "success") => {
  toast.message = msg;
  toast.type = type;
  toast.show = true;
  setTimeout(() => {
    toast.show = false;
  }, 3000);
};

const getOrInitSessionSheetName = async (): Promise<string> => {
  if (!googleInfo.spreadsheetId || !googleInfo.isLoggedIn) {
    const now = new Date();
    const yy = now.getFullYear().toString().slice(-2);
    const mm = (now.getMonth() + 1).toString().padStart(2, '0');
    const dd = now.getDate().toString().padStart(2, '0');
    const yymmdd = `${yy}${mm}${dd}`;
    return `제1회 ${yymmdd}`;
  }
  if (currentSessionSheetName.value) {
    return currentSessionSheetName.value;
  }
  const name = await getNextSessionSheetName(googleInfo.spreadsheetId);
  currentSessionSheetName.value = name;
  localStorage.setItem("current_session_sheet_name", name);
  return name;
};

// 이름이 바뀔 때마다 앞 글자 겹치지 않는 유니크 축약명을 설정하는 감시자
watch(() => players.map(p => p.name), (newNames) => {
  const shorts = getShortNames(newNames);
  players.forEach((p, idx) => {
    p.shortName = shorts[idx];
  });
}, { immediate: true, deep: true });

watch([() => players.map(p => p.displayScore), () => option.sekiOrder], () => {
  players.forEach((p, i) => {
    if (option.sekiOrder) {
      p.realRank = players.filter((x, idx) => x.displayScore > p.displayScore || (x.displayScore === p.displayScore && idx < i)).length + 1;
    } else {
      p.realRank = players.filter(x => x.displayScore > p.displayScore).length + 1;
    }
  });
}, { immediate: true, deep: true });


// 대국 상태 로컬 스토리지 저장 감시자들 (이벤트 모드에서는 전용 프리픽스로 완전 격리)
watch(players, (newVal) => {
  const key = isEventMode.value ? "knu_npm_2026_scorer_players" : "mahjong_players";
  localStorage.setItem(key, JSON.stringify(newVal));
}, { deep: true });

watch(panelInfo, (newVal) => {
  const key = isEventMode.value ? "knu_npm_2026_scorer_panelInfo" : "mahjong_panelInfo";
  localStorage.setItem(key, JSON.stringify(newVal));
}, { deep: true });

watch(records, (newVal) => {
  const key = isEventMode.value ? "knu_npm_2026_scorer_records" : "mahjong_records";
  localStorage.setItem(key, JSON.stringify(newVal));
}, { deep: true });

watch(option, (newVal) => {
  const key = isEventMode.value ? "knu_npm_2026_scorer_option" : "mahjong_option";
  localStorage.setItem(key, JSON.stringify(newVal));
  if (isEventMode.value && newVal.ratingDisplayMode) {
    localStorage.setItem("knu_npm_2026_pt_display", newVal.ratingDisplayMode);
  }
}, { deep: true });

// 구글 스프레드시트 주소 유입 시 강제 ID 정제 감시자
watch(() => googleInfo.spreadsheetId, (newVal) => {
  if (newVal && newVal.includes("docs.google.com")) {
    const matches = newVal.match(/\/d\/([a-zA-Z0-9-_]+)/);
    if (matches && matches[1]) {
      googleInfo.spreadsheetId = matches[1];
      localStorage.setItem("google_spreadsheet_id", matches[1]);
    }
  }
}, { immediate: true });

/**시작시 언어 변경 및 자리선택 타일창 띄우기*/
onMounted(async () => {
  // 버전 체크를 통한 모바일/데스크톱 브라우저 캐시 강제 갱신 (최초 방문/시크릿 창/OAuth 콜백 복귀 시에는 리로드하지 않음)
  const CURRENT_VERSION = "20261118_1140";
  const savedVersion = localStorage.getItem("app_version");
  if (savedVersion !== CURRENT_VERSION) {
    localStorage.setItem("app_version", CURRENT_VERSION);
    if (savedVersion !== null && !hasPendingOAuthRedirectParams()) {
      window.location.reload();
      return;
    }
  }

  await router.isReady();

  // 테마 설정 초기화
  const savedTheme = localStorage.getItem("theme");
  const prefersDark = window.matchMedia("(prefers-color-scheme: dark)").matches;
  if (savedTheme === "dark" || (!savedTheme && prefersDark)) {
    document.documentElement.classList.add("dark");
  } else {
    document.documentElement.classList.remove("dark");
  }

  // 이벤트 모드(knu-npm.kimk-house.party / /knu-npm-2026)에서는 김케하 OAuth·GAPI·레이팅 초기화를 완전히 생략
  if (isEventMode.value) {
    isProcessingOAuthRedirect.value = false;
    setEventLocale(eventLocale.value, false);
    document.title = KNU_NPM_EVENT_TITLE;
    restoreEventScorerSessionFromLocal();
    return;
  }

  changeLocale();
  seatTile.value = secureShuffle(seatTile.value);

  // 회차 상세 모달 등에서 신규 구글 시트 회차가 개설되었을 때 실시간 동기화
  window.addEventListener('mahjong_session_sheet_changed', async (e: any) => {
    const newTitle = e.detail?.sheetName || localStorage.getItem('current_session_sheet_name');
    if (newTitle) {
      currentSessionSheetName.value = newTitle;
      await loadGoogleSessions();
      await loadTodayMembers();
    }
  });

  // 구글 API 및 GIS 초기화 (동일 탭 OAuth 2.0 리디렉션 복귀 콜백을 GAPI 대기 없이 최우선 처리)
  let redirectLoginCompleted = false;
  let pendingScorerToken: { token: string; expiresIn?: number } | null = null;

  if (hasPendingOAuthRedirectParams() && googleInfo.workerUrl) {
    try {
      const redirectAuth = await consumeGoogleRedirectCallback(googleInfo.workerUrl);
      if (redirectAuth.handled) {
        const targetReturnPath = redirectAuth.returnPath || '/';
        if (router.currentRoute.value.fullPath !== targetReturnPath) {
          await router.replace(targetReturnPath).catch(() => {});
        }
        if (redirectAuth.success && redirectAuth.access_token) {
          redirectLoginCompleted = true;
          googleInfo.isLoggedIn = true;
          setGapiAccessToken(redirectAuth.access_token);
          setupAutoRefreshTimer();
          if (redirectAuth.context === 'schedule') {
            window.dispatchEvent(new CustomEvent('mahjong_admin_auth_changed'));
          } else {
            pendingScorerToken = {
              token: redirectAuth.access_token,
              expiresIn: redirectAuth.expires_in,
            };
          }
        } else if (
          redirectAuth.error &&
          redirectAuth.error !== 'access_denied' &&
          redirectAuth.context !== 'schedule'
        ) {
          triggerToast(`구글 로그인 실패: ${redirectAuth.error}`, "error");
        }
      }
    } finally {
      isProcessingOAuthRedirect.value = false;
    }
  } else {
    isProcessingOAuthRedirect.value = false;
  }

  try {
    await initGapi();
  } catch (err) {
    console.warn("Google API Client 로드 실패:", err);
  }

  if (pendingScorerToken) {
    isManualLogin.value = true;
    await onGoogleTokenReceived(pendingScorerToken.token, pendingScorerToken.expiresIn);
  }

  if (googleInfo.clientId) {
    // Worker 인증 상태 백그라운드 사전 점검 (Secret 유무에 따른 모드 자동 결정)
    if (googleInfo.workerUrl) {
      fetch(`${googleInfo.workerUrl.replace(/\/$/, '')}/api/auth/status`)
        .then(r => r.json())
        .then(status => {
          if (status && !status.hasSecret) {
            localStorage.setItem("google_auth_mode", "direct");
          } else if (status && status.hasSecret) {
            localStorage.setItem("google_auth_mode", "worker");
          }
        })
        .catch(() => {});
    }

    // google GIS SDK 로드 대기 (최대 5초)
    let gisRetry = 0;
    const initGisWithRetry = () => {
      if (typeof window.google !== 'undefined' && window.google.accounts) {
        const authMode = localStorage.getItem("google_auth_mode");
        if (googleInfo.workerUrl && authMode !== "direct") {
          initGisCodeClient(googleInfo.clientId, googleInfo.workerUrl, (data) => {
            if (data.refresh_cipher) {
              localStorage.setItem("google_refresh_cipher", data.refresh_cipher);
            }
            onGoogleTokenReceived(data.access_token, data.expires_in);
          });
        } else {
          initGis(googleInfo.clientId, onGoogleTokenReceived);
        }
        if (!redirectLoginCompleted) {
          restoreGoogleSessionIfValid();
        }
      } else if (gisRetry < 50) {
        gisRetry++;
        setTimeout(initGisWithRetry, 100);
      } else {
        console.error("Google Identity SDK 로드 실패 (Timeout 5s)");
        if (!redirectLoginCompleted) {
          restoreGoogleSessionIfValid();
        }
      }
    };
    initGisWithRetry();
  } else if (!redirectLoginCompleted) {
    restoreGoogleSessionIfValid();
  }

  // 레이팅 데이터 초기 로드
  try {
    await loadRatings();
  } catch (rErr) {
    console.warn("초기 레이팅 로드 실패:", rErr);
  }

  // 로컬 스토리지에 유효한 진행 대국이 있는지 확인하여 있을 경우 자리뽑기 창을 띄우지 않음
  let hasActiveGame = false;
  const savedPlayersRaw = localStorage.getItem("mahjong_players");
  if (savedPlayersRaw) {
    try {
      const parsed = JSON.parse(savedPlayersRaw);
      const defaultNames = ['▼', '▶', '▲', '◀'];
      hasActiveGame = Array.isArray(parsed) && parsed.length === 4 && parsed.some(p => !defaultNames.includes(p.name));
    } catch (e) {
      // 무시
    }
  }

  if (
    !isStatsRoute.value &&
    !hasActiveGame &&
    !redirectLoginCompleted &&
    !isShowSpreadsheetIdPrompt.value &&
    !isShowSessionChoosePopup.value &&
    !isSaving.value
  ) {
    showModal('choose_seat');
  }

  // 모바일 주소창 자동 숨김을 위해 로드 후 1회 강제 1px 스크롤
  setTimeout(() => {
    window.scrollTo(0, 1);
  }, 300);

  // 일정 탭 등 외부에서 구글 로그인/로그아웃 시 전역 googleInfo 상태 실시간 동기화
  const handleAuthSync = async () => {
    const token = localStorage.getItem('google_access_token') || '';
    const isLogged = localStorage.getItem('google_is_logged_in') === 'true' && token.startsWith('ya29.');
    if (isLogged && token) {
      setGapiAccessToken(token);
    }
    if (googleInfo.isLoggedIn !== isLogged) {
      googleInfo.isLoggedIn = isLogged;
      if (isLogged) {
        setupAutoRefreshTimer();
        if (googleInfo.spreadsheetId) {
          try {
            await loadMemberList();
            await loadRatings();
          } catch (e) {
            console.warn("구글 로그인 상태 동기화 중 데이터 로드 실패:", e);
          }
        }
      } else {
        googleInfo.memberList = [];
        googleInfo.todayMembers = [];
        if (autoRefreshTimer) {
          clearInterval(autoRefreshTimer);
          autoRefreshTimer = null;
        }
      }
    }
  };
  window.addEventListener('mahjong_admin_auth_changed', handleAuthSync);
  window.addEventListener('storage', handleAuthSync);

  // 미기록/진행중 대국 유실 방지용 주기적(30초) + 백그라운드 전환 시 자동 백업 등록
  if (!isEventMode.value) {
    if (records.time.length > 1) {
      captureCurrentGameAutoBackup('periodic');
    }
    if (autoBackupPeriodicTimer) clearInterval(autoBackupPeriodicTimer);
    autoBackupPeriodicTimer = setInterval(() => {
      captureCurrentGameAutoBackup('periodic');
    }, 30_000);
    document.addEventListener('visibilitychange', handleVisibilityAutoBackup);
    window.addEventListener('pagehide', handlePageHideAutoBackup);
  }
})



/**전체화면 활성화/비활성화*/
const toggleFullScreen = () => {
  const element=document.documentElement;
  if (!document.fullscreenElement) {
    if (element.requestFullscreen)
      return element.requestFullscreen();
  } 
  else {
    if (document.exitFullscreen)
      return document.exitFullscreen();
  }
}



/**언어 변경*/
const changeLocale = () => {
  const targetLanguage = 'ko'; // 한국어로 고정
  locale.value=targetLanguage; // 언어 변경
  if (!isStatsRoute.value) {
    document.title=t('pageTitle'); // 점수 기록기 화면일 때만 기본 페이지 이름 설정
  }
  document.documentElement.setAttribute('lang', targetLanguage); // lang 속성 변경
  localStorage.setItem("language", locale.value); // 로컬 스토리지에 저장
}

// 현재 국(Round)의 리치 선언자 순서 추적용
const riichiOrder = ref<number[]>([]);

/**리치 활성화/비활성화*/
const toggleActiveRiichi = (seat: string) => {
  // 이미 대국이 종료된 상태(결과 화면 표시 중 등)면 리치 지불 금지
  if (records.time.length > 0 && records.time[records.time.length - 1] === '결과') {
    return;
  }
  // 점수 롤링 중이거나 순위 변동 연출 중일 때 리치 토글 절대 차단 (점수 버그 원천 방지)
  if (isScoreRolling.value || animateRank.value) {
    return;
  }
  // 모달창이 열려있거나 결과 확인/정산 중일 때도 리치 토글 차단
  if (modalInfo.isOpen) {
    return;
  }
  let idx = players.findIndex(x => x['seat'] === seat); // 위치 기준 인덱스 반환
  if (idx === -1) return;
  if (!isNaN(players[idx].effectScore) || players[idx].deltaScore !== 0) // 점수변동 이펙트 도중이면 실행 x
    return;
  if (players[idx].isRiichi===false){ // 리치 활성화
    if (players[idx].displayScore<1000 && option.tobi===true) // 리치를 걸수 없을 때
      return;
    else{ // 1000점 이상 있거나 음수리치가 가능하다면
      players[idx].displayScore-=1000;
      players[idx].isRiichi=true;
      panelInfo.riichi++;
      riichiOrder.value.push(idx); // 리치 선언 순서 기록
      
      // 랜덤한 각도 및 위치 오프셋 추가 (물리 효과용)
      (players[idx] as any).riichiAngle = Number((Math.random() * 12 - 6).toFixed(2));
      (players[idx] as any).riichiOffsetX = Number((Math.random() * 16 - 8).toFixed(2));
      (players[idx] as any).riichiOffsetY = Number((Math.random() * 12 - 6).toFixed(2));
    }
  }
  else{ // 리치 비활성화
    players[idx].displayScore+=1000;
    players[idx].isRiichi=false;
    panelInfo.riichi--;
    
    // 리치 선언 순서에서 삭제
    const rIdx = riichiOrder.value.indexOf(idx);
    if (rIdx > -1) {
      riichiOrder.value.splice(rIdx, 1);
    }
    
    // 초기화
    (players[idx] as any).riichiAngle = 0;
    (players[idx] as any).riichiOffsetX = 0;
    (players[idx] as any).riichiOffsetY = 0;
  }
  if (isEventMode.value && activeEventMatch.value) {
    persistEventScorerSessionToLocal();
    syncEventLiveCheckpoint(false);
  }
}

let gapTimer: ReturnType<typeof setTimeout> | null = null;
let gapPressStartTime = 0;
let isHoldingGap = false;

/**모든 플레이어의 점수 차이 및 순위 표시 초기화*/
const clearGapScores = () => {
  activeGapSeat.value = null;
  if (gapTimer) {
    clearTimeout(gapTimer);
    gapTimer = null;
  }
  isHoldingGap = false;
  for (let i=0;i<players.length;i++){
    players[i].gapScore=NaN; // 점수 차 표시 끄기
    players[i].rank=0; // 순위 표시 끄기
  }
}

/**바탕화면(빈 공간) 클릭 시 점수 차이 해제*/
const onBackgroundClick = () => {
  clearGapScores();
  isPanelMenuOpen.value = false;
}

/**점수 차이 활성화 (마우스/터치 다운)*/
const startShowGap = (seat: string) => {
  let idx=players.findIndex(x => x['seat']===seat); // 위치 기준 인덱스 반환
  if (!isNaN(players[idx].effectScore)) // 점수변동 이펙트 도중이면 실행 x
    return;

  // 이미 켜져있는 상태에서 다시 짧게 클릭(mousedown)한 것이라면 토글 오프 처리
  if (activeGapSeat.value === seat && !isHoldingGap) {
    clearGapScores();
    return;
  }

  if (gapTimer) {
    clearTimeout(gapTimer);
    gapTimer = null;
  }
  
  activeGapSeat.value = seat;
  isHoldingGap = true;
  gapPressStartTime = Date.now();

  for (let i=0;i<players.length;i++){
    if (i!==idx) // 본인이 아니면 점수 차 표시 켜기
      players[i].gapScore=players[idx].displayScore-players[i].displayScore;
    else
      players[i].gapScore=NaN;
    
    // 순위 표시 켜기 (동점 시 석순 옵션 반영!)
    players[i].rank=players.filter((x) => {
      if (x.displayScore > players[i].displayScore) return true;
      if (x.displayScore === players[i].displayScore && option.sekiOrder) {
        return players.indexOf(x) < i;
      }
      return false;
    }).length + 1;
  }

  // 1초 후 자동 꺼짐 타이머 설정
  gapTimer = setTimeout(() => {
    // 1초가 도래했을 때 사용자가 더 이상 꾹 누르고 있지 않은 경우만 초기화 (단순 탭인 경우)
    if (!isHoldingGap) {
      clearGapScores();
    }
  }, 1000);
}

/**점수 차이 비활성화 시도 (마우스/터치 업)*/
const endShowGap = (_seat: string) => {
  isHoldingGap = false;
  const elapsed = Date.now() - gapPressStartTime;
  // 1초 이상 누르고 있던 경우 뗄 때 바로 초기화
  if (elapsed >= 1000) {
    clearGapScores();
  }
}

/**바람 및 라운드 변경*/
const changeWindsAndRounds = () => {
  let allWinds=["東", "南", "西", "北"];
  let cnt=0;
  let playerWinds=players.map(x => x.wind); // 개인 바람 복사
  playerWinds.unshift(playerWinds.pop()!); // 개인 바람 변경
  players.forEach((x, idx) => {x.wind=playerWinds[idx];}); // 개인 바람 덮어씌우기
  for (let i=0;i<allWinds.length;i++){
    if (panelInfo.wind===allWinds[i]) // 현재 라운드 계산
      cnt+=i*4;
  }
  cnt+=panelInfo.round; // 국 증가
  panelInfo.wind=allWinds[Math.floor((cnt%16)/4)]; // 현재 바람 수정
  panelInfo.round=cnt%4+1; // 현재 라운드 수정
}

/**점수 변동 효과*/
const changeScores = (targetRiichi: number, onComplete?: () => void) => {
  let currentScore=players.map(x => x.displayScore); // 현재 점수 저장
  
  // 1. 이전 점수 기준 순위 계산 (동점 석순 옵션 반영)
  let oldRanks = players.map((_, i) => {
    if (option.sekiOrder) {
      return players.filter((x, idx) => x.displayScore > players[i].displayScore || (x.displayScore === players[i].displayScore && idx < i)).length + 1;
    } else {
      return players.filter(s => s.displayScore > players[i].displayScore).length + 1;
    }
  });

  // 2. 최종 점수를 기준으로 순위 미리 계산 (동점 석순 옵션 반영)
  let finalScores = players.map(x => x.displayScore + x.deltaScore);
  let finalRanks = players.map((_, i) => {
    if (option.sekiOrder) {
      return finalScores.filter((s, idx) => s > finalScores[i] || (s === finalScores[i] && idx < i)).length + 1;
    } else {
      return finalScores.filter(s => s > finalScores[i]).length + 1;
    }
  });

  if (option.powerSaving) {
    // 절전 모드: 애니메이션 없이 즉각 반영
    for (let i = 0; i < players.length; i++) {
      players[i].displayScore = finalScores[i];
      players[i].effectScore = NaN;
      players[i].rank = 0;
    }
    panelInfo.riichi = targetRiichi;
    isScoreRolling.value = false;
    animateRank.value = false;
    if (onComplete) onComplete();
    return;
  }

  animateRank.value = true;
  isScoreRolling.value = true;
  let arrCut: number[][]=[[],[],[],[]];
  for (let i=0;i<players.length;i++){
    for (let j=0;j<50;j++) // 변경될 점수 사이를 50등분해서 저장
      arrCut[i].push(currentScore[i]+(players[i].deltaScore/50)*(j+1));
    players[i].effectScore=NaN; // 변동 수치 완전히 안 보이고 즉시 숨김 처리!
    players[i].rank=oldRanks[i]; // 등수 연출 시작 시점에는 이전 등수 노출
  }

  let startRiichi = panelInfo.riichi;

  // 지연 시간 없이 즉각적인 점수 롤링 시작!
  let timecnt=0;
  let effect=setInterval(() => { // 시간에 따라 반복
    for (let i=0;i<players.length;i++)
      players[i].displayScore=arrCut[i][timecnt]; // 이펙트 점수 변경

    // 리치봉 개수 역동적 감소 연출 (매우 빠르게: 첫 10단계, 약 200ms 만에 0으로 수렴)
    if (startRiichi > targetRiichi) {
      panelInfo.riichi = Math.max(targetRiichi, Math.ceil(startRiichi - (startRiichi - targetRiichi) * (timecnt + 1) / 10));
    }

    timecnt++;
    if (timecnt>=50){
      clearInterval(effect);
      timecnt=0;
      
      // 연출 종료 2.2초 후에 애니메이션 해제 (모든 슬라이드아웃/슬라이드인/팝업 완료 후)
      setTimeout(() => {
        animateRank.value = false;
        isScoreRolling.value = false;
      }, 2200);

      // 1. 모든 이전 등수를 동시에 페이드아웃 및 슬라이드 아웃시킴 (-1로 설정하여 상시 표시 상태여도 강제 퇴장)
      for (let i=0;i<players.length;i++){
        players[i].rank=-1; // 등수 감추기 (동시에 Slide Out & Fade Out 트리거)
      }
      
      // 2. 기존 등수가 완전히 사라진 후(150ms 대기 - 더 빠른 트랜지션 적용), 4등부터 1등까지 차례대로 슬라이드 인
      setTimeout(() => {
        for (let i=0;i<players.length;i++){
          let delay = (4 - finalRanks[i]) * 200;
          setTimeout(() => {
            players[i].rank=finalRanks[i]; // 순차적으로 새로운 등수 켜기 (Slide In 트리거)
          }, delay);
        }
        
        // 모든 등수 출현이 끝난 후(최대 600ms) 일정 시간(1250ms) 동안 대기한 후 모든 등수를 동시에 끄기 (총 1850ms)
        setTimeout(() => {
          for (let i=0;i<players.length;i++){
            players[i].rank=0;
          }
        }, 1850);
      }, 150);

        // 3. 모든 등수의 페이드인/슬라이드가 완료되고 1등의 팝업 줌아웃까지 마무리된 시점(150ms 대기 + 1등 연출 600ms + 팝업완료 650ms = 1400ms)에 바람 변경
        setTimeout(() => {
          isScoreRolling.value = false;
          if (onComplete) onComplete();
        }, 1400);
    }
  }, 20); // 0.02초 * 50번 = 1초동안 실행
}

/**실제 점수계산후 반환*/
const calculateScore = (who: number) => {
  let arrFan=[1, 2, 3, 4, 5, 6, 8, 11, 13, 13, 14, 15, 16, 17, 18];
  let arrBu=[20, 25, 30, 40, 50, 60, 70, 80, 90, 100, 110];
  let arrMangan=[2000,3000,3000,4000,4000,4000,6000,6000,8000,16000,24000,32000,40000,48000]; // 만관 이상 인당 점수
  const effectiveFanIdx = (isEventMode.value && scoringState.inputFan === 8) ? 7 : scoringState.inputFan;
  let fan=arrFan[effectiveFanIdx], bu=arrBu[scoringState.inputBu];
  let baseScore=0;
  if ((fan===3 && bu>=70) || (fan===4 && bu>=40)) // 3판 70부, 4판 40부 이상이면 만관
    fan=5;
  if (((fan===3 && bu>=60) || (fan===4 && bu>=30)) && option.roundMangan) // 절상만관시 3판 60부, 4판 30부 인정
    fan=5;
  if (5<=fan)
    baseScore=arrMangan[fan-5]; // 만관 이상이면 배열 참조
  else
    baseScore=bu*Math.pow(2,fan+2); // 아니면 점수 계산식으로 계산
  if (modalInfo.status==='ron'){ // 론일 때
    if (players[scoringState.whoWin].wind==='東') // 친이라면 6배
      return Math.ceil(baseScore*6/100)*100;
    else // 자라면 4배
      return Math.ceil(baseScore*4/100)*100;
  }
  else if (modalInfo.status==='tsumo'){ // 쯔모일 때
    if (players[scoringState.whoWin].wind==='東'){ // 이긴사람이 친이라면
      if (who===scoringState.whoWin) // 이겼다면 3배
        return Math.ceil(baseScore*2/100)*100*3;
      else // 졌다면 그대로
        return Math.ceil(baseScore*2/100)*100;
    }
    else{ // 이긴사람이 자라면
      if (who===scoringState.whoWin) // 내가 이겼다면
        return Math.ceil(baseScore*2/100)*100+Math.ceil(baseScore/100)*100*2;
      else if (players[who].wind==='東') // 내가 친이라면 
        return Math.ceil(baseScore*2/100)*100;
      else
        return Math.ceil(baseScore/100)*100;
    }
  }
  return NaN; // 잘못된 경우
}

/**동1국 처음으로 리셋*/
const resetAll = () => {
  // 기록/동기화 없이 다음 대국이나 리셋으로 넘어가더라도 유실되지 않도록 직전 보드 상태를 자동 백업
  if (!isEventMode.value && records.time.length > 1) {
    captureCurrentGameAutoBackup('before_reset');
  }

  let allWinds=["東", "南", "西", "北"];
  while (1<records.time.length){ // 점수기록 지우기
    records.time.pop();
    for (let i=0;i<records.score.length;i++)
      records.score[i].pop();
  }
  records.time[0] = 'ㅤ'; // 첫 번째 열의 종료 구분 문자 원상복구
  while (1<records.riichi.length){ // 리치, 화료, 방총기록 지우기
    records.riichi.pop();
    records.win.pop();
    records.lose.pop();
    if (records.tenpai) records.tenpai.pop();
    if (records.cheat) records.cheat.pop();
    if (records.beolbu) records.beolbu.pop();
    if (records.status) records.status.pop();
    if (records.riichiOrder) records.riichiOrder.pop();
    if (records.dealer) records.dealer.pop();
  }
  for (let i=0;i<records.score.length;i++)
    records.score[i][0]=option.startingScore;
  players.forEach((x) => {
    x.isRiichi=false;
    x.isCheat=false;
    x.beolbuCount=0;
  }); // 리치봉 및 벌칙 상태 초기화
  players.forEach((x) => {x.displayScore=option.startingScore;}); // 점수 설정
  panelInfo.wind="東"; // 장풍 설정
  panelInfo.round=1; // 국 설정
  panelInfo.renchan=0; // 연장 설정
  players.forEach((x, idx) => {x.wind=allWinds[idx];}); // 개인 바람 설정
  panelInfo.riichi=0; // 리치봉 설정

  // 리치 선언자 순서 초기화
  riichiOrder.value = [];

  // 기록 여부 초기화
  isGameSaved.value = false;
  isGameSynced.value = false;
  lastGameRatingDeltas.value = null;
  localStorage.removeItem("is_game_saved");
  localStorage.removeItem("last_game_rating_deltas");

  // 다음 대국을 위한 자동 백업 슬롯 ID 초기화
  currentGameAutoBackupId.value = "";
  lastAutoBackupHash = "";
  localStorage.removeItem(CURRENT_GAME_BACKUP_ID_KEY);
}

/**모달 창 켜기*/
const showModal = (type: string, status?: string) => {
  isPanelMenuOpen.value = false;
  
  if (type === 'result_chart') {
    chartPlayers.value = players.map(p => ({ name: p.name }));
    chartRecords.value = JSON.parse(JSON.stringify(records));
  }

  if (type === 'result_sheet' && !isEventMode.value && records.time.length > 1) {
    captureCurrentGameAutoBackup('result');
  }

  if (
    type === 'backup_archive' &&
    status === 'sheet_games' &&
    googleInfo.isLoggedIn &&
    googleInfo.spreadsheetId &&
    validGoogleSessions.value.length === 0
  ) {
    loadGoogleSessions().catch(() => {});
  }
  
  Object.assign(modalInfo, {
    isOpen: true,
    type: type,
    status: status,
  });
  // 대국 종료 라벨(결과) 세팅은 showModal이 아닌 실제 게임 종료 국 정산 조건문 내부에서 직접 진행하므로 제거합니다.
}

/**모달 창 끄기*/
const hideModal = () => {
  if (modalInfo.type==='set_options'){ // 옵션 설정창이라면 확인
    let arrows=["▼", "▶", "▲", "◀"];
    let cntScore=players.reduce((acc, x) => acc+x.displayScore, panelInfo.riichi*1000); // 현재 총점
    let cntUma=option.rankUma.reduce((acc, x) => acc+x, 0); // 현재 총우마
    for (let i=0;i<players.length;i++){
      if (players[i].name==='') // 이름이 없는 경우
        players[i].name=arrows[i]; // 기본이름으로 추가
    }
    if (option.startingScore*4!==cntScore){ // 시작점수가 변경되었다면
      if (option.startingScore%100!==0 || String(option.startingScore)==='') // 이상한 값이면 롤백
        option.startingScore=cntScore/4;
      else // 아니라면 동1국으로 롤백
        resetAll();
    }
    if (option.startingScore>option.returnScore) // 시작점수가 반환점수보다 큰 경우
      option.returnScore=option.startingScore;
    if (cntUma!==0) // 우마 합계가 0이 아니라면 초기화
      option.rankUma=[20, 10, -10, -20];
  }
  Object.assign(modalInfo, { // 모달창 끄기
    isOpen: false,
    type: "",
    status: "",
  });
  Object.assign(scoringState, { // 점수계산 관련 변수 초기화
    whoWin: -1,
    whoLose: -1,
    whoCheat: -1,
    whoBeolbu: -1,
    isFao: false,
    whoFao: -1,
    inputFan: 0,
    inputBu: 2,
    inputFao: -1,
  });
  players.forEach((x) => { // 승자/패자 및 변동점수 초기화 (현재 국의 beolbuCount는 국 종료 전까지 유지)
    x.deltaScore=0;
    x.isWin=false;
    x.isLose=false;
    x.isTenpai=false;
    x.isNagashi=false;
    x.isCheat=false;
  });
}

/**화살표 버튼 동작 설정*/
const setArrowButton = (status: string, idx: number) => {
  if (status==='win') // 화료 버튼
    players[idx].isWin=!players[idx].isWin;
  else if (status==='lose'){ // 방총 버튼
    if (players[idx].isWin) // 화료한 사람이랑 겹치는 경우 비활성화
      return;
    if (players[idx].isLose===false){ // 방총당한 사람을 바꾸는 경우
      for (let i=0;i<players.length;i++){
        if (i!==idx) // 자신이 아닌 사람들의 체크를 해제
          players[i].isLose=false;
      }
    }
    players[idx].isLose=!players[idx].isLose;
  }
  else if (status==='cheat'){ // 촌보 버튼
    if (scoringState.whoCheat===idx)
      scoringState.whoCheat=-1;
    else
      scoringState.whoCheat=idx;
  }
  else if (status==='beolbu'){ // 벌부 버튼
    if (scoringState.whoBeolbu===idx)
      scoringState.whoBeolbu=-1;
    else
      scoringState.whoBeolbu=idx;
  }
  else if (status==='fao'){ // 책임지불 버튼
    if (scoringState.whoWin===idx || scoringState.whoLose===idx) // 현재 승자 또는 패자와 같을때 비활성화
      return;
    if (scoringState.whoFao===idx)
      scoringState.whoFao=-1;
    else
      scoringState.whoFao=idx;
  }
  else if (status==='tenpai') // 텐파이 버튼
    players[idx].isTenpai=!players[idx].isTenpai;
  else if (status==='nagashi'){ // 유국만관 버튼
    if (players[idx].isNagashi===true)
      players[idx].isNagashi=false;
    else {
      let cntNagashi=players.filter(x => x.isNagashi===true).length;
      if (cntNagashi < 2)
        players[idx].isNagashi=true;
    }
  }
}

/**토글 버튼 동작 설정*/
const setToggleButton = (status: string) => {
  if (status==='isfao') // 점수창 책임지불 OX 토글
    scoringState.isFao=!scoringState.isFao;
  else if (status==='roundmangan') // 절상만관 토글
    option.roundMangan=!option.roundMangan;
  else if (status==='tobi') // 토비 토글
    option.tobi=!option.tobi;
  else if (status==='cheatscore') // 촌보점수 토글
    option.cheatScore=!option.cheatScore;
  else if (status==='endriichi') // 공탁처리 토글
    option.riichiPayout=!option.riichiPayout;
  else if (status==='alwaysshowrank') // 등수 상시 표시 토글
    option.alwaysShowRank=!option.alwaysShowRank;
  else if (status==='sekiorder') // 동점 석순 토글
    option.sekiOrder=!option.sekiOrder;
  else if (status==='powersaving') // 절전 모드 토글
    option.powerSaving=!option.powerSaving;
  else if (status==='ratingdisplay') { // 레이팅 표기 토글 ('side' -> 'top' -> 'off' -> 'side')
    if (option.ratingDisplayMode === 'side') {
      option.ratingDisplayMode = 'top';
    } else if (option.ratingDisplayMode === 'top') {
      option.ratingDisplayMode = 'off';
    } else {
      option.ratingDisplayMode = 'side';
    }
  }
  else if (status==='showeventtimer') { // KNU-NPM 남은시간 표기 토글 (기본 ON)
    showEventTimer.value = !showEventTimer.value;
    try {
      localStorage.setItem('knu_npm_2026_show_timer', showEventTimer.value ? 'true' : 'false');
    } catch {}
  }
}

/**판/부 버튼 동작 설정*/
const setFanBuButton = (status: string, idx: number) => {
  if (status==='fan'){ // 판 체크
    const safeIdx = (isEventMode.value && idx === 8) ? 7 : idx;
    if (safeIdx>=9 && scoringState.inputFan===safeIdx) // 역만일경우 처리
      scoringState.inputFan<14 ? scoringState.inputFan++ : scoringState.inputFan=9;
    else{
      scoringState.isFao=false; // 책임지불 초기화
      scoringState.inputFan=safeIdx;
    }
    scoringState.inputBu=2; // 30부로 초기화
  }
  else if (status==='bu'){ // 부 체크
    if (modalInfo.status==='ron' && idx===0) // 론일때 20부 이하 비활성화
      return;
    else if (scoringState.inputFan===0 && idx<=1) // 1판 25부 이하 비활성화
      return;
    else if (scoringState.inputFan>=4) // 만관 이상일때 부수 비활성화
      return;
    scoringState.inputBu=idx;
  }
  else if (status=='inputfao'){ // 책임지불 점수창
    if (scoringState.inputFan-9<idx) // 입력 판수보다 크면 불가능
      return;
    scoringState.inputFao=idx;
  }
}



/**화료 및 방총 불가능한 경우 반환*/
const checkInvalidStatus = (status: string) => {
  let cntWin=players.filter(x => x.isWin===true).length; // 화료 인원 세기
  let cntLose=players.filter(x => x.isLose===true).length; // 방총 인원 세기
  if (status==='win'){ // 화료일때
    if (cntWin===0 || cntWin===4) // 화료한 사람이 없거나 4명임 (불가능한 경우)
      return;
    showModal('check_player_lose');
  }
  else if (status==='lose'){ // 방총일때
    if (cntWin!==1 && cntLose===0) // 2명 이상 화료했는데 쯔모임 (불가능한 경우)
      return;
    if (!cntLose){ // 쯔모
      scoringState.whoWin=players.findIndex(x => x['isWin']===true); // 승자 찾아서 저장
      showModal('choose_score', 'tsumo');
    }
    else{ // 론
      scoringState.whoLose=players.findIndex(x => x['isLose']===true); // 패자 찾아서 저장
      for (let i=0;i<players.length;i++){
        if (players[(scoringState.whoLose+i)%4].isWin===true){ // 승자 찾아서 저장 (선하네 순서로 탐색)
          scoringState.whoWin=(scoringState.whoLose+i)%4;
          break;
        }
      }
      showModal('choose_score', 'ron');
    }
  }
  else if (status==='fao'){ // 책임지불일때
    scoringState.inputFao=scoringState.inputFan-9;
    if (scoringState.whoFao===-1) // 책임지불할 사람이 없음 (불가능한 경우)
      return;
    if (scoringState.inputFan>=10) // 2배역만 이상이면 점수 선택
      showModal('choose_score_fao', modalInfo.status);
    else
      calculateWin();
  }
  else if (status==='cheat'){ // 촌보일때
    if (scoringState.whoCheat===-1) // 촌보한 사람이 없음 (불가능한 경우)
      return;
    players[scoringState.whoCheat].isCheat = true;
    calculateCheat();
  }
  else if (status==='beolbu'){ // 벌부일때
    if (scoringState.whoBeolbu===-1) // 벌부 지급할 사람이 없음
      return;

    // 김케이 하우스 룰: 동일 국에서 벌부 2회 누적 시 촌보(cheat)로 자동 전환 (벌부 1회 + 촌보 1회 동시 카운트)
    if ((players[scoringState.whoBeolbu].beolbuCount || 0) >= 1) {
      scoringState.whoCheat = scoringState.whoBeolbu;
      players[scoringState.whoCheat].isCheat = true;
      calculateCheat();
      return;
    }
    
    // 1회차 벌부 점수 차이(deltaScore)를 임시 세팅하여 결과창으로 보냄
    for (let i = 0; i < players.length; i++) {
      if (scoringState.whoBeolbu === i) {
        players[i].deltaScore = -1000;
      } else {
        players[i].deltaScore = 0;
      }
    }
    
    // 동그란 원형 점수 변화 확인창으로 이동 (beolbu 상태 유지)
    showModal('show_score', 'beolbu');
  }
  else if (status==='tenpai') // 유국일때
    calculateDraw();
  else if (status==='nagashi') // 유국만관일때
    calculateNagashi();
}

/**화료 점수계산*/
const calculateWin = () => {
  if (modalInfo.status==='tsumo'){ // 쯔모
    if (scoringState.isFao===false){
      for (let i=0;i<players.length;i++){
        if (i===scoringState.whoWin) // 승자
          players[i].deltaScore+=calculateScore(i)+panelInfo.riichi*1000+panelInfo.renchan*300;
        else // 패자
          players[i].deltaScore-=calculateScore(i)+panelInfo.renchan*100;
      }
    }
    else{ // 책임지불시
      let tmp=scoringState.inputFan;
      scoringState.inputFan=scoringState.inputFao+9; // 책임지불할 점수
      players[scoringState.whoWin].deltaScore+=calculateScore(scoringState.whoWin)+panelInfo.riichi*1000+panelInfo.renchan*300;
      players[scoringState.whoFao].deltaScore-=calculateScore(scoringState.whoWin)+panelInfo.renchan*300;
      scoringState.inputFan=tmp-scoringState.inputFao-1; // 롤백
      if (scoringState.inputFan>=9){ // 다른사람도 여전히 지불해야 하는 경우
        for (let i=0;i<players.length;i++){
          if (i===scoringState.whoWin) // 승자
            players[i].deltaScore+=calculateScore(i);
          else // 패자
            players[i].deltaScore-=calculateScore(i);
        }
      }
    }
    showModal('show_score', 'tsumo');
  }
  else if (modalInfo.status==='ron'){ // 론
    let firstWinner=-1, chkFinish=false;
    for (let i=1;i<players.length;i++){
      if (players[(scoringState.whoLose+i)%4].isWin===true){
        firstWinner=(scoringState.whoLose+i)%4; // 선하네 판별
        break;
      }
    }
    if (firstWinner===scoringState.whoWin) { // 승자+선하네
      players[scoringState.whoWin].deltaScore+=calculateScore(scoringState.whoWin)+panelInfo.riichi*1000+panelInfo.renchan*300;
      players[scoringState.whoLose].deltaScore-=calculateScore(scoringState.whoLose)+panelInfo.renchan*300;
    }
    else{ // 나머지 승자
      players[scoringState.whoWin].deltaScore+=calculateScore(scoringState.whoWin);
      players[scoringState.whoLose].deltaScore-=calculateScore(scoringState.whoLose);
    }
    if (scoringState.isFao===true){ // 책임지불시 절반 지불
      scoringState.inputFan=scoringState.inputFao+9; // 책임지불할 점수
      players[scoringState.whoLose].deltaScore+=Math.floor(calculateScore(scoringState.whoLose)/2);
      players[scoringState.whoFao].deltaScore-=Math.floor(calculateScore(scoringState.whoLose)/2);
    }
    for (let i=1;i<players.length;i++){
      if ((scoringState.whoWin+i)%4===scoringState.whoLose){ // 1바퀴를 모두 돌았을때
        chkFinish=true;
        break;
      }
      else if (players[(scoringState.whoWin+i)%4].isWin===true){ // 다음 승자가 남아있을때
        scoringState.whoWin=(scoringState.whoWin+i)%4; // 현재 승자 변경
        scoringState.isFao=false;
        scoringState.whoFao=-1;
        scoringState.inputFan=0;
        scoringState.inputBu=2;
        showModal('choose_score', 'ron'); // 다음 승자 점수 입력
        break;
      }
    }
    if (chkFinish) // 모든 승자의 점수를 체크했다면
      showModal('show_score', 'ron');
  }
}

/**유국 점수계산*/
const calculateDraw = () => {
  players.forEach((x) => {x.isTenpai||=x.isRiichi;}); // 리치자 텐파이로 변경
  let cntTenpai=players.filter(x => x.isTenpai===true).length; // 총 텐파이 인원
  if (0<cntTenpai && cntTenpai<4){ //올텐파이나 올노텐이 아니라면
    for (let i=0;i<players.length;i++){
      if (players[i].isTenpai===true) // 텐파이라면
        players[i].deltaScore=3000/cntTenpai; // 3000 나눠서 획득
      else
        players[i].deltaScore=-3000/(players.length-cntTenpai); 
    }
  }
  showModal('show_score', 'normal_draw');
}

/**유국만관 점수계산*/
const calculateNagashi = () => {
  players.forEach((x) => {x.isTenpai||=x.isRiichi;}); // 리치자 텐파이로 변경

  // 1. 변동점수 초기화
  players.forEach((x) => {
    x.deltaScore=0;
  });

  // 2. 동가부터 반시계 방향(동->남->서->북) 순으로 유국만관 달성자 정렬
  const windOrder = ["東", "南", "西", "北"];
  const nagashiPlayers: PlayerInterface[] = [];
  windOrder.forEach(w => {
    const p = players.find(x => x.wind === w);
    if (p && p.isNagashi === true) {
      nagashiPlayers.push(p as PlayerInterface);
    }
  });

  // 3. 만관쯔모 차례대로 한 것으로 점수 합산
  nagashiPlayers.forEach(winner => {
    if (winner.wind === "東") {
      // 오야 유국만관: 4000 All
      players.forEach(p => {
        if (p === winner) {
          p.deltaScore += 12000;
        } else {
          p.deltaScore -= 4000;
        }
      });
    } else {
      // 자 유국만관: 오야(동가)한테 4000, 다른 자한테 2000
      players.forEach(p => {
        if (p === winner) {
          p.deltaScore += 8000;
        } else if (p.wind === "東") {
          p.deltaScore -= 4000;
        } else {
          p.deltaScore -= 2000;
        }
      });
    }
  });

  showModal('show_score', 'normal_draw');
}

/**촌보 점수계산*/
const calculateCheat = () => {
  // KNU-NPM 이벤트 전용: 인게임 점수(-3000올/만관)를 차감하지 않고 누적 포인트에서 -20pt 차감
  if (isEventMode.value && activeEventMatch.value) {
    for (let i = 0; i < players.length; i++) {
      players[i].deltaScore = 0;
    }
    showModal('show_score', 'cheat');
    return;
  }

  if (option.cheatScore===true){ // 만관 지불
    for (let i=0;i<players.length;i++){
      if (scoringState.whoCheat===i){
        if (players[i].wind==='東') // 친일경우
          players[i].deltaScore=-12000;
        else
          players[i].deltaScore=-8000;
      }
      else{
        if (players[i].wind==='東' || players[scoringState.whoCheat].wind==='東') //촌보자가 친이거나 내가 친일때
          players[i].deltaScore=4000;
        else
          players[i].deltaScore=2000;
      }
    }
  }
  else{ // 3000점씩 지불 
    for (let i=0;i<players.length;i++){
      if (scoringState.whoCheat===i)
        players[i].deltaScore=-9000;
      else
        players[i].deltaScore=3000;
    }
  }
  showModal('show_score', 'cheat');
}

/**국 결과값 처리*/
const saveRound = () => {
  let status = modalInfo.status;
  if (status === 'beolbu') {
    // 벌부 최종 적용: 벌부 낸 플레이어 카운트 1 증가, 점수 차감 및 공탁 리치봉 개수 1 증가
    if (scoringState.whoBeolbu >= 0 && scoringState.whoBeolbu < players.length) {
      players[scoringState.whoBeolbu].beolbuCount = (players[scoringState.whoBeolbu].beolbuCount || 0) + 1;
    }
    panelInfo.riichi++;
    // 모달 오버레이를 즉시 닫아 점수 감소 연출 중 화면이 어둡게 유지되지 않도록 조치
    modalInfo.isOpen = false;
    modalInfo.type = "";
    modalInfo.status = "";
    changeScores(panelInfo.riichi, () => {
      // 대국 계속 진행하므로 점수 연출 완료 후 상태 초기화
      hideModal();
    });
    return;
  }

  // 새 라운드 점수가 기록되기 시작하면 등록 완료 플래그를 완전히 해제하여 저장이 가능하도록 락 해제
  isGameSaved.value = false;
  isGameSynced.value = false;
  lastGameRatingDeltas.value = null;
  localStorage.removeItem("is_game_saved");
  localStorage.removeItem("last_game_rating_deltas");
  
  let chinIdx = players.findIndex(x => x['wind']==='東');
  let isChinWin = players[chinIdx].isWin;
  let isChinTenpai = players[chinIdx].isTenpai;

  // 1.5. 친의 연장(Renchan) 여부 미리 계산
  let isRenchan = false;
  if (status === 'tsumo' || status === 'ron') {
    if (isChinWin) {
      isRenchan = true;
    }
  } else if (status === 'normal_draw') {
    if (isChinTenpai) {
      isRenchan = true;
    }
  } else if (status === 'special_draw') {
    isRenchan = true;
  }

  // 1.6. 리치봉 타겟 값 계산 (수거 여부에 따른 동적 카운트다운용)
  let targetRiichi = panelInfo.riichi;

  if (status === 'tsumo' || status === 'ron') {
    targetRiichi = 0;
  }

  if (status==='cheat'){ // 촌보의 경우 현 국의 리치봉 및 벌부 공탁금 반환
    if (scoringState.whoCheat >= 0 && scoringState.whoCheat < players.length) {
      players[scoringState.whoCheat].isCheat = true;
    }
    for (let i=0;i<players.length;i++){
      if (players[i].isRiichi===true){
        players[i].displayScore+=1000;
        players[i].isRiichi=false;
        panelInfo.riichi = Math.max(0, panelInfo.riichi - 1);
      }
      if ((players[i].beolbuCount || 0) > 0){
        players[i].displayScore += players[i].beolbuCount * 1000;
        panelInfo.riichi = Math.max(0, panelInfo.riichi - players[i].beolbuCount);
      }
    }
    targetRiichi = panelInfo.riichi;
  }

  // 점수 기록창에 기록 남기기 (동기적 기록)
  for (let i=0;i<players.length;i++){ // 점수 기록창에 점수 기록
    const prevScore = records.score[i][records.score[i].length - 1]; // 이전 국 종료 점수
    const currScore = players[i].displayScore + players[i].deltaScore; // 이번 국 종료 점수
    const trueDelta = currScore - prevScore; // 리치봉 정산 등이 완벽히 끝난 진짜 실제 득실 변동량

    records.score[i].push(trueDelta);
    records.score[i].push(currScore);
  }
  records.time.push(panelInfo.wind+panelInfo.round+'局 '+panelInfo.renchan+'本場'); // 점수 기록창에 국+본장 기록
  records.time.push('ㅤ');
  records.riichi.push(players.map(x => x.isRiichi)); // 리치 기록에 추가
  records.win.push(players.map(x => x.isWin)); // 화료 기록에 추가
  records.lose.push(players.map(x => x.isLose)); // 방총 기록에 추가

  // 통계 전용 데이터 기록
  if (!records.tenpai) records.tenpai = [[false, false, false, false]];
  if (!records.cheat) records.cheat = [[false, false, false, false]];
  if (!records.beolbu) records.beolbu = [[0, 0, 0, 0]];
  if (!records.status) records.status = ["initial"];
  if (!records.riichiOrder) records.riichiOrder = [[]];
  if (!records.dealer) records.dealer = [0];

  records.tenpai.push(players.map(x => x.isTenpai));
  records.cheat.push(players.map(x => Boolean(x.isCheat)));
  records.beolbu.push(players.map(x => Number(x.beolbuCount || 0)));
  records.status.push(status);
  records.riichiOrder.push([...riichiOrder.value]);
  records.dealer.push(chinIdx);

  // 리치 선언 순서 초기화
  riichiOrder.value = [];

  // 국 기록 직후 동기적으로 1차 자동 백업 (애니메이션 중 앱 종료 대비)
  captureCurrentGameAutoBackup('round');

  // 점수 변동 이펙트 애니메이션 실행 (완료 후 연장/서입/게임 종료 분기 수행)
  changeScores(targetRiichi, () => {
    // 0) 촌보(Chombo) 무효국 처리: 없었던 판으로 간주하므로 국, 오야, 본장 고정 및 게임 종료 조건(들통 포함) 일체 적용 배제!
    if (status === 'cheat') {
      if (isEventMode.value && activeEventMatch.value) {
        const pen = Math.abs(activeEventMatch.value.config.chomboPenalty ?? 20);
        triggerToast(
          eventLocale.value === 'ja'
            ? `チョンボ記録：累計ポイントから -${pen}pt（持ち点変動なし）`
            : eventLocale.value === 'ko'
              ? `촌보 기록: 누적 포인트 -${pen}pt 차감 (인게임 점수 변동 없음)`
              : `Chombo recorded: -${pen}pt from cumulative points (no table score change)`
        );
        persistEventScorerSessionToLocal();
        syncEventLiveCheckpoint(false);
      }
      console.log("촌보 무효국 처리: 국, 본장, 오야 위치를 그대로 유지합니다.");
      return;
    }

    // 1) 들통(tobi) 여부 검증
    let hasTobi = option.tobi && players.some(p => p.displayScore < 0);
    if (hasTobi) {
      if (records.time.length > 0 && records.time[records.time.length - 1] === 'ㅤ') {
        records.time[records.time.length - 1] = '결과';
      }
      showModal('result_sheet');
      return;
    }

    let curWind = panelInfo.wind;
    let curRound = panelInfo.round;

    // 3) 남4국 / 서풍전 연장 및 종료 조건 분기
    if (curWind === '南' && curRound === 4) {
      if (isEventMode.value) {
        // KNU-NPM 이벤트 규칙: 화료톱·텐파이톱 없음 & 서입 없음
        // 오야 화료 / 오야 텐파이 시 무조건 남4국 연장 (단, 제한시간 만료 시 수동 경기 종료 선택창 노출)
        if (isRenchan) {
          panelInfo.renchan++;
          if (status === 'tsumo' || status === 'ron') {
            panelInfo.riichi = 0;
          }
          persistEventScorerSessionToLocal();
          syncEventLiveCheckpoint(false);
          if (isEventTimeLimitExpiredNow()) {
            isTimeUpFinishPromptOpen.value = true;
          }
        } else {
          if (status === 'tsumo' || status === 'ron') {
            panelInfo.riichi = 0;
          }
          if (records.time.length > 0 && records.time[records.time.length - 1] === 'ㅤ') {
            records.time[records.time.length - 1] = '결과';
          }
          persistEventScorerSessionToLocal();
          syncEventLiveCheckpoint(false);
          showModal('result_sheet');
        }
      } else if (isRenchan) {
        // 오야 1위 & 반환점 이상 시 아가리야메/텐파이야메 종료 조건 검증 (단, 특수유국은 제외)
        let oyaRank = 1;
        if (option.sekiOrder) {
          oyaRank = players.filter((x, idx) => x.displayScore > players[chinIdx].displayScore || (x.displayScore === players[chinIdx].displayScore && idx < chinIdx)).length + 1;
        } else {
          oyaRank = players.filter(x => x.displayScore > players[chinIdx].displayScore).length + 1;
        }
        let isOyaFirst = (oyaRank === 1);
        let isOyaAboveReturn = players[chinIdx].displayScore >= option.returnScore;
        let isAgariOrTenpaiYame = isOyaFirst && isOyaAboveReturn && (status === 'tsumo' || status === 'ron' || status === 'normal_draw');

        if (isAgariOrTenpaiYame) {
          if (records.time.length > 0 && records.time[records.time.length - 1] === 'ㅤ') {
            records.time[records.time.length - 1] = '결과';
          }
          showModal('result_sheet');
        } else {
          // 친 연장 시에는 남4국 유지 및 연장봉 추가
          panelInfo.renchan++;
          if (status === 'tsumo' || status === 'ron') {
            panelInfo.riichi = 0;
          }
        }
      } else {
        // 친 연장 실패 시: 반환점수를 넘은 사람이 있는지 검증
        let hasPlayerAboveReturn = players.some(p => p.displayScore >= option.returnScore);
        if (hasPlayerAboveReturn) {
          // 반환점수를 넘은 사람이 있으면 서입 없이 게임 종료
          if (records.time.length > 0 && records.time[records.time.length - 1] === 'ㅤ') {
            records.time[records.time.length - 1] = '결과';
          }
          showModal('result_sheet');
        } else {
          // 반환점수를 넘은 사람이 없으면 서입 (서1국 진입)
          changeWindsAndRounds();
          panelInfo.renchan = (status === 'normal_draw') ? panelInfo.renchan + 1 : 0;
          if (status === 'tsumo' || status === 'ron') {
            panelInfo.riichi = 0;
          }
        }
      }
    } else if (curWind === '西') {
      if (isRenchan) {
        // 오야 1위 & 반환점 이상 시 아가리야메/텐파이야메 종료 조건 검증 (단, 특수유국은 제외)
        let oyaRank = 1;
        if (option.sekiOrder) {
          oyaRank = players.filter((x, idx) => x.displayScore > players[chinIdx].displayScore || (x.displayScore === players[chinIdx].displayScore && idx < chinIdx)).length + 1;
        } else {
          oyaRank = players.filter(x => x.displayScore > players[chinIdx].displayScore).length + 1;
        }
        let isOyaFirst = (oyaRank === 1);
        let isOyaAboveReturn = players[chinIdx].displayScore >= option.returnScore;
        let isAgariOrTenpaiYame = isOyaFirst && isOyaAboveReturn && (status === 'tsumo' || status === 'ron' || status === 'normal_draw');

        if (isAgariOrTenpaiYame) {
          if (records.time.length > 0 && records.time[records.time.length - 1] === 'ㅤ') {
            records.time[records.time.length - 1] = '결과';
          }
          showModal('result_sheet');
        } else {
          // 서풍전 친 연장 시 서입 국 유지 및 연장봉 추가
          panelInfo.renchan++;
          if (status === 'tsumo' || status === 'ron') {
            panelInfo.riichi = 0;
          }
        }
      } else {
        // 친 연장 실패 시: 반환점수를 넘은 사람이 있는지 검증
        let hasPlayerAboveReturn = players.some(p => p.displayScore >= option.returnScore);
        if (hasPlayerAboveReturn || curRound === 4) {
          // 반환점수를 넘은 사람이 있거나 서4국이 끝나면 게임 종료
          if (records.time.length > 0 && records.time[records.time.length - 1] === 'ㅤ') {
            records.time[records.time.length - 1] = '결과';
          }
          showModal('result_sheet');
        } else {
          // 다음 서국으로 진행
          changeWindsAndRounds();
          panelInfo.renchan = (status === 'normal_draw') ? panelInfo.renchan + 1 : 0;
          if (status === 'tsumo' || status === 'ron') {
            panelInfo.riichi = 0;
          }
        }
      }
    } else {
      // 일반적인 국 (동풍전 및 남1~남3국)
      if (isRenchan) {
        panelInfo.renchan++;
      } else {
        changeWindsAndRounds();
        panelInfo.renchan = (status === 'normal_draw') ? panelInfo.renchan + 1 : 0;
      }
      if (status === 'tsumo' || status === 'ron') {
        panelInfo.riichi = 0;
      }
      if (isEventMode.value && activeEventMatch.value) {
        persistEventScorerSessionToLocal();
        syncEventLiveCheckpoint(false);
        // 50분 경과 후 화료/유국 완료 시 자동 강제종료 대신 수동 경기 종료 선택창 노출
        if (isEventTimeLimitExpiredNow()) {
          isTimeUpFinishPromptOpen.value = true;
        }
      }
    }
    // 점수·국·본장 전환이 완료된 최종 상태로 자동 백업 갱신
    captureCurrentGameAutoBackup('round');
  });

  players.forEach((x) => {
    x.isRiichi=false;
    x.isCheat=false;
    x.beolbuCount=0;
  }); // 리치봉 수거 및 현 국 벌칙 상태 초기화
  hideModal(); // 모달 창 끄기
}

/**주사위 굴리기*/
const rollDice = () => {
  let timecnt=0;
  dice.wallDirection=[false, false, false, false]; // 패산 떼는 방향 초기화
  let roll=setInterval(() => { // 시간에 따라 반복
    dice.value[0]=getSecureRandomInt(6)+1;
    dice.value[1]=getSecureRandomInt(6)+1;
    timecnt++;
    if (timecnt>=10){
        clearInterval(roll);
        dice.wallDirection[(dice.value[0]+dice.value[1]-1)%4]=true; // 패산 떼는 방향 표시
    }
  }, 50); // 0.05초 * 10번 = 0.5초동안 실행
}

/**점수 기록 복사*/
const copyRecord = () => {
  let str=t('resultSheet.name')+'\t';
  for (let i=0;i<players.length;i++)
    str+=players[i].name+'\t'; // 이름 복사
  str+='\n';
  for (let i=0;i<records.time.length;i++){
    if (records.time[i]!=="ㅤ") // 공백 제거
      str+=records.time[i]; // 라운드 복사
    str+='\t';
    for (let j=0;j<records.score.length;j++){
      if (records.score[j][i]!==0 || i%2===0) // 0점 이동 제거
        str+=String(records.score[j][i]); // 점수 복사
      str+='\t';
    }
    str+='\n';
  }
  navigator.clipboard.writeText(str); // 클립보드로 복사
  showModal(t('comments.copyRecord'));
}

/**해당 국으로 롤백하기*/
const rollbackRecord = (idx: number) => {
  let allWinds=["東", "南", "西", "北"];
  let arr=records.time[idx].match(/[\u4e00-\u9fff]|\d+|\S/g)!; // 시간 값 분리
  let sumScore=0;
  while (idx<records.time.length){ // 점수기록 지우기
    records.time.pop();
    for (let i=0;i<records.score.length;i++)
      records.score[i].pop();
  }
  while (Math.floor(idx/2)+1<records.riichi.length){ // 리치, 화료, 방총기록 지우기
    records.riichi.pop();
    records.win.pop();
    records.lose.pop();
    if (records.tenpai) records.tenpai.pop();
    if (records.cheat) records.cheat.pop();
    if (records.beolbu) records.beolbu.pop();
    if (records.status) records.status.pop();
    if (records.riichiOrder) records.riichiOrder.pop();
    if (records.dealer) records.dealer.pop();
  }
  players.forEach((x) => {
    x.isRiichi=false;
    x.isCheat=false;
    x.beolbuCount=0;
  }); // 리치봉 및 벌칙 상태 초기화
  for (let i=0;i<records.score.length;i++){
    players[i].displayScore=Number(records.score[i][records.score[i].length-1]); // 점수 설정
    sumScore+=players[i].displayScore;
  }
  panelInfo.wind=arr[0]; // 장풍 설정
  panelInfo.round=Number(arr[1]); // 국 설정
  panelInfo.renchan=Number(arr[3]); // 연장 설정
  for (let i=1;i<panelInfo.round;i++)
    allWinds.unshift(allWinds.pop()!); // 현재 바람 세기
  players.forEach((x, idx) => {x.wind=allWinds[idx];}); // 개인 바람 설정
  panelInfo.riichi=Math.floor((option.startingScore*4-sumScore)/1000); // 리치봉 설정
  riichiOrder.value = [];
  if (isEventMode.value && activeEventMatch.value) {
    persistEventScorerSessionToLocal();
    syncEventLiveCheckpoint(false);
  } else if (records.time.length > 1) {
    captureCurrentGameAutoBackup('rollback');
  }
  hideModal(); // 모달 창 끄기
}

const isManualLogin = ref(false);
const isSyncPending = ref(false);
const isRestorePending = ref("");
let tokenResolve: (() => void) | null = null;

// 구글 토큰 수령 시 콜백
const onGoogleTokenReceived = async (_token: string, expiresIn: number = 3600) => {
  googleInfo.isLoggedIn = true;
  googleInfo.syncMode = "google";
  localStorage.setItem("sync_mode", "google");

  const keep = localStorage.getItem("keep_logged_in") !== "false";
  if (keep) {
    localStorage.setItem("keep_logged_in", "true");
    localStorage.setItem("google_access_token", _token);
    const expiresAt = Date.now() + Math.max(expiresIn - 60, 300) * 1000;
    localStorage.setItem("google_token_expires_at", expiresAt.toString());
  }

  setupAutoRefreshTimer();

  if (tokenResolve) {
    tokenResolve();
    tokenResolve = null;
  }

  if (isSyncPending.value) {
    isSyncPending.value = false;
    setTimeout(() => {
      syncLocalDataToGoogle();
    }, 500);
  }

  if (isRestorePending.value) {
    const titleToLoad = isRestorePending.value;
    isRestorePending.value = "";
    setTimeout(() => {
      loadExistingSession(titleToLoad);
    }, 500);
  }

  if (isManualLogin.value) {
    isManualLogin.value = false;
    
    // 스프레드시트 ID가 없으면, 데이터 로드를 생략하고 주소 입력 모달을 즉시 띄움 (모바일 제스처 체인 유지)
    if (!googleInfo.spreadsheetId) {
      triggerToast("로그인 완료! 스프레드시트 주소를 입력해 주세요.");
      tempPromptSpreadsheetUrl.value = "";
      isShowSpreadsheetIdPrompt.value = true;
      return;
    }
    
    // 로딩 진행바 팝업 켜기
    isSaving.value = true;
    syncLoaderTitle.value = "구글 스프레드시트 데이터 불러오는 중...";
    syncProgress.value = 10;

    try {
      // 1. 스프레드시트 필수 구조 검증 (35%)
      syncProgress.value = 35;
      if (googleInfo.spreadsheetId) {
        const isValid = await verifySpreadsheetStructures(googleInfo.spreadsheetId);
        if (!isValid) {
          googleInfo.memberList = [];
          googleInfo.todayMembers = [];
          isSaving.value = false;
          return;
        }
      }

      // 2. 구글 스프레드시트 서식 동기화 (70%)
      syncProgress.value = 70;
      try {
        await syncStatsSheetFormatting(googleInfo.spreadsheetId);
      } catch (selfHealingErr) {
        console.warn("스프레드시트 서식 동기화 중 오류 (무시 가능):", selfHealingErr);
      }

      // 3. 전체 멤버 목록 로드 (85%)
      syncProgress.value = 85;
      await loadMemberList();

      // 4. 전체 멤버별 통계 로드 (95%)
      syncProgress.value = 95;
      try {
        const stats = await fetchMemberStats(googleInfo.spreadsheetId);
        googleMemberStats.value = stats;
      } catch (statsErr) {
        console.warn("로그인 시 통계 로드 실패:", statsErr);
      }

      // 4. 로드 완수 (100%)
      syncProgress.value = 100;

      // 0.5초 대기 후 로더를 닫고 토스트 및 회차 선택 분기 팝업 기동
      setTimeout(async () => {
        isSaving.value = false;
        triggerToast("로그인 완료!");
        await loadGoogleSessions();
        isShowSessionChoosePopup.value = true;
      }, 500);

    } catch (err) {
      console.error("로그인 후 스프레드시트 정보 로드 중 에러:", err);
      isSaving.value = false;
      showErrorModal("스프레드시트 정보 로드 실패", err);
    }
    return;
  }

  if (googleInfo.spreadsheetId) {
    const isValid = await verifySpreadsheetStructures(googleInfo.spreadsheetId);
    if (!isValid) {
      googleInfo.memberList = [];
      googleInfo.todayMembers = [];
      return;
    }
  }

  await loadMemberList();
  await loadTodayMembers();

  // 자동 로그인 완료 직후 전체 기간 통계 동기화
  if (googleInfo.spreadsheetId) {
    try {
      const stats = await fetchMemberStats(googleInfo.spreadsheetId);
      googleMemberStats.value = stats;
    } catch (e) {
      console.warn("자동 로그인 후 통계 로드 실패:", e);
    }
  }
};

// 토큰의 유효성을 보장하며, 만료 시 백그라운드 무인 갱신 시도
const ensureValidToken = async (): Promise<void> => {
  const keep = localStorage.getItem("keep_logged_in") !== "false";
  const token = localStorage.getItem("google_access_token");
  const expiresAt = Number(localStorage.getItem("google_token_expires_at") || 0);

  // 1. 이미 유효한 Google OAuth 토큰(ya29.*)이 있는 경우 (만료 1분 이상 남음)
  if (keep && token && token.startsWith("ya29.") && Date.now() < (expiresAt - 60 * 1000)) {
    setGapiAccessToken(token);
    return;
  }

  // 2. 만료되었거나 임박했으나, Worker URL + Refresh Cipher가 있는 경우 즉시 백그라운드 갱신
  if (googleInfo.workerUrl && localStorage.getItem("google_refresh_cipher")) {
    const cipher = localStorage.getItem("google_refresh_cipher")!;
    console.log("Worker를 통한 백그라운드 토큰 갱신 시도...");
    try {
      const res = await refreshAccessTokenViaWorker(googleInfo.workerUrl, cipher);
      if (res && res.access_token && res.gapi_valid !== false && String(res.access_token).startsWith("ya29.")) {
        localStorage.setItem("google_access_token", res.access_token);
        const newExpiresAt = Date.now() + Math.max((res.expires_in || 3600) - 60, 300) * 1000;
        localStorage.setItem("google_token_expires_at", newExpiresAt.toString());
        setGapiAccessToken(res.access_token);
        console.log("Worker를 통한 구글 토큰 백그라운드 자동 갱신 완료.");
        return;
      }
    } catch (workerErr) {
      console.warn("Worker 토큰 갱신 실패, 기본 재인증 방식으로 전환:", workerErr);
    }
  }

  // 3. Worker가 없거나 갱신 실패한 경우
  if (typeof window.gapi !== 'undefined' && window.gapi.client) {
    window.gapi.client.setToken(null);
  }
  throw new Error("No active Google session found or token expired.");
};

// 멤버 목록 로드
const loadMemberList = async () => {
  if (googleInfo.syncMode !== 'google' || !googleInfo.isLoggedIn || !googleInfo.spreadsheetId) return;
  try {
    await ensureValidToken();
    const list = await fetchMemberList(googleInfo.spreadsheetId);
    googleInfo.memberList = list;
  } catch (err) {
    console.error("멤버 목록 로드 실패:", err);
  }
};

// 오늘의 대국 참여 멤버 로드
const loadTodayMembers = async () => {
  if (googleInfo.syncMode !== 'google' || !googleInfo.isLoggedIn || !googleInfo.spreadsheetId) return;
  // 회차 미연동 상태에서는 시트 멤버를 임의로 긁어오거나 회차를 자동 생성하지 않음
  if (!currentSessionSheetName.value) return;
  try {
    await ensureValidToken();
    const sessionSheetName = currentSessionSheetName.value;
    const pointsMap = await fetchSessionMembers(googleInfo.spreadsheetId, sessionSheetName);
    googleInfo.todayMembers = Object.keys(pointsMap);
  } catch (err) {
    console.error("오늘의 멤버 로드 실패:", err);
  }
};

// 전체 명단에 신규 멤버 등록
const addNewMember = async (name: string) => {
  // 구글 연동 모드인 경우 구글 시트에 멤버 추가
  if (googleInfo.syncMode === 'google' && googleInfo.isLoggedIn && googleInfo.spreadsheetId) {
    try {
      await ensureValidToken();
      await addNewMembersToDb(googleInfo.spreadsheetId, [name]);
      await loadMemberList();
    } catch (err) {
      console.error("신규 멤버 구글 시트 등록 실패:", err);
      const confirmLogin = await showConfirm("구글 로그인 세션이 만료되었습니다.\n세션을 연장하고 멤버를 등록하기 위해 다시 로그인하시겠습니까?");
      if (confirmLogin) {
        isManualLogin.value = false;
        googleLogin();
      }
    }
    return;
  }

  // 로컬 모드인 경우 오프라인 리스트 갱신
  try {
    const offlineListRaw = localStorage.getItem("offline_member_list") || "[]";
    const offlineList: string[] = JSON.parse(offlineListRaw);
    if (!offlineList.includes(name)) {
      offlineList.push(name);
      localStorage.setItem("offline_member_list", JSON.stringify(offlineList));
    }
  } catch (e) {
    console.warn("오프라인 멤버 추가 실패:", e);
  }
};

// 전체 명단에서 멤버 영구 삭제
const deleteMember = async (name: string) => {
  const hasPlayed = todayGamesHistory.some(game => game.results.some((r: any) => r.name === name));
  if (hasPlayed) {
    alert("오늘 대국을 진행한 플레이어는 삭제할 수 없습니다.");
    return;
  }
  
  const offlineListRaw = localStorage.getItem("offline_member_list") || "[]";
  try {
    const offlineList: string[] = JSON.parse(offlineListRaw);
    const filtered = offlineList.filter(n => n !== name);
    localStorage.setItem("offline_member_list", JSON.stringify(filtered));
  } catch (e) {
    console.warn("오프라인 멤버 삭제 실패:", e);
  }

  if (googleInfo.syncMode === 'google' && googleInfo.isLoggedIn && googleInfo.spreadsheetId) {
    try {
      await ensureValidToken();
      await deleteMemberFromDb(googleInfo.spreadsheetId, name);
      await loadMemberList();
    } catch (err) {
      console.error("구글 시트 멤버 삭제 실패:", err);
      const confirmLogin = await showConfirm("구글 로그인 세션이 만료되었습니다.\n세션을 연장하고 멤버를 삭제하기 위해 다시 로그인하시겠습니까?");
      if (confirmLogin) {
        isManualLogin.value = false;
        googleLogin();
      }
    }
  }
  
  googleInfo.todayMembers = googleInfo.todayMembers.filter(n => n !== name);
  localStorage.setItem("today_members", JSON.stringify(googleInfo.todayMembers));
};

// 오늘의 멤버 풀 저장 및 구글 시트 동기화 (멤버 변경 감지 시 마이그레이션 & 자동 백업 지원)
const saveTodayMembersPool = async (names: string[]) => {
  const oldMembers = [...googleInfo.todayMembers];
  const isDifferent = oldMembers.length > 0 && (
    oldMembers.length !== names.length ||
    names.some(n => !oldMembers.includes(n)) ||
    oldMembers.some(n => !names.includes(n))
  );

  // 로컬 모드이거나 로그인 상태가 아니라면 로컬 상태만 갱신
  if (googleInfo.syncMode !== 'google' || !googleInfo.isLoggedIn || !googleInfo.spreadsheetId) {
    googleInfo.todayMembers = [...names];
    localStorage.setItem("today_members", JSON.stringify(names));
    return;
  }

  try {
    await ensureValidToken();
    const sessionSheetName = await getOrInitSessionSheetName();

    if (isDifferent) {
      const confirmMsg = todayGamesHistory.length > 0
        ? `참석 멤버 구성이 변경되었습니다.\n(기존 ${oldMembers.length}명: ${oldMembers.join(', ')} → 변경 ${names.length}명: ${names.join(', ')})\n\n새 인원수에 맞추어 시트 마이그레이션을 진행하시겠습니까?\n- 기존 시트는 자동 백업 보존됩니다.\n- 이전까지 진행된 대국 기록은 새 시트로 온전히 유지됩니다.`
        : `참석 멤버 구성이 변경되었습니다.\n(기존 ${oldMembers.length}명 → 변경 ${names.length}명)\n\n새 인원수에 맞추어 시트 템플릿을 재구성하시겠습니까?`;

      const confirmed = await showConfirm(confirmMsg);
      if (!confirmed) {
        return;
      }

      isSaving.value = true;
      syncLoaderTitle.value = "시트 마이그레이션 & 자동 백업 진행 중...";
      syncProgress.value = 30;

      const backupTitle = await migrateSessionSheetToNewMembers(
        googleInfo.spreadsheetId,
        sessionSheetName,
        oldMembers,
        names,
        todayGamesHistory
      );

      googleInfo.todayMembers = [...names];
      localStorage.setItem("today_members", JSON.stringify(names));
      syncProgress.value = 100;
      triggerToast(`시트 마이그레이션 완료 (백업: ${backupTitle})`, "success");
      return;
    }

    // 변경이 없거나 최초 생성인 경우 기본 생성 및 저장 수행
    googleInfo.todayMembers = [...names];
    localStorage.setItem("today_members", JSON.stringify(names));
    await createSessionSheetIfNotExist(googleInfo.spreadsheetId, sessionSheetName, names);
    await saveSessionMembers(googleInfo.spreadsheetId, sessionSheetName, names);
  } catch (err: any) {
    console.error("오늘의 멤버 풀 저장 실패:", err);
    if (isGoogleAuthError(err)) {
      triggerToast("멤버 풀 저장 실패: 로그인 문제일 수 있습니다. 상단 메뉴에서 재로그인 해주세요.", "error");
    } else {
      triggerToast(`멤버 풀 저장 실패: ${err?.message || err}`, "error");
    }
  } finally {
    isSaving.value = false;
  }
};

// 백업 시트 복원 핸들러
const handleRestoreSessionBackup = async (backup: SessionMigrationBackup) => {
  if (!googleInfo.isLoggedIn || !googleInfo.spreadsheetId) {
    alert("구글 로그인이 필요합니다.");
    return;
  }
  const confirmed = await showConfirm(
    `백업 시트 '${backup.backupSheetTitle}'를 복원하시겠습니까?\n\n- 현재 세션 시트가 백업 시점의 상태로 복원됩니다.\n- 당시 멤버 명단(${backup.oldMembers.join(', ')})으로 복원됩니다.`
  );
  if (!confirmed) return;

  isSaving.value = true;
  syncLoaderTitle.value = "백업 시트 복원 진행 중...";
  syncProgress.value = 40;

  try {
    await ensureValidToken();
    await restoreSessionSheetFromBackup(googleInfo.spreadsheetId, backup);
    googleInfo.todayMembers = [...backup.oldMembers];
    localStorage.setItem("today_members", JSON.stringify(backup.oldMembers));
    syncProgress.value = 100;
    triggerToast("백업 시트가 성공적으로 복원되었습니다.", "success");
  } catch (err: any) {
    console.error("백업 시트 복원 실패:", err);
    triggerToast(`복원 실패: ${err?.message || err}`, "error");
  } finally {
    isSaving.value = false;
  }
};

// 현재 세션 시트 수동 백업 핸들러
const handleManualBackupSession = async () => {
  if (!googleInfo.isLoggedIn || !googleInfo.spreadsheetId) {
    alert("구글 로그인이 필요합니다.");
    return;
  }
  isSaving.value = true;
  syncLoaderTitle.value = "현재 세션 시트 수동 백업 중...";
  syncProgress.value = 50;

  try {
    await ensureValidToken();
    const sessionSheetName = await getOrInitSessionSheetName();
    const backupTitle = await backupSessionSheet(
      googleInfo.spreadsheetId,
      sessionSheetName,
      googleInfo.todayMembers,
      todayGamesHistory
    );
    syncProgress.value = 100;
    triggerToast(`수동 백업 완료 (${backupTitle})`, "success");
  } catch (err: any) {
    console.error("수동 백업 실패:", err);
    triggerToast(`수동 백업 실패: ${err?.message || err}`, "error");
  } finally {
    isSaving.value = false;
  }
};

// 구글 로그인 트리거 (제스처 유실로 인한 모바일 팝업 차단 방지)
const googleLogin = () => {
  // 고정 클라이언트 ID 자동 바인딩 가드 (실제 유효 클라이언트 ID로 복원)
  if (!googleInfo.clientId || googleInfo.clientId.startsWith("113337424108")) {
    googleInfo.clientId = "1089115695270-dui47hsqvfa9pmb5la64d5g6cinccitj.apps.googleusercontent.com";
    localStorage.setItem("google_client_id", googleInfo.clientId);
  }

  isManualLogin.value = true;

  // 프로덕션 도메인(https://kimk-house.party)에서는 모든 데스크톱/모바일 브라우저의 COOP 팝업 격리 문제를 우회하기 위해 동일 탭 리디렉션 최우선 사용
  if (googleInfo.workerUrl && shouldPreferGoogleRedirectFlow()) {
    startGoogleRedirectLogin(googleInfo.clientId, "scorer");
    return;
  }

  const authMode = localStorage.getItem("google_auth_mode");

  // Worker URL이 있고 직통(direct) 모드가 아닌 경우 Code Client 방식 시도
  if (googleInfo.workerUrl && authMode !== "direct") {
    initGisCodeClient(
      googleInfo.clientId,
      googleInfo.workerUrl,
      (data) => {
        if (data.refresh_cipher) {
          localStorage.setItem("google_refresh_cipher", data.refresh_cipher);
        }
        localStorage.setItem("google_auth_mode", "worker");
        onGoogleTokenReceived(data.access_token, data.expires_in);
      },
      (err: any) => {
        isManualLogin.value = false;
        const errType = err?.type || err?.error || "";
        if (errType === "popup_closed" || errType === "popup_failed_to_open") {
          if (canUseGoogleRedirectFlow()) {
            startGoogleRedirectLogin(googleInfo.clientId, "scorer");
            return;
          }
          if (errType === "popup_failed_to_open") {
            triggerToast("브라우저에서 구글 로그인 팝업이 차단되었습니다. 주소창의 팝업 차단을 해제해 주세요.", "error");
          }
          return;
        }
        if (err && err.code === "MISSING_CLIENT_SECRET") {
          console.warn("Worker Secret 미등록, 기본 구글 로그인 모드로 전환합니다:", err);
          localStorage.setItem("google_auth_mode", "direct");
          localStorage.removeItem("google_refresh_cipher");
          triggerToast("서버 Secret 미등록: 기본 로그인 모드로 자동 전환되었습니다. [구글 로그인] 버튼을 다시 눌러주세요.", "info");
          initGis(googleInfo.clientId, onGoogleTokenReceived);
        } else if (err && err.isServerExchangeError) {
          console.warn("Worker 토큰 교환 실패, 임시 직통 로그인 모드로 전환합니다:", err);
          localStorage.setItem("google_auth_mode", "direct");
          initGis(googleInfo.clientId, onGoogleTokenReceived);
          triggerToast("인증 서버 일시 오류로 기본 로그인 모드로 전환되었습니다. [구글 로그인] 버튼을 한 번 더 눌러주세요.", "info");
        } else {
          console.warn("구글 로그인 취소 또는 일시적 오류:", err);
        }
      }
    );
    loginGoogleWithCode();
  } else {
    // 기본 TokenClient 방식 (직통 모드: 사용자 직접 클릭 제스처로 팝업 차단 없이 즉시 실행)
    initGis(googleInfo.clientId, onGoogleTokenReceived, (err: any) => {
      isManualLogin.value = false;
      const errType = err?.type || err?.error || "";
      if (errType === "popup_failed_to_open") {
        triggerToast("브라우저에서 구글 로그인 팝업이 차단되었습니다. 주소창의 팝업 차단을 해제해 주세요.", "error");
      }
    });
    loginGoogle();
  }
};

// 커스텀 스프레드시트 주소 입력 팝업 확인 버튼 클릭 핸들러
const handlePromptConfirm = async () => {
  const val = tempPromptSpreadsheetUrl.value.trim();
  if (!val) {
    triggerToast("스프레드시트 주소가 입력되지 않았습니다.", "error");
    return;
  }

  // 입력값에서 ID 추출 정규식 적용 (다양한 u/0 세션 주소 및 htmlview 주소 완벽 호환)
  const matches = val.match(/\/d\/([a-zA-Z0-9-_]+)/);
  const extractedId = (matches && matches[1]) ? matches[1] : val;

  googleInfo.spreadsheetId = extractedId;
  localStorage.setItem("google_spreadsheet_id", extractedId);
  isShowSpreadsheetIdPrompt.value = false;

  // 동기화 시도 중 주소가 유실되어 입력 창을 띄웠던 경우 바로 동기화 재시도
  if (isSyncAfterPrompt.value) {
    isSyncAfterPrompt.value = false;
    syncLocalDataToGoogle();
    return;
  }

  // 로그인 완료 후 스프레드시트 주소를 늦게 입력한 경우 ➔ 연동 데이터(멤버/성적) 수집 및 회차 선택 팝업 오픈!
  if (googleInfo.isLoggedIn) {
    isSaving.value = true;
    syncLoaderTitle.value = "구글 스프레드시트 데이터 불러오는 중...";
    syncProgress.value = 20;
    
    try {
      syncProgress.value = 50;
      const isValid = await verifySpreadsheetStructures(googleInfo.spreadsheetId);
      if (!isValid) {
        googleInfo.memberList = [];
        googleInfo.todayMembers = [];
        isSaving.value = false;
        return;
      }
      
      syncProgress.value = 75;
      await loadMemberList();
      try {
        const stats = await fetchMemberStats(googleInfo.spreadsheetId);
        googleMemberStats.value = stats;
      } catch (statsErr) {
        console.warn("통계 로드 실패:", statsErr);
      }
      await loadRatings();
      
      syncProgress.value = 100;
      setTimeout(async () => {
        isSaving.value = false;
        await loadGoogleSessions();
        isShowSessionChoosePopup.value = true;
      }, 500);
    } catch (err) {
      console.error("로그인 후 스프레드시트 로드 중 에러:", err);
      isSaving.value = false;
      showErrorModal("스프레드시트 정보 로드 실패", err);
    }
  }
};

// 커스텀 스프레드시트 주소 입력 팝업 취소 버튼 클릭 핸들러
const handlePromptCancel = () => {
  isShowSpreadsheetIdPrompt.value = false;
  isManualLogin.value = false;
  isSyncAfterPrompt.value = false;
  triggerToast("스프레드시트 주소 등록이 취소되었습니다.");
};

// 구글 로그아웃 트리거
const googleLogout = () => {
  logoutGoogle();
  if (autoRefreshTimer) {
    clearInterval(autoRefreshTimer);
    autoRefreshTimer = null;
  }
  googleInfo.isLoggedIn = false;
  googleInfo.memberList = [];
  googleInfo.todayMembers = [];
  localStorage.removeItem("today_members");
  localStorage.removeItem("google_access_token");
  localStorage.removeItem("google_token_expires_at");
  localStorage.removeItem("google_refresh_cipher");
  localStorage.removeItem("google_is_logged_in");
  sessionStorage.removeItem("schedule_admin_verified");
  sessionStorage.removeItem("schedule_admin_attendee_name");
  sessionStorage.removeItem("schedule_admin_passcode");

  // 활성 회차 상태만 '회차 미연동'으로 분리 (로컬 경기 기록 todayGamesHistory는 온전히 보존)
  currentSessionSheetName.value = "";
  localStorage.removeItem("current_session_sheet_name");

  // 동기화 모드를 강제로 로컬 모드로 리셋
  googleInfo.syncMode = "local";
  localStorage.setItem("sync_mode", "local");

  window.dispatchEvent(new CustomEvent('mahjong_admin_auth_changed'));
  triggerToast("구글 로그아웃 완료 (로컬 경기 기록은 유지됩니다)");
};

// 설정 값 로컬 스토리지에 동기화
const saveGoogleSettings = () => {
  localStorage.setItem("google_client_id", googleInfo.clientId);
  localStorage.setItem("google_spreadsheet_id", googleInfo.spreadsheetId);
  localStorage.setItem("sync_mode", googleInfo.syncMode);
  if (googleInfo.clientId) {
    try {
      if (googleInfo.workerUrl) {
        initGisCodeClient(
          googleInfo.clientId,
          googleInfo.workerUrl,
          (data) => {
            if (data.refresh_cipher) {
              localStorage.setItem("google_refresh_cipher", data.refresh_cipher);
            }
            onGoogleTokenReceived(data.access_token, data.expires_in);
          }
        );
      } else {
        initGis(googleInfo.clientId, onGoogleTokenReceived);
      }
    } catch (e) {
      console.warn("GIS 초기화 실패:", e);
    }
  }
};

const startGameWithSeats = (assignment: Record<string, string>) => {
  // players의 자풍은 동(Down), 남(Right), 서(Up), 북(Left) 순서로 고정
  players[0].name = assignment['東'] || '▼';
  players[1].name = assignment['南'] || '▶';
  players[2].name = assignment['西'] || '▲';
  players[3].name = assignment['北'] || '◀';

  // 게임 초기화
  resetAll();
  hideModal();
};

const buildCurrentEventRoundsSnapshot = (seatPlayerIds: [number, number, number, number]): CompactRoundRecords => ({
  seatPlayerIds: [...seatPlayerIds] as [number, number, number, number],
  time: [...records.time],
  score: records.score.map((arr) => [...arr]),
  riichi: records.riichi.map((arr) => [...arr]),
  win: records.win.map((arr) => [...arr]),
  lose: records.lose.map((arr) => [...arr]),
  tenpai: (records.tenpai || []).map((arr) => [...arr]),
  cheat: (records.cheat || []).map((arr) => [...arr]),
  beolbu: (records.beolbu || []).map((arr) => [...arr]),
  status: [...(records.status || [])],
  riichiOrder: (records.riichiOrder || []).map((arr) => [...arr]),
  dealer: [...(records.dealer || [])],
});

const persistEventScorerSessionToLocal = () => {
  if (!isEventMode.value || !activeEventMatch.value) return;
  try {
    const payload = {
      match: activeEventMatch.value,
      isScorerVisible: isEventScorerVisible.value,
      players: players.map((p) => ({ ...p })),
      panelInfo: { ...panelInfo },
      records: buildCurrentEventRoundsSnapshot(activeEventMatch.value.seatPlayerIds),
      timeUpAtHandCount: eventTimeUpAtHandCount.value,
      timeUpTimerId: eventTimeUpTimerId.value,
      savedAt: Date.now(),
    };
    localStorage.setItem(EVENT_ACTIVE_SESSION_KEY, JSON.stringify(payload));
  } catch {}
};

const clearEventScorerLocalSession = () => {
  try {
    localStorage.removeItem(EVENT_ACTIVE_SESSION_KEY);
  } catch {}
};

const restoreEventScorerSessionFromLocal = () => {
  try {
    const raw = localStorage.getItem(EVENT_ACTIVE_SESSION_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw);
    if (!parsed || !parsed.match || !Array.isArray(parsed.players) || parsed.players.length !== 4) return;
    const match: ActiveEventMatch = {
      ...parsed.match,
      sandbox: Boolean(isEventSandbox.value),
    };

    option.startingScore = match.config.startingScore;
    option.returnScore = match.config.returnScore;
    option.rankUma = [...match.config.uma];
    option.sekiOrder = match.config.tieBreak === 'seat';
    option.roundMangan = match.config.roundMangan;
    option.tobi = match.config.tobi;
    option.riichiPayout = match.config.riichiPayout;
    const savedEventPtDisplay = localStorage.getItem('knu_npm_2026_pt_display');
    option.ratingDisplayMode =
      savedEventPtDisplay === 'side' || savedEventPtDisplay === 'top' || savedEventPtDisplay === 'off'
        ? savedEventPtDisplay
        : 'top';

    parsed.players.forEach((sp: any, idx: number) => {
      const pid = match.seatPlayerIds?.[idx];
      Object.assign(players[idx], {
        ...sp,
        name: pid !== undefined ? formatEventPlayerName(EVENT_PLAYER_MAP[pid] ?? pid, eventLocale.value, 'compact') : sp.name,
        isCheat: Boolean(sp.isCheat),
        beolbuCount: Number(sp.beolbuCount || 0),
        effectScore: NaN,
        gapScore: NaN,
        deltaScore: 0,
      });
    });
    Object.assign(panelInfo, parsed.panelInfo);
    if (parsed.records) {
      records.time.splice(0, records.time.length, ...(parsed.records.time || ['ㅤ']));
      for (let i = 0; i < 4; i++) {
        records.score[i].splice(0, records.score[i].length, ...(parsed.records.score?.[i] || [option.startingScore]));
      }
      records.riichi.splice(0, records.riichi.length, ...(parsed.records.riichi || [[false, false, false, false]]));
      records.win.splice(0, records.win.length, ...(parsed.records.win || [[false, false, false, false]]));
      records.lose.splice(0, records.lose.length, ...(parsed.records.lose || [[false, false, false, false]]));
      records.tenpai = [...(parsed.records.tenpai || [[false, false, false, false]])];
      records.cheat = [...(parsed.records.cheat || [[false, false, false, false]])];
      records.beolbu = [...(parsed.records.beolbu || [[0, 0, 0, 0]])];
      records.status = [...(parsed.records.status || ['initial'])];
      records.riichiOrder = [...(parsed.records.riichiOrder || [[]])];
      records.dealer = [...(parsed.records.dealer || [0])];
    }
    activeEventMatch.value = match;
    activeEventTimer.value = normalizeRoundTimer(match.config?.roundTimer);
    eventTimeUpAtHandCount.value =
      typeof parsed.timeUpAtHandCount === 'number' ? parsed.timeUpAtHandCount : null;
    eventTimeUpTimerId.value = Number(parsed.timeUpTimerId || 0);
    riichiOrder.value = players
      .map((p, idx) => (p.isRiichi ? idx : -1))
      .filter((idx) => idx >= 0);
    const wantsDashboardTab = Boolean(route.query.tab && route.query.view !== 'scorer');
    if ((parsed.isScorerVisible || route.query.view === 'scorer') && !isEventLiveMonitor.value && !isSeatEditPreview.value && !wantsDashboardTab) {
      isEventScorerVisible.value = true;
      syncEventScorerUrlQuery(match.key, match.round);
      if (records.time.length > 0 && records.time[records.time.length - 1] === '결과') {
        showModal('result_sheet');
      }
      triggerToast(
        eventLocale.value === 'ja'
          ? `中断した対局を自動復元しました（${match.key} · ${panelInfo.wind}${panelInfo.round}局 ${panelInfo.renchan}本場）`
          : eventLocale.value === 'ko'
            ? `중단된 대국을 자동 복구했습니다 (${match.key} · ${panelInfo.wind}${panelInfo.round}국 ${panelInfo.renchan}본장)`
            : `Auto-recovered interrupted game (${match.key} · ${panelInfo.wind}${panelInfo.round}, ${panelInfo.renchan}H)`
      );
      syncEventLiveCheckpoint(false);
    }
  } catch (e) {
    console.warn('Failed to restore event scorer session:', e);
  }
};

const clearEventLiveRetryTimer = () => {
  if (eventLiveRetryTimer) {
    clearTimeout(eventLiveRetryTimer);
    eventLiveRetryTimer = null;
  }
};

const scheduleEventLiveRetry = () => {
  clearEventLiveRetryTimer();
  if (!activeEventMatch.value || isEventSubmitted.value) return;
  if (eventLiveRetryAttempt >= EVENT_LIVE_RETRY_DELAYS_MS.length) return;
  const delay = EVENT_LIVE_RETRY_DELAYS_MS[eventLiveRetryAttempt];
  eventLiveRetryAttempt += 1;
  eventLiveRetryTimer = setTimeout(() => {
    eventLiveRetryTimer = null;
    if (activeEventMatch.value && !isEventSubmitted.value && eventLiveSyncDirty.value) {
      syncEventLiveCheckpoint(false, true);
    }
  }, delay);
};

const syncEventLiveCheckpoint = async (showFeedback = false, isRetry = false) => {
  const match = activeEventMatch.value;
  if (!match) return;
  if (!isRetry) {
    eventLiveRetryAttempt = 0;
    clearEventLiveRetryTimer();
  }
  eventLiveSyncDirty.value = true;
  eventLiveSyncStatus.value = 'syncing';
  if (showFeedback) isEventCloudSaving.value = true;
  try {
    await upsertLiveTableState(
      {
        round: match.round,
        table: match.table,
        seatPlayerIds: [...match.seatPlayerIds] as [number, number, number, number],
        scores: [0, 1, 2, 3].map((i) => Number(players[i].displayScore)) as [number, number, number, number],
        winds: [0, 1, 2, 3].map((i) => String(players[i].wind)) as [string, string, string, string],
        riichiActive: [0, 1, 2, 3].map((i) => Boolean(players[i].isRiichi)) as [boolean, boolean, boolean, boolean],
        chomboCounts: [...eventSeatChomboCounts.value] as [number, number, number, number],
        wind: String(panelInfo.wind),
        roundNum: Number(panelInfo.round),
        renchan: Number(panelInfo.renchan),
        riichiSticks: Number(panelInfo.riichi),
        isFinished: Boolean(isGameFinished.value),
        records: buildCurrentEventRoundsSnapshot(match.seatPlayerIds),
      },
      match.sandbox
    );
    eventLiveSyncDirty.value = false;
    eventLiveRetryAttempt = 0;
    clearEventLiveRetryTimer();
    eventLiveSyncStatus.value = 'synced';
    eventLiveLastSyncedAt.value = Date.now();
    if (showFeedback) {
      triggerToast(
        eventLocale.value === 'ja'
          ? `サーバーに途中保存しました（${match.key}）— 他端末から引き継ぎ可能`
          : eventLocale.value === 'ko'
            ? `서버 임시저장 완료 (${match.key}) — 다른 기기에서 이어하기 가능`
            : `Backed up to server (${match.key}) — Ready to continue on any device!`
      );
    }
  } catch (err: any) {
    eventLiveSyncStatus.value = 'error';
    if (showFeedback) {
      triggerToast(err?.message || 'Cloud backup failed', 'error');
    } else if (eventLiveRetryAttempt >= EVENT_LIVE_RETRY_DELAYS_MS.length) {
      triggerToast(
        eventLocale.value === 'ja'
          ? `ライブ同期に失敗しました。ネットワーク確認後「サーバー保存」を押してください。`
          : eventLocale.value === 'ko'
            ? `라이브 서버 동기화 지연 중 — 네트워크 확인 후 메뉴에서 [서버 임시저장]을 눌러주세요.`
            : `Live sync delayed — check network and tap Cloud Backup in menu.`,
        'error'
      );
    }
    scheduleEventLiveRetry();
  } finally {
    if (showFeedback) isEventCloudSaving.value = false;
  }
};

// 다른 디바이스에서 서버 라이브 체크포인트로 이어서 기록하기
const continueLiveEventScorer = (payload: {
  liveGame: LiveTableState;
  config: EventScoringConfig;
  sandbox: boolean;
  priorPoints: [number, number, number, number];
}) => {
  const { liveGame, config, sandbox, priorPoints } = payload;
  option.startingScore = config.startingScore;
  option.returnScore = config.returnScore;
  option.rankUma = [...config.uma];
  option.sekiOrder = config.tieBreak === 'seat';
  option.roundMangan = config.roundMangan;
  option.tobi = config.tobi;
  option.riichiPayout = config.riichiPayout;
  const savedEventPtDisplay = localStorage.getItem('knu_npm_2026_pt_display');
  option.ratingDisplayMode =
    savedEventPtDisplay === 'side' || savedEventPtDisplay === 'top' || savedEventPtDisplay === 'off'
      ? savedEventPtDisplay
      : 'top';

  resetAll();
  hideModal();

  const seatIds = liveGame.seatPlayerIds;
  seatIds.forEach((pid, idx) => {
    const ep = EVENT_PLAYER_MAP[pid];
    players[idx].name = formatEventPlayerName(ep ?? pid, eventLocale.value, 'compact');
    players[idx].displayScore = Number(liveGame.scores[idx] ?? config.startingScore);
    players[idx].wind = liveGame.winds?.[idx] || ['東', '南', '西', '北'][idx];
    players[idx].isRiichi = Boolean(liveGame.riichiActive?.[idx]);
    delete players[idx].rating;
  });

  panelInfo.wind = liveGame.wind || '東';
  panelInfo.round = Number(liveGame.roundNum || 1);
  panelInfo.renchan = Number(liveGame.renchan || 0);
  panelInfo.riichi = Number(liveGame.riichiSticks || 0);

  if (liveGame.records && Array.isArray(liveGame.records.time) && liveGame.records.time.length >= 1) {
    const rec = liveGame.records;
    records.time.splice(0, records.time.length, ...rec.time);
    for (let i = 0; i < 4; i++) {
      records.score[i].splice(0, records.score[i].length, ...(rec.score?.[i] || [players[i].displayScore]));
    }
    records.riichi.splice(0, records.riichi.length, ...(rec.riichi || [[false, false, false, false]]));
    records.win.splice(0, records.win.length, ...(rec.win || [[false, false, false, false]]));
    records.lose.splice(0, records.lose.length, ...(rec.lose || [[false, false, false, false]]));
    records.tenpai = [...(rec.tenpai || [[false, false, false, false]])];
    records.cheat = [...(rec.cheat || [[false, false, false, false]])];
    records.beolbu = [...(rec.beolbu || [[0, 0, 0, 0]])];
    records.status = [...(rec.status || ['initial'])];
    records.riichiOrder = [...(rec.riichiOrder || [[]])];
    records.dealer = [...(rec.dealer || [0])];
  }

  activeEventMatch.value = {
    round: liveGame.round,
    table: liveGame.table,
    key: liveGame.key,
    seatPlayerIds: [...seatIds] as [number, number, number, number],
    sandbox,
    config,
    priorPoints: [...priorPoints] as [number, number, number, number],
  };
  activeEventTimer.value = normalizeRoundTimer(config.roundTimer);
  eventTimeUpAtHandCount.value = null;
  eventTimeUpTimerId.value = 0;
  isEventSubmitted.value = false;
  isEventScorerVisible.value = true;
  riichiOrder.value = players
    .map((p, idx) => (p.isRiichi ? idx : -1))
    .filter((idx) => idx >= 0);
  if (records.time.length > 0 && records.time[records.time.length - 1] === '결과') {
    showModal('result_sheet');
  }
  persistEventScorerSessionToLocal();
  syncEventScorerUrlQuery(liveGame.key, liveGame.round);
  triggerToast(
    eventLocale.value === 'ja'
      ? `${liveGame.key}（${panelInfo.wind}${panelInfo.round}局 ${panelInfo.renchan}本場）を引き継ぎました`
      : eventLocale.value === 'ko'
        ? `${liveGame.key} (${panelInfo.wind}${panelInfo.round}국 ${panelInfo.renchan}본장) 이어하기 완료!`
        : `Resumed ${liveGame.key} (${panelInfo.wind} ${panelInfo.round}, ${panelInfo.renchan} Honba)`
  );
};

// 이벤트 모드 전용 점수판 실행 / 제출 / 복귀 핸들러
const launchEventScorer = (payload: {
  round: number;
  table: number;
  seatPlayerIds: [number, number, number, number];
  config: EventScoringConfig;
  sandbox: boolean;
  priorPoints: [number, number, number, number];
}) => {
  const { round, table, seatPlayerIds, config, sandbox, priorPoints } = payload;
  option.startingScore = config.startingScore;
  option.returnScore = config.returnScore;
  option.rankUma = [...config.uma];
  option.sekiOrder = config.tieBreak === 'seat';
  option.roundMangan = config.roundMangan;
  option.tobi = config.tobi;
  option.riichiPayout = config.riichiPayout;
  const savedEventPtDisplay = localStorage.getItem('knu_npm_2026_pt_display');
  option.ratingDisplayMode =
    savedEventPtDisplay === 'side' || savedEventPtDisplay === 'top' || savedEventPtDisplay === 'off'
      ? savedEventPtDisplay
      : 'top';

  seatPlayerIds.forEach((pid, idx) => {
    const ep = EVENT_PLAYER_MAP[pid];
    players[idx].name = formatEventPlayerName(ep ?? pid, eventLocale.value, 'compact');
    delete players[idx].rating;
  });

  resetAll();
  hideModal();
  activeEventMatch.value = {
    round,
    table,
    key: getMatchKey(round, table),
    seatPlayerIds: [...seatPlayerIds] as [number, number, number, number],
    sandbox,
    config,
    priorPoints: [...priorPoints] as [number, number, number, number],
  };
  activeEventTimer.value = normalizeRoundTimer(config.roundTimer);
  eventTimeUpAtHandCount.value = null;
  eventTimeUpTimerId.value = 0;
  isEventSubmitted.value = false;
  isEventScorerVisible.value = true;
  persistEventScorerSessionToLocal();
  syncEventLiveCheckpoint(false);
  syncEventScorerUrlQuery(getMatchKey(round, table), round);
};

const submitEventScorerResult = async () => {
  const match = activeEventMatch.value;
  if (!match || isEventSubmitting.value) return;
  isEventSubmitting.value = true;
  try {
    // 공탁 배분 전 실제 보유 소점(rawScore)과 잔여 공탁봉(riichiSticks)을 분리 전송
    // -> calculateTableScoring에서 공탁 배분 전 소점으로 순위/동점을 확정한 뒤 M리그 공식 분배(3인 동점 400/300/300 등배·기가 우선) 적용
    const rawScores = players.map((p) => Number(p.displayScore));
    const leftoverRiichiSticks = Math.max(0, Math.floor(Number(panelInfo.riichi) || 0));

    // KNU-NPM 이벤트 촌보 패널티(-20pt × 횟수)를 누적 포인트 차감으로 전송
    const chomboPenalties = eventSeatChomboPenalties.value;
    const entries = match.seatPlayerIds.map((pid, idx) => ({
      playerId: pid,
      rawScore: rawScores[idx],
      penalty: chomboPenalties[idx],
      seatIndex: idx,
    }));

    const roundsSnapshot: CompactRoundRecords = {
      seatPlayerIds: [...match.seatPlayerIds] as [number, number, number, number],
      time: [...records.time],
      score: records.score.map((arr) => [...arr]),
      riichi: records.riichi.map((arr) => [...arr]),
      win: records.win.map((arr) => [...arr]),
      lose: records.lose.map((arr) => [...arr]),
      tenpai: (records.tenpai || []).map((arr) => [...arr]),
      cheat: (records.cheat || []).map((arr) => [...arr]),
      beolbu: (records.beolbu || []).map((arr) => [...arr]),
      status: [...(records.status || [])],
      riichiOrder: (records.riichiOrder || []).map((arr) => [...arr]),
      dealer: [...(records.dealer || [])],
    };

    await submitTableResult(
      {
        round: match.round,
        table: match.table,
        source: 'scorer',
        entries,
        riichiSticks: leftoverRiichiSticks,
        rounds: roundsSnapshot,
        submittedBy: 'Live Scorer',
      },
      match.sandbox
    );

    isEventSubmitted.value = true;
    isGameSaved.value = true;
    clearEventLiveRetryTimer();
    eventLiveSyncDirty.value = false;
    eventLiveSyncStatus.value = 'synced';
    clearEventScorerLocalSession();
    clearLiveTableState(match.round, match.table, match.sandbox).catch(() => {});
    triggerToast(
      eventLocale.value === 'ja'
        ? `第${match.round}回戦 · ${match.table}番卓の結果を送信しました！`
        : eventLocale.value === 'ko'
          ? `R${match.round} · ${match.table}번탁 결과가 제출되었습니다!`
          : `Submitted R${match.round} · Table ${match.table} to League!`
    );
  } catch (err: any) {
    triggerToast(err?.message || 'Submission failed', 'error');
  } finally {
    isEventSubmitting.value = false;
  }
};

const resumeEventScorer = () => {
  if (!activeEventMatch.value) return;
  isEventScorerVisible.value = true;
  persistEventScorerSessionToLocal();
  syncEventScorerUrlQuery(activeEventMatch.value.key, activeEventMatch.value.round);
};

const updateEventSeatOrder = (
  nextSeatPlayerIds: [number, number, number, number],
  returnToModal?: string
) => {
  const match = activeEventMatch.value;
  if (!isEventMode.value || !match) return;
  if (!Array.isArray(nextSeatPlayerIds) || nextSeatPlayerIds.length !== 4) return;

  const oldIds = match.seatPlayerIds;
  const sortedOld = [...oldIds].sort((a, b) => a - b);
  const sortedNew = [...nextSeatPlayerIds].sort((a, b) => a - b);
  if (sortedOld.some((id, idx) => id !== sortedNew[idx])) return;

  const changed = nextSeatPlayerIds.some((pid, idx) => pid !== oldIds[idx]);
  if (changed) {
    const nextPriorPoints = nextSeatPlayerIds.map((pid) => {
      const oldIdx = oldIds.indexOf(pid);
      return oldIdx >= 0 ? Number(match.priorPoints[oldIdx] ?? 0) : 0;
    }) as [number, number, number, number];

    activeEventMatch.value = {
      ...match,
      seatPlayerIds: [...nextSeatPlayerIds] as [number, number, number, number],
      priorPoints: nextPriorPoints,
    };

    nextSeatPlayerIds.forEach((pid, idx) => {
      players[idx].name = formatEventPlayerName(EVENT_PLAYER_MAP[pid] ?? pid, eventLocale.value, 'compact');
    });

    if (isEventSubmitted.value) {
      isEventSubmitted.value = false;
    }

    persistEventScorerSessionToLocal();
    syncEventLiveCheckpoint(false);
    triggerToast(
      eventLocale.value === 'ja'
        ? `東南西北の席順・名前を変更しました（${match.key}）`
        : eventLocale.value === 'ko'
          ? `동남서북 자리/이름을 변경했습니다 (${match.key})`
          : `Updated East/South/West/North seat names (${match.key})`
    );
  }

  if (returnToModal === 'stay') return;
  if (returnToModal) {
    showModal(returnToModal);
  } else {
    hideModal();
  }
};

const isSandboxQaMenuOpen = ref(false);

const runSandboxScorerQa = async (action: 'orasu25k' | 'orasuRiichi2' | 'orasu3TieRiichi2' | 'timer10_0' | 'timer10_1' | 'reload' | 'openLive') => {
  if (!isEventMode.value || !isEventSandbox.value || !activeEventMatch.value) return;
  isSandboxQaMenuOpen.value = false;
  if (action === 'orasu25k' || action === 'orasuRiichi2' || action === 'orasu3TieRiichi2') {
    panelInfo.wind = '南';
    panelInfo.round = 4;
    panelInfo.renchan = 0;
    panelInfo.riichi = action === 'orasu25k' ? 0 : 2;
    const winds = ['南', '西', '北', '東']; // seat 3 is South 4 dealer
    const scores =
      action === 'orasu3TieRiichi2'
        ? [25000, 25000, 25000, 23000]
        : action === 'orasuRiichi2'
          ? [26000, 25000, 24000, 23000]
          : [25000, 25000, 25000, 25000];
    players.forEach((p, idx) => {
      p.wind = winds[idx];
      p.displayScore = scores[idx];
      p.isRiichi = false;
    });
    riichiOrder.value = [];
    persistEventScorerSessionToLocal();
    syncEventLiveCheckpoint(false);
    triggerToast(
      action === 'orasu3TieRiichi2'
        ? '🧪 QA: 남4국 3인 공동 1위(25k×3 / 23k) + 공탁봉 2개 점프! (유국→전원 노텐으로 800/600/600 검증)'
        : action === 'orasuRiichi2'
          ? '🧪 QA: 남4국 + 공탁봉 2개 상태로 점프!'
          : '🧪 QA: 남4국 전원 25,000 상태로 점프! (오야 노텐 종료 / 오야 텐파이 연장 테스트)'
    );
    return;
  }
  if (action === 'timer10_0' || action === 'timer10_1') {
    const now = getSyncedNowMs(true);
    const extraHands: 0 | 1 = action === 'timer10_1' ? 1 : 0;
    const nextState = await updateSandboxQuickTimer({
      round: activeEventMatch.value.round,
      durationMinutes: 50,
      extraHands,
      status: 'running',
      endsAt: now + 10_000,
      pausedRemainingMs: null,
      updatedAt: now,
    });
    activeEventTimer.value = normalizeRoundTimer(nextState.config.roundTimer);
    lastAnnouncedTimerStartId = activeEventTimer.value.updatedAt;
    eventTimeUpAtHandCount.value = null;
    eventTimeUpTimerId.value = 0;
    triggerToast(`🧪 QA: 10초 뒤 종료되는 50+${extraHands} 타이머 시작!`);
    return;
  }
  if (action === 'reload') {
    persistEventScorerSessionToLocal();
    window.location.reload();
    return;
  }
  if (action === 'openLive') {
    window.open('/test/live', '_blank');
  }
};

const handleBackToEventDashboard = async () => {
  hideModal();
  isPanelMenuOpen.value = false;
  await syncEventScorerUrlQuery(null, activeEventMatch.value?.round || 1);
  isEventScorerVisible.value = false;
  persistEventScorerSessionToLocal();
};

// 대국 완전 초기화 후 자리 설정 모달 켜기
const startNewGame = async (skipConfirm = false) => {
  if (isEventMode.value && activeEventMatch.value) {
    const msg =
      eventLocale.value === 'ja'
        ? '現在の対局をリセットして東1局からやり直しますか？'
        : eventLocale.value === 'ko'
          ? '현재 진행 중인 대국을 초기화하고 동1국부터 다시 시작할까요?'
          : 'Reset this table game back to East 1?';
    if (skipConfirm || (await showConfirm(msg))) {
      resetAll();
      isEventSubmitted.value = false;
      eventTimeUpAtHandCount.value = null;
      eventTimeUpTimerId.value = 0;
      hideModal();
      persistEventScorerSessionToLocal();
      syncEventLiveCheckpoint(false);
    }
    return;
  }

  if (isGameFinished.value && !isGameSaved.value) {
    if (!await showConfirm("대국 결과가 아직 기록되지 않았습니다. 정말 새 게임을 시작하시겠습니까?")) {
      return;
    }
    skipConfirm = true;
  }

  if (skipConfirm || await showConfirm("현재 진행 중인 게임이 초기화됩니다. 새 게임을 시작하시겠습니까?")) {
    resetAll();
    showModal('choose_seat');
  }
};

// 현재 게임 결과 정산 데이터를 구글 스프레드시트 및 로컬 스토리지에 기록합니다.
const saveGameToSheet = async (silent: boolean = false, skipSheetRatingUpdate: boolean = false) => {
  // 현재 판의 플레이어 명단 & 최종 점수 조합이 이미 대국 히스토리 리스트에 등록되어 있는지 대조 검사
  const currentSetup = players.map(p => ({ name: p.name, score: p.displayScore }));
  const isAlreadyInHistory = todayGamesHistory.some((g: any) => {
    if (!g.results || g.results.length !== 4) return false;
    return currentSetup.every(curr => {
      const matchedResult = g.results.find((r: any) => r.name === curr.name);
      return matchedResult && Number(matchedResult.score) === Number(curr.score);
    });
  });

  // 이미 기록된 게임이며 히스토리 리스트에도 진짜 존재할 때만 추가 기록 차단
  if (isGameSaved.value && isAlreadyInHistory) {
    if (!silent) alert("이미 기록된 대국입니다.");
    return;
  }


  try {
    const pointsDelta: Record<string, number> = {};

    // 1~4위 랭크 정산 데이터 추출 (공탁금 및 동점 끝수 M리그 공식 기가 우선 분배 적용)
    const oka = (option.returnScore * 4 - option.startingScore * 4) / 1000;
    const playerRanks = players.map((p, idx) => {
      const myScore = p.displayScore;
      return players.filter((x, j) => {
        if (x.displayScore > myScore) return true;
        if (option.sekiOrder && x.displayScore === myScore && j < idx) return true;
        return false;
      }).length + 1;
    });
    const scoreSheet = players.map((p, idx) => {
      let myScore = p.displayScore;
      const rank = playerRanks[idx];
      const tiedIndices = option.sekiOrder
        ? [idx]
        : players.map((_, j) => j).filter((j) => playerRanks[j] === rank);
      const cnt = tiedIndices.length;
      const posInGroup = Math.max(0, tiedIndices.indexOf(idx));

      let umaSum = 0;
      for (let i = 0; i < cnt; i++) {
        umaSum += Number(option.rankUma[rank + i - 1]);
      }
      if (rank === 1) {
        umaSum += oka;
        if (option.riichiPayout && panelInfo.riichi > 0) {
          const riichiShares = distributeLeftoverRiichi(panelInfo.riichi, cnt);
          myScore += riichiShares[posInGroup] ?? 0;
        }
      }
      const umaShares = splitPointTenths(umaSum, cnt);
      const uma = umaShares[posInGroup] ?? 0;
      const point = (myScore - option.returnScore) / 1000 + uma;

      // 이번 판 획득 포인트를 기록
      pointsDelta[p.name] = parseFloat(point.toFixed(1));

      return {
        name: p.name,
        score: myScore,
        point: point.toFixed(1)
      };
    });



    // 로컬 스토리지 누적 포인트 갱신
    Object.keys(pointsDelta).forEach(name => {
      const prev = localPoints[name] || 0;
      localPoints[name] = parseFloat((prev + pointsDelta[name]).toFixed(1));
    });
    localStorage.setItem("today_members_points", JSON.stringify(localPoints));

    // 오늘 개별 회전 기록 이력(today_games_history) 저장
    const historyResults = scoreSheet.map(item => {
      const pIndex = players.findIndex(x => x.name === item.name);
      const myScore = players[pIndex].displayScore;
      const rank = players.filter((x, j) => {
        if (x.displayScore > myScore) return true;
        if (option.sekiOrder && x.displayScore === myScore && j < pIndex) return true;
        return false;
      }).length + 1;
      return {
        name: item.name,
        score: item.score, // 오카/공탁금 반영된 최종 스코어 보존
        uma: parseFloat(item.point),
        rank: rank
      };
    });
    const newGame = {
      timestamp: new Date().toISOString(),
      results: historyResults,
      records: JSON.parse(JSON.stringify(records)),
      playerNames: players.map(p => p.name)
    };
    todayGamesHistory.push(newGame);
    localStorage.setItem("today_games_history", JSON.stringify(todayGamesHistory));
    saveToPermanentBackup(newGame);
    if (currentGameAutoBackupId.value) {
      markAutoBackupAsRecorded(currentGameAutoBackupId.value, newGame.timestamp);
      backupRefreshNonce.value++;
    }

    // 오픈스킬 레이팅 계산 및 실시간 반영
    let ratingDeltaSummary = "";
    try {
      const matchPlayersForRating = historyResults.map(hr => ({
        name: hr.name,
        score: hr.score,
        uma: hr.uma,
        rank: hr.rank
      }));

      const { updatedRatings, matchDeltas } = calculateMatchRatings(
        matchPlayersForRating,
        ratingsMap.value,
        {
          sessionLabel: currentSessionSheetName.value || '로컬',
          date: newGame.timestamp
        }
      );

      // 결과창 레이팅 변화 스냅샷을 ratingsMap 갱신 직전에 먼저 고정 (동기화 중 이중 계산/레이팅 튐 방지)
      lastGameRatingDeltas.value = matchDeltas;
      localStorage.setItem("last_game_rating_deltas", JSON.stringify(matchDeltas));

      // 로컬 저장 완료 플래그 선반영 (비동기 시트 업로드 중 중복 계산/재클릭 차단)
      isGameSaved.value = true;
      localStorage.setItem("is_game_saved", "true");

      // ratingsMap에 병합 및 로컬 스토리지 보존
      Object.assign(ratingsMap.value, updatedRatings);
      localStorage.setItem("mahjong_ratings", JSON.stringify(ratingsMap.value));

      // 플레이어 화면 뱃지 즉시 갱신
      players.forEach(p => {
        if (ratingsMap.value[p.name]) {
          p.rating = ratingsMap.value[p.name].ordinal;
        }
      });

      const deltasStr = Object.entries(matchDeltas)
        .map(([name, d]) => `${name}: R${d.newOrdinal}(${d.delta >= 0 ? '+' : ''}${d.delta})`)
        .join(' | ');
      ratingDeltaSummary = `\n[레이팅] ${deltasStr}`;

      // 구글 시트 연동 중일 경우 실시간으로 '레이팅' 및 '레이팅 이력' 시트 즉시 갱신
      // (원클릭 기록+동기화 경로에서는 직후 syncLocalDataToGoogle에서 (raw) 기준 전수 정합성 동기화를 수행하므로 중복 API 호출 생략)
      if (!skipSheetRatingUpdate && googleInfo.isLoggedIn && googleInfo.spreadsheetId && googleInfo.syncMode === 'google') {
        const sessMatch = (currentSessionSheetName.value || '').match(/제\s*(\d+)\s*회/);
        const cleanSessName = sessMatch ? `제${sessMatch[1]}회` : (currentSessionSheetName.value || '회차');
        const sessionRoundLabel = `${cleanSessName} ${todayGamesHistory.length}회전`;
        try {
          await ensureValidToken();
          await updateMatchRatingsInSheet(
            googleInfo.spreadsheetId,
            matchPlayersForRating,
            sessionRoundLabel,
            todayGamesHistory.length
          );
        } catch (sheetErr) {
          console.warn("실시간 구글 레이팅 시트 갱신 중 오류 (무시 가능):", sheetErr);
        }
      }
    } catch (rErr) {
      console.warn("대국 결과 레이팅 계산 실패:", rErr);
    }

    // 기록 성공 플래그 보장
    isGameSaved.value = true;
    localStorage.setItem("is_game_saved", "true");

    // 로컬에만 누적 보관하며, 일괄 동기화 버튼을 통해 구글 전송 처리
    if (!silent) {
      triggerToast("게임 결과 로컬 기록 완료!" + ratingDeltaSummary);
    }
  } catch (err) {
    console.error("결과 기록 실패:", err);
    alert("결과 기록 중 오류가 발생했습니다.");
  }
};

// 로컬에서 플레이하던 대국 기록들을 구글 스프레드시트에 일괄 업로드
const syncLocalDataToGoogle = async (skipConfirm: boolean = false): Promise<boolean> => {
  if (!googleInfo.isLoggedIn) {
    alert("구글 연동 모드에서만 동기화가 가능합니다.");
    return false;
  }

  // 동기화 진행 전 구글 토큰 유효성 검사 및 필요시 자동 갱신(무인 갱신)
  try {
    await ensureValidToken();
  } catch (authErr) {
    console.warn("구글 토큰 갱신 실패, 로그인 유도:", authErr);
    const confirmLogin = await showConfirm("구글 로그인 세션이 만료되었습니다.\n세션을 연장하고 동기화를 완료하기 위해 다시 로그인하시겠습니까?");
    if (confirmLogin) {
      isManualLogin.value = false;
      isSyncPending.value = true;
      googleLogin();
    }
    return false;
  }

  // 동기화 요청 시 스프레드시트 주소가 유실되어 있는 경우 커스텀 팝업 기동
  if (!googleInfo.spreadsheetId) {
    isSyncAfterPrompt.value = true;
    tempPromptSpreadsheetUrl.value = "";
    isShowSpreadsheetIdPrompt.value = true;
    return false;
  }
  try {
    const isValid = await verifySpreadsheetStructures(googleInfo.spreadsheetId);
    if (!isValid) return false;

    if (todayGamesHistory.length === 0) {
      isSaving.value = true;
      syncLoaderTitle.value = "'통계' 시트 수식·필터 최신화 중...";
      syncProgress.value = 30;
      try {
        await syncStatsSheetFormatting(googleInfo.spreadsheetId);
        syncProgress.value = 75;
        notifyWorkerCacheInvalidate();
        try {
          const stats = await fetchMemberStats(googleInfo.spreadsheetId);
          googleMemberStats.value = stats;
        } catch (_) {}
        syncProgress.value = 100;
        if (!skipConfirm) {
          triggerToast("새로운 대국은 없으나 '통계'·'전체 멤버별 통계' 총합 수식 및 필터 범위를 최신으로 갱신했습니다!");
        }
        return true;
      } finally {
        isSaving.value = false;
        setTimeout(() => {
          syncProgress.value = 0;
        }, 800);
      }
    }

    // 종료된 회차(과거 회차 또는 마감된 회차) 동기화 보호 가드
    if (isSessionClosed.value) {
      const sessName = currentSessionSheetName.value || "종료된 회차";
      const isForceSync = await showConfirm(`[경고] '${sessName}' 회차는 이미 종료된(과거) 회차입니다.\n과거 데이터 보호를 위해 동기화가 권장되지 않습니다.\n\n정말로 이 회차에 강제로 덮어쓰기 동기화를 진행하시겠습니까?`);
      if (!isForceSync) {
        return false;
      }
    }

    if (!skipConfirm) {
      const isConfirmed = await showConfirm(`오늘 로컬에 기록된 총 ${todayGamesHistory.length}개의 대국 기록을 구글 스프레드시트에 일괄 업로드하시겠습니까?`);
      if (!isConfirmed) {
        isSaving.value = false;
        return false;
      }
    }

    isSaving.value = true;
    syncLoaderTitle.value = "구글 스프레드시트 일괄 동기화 중...";
    syncProgress.value = 5;

    // 1. 이미 업로드된 대국 ID 목록 조회 (중복 방지 — batchGet으로 1회 Read로 묶음)
    const sessionSheetName = await getOrInitSessionSheetName();
    const uploadedGameIds = new Set<string>();
    let existingRawSummaryCount: number | undefined = undefined;

    try {
      const [globalIdsVals, rawIdsVals] = await batchGetSheetValues(googleInfo.spreadsheetId, [
        "'전체 국별기록 (데이터)'!B2:B",
        `'${sessionSheetName} (raw)'!F2:F`,
      ]);
      globalIdsVals.forEach((row: any) => {
        if (row[0]) {
          uploadedGameIds.add(row[0].toString().trim());
        }
      });
      let rawCount = 0;
      rawIdsVals.forEach((row: any) => {
        if (row[0] && row[0].toString().trim() !== '') {
          uploadedGameIds.add(row[0].toString().trim());
          rawCount++;
        }
      });
      existingRawSummaryCount = rawCount;
    } catch (batchErr) {
      // 신규 회차여서 '${sessionSheetName} (raw)' 탭이 아직 없을 수 있으므로 전체 국별기록만 폴백 조회
      console.warn("기존 대국 ID batchGet 조회 폴백 (신규 회차일 수 있음):", batchErr);
      try {
        const res = await getSheetValuesWithRetry(
          googleInfo.spreadsheetId,
          "'전체 국별기록 (데이터)'!B2:B"
        );
        if (res.result.values) {
          res.result.values.forEach((row: any) => {
            if (row[0]) {
              uploadedGameIds.add(row[0].toString().trim());
            }
          });
        }
      } catch (e) {
        console.warn("기존 전체 국별기록 (데이터) ID 조회 실패:", e);
      }
      existingRawSummaryCount = 0;
    }
    syncProgress.value = 15;

    // B. 신규 대국 필터링 및 Tidy 국별 데이터 조립
    const allRoundRows: any[][] = [];
    let skipCount = 0;
    let excludedCount = 0;
    let newGamesCount = 0;

    todayGamesHistory.forEach(game => {
      if (game.excludeFromSync) {
        excludedCount++;
        return;
      }
      const gameId = new Date(game.timestamp).getTime().toString();
      if (uploadedGameIds.has(gameId)) {
        skipCount++;
        return;
      }
      newGamesCount++;

      const timestamp = new Date(game.timestamp).toLocaleString('ko-KR');
      const records = game.records;
      const results = game.results;

      // 대국 당시의 플레이어 순서 명단(0~3 인덱스 매칭) 복원 (현재 판의 플레이어 배치와 꼬임 방지!)
      const orderedNames = (game as any).playerNames || (records ? (() => {
        const rowRanks = [0, 1, 2, 3].map(i => {
          const score = records.score[i][records.score[i].length - 1];
          let rank = 1;
          for (let j = 0; j < 4; j++) {
            const otherScore = records.score[j][records.score[j].length - 1];
            if (otherScore > score) rank++;
            else if (otherScore === score && j < i) rank++;
          }
          return { idx: i, rank };
        });
        const list: string[] = new Array(4);
        rowRanks.forEach(item => {
          const match = results.find((rObj: any) => rObj.rank === item.rank) || results[item.idx];
          list[item.idx] = match.name;
        });
        return list;
      })() : results.map((r: any) => r.name));

      const totalRounds = (records && records.riichi) ? records.riichi.length - 1 : 0;
      for (let r = 1; r <= totalRounds; r++) {
        const roundName = records.time[2 * r - 1] || `${r}국`;
        const roundStatus = records.status && records.status[r] ? records.status[r] : '';
        const dealerIdx = records.dealer && records.dealer[r] !== undefined ? records.dealer[r] : -1;
        
        // 이 국에서의 리치 순서 리스트 수집
        const riichiList: number[] = [];
        if (records.riichiOrder && records.riichiOrder[r]) {
          records.riichiOrder[r].forEach((val: any) => riichiList.push(Number(val)));
        }
        if (riichiList.length === 0 && records.riichi && records.riichi[r]) {
          records.riichi[r].forEach((val: boolean, idx: number) => {
            if (val) riichiList.push(idx);
          });
        }
        
        // 이 국에서의 순수 화료 타점(공탁 리치봉 제외) 계산
        let pureWinScore = 0;
        let hasWinner = false;
        for (let w = 0; w < results.length; w++) {
          const wName = results[w].name;
          const wIdx = orderedNames.indexOf(wName);
          if (wIdx !== -1 && records.win && records.win[r] && records.win[r][wIdx]) {
            hasWinner = true;
            break;
          }
        }
        if (hasWinner) {
          for (let w = 0; w < results.length; w++) {
            const wName = results[w].name;
            const wIdx = orderedNames.indexOf(wName);
            if (wIdx === -1) continue;

            const isWinner = records.win && records.win[r] && records.win[r][wIdx];
            const isLoser = records.lose && records.lose[r] && records.lose[r][wIdx];
            // 론일 경우 실제 방총자(더블/트리플론 포함)의 지불액만 합산, 쯔모일 경우 비화료자 3인의 지불액 합산
            const isPayer = (roundStatus === 'ron') ? isLoser : !isWinner;

            if (isPayer) {
              const wPrev = (r === 1) ? option.startingScore : (records.score[wIdx][2 * (r - 1)] || 0);
              const wCurr = records.score[wIdx][2 * r] || 0;
              const wDelta = wCurr - wPrev;
              // 방총자/지불자가 이번 국에 리치나 벌부를 냈다면 공탁분(1000점 단위)은 방총/화료 타점에서 제외
              const riichiCost = (records.riichi && records.riichi[r] && records.riichi[r][wIdx]) ? 1000 : 0;
              const beolbuCost = (records.beolbu && records.beolbu[r] && records.beolbu[r][wIdx]) ? Number(records.beolbu[r][wIdx]) * 1000 : 0;
              const pureLoss = Math.max(0, Math.abs(wDelta) - riichiCost - beolbuCost);
              pureWinScore += pureLoss;
            }
          }
        }
        
        for (let p = 0; p < results.length; p++) {
          const playerName = results[p].name;
          const isDealer = (p === dealerIdx) ? 'TRUE' : 'FALSE';
          const pIdx = orderedNames.indexOf(playerName);
          if (pIdx === -1) continue;
          
          const prevScore = (r === 1) ? option.startingScore : records.score[pIdx][2 * (r - 1)];
          const currScore = records.score[pIdx][2 * r];
          const deltaScore = currScore - prevScore;
          const finalScore = currScore;
          const isRiichi = records.riichi[r][pIdx] ? 'TRUE' : 'FALSE';
          const isWin = records.win[r][pIdx] ? 'TRUE' : 'FALSE';
          const isLose = records.lose[r][pIdx] ? 'TRUE' : 'FALSE';
          const isTenpai = records.tenpai && records.tenpai[r] && records.tenpai[r][pIdx] ? 'TRUE' : 'FALSE';
          const isCheat = (records.cheat && records.cheat[r] && records.cheat[r][pIdx] !== undefined)
            ? (records.cheat[r][pIdx] ? 'TRUE' : 'FALSE')
            : ((roundStatus === 'cheat' && deltaScore < 0) ? 'TRUE' : 'FALSE');
          const beolbuCount = (records.beolbu && records.beolbu[r] && records.beolbu[r][pIdx] !== undefined)
            ? Number(records.beolbu[r][pIdx] || 0)
            : 0;
          
          const historyItem = results.find((h: any) => h.name === playerName);
          const finalRank = historyItem ? historyItem.rank : 4;
          const finalUma = historyItem ? historyItem.uma : 0;
          
          // 선제, 추격, 피추격 여부 판정
          const orderIdx = riichiList.indexOf(pIdx);
          let isFirstRiichi = 'FALSE';
          let isChaseRiichi = 'FALSE';
          let isChasedRiichi = 'FALSE';
          
          if (orderIdx === 0) {
            isFirstRiichi = 'TRUE';
          } else if (orderIdx > 0) {
            isChaseRiichi = 'TRUE';
          }
          if (orderIdx !== -1 && orderIdx < riichiList.length - 1) {
            isChasedRiichi = 'TRUE';
          }
          
          const rowData = [
            timestamp,
            gameId,
            roundName,
            r,
            roundStatus,
            playerName,
            isDealer,
            deltaScore,
            finalScore,
            isRiichi,
            isWin,
            isLose,
            isTenpai,
            finalRank,
            finalUma,
            sessionSheetName,
            isFirstRiichi,
            isChaseRiichi,
            isChasedRiichi,
            pureWinScore,
            isCheat,
            beolbuCount
          ];
          
          allRoundRows.push(rowData);
        }
      }
    });

    if (newGamesCount > 0) {
      syncProgress.value = 40;
      // 신규 등록된 임시 멤버가 있다면 구글 시트에 일괄 동기화 (fetchMemberList에 추가)
      const offlineMembers = todayGamesHistory.reduce((acc: string[], game) => {
        game.results.forEach((r: any) => {
          if (!acc.includes(r.name)) acc.push(r.name);
        });
        return acc;
      }, []);

      // 회차별 시트 및 상세/raw 시트 존재 여부 검증 및 생성 보장
      const membersToUse = googleInfo.todayMembers.length > 0 ? googleInfo.todayMembers : offlineMembers;
      await createSessionSheetIfNotExist(googleInfo.spreadsheetId, sessionSheetName, membersToUse);
      await saveSessionMembers(googleInfo.spreadsheetId, sessionSheetName, membersToUse);

      await addNewMembersToDb(googleInfo.spreadsheetId, offlineMembers, { skipFormatSync: true });
      syncProgress.value = 55;

      // 오늘의 멤버 누적 포인트 가산 업데이트
      const deltaMap: Record<string, number> = {};
      todayGamesHistory.forEach(game => {
        if (game.excludeFromSync) return;
        const gameId = new Date(game.timestamp).getTime().toString();
        if (uploadedGameIds.has(gameId)) return;
        game.results.forEach((r: any) => {
          deltaMap[r.name] = parseFloat(((deltaMap[r.name] || 0) + r.uma).toFixed(1));
        });
      });
      await updateSessionMemberPoints(googleInfo.spreadsheetId, sessionSheetName, deltaMap);
      syncProgress.value = 65;

      // [1] 대국 데이터 적재 병렬화 (전체 국별기록 + 회차별 상세 + 가로 대국 요약 동시 전송으로 네트워크 시간 대폭 단축)
      const uploadTasks: Promise<any>[] = [];

      // 1-1. 전체 국별기록 (데이터)
      if (allRoundRows.length > 0) {
        uploadTasks.push(
          appendRoundRecords(googleInfo.spreadsheetId, '전체 국별기록 (데이터)', allRoundRows, googleInfo.todayMembers, true)
        );
      }

      // 1-2. 회차별 상세 시트 (데이터)
      if (allRoundRows.length > 0) {
        uploadTasks.push(
          appendRoundRecords(googleInfo.spreadsheetId, sessionSheetName + " (데이터)", allRoundRows, googleInfo.todayMembers, true)
        );
      }

      // 1-3. 회차별 가로 대국 요약 데이터 (raw)
      const summaryRows: any[][] = [];
      todayGamesHistory.forEach(game => {
        if (game.excludeFromSync) return;
        const gameId = new Date(game.timestamp).getTime().toString();
        const timestamp = new Date(game.timestamp).toLocaleString('ko-KR');
        if (uploadedGameIds.has(gameId)) return;
        const rawResults = [...game.results];
        summaryRows.push([
          gameId,
          timestamp,
          rawResults[0]?.name || "", rawResults[0]?.rank || 4, rawResults[0]?.score || 0, rawResults[0]?.uma || 0,
          rawResults[1]?.name || "", rawResults[1]?.rank || 4, rawResults[1]?.score || 0, rawResults[1]?.uma || 0,
          rawResults[2]?.name || "", rawResults[2]?.rank || 4, rawResults[2]?.score || 0, rawResults[2]?.uma || 0,
          rawResults[3]?.name || "", rawResults[3]?.rank || 4, rawResults[3]?.score || 0, rawResults[3]?.uma || 0
        ]);
      });
      if (summaryRows.length > 0) {
        uploadTasks.push(
          appendSessionSummaryRecords(
            googleInfo.spreadsheetId,
            sessionSheetName + " (raw)",
            summaryRows,
            existingRawSummaryCount
          )
        );
      }

      if (uploadTasks.length > 0) {
        await Promise.all(uploadTasks);
      }
      syncProgress.value = 90;
      
      // [4] 회차별 변동추이 Upsert 일괄 적재
      try {
        const nowTime = new Date().toLocaleString('ko-KR');
        await upsertSessionUmaHistory(googleInfo.spreadsheetId, sessionSheetName, todayGamesHistory, nowTime);
      } catch (umaErr) {
        console.warn("일괄 변동추이 적재 실패:", umaErr);
      }
      syncProgress.value = 95;

      const effectiveSessionGameCount = Math.max(
        todayGamesHistory.filter((g: any) => !g.excludeFromSync).length,
        (existingRawSummaryCount || 0) + summaryRows.length
      );

      // [5] 20회전 초과 시 회차 시트 10회전 단위 자동 확장 및 수식($B$45 -> $B$65 등) 일괄 갱신
      try {
        if (effectiveSessionGameCount > 20) {
          await expandSessionSheetRowsIfNeeded(googleInfo.spreadsheetId, sessionSheetName, effectiveSessionGameCount);
        }
      } catch (expErr) {
        console.warn("회차 시트 자동 확장 중 오류:", expErr);
      }

      // [6] '통계' 시트(gid=0) 최종우마 VLOOKUP 무결성 자동 연동
      try {
        await syncSessionUmaToStatsSheet(googleInfo.spreadsheetId, sessionSheetName, googleInfo.todayMembers, effectiveSessionGameCount);
      } catch (statsSyncErr) {
        console.warn("'통계' 시트 최종우마 동기화 중 오류:", statsSyncErr);
      }

      // [6-2] '레이팅' 및 '레이팅 이력' 시트를 전체 (raw) 대국 기준으로 정합성 동기화 (실시간 갱신 실패·누락 방지)
      try {
        const ratingSyncRes = await recalculateAndSyncAllRatings(googleInfo.spreadsheetId);
        if (ratingSyncRes.success && Object.keys(ratingSyncRes.ratings).length > 0) {
          ratingsMap.value = ratingSyncRes.ratings;
          localStorage.setItem("mahjong_ratings", JSON.stringify(ratingSyncRes.ratings));
          players.forEach(p => {
            const pNorm = normalizeRatingPlayerName(p.name);
            const matched =
              ratingSyncRes.ratings[p.name] ||
              Object.values(ratingSyncRes.ratings).find(r => normalizeRatingPlayerName(r.name) === pNorm);
            if (matched) {
              p.rating = matched.ordinal;
            }
          });
        }
      } catch (ratingSyncErr) {
        console.warn("일괄 동기화 후 레이팅 시트 정합성 동기화 중 오류:", ratingSyncErr);
      }

      // [7] KML 기록 시스템(kml.or.kr/stat255) 신규 대국 자동 동기화 (Worker KV 중복 방지 보장)
      try {
        const kmlGamesPayload: KmlSyncGameInput[] = todayGamesHistory
          .filter((game: any) => !game?.excludeFromSync && Array.isArray(game?.results) && game.results.length === 4)
          .map((game: any) => {
            const pList = game.results.slice(0, 4).map((r: any, idx: number) => ({
              name: String(r?.name || '').trim(),
              score: Number(r?.score || 0),
              wind: idx, // 0: 동, 1: 남, 2: 서, 3: 북
              rank: Number(r?.rank || idx + 1),
            }));
            const sum = pList.reduce((acc: number, p: any) => acc + p.score, 0);
            return {
              gameId: new Date(game.timestamp).getTime().toString(),
              sessionName: sessionSheetName,
              timestamp: game.timestamp,
              gameLength: 1, // 1: 남장(반장전, 0=동장, 1=남장, 2=서장, 3=전장)
              commonPoint: sum < 100000 ? 100000 - sum : 0,
              players: pList,
            };
          });
        if (kmlGamesPayload.length > 0) {
          await syncGamesToKmlViaWorker(kmlGamesPayload);
        }
      } catch (kmlSyncErr) {
        console.warn("KML 기록 시스템 자동 동기화 중 오류 (무시 가능):", kmlSyncErr);
      }

      // [8] 모든 시트 기록 완료 후 Worker KV/메모리 및 클라이언트 캐시 최종 무효화
      notifyWorkerCacheInvalidate(sessionSheetName);

      syncProgress.value = 98;
      
      // 일괄 동기화 완료 후 구글 전체 통계 바로 새로고침
      try {
        const stats = await fetchMemberStats(googleInfo.spreadsheetId);
        googleMemberStats.value = stats;
      } catch (e) {
        console.warn("일괄 동기화 후 통계 로드 실패:", e);
      }
      
      syncProgress.value = 100;
      triggerToast("동기화 성공!");
      return true;
    } else {
      // 새로운 대국이 없더라도 '통계'·'전체 멤버별 통계' B열 총합 수식(C:ZZ), 필터·서식·교차 색상 범위를 최신 행/열까지 동기화
      syncLoaderTitle.value = "'통계' 시트 수식·필터 최신화 중...";
      syncProgress.value = 70;
      try {
        await syncStatsSheetFormatting(googleInfo.spreadsheetId);
        notifyWorkerCacheInvalidate(sessionSheetName);
        try {
          const stats = await fetchMemberStats(googleInfo.spreadsheetId);
          googleMemberStats.value = stats;
        } catch (_) {}
      } catch (fmtErr) {
        console.warn("통계 시트 서식/필터 보충 동기화 중 오류:", fmtErr);
      }
      syncProgress.value = 100;

      if (skipCount > 0 || excludedCount > 0) {
        // 시트에는 이미 올라갔으나 KML에 미등록된 대국이 있을 경우를 대비해 보충 동기화
        let kmlUploaded = 0;
        try {
          const kmlGamesPayload: KmlSyncGameInput[] = todayGamesHistory
            .filter((game: any) => !game?.excludeFromSync && Array.isArray(game?.results) && game.results.length === 4)
            .map((game: any) => {
              const pList = game.results.slice(0, 4).map((r: any, idx: number) => ({
                name: String(r?.name || '').trim(),
                score: Number(r?.score || 0),
                wind: idx,
                rank: Number(r?.rank || idx + 1),
              }));
              const sum = pList.reduce((acc: number, p: any) => acc + p.score, 0);
              return {
                gameId: new Date(game.timestamp).getTime().toString(),
                sessionName: sessionSheetName,
                timestamp: game.timestamp,
                gameLength: 1, // 1: 남장(반장전, 0=동장, 1=남장, 2=서장, 3=전장)
                commonPoint: sum < 100000 ? 100000 - sum : 0,
                players: pList,
              };
            });
          if (kmlGamesPayload.length > 0) {
            const kmlRes = await syncGamesToKmlViaWorker(kmlGamesPayload);
            kmlUploaded = kmlRes.uploadedCount || 0;
          }
        } catch (_) {}

        if (kmlUploaded > 0) {
          triggerToast(`KML 누락 ${kmlUploaded}건 동기화 및 통계 시트 수식·필터 갱신 완료!`);
        } else {
          triggerToast("새로운 대국은 없으나 '통계'·'전체 멤버별 통계' 총합 수식·필터 및 캐시를 최신으로 갱신했습니다!");
        }
        return true;
      } else {
        triggerToast("'통계'·'전체 멤버별 통계' 총합 수식 및 필터 범위를 최신으로 갱신했습니다!");
        return true;
      }
    }
  } catch (err) {
    console.error("일괄 동기화 실패:", err);
    if (isGoogleAuthError(err)) {
      triggerToast("동기화 실패: 로그인 문제일 수 있습니다. 상단 메뉴에서 재로그인 해주세요.");
    } else if (isGoogleQuotaError(err)) {
      triggerToast("구글 시트 분당 읽기 한도에 도달했습니다. 약 30초~1분 후 다시 시도해 주세요.");
    }
    showErrorModal("일괄 동기화 오류", err);
    return false;
  } finally {
    isSaving.value = false;
    setTimeout(() => {
      syncProgress.value = 0;
    }, 1000);
  }
};

// 대국 종료 후 1클릭으로 로컬 저장 + 구글 시트 동기화를 즉시 완결하는 원클릭 액션
const saveAndSyncGame = async () => {
  if (isSyncingGame.value || isGameSynced.value) return;
  isSyncingGame.value = true;

  try {
    // 1. 로컬에 아직 미저장 상태라면 로컬 저장 먼저 안전하게 실행 (데이터 유실 방지)
    //    구글 연동 모드에서는 직후 syncLocalDataToGoogle에서 (raw) 기준 레이팅 정합성 동기화를 수행하므로 중복 실시간 시트 쓰기 생략
    const willSyncToGoogle = googleInfo.isLoggedIn && googleInfo.syncMode === 'google';
    if (!isGameSaved.value) {
      await saveGameToSheet(true, willSyncToGoogle); // silent = true
    }

    // 2. 구글 스프레드시트 일괄 동기화 (확인창 생략)
    if (willSyncToGoogle) {
      const success = await syncLocalDataToGoogle(true); // skipConfirm = true
      if (success) {
        isGameSynced.value = true;
      }
    }
  } catch (err) {
    console.error("원클릭 기록 + 동기화 오류:", err);
  } finally {
    isSyncingGame.value = false;
  }
};

// 오픈스킬 레이팅 전체 전수 동기화 핸들러 (1~8회 레거시 + 9회 이후 전체 raw 경기 순차 재생)
const handleSyncAllRatings = async () => {
  if (!googleInfo.isLoggedIn || !googleInfo.spreadsheetId) {
    alert("구글 로그인 및 스프레드시트 연동이 필요합니다.");
    return;
  }

  const ok = await showConfirm(
    "역대 모든 경기(1~8회 레거시 107경기 + 제9회 이후 모든 raw 경기)를 순차 재계산하여 '레이팅' 시트에 전수 동기화하시겠습니까?\n\n※ 기존 '레이팅' 시트가 없으면 자동 생성되며, 최신 레이팅순으로 정렬되어 갱신됩니다."
  );
  if (!ok) return;

  isSaving.value = true;
  syncProgress.value = 10;
  syncLoaderTitle.value = "역대 경기 순차 재계산 및 레이팅 시트 동기화 중...";

  try {
    syncProgress.value = 30;
    const result = await recalculateAndSyncAllRatings(googleInfo.spreadsheetId);
    const updatedRatings = result.ratings;
    syncProgress.value = 85;

    // 로컬 상태 및 스토리지 갱신
    ratingsMap.value = updatedRatings;
    localStorage.setItem("mahjong_ratings", JSON.stringify(updatedRatings));

    players.forEach(p => {
      if (updatedRatings[p.name]) {
        p.rating = updatedRatings[p.name].ordinal;
      }
    });

    syncProgress.value = 100;
    triggerToast("레이팅 전수 동기화가 성공적으로 완료되었습니다!");
  } catch (err) {
    console.error("레이팅 전수 동기화 실패:", err);
    showErrorModal("레이팅 전수 동기화 오류", err);
  } finally {
    isSaving.value = false;
    setTimeout(() => {
      syncProgress.value = 0;
    }, 1000);
  }
};

// 설정창에서 '기존 회차'를 클릭했을 때 팝업 기동
const openChooseSessionPopup = async () => {
  await loadGoogleSessions();
  isShowChooseSessionPopup.value = true;
};

// 기존 회차 이어하기 팝업 확인 처리
const confirmLoadSession = async () => {
  if (!selectedSessionToLoad.value) return;
  isShowChooseSessionPopup.value = false;
  isShowSessionChoosePopup.value = false;
  modalInfo.isOpen = false; // 설정 창도 닫아주기
  await loadExistingSession(selectedSessionToLoad.value);
};

// 신규 회차 시작 팝업 확인 처리
const confirmStartNewDay = async () => {
  isShowSessionChoosePopup.value = false;
  modalInfo.isOpen = false; // 설정 창도 닫아주기
  await startNewDay();
};

// 회차 미연동으로 시작 처리
const dismissSessionChoosePopup = () => {
  isShowSessionChoosePopup.value = false;
  modalInfo.isOpen = false;
  currentSessionSheetName.value = "";
  localStorage.removeItem("current_session_sheet_name");
  triggerToast("회차 미연동 상태로 시작합니다.");
};

// 총 우마 창에서 특정 대국 행을 클릭했을 때의 차트 팝업 기동
const handleHistoryGameClick = (index: number) => {
  if (index < 0 || index >= todayGamesHistory.length) return;
  const game = todayGamesHistory[index];
  if (!game || !game.records || !Array.isArray(game.records.score) || game.records.score.length === 0) {
    triggerToast("국별 상세 성적이 존재하지 않아 그래프를 표시할 수 없습니다.");
    return;
  }
  
  // 플레이어 이름 목록 셋업
  const names = game.playerNames || game.results.map((r: any) => r.name);
  chartPlayers.value = names.map((n: string) => ({ name: n }));
  chartRecords.value = JSON.parse(JSON.stringify(game.records));
  
  // 과거 대국 전용 차트 모달 기동
  showModal('history_chart');
};

// 구글 스프레드시트로부터 기존 회차 정보를 읽어와 로컬 상태(멤버 풀, 누적 점수, 대국 이력)를 역으로 완벽하게 복원합니다.
const loadExistingSession = async (cleanTitle: string) => {
  if (!cleanTitle) return;
  const isConfirmed = await showConfirm(`'${cleanTitle}' 회차의 기존 데이터를 불러와서 기록을 이어 나가시겠습니까?\n(로컬 데이터는 삭제됩니다.)`);
  if (!isConfirmed) return;

  isSaving.value = true;
  syncProgress.value = 15;
  syncLoaderTitle.value = `'${cleanTitle}' 회차 데이터 복원 중...`;

  try {
    // API 호출 전 토큰 유효성 확보 및 GAPI 적재 복구
    try {
      await ensureValidToken();
    } catch (authErr) {
      console.warn("세션 복원 중 토큰 만료 감지, 로그인 유도:", authErr);
      const confirmLogin = await showConfirm("구글 로그인 세션이 만료되었습니다.\n세션을 연장하고 회차 데이터를 불러오기 위해 다시 로그인하시겠습니까?");
      if (confirmLogin) {
        isManualLogin.value = false;
        isRestorePending.value = cleanTitle;
        googleLogin();
      }
      isSaving.value = false;
      return;
    }

    // 0. 로컬에 남아있던 이전 대국 이력을 영구 백업 보관소에 안전 보존한 뒤 캐시 초기화
    todayGamesHistory.forEach((g: any) => ensureGameInPermanentBackup(g));
    backupRefreshNonce.value++;
    todayGamesHistory.length = 0;
    localStorage.removeItem("today_games_history");

    // 1. 활성 회차 시트 이름 스위칭
    currentSessionSheetName.value = cleanTitle;
    localStorage.setItem("current_session_sheet_name", cleanTitle);

    // 2~3. 멤버 목록(raw A2:E50) + 대국 이력(데이터 A2:V) + 대국 요약(raw F2:W)을 batchGet 1회 Read로 일괄 복원
    syncProgress.value = 45;
    let rawRows: any[][] = [];
    let dataRows: any[][] = [];
    let rawDataRows: any[][] = [];

    try {
      const [mRows, dRows, sRows] = await batchGetSheetValues(googleInfo.spreadsheetId, [
        `'${cleanTitle} (raw)'!A2:E50`,
        `'${cleanTitle} (데이터)'!A2:V`,
        `'${cleanTitle} (raw)'!F2:W`,
      ]);
      rawRows = mRows;
      dataRows = dRows;
      rawDataRows = sRows;
    } catch {
      // 구버전 20열(A2:T) 시트 또는 일부 시트 미존재 폴백
      try {
        const [mRows, dRows, sRows] = await batchGetSheetValues(googleInfo.spreadsheetId, [
          `'${cleanTitle} (raw)'!A2:E50`,
          `'${cleanTitle} (데이터)'!A2:T`,
          `'${cleanTitle} (raw)'!F2:W`,
        ]);
        rawRows = mRows;
        dataRows = dRows;
        rawDataRows = sRows;
      } catch {
        const rawRes = await getSheetValuesWithRetry(
          googleInfo.spreadsheetId,
          `'${cleanTitle} (raw)'!A2:E50`
        );
        rawRows = rawRes.result.values || [];
        try {
          const dataRes = await getSheetValuesWithRetry(
            googleInfo.spreadsheetId,
            `'${cleanTitle} (데이터)'!A2:V`
          );
          dataRows = dataRes.result.values || [];
        } catch {
          const dataRes = await getSheetValuesWithRetry(
            googleInfo.spreadsheetId,
            `'${cleanTitle} (데이터)'!A2:T`
          );
          dataRows = dataRes.result.values || [];
        }
        try {
          const rawDataRes = await getSheetValuesWithRetry(
            googleInfo.spreadsheetId,
            `'${cleanTitle} (raw)'!F2:W`
          );
          rawDataRows = rawDataRes.result.values || [];
        } catch (e) {
          console.warn("raw 시트에서 대국 요약 리스트 로드 실패:", e);
        }
      }
    }

    const restoredMembers: string[] = [];
    const restoredPoints: Record<string, number> = {};

    rawRows.forEach((row: any) => {
      const name = row[0]; // A열: 이름
      let pts = parseFloat(row[2]) || 0; // C열: 누적 우마
      if (isNaN(pts)) pts = 0;
      if (name && name.trim()) {
        const cleanName = name.trim();
        restoredMembers.push(cleanName);
        restoredPoints[cleanName] = pts;
      }
    });

    // 멤버 풀 및 누적 포인트 상태 갱신 (빈 껍데기 세션 복원 시 로컬 캐시 훼손 차단)
    if (restoredMembers.length > 0) {
      googleInfo.todayMembers = restoredMembers;
      localStorage.setItem("today_members", JSON.stringify(restoredMembers));
      
      Object.keys(localPoints).forEach(key => delete localPoints[key]);
      Object.assign(localPoints, restoredPoints);
      localStorage.setItem("today_members_points", JSON.stringify(restoredPoints));
    }

    syncProgress.value = 70;

    const gamesMap: Record<string, {
      timestamp: string,
      isManual?: boolean,
      results: Record<string, { name: string, score: number, uma: number, rank: number }>,
      playerNames: string[],
      rounds: Record<number, {
        roundName: string,
        roundStatus: string,
        players: Record<string, {
          deltaScore: number,
          finalScore: number,
          isRiichi: boolean,
          isWin: boolean,
          isLose: boolean,
          isTenpai: boolean,
          isDealer: boolean,
          pureWinScore: number,
          isCheat: boolean,
          beolbuCount: number
        }>
      }>
    }> = {};

    dataRows.forEach((row: any) => {
      const timestamp = row[0]; // A열: 대국 일시
      const gameId = row[1];    // B열: 대국 ID
      const roundName = row[2]; // C열: 국 이름
      const r = parseInt(row[3]) || 0; // D열: 국 번호
      const roundStatus = row[4]; // E열: 국 상태
      const name = row[5];      // F열: 플레이어 이름
      const isDealer = row[6] === 'TRUE'; // G열: 친 여부
      const deltaScore = parseInt(row[7]) || 0; // H열: 득실점
      const score = parseInt(row[8]) || 0; // I열: 최종 점수
      const isRiichi = row[9] === 'TRUE'; // J열: 리치 여부
      const isWin = row[10] === 'TRUE'; // K열: 화료 여부
      const isLose = row[11] === 'TRUE'; // L열: 방총 여부
      const isTenpai = row[12] === 'TRUE'; // M열: 텐파이 여부
      const rank = parseInt(row[13]) || 1;  // N열: 최종 순위
      const uma = parseFloat(row[14]) || 0;  // O열: 최종 우마
      const pureWinScore = parseInt(row[19]) || 0; // T열: 순수 화료 점수
      const isCheat = (row[20] !== undefined && row[20] !== '')
        ? (row[20] === 'TRUE')
        : (roundStatus === 'cheat' && deltaScore < 0); // U열: 촌보 여부 (하위호환 지원)
      const beolbuCount = parseInt(row[21]) || 0; // V열: 벌부 횟수

      const cleanGameId = gameId ? gameId.toString().trim() : '';
      const cleanPlayerName = name ? name.toString().trim() : '';

      if (!cleanGameId || !cleanPlayerName) return;

      if (!gamesMap[cleanGameId]) {
        let parsedTime = new Date().toISOString();
        const numId = Number(cleanGameId);
        if (!isNaN(numId) && numId > 0) {
          parsedTime = new Date(numId).toISOString();
        } else if (timestamp) {
          // '2026. 7. 12. 오전 12:45:00' 형태 파싱 호환성 처리
          const cleanTimeStr = timestamp.replace("오전", "AM").replace("오후", "PM").replace(/\./g, '/');
          const d = new Date(cleanTimeStr);
          if (!isNaN(d.getTime())) {
            parsedTime = d.toISOString();
          }
        }
        gamesMap[cleanGameId] = {
          timestamp: parsedTime,
          results: {},
          playerNames: [],
          rounds: {}
        };
      }

      if (!gamesMap[cleanGameId].playerNames.includes(cleanPlayerName)) {
        gamesMap[cleanGameId].playerNames.push(cleanPlayerName);
      }

      // 국별로 계속 루프가 돌면서 덮어씌워지므로, 결국 해당 대국ID의 최종 국 결과(최종점수/순위/우마)가 남음
      gamesMap[cleanGameId].results[cleanPlayerName] = {
        name: cleanPlayerName,
        score,
        uma,
        rank
      };

      if (r > 0) {
        if (!gamesMap[cleanGameId].rounds[r]) {
          gamesMap[cleanGameId].rounds[r] = {
            roundName: roundName || `${r}국`,
            roundStatus: roundStatus || '',
            players: {}
          };
        }
        gamesMap[cleanGameId].rounds[r].players[cleanPlayerName] = {
          deltaScore,
          finalScore: score,
          isRiichi,
          isWin,
          isLose,
          isTenpai,
          isDealer,
          pureWinScore,
          isCheat,
          beolbuCount
        };
      }
    });

    // 대국 요약 정보(raw) 파싱 (공탁금 포함 최종 점수 및 동/남/서/북 좌석 순서 정밀 보정 + 수동 대국 복원)
    rawDataRows.forEach((row: any) => {
      const gameId = row[0] ? row[0].toString().trim() : '';
      if (!gameId) return;

      const timestamp = row[1];
      let parsedTime = new Date().toISOString();
      const numId = Number(gameId);
      if (!isNaN(numId) && numId > 0) {
        parsedTime = new Date(numId).toISOString();
      } else if (timestamp) {
        const cleanTimeStr = timestamp.replace("오전", "AM").replace("오후", "PM").replace(/\./g, '/');
        const d = new Date(cleanTimeStr);
        if (!isNaN(d.getTime())) {
          parsedTime = d.toISOString();
        }
      }

      const results: Record<string, { name: string, score: number, uma: number, rank: number }> = {};
      const playerNames: string[] = [];

      for (let i = 0; i < 4; i++) {
        const offset = 2 + i * 4;
        if (row[offset]) {
          const pName = row[offset].toString().trim();
          const pRank = parseInt(row[offset + 1]) || 4;
          const pScore = parseInt(row[offset + 2]) || 0;
          const pUma = parseFloat(row[offset + 3]) || 0;
          results[pName] = {
            name: pName,
            score: pScore,
            uma: pUma,
            rank: pRank
          };
          playerNames.push(pName);
        }
      }

      if (playerNames.length === 4) {
        if (gamesMap[gameId]) {
          // 상세 시트에서 이미 파싱된 대국이라도 raw 시트의 동/남/서/북 순서 및 공탁금 포함 최종 점수로 보정
          gamesMap[gameId].results = results;
          gamesMap[gameId].playerNames = playerNames;
        } else {
          gamesMap[gameId] = {
            timestamp: parsedTime,
            isManual: true,
            results,
            playerNames,
            rounds: {}
          };
        }
      }
    });

    // Map을 배열로 환원
    const restoredHistory = Object.keys(gamesMap).map(gameId => {
      const g = gamesMap[gameId];
      const playerNames = g.playerNames;

      // 수동 입력 대국 복원 지원
      if (g.isManual) {
        const resultsArr = playerNames.map(name => g.results[name] || { name, score: 25000, uma: 0, rank: 4 });
        return {
          timestamp: g.timestamp,
          results: resultsArr,
          records: null,
          playerNames: playerNames,
          isManual: true
        };
      }

      // 4명이 꽉 차지 않을 경우 방어 코드
      while (playerNames.length < 4) {
        const missing = Object.values(g.results).find(r => !playerNames.includes(r.name));
        if (missing) {
          playerNames.push(missing.name);
        } else {
          playerNames.push(`플레이어${playerNames.length + 1}`);
        }
      }

      // playerNames의 정해진 순서대로 resultsArr를 100% 일치시켜 정렬 정산
      const resultsArr = playerNames.map(name => g.results[name] || { name, score: 25000, uma: 0, rank: 4 });

      // records 구조 복원
      const restoredRecords: any = {
        time: ["ㅤ"],
        score: [[], [], [], []],
        riichi: [[false, false, false, false]],
        win: [[false, false, false, false]],
        lose: [[false, false, false, false]],
        tenpai: [[false, false, false, false]],
        cheat: [[false, false, false, false]],
        beolbu: [[0, 0, 0, 0]],
        status: ["initial"],
        riichiOrder: [[]],
        dealer: [0],
        pureWinScore: [0]
      };

      // 플레이어별 시작 점수 세팅
      // 모든 게임의 시작 점수는 유저 규칙상 25000(또는 설정된 시작 점수)으로 고정합니다.
      const startScore = Number(option.startingScore || 25000);

      for (let pIdx = 0; pIdx < 4; pIdx++) {
        restoredRecords.score[pIdx].push(startScore);
      }

      // 국별 데이터 추가
      const roundIds = Object.keys(g.rounds).map(Number).sort((a, b) => a - b);
      roundIds.forEach(r => {
        const roundData = g.rounds[r];
        
        restoredRecords.time.push(roundData.roundName);
        restoredRecords.time.push("ㅤ");

        restoredRecords.status.push(roundData.roundStatus);

        let dealerIdx = 0;
        const roundRiichi = [false, false, false, false];
        const roundWin = [false, false, false, false];
        const roundLose = [false, false, false, false];
        const roundTenpai = [false, false, false, false];
        const roundCheat = [false, false, false, false];
        const roundBeolbu = [0, 0, 0, 0];
        let roundPureWinScore = 0;

        for (let pIdx = 0; pIdx < 4; pIdx++) {
          const name = playerNames[pIdx];
          const pData = roundData.players[name];
          const prevScore = restoredRecords.score[pIdx][restoredRecords.score[pIdx].length - 1]; // 이전 국의 최종 점수 (또는 시작 점수)
          
          if (pData) {
            restoredRecords.score[pIdx].push(pData.deltaScore);
            // 버그가 있는 pData.finalScore 대신, 이전 국 점수에 deltaScore를 누적 합산하여 복원
            const calculatedFinal = prevScore + pData.deltaScore;
            restoredRecords.score[pIdx].push(calculatedFinal);

            if (pData.isDealer) {
              dealerIdx = pIdx;
            }
            roundRiichi[pIdx] = pData.isRiichi;
            roundWin[pIdx] = pData.isWin;
            roundLose[pIdx] = pData.isLose;
            roundTenpai[pIdx] = pData.isTenpai;
            roundCheat[pIdx] = Boolean(pData.isCheat);
            roundBeolbu[pIdx] = Number(pData.beolbuCount || 0);
            if (pData.pureWinScore !== undefined) {
              roundPureWinScore = pData.pureWinScore;
            }
          } else {
            restoredRecords.score[pIdx].push(0);
            restoredRecords.score[pIdx].push(prevScore);
          }
        }

        restoredRecords.dealer.push(dealerIdx);
        restoredRecords.riichi.push(roundRiichi);
        restoredRecords.win.push(roundWin);
        restoredRecords.lose.push(roundLose);
        restoredRecords.tenpai.push(roundTenpai);
        restoredRecords.cheat.push(roundCheat);
        restoredRecords.beolbu.push(roundBeolbu);
        restoredRecords.riichiOrder.push([]);
        restoredRecords.pureWinScore.push(roundPureWinScore);
      });

      if (restoredRecords.time.length > 0 && restoredRecords.time[restoredRecords.time.length - 1] === 'ㅤ') {
        restoredRecords.time[restoredRecords.time.length - 1] = '결과';
      }

      return {
        timestamp: g.timestamp,
        results: resultsArr,
        records: restoredRecords,
        playerNames: playerNames
      };
    });

    // 시간 오름차순(오래된 순) 정렬
    restoredHistory.sort((a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime());

    // 대국 이력 상태 갱신
    todayGamesHistory.length = 0;
    restoredHistory.forEach(h => todayGamesHistory.push(h));
    localStorage.setItem("today_games_history", JSON.stringify(restoredHistory));

    // 4. 게임 상태 리셋 가드 (기존 찌꺼기 싹 날리고 깨끗하게 상태 싱크)
    // 단, 불러오는 세션이 현재 진행 중인 세션이고 대국이 진행 중인 상태였다면 resetAll을 건너뛰어 대국 상태 유지!
    const isSameSession = (localStorage.getItem("current_session_sheet_name") === cleanTitle);
    const wasPlayingGame = (records.time.length > 1 && !isGameSaved.value);

    if (isSameSession && wasPlayingGame) {
      console.log("동일한 회차 이어하기 감지: 진행 중이던 현재 대국 정보를 덮어쓰지 않고 유지합니다.");
      // isGameSaved 상태와 로컬 진행 중이던 대국 정보를 유지
    } else {
      resetAll();
      isGameSaved.value = true;
      localStorage.setItem("is_game_saved", "true");
      
      // 로컬 스토리지 진행 게임 데이터 캐시들도 리셋 상태로 동기화 갱신
      localStorage.setItem("mahjong_players", JSON.stringify(players));
      localStorage.setItem("mahjong_records", JSON.stringify(records));
      localStorage.setItem("mahjong_panelInfo", JSON.stringify(panelInfo));
    }

    syncProgress.value = 100;
    triggerToast("기존 회차 데이터 복원이 처리되었습니다.");
  } catch (err) {
    console.error("기존 회차 세션 복원 중 실패:", err);
    showErrorModal("회차 복원 실패", err);
  } finally {
    isSaving.value = false;
    setTimeout(() => {
      syncProgress.value = 0;
      // 복원 완료 후, 4인 선택 및 자리뽑기 모달 즉시 기동!
      showModal('choose_seat');
    }, 800);
  }
};

// 새로운 날 시작 (로컬 성적 및 명단 초기화)
const startNewDay = async () => {
  const isConfirmed = await showConfirm("로컬에 기록된 오늘 하루의 점수 및 명단 세션이 완전히 초기화됩니다. 새로운 회차를 시작하시겠습니까?");
  if (!isConfirmed) return;

  // 로컬 초기화 전 기존 기록은 영구 백업 보관소에 안전 보관
  todayGamesHistory.forEach((g: any) => ensureGameInPermanentBackup(g));
  backupRefreshNonce.value++;

  // 로컬 초기화
  localStorage.removeItem("today_members");
  localStorage.removeItem("today_members_points");
  localStorage.removeItem("today_games_history");
  localStorage.removeItem("current_session_sheet_name");
  currentSessionSheetName.value = "";
  googleInfo.todayMembers = [];
  todayGamesHistory.length = 0; // 반응형 배열 비우기
  Object.keys(localPoints).forEach(key => delete localPoints[key]);

  // 경기기록 스코어 리셋
  resetAll();



  alert("모든 기록이 초기화되었습니다. 새로운 회차의 대국 멤버를 지정해주세요.");
  hideModal();
  showModal('choose_seat');
};

// localPoints 누적 점수 전체 재계산 공용 헬퍼
const recalculateLocalPointsFromHistory = () => {
  Object.keys(localPoints).forEach(key => {
    localPoints[key] = 0;
  });

  todayGamesHistory.forEach((game) => {
    if (game.results) {
      game.results.forEach((r: any) => {
        const prev = localPoints[r.name] || 0;
        localPoints[r.name] = parseFloat((prev + r.uma).toFixed(1));
      });
    }
  });
  localStorage.setItem("today_members_points", JSON.stringify(localPoints));
};

// 로컬 총 우마 목록에서만 특정 대국 제거 (영구 백업 보관소에는 항상 보존)
const removeGameFromLocalHistoryOnly = (index: number, silent = false) => {
  if (index < 0 || index >= todayGamesHistory.length) return;
  const target = todayGamesHistory[index];
  if (target) {
    ensureGameInPermanentBackup(target);
    backupRefreshNonce.value++;
  }
  todayGamesHistory.splice(index, 1);
  localStorage.setItem("today_games_history", JSON.stringify(todayGamesHistory));
  recalculateLocalPointsFromHistory();
  if (!silent) {
    triggerToast(`${index + 1}회전 대국이 총 우마에서 제거되었습니다. (백업 보관소 유지)`);
  }
};

// 구글 시트 3곳 + 통계 헤더 + 레이팅 + KML + 캐시 일괄 제거 (로컬 백업 보관소는 항상 보존)
const handleDeleteGameFromSheets = async (payload: {
  gameId: string;
  sessionTitle: string;
  removeFromLocalHistory?: boolean;
  keepInLocalAsExcluded?: boolean;
  gameSnapshot?: any;
  localIndex?: number;
}): Promise<boolean> => {
  const cleanGameId = String(payload.gameId || "").trim();
  if (!cleanGameId) return false;
  if (!googleInfo.isLoggedIn || !googleInfo.spreadsheetId) {
    alert("구글 로그인 및 스프레드시트 연동이 필요합니다.");
    return false;
  }

  try {
    await ensureValidToken();
  } catch (authErr) {
    console.warn("시트 대국 제거 중 토큰 만료:", authErr);
    const confirmLogin = await showConfirm("구글 로그인 세션이 만료되었습니다.\n다시 로그인하시겠습니까?");
    if (confirmLogin) {
      isManualLogin.value = false;
      googleLogin();
    }
    return false;
  }

  // 1. 시트 삭제 직전, 로컬 영구 백업 보관소에 해당 대국 스냅샷을 선행 보존 (절대 유실 방지)
  const matchedLocalIdx =
    typeof payload.localIndex === "number" &&
    payload.localIndex >= 0 &&
    payload.localIndex < todayGamesHistory.length
      ? payload.localIndex
      : todayGamesHistory.findIndex((g: any) => getGameIdFromTimestamp(g?.timestamp) === cleanGameId);

  const snapshotSource =
    (matchedLocalIdx !== -1 ? todayGamesHistory[matchedLocalIdx] : null) || payload.gameSnapshot;
  if (snapshotSource) {
    ensureGameInPermanentBackup(snapshotSource, {
      isSheetDeletedBackup: true,
      deletedFromSheetAt: new Date().toISOString(),
      deletedFromSheetSession: payload.sessionTitle || currentSessionSheetName.value || "",
    });
    backupRefreshNonce.value++;
  }

  isSaving.value = true;
  syncProgress.value = 5;
  syncLoaderTitle.value = "구글 시트에서 대국 기록 안전 제거 중...";

  try {
    const res = await deleteGameFromSheets(
      googleInfo.spreadsheetId,
      cleanGameId,
      snapshotSource?.timestamp,
      {
        sessionTitle: payload.sessionTitle || currentSessionSheetName.value || undefined,
        recalculateRatings: true,
        deleteFromKml: true,
        updateStatsHeader: true,
        onProgress: (pct, msg) => {
          syncProgress.value = pct;
          syncLoaderTitle.value = msg;
        },
      }
    );

    // 2. 레이팅 및 전체 스탯 로컬 캐시 갱신
    if (res.ratingsRecalculated && res.updatedRatings && Object.keys(res.updatedRatings).length > 0) {
      ratingsMap.value = res.updatedRatings;
      localStorage.setItem("mahjong_ratings", JSON.stringify(res.updatedRatings));
      players.forEach((p) => {
        const pNorm = normalizeRatingPlayerName(p.name);
        const matched =
          res.updatedRatings![p.name] ||
          Object.values(res.updatedRatings!).find((r) => normalizeRatingPlayerName(r.name) === pNorm);
        if (matched) {
          p.rating = matched.ordinal;
        }
      });
    }
    try {
      const stats = await fetchMemberStats(googleInfo.spreadsheetId, true);
      if (stats.length > 0) googleMemberStats.value = stats;
    } catch (_) {}

    // 3. 로컬 총 우마 반영 (백업 보관소는 항상 유지)
    if (matchedLocalIdx !== -1) {
      if (payload.removeFromLocalHistory) {
        todayGamesHistory.splice(matchedLocalIdx, 1);
        localStorage.setItem("today_games_history", JSON.stringify(todayGamesHistory));
        recalculateLocalPointsFromHistory();
      } else if (payload.keepInLocalAsExcluded) {
        todayGamesHistory[matchedLocalIdx].excludeFromSync = true;
        todayGamesHistory[matchedLocalIdx].sheetDeletedAt = new Date().toISOString();
        localStorage.setItem("today_games_history", JSON.stringify(todayGamesHistory));
      }
    }

    syncProgress.value = 100;
    backupRefreshNonce.value++;

    const totalDeleted = res.globalDeletedRows + res.sessionDataDeletedRows + res.rawDeletedRows;
    if (totalDeleted === 0) {
      triggerToast("시트에 일치하는 대국 기록이 없었습니다. (로컬 백업 유지)", "info");
    } else {
      const parts = [
        `전체기록 ${res.globalDeletedRows}행`,
        `회차데이터 ${res.sessionDataDeletedRows}행`,
        `raw ${res.rawDeletedRows}건`,
      ];
      if (res.ratingsRecalculated) parts.push("레이팅 재계산");
      if (res.kmlDeleted) parts.push("KML 삭제");
      else if (res.kmlError) parts.push("⚠ KML 삭제 실패(확인 필요)");
      if (res.sheetBackupLogged) parts.push("시트 백업로그 보관");
      triggerToast(`시트 대국 제거 완료 (${parts.join(" · ")}) — 언제든 Undo 복구 가능`, res.kmlError ? "error" : "success");
    }
    return true;
  } catch (err) {
    console.error("구글 시트 대국 제거 실패:", err);
    if (isGoogleAuthError(err)) {
      triggerToast("시트 제거 실패: 로그인 세션 만료. 재로그인 후 다시 시도해 주세요.");
    } else if (isGoogleQuotaError(err)) {
      triggerToast("구글 시트 요청 한도에 도달했습니다. 잠시 후 다시 시도해 주세요.");
    }
    backupRefreshNonce.value++;
    showErrorModal("구글 시트 대국 제거 오류", err);
    return false;
  } finally {
    isSaving.value = false;
    setTimeout(() => {
      syncProgress.value = 0;
    }, 900);
  }
};

// 삭제 직전 백업 스냅샷(로컬 또는 구글 시트 '삭제 백업 로그 (시스템)')을 1클릭으로 시트에 원상 복구(Undo)
const handleRestoreSheetDeleteSnapshot = async (snapshot: SheetDeleteSnapshot): Promise<boolean> => {
  if (!snapshot || !snapshot.gameId) return false;
  if (!googleInfo.isLoggedIn || !googleInfo.spreadsheetId) {
    alert("구글 로그인 및 스프레드시트 연동이 필요합니다.");
    return false;
  }

  try {
    await ensureValidToken();
  } catch (authErr) {
    const confirmLogin = await showConfirm("구글 로그인 세션이 만료되었습니다.\n다시 로그인하시겠습니까?");
    if (confirmLogin) {
      isManualLogin.value = false;
      googleLogin();
    }
    return false;
  }

  isSaving.value = true;
  syncProgress.value = 5;
  syncLoaderTitle.value = "삭제된 대국 기록을 구글 시트로 원상 복구 중...";

  try {
    const res = await restoreDeletedGameSnapshotToSheets(googleInfo.spreadsheetId, snapshot, {
      recalculateRatings: true,
      syncKml: true,
      updateStatsHeader: true,
      onProgress: (pct, msg) => {
        syncProgress.value = pct;
        syncLoaderTitle.value = msg;
      },
    });

    if (res.ratingsRecalculated && res.updatedRatings && Object.keys(res.updatedRatings).length > 0) {
      ratingsMap.value = res.updatedRatings;
      localStorage.setItem("mahjong_ratings", JSON.stringify(res.updatedRatings));
      players.forEach((p) => {
        const pNorm = normalizeRatingPlayerName(p.name);
        const matched =
          res.updatedRatings![p.name] ||
          Object.values(res.updatedRatings!).find((r) => normalizeRatingPlayerName(r.name) === pNorm);
        if (matched) {
          p.rating = matched.ordinal;
        }
      });
    }
    try {
      const stats = await fetchMemberStats(googleInfo.spreadsheetId, true);
      if (stats.length > 0) googleMemberStats.value = stats;
    } catch (_) {}

    syncProgress.value = 100;
    backupRefreshNonce.value++;

    const restoredTotal = res.globalRestoredRows + res.sessionDataRestoredRows + res.rawRestoredRows;
    if (restoredTotal === 0) {
      triggerToast("해당 대국은 이미 모든 시트에 존재하고 있어 중복 복구 없이 완료되었습니다.", "info");
    } else {
      const parts = [
        `전체기록 ${res.globalRestoredRows}행`,
        `회차데이터 ${res.sessionDataRestoredRows}행`,
        `raw ${res.rawRestoredRows}건`,
      ];
      if (res.ratingsRecalculated) parts.push("레이팅 재계산");
      if (res.kmlSynced) parts.push("KML 재동기화");
      else if (res.kmlAlreadySynced) parts.push("KML 기등록 유지");
      triggerToast(`시트 원상 복구(Undo) 완료! (${parts.join(" · ")})`);
    }
    return true;
  } catch (err) {
    console.error("시트 원상 복구 실패:", err);
    showErrorModal("시트 원상 복구(Undo) 오류", err);
    return false;
  } finally {
    isSaving.value = false;
    setTimeout(() => {
      syncProgress.value = 0;
    }, 900);
  }
};

// 총 우마에서 '시트 삭제됨(동기화 제외)' 대국의 재동기화 포함 여부 토글
const handleToggleExcludeFromSync = (index: number) => {
  if (index < 0 || index >= todayGamesHistory.length) return;
  const target = todayGamesHistory[index];
  if (!target) return;
  target.excludeFromSync = !target.excludeFromSync;
  localStorage.setItem("today_games_history", JSON.stringify(todayGamesHistory));
  if (target.excludeFromSync) {
    triggerToast(`${index + 1}회전 대국이 자동 동기화에서 제외되었습니다.`);
  } else {
    triggerToast(`${index + 1}회전 대국이 다음 동기화 대상에 다시 포함되었습니다.`);
  }
};

// 회차 대국 기록 무효 처리 (구글 연동 중이면 3-옵션 선택 팝업, 로컬 모드면 로컬 총 우마만 제거)
const invalidateGame = async (index: number) => {
  if (index < 0 || index >= todayGamesHistory.length) return;
  const target = todayGamesHistory[index];
  if (!target) return;

  if (googleInfo.isLoggedIn && googleInfo.spreadsheetId && googleInfo.syncMode === 'google') {
    invalidateDialog.index = index;
    invalidateDialog.game = target;
    invalidateDialog.isOpen = true;
    return;
  }

  const confirmInvalidate = await showConfirm(
    `${index + 1}회전 대국 기록을 총 우마에서 무효(제거) 처리하시겠습니까?\n※ 로컬 백업 보관소에는 그대로 보존됩니다.`
  );
  if (!confirmInvalidate) return;

  removeGameFromLocalHistoryOnly(index);
};

const closeInvalidateDialog = () => {
  invalidateDialog.isOpen = false;
  invalidateDialog.index = -1;
  invalidateDialog.game = null;
};

const executeInvalidateOption = async (mode: 'both' | 'sheet_only' | 'local_only') => {
  const idx = invalidateDialog.index;
  const target = invalidateDialog.game;
  closeInvalidateDialog();
  if (idx < 0 || !target) return;

  if (mode === 'local_only') {
    removeGameFromLocalHistoryOnly(idx);
    return;
  }

  const gameId = getGameIdFromTimestamp(target.timestamp);
  if (!gameId) {
    alert("대국 ID를 확인할 수 없어 시트 제거를 진행할 수 없습니다.");
    return;
  }

  const sessName = currentSessionSheetName.value || "";
  const confirmMsg =
    mode === 'both'
      ? `[시트 + 로컬 총 우마 모두 제거]\n\n대상: ${idx + 1}회전 (ID: ${gameId})\n회차: ${sessName || '자동 탐색'}\n\n- 전체 국별기록 (데이터), 회차 (데이터), 회차 (raw)에서 제거\n- 통계 국수 헤더 · 레이팅/이력 · KML · 캐시 일괄 정리\n- 현재 기기 총 우마에서도 제거 (로컬 백업 보관소에는 안전 보존)\n\n진행하시겠습니까?`
      : `[구글 시트에서만 제거 (로컬 총 우마 유지)]\n\n대상: ${idx + 1}회전 (ID: ${gameId})\n회차: ${sessName || '자동 탐색'}\n\n- 시트 3곳 + 통계/레이팅/KML 일괄 제거\n- 로컬 총 우마에 그대로 유지하되 '시트 삭제됨(동기화 제외)' 표시\n- 로컬 백업 보관소에도 안전 보존\n\n진행하시겠습니까?`;

  const ok = await showConfirm(confirmMsg);
  if (!ok) return;

  await handleDeleteGameFromSheets({
    gameId,
    sessionTitle: sessName,
    removeFromLocalHistory: mode === 'both',
    keepInLocalAsExcluded: mode === 'sheet_only',
    gameSnapshot: target,
    localIndex: idx,
  });
};

// 오류 대국 결과 직접 입력 (수동 기록)
const addManualGame = (results: any[]) => {
  const manualGame = {
    timestamp: new Date().toISOString(),
    results: results,
    records: null,
    playerNames: results.map((r: any) => r.name),
    isManual: true
  };
  todayGamesHistory.push(manualGame);
  localStorage.setItem("today_games_history", JSON.stringify(todayGamesHistory));
  saveToPermanentBackup(manualGame);
  recalculateLocalPointsFromHistory();

  triggerToast("수동 대국 결과 기록 완료!");
};

// 회차 대국 기록 순서 조정 (위/아래로 이동)
const moveGameInHistory = (index: number, direction: 'up' | 'down') => {
  if (direction === 'up' && index > 0) {
    const temp = todayGamesHistory[index];
    todayGamesHistory[index] = todayGamesHistory[index - 1];
    todayGamesHistory[index - 1] = temp;
  } else if (direction === 'down' && index < todayGamesHistory.length - 1) {
    const temp = todayGamesHistory[index];
    todayGamesHistory[index] = todayGamesHistory[index + 1];
    todayGamesHistory[index + 1] = temp;
  }
  localStorage.setItem("today_games_history", JSON.stringify(todayGamesHistory));
  recalculateLocalPointsFromHistory();
};

// 로컬 영구 백업 보관소(최대 50판)에 대국 저장
const saveToPermanentBackup = (game: any) => {
  try {
    ensureGameInPermanentBackup(game, undefined, 50);
    backupRefreshNonce.value++;
  } catch (e) {
    console.warn("영구 백업 저장 실패:", e);
  }
};

// 로컬 백업 보관소에서 선택한 게임을 현재 세션(오늘 회차)의 맨 뒤에 추가
const addBackupGameToCurrent = (game: any) => {
  // 깊은 복사 및 복구 메타 정리
  const clonedGame = JSON.parse(JSON.stringify(game));
  delete clonedGame.isSheetDeletedBackup;
  delete clonedGame.deletedFromSheetAt;
  delete clonedGame.deletedFromSheetSession;
  delete clonedGame.excludeFromSync;
  delete clonedGame.sheetDeletedAt;
  delete clonedGame.playersSnapshot;
  delete clonedGame.panelInfoSnapshot;
  delete clonedGame.riichiOrderSnapshot;
  delete clonedGame.backupReason;

  // 원래 대국 시각을 최대한 유지하되, 현재 회차 내 ID 충돌이 있을 때만 +1ms 보정
  clonedGame.timestamp = resolveNonCollidingTimestamp(game.timestamp, todayGamesHistory);

  todayGamesHistory.push(clonedGame);
  localStorage.setItem("today_games_history", JSON.stringify(todayGamesHistory));
  recalculateLocalPointsFromHistory();

  if (game?.autoBackupId) {
    markAutoBackupAsRecorded(game.autoBackupId, clonedGame.timestamp);
    ensureGameInPermanentBackup(clonedGame, undefined, 50);
    backupRefreshNonce.value++;
  }

  triggerToast("백업 대국이 현재 회차에 추가되었습니다!");
  showModal('total_uma'); // 다시 총 우마 창으로 이동
};

// 자동 백업 스냅샷을 현재 진행중 점수판 보드로 그대로 복원
const restoreAutoBackupToBoard = async (backup: AutoGameBackupEntry) => {
  if (!backup || !backup.playersSnapshot || !backup.records || !backup.panelInfoSnapshot) {
    alert("이 백업에는 진행중 보드 상태 스냅샷이 없어 복구할 수 없습니다.");
    return;
  }

  const ok = await showConfirm(
    `선택한 자동 백업(${backup.lastRoundLabel || `${backup.roundsCount}국 진행`})을 현재 점수판으로 복구하시겠습니까?\n\n※ 현재 화면에 진행 중이던 미저장 대국이 있다면 복구 직전 자동으로 백업 보관소에 저장됩니다.`
  );
  if (!ok) return;

  // 현재 진행 중이던 미저장 대국이 덮어씌워지기 전 자동 보호 백업
  if (!isEventMode.value && records.time.length > 1) {
    captureCurrentGameAutoBackup('before_reset');
  }

  // 플레이어 상태 복원
  const snapPlayers = JSON.parse(JSON.stringify(backup.playersSnapshot));
  for (let i = 0; i < Math.min(players.length, snapPlayers.length); i++) {
    Object.assign(players[i], snapPlayers[i]);
  }

  // 국별 기록 복원
  const snapRecords = JSON.parse(JSON.stringify(backup.records));
  records.time.splice(0, records.time.length, ...(snapRecords.time || ["ㅤ"]));
  for (let i = 0; i < 4; i++) {
    records.score[i].splice(0, records.score[i].length, ...(snapRecords.score?.[i] || [option.startingScore]));
  }
  records.riichi.splice(0, records.riichi.length, ...(snapRecords.riichi || [[false, false, false, false]]));
  records.win.splice(0, records.win.length, ...(snapRecords.win || [[false, false, false, false]]));
  records.lose.splice(0, records.lose.length, ...(snapRecords.lose || [[false, false, false, false]]));
  if (!records.tenpai) records.tenpai = [[false, false, false, false]];
  records.tenpai.splice(0, records.tenpai.length, ...(snapRecords.tenpai || [[false, false, false, false]]));
  if (!records.cheat) records.cheat = [[false, false, false, false]];
  records.cheat.splice(0, records.cheat.length, ...(snapRecords.cheat || [[false, false, false, false]]));
  if (!records.beolbu) records.beolbu = [[0, 0, 0, 0]];
  records.beolbu.splice(0, records.beolbu.length, ...(snapRecords.beolbu || [[0, 0, 0, 0]]));
  if (!records.status) records.status = ["initial"];
  records.status.splice(0, records.status.length, ...(snapRecords.status || ["initial"]));
  if (!records.riichiOrder) records.riichiOrder = [[]];
  records.riichiOrder.splice(0, records.riichiOrder.length, ...(snapRecords.riichiOrder || [[]]));
  if (!records.dealer) records.dealer = [0];
  records.dealer.splice(0, records.dealer.length, ...(snapRecords.dealer || [0]));

  // 패널 정보 및 리치 순서 복원
  Object.assign(panelInfo, JSON.parse(JSON.stringify(backup.panelInfoSnapshot)));
  riichiOrder.value = Array.isArray(backup.riichiOrderSnapshot) ? [...backup.riichiOrderSnapshot] : [];

  // 동일 슬롯 이어쓰기 연결 및 미저장 상태로 복원 (이어서 치거나 결과 기록 가능)
  currentGameAutoBackupId.value = backup.autoBackupId;
  localStorage.setItem(CURRENT_GAME_BACKUP_ID_KEY, backup.autoBackupId);
  isGameSaved.value = false;
  isGameSynced.value = false;
  lastGameRatingDeltas.value = null;
  localStorage.removeItem("is_game_saved");
  localStorage.removeItem("last_game_rating_deltas");
  lastAutoBackupHash = buildBoardStateHash();

  hideModal();
  triggerToast("진행중 대국 상태가 점수판으로 복구되었습니다!");
};
</script>

<template>
  <!-- 전역 커스텀 토스트 알림 연출 (점수판 및 대시보드 공통 표시) -->
  <Transition name="toast-fade">
    <div v-if="toast.show" class="custom-toast" :class="toast.type">
      {{ toast.message }}
    </div>
  </Transition>

  <div v-if="isProcessingOAuthRedirect" class="oauth-redirect-loading">
    <div class="oauth-redirect-spinner"></div>
    <p class="oauth-redirect-text">구글 계정 인증 처리 중...</p>
  </div>
  <SeatEditPreviewView v-else-if="isSeatEditPreview" />
  <EventLiveMonitorView
    v-else-if="isEventMode && isEventLiveMonitor && !isEventScorerVisible"
    :is-sandbox="isEventSandbox"
    :event-locale="eventLocale"
    @change-locale="setEventLocale"
  />
  <KnuNpmEventView
    v-else-if="isEventMode && !isEventScorerVisible"
    :is-sandbox="isEventSandbox"
    :event-locale="eventLocale"
    :active-scorer-key="activeEventMatch && activeEventMatch.sandbox === isEventSandbox ? activeEventMatch.key : null"
    @change-locale="setEventLocale"
    @launch-scorer="launchEventScorer"
    @continue-live-scorer="continueLiveEventScorer"
    @resume-scorer="resumeEventScorer"
  />
  <StatsDashboardView 
    v-else-if="isStatsRoute" 
    @go-to-scorer="router.push('/')" 
  />
  <div v-else class="scorer-root">
    <!-- iOS WebKit 사파리 주소창 숨김 스크롤을 위한 물리 스크롤 더미 스페이서 -->
    <div class="ios-scroll-spacer"></div>

    <div class="background" @dblclick.self="toggleFullScreen()" @click="onBackgroundClick">



  <!-- 각 방향별 player 컴포넌트 생성 -->
  <main role="main">
    <Player v-for="(_, i) in players"
      :key="i"
      :player="players[i]"
      :option
      :modalInfo
      :animateRank="animateRank"
      :isGameFinished="isGameFinished"
      :isEventMode="isEventMode"
      :eventTotalPoints="isEventMode && activeEventMatch ? eventSeatDisplayTotalPoints[i] : null"
      :eventChomboPenaltyPt="isEventMode && activeEventMatch ? eventSeatChomboPenalties[i] : 0"
      @toggle-active-riichi="toggleActiveRiichi"
      @start-show-gap="startShowGap"
      @end-show-gap="endShowGap"
    />
    <!-- 중앙 panel 컴포넌트 생성 -->
    <Panel
      :panelInfo
      :isMenuOpen="isPanelMenuOpen"
      :isGameFinished="isGameFinished"
      :eventMatchLabel="isEventMode ? eventMatchLabel : ''"
      :eventTimerBadge="isEventMode ? eventTimerBadge : null"
      @show-modal="showModal"
      @toggle-menu="isPanelMenuOpen = !isPanelMenuOpen"
      @close-menu="isPanelMenuOpen = false"
      @open-dashboard="isEventMode ? handleBackToEventDashboard() : router.push('/dashboard')"
      @open-timeup-finish="isTimeUpFinishPromptOpen = true"
    />
    <!-- 제한시간 종료 후 수동 경기 종료 선택 모달 (KNU-NPM 전용, 자동 강제 종료 없음) -->
    <div
      v-if="isEventMode && isTimeUpFinishPromptOpen && !isGameFinished"
      class="timeup-manual-backdrop"
      @click.stop="isTimeUpFinishPromptOpen = false"
    >
      <div class="timeup-manual-card" @click.stop>
        <div class="tmc-title">{{ timeUpPromptInfo.title }}</div>
        <p class="tmc-body">{{ timeUpPromptInfo.body }}</p>
        <div class="tmc-actions">
          <button type="button" class="tmc-btn-continue" @click="isTimeUpFinishPromptOpen = false">
            {{ timeUpPromptInfo.continueBtn }}
          </button>
          <button type="button" class="tmc-btn-finish" @click="finishEventMatchManually">
            {{ timeUpPromptInfo.finishBtn }}
          </button>
        </div>
      </div>
    </div>
    <!-- 테스트 샌드박스 점수판 전용 QA 퀵 도구 (좌하단 — 실전 페이지에는 미노출) -->
    <div v-if="isEventMode && isEventSandbox && activeEventMatch" class="sandbox-scorer-qa" @click.stop>
      <button type="button" class="ssqa-toggle" @click.stop="isSandboxQaMenuOpen = !isSandboxQaMenuOpen">
        🧪 QA
      </button>
      <div v-if="isSandboxQaMenuOpen" class="ssqa-popover">
        <button type="button" @click="runSandboxScorerQa('orasu25k')">⏩ 남4국 점프 (전원 25k)</button>
        <button type="button" @click="runSandboxScorerQa('orasuRiichi2')">⏩ 남4국 (공탁봉 2개)</button>
        <button type="button" @click="runSandboxScorerQa('orasu3TieRiichi2')">⚖️ 남4국 3인동점+공탁2</button>
        <button type="button" @click="runSandboxScorerQa('timer10_0')">⏰ 10초 타이머 (50+0)</button>
        <button type="button" @click="runSandboxScorerQa('timer10_1')">⏰ 10초 타이머 (50+1)</button>
        <button type="button" @click="runSandboxScorerQa('reload')">💥 새로고침 복구 테스트</button>
        <button type="button" @click="runSandboxScorerQa('openLive')">📺 라이브 모니터 새 탭</button>
      </div>
    </div>
  </main>
  <!-- modal 컴포넌트 생성 (자연스러운 페이드인 효과를 위해 Transition 적용) -->
  <Transition name="modal-fade">
    <Modal v-if="modalInfo.isOpen"
      :players
      :scoringState
      :panelInfo
      :dice
      :seatTile
      :records
      :option
      :modalInfo
      :googleInfo
      :todayGamesHistory="todayGamesHistory"
      :isGameSaved="isGameSaved"
      :isSyncingGame="isSyncingGame"
      :isGameSynced="isGameSynced"
      :ratingsMap="ratingsMap"
      :lastGameRatingDeltas="lastGameRatingDeltas"
      :googleMemberStats="googleMemberStats"
      :isSaving="isSaving"
      :syncProgress="syncProgress"
      :chart-players="chartPlayers"
      :chart-records="chartRecords"
      :showConfirm="showConfirm"
      :currentSessionSheetName="currentSessionSheetName"
      :googleSessions="validGoogleSessions"
      :backupRefreshNonce="backupRefreshNonce"
      :isSessionClosed="isSessionClosed"
      :eventMatchLabel="isEventMode ? eventMatchLabel : ''"
      :eventLocale="eventLocale"
      :isEventSubmitting="isEventSubmitting"
      :isEventSubmitted="isEventSubmitted"
      :isEventCloudSaving="isEventCloudSaving"
      :eventLiveSyncStatus="eventLiveSyncStatus"
      :eventLiveLastSyncedAt="eventLiveLastSyncedAt"
      :eventPriorPoints="isEventMode && activeEventMatch ? activeEventMatch.priorPoints : undefined"
      :eventChomboPenalty="isEventMode && activeEventMatch ? activeEventMatch.config.chomboPenalty : 20"
      :eventSeatPlayerIds="isEventMode && activeEventMatch ? activeEventMatch.seatPlayerIds : undefined"
      :showEventTimer="showEventTimer"
      @toggle-close-session="toggleCloseCurrentSession"
      @show-modal="showModal"
      @hide-modal="hideModal"
      @set-arrow-button="setArrowButton"
      @set-toggle-button="setToggleButton"
      @set-fanbu-button="setFanBuButton"
      @check-invalid-status="checkInvalidStatus"
      @calculate-win="calculateWin"
      @calculate-draw="calculateDraw"
      @save-round="saveRound"
      @roll-dice="rollDice"
      @copy-record="copyRecord"
      @rollback-record="rollbackRecord"
      @start-game-with-seats="startGameWithSeats"
      @save-google-settings="saveGoogleSettings"
      @google-login="googleLogin"
      @google-logout="googleLogout"
      @save-game-to-sheet="saveGameToSheet"
      @save-and-sync-game="saveAndSyncGame"
      @add-new-member="addNewMember"
      @delete-member="deleteMember"
      @save-today-members="saveTodayMembersPool"
      @start-new-game="startNewGame"
      @sync-local-to-google="syncLocalDataToGoogle"
      @start-new-day="startNewDay"
      @invalidate-game="invalidateGame"
      @toggle-exclude-sync="handleToggleExcludeFromSync"
      @load-existing-session="loadExistingSession"
      @open-choose-session-popup="openChooseSessionPopup"
      @click-game="handleHistoryGameClick"
      @add-manual-game="addManualGame"
      @move-game="moveGameInHistory"
      @add-backup-game-to-current="addBackupGameToCurrent"
      @restore-auto-backup-to-board="restoreAutoBackupToBoard"
      @delete-game-from-sheets="handleDeleteGameFromSheets"
      @restore-sheet-delete-snapshot="handleRestoreSheetDeleteSnapshot"
      @restore-session-backup="handleRestoreSessionBackup"
      @manual-backup-session="handleManualBackupSession"
      @sync-all-ratings="handleSyncAllRatings"
      @submit-event-result="submitEventScorerResult"
      @back-to-event-dashboard="handleBackToEventDashboard"
      @change-event-locale="setEventLocale"
      @cloud-save-event="syncEventLiveCheckpoint(true)"
      @finish-event-early="handleFinishEventEarly"
      @update-event-seats="updateEventSeatOrder"
    />
  </Transition>

  <!-- 동기화 진행 상태 바 (isSaving이 true일 때 팝업 노출) -->
  <div v-if="isSaving" class="sync-loader-overlay">
    <div class="sync-loader-card">
      <div class="sync-loader-title">{{ syncLoaderTitle }}</div>
      <div class="sync-progress-container">
        <div class="sync-progress-bar" :style="{ width: syncProgress + '%' }"></div>
      </div>
      <div class="sync-progress-text">{{ syncProgress }}%</div>
    </div>
  </div>

  <!-- 스프레드시트 주소 입력을 위한 커스텀 모달 팝업 -->
  <Transition name="modal-fade">
    <div v-if="isShowSpreadsheetIdPrompt" class="custom-prompt-overlay" v-backdrop-dismiss="handlePromptCancel">
      <div class="custom-prompt-card">
        <div class="custom-prompt-header">
          <h3>구글 스프레드시트 주소 입력</h3>
        </div>
        <div class="custom-prompt-body">
          <input 
            type="text" 
            v-model="tempPromptSpreadsheetUrl" 
            placeholder="https://docs.google.com/spreadsheets/d/... 또는 ID 직접 입력"
            class="custom-prompt-input"
            @keyup.enter="handlePromptConfirm"
          />
        </div>
        <div class="custom-prompt-actions">
          <button class="btn-prompt-cancel" @click="handlePromptCancel">취소</button>
          <button class="btn-prompt-confirm" @click="handlePromptConfirm">확인</button>
        </div>
      </div>
    </div>
  </Transition>

  <!-- [팝업 1] 설정창에서 기존 회차를 누를 때 띄워주는 이어하기 전용 팝업 -->
  <Transition name="modal-fade">
    <div v-if="isShowChooseSessionPopup" class="custom-prompt-overlay" v-backdrop-dismiss="() => isShowChooseSessionPopup = false">
      <div class="custom-prompt-card">
        <div class="custom-prompt-header">
          <h3>기존 회차 이어하기</h3>
        </div>
        <div class="custom-prompt-body" style="display: flex; flex-direction: column; gap: 8px;">
          <label style="font-size: 13px; font-weight: bold; align-self: flex-start;">이어할 회차를 선택해 주세요:</label>
          <select v-model="selectedSessionToLoad" class="custom-prompt-input" style="height: 38px; font-weight: bold; background-color: var(--color-input-bg, #fff); color: var(--color-text, #333); border: 1px solid var(--color-border, #ccc); border-radius: 4px; padding: 0 8px; width: 100%;">
            <option v-for="sess in validGoogleSessions" :key="sess" :value="sess">
              {{ sess }}
            </option>
            <option v-if="validGoogleSessions.length === 0" value="">
              {{ isLoadingSessions ? '회차 수집 중...' : '유효한 기존 회차가 없습니다' }}
            </option>
          </select>
        </div>
        <div class="custom-prompt-actions">
          <button class="btn-prompt-cancel" @click="isShowChooseSessionPopup = false">취소</button>
          <button class="btn-prompt-confirm" :disabled="!selectedSessionToLoad || validGoogleSessions.length === 0" @click="confirmLoadSession">확인</button>
        </div>
      </div>
    </div>
  </Transition>

  <!-- [팝업 2] 로그인 완료 직후 뜨는 기존 회차 이어하기 vs 신규 회차 시작 양자택일 분기 팝업 -->
  <Transition name="modal-fade">
    <div v-if="isShowSessionChoosePopup" class="custom-prompt-overlay" v-backdrop-dismiss="dismissSessionChoosePopup">
      <div class="custom-prompt-card" style="max-width: 340px;">
        <div class="custom-prompt-header">
          <h3>회차 시작 방식 선택</h3>
        </div>
        <div class="custom-prompt-body" style="display: flex; flex-direction: column; gap: 12px; padding: 10px 0;">
          <div style="display: flex; flex-direction: column; gap: 6px; width: 100%;">
            <label style="font-size: 13px; font-weight: bold; align-self: flex-start;">이어할 기존 회차 선택:</label>
            <select v-model="selectedSessionToLoad" class="custom-prompt-input" style="height: 38px; font-weight: bold; background-color: var(--color-input-bg, #fff); color: var(--color-text, #333); border: 1px solid var(--color-border, #ccc); border-radius: 4px; padding: 0 8px; width: 100%;">
              <option v-for="sess in validGoogleSessions" :key="sess" :value="sess">
                {{ sess }}
              </option>
              <option v-if="validGoogleSessions.length === 0" value="">
                {{ isLoadingSessions ? '회차 수집 중...' : '유효한 기존 회차가 없습니다' }}
              </option>
            </select>
          </div>
        </div>
        <div class="custom-prompt-actions" style="display: flex; flex-direction: column; gap: 8px; width: 100%; margin-top: 10px;">
          <!-- 기존 회차 이어하기 (위) -->
          <button 
            class="btn-prompt-confirm" 
            :disabled="!selectedSessionToLoad || validGoogleSessions.length === 0" 
            @click="confirmLoadSession"
            style="width: 100%; margin: 0; padding: 10px; font-size: 14px;"
          >
            기존 회차 이어하기
          </button>
          <!-- 신규 회차 시작 (중간, 빨간색) -->
          <button 
            class="btn-prompt-cancel" 
            @click="confirmStartNewDay"
            style="width: 100%; margin: 0; padding: 10px; font-size: 14px; background-color: var(--color-negative); color: white; border: none;"
          >
            신규 회차 시작
          </button>
          <!-- 회차 미연동으로 시작 (아래, 회색 아웃라인) -->
          <button 
            type="button"
            class="btn-prompt-dismiss" 
            @click="dismissSessionChoosePopup"
            style="width: 100%; margin: 0; padding: 10px; font-size: 14px; background: transparent; color: var(--color-subtext, #888); border: 1px solid var(--color-border, #ddd); border-radius: 4px; cursor: pointer;"
          >
            회차 미연동으로 시작
          </button>
        </div>
      </div>
    </div>
  </Transition>

  <!-- 총 우마 대국 제거 범위 선택 3-옵션 팝업 (구글 연동 중) -->
  <Transition name="modal-fade">
    <div v-if="invalidateDialog.isOpen" class="custom-prompt-overlay" v-backdrop-dismiss="closeInvalidateDialog">
      <div class="custom-prompt-card" style="max-width: 380px; width: 92%;">
        <div class="custom-prompt-header">
          <h3>{{ invalidateDialog.index + 1 }}회전 대국 제거 범위 선택</h3>
        </div>
        <div class="custom-prompt-body" style="display: flex; flex-direction: column; gap: 8px; padding: 8px 0; text-align: left;">
          <p style="margin: 0; font-size: 12.5px; line-height: 1.5; color: var(--text-dimmed, #666);">
            어느 옵션을 선택하더라도 <strong>로컬 백업 보관소</strong>에는 해당 대국이 그대로 보존되어 언제든 복구·재동기화할 수 있습니다.
          </p>
          <div v-if="invalidateDialog.game?.results" style="font-size: 11.5px; padding: 7px 9px; border-radius: 6px; border: 1px solid var(--border-color); background: rgba(125,125,125,0.06); line-height: 1.45;">
            {{ [...invalidateDialog.game.results].sort((a: any, b: any) => a.rank - b.rank).map((r: any) => `${r.rank}위 ${r.name}(${r.score.toLocaleString()})`).join(' · ') }}
          </div>
        </div>
        <div class="custom-prompt-actions" style="display: flex; flex-direction: column; gap: 8px; width: 100%; margin-top: 8px;">
          <button
            type="button"
            class="btn-prompt-confirm"
            @click="executeInvalidateOption('both')"
            style="width: 100%; margin: 0; padding: 10px 12px; font-size: 13px; background-color: var(--color-negative, #dc2626); color: #fff; border: none;"
          >
            시트 + 로컬 총 우마 모두 제거 (권장)
          </button>
          <button
            type="button"
            class="btn-prompt-confirm"
            @click="executeInvalidateOption('sheet_only')"
            style="width: 100%; margin: 0; padding: 10px 12px; font-size: 13px; background-color: #d97706; color: #fff; border: none;"
          >
            구글 시트에서만 제거 (로컬 총 우마 유지)
          </button>
          <button
            type="button"
            class="btn-prompt-confirm"
            @click="executeInvalidateOption('local_only')"
            style="width: 100%; margin: 0; padding: 10px 12px; font-size: 13px; background-color: var(--color-disabled, #64748b); color: #fff; border: none;"
          >
            로컬 총 우마에서만 제거 (시트 유지)
          </button>
          <button
            type="button"
            class="btn-prompt-cancel"
            @click="closeInvalidateDialog"
            style="width: 100%; margin: 0; padding: 8px 12px; font-size: 12.5px;"
          >
            취소
          </button>
        </div>
      </div>
    </div>
  </Transition>

  <!-- 커스텀 컨펌 다이얼로그 (주소창 방지용) -->
  <Transition name="modal-fade">
    <div v-if="confirmState.isOpen" class="custom-confirm-overlay" @click="handleConfirm(false)">
      <div class="custom-confirm-card" @click.stop>
        <div class="custom-confirm-message" v-html="confirmState.message.replace(/\n/g, '<br>')"></div>
        <div class="custom-confirm-actions">
          <button class="btn-confirm-cancel" @click="handleConfirm(false)">취소</button>
          <button class="btn-confirm-ok" @click="handleConfirm(true)">확인</button>
        </div>
      </div>
    </div>
  </Transition>

  <!-- [디버그/오류 팝업] 구글 API 및 연동 오류 상세 출력 및 복사용 모달 -->
  <Transition name="modal-fade">
    <div v-if="errorModalState.isOpen" class="custom-prompt-overlay" v-backdrop-dismiss="() => errorModalState.isOpen = false">
      <div class="custom-prompt-card" style="max-width: 480px; width: 90%;">
        <div class="custom-prompt-header" style="border-bottom: 1px solid var(--border-color); padding-bottom: 8px;">
          <h3 style="color: var(--color-negative, #c62828); display: flex; align-items: center; gap: 6px;">
            [오류] {{ errorModalState.title }}
          </h3>
        </div>
        <div class="custom-prompt-body" style="padding: 12px 0; display: flex; flex-direction: column; gap: 8px;">
          <div style="font-size: 13px; font-weight: bold; align-self: flex-start;">발생한 콘솔 에러 내용:</div>
          <textarea 
            readonly 
            v-model="errorModalState.message" 
            class="custom-prompt-input"
            style="height: 160px; font-family: monospace; font-size: 11px; line-height: 1.4; text-align: left; resize: none; width: 100%; white-space: pre; word-wrap: normal; overflow-x: auto; background-color: var(--bg-stripe-light, #f5f5f5); border: 1px solid var(--border-color); border-radius: 4px; padding: 8px; box-sizing: border-box;"
          ></textarea>
          <div style="font-size: 11px; color: var(--text-dimmed, #666); text-align: left; line-height: 1.3;">
            * 이 메시지를 복사해서 개발자에게 전달하면 문제 해결에 큰 도움이 됩니다.
          </div>
        </div>
        <div class="custom-prompt-actions" style="display: flex; gap: 8px; justify-content: flex-end; margin-top: 8px;">
          <button class="btn-prompt-cancel" @click="errorModalState.isOpen = false">닫기</button>
          <button 
            class="btn-prompt-confirm" 
            @click="copyErrorMessage"
            style="background-color: var(--color-toggle-on, #3b82f6);"
          >
            오류 복사하기
          </button>
        </div>
      </div>
    </div>
  </Transition>
  </div>
</div>
</template>

<style>
/* OAuth 리디렉션 복귀 처리 로딩 화면 */
.oauth-redirect-loading {
  position: fixed;
  inset: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 14px;
  background: var(--bg-color, #f8fafc);
  color: var(--text-color, #0f172a);
  z-index: 10000;
}
html.dark .oauth-redirect-loading {
  background: #121212;
  color: #f8fafc;
}
.oauth-redirect-spinner {
  width: 34px;
  height: 34px;
  border-radius: 50%;
  border: 3px solid rgba(59, 130, 246, 0.2);
  border-top-color: #3b82f6;
  animation: oauth-spin 0.75s linear infinite;
}
.oauth-redirect-text {
  margin: 0;
  font-size: 14px;
  font-weight: 600;
  letter-spacing: -0.01em;
}
@keyframes oauth-spin {
  to {
    transform: rotate(360deg);
  }
}

/* 동기화 진행률 모달 스타일 */
.sync-loader-overlay {
  position: fixed;
  inset: 0;
  width: 100%;
  height: 100%;
  background: rgba(0, 0, 0, 0.7);
  backdrop-filter: blur(4px);
  -webkit-backdrop-filter: blur(4px);
  display: flex;
  justify-content: center;
  align-items: center;
  z-index: 9999;
  padding: 16px;
  box-sizing: border-box;
}
.sync-loader-card {
  background: var(--bg-modal, #1e1e1e);
  border: 1px solid var(--border-color, #444);
  padding: 36px 32px;
  border-radius: 16px;
  width: min(88%, 460px);
  text-align: center;
  box-shadow: 0 12px 32px rgba(0, 0, 0, 0.5);
  color: var(--text-color, #fff);
  box-sizing: border-box;
}
.sync-loader-title {
  font-size: 20px;
  font-weight: bold;
  margin-bottom: 22px;
}
.sync-progress-container {
  width: 100%;
  height: 16px;
  background: #333;
  border-radius: 8px;
  overflow: hidden;
  margin-bottom: 12px;
}
.sync-progress-bar {
  height: 100%;
  background: linear-gradient(90deg, #4caf50, #8bc34a);
  transition: width 0.3s ease;
}
.sync-progress-text {
  font-size: 18px;
  font-weight: bold;
}

/* 모달 즉시 반응 (애니메이션 제거) */
.modal-fade-enter-active,
.modal-fade-leave-active {
  transition: none !important;
}
.modal-fade-leave-active {
  pointer-events: none !important;
}
.modal-fade-enter-from,
.modal-fade-leave-to {
  opacity: 0;
}

/* 커스텀 토스트 알림 (완전 불투명 고대비 스타일) */
.custom-toast {
  position: fixed;
  top: 24px;
  left: 50%;
  transform: translateX(-50%);
  padding: 12px 24px;
  border-radius: 12px;
  font-size: 14px;
  font-weight: 700;
  z-index: 100000;
  box-shadow: 0 10px 25px -5px rgba(0, 0, 0, 0.4), 0 8px 10px -6px rgba(0, 0, 0, 0.3);
  pointer-events: none;
  transition: all 0.25s cubic-bezier(0.175, 0.885, 0.32, 1.275);
  background-color: #1e293b;
  color: #ffffff;
  border: 1px solid rgba(255, 255, 255, 0.2);
  max-width: 90vw;
  text-align: center;
  word-break: keep-all;
}
.custom-toast.success {
  background-color: #059669;
  color: #ffffff;
  border-color: #10b981;
}
.custom-toast.warning {
  background-color: #d97706;
  color: #ffffff;
  border-color: #f59e0b;
}
.custom-toast.error {
  background-color: #dc2626;
  color: #ffffff;
  border-color: #ef4444;
}
.custom-toast.info {
  background-color: #2563eb;
  color: #ffffff;
  border-color: #3b82f6;
}
.custom-toast.toast-fade-enter-from,
.custom-toast.toast-fade-leave-to {
  opacity: 0;
  top: 0px;
}

/* 화이트/다크 테마별 동기화 팝업 배경 최적화 */
.sync-loader-card {
  background: #ffffff !important;
  border: 1px solid #e0e0e0 !important;
  color: #2c3e50 !important;
}
.dark .sync-loader-card {
  background: #1e1e1e !important;
  border: 1px solid #444 !important;
  color: #ffffff !important;
}

/* 커스텀 스프레드시트 주소 입력 프롬프트 모달 스타일 */
.custom-prompt-overlay {
  position: fixed;
  inset: 0;
  width: 100%;
  height: 100%;
  background-color: rgba(0, 0, 0, 0.6);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 2100;
  backdrop-filter: blur(4px);
  -webkit-backdrop-filter: blur(4px);
  padding: 16px;
  box-sizing: border-box;
}
.custom-prompt-card {
  background-color: #ffffff;
  border: 1px solid #e0e0e0;
  border-radius: 12px;
  width: 460px;
  max-width: 100%;
  max-height: 90%;
  overflow-y: auto;
  padding: 24px;
  box-shadow: 0 12px 24px rgba(0, 0, 0, 0.15);
  box-sizing: border-box;
  display: flex !important;
  flex-direction: column !important;
  align-items: stretch !important;
}
.dark .custom-prompt-card {
  background-color: #1e1e1e;
  border: 1px solid #444;
  box-shadow: 0 12px 24px rgba(0, 0, 0, 0.5);
}
.custom-prompt-header h3 {
  margin: 0 0 10px 0;
  font-size: 16px;
  font-weight: bold;
  text-align: center;
  color: #2c3e50;
}
.dark .custom-prompt-header h3 {
  color: #ffffff;
}
.custom-prompt-input {
  width: 100% !important;
  max-width: 100% !important;
  display: block !important;
  padding: 10px 12px !important;
  font-size: 13px !important;
  background-color: #f8fafc !important;
  color: #1e293b !important;
  border: 1px solid #cbd5e1 !important;
  border-radius: 6px !important;
  box-sizing: border-box !important;
  margin: 12px 0 18px 0 !important;
  outline: none !important;
}
.dark .custom-prompt-input {
  background-color: #2a2a2a !important;
  color: #ffffff !important;
  border: 1px solid #444 !important;
}
.custom-prompt-input:focus {
  border-color: var(--color-toggle-on, #4caf50) !important;
}
.custom-prompt-actions {
  display: flex !important;
  flex-direction: row !important;
  justify-content: flex-end !important;
  gap: 10px !important;
  width: 100% !important;
}
.custom-prompt-actions button {
  padding: 8px 16px;
  font-size: 13px;
  font-weight: bold;
  border-radius: 6px;
  border: none;
  cursor: pointer;
  transition: opacity 0.15s ease;
}
.custom-prompt-actions button:hover {
  opacity: 0.85;
}
.btn-prompt-cancel {
  background-color: #4b5563;
  color: #fff;
}
.btn-prompt-confirm {
  background-color: var(--color-toggle-on, #4caf50);
  color: #fff;
}
.custom-prompt-actions button:disabled {
  background-color: var(--color-disabled, #9e9e9e) !important;
  color: #fff !important;
  cursor: not-allowed !important;
  opacity: 0.6 !important;
}

/* 커스텀 컨펌 모달 스타일 */
.custom-confirm-overlay {
  position: fixed;
  inset: 0;
  width: 100%;
  height: 100%;
  background-color: rgba(0, 0, 0, 0.45);
  backdrop-filter: blur(6px);
  -webkit-backdrop-filter: blur(6px);
  display: flex;
  justify-content: center;
  align-items: center;
  z-index: 9999;
  padding: 16px;
  box-sizing: border-box;
}
.custom-confirm-card {
  background-color: var(--modal-bg-color, #ffffff);
  border-radius: 16px;
  padding: 24px;
  width: 90%;
  max-width: 340px;
  max-height: 90%;
  overflow-y: auto;
  box-shadow: 0 10px 25px rgba(0, 0, 0, 0.2);
  display: flex;
  flex-direction: column;
  align-items: center;
  animation: confirm-pop 0.3s cubic-bezier(0.34, 1.56, 0.64, 1);
}
.dark .custom-confirm-card {
  background-color: #1e1e1e;
  border: 1px solid #333;
}
@keyframes confirm-pop {
  from {
    transform: scale(0.9);
    opacity: 0;
  }
  to {
    transform: scale(1);
    opacity: 1;
  }
}
.custom-confirm-message {
  font-size: 14px;
  font-weight: 500;
  color: var(--text-color, #2c3e50);
  text-align: center;
  line-height: 1.6;
  margin-bottom: 24px;
  white-space: pre-wrap;
}
.dark .custom-confirm-message {
  color: #e2e8f0;
}
.custom-confirm-actions {
  display: flex;
  gap: 12px;
  width: 100%;
}
.custom-confirm-actions button {
  flex: 1;
  padding: 10px;
  font-size: 13px;
  font-weight: bold;
  border-radius: 8px;
  border: none;
  cursor: pointer;
  transition: all 0.2s ease;
}
.btn-confirm-cancel {
  background-color: #f1f5f9;
  color: #64748b;
}
.dark .btn-confirm-cancel {
  background-color: #2d2d2d;
  color: #94a3b8;
}
.btn-confirm-cancel:hover {
  background-color: #e2e8f0;
}
.dark .btn-confirm-cancel:hover {
  background-color: #3d3d3d;
}
.btn-confirm-ok {
  background-color: var(--color-toggle-on, #4caf50);
  color: #ffffff;
}
.btn-confirm-ok:hover {
  filter: brightness(1.08);
}

/* 테스트 샌드박스 점수판 전용 QA 퀵 도구 (좌하단) */
.sandbox-scorer-qa {
  position: fixed;
  bottom: 10px;
  left: 12px;
  z-index: 20;
  font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', 'Noto Sans KR', 'Noto Sans JP', sans-serif;
}
.ssqa-toggle {
  height: 28px;
  padding: 0 10px;
  border-radius: 999px;
  border: 1.5px solid rgba(245, 158, 11, 0.7);
  background: rgba(15, 23, 42, 0.88);
  color: #fbbf24;
  font-size: 12px;
  font-weight: 800;
  cursor: pointer;
  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.25);
}
.ssqa-popover {
  position: absolute;
  bottom: 34px;
  left: 0;
  display: flex;
  flex-direction: column;
  gap: 5px;
  padding: 8px;
  min-width: 190px;
  border-radius: 10px;
  background: rgba(15, 23, 42, 0.96);
  border: 1px solid rgba(245, 158, 11, 0.5);
  box-shadow: 0 10px 26px rgba(0, 0, 0, 0.45);
}
.ssqa-popover button {
  text-align: left;
  padding: 7px 10px;
  border-radius: 7px;
  border: 1px solid rgba(148, 163, 184, 0.25);
  background: rgba(30, 41, 59, 0.9);
  color: #f8fafc;
  font-size: 12px;
  font-weight: 700;
  cursor: pointer;
  white-space: nowrap;
}
.ssqa-popover button:hover {
  background: rgba(59, 130, 246, 0.3);
  border-color: rgba(96, 165, 250, 0.6);
}

/* 제한시간 종료 후 수동 경기 종료 선택 모달 */
.timeup-manual-backdrop {
  position: fixed;
  inset: 0;
  z-index: 40;
  background: rgba(15, 23, 42, 0.62);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 16px;
}
.timeup-manual-card {
  width: min(440px, 90%);
  background: var(--modal-bg-color, #ffffff);
  color: var(--text-color, #111827);
  border: 2px solid rgba(239, 68, 68, 0.7);
  border-radius: 14px;
  padding: 18px 20px;
  box-shadow: 0 18px 42px rgba(0, 0, 0, 0.42);
  font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', 'Noto Sans KR', 'Noto Sans JP', sans-serif;
  text-align: center;
}
.tmc-title {
  font-size: 17px;
  font-weight: 900;
  color: #ef4444;
  margin-bottom: 8px;
}
.tmc-body {
  font-size: 13.5px;
  line-height: 1.5;
  margin: 0 0 16px;
  color: var(--text-color);
  word-break: keep-all;
}
.tmc-actions {
  display: flex;
  gap: 10px;
}
.tmc-actions button {
  flex: 1;
  padding: 11px 12px;
  border-radius: 9px;
  font-size: 14px;
  font-weight: 800;
  cursor: pointer;
  border: none;
}
.tmc-btn-continue {
  background: var(--color-input-bg, rgba(148, 163, 184, 0.2));
  color: var(--text-color);
  border: 1px solid var(--border-color) !important;
}
.tmc-btn-finish {
  background: #dc2626;
  color: #ffffff;
}
</style>