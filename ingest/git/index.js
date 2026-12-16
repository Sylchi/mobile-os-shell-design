export { GitError } from './errors.js';
export { objectHash, parseCommit, parseTag, parseTree } from './objects.js';
export { PackFile } from './pack.js';
export { fetchRemote, isRemoteSource, normalizeRemote } from './smart-http.js';
export { openLocalRepository } from './local.js';
export { GitRepository, openRepository, fetchRepository } from './repository.js';
