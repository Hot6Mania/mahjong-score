import type { Player, PanelInfo, Records } from "@/types/types.d";

export const AUTO_GAME_BACKUPS_KEY = "auto_game_backups";
export const PERMANENT_GAMES_HISTORY_KEY = "permanent_games_history";
export const CURRENT_GAME_BACKUP_ID_KEY = "mahjong_current_game_backup_id";
export const SHEET_DELETE_SNAPSHOTS_KEY = "sheet_delete_snapshots";

export const MAX_SAFE_DELETE_DATA_ROWS = 300;
export const MAX_SAFE_DELETE_RAW_ROWS = 3;

export interface SheetDeleteSnapshot {
  snapshotId: string;
  deletedAt: string;
  spreadsheetId: string;
  sessionTitle: string;
  gameId: string;
  displayTime: string;
  resultsSummary: GameResultItem[];
  globalRows: any[][];
  sessionDataRows: any[][];
  rawSummaryRows: any[][];
  rawRowIndex: number;
  sheetBackupLogged: boolean;
  status: "pending" | "completed" | "partial_error" | "restored";
  progressFlags: {
    globalDeleted: boolean;
    sessionDataDeleted: boolean;
    rawDeleted: boolean;
  };
  errorMessage?: string;
  restoredAt?: string;
  source?: "local" | "sheet_log";
}

export type AutoBackupReason =
  | "round"
  | "periodic"
  | "result"
  | "rollback"
  | "before_reset"
  | "visibility";

export interface GameResultItem {
  name: string;
  score: number;
  uma: number;
  rank: number;
}

