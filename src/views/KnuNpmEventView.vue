<script setup lang="ts">
import { ref, computed, onMounted, onUnmounted, watch } from 'vue';
import { useRouter, useRoute } from 'vue-router';
import { Line as LineChart } from 'vue-chartjs';
import {
  Chart as ChartJS,
  Title,
  Tooltip,
  Legend,
  LineElement,
  LinearScale,
  PointElement,
  CategoryScale,
  type ChartOptions,
} from 'chart.js';
import {
  DEFAULT_EVENT_CONFIG,
  EVENT_MATCH_MAP,
  EVENT_PLAYERS,
  EVENT_PLAYER_MAP,
  EVENT_TEAMS,
  EVENT_TEAM_MAP,
  formatEventPlayerName,
  getMatchKey,
  getRoundMatches,
  matchesEventPlayerQuery,
  shouldShowNameParentheses,
  type TeamId,
} from '@/data/knuNpm2026';
import {
  buildEventCsv,
  computeEventMvpCandidates,
  computeLeagueStandings,
  formatDualMetric,
  formatSignedPoint,
  normalizeConfig,
  type EventStatePayload,
  type LiveTableState,
  type PlayerStanding,
  type StoredTableResult,
} from '@/utils/knuNpmScoring';
import {
  EVENT_LOCALES,
  createEventTranslator,
  type EventLocale,
} from '@/locales/knuNpmEvent';
import { loadStaticEventState } from '@/services/knuNpmEventService';
import EventPlayerModal from '@/components/event/EventPlayerModal.vue';
import EventMatchDetailModal from '@/components/event/EventMatchDetailModal.vue';
import EventGameLogsTab from '@/components/event/EventGameLogsTab.vue';
import EventMvpTab from '@/components/event/EventMvpTab.vue';

ChartJS.register(Title, Tooltip, Legend, LineElement, LinearScale, PointElement, CategoryScale);

interface Props {
  eventLocale: EventLocale;
}
const props = defineProps<Props>();

const emit = defineEmits<{
  (e: 'change-locale', loc: EventLocale): void;
}>();

const router = useRouter();
const route = useRoute();
const tr = createEventTranslator(() => props.eventLocale);

type EventTab = 'standings' | 'stats' | 'gamelogs' | 'mvp' | 'schedule' | 'rosters' | 'rules';
const activeTab = ref<EventTab>('standings');
const focusGameLogKey = ref<string | null>(null);
const openGameLogInTab = (matchKey: string) => {
  focusGameLogKey.value = matchKey;
  activeTab.value = 'gamelogs';
};
const selectedRound = ref<number>(1);
const scheduleViewMode = ref<'cards' | 'matrix'>('cards');
const highlightPlayerId = ref<number | ''>('');

// Filters for Standings / Detailed Stats
const searchQuery = ref('');
const teamFilter = ref<'ALL' | TeamId>('ALL');
const roleFilter = ref<'ALL' | 'PRO' | 'PLAYER'>('ALL');
const standingsSortKey = ref<'rank' | 'totalPoints' | 'avgRank' | 'bestScore' | 'topRate'>('rank');
const standingsSortAsc = ref<boolean>(true);
type DetailedStatsSortKey =
  | 'trackedGames'
  | 'totalPoints'
  | 'avgPoint'
  | 'avgRank'
  | 'topRate'
  | 'top2Rate'
  | 'lastAvoidRate'
  | 'bestScore'
  | 'tobiRate'
  | 'trackedRounds'
  | 'winRate'
  | 'dealInRate'
  | 'tsumoRate'
  | 'drawRate'
  | 'drawTenpaiRate'
  | 'avgWinScore'
  | 'avgDealInScore'
  | 'roundSuji'
  | 'riichiRate'
  | 'riichiWinRate'
  | 'riichiDealInRate'
  | 'riichiDrawRate'
  | 'riichiSuji'
  | 'riichiIncome'
  | 'riichiExpense'
  | 'firstRiichiRate'
  | 'chaseRiichiRate'
  | 'chaseRiichiWinRate'
  | 'chasedRiichiRate'
  | 'oyaKaburiRate'
  | 'oyaKaburiAvg'
  | 'dealInRiichiRate'
  | 'yakitoriRate'
  | 'winEfficiency'
  | 'dealInLoss'
  | 'netWinEfficiency';

const DETAILED_STAT_ASC_DEFAULT = new Set<DetailedStatsSortKey>([
  'avgRank',
  'tobiRate',
  'dealInRate',
  'drawRate',
  'avgDealInScore',
  'riichiDealInRate',
  'riichiDrawRate',
  'riichiExpense',
  'chasedRiichiRate',
  'oyaKaburiRate',
  'oyaKaburiAvg',
  'dealInRiichiRate',
  'yakitoriRate',
  'dealInLoss',
]);

const statsSortKey = ref<DetailedStatsSortKey>('winRate');
const statsSortAsc = ref<boolean>(false);

// State (Static Archive)
const isLoading = ref(false);
const loadError = ref('');
const toastMsg = ref('');
let toastTimer: ReturnType<typeof setTimeout> | null = null;

const state = ref<EventStatePayload>({
  updatedAt: 0,
  config: normalizeConfig(DEFAULT_EVENT_CONFIG),
  results: {},
  auditLog: [],
});

const emptyLiveGames: Record<string, LiveTableState> = {};

// Modals
const selectedPlayerId = ref<number | null>(null);
const matchLogKey = ref<string | null>(null);

// Theme
const isDark = ref(
  typeof document !== 'undefined' ? document.documentElement.classList.contains('dark') : false
);

const toggleTheme = () => {
  isDark.value = !isDark.value;
  if (isDark.value) {
    document.documentElement.classList.add('dark');
    localStorage.setItem('theme', 'dark');
  } else {
    document.documentElement.classList.remove('dark');
    localStorage.setItem('theme', 'light');
  }
};

const showToast = (msg: string) => {
  toastMsg.value = msg;
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toastMsg.value = '';
  }, 3000);
};

// URL query parameter synchronization (tab, round, view, player, match)
const isApplyingRouteQuery = ref(false);

const applyQueryToDashboard = () => {
  isApplyingRouteQuery.value = true;
  try {
    const qTab = String(route.query.tab || '').trim();
    if (['standings', 'stats', 'gamelogs', 'mvp', 'schedule', 'rosters', 'rules'].includes(qTab)) {
      activeTab.value = qTab as EventTab;
    }
    const qRound = Number(route.query.round);
    if (Number.isInteger(qRound) && qRound >= 1 && qRound <= 6) {
      selectedRound.value = qRound;
    }
    const qView = String(route.query.view || '').trim();
    if (qView === 'cards' || qView === 'matrix') {
      scheduleViewMode.value = qView;
    }
    const qPlayer = Number(route.query.player);
    if (Number.isInteger(qPlayer) && EVENT_PLAYER_MAP[qPlayer]) {
      selectedPlayerId.value = qPlayer;
    } else if (!route.query.player && selectedPlayerId.value !== null) {
      selectedPlayerId.value = null;
    }
    const qMatch = String(route.query.match || '').trim();
    if (qMatch && state.value.results[qMatch]) {
      matchLogKey.value = qMatch;
    }
  } finally {
    isApplyingRouteQuery.value = false;
  }
};

const syncDashboardUrlQuery = () => {
  if (isApplyingRouteQuery.value) return;
  const nextQuery: Record<string, string> = {};
  for (const [k, v] of Object.entries(route.query)) {
    if (typeof v === 'string' && v && !['tab', 'round', 'view', 'player', 'match', 'lang'].includes(k)) {
      nextQuery[k] = v;
    }
  }
  nextQuery.lang = props.eventLocale;
  nextQuery.tab = activeTab.value;
  if (activeTab.value === 'schedule') {
    nextQuery.round = String(selectedRound.value);
    if (scheduleViewMode.value === 'matrix') {
      nextQuery.view = 'matrix';
    }
  }
  if (selectedPlayerId.value !== null) {
    nextQuery.player = String(selectedPlayerId.value);
  }
  if (matchLogKey.value) {
    nextQuery.match = matchLogKey.value;
  }
  const curKeys = Object.keys(route.query).sort();
  const nextKeys = Object.keys(nextQuery).sort();
  const same =
    curKeys.length === nextKeys.length &&
    curKeys.every((k, i) => k === nextKeys[i] && String(route.query[k] ?? '') === nextQuery[k]);
  if (!same) {
    router.replace({ path: route.path, query: nextQuery }).catch(() => {});
  }
};

watch([activeTab, selectedRound, scheduleViewMode, selectedPlayerId, matchLogKey, () => props.eventLocale], () => {
  syncDashboardUrlQuery();
});

watch(
  () => route.query,
  () => {
    applyQueryToDashboard();
  }
);

const loadState = async () => {
  isLoading.value = true;
  loadError.value = '';
  try {
    state.value = await loadStaticEventState();
  } catch (err: any) {
    loadError.value = err?.message || 'Failed to load archived league data.';
  } finally {
    isLoading.value = false;
  }
};

onMounted(async () => {
  await loadState();
  applyQueryToDashboard();
  syncDashboardUrlQuery();
});

onUnmounted(() => {
  if (toastTimer) clearTimeout(toastTimer);
});

// Standings calculation
const standings = computed(() => computeLeagueStandings(state.value.results, state.value.config));
const mvpReport = computed(() =>
  computeEventMvpCandidates(state.value.results, standings.value, state.value.config)
);
const showNameParens = computed(() =>
  shouldShowNameParentheses(state.value.config, props.eventLocale)
);

const filteredPlayers = computed(() => {
  const q = searchQuery.value.trim().toLowerCase();
  const list = standings.value.players.filter((p) => {
    if (teamFilter.value !== 'ALL' && p.player.teamId !== teamFilter.value) return false;
    if (roleFilter.value === 'PRO' && !p.player.isPro) return false;
    if (roleFilter.value === 'PLAYER' && p.player.isPro) return false;
    if (q && !matchesEventPlayerQuery(p.player, q)) return false;
    return true;
  });

  const dir = standingsSortAsc.value ? 1 : -1;
  return [...list].sort((a, b) => {
    if (standingsSortKey.value === 'rank') return (a.rank - b.rank) * dir;
    if (standingsSortKey.value === 'totalPoints') return (a.totalPoints - b.totalPoints) * dir;
    if (standingsSortKey.value === 'avgRank') {
      const av = a.gamesPlayed > 0 ? a.avgRank : 99;
      const bv = b.gamesPlayed > 0 ? b.avgRank : 99;
      return (av - bv) * dir;
    }
    if (standingsSortKey.value === 'bestScore') return ((a.bestScore ?? -999999) - (b.bestScore ?? -999999)) * dir;
    if (standingsSortKey.value === 'topRate') return (a.topRate - b.topRate) * dir;
    return 0;
  });
});

