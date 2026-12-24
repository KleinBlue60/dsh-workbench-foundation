import React from 'react'
import { IconBoard } from './components/icons.js'
import { TaskBoardApp } from './components/task-board-app.js'
import { mountTaskBoardStyles } from './style-injector.js'
import type { DshClientSlotContext, DshSlotsService } from './types-client.js'

export const name = 'dsh-task-board-client'

function TaskBoardNavIcon(props: Record<string, unknown>) {
  const size = typeof props.size === 'number' ? props.size : 18
  return React.createElement(IconBoard, { size })
}

function TaskBoardMainSlot(props: { onJumpToDshSession?: (sessionId: string) => boolean }) {
  return React.createElement(TaskBoardApp, { onJumpToDshSession: props.onJumpToDshSession })
}

function mountSlots(
  slots: DshSlotsService | undefined,
  onJumpToDshSession?: (sessionId: string) => boolean,
): () => void {
  const registerFn = slots?.register
  if (!slots || typeof registerFn !== 'function') return () => {}
  const disposers: Array<() => void> = []

  const registerOne = (
    slotName: string,
    options: Record<string, unknown>,
    component: (props: Record<string, unknown>) => unknown,
  ) => {
    try {
      const dispose =
        typeof slots.inject === 'function'
          ? slots.inject(slotName, () => registerFn.call(slots, options, component))
          : registerFn.call(slots, options, component)
      if (typeof dispose === 'function') disposers.push(dispose)
    } catch {
      // Slot may not exist in older hosts; skip gracefully without crashing DSH shell
    }
  }

  registerOne(
    'sidebar.panellist',
    {
      name: 'sidebar.panellist',
      id: 'dsh-task-board',
      order: 25,
      label: '任务看板',
    },
    TaskBoardNavIcon,
  )

  registerOne(
    'main',
    {
      name: 'main',
      key: 'dsh-task-board',
    },
    () => TaskBoardMainSlot({ onJumpToDshSession }),
  )

  return () => {
    while (disposers.length > 0) {
      const d = disposers.pop()
      try {
        d?.()
      } catch {
        // Ignore individual dispose error on teardown
      }
    }
  }
}

export function apply(ctx: DshClientSlotContext): void {
  const disposeStyles = mountTaskBoardStyles()
  ctx.effect?.(() => disposeStyles, 'dsh-task-board-client: styles')

  const registerWithCtx = (subCtx: DshClientSlotContext) => {
    const slots = (subCtx.slots ?? subCtx.get?.('slots') ?? ctx.slots) as
      | DshSlotsService
      | undefined
    const onJumpToDshSession = (sessionId: string): boolean => {
      const uiWs = (subCtx.get?.('uiWorkspace') ?? ctx.get?.('uiWorkspace')) as
        | { openSession?: (id: string) => void }
        | undefined
      if (typeof uiWs?.openSession === 'function') {
        uiWs.openSession(sessionId)
        return true
      }
      return false
    }
    const disposeSlots = mountSlots(slots, onJumpToDshSession)
    if (typeof subCtx.effect === 'function') {
      subCtx.effect(() => disposeSlots, 'dsh-task-board-client: slots')
    } else {
      ctx.effect?.(() => disposeSlots, 'dsh-task-board-client: slots')
    }
  }

  if (typeof ctx.inject === 'function') {
    ctx.inject(['slots'], registerWithCtx)
  } else {
    registerWithCtx(ctx)
  }
}

export { TaskBoardApp }
