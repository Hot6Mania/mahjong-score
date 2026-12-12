<script setup lang="ts">
import { ref, computed, watch, onMounted } from "vue"
import {
  fetchSessionGamesFromSheets,
  fetchDeleteBackupLogsFromSheet,
  getSpreadsheetMetadataCached,
  compareSessionDesc,
  ensureValidGoogleAccessToken,
  DELETE_BACKUP_LOG_SHEET_TITLE,
  type SheetSessionGameSummary,
} from "@/utils/googleSheets"
import {
  loadAutoGameBackups,
  deleteAutoGameBackup,
  loadPermanentGamesHistory,
  loadSheetDeleteSnapshots,
  deleteSheetDeleteSnapshot,
  getGameIdFromTimestamp,
  type AutoGameBackupEntry,
  type SheetDeleteSnapshot,
} from "@/utils/localGameBackup"

const props = defineProps<{
  googleInfo?: {
    syncMode: string;
    isLoggedIn: boolean;
    spreadsheetId: string;
    todayMembers?: string[];
  };
  initialTab?: string;
  currentSessionSheetName?: string;
  googleSessions?: string[];
  todayGamesHistory?: any[];
  backupRefreshNonce?: number;
  showConfirm?: (message: string) => Promise<boolean>;
}>()

type Emits = {
  (e: 'show-modal', type: string, status?: string): void
  (e: 'add-backup-game-to-current', game: any): void
  (e: 'restore-auto-backup-to-board', backup: AutoGameBackupEntry): void
  (e: 'delete-game-from-sheets', payload: {
    gameId: string;
    sessionTitle: string;
    removeFromLocalHistory?: boolean;
    keepInLocalAsExcluded?: boolean;
    gameSnapshot?: any;
  }): void
  (e: 'restore-sheet-delete-snapshot', snapshot: SheetDeleteSnapshot): void
  (e: 'restore-session-backup', backup: any): void
  (e: 'manual-backup-session'): void
}
const emit = defineEmits<Emits>()

const resolveTabFromProp = (tab?: string): 'games' | 'sheet_games' | 'migration' => {
  if (tab === 'sheet_games') return 'sheet_games'
  if (tab === 'migration') return 'migration'
  return 'games'
}

const activeArchiveTab = ref<'games' | 'sheet_games' | 'migration'>(resolveTabFromProp(props.initialTab))
const localSubFilter = ref<'all' | 'auto_unrecorded' | 'recorded'>('all')

const autoBackups = ref<AutoGameBackupEntry[]>([])
const backupHistory = ref<any[]>([])
const migrationBackups = ref<any[]>([])

// 시트 대국 관리 탭 상태
const sheetSubView = ref<'list' | 'undo'>('list')
const sheetSessionOptions = ref<string[]>([])
const selectedSheetSession = ref<string>(props.currentSessionSheetName || "")
const sheetGames = ref<SheetSessionGameSummary[]>([])
const isLoadingSheetGames = ref(false)
const sheetGamesError = ref("")
const alsoRemoveFromLocalUma = ref(true)

// 삭제 백업 & 되돌리기(Undo) 스냅샷 상태 (로컬 + 구글 시트 숨김 백업 로그 병합)
const sheetDeleteSnapshots = ref<SheetDeleteSnapshot[]>([])
const isLoadingDeleteSnapshots = ref(false)

const pendingOrErrorUndoCount = computed(() =>
  sheetDeleteSnapshots.value.filter((s) => s.status === 'partial_error' || s.status === 'pending').length
)

const loadSheetDeleteSnapshotsMerged = async () => {
  const localList = loadSheetDeleteSnapshots()
  const mergedMap = new Map<string, SheetDeleteSnapshot>()
  localList.forEach((item) => mergedMap.set(item.snapshotId, item))

  if (isGoogleReady.value && props.googleInfo?.spreadsheetId) {
    isLoadingDeleteSnapshots.value = true
    try {
      await ensureValidGoogleAccessToken()
      const remoteList = await fetchDeleteBackupLogsFromSheet(props.googleInfo.spreadsheetId, 20)
      remoteList.forEach((rItem) => {
        const existing = mergedMap.get(rItem.snapshotId)
        if (!existing) {
          mergedMap.set(rItem.snapshotId, rItem)
        } else if (rItem.status === 'restored' && existing.status !== 'restored') {
          mergedMap.set(rItem.snapshotId, { ...existing, status: 'restored', restoredAt: rItem.restoredAt, sheetBackupLogged: true })
        } else {
          mergedMap.set(rItem.snapshotId, { ...existing, sheetBackupLogged: true })
        }
      })
    } catch (e) {
      console.warn("시트 삭제 백업 로그 원격 로드 실패 (로컬 스냅샷만 표시):", e)
    } finally {
      isLoadingDeleteSnapshots.value = false
    }
  }

  sheetDeleteSnapshots.value = Array.from(mergedMap.values()).sort(
    (a, b) => new Date(b.deletedAt).getTime() - new Date(a.deletedAt).getTime()
  )
}

const handleRestoreSheetSnapshot = async (snap: SheetDeleteSnapshot) => {
  const ok = await confirmAction(
    `[삭제된 대국 시트 원상 복구 (Undo)]\n\n` +
    `회차: ${snap.sessionTitle || '(미지정)'}\n` +
    `대국 ID: ${snap.gameId}\n` +
    `백업 행 수: 전체 ${snap.globalRows.length}행 · 회차 데이터 ${snap.sessionDataRows.length}행 · raw ${snap.rawSummaryRows.length}건\n\n` +
    `이미 존재하는 시트는 중복 생성하지 않고 누락된 시트만 정확히 복원한 뒤 통계·레이팅·KML을 자동 재정렬합니다.\n` +
    `원상 복구를 진행하시겠습니까?`
  )
  if (!ok) return
  emit('restore-sheet-delete-snapshot', snap)
}