const toggleStandingsSort = (key: typeof standingsSortKey.value) => {
  if (standingsSortKey.value === key) {
    standingsSortAsc.value = !standingsSortAsc.value;
  } else {
    standingsSortKey.value = key;
    standingsSortAsc.value = key === 'rank' || key === 'avgRank';
  }
};

const getDetailedStatSortVal = (p: PlayerStanding, key: DetailedStatsSortKey): number | null => {
  const d = p.detailed;
  switch (key) {
    case 'trackedGames':
      return d.trackedGames;
    case 'totalPoints':
      return p.gamesPlayed > 0 ? p.totalPoints : null;
    case 'avgPoint':
      return p.gamesPlayed > 0 ? p.avgPoint : null;
    case 'avgRank':
      return p.gamesPlayed > 0 ? p.avgRank : null;
    case 'topRate':
      return p.gamesPlayed > 0 ? p.topRate : null;
    case 'top2Rate':
      return p.gamesPlayed > 0 ? p.top2Rate : null;
    case 'lastAvoidRate':
      return p.gamesPlayed > 0 ? p.lastAvoidRate : null;
    case 'bestScore':
      return p.bestScore;
    case 'tobiRate':
      return p.gamesPlayed > 0 ? p.tobiRate : null;
    case 'trackedRounds':
      return d.trackedRounds > 0 ? d.trackedRounds : null;
    case 'winRate':
      return d.winRate;
    case 'dealInRate':
      return d.dealInRate;
    case 'tsumoRate':
      return d.tsumoRate;
    case 'drawRate':
      return d.drawRate;
    case 'drawTenpaiRate':
      return d.drawTenpaiRate;
    case 'avgWinScore':
      return d.avgWinScore;
    case 'avgDealInScore':
      return d.avgDealInScore;
    case 'roundSuji':
      return d.roundSuji;
    case 'riichiRate':
      return d.riichiRate;
    case 'riichiWinRate':
      return d.riichiWinRate;
    case 'riichiDealInRate':
      return d.riichiDealInRate;
    case 'riichiDrawRate':
      return d.riichiDrawRate;
    case 'riichiSuji':
      return d.riichiSuji;
    case 'riichiIncome':
      return d.riichiIncome;
    case 'riichiExpense':
      return d.riichiExpense;
    case 'firstRiichiRate':
      return d.firstRiichiRate;
    case 'chaseRiichiRate':
      return d.chaseRiichiRate;
    case 'chaseRiichiWinRate':
      return d.chaseRiichiWinRate;
    case 'chasedRiichiRate':
      return d.chasedRiichiRate;
    case 'oyaKaburiRate':
      return d.oyaKaburiRate;
    case 'oyaKaburiAvg':
      return d.oyaKaburiAvg;
    case 'dealInRiichiRate':
      return d.dealInRiichiRate;
    case 'yakitoriRate':
      return d.yakitoriRate;
    case 'winEfficiency':
      return d.winEfficiency;
    case 'dealInLoss':
      return d.dealInLoss;
    case 'netWinEfficiency':
      return d.netWinEfficiency;
  }
};

const filteredDetailedPlayers = computed(() => {
  const dir = statsSortAsc.value ? 1 : -1;
  return [...filteredPlayers.value].sort((a, b) => {
    const va = getDetailedStatSortVal(a, statsSortKey.value);
    const vb = getDetailedStatSortVal(b, statsSortKey.value);
    if (va === null && vb === null) return a.rank - b.rank;
    if (va === null) return 1;
    if (vb === null) return -1;
    if (va === vb) return a.rank - b.rank;
    return (va - vb) * dir;
  });
});

const toggleStatsSort = (key: DetailedStatsSortKey) => {
  if (statsSortKey.value === key) {
    statsSortAsc.value = !statsSortAsc.value;
  } else {
    statsSortKey.value = key;
    statsSortAsc.value = DETAILED_STAT_ASC_DEFAULT.has(key);
  }
};

const statsSortIndicator = (key: DetailedStatsSortKey): string => {
  if (statsSortKey.value !== key) return '';
  return statsSortAsc.value ? ' ▲' : ' ▼';
};

const fmtSignedInt = (v: number | null): string => {
  if (v === null) return '-';
  return `${v > 0 ? '+' : ''}${v.toLocaleString()}`;
};

const selectedPlayerStanding = computed(() => {
  if (selectedPlayerId.value === null) return null;
  return standings.value.players.find((p) => p.player.id === selectedPlayerId.value) || null;
});

const activeMatchLogResult = computed<StoredTableResult | null>(() => {
  if (!matchLogKey.value) return null;
  return state.value.results[matchLogKey.value] || null;
});

// Team Cumulative Line Chart
const teamChartData = computed(() => {
  const labels = ['Start', 'R1', 'R2', 'R3', 'R4', 'R5', 'R6'];
  // Show points up to latest round that has at least 1 game (minimum R1)
  let maxActiveRound = 0;
  standings.value.roundCompletedCounts.forEach((cnt, idx) => {
    if (cnt > 0) maxActiveRound = idx + 1;
  });
  const sliceLen = Math.max(2, maxActiveRound + 1);
  return {
    labels: labels.slice(0, sliceLen),
    datasets: EVENT_TEAMS.map((team) => {
      const ts = standings.value.teams.find((x) => x.team.id === team.id);
      return {
        label: team.name,
        data: (ts ? ts.cumulativePoints : [0, 0, 0, 0, 0, 0, 0]).slice(0, sliceLen),
        borderColor: team.color,
        backgroundColor: team.color,
        borderWidth: 2.6,
        pointRadius: 4,
        pointHoverRadius: 6,
        tension: 0.15,
      };
    }),
  };
});

const teamChartOptions = computed<ChartOptions<'line'>>(() => ({
  responsive: true,
  maintainAspectRatio: false,
  plugins: {
    legend: {
      position: 'bottom',
      labels: {
        color: isDark.value ? '#e2e8f0' : '#1e293b',
        boxWidth: 12,
        font: { size: 12, weight: 'bold' },
      },
    },
  },
  scales: {
    x: {
      ticks: { color: isDark.value ? '#94a3b8' : '#64748b' },
      grid: { color: isDark.value ? 'rgba(255,255,255,0.08)' : 'rgba(0,0,0,0.06)' },
    },
    y: {
      ticks: { color: isDark.value ? '#94a3b8' : '#64748b' },
      grid: { color: isDark.value ? 'rgba(255,255,255,0.08)' : 'rgba(0,0,0,0.06)' },
    },
  },
}));

// Schedule Helpers
const currentRoundMatches = computed(() => getRoundMatches(selectedRound.value));

const downloadFile = (content: string, filename: string, mime: string) => {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
};

const handleExportCsv = () => {
  const csv = buildEventCsv(state.value.results, standings.value);
  downloadFile(csv, 'knu-npm-2026-final.csv', 'text/csv;charset=utf-8;');
};

const copyEventLink = () => {
  if (typeof navigator === 'undefined' || !navigator.clipboard) return;
  const u = new URL(window.location.href);
  u.searchParams.set('lang', props.eventLocale);
  navigator.clipboard.writeText(u.toString()).then(() => showToast(tr('linkCopied')));
};

const formatOka = computed(() => {
  const oka = ((state.value.config.returnScore - state.value.config.startingScore) * 4) / 1000;
  return `${oka >= 0 ? '+' : ''}${oka.toFixed(1)} pt`;
});

const fmtPct = (v: number | null) => (v !== null ? `${v.toFixed(1)}%` : '-');
</script>

