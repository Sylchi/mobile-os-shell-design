/**
 * Stable facade for the personal-data bridge. Server routes import from here,
 * while the implementation is split by domain under `lib/data/`.
 *
 * Every function reads the local `db` MongoDB database; the only writes are
 * OS state, read markers, the local outbox and Camera captures. The browser
 * never talks to Mongo.
 */
export { getOsState, listOsState, markThreadRead, setOsState } from './data/state.server.js';
export { getThread, listThreadPage, listThreads, sendMessage } from './data/inbox.server.js';
export { listCalendar, listCalendarPage, listContacts, listContactsPage } from './data/people.server.js';
export {
  getAvatarFile,
  getDoc,
  getDriveFile,
  getMessageAttachment,
  getPhotoFile,
  getPhotoThumb,
  getWikiArticle,
  listFiles,
  listFilesPage,
  listPhotos,
  listPhotosPage,
  searchDocs,
  searchLibrary,
  searchWiki,
} from './data/library.server.js';
export { listVault, listVaultPage, revealSecret } from './data/vault.server.js';
export {
  addEntityEndpoint,
  applyEntityReceipt,
  createEntity,
  createEntityMessage,
  getEntity,
  getEntityByEndpoint,
  listEntities,
  listEntityMessages,
  listEntityRecords,
  removeEntityEndpoint,
  updateEntityMessage,
} from './data/entities.server.js';
export { getDashboard, getStats, listNotifications } from './data/overview.server.js';
export {
  completeGoogleConnect,
  connectGitHub,
  disconnectGitHub,
  disconnectGoogle,
  getIngestion,
  getStoredGitHubToken,
  ingestionCatalog,
  pollGitHubSignIn,
  runIngestion,
  saveGitHubOAuthClient,
  setIngestionEnabled,
  startGitHubSignIn,
  startGoogleConnect,
  verifyGitHubConnection,
  verifyGoogleConnection,
} from './data/ingest.server.js';
