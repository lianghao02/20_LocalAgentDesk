export {
  CHECKPOINT_REF_PREFIX,
  createGitEngine,
  GitEngine,
  type GitEngineOptions,
} from './git-engine.js';

export {
  assertSafeGitRef,
  assertSafeRelativeFilePath,
  EMPTY_TREE_HASH,
  GitEngineError,
  isPathStrictlyInside,
  isSameNormalizedPath,
  normalizePathForCompare,
  type GitEngineErrorCode,
  type SafeFilePathResult,
} from './git-runner.js';

export {
  parseUnifiedDiff,
  truncateUtf8ByBytes,
  type ParsedUnifiedDiff,
} from './diff-parser.js';
