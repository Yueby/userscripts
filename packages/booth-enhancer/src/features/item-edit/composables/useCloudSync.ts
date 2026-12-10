import { computed, readonly, toRefs } from 'vue';
import {
  CloudSyncClient, CloudSyncManager,
  type ConnectSpaceParams, type CursorPayload, type InitialSyncStrategy
} from '../modules/sync';

export function useCloudSync() {
  const manager = CloudSyncManager.getInstance();
  const state = readonly(manager.state);

  return {
    state,
    ...toRefs(state),
    otherOnlinePeers: computed(() => manager.getOtherOnlinePeers()),
    visibleRemoteCursors: computed(() => manager.getVisibleRemoteCursors()),
    visibleSidebarCursors: computed(() => manager.getVisibleSidebarCursors()),
    visiblePageCursors: computed(() => manager.getVisiblePageCursors()),
    sidebarPeersOnSameItem: computed(() => manager.getSidebarPeersOnSameItem()),
    start: (activeItemId: string | null, activeTab: string | null) => manager.start(activeItemId, activeTab),
    stop: () => manager.stop(),
    updateActivity: (activeItemId: string | null, activeTab: string | null) => manager.updateActivity(activeItemId, activeTab),
    checkHealth: (serverUrl: string) => CloudSyncClient.checkHealth(serverUrl),
    inspectSpace: (params: Pick<ConnectSpaceParams, 'serverUrl' | 'password' | 'nickname'>) => manager.inspectSpace(params),
    connectWithStrategy: (params: ConnectSpaceParams, strategy: InitialSyncStrategy) => manager.connectWithStrategy(params, strategy),
    syncNow: () => manager.syncNow(),
    getPeersOnItem: (itemId: string | null) => manager.getPeersOnItem(itemId),
    getOtherOnlinePeers: () => manager.getOtherOnlinePeers(),
    hasOtherPeerOnSameContext: () => manager.hasOtherPeerOnSameContext(),
    hasOtherPeerOnSameItem: () => manager.hasOtherPeerOnSameItem(),
    sendCursor: (payload: Omit<CursorPayload, 'activeItemId' | 'activeTab'>) => manager.sendCursor(payload),
    listRevisions: (key: string) => manager.listRevisions(key),
    getRevision: (key: string, revId: number) => manager.getRevision(key, revId),
    restoreRevision: (key: string, revId: number) => manager.restoreRevision(key, revId),
    setNickname: (nickname: string) => manager.setNickname(nickname),
    setAutoSync: (enabled: boolean) => manager.setAutoSync(enabled),
    setShowCursors: (enabled: boolean) => manager.setShowCursors(enabled),
    resetDatabase: (confirmPassword: string) => manager.resetDatabase(confirmPassword),
    disconnect: () => manager.disconnect()
  };
}
