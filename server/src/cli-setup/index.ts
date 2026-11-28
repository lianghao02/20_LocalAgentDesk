export {
  CliSetupService,
  defaultCommandRunner,
  type CliCommandRunner,
  type CliSetupServiceOptions,
  type CommandRunResult,
} from './cli-setup-service.js';
export {
  WindowsUserPathBackend,
  appendDirToPath,
  hasDirInPath,
  isProtectedSystemDirectory,
  joinPathEntries,
  normalizeDirForCompare,
  removeDirFromPath,
  splitPathEntries,
  syncCurrentProcessPath,
  type IUserPathBackend,
} from './user-path-manager.js';
