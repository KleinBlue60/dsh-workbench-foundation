import { computed, defineComponent, h, type PropType } from 'vue'
import type { WorkbenchSlotName } from '@workbench/shared'
import { useWorkbench } from '../client.js'

export const WorkbenchSlot = defineComponent({
  name: 'WorkbenchSlot',
  props: {
    name: {
      type: String as PropType<WorkbenchSlotName>,
      required: true,
    },
    slotProps: {
      type: Object as PropType<Record<string, unknown>>,
      default: () => ({}),
    },
  },
  setup(props, { slots: vueSlots }) {
    const workbench = useWorkbench()
    const items = computed(() => workbench.slots.value[props.name] ?? [])

    return () => {
      if (!items.value.length) {
        return vueSlots.default ? vueSlots.default() : null
      }
      return items.value.map((item) =>
        h(item.component, {
          key: item.id,
          ...props.slotProps,
        }),
      )
    }
  },
})
