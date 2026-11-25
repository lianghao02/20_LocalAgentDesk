import type { DiffHunk, DiffLine, FileChangeStatus } from '@local-agent-desk/shared';

const HUNK_HEADER_PATTERN = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/;

export interface ParsedUnifiedDiff {
  unifiedDiff: string;
  hunks: DiffHunk[];
  additions: number;
  deletions: number;
  isBinary: boolean;
  truncated: boolean;
}

/**
 * 依 UTF-8 位元組上限安全截斷字串，避免切斷多位元組中文字元。
 */
export function truncateUtf8ByBytes(
  input: string,
  maxBytes: number,
): { text: string; truncated: boolean } {
  const buf = Buffer.from(input, 'utf8');
  if (buf.length <= maxBytes) {
    return { text: input, truncated: false };
  }

  let end = Math.max(0, maxBytes);
  // 若落在 UTF-8 後續位元組（10xxxxxx），回退到該字元起始位元組
  while (end > 0 && (buf[end] & 0xc0) === 0x80) {
    end -= 1;
  }
  // 進一步確認最後一個起始位元組是否完整
  if (end > 0) {
    let leadIndex = end - 1;
    while (leadIndex > 0 && (buf[leadIndex] & 0xc0) === 0x80) {
      leadIndex -= 1;
    }
    const leadByte = buf[leadIndex];
    let expectedLen = 1;
    if ((leadByte & 0xe0) === 0xc0) expectedLen = 2;
    else if ((leadByte & 0xf0) === 0xe0) expectedLen = 3;
    else if ((leadByte & 0xf8) === 0xf0) expectedLen = 4;
    if (leadIndex + expectedLen > end) {
      end = leadIndex;
    }
  }

  return {
    text: buf.subarray(0, end).toString('utf8'),
    truncated: true,
  };
}

/**
 * 解析 Git Unified Diff 輸出為結構化 Hunks 與行號資訊，並支援位元組上限截斷保護。
 */
export function parseUnifiedDiff(
  rawDiff: string,
  maxBytes: number,
  knownBinary = false,
): ParsedUnifiedDiff {
  const binaryMarker =
    knownBinary ||
    /^Binary files .+ differ$/m.test(rawDiff) ||
    /^GIT binary patch$/m.test(rawDiff);

  if (binaryMarker) {
    const { text, truncated } = truncateUtf8ByBytes(rawDiff, maxBytes);
    return {
      unifiedDiff: text,
      hunks: [],
      additions: 0,
      deletions: 0,
      isBinary: true,
      truncated,
    };
  }

  const { text: boundedDiff, truncated } = truncateUtf8ByBytes(rawDiff, maxBytes);
  if (boundedDiff.length === 0) {
    return {
      unifiedDiff: '',
      hunks: [],
      additions: 0,
      deletions: 0,
      isBinary: false,
      truncated: false,
    };
  }

  const rawLines = boundedDiff.split(/\r?\n/);
  // 若原字串結尾為換行，移除 split 產生的最後一個空元素
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === '') {
    rawLines.pop();
  }

  const hunks: DiffHunk[] = [];
  let currentHunk: DiffHunk | null = null;
  let oldLine = 0;
  let newLine = 0;
  let additions = 0;
  let deletions = 0;

  for (const line of rawLines) {
    const match = HUNK_HEADER_PATTERN.exec(line);
    if (match) {
      const oldStart = Number(match[1]);
      const oldLines = match[2] !== undefined ? Number(match[2]) : 1;
      const newStart = Number(match[3]);
      const newLines = match[4] !== undefined ? Number(match[4]) : 1;
      oldLine = oldStart;
      newLine = newStart;

      const headerLine: DiffLine = {
        type: 'header',
        oldLineNumber: null,
        newLineNumber: null,
        content: line,
      };
      currentHunk = {
        oldStart,
        oldLines,
        newStart,
        newLines,
        header: line,
        lines: [headerLine],
      };
      hunks.push(currentHunk);
      continue;
    }

    if (!currentHunk) {
      // 略過 diff --git / index / --- / +++ 檔頭區段
      continue;
    }

    if (line.startsWith('+')) {
      additions += 1;
      currentHunk.lines.push({
        type: 'addition',
        oldLineNumber: null,
        newLineNumber: newLine,
        content: line.slice(1),
      });
      newLine += 1;
    } else if (line.startsWith('-')) {
      deletions += 1;
      currentHunk.lines.push({
        type: 'deletion',
        oldLineNumber: oldLine,
        newLineNumber: null,
        content: line.slice(1),
      });
      oldLine += 1;
    } else if (line.startsWith(' ')) {
      currentHunk.lines.push({
        type: 'context',
        oldLineNumber: oldLine,
        newLineNumber: newLine,
        content: line.slice(1),
      });
      oldLine += 1;
      newLine += 1;
    } else if (line.startsWith('\\')) {
      // "\ No newline at end of file"
      currentHunk.lines.push({
        type: 'header',
        oldLineNumber: null,
        newLineNumber: null,
        content: line,
      });
    }
  }

  return {
    unifiedDiff: boundedDiff,
    hunks,
    additions,
    deletions,
    isBinary: false,
    truncated,
  };
}

