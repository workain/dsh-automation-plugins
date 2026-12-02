/** Pure incremental fold; production reads it only through a registered projection handle. */
export const turnStateDefinition = {
  key: 'workspaceSessionMessengerTurn',
  stateVersion: 2,
  init: () => ({ active: false, human: false, relayIds: [], overflow: false }),
  apply(state, event) {
    if (event.type === 'turn/start') return { active: true, human: false, relayIds: [], overflow: false }
    if (event.type === 'turn/end') return { active: false, human: false, relayIds: [], overflow: false }
    if (state.active && event.type === 'user/message' && event.data?.source?.kind === 'user') return { ...state, human: true }
    if (state.active && event.type === 'user/message' && event.data?.source?.kind === 'agent-message') {
      if (state.overflow) return state
      if (state.relayIds.length >= 64) return { ...state, overflow: true }
      return { ...state, relayIds: [...state.relayIds, event.data.id] }
    }
    return state
  },
}