const handleDownloadSnapshotJson = (snap: SheetDeleteSnapshot) => {
  try {
    const blob = new Blob([JSON.stringify(snap, null, 2)], { type: 'application/json;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `mahjong-sheet-backup-${snap.sessionTitle || 'session'}-${snap.gameId}.json`.replace(/[/\\:*?"<>|]/g, '_')
    document.body.appendChild(a)
    a.click()
    document.body.removeChild(a)
    URL.revokeObjectURL(url)
  } catch (e) {
    console.error('JSON 다운로드 실패:', e)
  }
}

const handleDeleteLocalSnapshot = async (snapshotId: string) => {
  const ok = await confirmAction(
    `이 스냅샷을 로컬 목록에서 제거하시겠습니까?\n(구글 시트 '${DELETE_BACKUP_LOG_SHEET_TITLE}'에 저장된 백업은 유지됩니다.)`
  )
  if (!ok) return
  deleteSheetDeleteSnapshot(snapshotId)
  await loadSheetDeleteSnapshotsMerged()
}

const confirmAction = async (msg: string): Promise<boolean> => {
  if (props.showConfirm) {
    return await props.showConfirm(msg)
  }
  return window.confirm(msg)
}

const loadBackup = () => {
  try {
    autoBackups.value = loadAutoGameBackups()
    backupHistory.value = [...loadPermanentGamesHistory()].reverse()
  } catch (e) {
    console.error("대국 백업 로드 실패:", e)
  }
}

const loadMigrationBackups = () => {
  try {
    const raw = localStorage.getItem("session_migration_backups") || "[]"
    migrationBackups.value = JSON.parse(raw)
  } catch (e) {
    console.error("마이그레이션 백업 로드 실패:", e)
  }
}

const unrecordedAutoCount = computed(() =>
  autoBackups.value.filter((item) => !item.isRecorded).length
)

const filteredAutoBackups = computed(() => {
  if (localSubFilter.value === 'recorded') return []
  if (localSubFilter.value === 'auto_unrecorded') {
    return autoBackups.value.filter((item) => !item.isRecorded)
  }
  return autoBackups.value
})

const filteredPermanentBackups = computed(() => {
  if (localSubFilter.value === 'auto_unrecorded') return []
  return backupHistory.value
})

const localUmaGameIdSet = computed(() => {
  const set = new Set<string>()
  ;(props.todayGamesHistory || []).forEach((g: any) => {
    const gid = getGameIdFromTimestamp(g?.timestamp)
    if (gid) set.add(gid)
  })
  return set
})

const permanentBackupGameIdSet = computed(() => {
  const set = new Set<string>()
  backupHistory.value.forEach((g: any) => {
    const gid = getGameIdFromTimestamp(g?.timestamp)
    if (gid) set.add(gid)
  })
  return set
})

const isGoogleReady = computed(() =>
  Boolean(props.googleInfo?.isLoggedIn && props.googleInfo?.spreadsheetId)
)

const loadSheetSessionOptions = async () => {
  const merged = new Set<string>()
  if (props.currentSessionSheetName) {
    merged.add(props.currentSessionSheetName.replace(/\s*\((?:raw|데이터|멤버|상세기록)\)/g, '').trim())
  }
  ;(props.googleSessions || []).forEach((s) => {
    if (s) merged.add(s)
  })

  if (merged.size <= 1 && isGoogleReady.value && props.googleInfo?.spreadsheetId) {
    try {
      await ensureValidGoogleAccessToken()
      const res = await getSpreadsheetMetadataCached(props.googleInfo.spreadsheetId)
      const titles: string[] = (res?.result?.sheets || []).map((s: any) => s.properties.title)
      titles.forEach((t) => {
        const clean = t.replace(/\s*\((?:raw|데이터|멤버|상세기록)\)/gi, '').trim()
        if (/^제\s*\d+\s*회(?:\s*\d{6,8})?$/i.test(clean)) {
          merged.add(clean)
        }
      })
    } catch (e) {
      console.warn("시트 회차 목록 조회 실패:", e)
    }
  }

  const sorted = Array.from(merged).sort(compareSessionDesc)
  sheetSessionOptions.value = sorted
  if (!selectedSheetSession.value || !sorted.includes(selectedSheetSession.value)) {
    selectedSheetSession.value =
      (props.currentSessionSheetName && sorted.includes(props.currentSessionSheetName))
        ? props.currentSessionSheetName
        : (sorted[0] || "")
  }
}

const loadSheetGamesList = async () => {
  if (!isGoogleReady.value || !props.googleInfo?.spreadsheetId) {
    sheetGames.value = []
    return
  }
  if (!selectedSheetSession.value) {
    await loadSheetSessionOptions()
  }
  if (!selectedSheetSession.value) {
    sheetGames.value = []
    return
  }

  isLoadingSheetGames.value = true
  sheetGamesError.value = ""
  try {
    await ensureValidGoogleAccessToken()
    const list = await fetchSessionGamesFromSheets(
      props.googleInfo.spreadsheetId,
      selectedSheetSession.value
    )
    sheetGames.value = list
  } catch (e: any) {
    console.error("시트 대국 목록 조회 실패:", e)
    sheetGamesError.value = e?.result?.error?.message || e?.message || "시트 대국 목록을 불러오지 못했습니다."
    sheetGames.value = []
  } finally {
    isLoadingSheetGames.value = false
  }
}

watch(() => props.initialTab, (val) => {
  activeArchiveTab.value = resolveTabFromProp(val)
})

watch(() => props.backupRefreshNonce, () => {
  loadBackup()
  if (activeArchiveTab.value === 'sheet_games' && isGoogleReady.value) {
    if (selectedSheetSession.value) loadSheetGamesList()
    loadSheetDeleteSnapshotsMerged()
  }
})

watch(activeArchiveTab, async (tab) => {
  if (tab === 'games') {
    loadBackup()
  } else if (tab === 'migration') {
    loadMigrationBackups()
  } else if (tab === 'sheet_games') {
    await loadSheetSessionOptions()
    await Promise.all([loadSheetGamesList(), loadSheetDeleteSnapshotsMerged()])
  }
})

onMounted(async () => {
  loadBackup()
  loadMigrationBackups()
  sheetDeleteSnapshots.value = loadSheetDeleteSnapshots()
  if (activeArchiveTab.value === 'sheet_games') {
    await loadSheetSessionOptions()
    await Promise.all([loadSheetGamesList(), loadSheetDeleteSnapshotsMerged()])
  }
})

const formatDate = (isoString: string) => {
  try {
    return new Date(isoString).toLocaleString('ko-KR', {
      year: 'numeric',
      month: 'long',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit'
    })
  } catch (e) {
    return isoString
  }
}

const getPlayerClass = (rank: number) => {
  if (rank === 1) return 'rank_first'
  if (rank === 4) return 'rank_fourth'
  return ''
}

const getAutoBackupReasonLabel = (reason?: string) => {
  switch (reason) {
    case 'before_reset': return '새 게임 전 자동저장'
    case 'result': return '결과창 자동저장'
    case 'round': return '국 종료 자동저장'
    case 'rollback': return '롤백 후 자동저장'
    case 'visibility': return '화면 이탈 자동저장'
    case 'periodic': return '주기 자동저장'
    default: return '자동 백업'
  }
}

const restoreGame = async (game: any) => {
  const ok = await confirmAction("이 대국 기록을 현재 세션(오늘 회차)의 맨 뒤에 추가하시겠습니까?")
  if (ok) {
    emit('add-backup-game-to-current', game)
  }
}

const handleRestoreToBoard = (backup: AutoGameBackupEntry) => {
  emit('restore-auto-backup-to-board', backup)
}

const handleDeleteAutoBackup = async (autoBackupId: string) => {
  const ok = await confirmAction("이 자동 백업 스냅샷을 로컬 저장소에서 삭제하시겠습니까?")
  if (!ok) return
  autoBackups.value = deleteAutoGameBackup(autoBackupId)
}

const deleteGame = async (gameToDelete: any) => {
  const ok = await confirmAction("이 대국을 영구 백업 보관소에서 삭제하시겠습니까?\n(로컬 저장소에서 지워집니다.)")
  if (!ok) return
  try {
    const list = loadPermanentGamesHistory()
    const targetId = getGameIdFromTimestamp(gameToDelete?.timestamp)
    const idx = list.findIndex((item: any) =>
      targetId
        ? getGameIdFromTimestamp(item?.timestamp) === targetId
        : item?.timestamp === gameToDelete?.timestamp
    )
    if (idx !== -1) {
      list.splice(idx, 1)
      localStorage.setItem("permanent_games_history", JSON.stringify(list))
      loadBackup()
    }
  } catch (e) {
    console.error("백업 삭제 실패:", e)
  }
}

const handleDeleteFromSheet = async (game: SheetSessionGameSummary, roundIdx: number) => {
  const sess = game.sessionTitle || selectedSheetSession.value
  const localNote = alsoRemoveFromLocalUma.value
    ? "- 현재 기기 총 우마 목록에서도 함께 제거 (단, 로컬 백업 보관소에는 안전 보존)"
    : "- 현재 기기 총 우마 목록은 건드리지 않음 (로컬 백업 보관소에도 안전 보존)"

  const ok = await confirmAction(
    `[구글 시트 대국 제거]\n\n` +
    `대상: ${sess} ${roundIdx + 1}회전\n` +
    `일시: ${game.displayTime}\n` +
    `대국 ID: ${game.gameId}\n\n` +
    `다음 시트 및 연동 데이터가 일괄 정리됩니다:\n` +
    `1. 전체 국별기록 (데이터)\n` +
    `2. ${sess} (데이터)\n` +
    `3. ${sess} (raw) [F:W 대국 요약만 안전 정리, 멤버 수식 유지]\n` +
    `4. 통계 국수 헤더 · 레이팅/이력 재계산 · KML 삭제 · 캐시 무효화\n` +
    `※ 삭제 직전 3개 시트 원본 행이 로컬 + 구글 시트('${DELETE_BACKUP_LOG_SHEET_TITLE}')에 2중 백업되어 언제든 1클릭 되돌리기(Undo)가 가능합니다.\n` +
    `${localNote}\n\n` +
    `정말로 시트에서 이 대국을 제거하시겠습니까?`
  )
  if (!ok) return

  emit('delete-game-from-sheets', {
    gameId: game.gameId,
    sessionTitle: sess,
    removeFromLocalHistory: alsoRemoveFromLocalUma.value,
    keepInLocalAsExcluded: !alsoRemoveFromLocalUma.value,
    gameSnapshot: game.reconstructedGame,
  })
}

const handleRestoreMigration = (backup: any) => {
  emit('restore-session-backup', backup)
}

const handleDeleteMigration = async (index: number) => {
  const ok = await confirmAction("이 마이그레이션 백업 기록을 로컬 목록에서 삭제하시겠습니까?\n(구글 시트에 생성된 백업 시트는 유지됩니다.)")
  if (ok) {
    migrationBackups.value.splice(index, 1)
    localStorage.setItem("session_migration_backups", JSON.stringify(migrationBackups.value))
  }
}

const handleManualBackup = () => {
  emit('manual-backup-session')
  setTimeout(loadMigrationBackups, 1200)
}
</script>

<template>
<div class="container_backup_archive">
  <h3 class="title">백업 & 복원 보관소</h3>

  <!-- 탭 전환기 -->
  <div class="archive_tabs">
    <button 
      class="archive_tab_btn" 
      :class="{ active: activeArchiveTab === 'games' }" 
      @click="activeArchiveTab = 'games'"
    >
      로컬 대국 백업
      <span v-if="unrecordedAutoCount > 0" class="tab_count_badge">{{ unrecordedAutoCount }}</span>
    </button>
    <button 
      class="archive_tab_btn" 
      :class="{ active: activeArchiveTab === 'sheet_games' }" 
      @click="activeArchiveTab = 'sheet_games'"
    >
      시트 대국 관리
    </button>
    <button 
      class="archive_tab_btn" 
      :class="{ active: activeArchiveTab === 'migration' }" 
      @click="activeArchiveTab = 'migration'"
    >
      시트 마이그레이션
    </button>
  </div>
  
  <!-- TAB 1: 로컬 대국 백업 (자동 백업 + 영구 백업 50판) -->
  <div v-if="activeArchiveTab === 'games'" class="archive_tab_content">
    <p class="description">
      기록/동기화를 누르지 않고 다음 대국으로 넘어가도 매 국·30초마다 로컬에 자동 백업됩니다.<br>
      원하는 대국을 <strong>[진행중 대국으로 복구]</strong>하거나 <strong>[현재 회차에 추가]</strong>할 수 있습니다.
    </p>

    <div class="sub_filter_bar">
      <button
        type="button"
        class="sub_filter_chip"
        :class="{ active: localSubFilter === 'all' }"
        @click="localSubFilter = 'all'"
      >
        전체 ({{ autoBackups.length + backupHistory.length }})
      </button>
      <button
        type="button"
        class="sub_filter_chip"
        :class="{ active: localSubFilter === 'auto_unrecorded' }"
        @click="localSubFilter = 'auto_unrecorded'"
      >
        미기록 자동백업 ({{ unrecordedAutoCount }})
      </button>
      <button
        type="button"
        class="sub_filter_chip"
        :class="{ active: localSubFilter === 'recorded' }"
        @click="localSubFilter = 'recorded'"
      >
        기록 보관 ({{ backupHistory.length }})
      </button>
    </div>

    <div class="backup_list">
      <!-- 자동 백업 카드 -->
      <div
        v-for="autoItem in filteredAutoBackups"
        :key="autoItem.autoBackupId"
        class="backup_card"
        :class="autoItem.isRecorded ? 'auto_recorded_card' : 'auto_unrecorded_card'"
      >
        <div class="card_header">
          <div class="card_header_left">
            <span class="card_date">{{ formatDate(autoItem.updatedAt || autoItem.timestamp) }}</span>
            <span class="card_sub_meta">{{ autoItem.lastRoundLabel }} ({{ autoItem.roundsCount }}국)</span>
          </div>
          <div class="card_tags">
            <span
              class="card_type"
              :class="autoItem.isRecorded ? 'recorded_tag' : 'unrecorded_tag'"
            >
              {{ autoItem.isRecorded ? '자동백업 · 기록됨' : (autoItem.isFinished ? '미기록 종료판' : '미기록 진행중') }}
            </span>
            <span class="card_type reason_tag">{{ getAutoBackupReasonLabel(autoItem.backupReason) }}</span>
          </div>
        </div>

        <div class="card_results">
          <div 
            v-for="r in [...autoItem.results].sort((a, b) => a.rank - b.rank)" 
            :key="r.name" 
            class="result_row"
            :class="getPlayerClass(r.rank)"
          >
            <span class="result_rank">{{ r.rank }}위</span>
            <span class="result_name">{{ r.name }}</span>
            <span class="result_score">{{ r.score.toLocaleString() }}점</span>
            <span class="result_uma" :class="{ positive: r.uma > 0, negative: r.uma < 0 }">
              {{ r.uma > 0 ? '+' : '' }}{{ r.uma }}
            </span>
          </div>
        </div>

        <div class="card_actions">
          <button
            type="button"
            class="btn_restore_board"
            @click="handleRestoreToBoard(autoItem)"
          >
            진행중 대국으로 복구
          </button>
          <button
            type="button"
            class="btn_restore"
            @click="restoreGame(autoItem)"
          >
            현재 회차에 추가
          </button>
          <button
            type="button"
            class="btn_delete"
            @click="handleDeleteAutoBackup(autoItem.autoBackupId)"
          >
            삭제
          </button>
        </div>
      </div>

      <!-- 영구 백업 보관소 (최근 50판) -->
      <div
        v-for="(game, idx) in filteredPermanentBackups"
        :key="game.timestamp || idx"
        class="backup_card"
        :class="{ sheet_deleted_backup_card: game.isSheetDeletedBackup }"
      >
        <div class="card_header">
          <span class="card_date">{{ formatDate(game.timestamp) }}</span>
          <div class="card_tags">
            <span v-if="game.isSheetDeletedBackup" class="card_type sheet_deleted_tag">
              시트 제거 보관
            </span>
            <span class="card_type" :class="{ manual_tag: game.isManual }">
              {{ game.isManual ? '수동 입력' : '일반 기록' }}
            </span>
          </div>
        </div>

        <div class="card_results">
          <div 
            v-for="r in [...game.results].sort((a, b) => a.rank - b.rank)" 
            :key="r.name" 
            class="result_row"
            :class="getPlayerClass(r.rank)"
          >
            <span class="result_rank">{{ r.rank }}위</span>
            <span class="result_name">{{ r.name }}</span>
            <span class="result_score">{{ r.score.toLocaleString() }}점</span>
            <span class="result_uma" :class="{ positive: r.uma > 0, negative: r.uma < 0 }">
              {{ r.uma > 0 ? '+' : '' }}{{ r.uma }}
            </span>
          </div>
        </div>

        <div class="card_actions">
          <button type="button" class="btn_restore" @click="restoreGame(game)">현재 회차에 추가</button>
          <button type="button" class="btn_delete" @click="deleteGame(game)">삭제</button>
        </div>
      </div>

      <div
        v-if="filteredAutoBackups.length === 0 && filteredPermanentBackups.length === 0"
        class="empty_message"
      >
        해당 조건의 백업 대국 기록이 없습니다.
      </div>
    </div>
  </div>

  <!-- TAB 2: 시트 대국 관리 (특정 대국 3시트 + 연관 데이터 안전 제거) -->
  <div v-else-if="activeArchiveTab === 'sheet_games'" class="archive_tab_content">
    <div v-if="!isGoogleReady" class="empty_message">
      구글 로그인 및 스프레드시트 연동 후 이용할 수 있습니다.<br>
      (메뉴 → <strong>동기화 설정</strong>에서 구글 로그인을 완료해 주세요.)
    </div>

    <template v-else>
      <div class="sub_filter_bar">
        <button
          type="button"
          class="sub_filter_chip"
          :class="{ active: sheetSubView === 'list' }"
          @click="sheetSubView = 'list'"
        >
          시트 대국 목록 ({{ sheetGames.length }})
        </button>
        <button
          type="button"
          class="sub_filter_chip"
          :class="{ active: sheetSubView === 'undo', warn_chip: pendingOrErrorUndoCount > 0 }"
          @click="sheetSubView = 'undo'; loadSheetDeleteSnapshotsMerged()"
        >
          삭제 백업 · 되돌리기(Undo) ({{ sheetDeleteSnapshots.length }})
        </button>
      </div>

      <!-- 서브뷰 A: 시트 대국 목록 & 제거 -->
      <template v-if="sheetSubView === 'list'">
        <p class="description">
          삭제 직전 원본 3개 시트 행이 로컬 및 구글 시트 숨김 탭(<strong>{{ DELETE_BACKUP_LOG_SHEET_TITLE }}</strong>)에 자동 2중 백업됩니다.<br>
          백업 저장 실패 또는 비정상 대량 매칭 감지 시 본 시트를 건드리지 않고 즉시 중단합니다.
        </p>

        <div class="sheet_controls_row">
          <select
            v-model="selectedSheetSession"
            class="sheet_session_select"
            @change="loadSheetGamesList"
          >
            <option v-for="sess in sheetSessionOptions" :key="sess" :value="sess">
              {{ sess }}
            </option>
            <option v-if="sheetSessionOptions.length === 0" value="">
              회차 없음
            </option>
          </select>
          <button
            type="button"
            class="btn_manual_backup"
            :disabled="isLoadingSheetGames"
            @click="loadSheetGamesList"
          >
            {{ isLoadingSheetGames ? '조회중...' : '새로고침' }}
          </button>
        </div>

        <label class="sheet_local_option">
          <input type="checkbox" v-model="alsoRemoveFromLocalUma" />
          <span>제거 시 현재 기기 <strong>총 우마</strong>에서도 함께 제거 (백업 보관소엔 항상 유지)</span>
        </label>

        <div v-if="sheetGamesError" class="sheet_error_box">
          {{ sheetGamesError }}
        </div>

        <div v-if="isLoadingSheetGames" class="empty_message">
          구글 시트에서 대국 목록을 불러오는 중...
        </div>

        <div v-else class="backup_list">
          <div
            v-for="(g, idx) in sheetGames"
            :key="g.gameId"
            class="backup_card sheet_game_card"
          >
            <div class="card_header">
              <div class="card_header_left">
                <span class="card_date">{{ idx + 1 }}회전 · {{ g.displayTime }}</span>
                <span class="card_sub_meta">ID: {{ g.gameId }}</span>
              </div>
              <div class="card_tags">
                <span class="card_type" :class="g.inRaw ? 'sheet_ok_tag' : 'sheet_warn_tag'">
                  {{ g.inRaw ? 'raw' : 'raw 누락' }}
                </span>
                <span
                  class="card_type"
                  :class="g.inSessionData ? 'sheet_ok_tag' : (g.isManual ? 'manual_tag' : 'sheet_warn_tag')"
                >
                  {{ g.inSessionData ? `데이터 ${g.roundRowCount}행` : (g.isManual ? '수동(raw)' : '데이터 누락') }}
                </span>
                <span
                  class="card_type"
                  :class="g.inGlobalData ? 'sheet_ok_tag' : (g.isManual ? 'reason_tag' : 'sheet_warn_tag')"
                >
                  {{ g.inGlobalData ? `전체 ${g.globalRowCount}행` : (g.isManual ? '전체 없음' : '전체 누락') }}
                </span>
              </div>
            </div>

            <div class="card_results">
              <div
                v-for="r in [...g.results].sort((a, b) => a.rank - b.rank)"
                :key="r.name"
                class="result_row"
                :class="getPlayerClass(r.rank)"
              >
                <span class="result_rank">{{ r.rank }}위</span>
                <span class="result_name">{{ r.name }}</span>
                <span class="result_score">{{ r.score.toLocaleString() }}점</span>
                <span class="result_uma" :class="{ positive: r.uma > 0, negative: r.uma < 0 }">
                  {{ r.uma > 0 ? '+' : '' }}{{ r.uma }}
                </span>
              </div>
            </div>

            <div class="card_actions card_actions_between">
              <div class="local_presence_tags">
                <span v-if="localUmaGameIdSet.has(g.gameId)" class="presence_pill is-uma">총 우마 있음</span>
                <span v-if="permanentBackupGameIdSet.has(g.gameId)" class="presence_pill is-backup">로컬 보관됨</span>
              </div>
              <button
                type="button"
                class="btn_sheet_delete"
                @click="handleDeleteFromSheet(g, idx)"
              >
                시트에서 제거
              </button>
            </div>
          </div>

          <div v-if="sheetGames.length === 0 && !sheetGamesError" class="empty_message">
            '{{ selectedSheetSession || '선택 회차' }}' 시트에 기록된 대국이 없습니다.
          </div>
        </div>
      </template>

      <!-- 서브뷰 B: 삭제 전 사전 백업 스냅샷 & 1클릭 시트 원상 복구 (Undo) -->
      <template v-else>
        <div class="migration_toolbar" style="margin-bottom: 8px;">
          <p class="description" style="margin-bottom: 0; flex: 1;">
            시트 삭제 직전 저장된 3개 시트 원본 스냅샷입니다. (로컬 + 구글 시트 <strong>{{ DELETE_BACKUP_LOG_SHEET_TITLE }}</strong> 통합 조회)<br>
            실수 삭제나 중간 네트워크 오류 시 <strong>[시트로 원상 복구]</strong>를 누르면 누락된 시트만 정확히 되돌립니다.
          </p>
          <button
            type="button"
            class="btn_manual_backup"
            :disabled="isLoadingDeleteSnapshots"
            @click="loadSheetDeleteSnapshotsMerged"
          >
            {{ isLoadingDeleteSnapshots ? '조회중...' : '새로고침' }}
          </button>
        </div>

        <div class="backup_list">
          <div
            v-for="snap in sheetDeleteSnapshots"
            :key="snap.snapshotId"
            class="backup_card"
            :class="snap.status === 'partial_error' ? 'undo_error_card' : (snap.status === 'restored' ? 'auto_recorded_card' : 'sheet_deleted_backup_card')"
          >
            <div class="card_header">
              <div class="card_header_left">
                <span class="card_date">{{ snap.sessionTitle || '회차 미상' }} · {{ formatDate(snap.deletedAt) }}</span>
                <span class="card_sub_meta">
                  ID: {{ snap.gameId }} · 전체 {{ snap.globalRows.length }}행 / 회차 {{ snap.sessionDataRows.length }}행 / raw {{ snap.rawSummaryRows.length }}건
                </span>
              </div>
              <div class="card_tags">
                <span
                  class="card_type"
                  :class="snap.status === 'partial_error' ? 'sheet_warn_tag' : (snap.status === 'restored' ? 'recorded_tag' : 'unrecorded_tag')"
                >
                  {{ snap.status === 'partial_error' ? '중간 오류 · 복구 권장' : (snap.status === 'restored' ? '복구 완료' : '삭제 백업됨') }}
                </span>
                <span v-if="snap.sheetBackupLogged" class="card_type sheet_ok_tag">시트 로그 보관</span>
              </div>
            </div>

            <div v-if="snap.errorMessage" class="sheet_error_box" style="margin-bottom: 0; font-size: 10.5px;">
              {{ snap.errorMessage }}
            </div>

            <div v-if="snap.resultsSummary && snap.resultsSummary.length > 0" class="card_results">
              <div
                v-for="r in [...snap.resultsSummary].sort((a, b) => a.rank - b.rank)"
                :key="r.name"
                class="result_row"
                :class="getPlayerClass(r.rank)"
              >
                <span class="result_rank">{{ r.rank }}위</span>
                <span class="result_name">{{ r.name }}</span>
                <span class="result_score">{{ r.score.toLocaleString() }}점</span>
                <span class="result_uma" :class="{ positive: r.uma > 0, negative: r.uma < 0 }">
                  {{ r.uma > 0 ? '+' : '' }}{{ r.uma }}
                </span>
              </div>
            </div>

            <div class="card_actions">
              <button
                type="button"
                class="btn_restore_board"
                @click="handleRestoreSheetSnapshot(snap)"
              >
                시트로 원상 복구 (Undo)
              </button>
              <button
                type="button"
                class="btn_json_export"
                @click="handleDownloadSnapshotJson(snap)"
              >
                JSON 백업
              </button>
              <button
                v-if="snap.source !== 'sheet_log'"
                type="button"
                class="btn_delete"
                @click="handleDeleteLocalSnapshot(snap.snapshotId)"
              >
                로컬 숨김
              </button>
            </div>
          </div>

          <div v-if="sheetDeleteSnapshots.length === 0 && !isLoadingDeleteSnapshots" class="empty_message">
            저장된 시트 삭제 백업 스냅샷이 없습니다.
          </div>
        </div>
      </template>
    </template>
  </div>

  <!-- TAB 3: 시트 마이그레이션 백업 & 복원 -->
  <div v-else class="archive_tab_content">
    <div class="migration_toolbar">
      <p class="description" style="margin-bottom: 0; flex: 1;">
        멤버 추가/삭제 시 자동 생성된 시트 백업 목록입니다.<br>
        실수 시 언제든지 원하는 시점으로 <strong>[이 시트 복원]</strong>할 수 있습니다.
      </p>
      <button 
        v-if="props.googleInfo?.isLoggedIn && props.googleInfo?.spreadsheetId" 
        class="btn_manual_backup" 
        @click="handleManualBackup"
        title="현재 세션 시트 수동 백업 생성"
      >
        현재 시트 수동 백업
      </button>
    </div>

    <div class="backup_list">
      <div v-for="(bak, idx) in migrationBackups" :key="bak.id || idx" class="backup_card migration_card">
        <div class="card_header">
          <span class="card_date">{{ bak.timeStr }}</span>
          <span class="card_type migration_tag">{{ bak.backupSheetTitle }}</span>
        </div>

        <div class="migration_body">
          <div class="migration_row">
            <span class="migration_label">멤버 변경:</span>
            <span class="migration_val">
              {{ bak.oldMembers.length }}명 ({{ bak.oldMembers.join(', ') }})
              ➔ {{ bak.newMembers.length }}명 ({{ bak.newMembers.join(', ') }})
            </span>
          </div>
          <div class="migration_row">
            <span class="migration_label">진행 대국:</span>
            <span class="migration_val">{{ bak.gamesCount }}전 완료 시점</span>
          </div>
        </div>

        <div class="card_actions">
          <button 
            v-if="props.googleInfo?.isLoggedIn" 
            class="btn_restore" 
            @click="handleRestoreMigration(bak)"
          >
            이 시트 복원
          </button>
          <button class="btn_delete" @click="handleDeleteMigration(idx)">삭제</button>
        </div>
      </div>

      <div v-if="migrationBackups.length === 0" class="empty_message">
        저장된 시트 마이그레이션 백업 이력이 없습니다.
      </div>
    </div>
  </div>

  <div class="footer_actions">
    <button class="btn_close" @click="emit('show-modal', 'total_uma')">닫기 (총 우마로)</button>
  </div>
</div>
</template>

<style scoped>
.container_backup_archive {
  width: 100%;
  max-width: 620px;
  display: flex;
  flex-direction: column;
  color: var(--text-color);
  font-family: inherit;
  box-sizing: border-box;
}

.title {
  font-size: 18px;
  margin-top: 0;
  margin-bottom: 10px;
  text-align: center;
  font-weight: bold;
}

.description {
  font-size: 11.5px;
  line-height: 1.5;
  color: var(--text-dimmed);
  margin-top: 0;
  margin-bottom: 10px;
  background: rgba(255, 255, 255, 0.02);
  padding: 8px 10px;
  border-radius: 6px;
  border: 1px solid var(--border-color);
}

.sub_filter_bar {
  display: flex;
  gap: 6px;
  margin-bottom: 10px;
  flex-wrap: wrap;
}

.sub_filter_chip {
  padding: 4px 10px;
  font-size: 11px;
  font-weight: bold;
  border-radius: 999px;
  border: 1px solid var(--border-color);
  background: transparent;
  color: var(--text-dimmed);
  cursor: pointer;
}

.sub_filter_chip.active {
  background: var(--color-toggle-on, #10b981);
  color: #fff;
  border-color: var(--color-toggle-on, #10b981);
}

.backup_list {
  display: flex;
  flex-direction: column;
  gap: 10px;
  max-height: 360px;
  overflow-y: auto;
  margin-bottom: 16px;
  padding-right: 4px;
}

.backup_card {
  background-color: var(--bg-card);
  border: 1px solid var(--border-color);
  border-radius: 8px;
  padding: 10px 12px;
  display: flex;
  flex-direction: column;
  gap: 8px;
  box-shadow: 0 2px 4px rgba(0,0,0,0.05);
}

.auto_unrecorded_card {
  border-left: 3px solid #f59e0b;
}

.auto_recorded_card {
  border-left: 3px solid #10b981;
}

.sheet_deleted_backup_card {
  border-left: 3px solid #8b5cf6;
}

.sheet_game_card {
  border-left: 3px solid #ef4444;
}

.card_header {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 8px;
  border-bottom: 1px dashed var(--border-color);
  padding-bottom: 6px;
  flex-wrap: wrap;
}

.card_header_left {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.card_date {
  font-size: 11.5px;
  font-weight: bold;
  color: var(--text-color);
}

.card_sub_meta {
  font-size: 10px;
  color: var(--text-dimmed);
}

.card_tags {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  justify-content: flex-end;
}

.card_type {
  font-size: 9.5px;
  font-weight: bold;
  padding: 2px 6px;
  border-radius: 4px;
  background-color: rgba(255,255,255,0.05);
  border: 1px solid var(--border-color);
  white-space: nowrap;
}

.manual_tag {
  background-color: rgba(255, 152, 0, 0.1) !important;
  color: #f59e0b;
  border-color: rgba(255, 152, 0, 0.3) !important;
}

.unrecorded_tag {
  background-color: rgba(245, 158, 11, 0.14) !important;
  color: #d97706;
  border-color: rgba(245, 158, 11, 0.4) !important;
}

.recorded_tag {
  background-color: rgba(16, 185, 129, 0.12) !important;
  color: #10b981;
  border-color: rgba(16, 185, 129, 0.35) !important;
}

.sheet_deleted_tag {
  background-color: rgba(139, 92, 246, 0.14) !important;
  color: #8b5cf6;
  border-color: rgba(139, 92, 246, 0.35) !important;
}

.reason_tag {
  color: var(--text-dimmed);
}

.sheet_ok_tag {
  background-color: rgba(16, 185, 129, 0.12) !important;
  color: #10b981;
  border-color: rgba(16, 185, 129, 0.35) !important;
}

.sheet_warn_tag {
  background-color: rgba(239, 68, 68, 0.12) !important;
  color: #ef4444;
  border-color: rgba(239, 68, 68, 0.35) !important;
}

.card_results {
  display: grid;
  grid-template-columns: repeat(2, 1fr);
  gap: 6px;
}

.result_row {
  display: flex;
  align-items: center;
  font-size: 11px;
  padding: 4px 6px;
  background-color: rgba(255,255,255,0.01);
  border-radius: 4px;
  border: 1px solid transparent;
}

.rank_first {
  background-color: rgba(239, 68, 68, 0.04);
  border-color: rgba(239, 68, 68, 0.1);
}

.rank_fourth {
  background-color: rgba(255, 255, 255, 0.02);
}

.result_rank {
  font-weight: bold;
  margin-right: 6px;
  min-width: 24px;
}

.result_name {
  flex: 1;
  font-weight: bold;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.result_score {
  margin-right: 8px;
  opacity: 0.8;
}

.result_uma {
  font-weight: bold;
  min-width: 32px;
  text-align: right;
}

.positive { color: var(--color-positive); }
.negative { color: var(--color-negative); }

.card_actions {
  display: flex;
  justify-content: flex-end;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  border-top: 1px dashed var(--border-color);
  padding-top: 6px;
}

.card_actions_between {
  justify-content: space-between;
}

.local_presence_tags {
  display: flex;
  gap: 4px;
  flex-wrap: wrap;
}

.presence_pill {
  font-size: 9.5px;
  font-weight: bold;
  padding: 2px 6px;
  border-radius: 999px;
}

.presence_pill.is-uma {
  background: rgba(59, 130, 246, 0.12);
  color: #3b82f6;
}

.presence_pill.is-backup {
  background: rgba(16, 185, 129, 0.12);
  color: #10b981;
}

.card_actions button {
  padding: 5px 10px;
  font-size: 10.5px;
  font-weight: bold;
  border-radius: 4px;
  border: none;
  cursor: pointer;
}

.btn_restore {
  background-color: var(--color-toggle-on, #10b981);
  color: #fff;
}

.btn_restore_board {
  background-color: #3b82f6;
  color: #fff;
}

.btn_sheet_delete {
  background-color: var(--color-negative, #dc2626);
  color: #fff;
}

.btn_json_export {
  background-color: transparent;
  color: var(--text-color);
  border: 1px solid var(--border-color) !important;
}

.undo_error_card {
  border-left: 3px solid #ef4444;
  background: rgba(239, 68, 68, 0.04);
}

.warn_chip {
  border-color: rgba(239, 68, 68, 0.6) !important;
  color: #ef4444 !important;
}

.warn_chip.active {
  background: #ef4444 !important;
  color: #fff !important;
}

.btn_delete {
  background-color: transparent;
  color: var(--color-negative);
  border: 1px solid var(--color-negative) !important;
}

.sheet_controls_row {
  display: flex;
  gap: 8px;
  margin-bottom: 8px;
  align-items: center;
}

.sheet_session_select {
  flex: 1;
  height: 34px;
  padding: 0 8px;
  border-radius: 4px;
  border: 1px solid var(--border-color);
  background-color: var(--bg-card);
  color: var(--text-color);
  font-size: 12px;
  font-weight: bold;
}

.sheet_local_option {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 11px;
  color: var(--text-dimmed);
  margin-bottom: 10px;
  cursor: pointer;
}

.sheet_local_option input {
  margin: 0;
  cursor: pointer;
}

.sheet_error_box {
  font-size: 11.5px;
  color: var(--color-negative, #dc2626);
  background: rgba(239, 68, 68, 0.1);
  border: 1px solid rgba(239, 68, 68, 0.3);
  border-radius: 6px;
  padding: 8px 10px;
  margin-bottom: 10px;
}

.empty_message {
  text-align: center;
  color: var(--text-dimmed);
  padding: 28px 10px;
  font-size: 12.5px;
  line-height: 1.5;
}

.footer_actions {
  display: flex;
  justify-content: center;
}

.btn_close {
  background-color: var(--color-disabled);
  color: #fff;
  padding: 8px 24px;
  font-size: 13px;
  font-weight: bold;
  border-radius: 4px;
  border: none;
  cursor: pointer;
}

/* 탭 전환 버튼 */
.archive_tabs {
  display: flex;
  gap: 4px;
  margin-bottom: 12px;
  border-bottom: 1px solid var(--border-color);
  padding-bottom: 4px;
}

.archive_tab_btn {
  flex: 1;
  padding: 7px 6px;
  font-size: 11.5px;
  font-weight: bold;
  background: transparent;
  color: var(--text-dimmed);
  border: none;
  border-bottom: 2px solid transparent;
  cursor: pointer;
  transition: all 0.2s;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  white-space: nowrap;
}

.archive_tab_btn.active {
  color: var(--color-toggle-on, #10b981);
  border-bottom-color: var(--color-toggle-on, #10b981);
}

.tab_count_badge {
  background: #f59e0b;
  color: #fff;
  border-radius: 999px;
  font-size: 9.5px;
  padding: 1px 5px;
  line-height: 1.2;
}

.migration_toolbar {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-bottom: 12px;
}

.btn_manual_backup {
  background: var(--color-btn, #3b82f6);
  color: #fff;
  border: none;
  border-radius: 4px;
  padding: 7px 12px;
  font-size: 11.5px;
  font-weight: bold;
  cursor: pointer;
  white-space: nowrap;
  transition: opacity 0.2s;
}

.btn_manual_backup:disabled {
  opacity: 0.6;
  cursor: wait;
}

.btn_manual_backup:hover:not(:disabled) {
  opacity: 0.9;
}

.migration_card {
  border-left: 3px solid #3b82f6;
}

.migration_tag {
  background: rgba(59, 130, 246, 0.1) !important;
  color: #3b82f6 !important;
  border-color: rgba(59, 130, 246, 0.3) !important;
  max-width: 220px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.migration_body {
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 11.5px;
  padding: 4px 2px;
}

.migration_row {
  display: flex;
  gap: 6px;
  align-items: baseline;
}

.migration_label {
  font-weight: bold;
  color: var(--text-dimmed);
  min-width: 55px;
  font-size: 11px;
}

.migration_val {
  font-weight: 500;
  word-break: break-all;
}

@media (max-height: 500px) {
  .backup_list {
    max-height: 140px;
    margin-bottom: 10px;
  }
  .description {
    margin-bottom: 8px;
    padding: 6px 10px;
    font-size: 10.5px;
  }
  .backup_card {
    padding: 6px 10px;
    gap: 4px;
  }
  .card_results {
    gap: 4px;
  }
  .title {
    margin-bottom: 6px;
    font-size: 16px;
  }
  .btn_close {
    padding: 6px 20px;
    font-size: 11.5px;
  }
}
</style>
