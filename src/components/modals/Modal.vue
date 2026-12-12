<script setup lang="ts">
import { ModalChooseDraw, ModalCheckPlayer, ModalScoreSelect, ModalScoreResult, ModalChooseCheat } from "@/components/modals/scoring";
import { ModalDice, ModalTile } from "@/components/modals/setup";
import { ModalChooseMenu } from "@/components/modals/system";
import { ModalRecordList, ModalRollback, ModalTotalUma, ModalStats, ModalInputManual, ModalBackupArchive } from "@/components/modals/stats";
import type { Player, ScoringState, PanelInfo, Dice, SeatTile, Records, Option, ModalInfo, GoogleInfo } from "@/types/types.d"
import { compareSessionDesc, getSpreadsheetMetadataCached } from "@/utils/googleSheets"
import { calculateMatchRatings, getRatingColor, type PlayerRating, type MatchDeltaResult } from "@/utils/ratingEngine"
import { distributeLeftoverRiichi, splitPointTenths } from "@/utils/knuNpmScoring"
import { EVENT_PLAYER_MAP, EVENT_TEAM_MAP, formatEventPlayerName } from "@/data/knuNpm2026"
import { computed, ref, watch, onMounted, onUnmounted } from "vue"
import { useI18n } from "vue-i18n"
import { Line as LineChart } from "vue-chartjs"
import { Chart as ChartJS, Title, Tooltip, Legend, LineElement, CategoryScale, LinearScale, PointElement, type ChartOptions } from "chart.js"

/**i18n 속성 가져오기*/
const { t } = useI18n()

/**차트 컴포넌트 등록*/
ChartJS.register(Title, Tooltip, Legend, LineElement, CategoryScale, LinearScale, PointElement)
ChartJS.defaults.font.family = "'Noto Serif KR', 'Noto Serif JP', 'Noto Serif', serif" // 폰트 설정

/**테마 상태 실시간 감지*/
const isDark = ref(typeof document !== 'undefined' ? document.documentElement.classList.contains('dark') : false)
let themeObserver: MutationObserver | null = null

onMounted(() => {
  if (typeof document !== 'undefined') {
    isDark.value = document.documentElement.classList.contains('dark')
    themeObserver = new MutationObserver(() => {
      isDark.value = document.documentElement.classList.contains('dark')
    })
    themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] })
  }
})

onUnmounted(() => {
  if (themeObserver) {
    themeObserver.disconnect()
    themeObserver = null
  }
})

/**props 정의*/
interface Props {
  players: Player[],
  scoringState: ScoringState,
  panelInfo: PanelInfo,
  dice: Dice,
  seatTile: SeatTile,
  records: Records,
  option: Option,
  modalInfo: ModalInfo,
  googleInfo: GoogleInfo,
  googleMemberStats: any[],
  todayGamesHistory: any[],
  isGameSaved: boolean,
  isSyncingGame?: boolean,
  isGameSynced?: boolean,
  ratingsMap?: Record<string, PlayerRating>,
  lastGameRatingDeltas?: Record<string, MatchDeltaResult> | null,
  isSaving?: boolean,
  newlyAddedLocalMembers?: string[],
  syncProgress?: number,
  chartPlayers?: any[],
  chartRecords?: any,
  showConfirm: (message: string) => Promise<boolean>,
  currentSessionSheetName?: string,
  googleSessions?: string[],
  backupRefreshNonce?: number,
  isSessionClosed?: boolean,
  eventMatchLabel?: string,
  eventLocale?: 'en' | 'ja' | 'ko',
  isEventSubmitting?: boolean,
  isEventSubmitted?: boolean,
  isEventCloudSaving?: boolean,
  eventLiveSyncStatus?: 'idle' | 'syncing' | 'synced' | 'error',
  eventLiveLastSyncedAt?: number,
  eventPriorPoints?: number[],
  eventChomboPenalty?: number,
  eventSeatPlayerIds?: [number, number, number, number],
  showEventTimer?: boolean
}
const props = defineProps<Props>()

/**emits 정의*/
type Emits = {
  (e: 'show-modal', type: string, status?: string): void,
  (e: 'hide-modal'): void,
  (e: 'set-arrow-button', status: string, idx: number): void,
  (e: 'set-toggle-button', status: string): void,
  (e: 'set-fanbu-button', status: string, idx: number): void,
  (e: 'set-seat-tile', idx: number): void,
  (e: 'check-invalid-status', status: string): void,
  (e: 'calculate-win'): void,
  (e: 'calculate-draw'): void,
  (e: 'save-round'): void,
  (e: 'roll-dice'): void,
  (e: 'copy-record'): void,
  (e: 'rollback-record', time: number): void,
  (e: 'start-game-with-seats', assignment: Record<string, string>): void,
  (e: 'save-google-settings'): void,
  (e: 'google-login'): void,
  (e: 'google-logout'): void,
  (e: 'save-game-to-sheet'): void,
  (e: 'save-and-sync-game'): void,
  (e: 'toggle-close-session'): void,
  (e: 'add-new-member', name: string): void,
  (e: 'delete-member', name: string): void,
  (e: 'save-today-members', names: string[]): void,
  (e: 'start-new-game', skipConfirm?: boolean): void,
  (e: 'sync-local-to-google'): void,
  (e: 'start-new-day'): void,
  (e: 'invalidate-game', index: number): void,
  (e: 'toggle-exclude-sync', index: number): void,
  (e: 'load-existing-session', cleanTitle: string): void,
  (e: 'open-choose-session-popup'): void,
  (e: 'click-game', index: number): void,
  (e: 'add-manual-game', results: any[]): void,
  (e: 'move-game', index: number, direction: 'up' | 'down'): void,
  (e: 'add-backup-game-to-current', game: any): void,
  (e: 'restore-auto-backup-to-board', backup: any): void,
  (e: 'delete-game-from-sheets', payload: {
    gameId: string;
    sessionTitle: string;
    removeFromLocalHistory?: boolean;
    keepInLocalAsExcluded?: boolean;
    gameSnapshot?: any;
  }): void,
  (e: 'restore-sheet-delete-snapshot', snapshot: any): void,
  (e: 'restore-session-backup', backup: any): void,
  (e: 'manual-backup-session'): void,
  (e: 'sync-all-ratings'): void,
  (e: 'submit-event-result'): void,
  (e: 'back-to-event-dashboard'): void,
  (e: 'change-event-locale', loc: 'en' | 'ja' | 'ko'): void,
  (e: 'cloud-save-event'): void,
  (e: 'finish-event-early'): void,
  (e: 'update-event-seats', nextSeatPlayerIds: [number, number, number, number], returnToModal?: string): void,
}
const emit = defineEmits<Emits>()

// 구글 스프레드시트 주소 편집 상태
const isEditingSpreadsheetId = ref(false);

const keepLoggedIn = ref(localStorage.getItem("keep_logged_in") !== "false");
const handleKeepLoggedInChange = () => {
  localStorage.setItem("keep_logged_in", keepLoggedIn.value ? "true" : "false");
};

// 회차 정보 로딩 및 수집 상태
const validGoogleSessions = ref<string[]>([]);
const isLoadingSessions = ref(false);
const selectedSessionToLoad = ref("");