<template>
  <div class="knu-event-page">
    <!-- Toast -->
    <Transition name="ev-toast-fade">
      <div v-if="toastMsg" class="ev-toast">{{ toastMsg }}</div>
    </Transition>

    <!-- Header -->
    <header class="ev-header">
      <div class="ev-header-inner">
        <div class="ev-brand">
          <div class="ev-title-row">
            <h1 class="ev-title">{{ tr('eventTitle') }}</h1>
          </div>
          <div class="ev-meta-row">
            <span>{{ tr('eventSubtitle') }}</span>
            <span class="progress-chip">
              {{ tr('completedLabel') }}: <strong>{{ standings.completedGames }} / {{ standings.totalGames }}</strong>
              <span class="sub-split">
                ({{ tr('trackedLabel') }} {{ standings.trackedGames }} · {{ tr('manualLabel') }} {{ standings.manualGames }})
              </span>
            </span>
            <span class="archive-pill">
              <span>📁 {{ tr('archiveBadge') }}</span>
            </span>
          </div>
        </div>

        <div class="ev-header-actions">
          <!-- Language Switcher -->
          <div class="lang-switch" role="group" aria-label="Language">
            <button
              v-for="loc in EVENT_LOCALES"
              :key="loc.code"
              type="button"
              class="lang-btn"
              :class="{ active: eventLocale === loc.code }"
              @click="emit('change-locale', loc.code)"
            >
              {{ loc.short }}
            </button>
          </div>

          <button type="button" class="hdr-btn" @click="handleExportCsv">
            📥 {{ tr('exportCsvBtn') }}
          </button>

          <button type="button" class="hdr-btn" @click="copyEventLink">
            🔗 {{ tr('copyLink') }}
          </button>

          <button type="button" class="hdr-btn icon-only" @click="toggleTheme" title="Theme">
            {{ isDark ? '☀️' : '🌙' }}
          </button>
        </div>
      </div>
    </header>

    <!-- Main Navigation Tabs -->
    <nav class="ev-tabs">
      <div class="ev-tabs-inner">
        <button :class="{ active: activeTab === 'standings' }" @click="activeTab = 'standings'">
          🏆 {{ tr('tabStandings') }}
        </button>
        <button :class="{ active: activeTab === 'stats' }" @click="activeTab = 'stats'">
          📊 {{ tr('tabDetailedStats') }}
        </button>
        <button :class="{ active: activeTab === 'gamelogs' }" @click="activeTab = 'gamelogs'">
          📋 {{ tr('tabGameLogs') }}
        </button>
        <button :class="{ active: activeTab === 'mvp' }" @click="activeTab = 'mvp'">
          🏅 {{ tr('tabMvp') }}
        </button>
        <button :class="{ active: activeTab === 'schedule' }" @click="activeTab = 'schedule'">
          🀄 {{ tr('tabSchedule') }}
        </button>
        <button :class="{ active: activeTab === 'rosters' }" @click="activeTab = 'rosters'">
          👥 {{ tr('tabRosters') }}
        </button>
        <button :class="{ active: activeTab === 'rules' }" @click="activeTab = 'rules'">
          📜 {{ tr('tabRules') }}
        </button>
      </div>
    </nav>

    <main class="ev-main">
      <div v-if="loadError" class="ev-error-banner">
        ⚠️ {{ loadError }}
        <button type="button" @click="loadState()">{{ tr('refresh') }}</button>
      </div>

      <!-- ============================ TAB 1: STANDINGS ============================ -->
      <section v-if="activeTab === 'standings'" class="tab-section">
        <!-- Team Standings Cards -->
        <div class="section-header">
          <h2>{{ tr('teamStandingsTitle') }}</h2>
        </div>

        <div class="team-cards-grid">
          <div
            v-for="ts in standings.teams"
            :key="ts.team.id"
            class="team-card"
            :style="{ borderTopColor: ts.team.color }"
          >
            <div class="tc-top">
              <div class="tc-rank-name">
                <span class="tc-rank" :class="`tr-${ts.rank}`">#{{ ts.rank }}</span>
                <span class="tc-name" :style="{ color: ts.team.color }">{{ ts.team.name }}</span>
              </div>
              <span class="tc-games">{{ ts.gamesPlayed }} / 42</span>
            </div>

            <div
              class="tc-points"
              :class="ts.totalPoints > 0 ? 'pos' : ts.totalPoints < 0 ? 'neg' : ''"
            >
              {{ formatSignedPoint(ts.totalPoints) }} <small>pt</small>
            </div>

            <div class="tc-sub-metrics">
              <span>{{ tr('gap') }}: <strong>{{ ts.rank === 1 ? 'Lead' : formatSignedPoint(ts.gapToFirst) }}</strong></span>
              <span>{{ tr('avgRank') }}: <strong>{{ ts.gamesPlayed > 0 ? ts.avgRank.toFixed(3) : '-' }}</strong></span>
            </div>

            <div class="tc-ranks-bar">
              <span>1st: <b>{{ ts.rankCounts[0] }}</b></span>
              <span>2nd: <b>{{ ts.rankCounts[1] }}</b></span>
              <span>3rd: <b>{{ ts.rankCounts[2] }}</b></span>
              <span>4th: <b>{{ ts.rankCounts[3] }}</b></span>
            </div>

            <div class="tc-contrib">
              <span>{{ tr('proPoints') }}: <b>{{ formatSignedPoint(ts.proPoints) }}</b></span>
              <span>{{ tr('playerPoints') }}: <b>{{ formatSignedPoint(ts.playerPoints) }}</b></span>
            </div>
          </div>
        </div>

        <!-- Team Trend Chart -->
        <div class="card-panel">
          <h3 class="panel-title">{{ tr('teamTrendTitle') }}</h3>
          <div class="team-chart-wrap">
            <LineChart :data="teamChartData" :options="teamChartOptions" />
          </div>
        </div>

        <!-- Individual Standings -->
        <div class="card-panel">
          <div class="panel-head-row">
            <h3 class="panel-title">{{ tr('individualStandingsTitle') }}</h3>
            <div class="filter-bar">
              <input
                type="text"
                v-model="searchQuery"
                :placeholder="tr('searchPlayerPlaceholder')"
                class="search-input"
              />
              <div class="chip-group">
                <button
                  v-for="tf in (['ALL', 'A', 'B', 'C', 'D'] as const)"
                  :key="tf"
                  type="button"
                  class="filter-chip"
                  :class="{ active: teamFilter === tf }"
                  @click="teamFilter = tf"
                >
                  {{ tf === 'ALL' ? tr('filterAll') : `Team ${tf}` }}
                </button>
              </div>
              <div class="chip-group">
                <button
                  type="button"
                  class="filter-chip"
                  :class="{ active: roleFilter === 'ALL' }"
                  @click="roleFilter = 'ALL'"
                >
                  {{ tr('filterAll') }}
                </button>
                <button
                  type="button"
                  class="filter-chip"
                  :class="{ active: roleFilter === 'PRO' }"
                  @click="roleFilter = 'PRO'"
                >
                  {{ tr('filterPros') }}
                </button>
                <button
                  type="button"
                  class="filter-chip"
                  :class="{ active: roleFilter === 'PLAYER' }"
                  @click="roleFilter = 'PLAYER'"
                >
                  {{ tr('filterPlayers') }}
                </button>
              </div>
            </div>
          </div>

          <div class="table-scroll">
            <table class="data-table">
              <thead>
                <tr>
                  <th class="sortable" @click="toggleStandingsSort('rank')">{{ tr('rank') }}</th>
                  <th class="left">{{ tr('player') }}</th>
                  <th>{{ tr('team') }}</th>
                  <th class="sortable" @click="toggleStandingsSort('totalPoints')">{{ tr('totalPt') }}</th>
                  <th>{{ tr('games') }}</th>
                  <th class="sortable" @click="toggleStandingsSort('avgRank')">{{ tr('avgRank') }}</th>
                  <th>1-2-3-4</th>
                  <th class="sortable" @click="toggleStandingsSort('bestScore')">{{ tr('bestScore') }}</th>
                  <th class="sortable" @click="toggleStandingsSort('topRate')">{{ tr('topRate') }}</th>
                  <th>R1</th>
                  <th>R2</th>
                  <th>R3</th>
                  <th>R4</th>
                  <th>R5</th>
                  <th>R6</th>
                </tr>
              </thead>
              <tbody>
                <tr
                  v-for="ps in filteredPlayers"
                  :key="ps.player.id"
                  class="clickable-row"
                  @click="selectedPlayerId = ps.player.id"
                >
                  <td class="num bold">{{ ps.rank }}</td>
                  <td class="left">
                    <div class="tbl-player">
                      <span class="tbl-id">#{{ ps.player.id }}</span>
                      <span class="tbl-name">{{ formatEventPlayerName(ps.player, eventLocale, 'full', showNameParens) }}</span>
                      <span v-if="ps.player.isPro" class="pro-mini">{{ tr('proBadge') }}</span>
                    </div>
                  </td>
                  <td>
                    <span
                      class="team-badge-sm"
                      :style="{
                        color: EVENT_TEAM_MAP[ps.player.teamId].color,
                        backgroundColor: EVENT_TEAM_MAP[ps.player.teamId].bgTint,
                      }"
                    >
                      {{ ps.player.teamId }}
                    </span>
                  </td>
                  <td class="num bold" :class="ps.totalPoints > 0 ? 'pos' : ps.totalPoints < 0 ? 'neg' : ''">
                    {{ formatSignedPoint(ps.totalPoints) }}
                  </td>
                  <td class="num">
                    {{
                      formatDualMetric(
                        ps.gamesPlayed,
                        ps.trackedGames,
                        ps.gamesPlayed > 0 && ps.trackedGames !== ps.gamesPlayed,
                        0,
                        false
                      )
                    }}
                  </td>
                  <td class="num">{{ ps.gamesPlayed > 0 ? ps.avgRank.toFixed(3) : '-' }}</td>
                  <td class="num dim">{{ ps.rankCounts.join('-') }}</td>
                  <td class="num">{{ ps.bestScore !== null ? ps.bestScore.toLocaleString() : '-' }}</td>
                  <td class="num">{{ ps.gamesPlayed > 0 ? `${ps.topRate}%` : '-' }}</td>
                  <td v-for="r in ps.rounds" :key="r.key" class="num round-cell">
                    <span
                      v-if="r.played && r.finalPoint !== undefined"
                      :class="r.finalPoint > 0 ? 'pos' : r.finalPoint < 0 ? 'neg' : ''"
                    >
                      {{ formatSignedPoint(r.finalPoint) }}
                    </span>
                    <span v-else class="dim">-</span>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>
      </section>

      <!-- ============================ TAB 2: DETAILED STATS ============================ -->
      <section v-else-if="activeTab === 'stats'" class="tab-section">
        <div class="notice-card">
          {{ tr('detailedNotice') }}
        </div>

        <div class="card-panel">
          <div class="panel-head-row">
            <div>
              <h3 class="panel-title">{{ tr('detailedStatsTitle') }}</h3>
              <span class="dual-legend">{{ tr('dualMetricLegend') }}</span>
            </div>
            <div class="filter-bar">
              <input
                type="text"
                v-model="searchQuery"
                :placeholder="tr('searchPlayerPlaceholder')"
                class="search-input"
              />
              <div class="chip-group">
                <button
                  v-for="tf in (['ALL', 'A', 'B', 'C', 'D'] as const)"
                  :key="tf"
                  type="button"
                  class="filter-chip"
                  :class="{ active: teamFilter === tf }"
                  @click="teamFilter = tf"
                >
                  {{ tf === 'ALL' ? tr('filterAll') : `Team ${tf}` }}
                </button>
              </div>
              <div class="chip-group">
                <button
                  type="button"
                  class="filter-chip"
                  :class="{ active: roleFilter === 'ALL' }"
                  @click="roleFilter = 'ALL'"
                >
                  {{ tr('filterAll') }}
                </button>
                <button
                  type="button"
                  class="filter-chip"
                  :class="{ active: roleFilter === 'PRO' }"
                  @click="roleFilter = 'PRO'"
                >
                  {{ tr('filterPros') }}
                </button>
                <button
                  type="button"
                  class="filter-chip"
                  :class="{ active: roleFilter === 'PLAYER' }"
                  @click="roleFilter = 'PLAYER'"
                >
                  {{ tr('filterPlayers') }}
                </button>
              </div>
            </div>
          </div>

          <div class="table-scroll">
            <table class="data-table detailed-stats-table">
              <thead>
                <tr>
                  <th class="left sticky-col">{{ tr('player') }}</th>
                  <th>{{ tr('team') }}</th>
                  <th class="sortable" :class="{ 'is-sorted': statsSortKey === 'trackedGames' }" @click="toggleStatsSort('trackedGames')">{{ tr('statGames') }}{{ statsSortIndicator('trackedGames') }}</th>
                  <th class="sortable" :class="{ 'is-sorted': statsSortKey === 'totalPoints' }" @click="toggleStatsSort('totalPoints')">{{ tr('statTotalPt') }}{{ statsSortIndicator('totalPoints') }}</th>
                  <th class="sortable" :class="{ 'is-sorted': statsSortKey === 'winRate' }" @click="toggleStatsSort('winRate')">{{ tr('statWinRate') }}{{ statsSortIndicator('winRate') }}</th>
                  <th class="sortable" :class="{ 'is-sorted': statsSortKey === 'dealInRate' }" @click="toggleStatsSort('dealInRate')">{{ tr('statDealInRate') }}{{ statsSortIndicator('dealInRate') }}</th>
                  <th class="sortable" :class="{ 'is-sorted': statsSortKey === 'tsumoRate' }" @click="toggleStatsSort('tsumoRate')">{{ tr('statTsumoRate') }}{{ statsSortIndicator('tsumoRate') }}</th>
                  <th class="sortable" :class="{ 'is-sorted': statsSortKey === 'drawRate' }" @click="toggleStatsSort('drawRate')">{{ tr('statDrawRate') }}{{ statsSortIndicator('drawRate') }}</th>
                  <th class="sortable" :class="{ 'is-sorted': statsSortKey === 'drawTenpaiRate' }" @click="toggleStatsSort('drawTenpaiRate')">{{ tr('statDrawTenpaiRate') }}{{ statsSortIndicator('drawTenpaiRate') }}</th>
                  <th class="sortable" :class="{ 'is-sorted': statsSortKey === 'avgWinScore' }" @click="toggleStatsSort('avgWinScore')">{{ tr('statAvgWinScore') }}{{ statsSortIndicator('avgWinScore') }}</th>
                  <th class="sortable" :class="{ 'is-sorted': statsSortKey === 'avgDealInScore' }" @click="toggleStatsSort('avgDealInScore')">{{ tr('statAvgDealInScore') }}{{ statsSortIndicator('avgDealInScore') }}</th>
                  <th class="sortable" :class="{ 'is-sorted': statsSortKey === 'roundSuji' }" @click="toggleStatsSort('roundSuji')">{{ tr('statRoundSuji') }}{{ statsSortIndicator('roundSuji') }}</th>
                  <th class="sortable" :class="{ 'is-sorted': statsSortKey === 'riichiRate' }" @click="toggleStatsSort('riichiRate')">{{ tr('statRiichiRate') }}{{ statsSortIndicator('riichiRate') }}</th>
                  <th class="sortable" :class="{ 'is-sorted': statsSortKey === 'riichiWinRate' }" @click="toggleStatsSort('riichiWinRate')">{{ tr('statRiichiWinRate') }}{{ statsSortIndicator('riichiWinRate') }}</th>
                  <th class="sortable" :class="{ 'is-sorted': statsSortKey === 'riichiDealInRate' }" @click="toggleStatsSort('riichiDealInRate')">{{ tr('statRiichiDealInRate') }}{{ statsSortIndicator('riichiDealInRate') }}</th>
                  <th class="sortable" :class="{ 'is-sorted': statsSortKey === 'riichiDrawRate' }" @click="toggleStatsSort('riichiDrawRate')">{{ tr('statRiichiDrawRate') }}{{ statsSortIndicator('riichiDrawRate') }}</th>
                  <th class="sortable" :class="{ 'is-sorted': statsSortKey === 'riichiSuji' }" @click="toggleStatsSort('riichiSuji')">{{ tr('statRiichiSuji') }}{{ statsSortIndicator('riichiSuji') }}</th>
                  <th class="sortable" :class="{ 'is-sorted': statsSortKey === 'riichiIncome' }" @click="toggleStatsSort('riichiIncome')">{{ tr('statRiichiIncome') }}{{ statsSortIndicator('riichiIncome') }}</th>
                  <th class="sortable" :class="{ 'is-sorted': statsSortKey === 'riichiExpense' }" @click="toggleStatsSort('riichiExpense')">{{ tr('statRiichiExpense') }}{{ statsSortIndicator('riichiExpense') }}</th>
                  <th class="sortable" :class="{ 'is-sorted': statsSortKey === 'firstRiichiRate' }" @click="toggleStatsSort('firstRiichiRate')">{{ tr('statFirstRiichiRate') }}{{ statsSortIndicator('firstRiichiRate') }}</th>
                  <th class="sortable" :class="{ 'is-sorted': statsSortKey === 'chaseRiichiRate' }" @click="toggleStatsSort('chaseRiichiRate')">{{ tr('statChaseRiichiRate') }}{{ statsSortIndicator('chaseRiichiRate') }}</th>
                  <th class="sortable" :class="{ 'is-sorted': statsSortKey === 'chaseRiichiWinRate' }" @click="toggleStatsSort('chaseRiichiWinRate')">{{ tr('statChaseRiichiWinRate') }}{{ statsSortIndicator('chaseRiichiWinRate') }}</th>
                  <th class="sortable" :class="{ 'is-sorted': statsSortKey === 'chasedRiichiRate' }" @click="toggleStatsSort('chasedRiichiRate')">{{ tr('statChasedRiichiRate') }}{{ statsSortIndicator('chasedRiichiRate') }}</th>
                  <th class="sortable" :class="{ 'is-sorted': statsSortKey === 'oyaKaburiRate' }" @click="toggleStatsSort('oyaKaburiRate')">{{ tr('statOyaKaburiRate') }}{{ statsSortIndicator('oyaKaburiRate') }}</th>
                  <th class="sortable" :class="{ 'is-sorted': statsSortKey === 'oyaKaburiAvg' }" @click="toggleStatsSort('oyaKaburiAvg')">{{ tr('statOyaKaburiAvg') }}{{ statsSortIndicator('oyaKaburiAvg') }}</th>
                  <th class="sortable" :class="{ 'is-sorted': statsSortKey === 'dealInRiichiRate' }" @click="toggleStatsSort('dealInRiichiRate')">{{ tr('statDealInRiichiRate') }}{{ statsSortIndicator('dealInRiichiRate') }}</th>
                  <th class="sortable" :class="{ 'is-sorted': statsSortKey === 'yakitoriRate' }" @click="toggleStatsSort('yakitoriRate')">{{ tr('statYakitoriRate') }}{{ statsSortIndicator('yakitoriRate') }}</th>
                  <th class="sortable" :class="{ 'is-sorted': statsSortKey === 'winEfficiency' }" @click="toggleStatsSort('winEfficiency')">{{ tr('statWinEfficiency') }}{{ statsSortIndicator('winEfficiency') }}</th>
                  <th class="sortable" :class="{ 'is-sorted': statsSortKey === 'dealInLoss' }" @click="toggleStatsSort('dealInLoss')">{{ tr('statDealInLoss') }}{{ statsSortIndicator('dealInLoss') }}</th>
                  <th class="sortable" :class="{ 'is-sorted': statsSortKey === 'netWinEfficiency' }" @click="toggleStatsSort('netWinEfficiency')">{{ tr('statNetWinEfficiency') }}{{ statsSortIndicator('netWinEfficiency') }}</th>
                  <th class="sortable" :class="{ 'is-sorted': statsSortKey === 'avgPoint' }" @click="toggleStatsSort('avgPoint')">{{ tr('statAvgPt') }}{{ statsSortIndicator('avgPoint') }}</th>
                  <th class="sortable" :class="{ 'is-sorted': statsSortKey === 'avgRank' }" @click="toggleStatsSort('avgRank')">{{ tr('statAvgRank') }}{{ statsSortIndicator('avgRank') }}</th>
                  <th class="sortable" :class="{ 'is-sorted': statsSortKey === 'topRate' }" @click="toggleStatsSort('topRate')">{{ tr('topRate') }}{{ statsSortIndicator('topRate') }}</th>
                  <th class="sortable" :class="{ 'is-sorted': statsSortKey === 'top2Rate' }" @click="toggleStatsSort('top2Rate')">{{ tr('statTop2Rate') }}{{ statsSortIndicator('top2Rate') }}</th>
                  <th class="sortable" :class="{ 'is-sorted': statsSortKey === 'lastAvoidRate' }" @click="toggleStatsSort('lastAvoidRate')">{{ tr('lastAvoidRate') }}{{ statsSortIndicator('lastAvoidRate') }}</th>
                  <th class="sortable" :class="{ 'is-sorted': statsSortKey === 'bestScore' }" @click="toggleStatsSort('bestScore')">{{ tr('bestScore') }}{{ statsSortIndicator('bestScore') }}</th>
                  <th class="sortable" :class="{ 'is-sorted': statsSortKey === 'tobiRate' }" @click="toggleStatsSort('tobiRate')">{{ tr('statTobiRate') }}{{ statsSortIndicator('tobiRate') }}</th>
                  <th class="sortable" :class="{ 'is-sorted': statsSortKey === 'trackedRounds' }" @click="toggleStatsSort('trackedRounds')">{{ tr('statTrackedRounds') }}{{ statsSortIndicator('trackedRounds') }}</th>
                </tr>
              </thead>
              <tbody>
                <tr
                  v-for="ps in filteredDetailedPlayers"
                  :key="ps.player.id"
                  class="clickable-row"
                  @click="selectedPlayerId = ps.player.id"
                >
                  <td class="left sticky-col">
                    <div class="tbl-player">
                      <span class="tbl-id">#{{ ps.player.id }}</span>
                      <span class="tbl-name">{{ formatEventPlayerName(ps.player, eventLocale, 'full', showNameParens) }}</span>
                      <span v-if="ps.player.isPro" class="pro-mini">{{ tr('proBadge') }}</span>
                    </div>
                  </td>
                  <td>
                    <span
                      class="team-badge-sm"
                      :style="{
                        color: EVENT_TEAM_MAP[ps.player.teamId].color,
                        backgroundColor: EVENT_TEAM_MAP[ps.player.teamId].bgTint,
                      }"
                    >
                      {{ ps.player.teamId }}
                    </span>
                  </td>
                  <td class="num bold">
                    {{
                      formatDualMetric(
                        ps.gamesPlayed,
                        ps.detailed.trackedGames,
                        ps.gamesPlayed > 0 && ps.detailed.trackedGames !== ps.gamesPlayed,
                        0,
                        false
                      )
                    }}
                  </td>
                  <td class="num bold" :class="ps.totalPoints > 0 ? 'pos' : ps.totalPoints < 0 ? 'neg' : ''">
                    {{
                      formatDualMetric(
                        ps.totalPoints,
                        ps.detailed.trackedTotalPoints,
                        ps.gamesPlayed > 0 && ps.detailed.trackedGames !== ps.gamesPlayed,
                        1,
                        true
                      )
                    }}
                  </td>
                  <td class="num bold">{{ fmtPct(ps.detailed.winRate) }}</td>
                  <td class="num neg">{{ fmtPct(ps.detailed.dealInRate) }}</td>
                  <td class="num">{{ fmtPct(ps.detailed.tsumoRate) }}</td>
                  <td class="num">{{ fmtPct(ps.detailed.drawRate) }}</td>
                  <td class="num">{{ fmtPct(ps.detailed.drawTenpaiRate) }}</td>
                  <td class="num pos">{{ ps.detailed.avgWinScore !== null ? ps.detailed.avgWinScore.toLocaleString() : '-' }}</td>
                  <td class="num neg">{{ ps.detailed.avgDealInScore !== null ? ps.detailed.avgDealInScore.toLocaleString() : '-' }}</td>
                  <td
                    class="num"
                    :class="(ps.detailed.roundSuji ?? 0) > 0 ? 'pos' : (ps.detailed.roundSuji ?? 0) < 0 ? 'neg' : ''"
                  >
                    {{ fmtSignedInt(ps.detailed.roundSuji) }}
                  </td>
                  <td class="num">{{ fmtPct(ps.detailed.riichiRate) }}</td>
                  <td class="num pos">{{ fmtPct(ps.detailed.riichiWinRate) }}</td>
                  <td class="num neg">{{ fmtPct(ps.detailed.riichiDealInRate) }}</td>
                  <td class="num">{{ fmtPct(ps.detailed.riichiDrawRate) }}</td>
                  <td
                    class="num"
                    :class="(ps.detailed.riichiSuji ?? 0) > 0 ? 'pos' : (ps.detailed.riichiSuji ?? 0) < 0 ? 'neg' : ''"
                  >
                    {{ fmtSignedInt(ps.detailed.riichiSuji) }}
                  </td>
                  <td class="num pos">{{ ps.detailed.riichiIncome !== null ? ps.detailed.riichiIncome.toLocaleString() : '-' }}</td>
                  <td class="num neg">{{ ps.detailed.riichiExpense !== null ? ps.detailed.riichiExpense.toLocaleString() : '-' }}</td>
                  <td class="num pos">{{ fmtPct(ps.detailed.firstRiichiRate) }}</td>
                  <td class="num">{{ fmtPct(ps.detailed.chaseRiichiRate) }}</td>
                  <td class="num pos">{{ fmtPct(ps.detailed.chaseRiichiWinRate) }}</td>
                  <td class="num neg">{{ fmtPct(ps.detailed.chasedRiichiRate) }}</td>
                  <td class="num neg">{{ fmtPct(ps.detailed.oyaKaburiRate) }}</td>
                  <td class="num neg">{{ ps.detailed.oyaKaburiAvg !== null ? ps.detailed.oyaKaburiAvg.toLocaleString() : '-' }}</td>
                  <td class="num">{{ fmtPct(ps.detailed.dealInRiichiRate) }}</td>
                  <td class="num neg">{{ fmtPct(ps.detailed.yakitoriRate) }}</td>
                  <td class="num pos">{{ ps.detailed.winEfficiency !== null ? `+${ps.detailed.winEfficiency.toLocaleString()}` : '-' }}</td>
                  <td class="num neg">{{ ps.detailed.dealInLoss !== null ? `-${ps.detailed.dealInLoss.toLocaleString()}` : '-' }}</td>
                  <td
                    class="num"
                    :class="(ps.detailed.netWinEfficiency ?? 0) > 0 ? 'pos' : (ps.detailed.netWinEfficiency ?? 0) < 0 ? 'neg' : ''"
                  >
                    {{ fmtSignedInt(ps.detailed.netWinEfficiency) }}
                  </td>
                  <td class="num" :class="ps.avgPoint > 0 ? 'pos' : ps.avgPoint < 0 ? 'neg' : ''">
                    {{
                      ps.gamesPlayed > 0
                        ? formatDualMetric(
                            ps.avgPoint,
                            ps.detailed.trackedAvgPoint,
                            ps.detailed.trackedGames > 0 && ps.detailed.trackedGames !== ps.gamesPlayed,
                            1,
                            true
                          )
                        : '-'
                    }}
                  </td>
                  <td class="num">
                    {{
                      ps.gamesPlayed > 0
                        ? formatDualMetric(
                            ps.avgRank,
                            ps.detailed.trackedAvgRank,
                            ps.detailed.trackedGames > 0 && ps.detailed.trackedGames !== ps.gamesPlayed,
                            3,
                            false
                          )
                        : '-'
                    }}
                  </td>
                  <td class="num">{{ ps.gamesPlayed > 0 ? `${ps.topRate.toFixed(1)}%` : '-' }}</td>
                  <td class="num">
                    {{
                      ps.gamesPlayed > 0
                        ? `${formatDualMetric(
                            ps.top2Rate,
                            ps.detailed.trackedTop2Rate,
                            ps.detailed.trackedGames > 0 && ps.detailed.trackedGames !== ps.gamesPlayed,
                            1,
                            false
                          )}%`
                        : '-'
                    }}
                  </td>
                  <td class="num">{{ ps.gamesPlayed > 0 ? `${ps.lastAvoidRate.toFixed(1)}%` : '-' }}</td>
                  <td class="num">{{ ps.bestScore !== null ? ps.bestScore.toLocaleString() : '-' }}</td>
                  <td class="num neg">{{ ps.gamesPlayed > 0 ? `${ps.tobiRate.toFixed(2)}%` : '-' }}</td>
                  <td class="num">{{ ps.detailed.trackedRounds || '-' }}</td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>
      </section>

      <!-- ============================ TAB 2-2: GAME LOGS (ROUND MOVEMENTS) ============================ -->
      <section v-else-if="activeTab === 'gamelogs'" class="tab-section">
        <EventGameLogsTab
          :results="state.results"
          :live-games="emptyLiveGames"
          :standings="standings"
          :mvp-report="mvpReport"
          :config="state.config"
          :is-dark="isDark"
          :event-locale="eventLocale"
          :show-name-parens="showNameParens"
          :focus-match-key="focusGameLogKey"
          @select-player="selectedPlayerId = $event"
          @clear-focus-match="focusGameLogKey = null"
        />
      </section>

      <!-- ============================ TAB 2-3: MVP CANDIDATES ============================ -->
      <section v-else-if="activeTab === 'mvp'" class="tab-section">
        <EventMvpTab
          :mvp-report="mvpReport"
          :event-locale="eventLocale"
          :show-name-parens="showNameParens"
          @open-game-log="openGameLogInTab"
          @select-player="selectedPlayerId = $event"
        />
      </section>

      <!-- ============================ TAB 3: SCHEDULE & RECORD ============================ -->
      <section v-else-if="activeTab === 'schedule'" class="tab-section">
        <div class="schedule-controls">
          <div class="round-pills">
            <button
              v-for="r in [1, 2, 3, 4, 5, 6]"
              :key="r"
              type="button"
              class="round-pill"
              :class="{ active: selectedRound === r && scheduleViewMode === 'cards' }"
              @click="selectedRound = r; scheduleViewMode = 'cards'"
            >
              <span>{{ tr('roundShort', { n: r }) }}</span>
              <span class="rp-count">{{ standings.roundCompletedCounts[r - 1] }}/7</span>
            </button>
          </div>

          <div class="schedule-right-tools">
            <select v-model="highlightPlayerId" class="find-player-select" :aria-label="tr('findMyTable')">
              <option value="">🔍 {{ tr('findMyTable') }} — {{ tr('allPlayersOption') }}</option>
              <option v-for="p in EVENT_PLAYERS" :key="p.id" :value="p.id">
                #{{ p.id }} {{ formatEventPlayerName(p, eventLocale, 'full', showNameParens) }} (Team {{ p.teamId }}{{ p.isPro ? ' · PRO' : '' }})
              </option>
            </select>

            <div class="view-toggle">
              <button
                type="button"
                :class="{ active: scheduleViewMode === 'cards' }"
                @click="scheduleViewMode = 'cards'"
              >
                {{ tr('viewRoundCards') }}
              </button>
              <button
                type="button"
                :class="{ active: scheduleViewMode === 'matrix' }"
                @click="scheduleViewMode = 'matrix'"
              >
                {{ tr('viewFullMatrix') }}
              </button>
            </div>
          </div>
        </div>

        <!-- Round Cards View -->
        <div v-if="scheduleViewMode === 'cards'" class="tables-grid">
          <div
            v-for="slot in currentRoundMatches"
            :key="slot.key"
            class="table-card"
            :class="{
              done: Boolean(state.results[slot.key]),
              highlighted: highlightPlayerId !== '' && slot.playerIds.includes(Number(highlightPlayerId)),
              'is-jpc': slot.isJpC,
            }"
          >
            <div class="table-card-head">
              <div class="tch-left">
                <span class="table-num">{{ tr('tableLabel', { n: slot.table }) }}</span>
                <span v-if="slot.isJpC" class="hw-badge jpc">{{ tr('jpCBadge') }}</span>
                <span v-else class="hw-badge scorer">{{ tr('scorerTableBadge') }}</span>
              </div>
              <div class="tch-right">
                <span v-if="state.results[slot.key]" class="status-pill done">
                  ✓ {{ state.results[slot.key].source === 'scorer' ? tr('sourceScorer') : tr('sourceManual') }}
                </span>
              </div>
            </div>

            <div class="table-players-list">
              <div
                v-for="pid in slot.playerIds"
                :key="pid"
                class="tp-row"
                :class="{ me: highlightPlayerId !== '' && Number(highlightPlayerId) === pid }"
                @click="selectedPlayerId = pid"
              >
                <div class="tp-left">
                  <span
                    class="team-badge-sm"
                    :style="{
                      color: EVENT_TEAM_MAP[EVENT_PLAYER_MAP[pid].teamId].color,
                      backgroundColor: EVENT_TEAM_MAP[EVENT_PLAYER_MAP[pid].teamId].bgTint,
                    }"
                  >
                    {{ EVENT_PLAYER_MAP[pid].teamId }}
                  </span>
                  <span class="tp-id">#{{ pid }}</span>
                  <span class="tp-name">{{ formatEventPlayerName(EVENT_PLAYER_MAP[pid], eventLocale, 'full', showNameParens) }}</span>
                  <span v-if="EVENT_PLAYER_MAP[pid].isPro" class="pro-mini">{{ tr('proBadge') }}</span>
                </div>

                <div v-if="standings.calculatedMatches[slot.key]" class="tp-score">
                  <template
                    v-for="ce in [standings.calculatedMatches[slot.key].entries.find((e) => e.playerId === pid)]"
                    :key="pid"
                  >
                    <template v-if="ce">
                      <span class="tp-rank">#{{ ce.rank }}</span>
                      <span
                        class="tp-raw"
                        :title="ce.riichiBonus > 0 ? `${ce.rawScore.toLocaleString()} + ${ce.riichiBonus.toLocaleString()}` : ''"
                      >
                        {{ ce.finalScore.toLocaleString() }}
                      </span>
                      <strong class="tp-pt" :class="ce.finalPoint > 0 ? 'pos' : ce.finalPoint < 0 ? 'neg' : ''">
                        {{ formatSignedPoint(ce.finalPoint) }}
                      </strong>
                    </template>
                  </template>
                </div>
              </div>
            </div>

            <div v-if="state.results[slot.key]?.rounds" class="table-card-actions">
              <button
                type="button"
                class="act-btn log-btn"
                @click="matchLogKey = slot.key"
              >
                📈 {{ tr('viewRoundLog') }}
              </button>
            </div>
          </div>
        </div>

        <!-- 6-Round Full Matrix View -->
        <div v-else class="card-panel">
          <div class="table-scroll">
            <table class="matrix-table">
              <thead>
                <tr>
                  <th>Table</th>
                  <th v-for="r in [1, 2, 3, 4, 5, 6]" :key="r">{{ tr('roundLabel', { n: r }) }}</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="t in [1, 2, 3, 4, 5, 6, 7]" :key="t">
                  <td class="matrix-table-col">
                    <strong>{{ tr('tableLabel', { n: t }) }}</strong>
                    <span v-if="t === 4" class="jpc-inline">JP-C</span>
                  </td>
                  <td
                    v-for="r in [1, 2, 3, 4, 5, 6]"
                    :key="`${r}-${t}`"
                    class="matrix-cell"
                    :class="{
                      done: Boolean(state.results[getMatchKey(r, t)]),
                      highlighted:
                        highlightPlayerId !== '' &&
                        EVENT_MATCH_MAP[getMatchKey(r, t)].playerIds.includes(Number(highlightPlayerId)),
                    }"
                    @click="selectedRound = r; scheduleViewMode = 'cards'"
                  >
                    <div
                      v-for="pid in EVENT_MATCH_MAP[getMatchKey(r, t)].playerIds"
                      :key="pid"
                      class="mc-player"
                      :class="{
                        bold: EVENT_PLAYER_MAP[pid].isPro,
                        me: highlightPlayerId !== '' && Number(highlightPlayerId) === pid,
                      }"
                    >
                      <span class="mc-id">{{ pid }}</span>
                      <span>{{ formatEventPlayerName(EVENT_PLAYER_MAP[pid], eventLocale, 'compact') }}</span>
                      <span
                        class="mc-team"
                        :style="{ color: EVENT_TEAM_MAP[EVENT_PLAYER_MAP[pid].teamId].color }"
                      >
                        ({{ EVENT_PLAYER_MAP[pid].teamId }})
                      </span>
                    </div>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>
      </section>

      <!-- ============================ TAB 4: ROSTERS ============================ -->
      <section v-else-if="activeTab === 'rosters'" class="tab-section">
        <div class="rosters-grid">
          <div
            v-for="ts in standings.teams"
            :key="ts.team.id"
            class="roster-card"
            :style="{ borderTopColor: ts.team.color }"
          >
            <div class="rc-head">
              <h3 :style="{ color: ts.team.color }">{{ ts.team.name }}</h3>
              <strong :class="ts.totalPoints > 0 ? 'pos' : ts.totalPoints < 0 ? 'neg' : ''">
                {{ formatSignedPoint(ts.totalPoints) }} pt
              </strong>
            </div>

            <div class="rc-group-title">{{ tr('rostersProHeader') }}</div>
            <div class="rc-list">
              <div
                v-for="m in ts.members.filter((x) => x.player.isPro)"
                :key="m.player.id"
                class="rc-member pro-row"
                @click="selectedPlayerId = m.player.id"
              >
                <div class="rc-m-left">
                  <span class="tbl-id">#{{ m.player.id }}</span>
                  <strong>{{ formatEventPlayerName(m.player, eventLocale, 'full', showNameParens) }}</strong>
                  <span class="pro-mini">{{ tr('proBadge') }}</span>
                </div>
                <div class="rc-m-right">
                  <span class="dim">{{ m.gamesPlayed }}/6</span>
                  <strong :class="m.totalPoints > 0 ? 'pos' : m.totalPoints < 0 ? 'neg' : ''">
                    {{ formatSignedPoint(m.totalPoints) }}
                  </strong>
                </div>
              </div>
            </div>

            <div class="rc-group-title">{{ tr('rostersPlayersHeader') }}</div>
            <div class="rc-list">
              <div
                v-for="m in ts.members.filter((x) => !x.player.isPro)"
                :key="m.player.id"
                class="rc-member"
                @click="selectedPlayerId = m.player.id"
              >
                <div class="rc-m-left">
                  <span class="tbl-id">#{{ m.player.id }}</span>
                  <span>{{ formatEventPlayerName(m.player, eventLocale, 'full', showNameParens) }}</span>
                </div>
                <div class="rc-m-right">
                  <span class="dim">{{ m.gamesPlayed }}/6</span>
                  <strong :class="m.totalPoints > 0 ? 'pos' : m.totalPoints < 0 ? 'neg' : ''">
                    {{ formatSignedPoint(m.totalPoints) }}
                  </strong>
                </div>
              </div>
            </div>
          </div>
        </div>
      </section>

      <!-- ============================ TAB 5: RULES ============================ -->
      <section v-else class="tab-section">
        <div class="card-panel rules-panel">
          <h2 class="panel-title">{{ tr('rulesHeader') }}</h2>
          <div class="rules-grid">
            <div class="rule-item">
              <span>{{ tr('rulesStarting') }}</span>
              <strong>{{ state.config.startingScore.toLocaleString() }}</strong>
            </div>
            <div class="rule-item">
              <span>{{ tr('rulesReturn') }}</span>
              <strong>{{ state.config.returnScore.toLocaleString() }}</strong>
            </div>
            <div class="rule-item">
              <span>{{ tr('rulesOka') }}</span>
              <strong>{{ formatOka }}</strong>
            </div>
            <div class="rule-item">
              <span>{{ tr('rulesUma') }}</span>
              <strong>
                {{ state.config.uma.map((u) => (u > 0 ? `+${u}` : `${u}`)).join(' / ') }}
              </strong>
            </div>
            <div class="rule-item">
              <span>{{ tr('rulesTieBreak') }}</span>
              <strong>
                {{ state.config.tieBreak === 'split' ? tr('rulesTieSplit') : tr('rulesTieSeat') }}
              </strong>
            </div>
            <div class="rule-item">
              <span>{{ tr('rulesKiriage') }}</span>
              <strong>{{ state.config.roundMangan ? 'ON' : 'OFF' }}</strong>
            </div>
            <div class="rule-item">
              <span>{{ tr('rulesTobi') }}</span>
              <strong>{{ state.config.tobi ? 'ON' : 'OFF' }}</strong>
            </div>
            <div class="rule-item">
              <span>{{ tr('rulesRiichiPayout') }}</span>
              <strong>
                {{ state.config.riichiPayout ? tr('rulesRiichiFirst') : tr('rulesRiichiNone') }}
              </strong>
            </div>
            <div class="rule-item">
              <span>{{ tr('rulesChombo') }}</span>
              <strong>-{{ state.config.chomboPenalty }} pt</strong>
            </div>
            <div class="rule-item">
              <span>{{ tr('rulesAllLast') }}</span>
              <strong>{{ tr('rulesAllLastVal') }}</strong>
            </div>
          </div>

          <div class="rule-note-box">
            <h4>{{ tr('rulesExampleTitle') }}</h4>
            <p>{{ tr('rulesExampleBody') }}</p>
          </div>

          <div class="rule-note-box hybrid">
            <h4>{{ tr('rulesHybridTitle') }}</h4>
            <p>{{ tr('rulesHybridBody') }}</p>
          </div>
        </div>
      </section>
    </main>

    <!-- Modals -->
    <EventPlayerModal
      v-if="selectedPlayerStanding"
      :standing="selectedPlayerStanding"
      :all-players="standings.players"
      :event-locale="eventLocale"
      :show-name-parentheses="showNameParens"
      :tr="tr"
      @close="selectedPlayerId = null"
      @open-match-log="(key) => (matchLogKey = key)"
      @select-player="(id) => (selectedPlayerId = id)"
    />

    <EventMatchDetailModal
      v-if="activeMatchLogResult"
      :result="activeMatchLogResult"
      :config="state.config"
      :is-dark="isDark"
      :event-locale="eventLocale"
      :tr="tr"
      @close="matchLogKey = null"
    />
  </div>
