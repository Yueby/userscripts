import { computed, readonly, toRefs } from 'vue';
import {
  CloudSyncClient, CloudSyncManager,
  type ConnectRoomParams, type CreateAndConnectParams, type InitialSyncStrategy
} from '../modules/sync';

export function useCloudSync() {
  const manager = CloudSyncManager.getInstance();
  const state = readonly(manager.state);

  return {
    state,
    ...toRefs(state),
    otherOnlinePeers: computed(() => manager.getOtherOnlinePeers()),
    start: (activeItemId: string | null, activeTab: string) => manager.start(activeItemId, activeTab),
    stop: () => manager.stop(),
    updateActivity: (activeItemId: string | null, activeTab: string) => manager.updateActivity(activeItemId, activeTab),
    checkHealth: (serverUrl: string) => CloudSyncClient.checkHealth(serverUrl),
    inspectRoom: (params: ConnectRoomParams) => manager.inspectRoom(params),
    createRoomAndConnect: (params: CreateAndConnectParams) => manager.createRoomAndConnect(params),
    connectWithStrategy: (params: ConnectRoomParams, strategy: InitialSyncStrategy) => manager.connectWithStrategy(params, strategy),
    syncNow: () => manager.syncNow(),
    getPeersOnItem: (itemId: string) => manager.getPeersOnItem(itemId),
    getOtherOnlinePeers: () => manager.getOtherOnlinePeers(),
    inviteMember: (name: string) => manager.inviteMember(name),
    revokeMember: (memberId: string) => manager.revokeMember(memberId),
    renameRoom: (name: string) => manager.renameRoom(name),
    listRevisions: (key: string) => manager.listRevisions(key),
    getRevision: (key: string, revId: number) => manager.getRevision(key, revId),
    restoreRevision: (key: string, revId: number) => manager.restoreRevision(key, revId),
    setAutoSync: (enabled: boolean) => manager.setAutoSync(enabled),
    disconnect: () => manager.disconnect(),
    getCurrentOwnerInviteCode: () => manager.getCurrentOwnerInviteCode()
  };
}