export interface AutoGameBackupEntry {
  autoBackupId: string;
  timestamp: string;
  updatedAt: string;
  sessionName: string;
  roundsCount: number;
  lastRoundLabel: string;
  isFinished: boolean;
  isRecorded: boolean;
  recordedTimestamp?: string;
  backupReason: AutoBackupReason;
  results: GameResultItem[];
  playerNames: string[];
  records: Records;
  playersSnapshot: Player[];
  panelInfoSnapshot: PanelInfo;
  riichiOrderSnapshot: number[];
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

const getDefaultStorage = (): StorageLike | null => {
  if (typeof localStorage === "undefined") return null;
  return localStorage;
};

export const generateAutoBackupId = (): string => {
  return `auto_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
};

export const getGameIdFromTimestamp = (timestamp?: string | number | null): string => {
  if (timestamp === undefined || timestamp === null || timestamp === "") return "";
  if (typeof timestamp === "number" && Number.isFinite(timestamp) && timestamp > 0) {
    return String(Math.floor(timestamp));
  }
  const str = String(timestamp).trim();
  if (/^\d{10,}$/.test(str)) return str;
  const ms = new Date(str).getTime();
  return Number.isFinite(ms) && ms > 0 ? String(ms) : "";
};

const safeSetJsonArray = <T>(
  key: string,
  items: T[],
  trimFrom: "end" | "start" = "end",
  storage: StorageLike | null = getDefaultStorage()
): T[] => {
  if (!storage) return items;
  const working = [...items];
  while (true) {
    try {
      storage.setItem(key, JSON.stringify(working));
      return working;
    } catch (err: any) {
      const isQuota =
        err?.name === "QuotaExceededError" ||
        err?.code === 22 ||
        err?.code === 1014 ||
        String(err?.message || "").toLowerCase().includes("quota");
      if (!isQuota || working.length <= 1) {
        console.warn(`[localGameBackup] '${key}' 저장 실패:`, err);
        return working;
      }
      // 용량 초과 시 가장 오래된 항목부터 절반씩(최소 1개) 정리 후 재시도
      const removeCount = Math.max(1, Math.floor(working.length / 4));
      if (trimFrom === "end") {
        working.splice(working.length - removeCount, removeCount);
      } else {
        working.splice(0, removeCount);
      }
    }
  }
};

export const loadAutoGameBackups = (
  storage: StorageLike | null = getDefaultStorage()
): AutoGameBackupEntry[] => {
  if (!storage) return [];
  try {
    const raw = storage.getItem(AUTO_GAME_BACKUPS_KEY) || "[]";
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item) => item && typeof item === "object" && item.autoBackupId);
  } catch (e) {
    console.warn("[localGameBackup] 자동 백업 로드 실패:", e);
    return [];
  }
};

export const upsertAutoGameBackup = (
  entry: AutoGameBackupEntry,
  maxItems = 30,
  storage: StorageLike | null = getDefaultStorage()
): AutoGameBackupEntry[] => {
  const list = loadAutoGameBackups(storage);
  const existingIdx = list.findIndex((item) => item.autoBackupId === entry.autoBackupId);

  const cloned: AutoGameBackupEntry = JSON.parse(JSON.stringify(entry));
  if (existingIdx !== -1) {
    const prev = list[existingIdx];
    // 동일 대국의 최초 timestamp 및 기록 완료 메타데이터 보존
    if (prev.timestamp) {
      cloned.timestamp = prev.timestamp;
    }
    if (prev.isRecorded && !cloned.isRecorded && cloned.backupReason !== "rollback") {
      // 라운드가 추가/변경되지 않았다면 기존 기록 여부 유지
      if (prev.roundsCount === cloned.roundsCount && prev.isFinished === cloned.isFinished) {
        cloned.isRecorded = prev.isRecorded;
        cloned.recordedTimestamp = prev.recordedTimestamp;
      }
    }
    list.splice(existingIdx, 1);
  }

  // 최신 갱신 항목이 맨 앞(인덱스 0)에 오도록 배치
  list.unshift(cloned);
  if (list.length > maxItems) {
    list.length = maxItems;
  }

  return safeSetJsonArray(AUTO_GAME_BACKUPS_KEY, list, "end", storage);
};

export const markAutoBackupAsRecorded = (
  autoBackupId: string,
  recordedTimestamp?: string,
  storage: StorageLike | null = getDefaultStorage()
): AutoGameBackupEntry[] => {
  if (!autoBackupId) return loadAutoGameBackups(storage);
  const list = loadAutoGameBackups(storage);
  const target = list.find((item) => item.autoBackupId === autoBackupId);
  if (!target) return list;

  target.isRecorded = true;
  if (recordedTimestamp) {
    target.recordedTimestamp = recordedTimestamp;
  }
  target.updatedAt = new Date().toISOString();
  return safeSetJsonArray(AUTO_GAME_BACKUPS_KEY, list, "end", storage);
};

export const deleteAutoGameBackup = (
  autoBackupId: string,
  storage: StorageLike | null = getDefaultStorage()
): AutoGameBackupEntry[] => {
  const list = loadAutoGameBackups(storage).filter((item) => item.autoBackupId !== autoBackupId);
  return safeSetJsonArray(AUTO_GAME_BACKUPS_KEY, list, "end", storage);
};

export const loadPermanentGamesHistory = (
  storage: StorageLike | null = getDefaultStorage()
): any[] => {
  if (!storage) return [];
  try {
    const raw = storage.getItem(PERMANENT_GAMES_HISTORY_KEY) || "[]";
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch (e) {
    console.warn("[localGameBackup] 영구 백업 로드 실패:", e);
    return [];
  }
};

/**
 * permanent_games_history(최대 50판, 오래된 순 배열)에 특정 대국이 반드시 존재하도록 보장합니다.
 * 동일 gameId가 이미 있으면 중복 삽입 대신 extraMeta만 병합합니다.
 */
export const ensureGameInPermanentBackup = (
  game: any,
  extraMeta?: Record<string, any>,
  maxItems = 50,
  storage: StorageLike | null = getDefaultStorage()
): any[] => {
  if (!game || typeof game !== "object") return loadPermanentGamesHistory(storage);
  const list = loadPermanentGamesHistory(storage);
  const targetId = getGameIdFromTimestamp(game.timestamp);

  const existingIdx = targetId
    ? list.findIndex((item) => getGameIdFromTimestamp(item?.timestamp) === targetId)
    : -1;

  if (existingIdx !== -1) {
    if (extraMeta && typeof extraMeta === "object") {
      list[existingIdx] = {
        ...list[existingIdx],
        ...extraMeta,
      };
    }
  } else {
    const cloned = JSON.parse(JSON.stringify(game));
    if (extraMeta && typeof extraMeta === "object") {
      Object.assign(cloned, extraMeta);
    }
    list.push(cloned);
    while (list.length > maxItems) {
      list.shift();
    }
  }

  return safeSetJsonArray(PERMANENT_GAMES_HISTORY_KEY, list, "start", storage);
};

/**
 * 백업에서 현재 회차(todayGamesHistory)로 복구할 때 원래 대국 시각을 최대한 보존하되,
 * 기존 회차 내 동일 gameId 충돌이 있을 때만 +1ms씩 안전하게 보정합니다.
 */
export const resolveNonCollidingTimestamp = (
  originalIso: string | undefined | null,
  existingGames: any[]
): string => {
  const usedIds = new Set<string>();
  for (const g of existingGames || []) {
    const gid = getGameIdFromTimestamp(g?.timestamp);
    if (gid) usedIds.add(gid);
  }

  let baseMs = originalIso ? new Date(originalIso).getTime() : NaN;
  if (!Number.isFinite(baseMs) || baseMs <= 0) {
    baseMs = Date.now();
  }

  while (usedIds.has(String(baseMs))) {
    baseMs += 1;
  }
  return new Date(baseMs).toISOString();
};

/**
 * 시트 특정 열(예: B열 대국 ID)에서 targetGameId와 일치하는 행들을
 * 헤더(0..headerRows-1)를 보호하면서 연속 구간 단위로 묶고,
 * batchUpdate deleteDimension 시 행 인덱스 밀림이 없도록 내림차순(아래->위) 정렬해 반환합니다.
 */
export const buildDescendingRowDeletionRanges = (
  colValues: any[][],
  targetGameId: string,
  headerRows = 1
): { startIndex: number; endIndex: number }[] => {
  const cleanTarget = String(targetGameId || "").trim();
  if (!cleanTarget || !Array.isArray(colValues) || colValues.length <= headerRows) {
    return [];
  }

  const matchedIndices: number[] = [];
  for (let i = Math.max(0, headerRows); i < colValues.length; i++) {
    const cellVal = String(colValues[i]?.[0] ?? "").trim();
    if (cellVal === cleanTarget) {
      matchedIndices.push(i);
    }
  }

  if (matchedIndices.length === 0) return [];

  const ranges: { startIndex: number; endIndex: number }[] = [];
  let start = matchedIndices[0];
  let prev = matchedIndices[0];

  for (let idx = 1; idx < matchedIndices.length; idx++) {
    const cur = matchedIndices[idx];
    if (cur === prev + 1) {
      prev = cur;
    } else {
      ranges.push({ startIndex: start, endIndex: prev + 1 });
      start = cur;
      prev = cur;
    }
  }
  ranges.push({ startIndex: start, endIndex: prev + 1 });

  // 아래쪽 행부터 삭제해야 위쪽 행 인덱스가 밀리지 않음
  ranges.sort((a, b) => b.startIndex - a.startIndex);
  return ranges;
};

/**
 * (raw) 시트의 F2:W 영역에서 특정 gameId 행을 제거하고 빈 행 없이 위로 당겨 압축합니다.
 * A:E 열의 멤버 명단 및 수식을 절대 건드리지 않기 위해 F:W 값 덮어쓰기 + 꼬리 clear 용도로 사용합니다.
 */
export const compactRawSummaryRows = (
  rows: any[][],
  targetGameId: string,
  width = 18
): { remainingRows: any[][]; removedCount: number; originalRowCount: number } => {
  const cleanTarget = String(targetGameId || "").trim();
  const safeRows = Array.isArray(rows) ? rows : [];
  const originalRowCount = safeRows.length;

  let removedCount = 0;
  const remainingRows: any[][] = [];

  for (const row of safeRows) {
    const arr = Array.isArray(row) ? row : [];
    const cellId = String(arr[0] ?? "").trim();
    const isRowEmpty = arr.every((cell) => String(cell ?? "").trim() === "");
    if (isRowEmpty) continue;

    if (cleanTarget && cellId === cleanTarget) {
      removedCount++;
      continue;
    }

    const padded: any[] = [];
    for (let c = 0; c < width; c++) {
      padded.push(arr[c] !== undefined && arr[c] !== null ? arr[c] : "");
    }
    remainingRows.push(padded);
  }

  return {
    remainingRows,
    removedCount,
    originalRowCount,
  };
};

/**
 * 삭제 실행 전 비정상 대량 삭제(잘못된 ID 매칭 등)를 차단하는 사전 안전 가드레일입니다.
 * 1판 마작 대국은 통상 (데이터) 4~120행, (raw) 1행이므로 상한을 넘기면 즉시 중단합니다.
 */
export const validateDeletionSafetyLimits = (counts: {
  globalRowCount: number;
  sessionDataRowCount: number;
  rawRowCount: number;
}): { ok: boolean; reason?: string } => {
  if (counts.globalRowCount > MAX_SAFE_DELETE_DATA_ROWS) {
    return {
      ok: false,
      reason: `'전체 국별기록 (데이터)'에서 비정상적으로 많은 행(${counts.globalRowCount}행 > 안전 상한 ${MAX_SAFE_DELETE_DATA_ROWS}행)이 매칭되어 시트 보호를 위해 삭제를 중단했습니다.`,
    };
  }
  if (counts.sessionDataRowCount > MAX_SAFE_DELETE_DATA_ROWS) {
    return {
      ok: false,
      reason: `회차 (데이터) 시트에서 비정상적으로 많은 행(${counts.sessionDataRowCount}행 > 안전 상한 ${MAX_SAFE_DELETE_DATA_ROWS}행)이 매칭되어 시트 보호를 위해 삭제를 중단했습니다.`,
    };
  }
  if (counts.rawRowCount > MAX_SAFE_DELETE_RAW_ROWS) {
    return {
      ok: false,
      reason: `회차 (raw) 시트에서 비정상적으로 많은 행(${counts.rawRowCount}행 > 안전 상한 ${MAX_SAFE_DELETE_RAW_ROWS}행)이 매칭되어 시트 보호를 위해 삭제를 중단했습니다.`,
    };
  }
  return { ok: true };
};

/**
 * 삭제 직전 백업해 둔 (raw) F2:W 행을 원래 위치(originalIndex)로 멱등하게 복원합니다.
 * 이미 동일 gameId가 존재하면 중복 삽입하지 않고 그대로 유지합니다.
 */
export const insertRawSummaryRowsAtOriginalIndex = (
  currentRawRows: any[][],
  rowsToRestore: any[][],
  originalIndex: number,
  targetGameId: string,
  width = 18
): { nextRows: any[][]; insertedCount: number } => {
  const cleanTarget = String(targetGameId || "").trim();
  const normalizedCurrent: any[][] = [];

  for (const row of Array.isArray(currentRawRows) ? currentRawRows : []) {
    const arr = Array.isArray(row) ? row : [];
    const isEmpty = arr.every((c) => String(c ?? "").trim() === "");
    if (isEmpty) continue;
    const padded: any[] = [];
    for (let c = 0; c < width; c++) {
      padded.push(arr[c] !== undefined && arr[c] !== null ? arr[c] : "");
    }
    normalizedCurrent.push(padded);
  }

  // 이미 동일 gameId가 존재하면 중복 복원 차단 (멱등성 보장)
  if (
    cleanTarget &&
    normalizedCurrent.some((row) => String(row[0] ?? "").trim() === cleanTarget)
  ) {
    return { nextRows: normalizedCurrent, insertedCount: 0 };
  }

  const normalizedRestore: any[][] = (Array.isArray(rowsToRestore) ? rowsToRestore : [])
    .filter((r) => Array.isArray(r) && r.some((c) => String(c ?? "").trim() !== ""))
    .map((arr) => {
      const padded: any[] = [];
      for (let c = 0; c < width; c++) {
        padded.push(arr[c] !== undefined && arr[c] !== null ? arr[c] : "");
      }
      return padded;
    });

  if (normalizedRestore.length === 0) {
    return { nextRows: normalizedCurrent, insertedCount: 0 };
  }

  const clampedIdx = Math.min(
    Math.max(0, Number.isFinite(originalIndex) ? Math.floor(originalIndex) : normalizedCurrent.length),
    normalizedCurrent.length
  );

  const nextRows = [
    ...normalizedCurrent.slice(0, clampedIdx),
    ...normalizedRestore,
    ...normalizedCurrent.slice(clampedIdx),
  ];

  return { nextRows, insertedCount: normalizedRestore.length };
};

export const loadSheetDeleteSnapshots = (
  storage: StorageLike | null = getDefaultStorage()
): SheetDeleteSnapshot[] => {
  if (!storage) return [];
  try {
    const raw = storage.getItem(SHEET_DELETE_SNAPSHOTS_KEY) || "[]";
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item) => item && typeof item === "object" && item.snapshotId);
  } catch (e) {
    console.warn("[localGameBackup] 시트 삭제 스냅샷 로드 실패:", e);
    return [];
  }
};

export const saveSheetDeleteSnapshot = (
  snapshot: SheetDeleteSnapshot,
  maxItems = 20,
  storage: StorageLike | null = getDefaultStorage()
): SheetDeleteSnapshot[] => {
  const list = loadSheetDeleteSnapshots(storage).filter(
    (item) => item.snapshotId !== snapshot.snapshotId
  );
  list.unshift(JSON.parse(JSON.stringify(snapshot)));
  if (list.length > maxItems) {
    list.length = maxItems;
  }
  return safeSetJsonArray(SHEET_DELETE_SNAPSHOTS_KEY, list, "end", storage);
};

export const updateSheetDeleteSnapshot = (
  snapshotId: string,
  patch: Partial<SheetDeleteSnapshot>,
  storage: StorageLike | null = getDefaultStorage()
): SheetDeleteSnapshot[] => {
  if (!snapshotId) return loadSheetDeleteSnapshots(storage);
  const list = loadSheetDeleteSnapshots(storage);
  const idx = list.findIndex((item) => item.snapshotId === snapshotId);
  if (idx === -1) return list;
  list[idx] = {
    ...list[idx],
    ...patch,
    progressFlags: patch.progressFlags
      ? { ...list[idx].progressFlags, ...patch.progressFlags }
      : list[idx].progressFlags,
  };
  return safeSetJsonArray(SHEET_DELETE_SNAPSHOTS_KEY, list, "end", storage);
};

export const deleteSheetDeleteSnapshot = (
  snapshotId: string,
  storage: StorageLike | null = getDefaultStorage()
): SheetDeleteSnapshot[] => {
  const list = loadSheetDeleteSnapshots(storage).filter(
    (item) => item.snapshotId !== snapshotId
  );
  return safeSetJsonArray(SHEET_DELETE_SNAPSHOTS_KEY, list, "end", storage);
};

/**
 * 배열 행들을 Google Sheets 단일 셀 한도(50,000자)에 절대 걸리지 않도록
 * 안전한 JSON 문자열 청크(기본 35,000자 이하)로 분할합니다.
 */
export const chunkRowsForSheetBackupCell = (
  rows: any[][],
  maxCharsPerChunk = 35_000
): string[] => {
  if (!Array.isArray(rows) || rows.length === 0) return [];
  const chunks: string[] = [];
  let bucket: any[][] = [];

  for (const row of rows) {
    const candidate = [...bucket, row];
    const serialized = JSON.stringify(candidate);
    if (serialized.length > maxCharsPerChunk && bucket.length > 0) {
      chunks.push(JSON.stringify(bucket));
      bucket = [row];
    } else {
      bucket = candidate;
    }
  }
  if (bucket.length > 0) {
    chunks.push(JSON.stringify(bucket));
  }
  return chunks;
};