</template>

<style scoped>
.knu-event-page {
  min-height: 100vh;
  background: var(--bg-color);
  color: var(--text-color);
  font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', 'Noto Sans KR', 'Noto Sans JP', sans-serif;
  padding-bottom: 48px;
}

.hdr-timer-pill {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  min-width: 132px;
  padding: 2px 9px;
  border-radius: 999px;
  font-family: ui-monospace, 'SFMono-Regular', Menlo, Consolas, 'Noto Sans KR', monospace;
  font-size: 12px;
  font-weight: 800;
  font-variant-numeric: tabular-nums;
  background: rgba(16, 185, 129, 0.14);
  border: 1px solid rgba(16, 185, 129, 0.45);
  color: #16a34a;
}
.hdr-timer-pill small {
  font-size: 10.5px;
  opacity: 0.85;
}
.hdr-timer-pill.sev-warn {
  background: rgba(245, 158, 11, 0.16);
  border-color: rgba(245, 158, 11, 0.5);
  color: #d97706;
}
.hdr-timer-pill.sev-critical,
.hdr-timer-pill.sev-expired {
  background: rgba(239, 68, 68, 0.16);
  border-color: rgba(239, 68, 68, 0.55);
  color: #ef4444;
}
.sb-groups {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.sb-group {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  flex-wrap: wrap;
}
.sb-group-lbl {
  font-size: 11px;
  font-weight: 900;
  color: #f59e0b;
  min-width: 78px;
  padding-top: 6px;
  text-transform: uppercase;
  letter-spacing: 0.03em;
}
.sb-btn.qa-btn {
  border-color: rgba(16, 185, 129, 0.55);
  background: rgba(16, 185, 129, 0.16);
  color: #10b981;
}
.qa-report-box {
  margin-top: 10px;
  padding: 10px 12px;
  border-radius: 10px;
  background: rgba(15, 23, 42, 0.72);
  border: 1px solid rgba(148, 163, 184, 0.3);
  color: #f1f5f9;
}
.qa-report-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: 8px;
  font-size: 12.5px;
}
.qa-close-btn {
  border: none;
  background: transparent;
  color: #94a3b8;
  cursor: pointer;
  font-size: 14px;
}
.qa-checks-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(260px, 1fr));
  gap: 6px;
}
.qa-check-item {
  display: flex;
  gap: 6px;
  align-items: flex-start;
  padding: 6px 8px;
  border-radius: 7px;
  font-size: 11.5px;
  background: rgba(30, 41, 59, 0.7);
  border: 1px solid rgba(16, 185, 129, 0.35);
}
.qa-check-item.fail {
  border-color: rgba(239, 68, 68, 0.6);
  background: rgba(127, 29, 29, 0.35);
}
.qac-name { font-weight: 800; color: #f8fafc; }
.qac-detail { font-size: 10.5px; color: #cbd5e1; margin-top: 1px; }
.ev-toast {
  position: fixed;
  bottom: 24px;
  left: 50%;
  transform: translateX(-50%);
  background: #0f172a;
  color: #f8fafc;
  padding: 10px 18px;
  border-radius: 999px;
  font-size: 13px;
  font-weight: 700;
  box-shadow: 0 10px 30px rgba(0, 0, 0, 0.35);
  z-index: 2000;
}
.ev-toast-fade-enter-active,
.ev-toast-fade-leave-active {
  transition: opacity 0.2s ease, transform 0.2s ease;
}
.ev-toast-fade-enter-from,
.ev-toast-fade-leave-to {
  opacity: 0;
  transform: translate(-50%, 8px);
}

/* Sandbox Banner */
.sandbox-banner {
  background: linear-gradient(135deg, rgba(245, 158, 11, 0.18), rgba(217, 119, 6, 0.1));
  border-bottom: 2px solid rgba(245, 158, 11, 0.55);
  padding: 12px 16px;
}
.sb-top {
  max-width: 1220px;
  margin: 0 auto;
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}
.sb-title-wrap {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 13.5px;
}
.sb-pill {
  background: #d97706;
  color: #fff;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 800;
}
.sb-desc {
  max-width: 1220px;
  margin: 4px auto 8px;
  font-size: 12px;
  color: var(--text-dimmed);
}
.sb-actions {
  max-width: 1220px;
  margin: 0 auto;
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.sb-btn,
.sb-btn-live {
  padding: 6px 11px;
  border-radius: 7px;
  font-size: 12px;
  font-weight: 700;
  cursor: pointer;
  border: 1px solid rgba(217, 119, 6, 0.45);
  background: var(--card-bg-color);
  color: var(--text-color);
}
.sb-btn.accent {
  background: #2563eb;
  color: #fff;
  border-color: #2563eb;
}
.sb-btn.danger {
  border-color: rgba(239, 68, 68, 0.45);
  color: #ef4444;
}
.sb-btn-live {
  background: #0f172a;
  color: #fff;
  border-color: #334155;
}

/* Header */
.ev-header {
  background: var(--card-bg-color);
  border-bottom: 1px solid var(--border-color);
  padding: 16px 16px 14px;
}
.ev-header-inner {
  max-width: 1220px;
  margin: 0 auto;
  display: flex;
  justify-content: space-between;
  align-items: center;
  flex-wrap: wrap;
  gap: 12px;
}
.ev-title-row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.ev-title {
  margin: 0;
  font-size: 20px;
  font-weight: 900;
  letter-spacing: -0.02em;
}
.header-sb-tag {
  font-size: 11px;
  font-weight: 800;
  padding: 2px 7px;
  border-radius: 6px;
  background: rgba(245, 158, 11, 0.18);
  color: #d97706;
}
.ev-meta-row {
  margin-top: 5px;
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 10px;
  font-size: 12.5px;
  color: var(--text-dimmed);
}
.progress-chip {
  padding: 2px 9px;
  border-radius: 999px;
  background: var(--bg-card);
  border: 1px solid var(--border-color);
  color: var(--text-color);
  font-size: 12px;
}
.sub-split {
  color: var(--text-dimmed);
  margin-left: 3px;
}
.archive-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 2px 9px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 800;
  color: #2563eb;
  background: rgba(37, 99, 235, 0.12);
  border: 1px solid rgba(37, 99, 235, 0.35);
}
.live-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: #16a34a;
  animation: livePulse 2s ease-in-out infinite;
}
.live-dot.syncing {
  background: #3b82f6;
}
.live-ts {
  font-weight: 600;
  color: var(--text-dimmed);
  font-variant-numeric: tabular-nums;
}
@keyframes livePulse {
  0%, 100% { opacity: 1; transform: scale(1); }
  50% { opacity: 0.4; transform: scale(0.85); }
}

.ev-header-actions {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}
.lang-switch {
  display: inline-flex;
  border: 1px solid var(--border-color);
  border-radius: 8px;
  overflow: hidden;
  background: var(--bg-card);
}
.lang-btn {
  padding: 6px 9px;
  font-size: 12px;
  font-weight: 800;
  border: none;
  background: transparent;
  color: var(--text-dimmed);
  cursor: pointer;
}
.lang-btn.active {
  background: #2563eb;
  color: #fff;
}
.hdr-btn {
  padding: 6px 10px;
  border-radius: 8px;
  border: 1px solid var(--border-color);
  background: var(--bg-card);
  color: var(--text-color);
  font-size: 12px;
  font-weight: 700;
  cursor: pointer;
  white-space: nowrap;
}
.hdr-btn.resume-btn {
  background: #16a34a;
  color: #fff;
  border-color: #16a34a;
}
.hdr-btn.monitor-btn {
  background: rgba(239, 68, 68, 0.14);
  color: #ef4444;
  border-color: rgba(239, 68, 68, 0.45);
}
.hdr-btn.staff-btn.active {
  background: rgba(37, 99, 235, 0.16);
  border-color: rgba(37, 99, 235, 0.5);
  color: #3b82f6;
}

/* Tabs */
.ev-tabs {
  background: var(--card-bg-color);
  border-bottom: 1px solid var(--border-color);
  position: sticky;
  top: 0;
  z-index: 30;
}
.ev-tabs-inner {
  max-width: 1220px;
  margin: 0 auto;
  display: flex;
  gap: 4px;
  padding: 8px 16px;
  overflow-x: auto;
}
.ev-tabs-inner button {
  padding: 8px 14px;
  border-radius: 9px;
  border: none;
  background: transparent;
  color: var(--text-dimmed);
  font-size: 13.5px;
  font-weight: 800;
  cursor: pointer;
  white-space: nowrap;
}
.ev-tabs-inner button.active {
  background: #2563eb;
  color: #fff;
}

/* Main */
.ev-main {
  max-width: 1220px;
  margin: 0 auto;
  padding: 18px 16px;
}
.tab-section {
  display: flex;
  flex-direction: column;
  gap: 16px;
}
.ev-error-banner {
  padding: 10px 14px;
  border-radius: 10px;
  background: rgba(239, 68, 68, 0.12);
  border: 1px solid rgba(239, 68, 68, 0.45);
  color: #ef4444;
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: 14px;
  font-size: 13px;
  font-weight: 700;
}

.section-header h2 {
  margin: 0;
  font-size: 16px;
  font-weight: 800;
}

/* Team Cards */
.team-cards-grid {
  display: grid;
  grid-template-columns: repeat(4, 1fr);
  gap: 12px;
}
.team-card {
  background: var(--card-bg-color);
  border: 1px solid var(--border-color);
  border-top: 4px solid #3b82f6;
  border-radius: 12px;
  padding: 14px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.tc-top {
  display: flex;
  justify-content: space-between;
  align-items: center;
}
.tc-rank-name {
  display: flex;
  align-items: center;
  gap: 6px;
}
.tc-rank {
  font-size: 12px;
  font-weight: 900;
  padding: 2px 7px;
  border-radius: 999px;
  background: var(--bg-card);
}
.tc-rank.tr-1 { background: rgba(245, 158, 11, 0.2); color: #d97706; }
.tc-name { font-size: 16px; font-weight: 900; }
.tc-games { font-size: 11.5px; color: var(--text-dimmed); font-weight: 700; }
.tc-points {
  font-size: 28px;
  font-weight: 900;
  font-variant-numeric: tabular-nums;
  line-height: 1.1;
}
.tc-points small { font-size: 13px; font-weight: 700; color: var(--text-dimmed); }
.tc-sub-metrics,
.tc-ranks-bar,
.tc-contrib {
  display: flex;
  justify-content: space-between;
  font-size: 11.5px;
  color: var(--text-dimmed);
}
.tc-ranks-bar {
  padding-top: 6px;
  border-top: 1px dashed var(--border-color);
}

/* Card Panel */
.card-panel {
  background: var(--card-bg-color);
  border: 1px solid var(--border-color);
  border-radius: 12px;
  padding: 16px;
}
.panel-title {
  margin: 0 0 12px;
  font-size: 15.5px;
  font-weight: 800;
}
.panel-head-row {
  display: flex;
  justify-content: space-between;
  align-items: center;
  flex-wrap: wrap;
  gap: 10px;
  margin-bottom: 12px;
}
.panel-head-row .panel-title { margin: 0; }
.dual-legend { font-size: 11.5px; color: var(--text-dimmed); }

.team-chart-wrap {
  height: 240px;
  width: 100%;
}

.filter-bar {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
}
.search-input {
  width: 190px !important;
  padding: 6px 10px !important;
  font-size: 12.5px !important;
  border-radius: 8px !important;
  border: 1px solid var(--input-border-color) !important;
  background: var(--input-bg-color) !important;
  color: var(--text-color) !important;
  text-align: left !important;
}
.chip-group {
  display: inline-flex;
  gap: 3px;
}
.filter-chip {
  padding: 5px 9px;
  font-size: 11.5px;
  font-weight: 700;
  border-radius: 7px;
  border: 1px solid var(--border-color);
  background: var(--bg-card);
  color: var(--text-dimmed);
  cursor: pointer;
}
.filter-chip.active {
  background: #2563eb;
  color: #fff;
  border-color: #2563eb;
}

.table-scroll {
  overflow-x: auto;
}
.data-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 12.5px;
}
.data-table th {
  padding: 9px 8px;
  border-bottom: 2px solid var(--border-color);
  color: var(--text-dimmed);
  font-weight: 800;
  white-space: nowrap;
  text-align: center;
}
.data-table th.left,
.data-table td.left {
  text-align: left;
}
.data-table th.sortable {
  cursor: pointer;
  user-select: none;
}
.data-table th.sortable:hover,
.data-table th.sortable.is-sorted {
  color: var(--text-color);
}
.data-table th.sortable.is-sorted {
  color: #3b82f6;
}
.detailed-stats-table th.sticky-col,
.detailed-stats-table td.sticky-col {
  position: sticky;
  left: 0;
  z-index: 2;
  background: var(--bg-card);
  box-shadow: 2px 0 6px rgba(0, 0, 0, 0.08);
}
.detailed-stats-table thead th.sticky-col {
  z-index: 3;
}
.detailed-stats-table tbody tr.clickable-row:hover td.sticky-col {
  background: var(--bg-hover-color);
}
.data-table td {
  padding: 9px 8px;
  border-bottom: 1px solid var(--border-color);
  text-align: center;
  white-space: nowrap;
}
.clickable-row {
  cursor: pointer;
}
.clickable-row:hover {
  background: var(--bg-hover-color);
}
.tbl-player {
  display: flex;
  align-items: center;
  gap: 6px;
}
.tbl-id { font-size: 11px; color: var(--text-dimmed); font-weight: 700; }
.tbl-name { font-weight: 700; }
.pro-mini {
  font-size: 9.5px;
  font-weight: 800;
  padding: 1px 5px;
  border-radius: 4px;
  background: rgba(245, 158, 11, 0.18);
  color: #d97706;
}
.team-badge-sm {
  display: inline-block;
  font-size: 11px;
  font-weight: 800;
  padding: 2px 7px;
  border-radius: 5px;
}
.num { font-variant-numeric: tabular-nums; }
.bold { font-weight: 800; }
.dim { color: var(--text-dimmed); }
.pos { color: var(--color-positive); }
.neg { color: var(--color-negative); }

.notice-card {
  padding: 11px 14px;
  border-radius: 10px;
  background: rgba(59, 130, 246, 0.09);
  border: 1px solid rgba(59, 130, 246, 0.3);
  font-size: 12.5px;
  line-height: 1.5;
  color: var(--text-color);
}

/* Schedule Tab */
.schedule-controls {
  display: flex;
  justify-content: space-between;
  align-items: center;
  flex-wrap: wrap;
  gap: 10px;
}
.round-pills {
  display: flex;
  gap: 6px;
  flex-wrap: wrap;
}
.round-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 7px 12px;
  border-radius: 9px;
  border: 1px solid var(--border-color);
  background: var(--card-bg-color);
  color: var(--text-color);
  font-size: 13px;
  font-weight: 800;
  cursor: pointer;
}
.round-pill.active {
  background: #2563eb;
  color: #fff;
  border-color: #2563eb;
}
.rp-count { font-size: 11px; opacity: 0.8; }

.schedule-right-tools {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
}
.find-player-select {
  padding: 7px 10px;
  border-radius: 8px;
  border: 1px solid var(--input-border-color);
  background: var(--card-bg-color);
  color: var(--text-color);
  font-size: 12.5px;
  font-weight: 600;
}
.view-toggle {
  display: inline-flex;
  border: 1px solid var(--border-color);
  border-radius: 8px;
  overflow: hidden;
}
.view-toggle button {
  padding: 6px 10px;
  font-size: 12px;
  font-weight: 700;
  border: none;
  background: var(--card-bg-color);
  color: var(--text-dimmed);
  cursor: pointer;
}
.view-toggle button.active {
  background: #2563eb;
  color: #fff;
}
.btn-lock-round {
  padding: 6px 11px;
  border-radius: 8px;
  border: 1px solid var(--border-color);
  background: var(--card-bg-color);
  color: var(--text-color);
  font-size: 12px;
  font-weight: 700;
  cursor: pointer;
}
.btn-lock-round.locked {
  border-color: rgba(239, 68, 68, 0.5);
  color: #ef4444;
}

.tables-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(340px, 1fr));
  gap: 12px;
}
.table-card {
  background: var(--card-bg-color);
  border: 1px solid var(--border-color);
  border-radius: 12px;
  padding: 14px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.table-card.done {
  border-color: rgba(16, 185, 129, 0.45);
}
.table-card.is-jpc {
  border-left: 4px solid #a855f7;
}
.table-card.highlighted {
  box-shadow: 0 0 0 2px #f59e0b;
}
.table-card-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
}
.tch-left { display: flex; align-items: center; gap: 6px; }
.table-num { font-size: 15px; font-weight: 900; }
.hw-badge {
  font-size: 10.5px;
  font-weight: 800;
  padding: 2px 7px;
  border-radius: 999px;
}
.hw-badge.jpc {
  background: rgba(168, 85, 247, 0.16);
  color: #a855f7;
  border: 1px solid rgba(168, 85, 247, 0.4);
}
.hw-badge.scorer {
  background: rgba(59, 130, 246, 0.12);
  color: #3b82f6;
}
.status-pill {
  font-size: 11px;
  font-weight: 800;
  padding: 2px 8px;
  border-radius: 999px;
}
.status-pill.done { background: rgba(16, 185, 129, 0.16); color: #10b981; }
.status-pill.live-now { background: rgba(239, 68, 68, 0.16); color: #ef4444; border: 1px solid rgba(239, 68, 68, 0.45); }
.status-pill.pending { background: var(--bg-card); color: var(--text-dimmed); }
.status-pill.locked { background: rgba(239, 68, 68, 0.15); color: #ef4444; }
.tp-wind-mini { font-size: 11px; font-weight: 800; color: var(--color-east); }
.tp-live-score { font-size: 13px; color: var(--text-color); }
.act-btn.continue-btn { background: #16a34a; color: #fff; flex: 1 1 100%; }

.table-players-list {
  display: flex;
  flex-direction: column;
  gap: 5px;
}
.tp-row {
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 6px 8px;
  border-radius: 8px;
  background: var(--bg-card);
  cursor: pointer;
}
.tp-row.me {
  background: rgba(245, 158, 11, 0.16);
  outline: 1px solid rgba(245, 158, 11, 0.55);
}
.tp-left { display: flex; align-items: center; gap: 6px; min-width: 0; }
.tp-id { font-size: 11px; color: var(--text-dimmed); font-weight: 700; }
.tp-name { font-size: 13px; font-weight: 700; }
.tp-score { display: flex; align-items: center; gap: 7px; font-size: 12px; font-variant-numeric: tabular-nums; }
.tp-rank { font-weight: 800; color: var(--text-dimmed); }
.tp-raw { color: var(--text-dimmed); }
.tp-pt { font-size: 13px; }

.table-card-actions {
  display: flex;
  gap: 6px;
  flex-wrap: wrap;
  padding-top: 4px;
}
.act-btn {
  flex: 1;
  padding: 8px 10px;
  border-radius: 8px;
  font-size: 12px;
  font-weight: 800;
  cursor: pointer;
  border: 1px solid transparent;
  white-space: nowrap;
}
.act-btn.primary { background: #2563eb; color: #fff; }
.act-btn.primary.jpc-primary { background: #9333ea; }
.act-btn.secondary { background: var(--bg-card); color: var(--text-color); border-color: var(--border-color); }
.act-btn.log-btn { flex: 0 0 auto; background: rgba(16, 185, 129, 0.14); color: #10b981; border-color: rgba(16, 185, 129, 0.35); }
.act-btn:disabled { opacity: 0.4; cursor: not-allowed; }

/* Matrix */
.matrix-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 11.5px;
}
.matrix-table th, .matrix-table td {
  border: 1px solid var(--border-color);
  padding: 7px 6px;
  vertical-align: top;
}
.matrix-table th { background: var(--bg-card); text-align: center; font-weight: 800; }
.matrix-table-col { white-space: nowrap; text-align: center; background: var(--bg-card); }
.jpc-inline {
  display: block;
  margin-top: 3px;
  font-size: 10px;
  color: #a855f7;
  font-weight: 800;
}
.matrix-cell { cursor: pointer; min-width: 155px; }
.matrix-cell.done { background: rgba(16, 185, 129, 0.06); }
.matrix-cell.highlighted { background: rgba(245, 158, 11, 0.14); }
.mc-player { display: flex; gap: 4px; line-height: 1.45; white-space: nowrap; }
.mc-player.me { font-weight: 900; color: #d97706; }
.mc-id { color: var(--text-dimmed); width: 16px; display: inline-block; }

/* Rosters */
.rosters-grid {
  display: grid;
  grid-template-columns: repeat(2, 1fr);
  gap: 14px;
}
.roster-card {
  background: var(--card-bg-color);
  border: 1px solid var(--border-color);
  border-top: 4px solid #3b82f6;
  border-radius: 12px;
  padding: 16px;
}
.rc-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: 10px;
}
.rc-head h3 { margin: 0; font-size: 17px; font-weight: 900; }
.rc-group-title {
  font-size: 11.5px;
  font-weight: 800;
  color: var(--text-dimmed);
  margin: 10px 0 6px;
  text-transform: uppercase;
}
.rc-list { display: flex; flex-direction: column; gap: 5px; }
.rc-member {
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 7px 10px;
  border-radius: 8px;
  background: var(--bg-card);
  font-size: 13px;
  cursor: pointer;
}
.rc-member.pro-row {
  border: 1px solid rgba(245, 158, 11, 0.35);
}
.rc-m-left, .rc-m-right { display: flex; align-items: center; gap: 7px; }

/* Rules */
.rules-grid {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: 10px;
  margin-bottom: 16px;
}
.rule-item {
  background: var(--bg-card);
  border: 1px solid var(--border-color);
  border-radius: 10px;
  padding: 12px;
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.rule-item span { font-size: 12px; color: var(--text-dimmed); }
.rule-item strong { font-size: 14px; }
.rule-note-box {
  padding: 13px 15px;
  border-radius: 10px;
  background: var(--bg-card);
  border: 1px solid var(--border-color);
  margin-top: 10px;
}
.rule-note-box.hybrid {
  border-color: rgba(168, 85, 247, 0.4);
  background: rgba(168, 85, 247, 0.07);
}
.rule-note-box h4 { margin: 0 0 5px; font-size: 13.5px; }
.rule-note-box p { margin: 0; font-size: 12.5px; line-height: 1.55; color: var(--text-dimmed); }

@media (max-width: 980px) {
  .team-cards-grid { grid-template-columns: repeat(2, 1fr); }
  .rules-grid { grid-template-columns: repeat(2, 1fr); }
}
@media (max-width: 680px) {
  .team-cards-grid { grid-template-columns: 1fr; }
  .rosters-grid { grid-template-columns: 1fr; }
  .rules-grid { grid-template-columns: 1fr; }
  .tables-grid { grid-template-columns: 1fr; }
  .ev-title { font-size: 17px; }
}
</style>
