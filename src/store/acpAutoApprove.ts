// 每個 ACP session 的「自動核准」開關。
// 刻意只存在記憶體：不寫進快照、不寫進 localStorage，所以重啟後一律關閉；
// 也刻意不開放給 helm-ctl（agent 不能透過 Helm 讓自己免審批）。
import { create } from "zustand";

interface AcpAutoApproveState {
  ids: Readonly<Record<string, true>>;
  set: (id: string, on: boolean) => void;
  toggle: (id: string) => void;
}

export const useAcpAutoApprove = create<AcpAutoApproveState>((set, get) => ({
  ids: {},
  set: (id, on) => {
    if (!!get().ids[id] === on) return;
    if (on) {
      set({ ids: { ...get().ids, [id]: true } });
    } else {
      const rest = { ...get().ids };
      delete rest[id];
      set({ ids: rest });
    }
  },
  toggle: (id) => get().set(id, !get().ids[id]),
}));

export function isAcpAutoApprove(id: string): boolean {
  return !!useAcpAutoApprove.getState().ids[id];
}