// 구글 스프레드시트로부터 회차 목록(기본/raw/데이터 탭이 모두 완비된 리스트) 수집
const loadGoogleSessions = async () => {
  if (!props.googleInfo.isLoggedIn || !props.googleInfo.spreadsheetId) {
    validGoogleSessions.value = [];
    return;
  }
  isLoadingSessions.value = true;
  try {
    const res = await getSpreadsheetMetadataCached(props.googleInfo.spreadsheetId);
    const sheetTitles: string[] = res.result.sheets.map((s: any) => s.properties.title);
    
    // 1. '제n회 YYMMDD' 패턴의 기본 탭 이름들 필터링
    const candidates = sheetTitles.filter(t => /^제\d+회\s+\d{6}$/.test(t));
    
    // 2. (raw)와 (데이터) 탭이 둘 다 완비된 탭만 활성화
    const validList: string[] = [];
    candidates.forEach(cleanTitle => {
      const rawTitle = `${cleanTitle} (raw)`;
      const detailTitle = `${cleanTitle} (데이터)`;
      if (sheetTitles.includes(rawTitle) && sheetTitles.includes(detailTitle)) {
        validList.push(cleanTitle);
      }
    });
    
    // 최신 회차가 위로 오도록 숫자 기준 정렬 (제15회 > 제9회)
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

// 동기화 모달 혹은 옵션 설정 모달을 열었을 때 자동으로 회차 정보 로드
watch(
  () => [props.modalInfo.type, props.googleInfo.isLoggedIn, props.googleInfo.spreadsheetId],
  () => {
    if (props.modalInfo.type === 'sync' || props.modalInfo.type === 'set_options') {
      loadGoogleSessions();
    }
  },
  { immediate: true }
);

// 주소/ID 입력 시 ID만 추출하여 상태 업데이트
const onSpreadsheetInput = (e: Event) => {
  const target = e.target as HTMLInputElement;
  const val = target.value.trim();
  
  // URL 주소에서 ID 추출 정규식
  const matches = val.match(/\/spreadsheets\/d\/([a-zA-Z0-9-_]+)/);
  if (matches && matches[1]) {
    props.googleInfo.spreadsheetId = matches[1];
    target.value = matches[1]; // UI의 입력 필드 값도 실시간으로 추출된 ID로 갱신
  } else {
    props.googleInfo.spreadsheetId = val;
  }
};

/**data 정의*/
const arr_wind = ['東', '南', '西', '北']
const arr_seat = ['option.east', 'option.south', 'option.west', 'option.north',]
const arr_seat_dir = ['▼', '▶', '▲', '◀']
const arr_resultsheet = ['resultSheet.wind', 'resultSheet.name', 'resultSheet.score', 'resultSheet.rating', 'resultSheet.riichi', 'resultSheet.ron', 'resultSheet.tsumo', 'resultSheet.lose']
const DEFAULT_PLACEHOLDER_NAMES = new Set(['▼', '▶', '▲', '◀'])

/**이벤트 모드 동남서북 자리/이름 변경 드래프트 상태*/
const draftEventSeatIds = ref<number[]>([])

watch(
  () => [props.modalInfo.type, props.eventSeatPlayerIds] as const,
  ([type, ids]) => {
    if (type === 'edit_event_seats' && Array.isArray(ids) && ids.length === 4) {
      draftEventSeatIds.value = [...ids]
    }
  },
  { immediate: true, deep: true }
)

const formatEventSeatOption = (pid: number): string => {
  const ep = EVENT_PLAYER_MAP[pid]
  const loc = props.eventLocale || 'en'
  const name = formatEventPlayerName(ep ?? pid, loc, 'compact')
  if (!ep) return name
  return `[${ep.teamId}] ${name}`
}

const getEventSeatTeamColor = (pid: number): string => {
  const ep = EVENT_PLAYER_MAP[pid]
  return ep ? EVENT_TEAM_MAP[ep.teamId].color : 'var(--text-dimmed)'
}

const swapDraftEventSeat = (seatIdx: number, rawVal: string) => {
  if (draftEventSeatIds.value.length !== 4) return
  const targetPid = Number(rawVal)
  const next = [...draftEventSeatIds.value]
  const otherIdx = next.indexOf(targetPid)
  if (otherIdx < 0 || otherIdx === seatIdx) return
  const tmp = next[seatIdx]
  next[seatIdx] = next[otherIdx]
  next[otherIdx] = tmp
  draftEventSeatIds.value = next
}

const moveDraftEventSeat = (seatIdx: number, delta: -1 | 1) => {
  const targetIdx = seatIdx + delta
  if (targetIdx < 0 || targetIdx > 3 || draftEventSeatIds.value.length !== 4) return
  const next = [...draftEventSeatIds.value]
  const tmp = next[seatIdx]
  next[seatIdx] = next[targetIdx]
  next[targetIdx] = tmp
  draftEventSeatIds.value = next
}

const shiftDraftEventSeats = (dir: 'down' | 'up') => {
  if (draftEventSeatIds.value.length !== 4) return
  const [a, b, c, d] = draftEventSeatIds.value
  draftEventSeatIds.value = dir === 'down' ? [d, a, b, c] : [b, c, d, a]
}

const resetDraftEventSeats = () => {
  if (props.eventSeatPlayerIds?.length === 4) {
    draftEventSeatIds.value = [...props.eventSeatPlayerIds]
  }
}

const hasDraftEventSeatChanges = computed(() => {
  if (!props.eventSeatPlayerIds || draftEventSeatIds.value.length !== 4) return false
  return draftEventSeatIds.value.some((pid, i) => pid !== props.eventSeatPlayerIds![i])
})

const cancelEditEventSeats = () => {
  if (props.modalInfo.status === 'result_sheet') {
    emit('show-modal', 'result_sheet')
  } else {
    emit('hide-modal')
  }
}

const confirmEditEventSeats = () => {
  if (draftEventSeatIds.value.length !== 4) return
  const returnTo = props.modalInfo.status === 'result_sheet' ? 'result_sheet' : undefined
  emit('update-event-seats', [...draftEventSeatIds.value] as [number, number, number, number], returnTo)
}

const onDirectOptionSeatChange = (seatIdx: number, rawVal: string) => {
  if (!props.eventSeatPlayerIds || props.eventSeatPlayerIds.length !== 4) return
  const targetPid = Number(rawVal)
  const next = [...props.eventSeatPlayerIds] as [number, number, number, number]
  const otherIdx = next.indexOf(targetPid)
  if (otherIdx < 0 || otherIdx === seatIdx) return
  const tmp = next[seatIdx]
  next[seatIdx] = next[otherIdx]
  next[otherIdx] = tmp
  emit('update-event-seats', next, 'stay')
}

/**순위표 정보 계산 (M리그 공식 동점 끝수·공탁금 기가 우선 분배 일치)*/
const scoreSheetInfo = computed(() => {
  const oka = (props.option.returnScore * 4 - props.option.startingScore * 4) / 1000;
  const ranks = props.players.map((_, idx) => {
    const sc = props.players[idx].displayScore;
    return props.players.filter((x, j) => {
      if (x.displayScore > sc) return true;
      if (props.option.sekiOrder && x.displayScore === sc && j < idx) return true;
      return false;
    }).length + 1;
  });

  return props.players.map((_, idx) => {
    let myScore = props.players[idx].displayScore;
    const rank = ranks[idx];
    const tiedIndices = props.option.sekiOrder
      ? [idx]
      : props.players.map((_, j) => j).filter((j) => ranks[j] === rank);
    const cnt = tiedIndices.length;
    const posInGroup = Math.max(0, tiedIndices.indexOf(idx));

    let umaSum = 0;
    for (let i = 0; i < cnt; i++) {
      umaSum += Number(props.option.rankUma[rank + i - 1]);
    }
    if (rank === 1) {
      umaSum += oka;
      if (props.option.riichiPayout && props.panelInfo.riichi > 0) {
        const riichiShares = distributeLeftoverRiichi(props.panelInfo.riichi, cnt);
        myScore += riichiShares[posInGroup] ?? 0;
      }
    }
    const umaShares = splitPointTenths(umaSum, cnt);
    const uma = umaShares[posInGroup] ?? 0;
    let chomboCount = 0;
    if (props.eventMatchLabel && Array.isArray(props.records.cheat)) {
      for (let i = 1; i < props.records.cheat.length; i++) {
        if (props.records.cheat[i]?.[idx] === true) chomboCount++;
      }
    }
    const chomboPen = props.eventMatchLabel ? chomboCount * Math.abs(props.eventChomboPenalty ?? 20) : 0;
    const point = (myScore - props.option.returnScore) / 1000 + uma - chomboPen;
    let cntRiichi=0, cntRon=0, cntTsumo=0, cntLose=0;
    for (let i=0;i<props.records.riichi.length;i++){
      if (props.records.riichi[i][idx]===true)
        cntRiichi++;
      if (props.records.win[i][idx]===true) {
        const status = props.records.status?.[i];
        if (status === 'tsumo') {
          cntTsumo++;
        } else if (status === 'ron') {
          cntRon++;
        } else {
          const hasLosePlayer = props.records.lose[i]?.some(loseVal => loseVal === true);
          if (hasLosePlayer) {
            cntRon++;
          } else {
            cntTsumo++;
          }
        }
      }
      if (props.records.lose[i][idx]===true)
        cntLose++;
    }
    const priorPt = props.eventMatchLabel ? Number(props.eventPriorPoints?.[idx] ?? 0) : 0;
    const afterPt = Number((priorPt + point).toFixed(1));
    return {
      rank,
      score: myScore,
      point: point.toFixed(1),
      chomboPen,
      priorPt,
      afterPt,
      cntRiichi,
      cntRon,
      cntTsumo,
      cntLose
    };
  });
})

/**대국 결과창 레이팅 변화 정보 계산 (저장/동기화 시 스냅샷 우선 고정으로 이중 계산 및 레이팅 튐 방지)*/
const resultRatingInfo = computed(() => {
  const map = props.ratingsMap || {};
  const isDefaultOnly = props.players.every(p => !p.name || DEFAULT_PLACEHOLDER_NAMES.has(p.name.trim()));
  if (isDefaultOnly) {
    return props.players.map(() => null);
  }

  // 저장/동기화 시점에 확보된 변동 스냅샷이 현재 대국 플레이어와 일치하면 최우선 사용
  if (props.lastGameRatingDeltas && props.players.some(p => Boolean(props.lastGameRatingDeltas?.[p.name]))) {
    return props.players.map(p => {
      const d = props.lastGameRatingDeltas?.[p.name];
      if (!d) return null;
      return {
        oldOrdinal: d.oldOrdinal,
        newOrdinal: d.newOrdinal,
        delta: d.delta
      };
    });
  }

  if (props.isGameSaved) {
    return props.players.map(p => {
      const saved = map[p.name];
      if (!saved || saved.games <= 0) return null;
      const delta = saved.recentDelta ?? 0;
      return {
        oldOrdinal: saved.ordinal - delta,
        newOrdinal: saved.ordinal,
        delta
      };
    });
  }

  const matchPlayers = props.players.map((p, idx) => ({
    name: p.name,
    rank: scoreSheetInfo.value[idx].rank,
    score: scoreSheetInfo.value[idx].score,
    uma: parseFloat(scoreSheetInfo.value[idx].point)
  }));

  const { matchDeltas } = calculateMatchRatings(matchPlayers, map);

  return props.players.map(p => {
    const trimmed = (p.name || '').trim();
    if (!trimmed || (DEFAULT_PLACEHOLDER_NAMES.has(trimmed) && !map[p.name])) {
      return null;
    }
    const d = matchDeltas[p.name];
    if (!d) return null;
    return {
      oldOrdinal: d.oldOrdinal,
      newOrdinal: d.newOrdinal,
      delta: d.delta
    };
  });
})

/**점수차트 정보 계산*/
const scoreChartInfo = computed(() => {
  const textColor = isDark.value ? '#f1f5f9' : '#1e293b';
  const tickColor = isDark.value ? '#94a3b8' : '#64748b';
  const gridColor = isDark.value ? 'rgba(255, 255, 255, 0.08)' : 'rgba(0, 0, 0, 0.06)';

  const sourcePlayers = (props.chartPlayers && props.chartPlayers.length > 0) ? props.chartPlayers : props.players;
  const sourceRecords = (props.chartRecords && props.chartRecords.score && props.chartRecords.score.length > 0) ? props.chartRecords : props.records;

  if (!sourceRecords || !sourceRecords.score || sourceRecords.score.length === 0) {
    return { data: { labels: [], datasets: [] }, options: {} };
  }

  // 모든 게임의 그래프 시작점수를 사용자가 설정한 시작 점수(기본값 25000)로 고정
  const commonStartScore = Number(props.option?.startingScore || 25000);

  let datasets = sourcePlayers.map((p, idx) => {
    const rawScores = sourceRecords.score[idx] || [];
    const restoredData: number[] = [];
    if (rawScores.length > 0) {
      let currentScore = commonStartScore;
      restoredData.push(currentScore);
      for (let i = 1; i < rawScores.length; i += 2) {
        const delta = Number(rawScores[i] || 0);
        currentScore += delta;
        restoredData.push(currentScore);
      }
    }
    return {
      label: p.name, // 이름 가져오기
      data: restoredData, // 보정된 점수기록 가져오기
      borderColor: ['#ff6384', '#4bc0c0', '#36a2eb', '#ffce56'][idx] || '#888', // 선 색상
      backgroundColor: ['#ff6384', '#4bc0c0', '#36a2eb', '#ffce56'][idx] || '#888', // 점 색상
      pointRadius: 3, // 점 크기
    };
  });
  
  const rawTimes = sourceRecords.time || [];
  let times = ['', ...rawTimes.filter((_: any, i: number) => i % 2 === 1)]; // 시간 가져오기
  let tmp = '';
  for (let i = 1; i < times.length; i++) {
    if (tmp === '' || tmp !== times[i][0] + times[i][1]) { // 이전국이랑 다르면
      tmp = times[i][0] + times[i][1]; // 앞 두 글자 저장
      times[i] = tmp;
    } else {
      times[i] = ''; // 같으면 빈 문자열로 변경
    }
  }
  let data = {
    labels: times,
    datasets: datasets
  };
  const allScores = datasets.flatMap(d => d.data);
  const minScore = allScores.length > 0 ? Math.min(...allScores, commonStartScore) : 20000;
  const maxScore = allScores.length > 0 ? Math.max(...allScores, commonStartScore) : 30000;
  const pad = Math.max(3000, Math.round((maxScore - minScore) * 0.1));

  let options: ChartOptions<'line'> = {
    responsive: true, // 반응형
    maintainAspectRatio: false, // 크기조절
    animation: {
      duration: 650,
      easing: 'easeOutQuart',
    },
    animations: {
      y: {
        type: 'number',
        duration: 650,
        easing: 'easeOutQuart',
        from: (ctx: any) => {
          if (ctx.type === 'data') {
            const yScale = ctx.chart?.scales?.y;
            return yScale ? yScale.getPixelForValue(commonStartScore) : undefined;
          }
          return undefined;
        }
      },
    },
    interaction: {
      mode: 'index',
      intersect: false,
    },
    scales: {
      x: {
        ticks: {
          autoSkip: false, // 모든 라벨 표시
          color: tickColor,
          font: { family: "'Noto Serif KR', 'Noto Serif JP', serif" },
        },
        grid: {
          color: gridColor,
        }
      },
      y: {
        suggestedMin: Math.floor((minScore - pad) / 1000) * 1000,
        suggestedMax: Math.ceil((maxScore + pad) / 1000) * 1000,
        ticks: {
          color: tickColor,
          font: { family: "'Noto Serif KR', 'Noto Serif JP', serif" },
          callback: (value) => Number(value).toLocaleString() + '점',
        },
        grid: {
          color: gridColor,
        }
      }
    },
    plugins: {
      legend: {
        position: 'top',
        labels: {
          usePointStyle: true, // 범례 모양 변경
          pointStyle: 'rectRounded',
          color: textColor,
          font: { family: "'Noto Serif KR', 'Noto Serif JP', serif", size: 12 },
        }
      },
      tooltip: {
        backgroundColor: isDark.value ? '#1e293b' : '#ffffff',
        titleColor: isDark.value ? '#f8fafc' : '#0f172a',
        bodyColor: isDark.value ? '#e2e8f0' : '#334155',
        borderColor: isDark.value ? 'rgba(255, 255, 255, 0.15)' : 'rgba(0, 0, 0, 0.1)',
        borderWidth: 1,
      },
    },
  };
  return {
    data: data,
    options: options
  };
})

/**토글 버튼 색상*/
const toggleButtonStyle = (status: string) => {
  if (status==='isfao') // 점수창 책임지불 OX
    return {color: props.scoringState.isFao===true ? 'var(--color-toggle-on)' : 'var(--color-toggle-off)'};
  else if (status==='roundmangan') // 유국만관 옵션
    return {color: props.option.roundMangan===true ? 'var(--color-toggle-on)' : 'var(--color-toggle-off)'};
  else if (status==='tobi') // 토비 옵션
    return {color: props.option.tobi===true ? 'var(--color-toggle-on)' : 'var(--color-toggle-off)'};
  else if (status==='cheatscore') // 촌보점수 옵션
    return {color: props.option.cheatScore===true ? 'var(--color-toggle-on)' : 'var(--color-toggle-off)'};
  else if (status==='endriichi') // 공탁처리 옵션
    return {color: props.option.riichiPayout===true ? 'var(--color-toggle-on)' : 'var(--color-toggle-off)'};
  else if (status==='alwaysshowrank') // 등수 상시 표시 옵션
    return {color: props.option.alwaysShowRank===true ? 'var(--color-toggle-on)' : 'var(--color-toggle-off)'};
  else if (status==='sekiorder') // 동점 석순 옵션
    return {color: props.option.sekiOrder===true ? 'var(--color-toggle-on)' : 'var(--color-toggle-off)'};
  else if (status==='powersaving') // 절전 모드 옵션
    return {color: props.option.powerSaving===true ? 'var(--color-toggle-on)' : 'var(--color-toggle-off)'};
  else if (status==='ratingdisplay') // 레이팅 표기 옵션
    return {color: props.option.ratingDisplayMode !== 'off' ? 'var(--color-toggle-on)' : 'var(--color-toggle-off)'};
  else if (status==='isonline') // 싱크 온/오프라인
    return {color: props.googleInfo.isLoggedIn===true ? 'var(--color-online)' : 'var(--color-offline)'};
}

/**주사위 모달창 회전*/
const diceModalTransform = () => {
  return {transform: `translate(-50%, -50%) rotate(${360-props.players.findIndex(player => player.wind==='東')*90}deg)`};
}

/**점수 부호에 따른 색상*/
const getSignColor = (sign: number, x: boolean) => {
  if (sign>0)
    return {color: 'var(--color-positive)'};
  else if (sign<0)
    return {color: 'var(--color-negative)'};
  else if (x===true)
    return {color: 'var(--text-color)'};
  else
    return {color: ''};
}
</script>

<template>
<div class="modal" @click="modalInfo.type === 'history_chart' ? emit('show-modal', 'total_uma') : emit('hide-modal')">
  <!-- 화료 인원 선택창 -->
  <div v-if="modalInfo.type==='check_player_win'" class="modal_content" @click.stop>
    <ModalCheckPlayer
      :players
      :scoringState
      actionType="win"
      :isEventMode="Boolean(eventMatchLabel)"
      @set-arrow-button="(status, idx) => emit('set-arrow-button', status, idx)"
      @check-invalid-status="(status) => emit('check-invalid-status', status)"
    />
  </div>
  <!--방총 인원 선택창 -->
  <div v-else-if="modalInfo.type==='check_player_lose'" class="modal_content" @click.stop>
    <ModalCheckPlayer
      :players
      :scoringState
      actionType="lose"
      :isEventMode="Boolean(eventMatchLabel)"
      @set-arrow-button="(status, idx) => emit('set-arrow-button', status, idx)"
      @check-invalid-status="(status) => emit('check-invalid-status', status)"
    />
  </div>
  <!-- 부/판 선택창 -->
  <div v-else-if="modalInfo.type==='choose_score'" class="modal_content" @click.stop>
    <ModalScoreSelect
      :players
      :scoringState
      :modalInfo
      :isEventMode="Boolean(eventMatchLabel)"
      actionType="fanbu"
      @show-modal="(type, status?) => emit('show-modal', type, status)"
      @set-toggle-button="(status) => emit('set-toggle-button', status)"
      @set-fanbu-button="(status, idx) => emit('set-fanbu-button', status, idx)"
      @calculate-win="emit('calculate-win')"
    />
  </div>
  <!--책임지불 인원 선택창 -->
  <div v-else-if="modalInfo.type==='check_player_fao'" class="modal_content" @click.stop>
    <ModalCheckPlayer
      :players
      :scoringState
      actionType="fao"
      :isEventMode="Boolean(eventMatchLabel)"
      @set-arrow-button="(status, idx) => emit('set-arrow-button', status, idx)"
      @check-invalid-status="(status) => emit('check-invalid-status', status)"
    />
  </div>
  <!-- 책임지불 점수 선택창 -->
  <div v-else-if="modalInfo.type==='choose_score_fao'" class="modal_content" @click.stop>
    <ModalScoreSelect
      :players
      :scoringState
      :modalInfo
      actionType="fao"
      @show-modal="(type, status?) => emit('show-modal', type, status)"
      @set-toggle-button="(status) => emit('set-toggle-button', status)"
      @set-fanbu-button="(status, idx) => emit('set-fanbu-button', status, idx)"
      @calculate-win="emit('calculate-win')"
    />
  </div>
  <!-- 유국 종류 선택창 -->
  <div v-else-if="modalInfo.type==='choose_draw_kind'" class="modal_content" @click.stop>
    <ModalChooseDraw
      @show-modal="(type, status?) => emit('show-modal', type, status)"
    />
  </div>
  <!-- 텐파이 인원 선택창 -->
  <div v-else-if="modalInfo.type==='check_player_tenpai'" class="modal_content" @click.stop>
    <ModalCheckPlayer
      :players
      :scoringState
      actionType="tenpai"
      :isEventMode="Boolean(eventMatchLabel)"
      @set-arrow-button="(status, idx) => emit('set-arrow-button', status, idx)"
      @check-invalid-status="(status) => emit('check-invalid-status', status)"
      @go-to-nagashi="emit('show-modal', 'check_player_nagashi')"
    />
  </div>
  <!-- 유국만관 인원 선택창 -->
  <div v-else-if="modalInfo.type==='check_player_nagashi'" class="modal_content" @click.stop>
    <ModalCheckPlayer
      :players
      :scoringState
      actionType="nagashi"
      :isEventMode="Boolean(eventMatchLabel)"
      @set-arrow-button="(status, idx) => emit('set-arrow-button', status, idx)"
      @check-invalid-status="(status) => emit('check-invalid-status', status)"
      @go-back-to-tenpai="emit('show-modal', 'check_player_tenpai')"
    />
  </div>
  <!-- 촌보/벌부 종류 선택창 -->
  <div v-else-if="modalInfo.type==='choose_cheat_kind'" class="modal_content" @click.stop>
    <ModalChooseCheat
      @show-modal="(type, status?) => emit('show-modal', type, status)"
    />
  </div>
  <!-- 촌보 인원 선택창 -->
  <div v-else-if="modalInfo.type==='check_player_cheat'" class="modal_content" @click.stop>
    <ModalCheckPlayer
      :players
      :scoringState
      actionType="cheat"
      :isEventMode="Boolean(eventMatchLabel)"
      @set-arrow-button="(status, idx) => emit('set-arrow-button', status, idx)"
      @check-invalid-status="(status) => emit('check-invalid-status', status)"
    />
  </div>
  <!-- 벌부 인원 선택창 -->
  <div v-else-if="modalInfo.type==='check_player_beolbu'" class="modal_content" @click.stop>
    <ModalCheckPlayer
      :players
      :scoringState
      actionType="beolbu"
      :isEventMode="Boolean(eventMatchLabel)"
      @set-arrow-button="(status, idx) => emit('set-arrow-button', status, idx)"
      @check-invalid-status="(status) => emit('check-invalid-status', status)"
    />
  </div>
  <!-- 점수 확인창 -->
  <div v-else-if="modalInfo.type==='show_score'" class="modal_content" style="border-radius:50%;" @click.stop>
    <ModalScoreResult
      :players
      @save-round="emit('save-round')"
    />
  </div>
  <!-- 주사위 굴림창 -->
  <div v-else-if="modalInfo.type==='roll_dice'" class="modal_content" :style="diceModalTransform()" @click.stop>
    <ModalDice
      :dice
      @roll-dice="emit('roll-dice')"
    />
  </div>
  <!-- 동남서북 선택창 -->
  <div v-else-if="modalInfo.type==='choose_seat'" class="modal_content" @click.stop>
    <ModalTile
      :seatTile
      :googleInfo
      :players
      :todayGamesHistory="todayGamesHistory"
      :newlyAddedLocalMembers="newlyAddedLocalMembers"
      :showConfirm="showConfirm"
      @start-game-with-seats="(assignment) => emit('start-game-with-seats', assignment)"
      @add-new-member="(name) => emit('add-new-member', name)"
      @delete-member="(name) => emit('delete-member', name)"
      @save-today-members="(names) => emit('save-today-members', names)"
      @google-login="emit('google-login')"
      @google-logout="emit('google-logout')"
    />
  </div>
  <!-- 메뉴 선택창 -->
  <div v-else-if="modalInfo.type==='choose_menu_kind'" class="modal_content" :class="{ event_menu_modal: Boolean(eventMatchLabel) }" @click.stop>
    <ModalChooseMenu
      :googleInfo
      :currentSessionSheetName="currentSessionSheetName"
      :isSessionClosed="isSessionClosed"
      :eventMatchLabel="eventMatchLabel"
      :eventLocale="eventLocale"
      :isCloudSaving="isEventCloudSaving"
      :liveSyncStatus="eventLiveSyncStatus"
      :liveLastSyncedAt="eventLiveLastSyncedAt"
      @show-modal="(type, status) => emit('show-modal', type, status)"
      @start-new-game="emit('start-new-game')"
      @sync-local-to-google="emit('sync-local-to-google')"
      @back-to-event-dashboard="emit('back-to-event-dashboard')"
      @change-event-locale="(loc) => emit('change-event-locale', loc)"
      @cloud-save-event="emit('cloud-save-event')"
      @finish-event-early="emit('finish-event-early')"
    />
  </div>
  <!-- 이벤트 동남서북 자리/이름 변경창 -->
  <div v-else-if="modalInfo.type==='edit_event_seats' && eventSeatPlayerIds?.length === 4" class="modal_content event_seat_edit_modal" @click.stop>
    <div class="ese-wrap">
      <div class="ese-head">
        <div class="ese-title-row">
          <span class="ese-title">🔄 {{ t('seatEdit.title') }}</span>
          <span v-if="eventMatchLabel" class="ese-badge">{{ eventMatchLabel }}</span>
        </div>
        <p class="ese-hint">{{ t('seatEdit.hint') }}</p>
      </div>

      <div class="ese-quick-row">
        <button type="button" class="ese-quick-btn" @click.stop="shiftDraftEventSeats('down')">
          {{ t('seatEdit.shiftDown') }}
        </button>
        <button type="button" class="ese-quick-btn" @click.stop="shiftDraftEventSeats('up')">
          {{ t('seatEdit.shiftUp') }}
        </button>
        <button type="button" class="ese-quick-btn" :disabled="!hasDraftEventSeatChanges" @click.stop="resetDraftEventSeats">
          {{ t('seatEdit.reset') }}
        </button>
      </div>

      <div class="ese-rows">
        <div
          v-for="(pid, idx) in draftEventSeatIds"
          :key="idx"
          class="ese-row"
          :class="{ 'is-changed': eventSeatPlayerIds && pid !== eventSeatPlayerIds[idx] }"
        >
          <div class="ese-seat-info">
            <span class="ese-wind-pill" :class="{ 'is-east': idx === 0 }">
              {{ arr_wind[idx] }} {{ arr_seat_dir[idx] }}
            </span>
            <div class="ese-seat-meta">
              <span class="ese-score">{{ players[idx]?.displayScore?.toLocaleString?.() ?? players[idx]?.displayScore }}</span>
              <span v-if="players[idx]?.wind && players[idx].wind !== arr_wind[idx]" class="ese-cur-wind">
                {{ t('seatEdit.currentWind', { wind: players[idx].wind }) }}
              </span>
            </div>
          </div>

          <div class="ese-select-wrap">
            <span class="ese-team-dot" :style="{ backgroundColor: getEventSeatTeamColor(pid) }"></span>
            <select
              class="ese-select"
              :value="pid"
              @change="swapDraftEventSeat(idx, ($event.target as HTMLSelectElement).value)"
            >
              <option v-for="candPid in eventSeatPlayerIds" :key="candPid" :value="candPid">
                {{ formatEventSeatOption(candPid) }}
              </option>
            </select>
          </div>

          <div class="ese-move-btns">
            <button type="button" class="ese-move-btn" :disabled="idx === 0" @click.stop="moveDraftEventSeat(idx, -1)" aria-label="Move up">▲</button>
            <button type="button" class="ese-move-btn" :disabled="idx === 3" @click.stop="moveDraftEventSeat(idx, 1)" aria-label="Move down">▼</button>
          </div>
        </div>
      </div>

      <div class="ese-footer">
        <button type="button" class="ese-btn ese-btn-cancel" @click.stop="cancelEditEventSeats">
          {{ t('seatEdit.cancel') }}
        </button>
        <button type="button" class="ese-btn ese-btn-apply" @click.stop="confirmEditEventSeats">
          {{ t('seatEdit.apply') }}
        </button>
      </div>
    </div>
  </div>
  <!-- 게임 결과창(표) -->
  <div v-else-if="modalInfo.type==='result_sheet'" class="modal_content result_sheet_modal" @click.stop>
    <div class="result_sheet_wrapper">
      <div v-if="eventMatchLabel && eventSeatPlayerIds?.length === 4" class="result_sheet_event_bar">
        <span class="rs-event-match-tag">{{ eventMatchLabel }}</span>
        <button
          type="button"
          class="rs-event-swap-btn"
          @click.stop="emit('show-modal', 'edit_event_seats', 'result_sheet')"
        >
          🔄 {{ t('menu.changeSeats') }}
        </button>
      </div>
      <div class="result_sheet_table_wrap" @click.stop="emit('show-modal', 'result_chart')">
        <table class="resultsheet_table">
          <thead>
            <tr>
              <th
                v-for="(labelKey, i) in arr_resultsheet"
                :key="i"
              >
                {{ eventMatchLabel && labelKey === 'resultSheet.rating' ? t('resultSheet.totalPt') : t(labelKey) }}
              </th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="(player, i) in players" :key="i">
              <td class="rs-wind" :class="{ 'rs-east': arr_wind[i] === '東' }">
                {{ arr_wind[i] }}
              </td>
              <td class="rs-name">
                <template v-if="eventMatchLabel">
                  {{ player.name }}
                </template>
                <template v-else>
                  {{ player.name.length > 5 ? player.name.substring(0, 4) : player.name }}<span v-if="player.name.length > 5" class="rs-ellipsis">…</span>
                </template>
              </td>
              <td class="rs-score">
                <div class="rs-score-wrap">
                  <span class="rs-score-val">{{ scoreSheetInfo[i].score }}</span>
                  <span class="rs-score-uma">(<span :style="getSignColor(Number(scoreSheetInfo[i].point), false)"><span v-show="Number(scoreSheetInfo[i].point)>0">+</span>{{ scoreSheetInfo[i].point }}</span><span v-if="scoreSheetInfo[i].chomboPen > 0" style="color: var(--color-negative); font-weight: 800; margin-left: 2px;">*</span>)</span>
                </div>
              </td>
              <td v-if="eventMatchLabel" class="rs-rating">
                <div class="rs-rating-wrap">
                  <span class="rs-rating-nums">
                    <span class="rs-rating-before" :style="getSignColor(scoreSheetInfo[i].priorPt, false)">{{ scoreSheetInfo[i].priorPt > 0 ? '+' : '' }}{{ scoreSheetInfo[i].priorPt.toFixed(1) }}</span>
                    <span class="rs-rating-arrow">→</span>
                    <span class="rs-rating-after" :style="getSignColor(scoreSheetInfo[i].afterPt, false)">{{ scoreSheetInfo[i].afterPt > 0 ? '+' : '' }}{{ scoreSheetInfo[i].afterPt.toFixed(1) }}</span>
                  </span>
                </div>
              </td>
              <td v-else class="rs-rating">
                <div v-if="resultRatingInfo[i]" class="rs-rating-wrap">
                  <span class="rs-rating-nums">
                    <span class="rs-rating-before" :style="{ color: getRatingColor(resultRatingInfo[i]!.oldOrdinal) }">{{ resultRatingInfo[i]!.oldOrdinal }}</span>
                    <span class="rs-rating-arrow">→</span>
                    <span class="rs-rating-after" :style="{ color: getRatingColor(resultRatingInfo[i]!.newOrdinal) }">{{ resultRatingInfo[i]!.newOrdinal }}</span>
                  </span>
                  <span class="rs-rating-delta" :style="getSignColor(resultRatingInfo[i]!.delta, false)">({{ resultRatingInfo[i]!.delta > 0 ? '+' : '' }}{{ resultRatingInfo[i]!.delta }})</span>
                </div>
                <span v-else class="rs-rating-empty">-</span>
              </td>
              <td class="rs-stat">{{ scoreSheetInfo[i].cntRiichi }}</td>
              <td class="rs-stat">{{ scoreSheetInfo[i].cntRon }}</td>
              <td class="rs-stat">{{ scoreSheetInfo[i].cntTsumo }}</td>
              <td class="rs-stat">{{ scoreSheetInfo[i].cntLose }}</td>
            </tr>
          </tbody>
        </table>
      </div>

      <!-- 이벤트 모드일 때: 리그 결과+국별스탯 제출 / 리그 페이지 복귀 -->
      <div v-if="eventMatchLabel" class="result_sheet_actions is-local">
        <button
          @click.stop="isEventSubmitting ? null : emit('submit-event-result')"
          :disabled="isEventSubmitting"
          class="rs-btn rs-btn-record"
          :class="isEventSubmitted ? 'saved-button' : 'sync-primary-btn'"
        >
          {{
            isEventSubmitting
              ? t('menu.submittingEvent')
              : isEventSubmitted
                ? t('menu.submittedEvent')
                : `${t('menu.submitEvent')} (${eventMatchLabel})`
          }}
        </button>
        <button
          @click.stop="emit('back-to-event-dashboard')"
          class="rs-btn rs-btn-new btn-new-game-modal"
        >
          {{ t('menu.backToLeague') }}
        </button>
      </div>

      <!-- 구글 연동 모드일 때: 기록 + 동기화 (주), 결과 기록 (보조), 새 게임 시작 -->
      <div
        v-else-if="googleInfo.isLoggedIn && googleInfo.syncMode === 'google'"
        class="result_sheet_actions is-google"
      >
        <button 
          @click.stop="(isSyncingGame || isGameSynced) ? null : emit('save-and-sync-game')" 
          :disabled="isSyncingGame || isGameSynced"
          class="rs-btn rs-btn-sync"
          :class="isGameSynced ? 'saved-button' : 'sync-primary-btn'"
        >
          {{ isSyncingGame ? '동기화 중...' : (isGameSynced ? '동기화 완료' : '기록 + 동기화') }}
        </button>
        <button 
          @click.stop="(isGameSaved || isSyncingGame) ? null : emit('save-game-to-sheet')" 
          :disabled="isGameSaved || isSyncingGame"
          class="rs-btn rs-btn-record"
          :class="isGameSaved ? 'saved-button' : 'record-btn'"
        >
          {{ isGameSaved ? '기록 완료' : '결과 기록' }}
        </button>
        <button 
          @click.stop="isSyncingGame ? null : emit('start-new-game', true)"
          :disabled="isSyncingGame"
          class="rs-btn rs-btn-new btn-new-game-modal"
        >
          새 게임 시작
        </button>
      </div>

      <!-- 로컬 모드일 때: 결과 기록, 새 게임 시작 -->
      <div v-else class="result_sheet_actions is-local">
        <button 
          @click.stop="isGameSaved ? null : emit('save-game-to-sheet')" 
          :disabled="isGameSaved"
          class="rs-btn rs-btn-record"
          :class="isGameSaved ? 'saved-button' : 'record-btn'"
        >
          {{ isGameSaved ? '기록 완료' : '결과 기록' }}
        </button>
        <button 
          @click.stop="emit('start-new-game', true)"
          class="rs-btn rs-btn-new btn-new-game-modal"
        >
          새 게임 시작
        </button>
      </div>
    </div>
  </div>
  <!-- 게임 결과창(차트) -->
  <div v-else-if="modalInfo.type==='result_chart'" class="modal_content" @click.stop>
    <div class="container_resultchart" @click.stop="emit('show-modal', 'result_sheet')">
      <LineChart 
        :key="`result-chart-${records?.time?.length || 0}-${players?.[0]?.name || ''}-${isDark ? 'dark' : 'light'}`"
        :data="scoreChartInfo.data" 
        :options="scoreChartInfo.options"
      />
    </div>
  </div>
  <!-- 과거 대국 결과 차트창 (클릭 시 총 우마 창으로 복귀) -->
  <div v-else-if="modalInfo.type==='history_chart'" class="modal_content" @click.stop>
    <div class="container_resultchart" @click.stop="emit('show-modal', 'total_uma')">
      <LineChart 
        :key="`history-chart-${chartRecords?.time?.length || 0}-${chartPlayers?.[0]?.name || ''}-${isDark ? 'dark' : 'light'}`"
        :data="scoreChartInfo.data" 
        :options="scoreChartInfo.options"
      />
    </div>
  </div>
  <!-- 점수 기록창 -->
  <div v-else-if="modalInfo.type==='show_record'" class="modal_content" @click.stop>
    <ModalRecordList
      :players
      :records
      :isEventMode="Boolean(eventMatchLabel)"
      @show-modal="(type, status?) => emit('show-modal', type, status)"
      @copy-record="emit('copy-record')"
    />
  </div>
  <!-- 총 우마 & 성적 모아보기창 -->
  <div v-else-if="modalInfo.type==='total_uma'" class="modal_content" @click.stop>
    <ModalTotalUma
      :todayMembers="googleInfo.todayMembers"
      :players="players"
      :history="todayGamesHistory"
      :isGoogleLoggedIn="Boolean(googleInfo.isLoggedIn && googleInfo.spreadsheetId)"
      @invalidate-game="(idx) => emit('invalidate-game', idx)"
      @toggle-exclude-sync="(idx) => emit('toggle-exclude-sync', idx)"
      @click-game="(idx) => emit('click-game', idx)"
      @show-modal="(type, status?) => emit('show-modal', type, status)"
      @move-game="(idx, dir) => emit('move-game', idx, dir)"
    />
  </div>
  <!-- 오류 대국 입력창 -->
  <div v-else-if="modalInfo.type==='input_manual_game'" class="modal_content" @click.stop>
    <ModalInputManual
      :todayMembers="googleInfo.todayMembers"
      :option="option"
      :history="todayGamesHistory"
      @add-manual-game="(results) => emit('add-manual-game', results)"
      @show-modal="(type, status?) => emit('show-modal', type, status)"
    />
  </div>
  <!-- 오늘의 스탯창 -->
  <div v-else-if="modalInfo.type==='stats'" class="modal_content" @click.stop>
    <ModalStats
      :todayMembers="googleInfo.todayMembers"
      :players="players"
      :history="todayGamesHistory"
      :option="option"
      :googleMemberStats="googleMemberStats"
    />
  </div>
  <!-- 로컬 백업 보관소 창 -->
  <div v-else-if="modalInfo.type==='backup_archive'" class="modal_content" @click.stop>
    <ModalBackupArchive
      :google-info="googleInfo"
      :initial-tab="modalInfo.status"
      :current-session-sheet-name="currentSessionSheetName"
      :google-sessions="googleSessions && googleSessions.length > 0 ? googleSessions : validGoogleSessions"
      :today-games-history="todayGamesHistory"
      :backup-refresh-nonce="backupRefreshNonce"
      :show-confirm="showConfirm"
      @show-modal="(type, status?) => emit('show-modal', type, status)"
      @add-backup-game-to-current="(game) => emit('add-backup-game-to-current', game)"
      @restore-auto-backup-to-board="(backup) => emit('restore-auto-backup-to-board', backup)"
      @delete-game-from-sheets="(payload) => emit('delete-game-from-sheets', payload)"
      @restore-sheet-delete-snapshot="(snapshot) => emit('restore-sheet-delete-snapshot', snapshot)"
      @restore-session-backup="(backup) => emit('restore-session-backup', backup)"
      @manual-backup-session="() => emit('manual-backup-session')"
    />
  </div>
  <!-- 점수 롤백창 -->
  <div v-else-if="modalInfo.type==='rollback_record'" class="modal_content" @click.stop>
    <ModalRollback
      :records
      :modalInfo
      @rollback-record="(time) => emit('rollback-record', time)"
    />
  </div>
  <!-- 설정 창 -->
  <div v-else-if="modalInfo.type==='set_options'" class="modal_content" :class="{ event_option_modal: Boolean(eventMatchLabel) }" @click.stop>
    <div style="display: flex; flex-direction: column; align-items: center; gap: 12px; width: 100%;">
      <div class="container_option" :class="{ event_option: Boolean(eventMatchLabel) }">
        <div
          v-for="(_, i) in arr_seat"
          :key="i"
          :style="`grid-area: input_name${i};`"
        >
          {{ arr_wind[i] }}({{ t(arr_seat[i]) }})<br>
          <select
            v-if="eventMatchLabel && eventSeatPlayerIds?.length === 4"
            class="event_option_seat_select"
            :value="eventSeatPlayerIds[i]"
            @change="onDirectOptionSeatChange(i, ($event.target as HTMLSelectElement).value)"
            :name="`name${i+1}`"
          >
            <option v-for="candPid in eventSeatPlayerIds" :key="candPid" :value="candPid">
              {{ formatEventSeatOption(candPid) }}
            </option>
          </select>
          <input
            v-else
            type="text"
            v-model="players[i].name"
            autocomplete="off"
            :placeholder="t('option.name', {idx:i+1})"
            :name="`name${i+1}`"
          >
        </div>
        <div style="grid-area: option0;">
          {{ t('option.startingScore') }}<br>
          <input 
            type="number"
            v-model.number="option.startingScore"
            :placeholder="String(25000)"
            :name="'startingScore'"
          >
        </div>
        <div style="grid-area: option1;">
          {{ t('option.returnScore') }}<br>
          <input 
            type="number"
            v-model.number="option.returnScore"
            :placeholder="String(30000)"
            :name="'returnScore'"
          >
        </div>
        <div style="grid-area: option2;" @click.stop="emit('set-toggle-button', 'roundmangan')">
          {{ t('option.roundMangan') }}<br>
          <span :style="toggleButtonStyle('roundmangan')">
            <span v-show="option.roundMangan===true">O</span>
            <span v-show="option.roundMangan===false">X</span>
          </span>
        </div>
        <div style="grid-area: option3;" @click.stop="emit('set-toggle-button', 'tobi')">
          {{ t('option.tobi') }}<br>
          <span :style="toggleButtonStyle('tobi')">
            <span v-show="option.tobi===true">O</span>
            <span v-show="option.tobi===false">X</span>
          </span>
        </div>
        <div style="grid-area: option4;">
          {{ t('option.rankUma') }} (1-2-3-4)<br>
          <div class="uma_inputs_row">
            <input
              v-for="(_, i) in option.rankUma"
              :key="i"
              style="width: 51px;"
              type="number"
              v-model.number="option.rankUma[i]"
              :placeholder="t('option.rank', {idx:i+1})"
              :name="`uma${i+1}`"
              :style="{ marginRight: i===option.rankUma.length-1 ? '0px' : '10px' }"
            >
          </div>
        </div>  
        <div style="grid-area: option5;" @click.stop="eventMatchLabel ? null : emit('set-toggle-button', 'cheatscore')">
          {{ t('option.cheatScore') }}<br>
          <span v-if="eventMatchLabel" style="color: var(--color-negative); font-weight: bold;">
            -{{ eventChomboPenalty ?? 20 }}pt
          </span>
          <span v-else :style="toggleButtonStyle('cheatscore')">
            <span v-show="option.cheatScore===true">{{ t('option.mangan') }}</span>
            <span v-show="option.cheatScore===false">3000 All</span>
          </span>
        </div>
        <div style="grid-area: option6;" @click.stop="emit('set-toggle-button', 'endriichi')">
          {{ t('option.riichiPayout') }}<br>
          <span :style="toggleButtonStyle('endriichi')">
            <span v-show="option.riichiPayout===true">{{ t('option.firstPlace') }}</span>
            <span v-show="option.riichiPayout===false">X</span>
          </span>
        </div>
        <div style="grid-area: option7;" @click.stop="emit('set-toggle-button', 'alwaysshowrank')">
          {{ t('option.alwaysShowRank') }}<br>
          <span :style="toggleButtonStyle('alwaysshowrank')">
            <span v-show="option.alwaysShowRank===true">O</span>
            <span v-show="option.alwaysShowRank===false">X</span>
          </span>
        </div>
        <div style="grid-area: option8;" @click.stop="emit('set-toggle-button', 'sekiorder')">
          {{ t('option.sekiOrder') }}<br>
          <span :style="toggleButtonStyle('sekiorder')">
            <span v-show="option.sekiOrder===true">O</span>
            <span v-show="option.sekiOrder===false">X</span>
          </span>
        </div>
        <div style="grid-area: option9;" @click.stop="emit('set-toggle-button', 'powersaving')">
          {{ t('option.powerSaving') }}<br>
          <span :style="toggleButtonStyle('powersaving')">
            <span v-show="option.powerSaving===true">O</span>
            <span v-show="option.powerSaving===false">X</span>
          </span>
        </div>
        <div style="grid-area: option10;" @click.stop="emit('set-toggle-button', 'ratingdisplay')">
          {{ eventMatchLabel ? t('option.pointDisplay') : t('option.ratingDisplay') }}<br>
          <span :style="toggleButtonStyle('ratingdisplay')">
            <span v-show="option.ratingDisplayMode==='side'">{{ t('option.ratingDisplaySide') }}</span>
            <span v-show="option.ratingDisplayMode==='top'">{{ t('option.ratingDisplayTop') }}</span>
            <span v-show="option.ratingDisplayMode==='off'">{{ t('option.ratingDisplayOff') }}</span>
          </span>
        </div>
        <div v-if="eventMatchLabel" style="grid-area: option11;" @click.stop="emit('set-toggle-button', 'showeventtimer')">
          {{ t('option.showTimer') }}<br>
          <span :style="{ color: showEventTimer !== false ? 'var(--color-toggle-on)' : 'var(--color-toggle-off)' }">
            <span v-show="showEventTimer !== false">O</span>
            <span v-show="showEventTimer === false">X</span>
          </span>
        </div>
      </div>
      <!-- 기존 회차 이어하기 및 신규 회차 시작 수평 단축 영역 (이벤트 모드에서는 숨김) -->
      <div v-if="!eventMatchLabel" style="width: calc(100% - 10px); display: flex; gap: 8px; margin-top: 10px; margin-bottom: 5px; box-sizing: border-box; align-items: center; justify-content: space-between;">
        <!-- 왼쪽: 기존 회차 (1등 초록색) -->
        <button 
          type="button"
          :disabled="!googleInfo.isLoggedIn || !googleInfo.spreadsheetId"
          @click.stop="emit('open-choose-session-popup')"
          class="btn-choose-session"
          style="flex: 1; padding: 10px; font-size: 13px; font-weight: bold; border-radius: 4px; border: none; transition: opacity 0.2s; height: 36px; display: inline-flex; align-items: center; justify-content: center; color: white;"
          :style="{
            opacity: (!googleInfo.isLoggedIn || !googleInfo.spreadsheetId) ? '0.6' : '1.0',
            cursor: (!googleInfo.isLoggedIn || !googleInfo.spreadsheetId) ? 'not-allowed' : 'pointer'
          }"
          onmouseover="if(!this.disabled) this.style.opacity='0.9'"
          onmouseout="if(!this.disabled) this.style.opacity='1.0'"
        >
          기존 회차
        </button>

        <!-- 오른쪽: 신규 회차 시작 (2등 청록색) -->
        <button 
          type="button"
          @click.stop="emit('start-new-day')"
          class="btn-new-session"
          style="flex: 1; padding: 10px; font-size: 13px; font-weight: bold; color: white; border: none; border-radius: 4px; cursor: pointer; transition: opacity 0.2s; height: 36px; display: inline-flex; align-items: center; justify-content: center;"
          onmouseover="this.style.opacity='0.9'"
          onmouseout="this.style.opacity='1.0'"
        >
          신규 회차
        </button>
      </div>
    </div>
  </div>
  <!-- 동기화 창 -->
  <div v-else-if="modalInfo.type==='sync'" class="modal_content" @click.stop>
    <div class="container_google_sync">
      <h3 style="font-size: 18px; margin-bottom: 10px;">대국 동기화 설정</h3>
      
      <!-- 연동 모드 선택기 -->
      <div class="sync_mode_selector" style="display: flex; gap: 15px; justify-content: center; margin-bottom: 15px;">
        <label style="font-size: 14px; font-weight: bold; cursor: pointer;">
          <input type="radio" value="local" v-model="googleInfo.syncMode" @change="emit('save-google-settings')" /> 로컬 모드
        </label>
        <label style="font-size: 14px; font-weight: bold; cursor: pointer;">
          <input type="radio" value="google" v-model="googleInfo.syncMode" @change="emit('save-google-settings')" /> 구글 연동
        </label>
      </div>

      <div class="login_status">
        <span class="status_indicator" :style="{ backgroundColor: googleInfo.isLoggedIn ? 'var(--color-online)' : 'var(--color-offline)' }"></span>
        <span style="font-size: 15px;">{{ googleInfo.isLoggedIn ? '구글 로그인 완료' : '구글 오프라인' }}</span>
      </div>
      
      <div class="sync_fields" style="margin-top: 10px; display: flex; flex-direction: column; align-items: center;">
        <div class="input_group" style="display: flex; flex-direction: column; align-items: center; width: 100%;">
          <label style="font-size: 14px; font-weight: bold; margin-bottom: 6px; display: block; text-align: center;">스프레드시트 주소 입력</label>
          
          <!-- 저장되어 있고 편집 상태가 아닐 때: 캐시 저장됨 표시 및 마스킹 -->
          <div v-if="!isEditingSpreadsheetId && googleInfo.spreadsheetId" style="display: flex; align-items: center; gap: 8px; justify-content: center; width: 100%;">
            <div class="spreadsheet-saved-box">
              <span>🔒 주소 저장됨</span>
            </div>
            <button 
              type="button"
              @click="isEditingSpreadsheetId = true" 
              class="btn-edit-sheet-id"
            >
              수정
            </button>
          </div>

          <!-- 편집 상태이거나 저장된 값이 없을 때: 주소 입력 필드 표시 -->
          <div v-else style="display: flex; align-items: center; gap: 8px; justify-content: center; width: 100%;">
            <input 
              type="text" 
              :value="googleInfo.spreadsheetId" 
              @input="onSpreadsheetInput"
              @change="emit('save-google-settings')"
              placeholder="스프레드시트 주소 전체 또는 ID 입력"
              class="input-spreadsheet-id"
            />
            <button 
              v-if="googleInfo.spreadsheetId"
              type="button"
              @click="isEditingSpreadsheetId = false"
              class="btn-save-sheet-id"
            >
              완료
            </button>
          </div>
        </div>
      </div>



      <!-- 현재 연동 회차 상태 및 마감 토글 카드 -->
      <div v-if="googleInfo.isLoggedIn && googleInfo.spreadsheetId" class="session-status-card">
        <div class="session-status-row">
          <span class="session-status-label">연동 회차:</span>
          <span class="session-status-val">{{ currentSessionSheetName || '회차 미연동' }}</span>
        </div>
        <div class="session-status-row">
          <span class="session-status-sublabel">회차 상태:</span>
          <span :style="{ fontWeight: 'bold', color: isSessionClosed ? 'var(--color-negative)' : 'var(--color-online)' }">
            {{ isSessionClosed ? '🔒 종료(마감)됨' : '🟢 진행 중' }}
          </span>
        </div>
        <button 
          v-if="currentSessionSheetName"
          type="button" 
          @click="emit('toggle-close-session')"
          class="btn-toggle-close"
        >
          {{ isSessionClosed ? '회차 마감 해제 🔓' : '현재 회차 마감하기 🔒' }}
        </button>
      </div>

      <div class="action_buttons" style="margin-top: 15px; display: flex; flex-direction: column; gap: 8px;">
        <!-- 기존 회차 / 신규 회차 수평 버튼 그룹 -->
        <div v-if="googleInfo.isLoggedIn && googleInfo.spreadsheetId" class="session-action-group">
          <button 
            type="button" 
            @click.stop="emit('open-choose-session-popup')" 
            class="btn-session-action btn-choose-session"
          >
            기존 회차
          </button>
          <button 
            type="button" 
            @click.stop="emit('start-new-day')" 
            class="btn-session-action btn-new-session"
          >
            신규 회차
          </button>
        </div>
        <!-- 오픈스킬 레이팅 전수 동기화 버튼 -->
        <button 
          v-if="googleInfo.isLoggedIn && googleInfo.spreadsheetId"
          type="button" 
          @click.stop="emit('sync-all-ratings')" 
          class="btn-sync-ratings"
          title="역대 모든 경기(1~8회 레거시 + 9회 이후 전체)를 순차 재계산하여 '레이팅' 시트에 전체 동기화합니다"
        >
          레이팅 전수 동기화
        </button>
        <!-- 시트 특정 대국 관리 / 안전 제거 버튼 -->
        <button
          v-if="googleInfo.isLoggedIn && googleInfo.spreadsheetId"
          type="button"
          @click.stop="emit('show-modal', 'backup_archive', 'sheet_games')"
          class="btn-manage-sheet-games"
          title="구글 시트 3곳(전체 국별기록, 회차 데이터, 회차 raw)에서 특정 대국을 안전하게 제거하고 연관 데이터를 정리합니다"
        >
          시트 대국 관리 / 제거
        </button>
        <!-- 로그인 유지 체크박스 -->
        <div v-if="!googleInfo.isLoggedIn" class="keep_login_wrapper">
          <input 
            type="checkbox" 
            id="chk_keep_login" 
            v-model="keepLoggedIn" 
            @change="handleKeepLoggedInChange"
            style="cursor: pointer; width: 15px; height: 15px; margin: 0;"
          />
          <label for="chk_keep_login" class="keep_login_label">
            로그인 유지
          </label>
        </div>
        <button v-if="!googleInfo.isLoggedIn" @click.stop="emit('google-login')" class="btn_g_login">
          구글 로그인
        </button>
        <button v-else @click.stop="emit('google-logout')" class="btn_g_logout">
          로그아웃
        </button>
      </div>
    </div>
  </div>
  <!-- 메시지 팝업창 -->
  <div v-else class="modal_content" @click.stop>
    <div class="modal_text">{{ modalInfo.type }}</div>
  </div>
</div>
</template>

<style scoped>
/* 기본 모달창 */
.modal {
  position: fixed;
  z-index: 5;
  left: 0;
  top: 0;
  width: 100%;
  height: 100%;
  overflow: auto;
  background-color: var(--modal-overlay);
  transition: background-color 0.3s ease;
}
.modal_content {
  background-color: var(--modal-bg-color);
  color: var(--text-color);
  border: 1px solid var(--border-color);
  position: fixed;
  text-align: center;
  white-space: nowrap;
  top: 50%;
  left: 50%;
  transform: translate(-50%, -50%);
  width: auto;
  height: auto;
  max-width: 96vw;
  max-width: 96dvw;
  max-height: 94%;
  max-height: 94dvh;
  overflow-y: auto;
  padding: 5px;
  box-sizing: border-box;
  z-index: 10;
  transition: background-color 0.3s ease, color 0.3s ease, border-color 0.3s ease;
}

.modal_content,
.modal_content input,
.modal_content select,
.modal_content button,
.container_google_sync,
.container_google_sync input,
.container_google_sync select,
.container_google_sync button {
  font-family: inherit;
}

/* 메시지 팝업창 */
.modal_text{
  font-size: 20px;
  margin: 20px;
}

.container_option{
  display: grid;
  grid-template-rows: repeat(5, 60px);
  grid-template-columns: repeat(4, 120px);
  grid-template-areas:
  'input_name0 input_name1 input_name2 input_name3'
  'option0 option1 option2 option3'
  'option4 option4 option5 option6'
  'option7 option7 option8 option8'
  'option9 option9 option10 option10';
  text-align: center;
  font-size: 20px;
  gap: 10px;
  margin: 5px;
  
  max-height: 200px;
  overflow-y: scroll !important;
  padding-right: 8px;
  box-sizing: border-box;
}

/* 설정 창 스크롤바 스타일 */
.container_option::-webkit-scrollbar {
  width: 8px;
  display: block !important;
}
.container_option::-webkit-scrollbar-track {
  background: var(--bg-stripe-dark);
  border-radius: 4px;
}
.container_option::-webkit-scrollbar-thumb {
  background: #888888;
  border: 2px solid var(--bg-stripe-dark);
  border-radius: 4px;
}
.container_option::-webkit-scrollbar-thumb:hover {
  background: var(--color-toggle-on);
}
.container_option {
  scrollbar-width: thin;
  scrollbar-color: #888888 var(--bg-stripe-dark);
}
.event_menu_modal {
  padding: 12px 14px !important;
  white-space: normal !important;
  width: min(520px, 90%) !important;
  max-width: 94% !important;
  left: 50% !important;
  top: 50% !important;
  transform: translate(-50%, -50%) !important;
  margin: 0 !important;
  border-radius: 12px;
}
.event_option_modal {
  padding: 14px 16px !important;
  white-space: normal !important;
  width: min(680px, 92%) !important;
  max-width: 94% !important;
  max-height: 90% !important;
  left: 50% !important;
  top: 50% !important;
  transform: translate(-50%, -50%) !important;
  margin: 0 !important;
  border-radius: 12px;
}
.container_option.event_option {
  width: 100%;
  grid-template-columns: repeat(4, minmax(0, 1fr)) !important;
  grid-template-rows: auto !important;
  grid-template-areas:
    'input_name0 input_name1 input_name2 input_name3'
    'option0 option1 option2 option3'
    'option4 option4 option5 option6'
    'option7 option7 option8 option8'
    'option9 option10 option11 option11' !important;
  row-gap: 16px;
  column-gap: 12px;
  font-size: 17px !important;
  font-weight: 600;
  line-height: 1.3;
  white-space: normal;
  word-break: keep-all;
  max-height: min(70vh, 410px);
  padding: 6px 10px 8px 6px;
  margin: 0;
}
.container_option.event_option > div {
  min-width: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: flex-start;
  gap: 5px;
}
.container_option.event_option > div > span {
  font-size: 19px;
  font-weight: 800;
}
.container_option.event_option br {
  display: none;
}
.container_option.event_option input[type="text"],
.container_option.event_option input[type="number"],
.container_option.event_option .event_option_seat_select {
  width: 100%;
  max-width: 142px;
  box-sizing: border-box;
  font-size: 15px;
  padding: 5px 6px;
}
.event_option_seat_select {
  background-color: var(--input-bg-color, var(--bg-card));
  color: var(--text-color);
  border: 1.5px solid rgba(59, 130, 246, 0.55);
  border-radius: 6px;
  font-weight: 700;
  cursor: pointer;
}

/* 이벤트 동남서북 자리/이름 변경 모달 */
.event_seat_edit_modal {
  padding: 14px 16px !important;
  white-space: normal !important;
  width: min(500px, 92%) !important;
  max-width: 94% !important;
  max-height: 92% !important;
  border-radius: 14px;
  box-shadow: 0 18px 44px rgba(0, 0, 0, 0.32);
}
.ese-wrap {
  display: flex;
  flex-direction: column;
  gap: 10px;
  width: 100%;
  text-align: left;
}
.ese-head {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.ese-title-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.ese-title {
  font-size: 17px;
  font-weight: 800;
  color: var(--text-color);
}
.ese-badge {
  font-size: 12px;
  font-weight: 800;
  padding: 3px 8px;
  border-radius: 999px;
  background: rgba(59, 130, 246, 0.16);
  color: var(--color-toggle-on, #2563eb);
  border: 1px solid rgba(59, 130, 246, 0.35);
  white-space: nowrap;
}
.ese-hint {
  margin: 0;
  font-size: 12.5px;
  color: var(--text-dimmed);
  line-height: 1.35;
}
.ese-quick-row {
  display: grid;
  grid-template-columns: 1fr 1fr auto;
  gap: 6px;
}
.ese-quick-btn {
  padding: 7px 10px;
  border-radius: 8px;
  border: 1px solid var(--border-color);
  background: var(--bg-card, rgba(125, 125, 125, 0.08));
  color: var(--text-color);
  font-size: 12.5px;
  font-weight: 700;
  cursor: pointer;
  white-space: nowrap;
}
.ese-quick-btn:hover:not(:disabled) {
  border-color: var(--color-toggle-on, #2563eb);
}
.ese-quick-btn:disabled {
  opacity: 0.4;
  cursor: default;
}
.ese-rows {
  display: flex;
  flex-direction: column;
  gap: 7px;
}
.ese-row {
  display: grid;
  grid-template-columns: minmax(112px, auto) minmax(0, 1fr) auto;
  align-items: center;
  gap: 8px;
  padding: 8px 10px;
  border-radius: 10px;
  border: 1px solid var(--border-color);
  background: var(--bg-card, rgba(125, 125, 125, 0.06));
}
.ese-row.is-changed {
  border-color: rgba(59, 130, 246, 0.65);
  background: rgba(59, 130, 246, 0.1);
}
.ese-seat-info {
  display: flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
}
.ese-wind-pill {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 44px;
  padding: 4px 6px;
  border-radius: 7px;
  font-size: 14px;
  font-weight: 900;
  background: rgba(125, 125, 125, 0.14);
  color: var(--text-color);
  white-space: nowrap;
}
.ese-wind-pill.is-east {
  background: rgba(239, 68, 68, 0.16);
  color: var(--color-east, #ef4444);
}
.ese-seat-meta {
  display: flex;
  flex-direction: column;
  line-height: 1.15;
  min-width: 0;
}
.ese-score {
  font-size: 13.5px;
  font-weight: 800;
  font-variant-numeric: tabular-nums;
  color: var(--text-color);
}
.ese-cur-wind {
  font-size: 11px;
  font-weight: 700;
  color: var(--text-dimmed);
}
.ese-select-wrap {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}
.ese-team-dot {
  width: 9px;
  height: 9px;
  border-radius: 50%;
  flex-shrink: 0;
}
.ese-select {
  width: 100%;
  min-width: 0;
  padding: 7px 8px;
  border-radius: 7px;
  border: 1px solid var(--border-color);
  background: var(--input-bg-color, var(--modal-bg-color));
  color: var(--text-color);
  font-size: 14.5px;
  font-weight: 700;
  cursor: pointer;
}
.ese-move-btns {
  display: inline-flex;
  gap: 4px;
  flex-shrink: 0;
}
.ese-move-btn {
  width: 30px;
  height: 30px;
  padding: 0;
  border-radius: 6px;
  border: 1px solid var(--border-color);
  background: var(--modal-bg-color);
  color: var(--text-color);
  font-size: 11px;
  font-weight: 800;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  justify-content: center;
}
.ese-move-btn:disabled {
  opacity: 0.3;
  cursor: default;
}
.ese-footer {
  display: grid;
  grid-template-columns: 1fr 1.5fr;
  gap: 8px;
  margin-top: 2px;
}
.ese-btn {
  padding: 10px 12px;
  border-radius: 9px;
  font-size: 15px;
  font-weight: 800;
  border: none;
  cursor: pointer;
}
.ese-btn-cancel {
  background: rgba(125, 125, 125, 0.18);
  color: var(--text-color);
}
.ese-btn-apply {
  background: #2563eb;
  color: #ffffff;
}
.ese-btn-apply:hover {
  background: #1d4ed8;
}

/* 결과창 이벤트 헤더 바 (자리/이름 변경 진입) */
.result_sheet_event_bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  width: 100%;
}
.rs-event-match-tag {
  font-size: clamp(13px, 2vmin, 16px);
  font-weight: 800;
  color: var(--text-dimmed);
}
.rs-event-swap-btn {
  padding: 6px 12px;
  border-radius: 8px;
  border: 1px solid rgba(59, 130, 246, 0.45);
  background: rgba(59, 130, 246, 0.14);
  color: var(--color-toggle-on, #2563eb);
  font-size: clamp(12.5px, 1.9vmin, 15px);
  font-weight: 800;
  cursor: pointer;
  white-space: nowrap;
}
.rs-event-swap-btn:hover {
  background: rgba(59, 130, 246, 0.24);
}
.uma_inputs_row {
  display: inline-flex;
  align-items: center;
  justify-content: center;
}
.container_option.event_option .uma_inputs_row {
  width: 100%;
  gap: 6px;
}
.container_option.event_option .uma_inputs_row input[type="number"] {
  width: 54px !important;
  max-width: 54px;
  margin-right: 0 !important;
  font-size: 15px;
}
@media (orientation: portrait) {
  .container_option.event_option {
    max-height: 70vw !important;
    font-size: 16px !important;
  }
  .event_seat_edit_modal {
    width: min(500px, 92vh) !important;
    width: min(500px, 92dvh) !important;
    max-height: 92vw !important;
    max-height: 92dvw !important;
    padding: 10px 12px !important;
  }
  .ese-wrap {
    gap: 7px;
  }
  .ese-row {
    padding: 6px 8px;
  }
}
.event_option_footer {
  width: 100%;
  display: flex;
  justify-content: center;
  padding-top: 4px;
}
.btn_event_early_finish {
  width: 100%;
  padding: 10px 14px;
  border-radius: 9px;
  border: 1.5px solid rgba(239, 68, 68, 0.55);
  background: rgba(239, 68, 68, 0.14);
  color: var(--color-negative, #dc2626);
  font-size: 15px;
  font-weight: 800;
  cursor: pointer;
}
.btn_event_early_finish:hover {
  background: rgba(239, 68, 68, 0.24);
}

/* 게임 결과창(표) — 화면 비율을 넉넉하게 채워 가시성 극대화 */
.result_sheet_modal {
  width: min(94%, 1160px);
  min-height: min(74%, 580px);
  max-height: 94%;
  padding: clamp(18px, 2.8vmin, 32px) clamp(18px, 3vmin, 36px);
  border-radius: 16px;
  display: flex;
  flex-direction: column;
  justify-content: center;
  box-shadow: 0 18px 48px rgba(0, 0, 0, 0.32);
}
.result_sheet_wrapper {
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  align-items: stretch;
  gap: clamp(16px, 2.6vmin, 28px);
  width: 100%;
  max-width: 100%;
  flex: 1;
}
.result_sheet_table_wrap {
  width: 100%;
  max-width: 100%;
  overflow-x: auto;
  -webkit-overflow-scrolling: touch;
  cursor: pointer;
  flex: 1;
  display: flex;
  align-items: center;
}
.resultsheet_table {
  width: 100%;
  border-collapse: collapse;
  text-align: center;
  font-size: clamp(20px, 2.8vmin, 30px);
  white-space: nowrap;
}
.resultsheet_table th {
  font-weight: 700;
  font-size: clamp(15px, 2.1vmin, 22px);
  padding: clamp(11px, 1.8vmin, 18px) clamp(8px, 1.4vmin, 16px);
  background-color: var(--bg-card);
  color: var(--text-dimmed);
  border-top: 1px solid var(--border-color);
  border-bottom: 1px solid var(--border-color);
  transition: border-color 0.3s ease, background-color 0.3s ease;
}
.resultsheet_table td {
  padding: clamp(14px, 2.4vmin, 26px) clamp(8px, 1.4vmin, 16px);
  border-bottom: 1px solid var(--border-color);
  vertical-align: middle;
  transition: border-color 0.3s ease;
}
.rs-wind {
  font-weight: 600;
}
.rs-east {
  color: var(--color-east);
  font-weight: 700;
}
.rs-name {
  font-weight: 700;
}
.rs-ellipsis {
  vertical-align: bottom;
  line-height: 0.8;
  display: inline-block;
  transform: translateY(0.1em);
}
.rs-score-wrap,
.rs-rating-wrap {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  white-space: nowrap;
}
.rs-score-val {
  font-weight: 700;
}
.rs-score-uma {
  font-size: 0.92em;
}
.rs-rating-nums {
  display: inline-flex;
  align-items: center;
  gap: 3px;
}
.rs-rating-before {
  font-weight: 600;
  opacity: 0.82;
}
.rs-rating-arrow {
  font-size: 0.85em;
  color: var(--text-dimmed);
}
.rs-rating-after {
  font-weight: 800;
}
.rs-rating-delta {
  font-weight: 700;
  font-size: 0.92em;
  color: var(--text-dimmed);
}
.rs-rating-empty {
  color: var(--text-dimmed);
}
.result_sheet_actions {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: clamp(10px, 1.8vmin, 18px);
}
.result_sheet_actions.is-google .rs-btn-sync {
  grid-column: 1 / -1;
}
.rs-btn {
  padding: clamp(14px, 2.2vmin, 22px) clamp(16px, 2.4vmin, 24px);
  min-height: clamp(54px, 7.5vmin, 74px);
  font-size: clamp(18px, 2.4vmin, 25px);
  font-weight: bold;
  border: none;
  border-radius: 12px;
  cursor: pointer;
  transition: opacity 0.2s, background-color 0.2s;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  white-space: nowrap;
  box-sizing: border-box;
}
.rs-btn:disabled {
  cursor: default;
}

/* 게임 결과창(차트)*/
.container_resultchart{
  width: 100%;
  max-width: 500px;
  height: 260px;
  margin: 5px auto;
  position: relative;
  box-sizing: border-box;
}

/* 구글 연동창 */
.container_google_sync {
  padding: 10px;
  width: 280px;
  text-align: center;
}
.login_status {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  margin-top: 5px;
  margin-bottom: 15px;
}
.status_indicator {
  width: 12px;
  height: 12px;
  border-radius: 50%;
  display: inline-block;
}
.sync_fields {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.input_group {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 4px;
}
/* 스프레드시트 주소 마스킹 박스 및 입력 필드 */
.spreadsheet-saved-box {
  flex: 1;
  min-width: 200px;
  max-width: 320px;
  background-color: var(--input-bg-color);
  padding: 8px 12px;
  border-radius: 4px;
  font-size: 13px;
  color: var(--text-dimmed);
  border: 1px dashed var(--border-color);
  font-family: sans-serif;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
}
.btn-edit-sheet-id {
  padding: 8px 12px;
  font-size: 13px;
  font-weight: bold;
  background-color: var(--text-dimmed, #64748b);
  color: white;
  border: none;
  border-radius: 4px;
  cursor: pointer;
  transition: opacity 0.2s;
}
.btn-edit-sheet-id:hover {
  opacity: 0.9;
}
.input-spreadsheet-id {
  flex: 1;
  min-width: 200px;
  max-width: 320px;
  padding: 8px 10px;
  font-size: 13px;
  border-radius: 4px;
  border: 1px solid var(--border-color);
  background-color: var(--input-bg-color);
  color: var(--text-color);
  outline: none;
}
.input-spreadsheet-id:focus {
  border-color: var(--color-toggle-on);
}
.btn-save-sheet-id {
  padding: 8px 12px;
  font-size: 13px;
  font-weight: bold;
  background-color: var(--color-toggle-on);
  color: white;
  border: none;
  border-radius: 4px;
  cursor: pointer;
  transition: opacity 0.2s;
}
.btn-save-sheet-id:hover {
  opacity: 0.9;
}

/* 현재 연동 회차 상태 카드 */
.session-status-card {
  margin-top: 14px;
  width: 100%;
  display: flex;
  flex-direction: column;
  gap: 8px;
  background-color: var(--bg-card);
  border: 1px solid var(--border-color);
  border-radius: 6px;
  padding: 10px 12px;
  box-sizing: border-box;
}
.session-status-row {
  display: flex;
  justify-content: space-between;
  align-items: center;
  font-size: 13px;
}
.session-status-label {
  font-weight: bold;
  color: var(--text-color);
}
.session-status-val {
  font-weight: bold;
  color: var(--color-toggle-on);
}
.session-status-sublabel {
  font-size: 12px;
  color: var(--text-dimmed);
}
.btn-toggle-close {
  margin-top: 4px;
  padding: 6px 10px;
  font-size: 12px;
  font-weight: bold;
  border-radius: 4px;
  border: 1px solid var(--border-color);
  background-color: var(--modal-bg-color);
  color: var(--text-color);
  cursor: pointer;
  transition: opacity 0.2s, background-color 0.2s;
}
.btn-toggle-close:hover {
  opacity: 0.85;
}

/* 동기화 모달 내 기존 회차 / 신규 회차 수평 버튼 그룹 */
.session-action-group {
  display: flex;
  gap: 8px;
  width: 100%;
}
.btn-session-action {
  flex: 1;
  padding: 10px;
  font-size: 14px;
  font-weight: bold;
  border: none;
  border-radius: 4px;
  cursor: pointer;
  transition: opacity 0.2s;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: #ffffff;
}
.btn-choose-session {
  background-color: #28a745;
  color: #ffffff;
}
.btn-choose-session:hover:not(:disabled) {
  background-color: #218838;
}
:global(.dark) .btn-choose-session {
  background-color: #28a745;
}
.btn-new-session {
  background-color: #17a2b8;
  color: #ffffff;
}
.btn-new-session:hover:not(:disabled) {
  background-color: #138496;
}
:global(.dark) .btn-new-session {
  background-color: #17a2b8;
}
.btn-session-action:hover {
  opacity: 0.9;
}
.btn-sync-ratings {
  width: 100%;
  padding: 9px 8px;
  font-size: 13px;
  font-weight: bold;
  border: 1px solid #4338ca;
  background-color: #4f46e5;
  color: #ffffff !important;
  border-radius: 4px;
  cursor: pointer;
  transition: all 0.2s ease;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-family: inherit;
  box-shadow: 0 1px 3px rgba(0, 0, 0, 0.15);
}
.btn-sync-ratings:hover {
  background-color: #4338ca;
  border-color: #3730a3;
  color: #ffffff !important;
}
:global(.dark) .btn-sync-ratings {
  background-color: #4f46e5;
  border-color: #6366f1;
  color: #ffffff !important;
  box-shadow: 0 1px 4px rgba(0, 0, 0, 0.4);
}
:global(.dark) .btn-sync-ratings:hover {
  background-color: #6366f1;
  border-color: #818cf8;
  color: #ffffff !important;
}

.btn-manage-sheet-games {
  width: 100%;
  padding: 9px 8px;
  font-size: 13px;
  font-weight: bold;
  border: 1px solid #b91c1c;
  background-color: #dc2626;
  color: #ffffff !important;
  border-radius: 4px;
  cursor: pointer;
  transition: all 0.2s ease;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-family: inherit;
  box-shadow: 0 1px 3px rgba(0, 0, 0, 0.15);
}
.btn-manage-sheet-games:hover {
  background-color: #b91c1c;
  border-color: #991b1b;
  color: #ffffff !important;
}
:global(.dark) .btn-manage-sheet-games {
  background-color: #dc2626;
  border-color: #ef4444;
  color: #ffffff !important;
  box-shadow: 0 1px 4px rgba(0, 0, 0, 0.4);
}
:global(.dark) .btn-manage-sheet-games:hover {
  background-color: #ef4444;
  border-color: #f87171;
  color: #ffffff !important;
}

.btn_g_login, .btn_g_logout {
  width: 100%;
  padding: 8px;
  font-size: 16px;
  font-weight: bold;
  border: none;
  border-radius: 4px;
  cursor: pointer;
  color: #fff;
  transition: opacity 0.2s;
}
.btn_g_login {
  background-color: #4285f4;
}
.btn_g_logout {
  background-color: var(--color-negative);
}
.btn_g_login:hover, .btn_g_logout:hover {
  opacity: 0.9;
}
.spinner {
  width: 14px;
  height: 14px;
  border: 2px solid rgba(255, 255, 255, 0.3);
  border-radius: 50%;
  border-top-color: #fff;
  animation: spin 0.8s linear infinite;
  display: inline-block;
}
@keyframes spin {
  to { transform: rotate(360deg); }
}

/* 원클릭 기록 + 동기화 주 버튼 */
.sync-primary-btn {
  background-color: #10b981;
  color: #ffffff;
  opacity: 1.0;
}
.sync-primary-btn:hover:not(:disabled) {
  background-color: #059669;
}
.sync-primary-btn:disabled {
  opacity: 0.7;
  cursor: wait;
}

/* 새 게임 시작 모달 버튼 */
.btn-new-game-modal {
  background-color: var(--color-toggle-on, #3b82f6);
  color: #ffffff;
}
.btn-new-game-modal:hover:not(:disabled) {
  filter: brightness(1.1);
}

/* 결과 기록하기 (미저장) 버튼 */
.record-btn {
  background-color: #64748b;
  color: #ffffff;
  opacity: 1.0;
}
/* 로컬 기록 완료 후 버튼 (화이트/다크 테마 최적화) */
.saved-button {
  background-color: #d1d5db !important;
  color: #1f2937 !important;
  opacity: 0.95 !important;
  cursor: default !important;
}
.dark .saved-button {
  background-color: #374151 !important;
  color: #d1d5db !important;
}

/* 로그인 유지 체크박스 스타일 */
.keep_login_wrapper {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  margin: 4px 0 10px 0;
  cursor: pointer;
}
.keep_login_label {
  font-size: 13px;
  font-weight: bold;
  cursor: pointer;
  color: var(--text-color, #2c3e50);
  user-select: none;
}
:global(.dark) .keep_login_label {
  color: #ffffff !important;
}

@media (max-width: 600px) {
  .modal_content {
    padding: 8px 6px;
    white-space: normal;
  }
  .container_option {
    grid-template-columns: repeat(2, minmax(130px, 1fr));
    grid-template-rows: auto;
    grid-template-areas:
      'input_name0 input_name1'
      'input_name2 input_name3'
      'option0 option1'
      'option2 option3'
      'option4 option4'
      'option5 option6'
      'option7 option7'
      'option8 option8'
      'option9 option9'
      'option10 option10';
    font-size: 15px;
    max-height: 50vh;
  }
  .container_resultchart {
    width: 100% !important;
    max-width: 100% !important;
    height: 200px !important;
  }
}

/* 세로모드(.background가 -90deg 회전)일 때 모달 최대 크기를 회전된 뷰포트에 맞춤 */
@media (orientation: portrait) {
  .modal_content {
    max-width: 96vh;
    max-width: 96dvh;
    max-height: 94vw;
    max-height: 94dvw;
  }
  .result_sheet_modal {
    width: min(94vh, 1160px);
    width: min(94dvh, 1160px);
    min-height: min(76vw, 580px);
    min-height: min(76dvw, 580px);
  }
  .container_option {
    max-height: 55vw;
  }
}

/* 모바일 / 태블릿 소형 대응 결과창 — 화면 비율을 넉넉하게 채우도록 최적화 */
@media (max-width: 900px), (max-height: 540px) {
  .result_sheet_modal {
    width: 95%;
    min-height: 82%;
    padding: 14px 16px;
    border-radius: 14px;
  }
  .result_sheet_wrapper {
    gap: 12px;
  }
  .resultsheet_table {
    font-size: clamp(16px, 3.8vmin, 21px);
  }
  .resultsheet_table th {
    padding: 9px 6px;
    font-size: clamp(13px, 3.1vmin, 16px);
  }
  .resultsheet_table td {
    padding: 11px 6px;
  }
  .rs-score-wrap,
  .rs-rating-wrap {
    gap: 3px;
  }
  .rs-rating-nums {
    gap: 2px;
  }
  .rs-score-uma,
  .rs-rating-delta {
    font-size: 0.9em;
  }
  .rs-btn {
    padding: 12px 12px;
    min-height: 48px;
    font-size: clamp(15px, 3.6vmin, 18px);
  }
}

/* 세로모드 모바일에서는 회전된 가로/세로 폭으로 상자 확장 */
@media (orientation: portrait) and (max-width: 900px) {
  .result_sheet_modal {
    width: 95vh;
    width: 95dvh;
    min-height: 82vw;
    min-height: 82dvw;
  }
}

/* 세로 공간이 좁은 화면(모바일 가로/세로 회전 포함)에서는 버튼을 1줄로 크고 넓게 배치 */
@media (max-height: 500px), (orientation: portrait) and (max-width: 500px) {
  .result_sheet_actions.is-google {
    grid-template-columns: 1.35fr 1fr 1fr;
    gap: 10px;
  }
  .result_sheet_actions.is-google .rs-btn-sync {
    grid-column: auto;
  }
  .result_sheet_actions.is-local {
    grid-template-columns: 1fr 1fr;
    gap: 10px;
  }
  .rs-btn {
    padding: 12px 10px;
    min-height: 48px;
    font-size: 15.5px;
  }
}

/* 초협소 화면(iPhone SE 1세대 등 진짜 좁을 때만) 2줄 스택 전환 */
@media (max-width: 560px) and (orientation: landscape), (max-height: 560px) and (orientation: portrait) {
  .result_sheet_modal {
    width: 96%;
    min-height: 84%;
    padding: 10px 10px;
  }
  .result_sheet_wrapper {
    gap: 8px;
  }
  .resultsheet_table {
    font-size: 13.5px;
  }
  .resultsheet_table th {
    padding: 6px 4px;
    font-size: 12px;
    letter-spacing: -0.3px;
  }
  .resultsheet_table td {
    padding: 7px 4px;
  }
  .rs-score-wrap,
  .rs-rating-wrap {
    flex-direction: column;
    gap: 0;
    line-height: 1.18;
  }
  .rs-score-uma,
  .rs-rating-delta {
    font-size: 11.5px;
  }
  .rs-btn {
    padding: 10px 8px;
    min-height: 42px;
    font-size: 13.5px;
  }
}

@media (max-height: 560px) and (orientation: portrait) {
  .result_sheet_modal {
    width: 96vh;
    width: 96dvh;
    min-height: 84vw;
    min-height: 84dvw;
  }
}
</style>