/**
 * 將 Git `--name-status` 狀態碼映射至統一 FileChangeStatus。
 */
export function mapGitStatusCode(code: string): FileChangeStatus {
  const ch = code.charAt(0).toUpperCase();
  switch (ch) {
    case 'A':
      return 'added';
    case 'D':
      return 'deleted';
    case 'R':
    case 'C':
      return 'renamed';
    case 'U':
      return 'conflicted';
    case 'M':
    case 'T':
    default:
      return 'modified';
  }
}

export interface NameStatusEntry {
  filePath: string;
  oldPath?: string;
  status: FileChangeStatus;
}

/**
 * 解析 `git diff --name-status -M -z` 的 NUL 分隔輸出。
 */
export function parseNameStatusZ(output: string): NameStatusEntry[] {
  const tokens = output.split('\0');
  const results: NameStatusEntry[] = [];
  let idx = 0;

  while (idx < tokens.length) {
    const statusCode = tokens[idx];
    idx += 1;
    if (!statusCode) {
      continue;
    }

    const upper = statusCode.charAt(0).toUpperCase();
    if (upper === 'R' || upper === 'C') {
      const oldPath = tokens[idx] ?? '';
      const newPath = tokens[idx + 1] ?? '';
      idx += 2;
      if (newPath) {
        results.push({
          filePath: newPath,
          oldPath: oldPath || undefined,
          status: 'renamed',
        });
      }
    } else {
      const filePath = tokens[idx] ?? '';
      idx += 1;
      if (filePath) {
        results.push({
          filePath,
          status: mapGitStatusCode(statusCode),
        });
      }
    }
  }

  return results;
}

export interface NumstatEntry {
  filePath: string;
  oldPath?: string;
  additions: number;
  deletions: number;
  isBinary: boolean;
}

/**
 * 解析 `git diff --numstat -M -z` 的 NUL 分隔輸出。
 * 特別處理 rename 時 `<add>\t<del>\t\0<oldPath>\0<newPath>\0` 的格式。
 */
export function parseNumstatZ(output: string): Map<string, NumstatEntry> {
  const tokens = output.split('\0');
  const map = new Map<string, NumstatEntry>();
  let idx = 0;

  while (idx < tokens.length) {
    const token = tokens[idx];
    idx += 1;
    if (!token) {
      continue;
    }

    const firstTab = token.indexOf('\t');
    if (firstTab === -1) {
      continue;
    }
    const secondTab = token.indexOf('\t', firstTab + 1);
    if (secondTab === -1) {
      continue;
    }

    const addStr = token.slice(0, firstTab);
    const delStr = token.slice(firstTab + 1, secondTab);
    const pathField = token.slice(secondTab + 1);

    const isBinary = addStr === '-' || delStr === '-';
    const additions = isBinary ? 0 : Number.parseInt(addStr, 10) || 0;
    const deletions = isBinary ? 0 : Number.parseInt(delStr, 10) || 0;

    if (pathField === '') {
      // Rename / Copy 格式：後接 oldPath 與 newPath 兩個 NUL token
      const oldPath = tokens[idx] ?? '';
      const newPath = tokens[idx + 1] ?? '';
      idx += 2;
      if (newPath) {
        map.set(newPath, {
          filePath: newPath,
          oldPath: oldPath || undefined,
          additions,
          deletions,
          isBinary,
        });
      }
    } else {
      map.set(pathField, {
        filePath: pathField,
        additions,
        deletions,
        isBinary,
      });
    }
  }

  return map;
}
