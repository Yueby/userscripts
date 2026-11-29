<template>
  <div ref="rootRef" class="dropdown" :class="{ 'is-open': isOpen, 'is-disabled': disabled }">
    <button :id="id" ref="triggerRef" type="button" class="dropdown-trigger" :disabled="disabled" aria-haspopup="listbox"
      :aria-expanded="isOpen" @click="toggle" @keydown="handleTriggerKeydown">
      <span class="dropdown-value" :class="{ 'is-placeholder': !selectedOption }">
        {{ selectedOption ? selectedOption.label : placeholder }}
      </span>
      <svg class="dropdown-arrow" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"
        stroke-linecap="round" stroke-linejoin="round">
        <path d="m6 9 6 6 6-6" />
      </svg>
    </button>

    <div v-if="isOpen" ref="menuRef" class="dropdown-menu" :class="{ 'is-up': openUp }" :style="menuStyle"
      role="listbox">
      <button v-for="(option, index) in options" :key="option.value" type="button" role="option"
        :aria-selected="option.value === modelValue" class="dropdown-option"
        :class="{ 'is-selected': option.value === modelValue, 'is-active': index === activeIndex }"
        @mouseenter="activeIndex = index" @click="selectOption(option)">
        <span class="dropdown-option-label">{{ option.label }}</span>
        <svg v-if="option.value === modelValue" class="dropdown-check" viewBox="0 0 24 24" fill="none"
          stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
          <path d="M20 6 9 17l-5-5" />
        </svg>
      </button>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref } from 'vue';

export interface DropdownOption {
  value: string | number;
  label: string;
}

interface Props {
  /** 当前选中的值 */
  modelValue: string | number;
  /** 选项列表 */
  options: DropdownOption[];
  /** 未选中任何项时显示的文字 */
  placeholder?: string;
  /** 触发按钮的 id（供 label 的 for 使用） */
  id?: string;
  disabled?: boolean;
}

const props = withDefaults(defineProps<Props>(), {
  placeholder: '请选择',
  id: undefined,
  disabled: false
});

const emit = defineEmits<{
  'update:modelValue': [value: string | number];
  'change': [value: string | number];
}>();

const MENU_MAX_HEIGHT = 260;
const MENU_GAP = 4;

const rootRef = ref<HTMLElement>();
const triggerRef = ref<HTMLButtonElement>();
const menuRef = ref<HTMLElement>();

const isOpen = ref(false);
const openUp = ref(false);
const activeIndex = ref(-1);
const menuStyle = ref<Record<string, string>>({});

const selectedOption = computed(() => props.options.find(option => option.value === props.modelValue));

// 菜单用 fixed 定位，避免被弹窗的滚动容器裁掉；打开时按触发按钮位置计算，空间不够时向上展开
const updateMenuPosition = () => {
  const trigger = triggerRef.value;
  if (!trigger) return;

  const rect = trigger.getBoundingClientRect();
  const spaceBelow = window.innerHeight - rect.bottom - MENU_GAP - 8;
  const spaceAbove = rect.top - MENU_GAP - 8;
  const needed = Math.min(MENU_MAX_HEIGHT, props.options.length * 36 + 8);

  openUp.value = spaceBelow < needed && spaceAbove > spaceBelow;
  const maxHeight = Math.max(120, Math.min(MENU_MAX_HEIGHT, openUp.value ? spaceAbove : spaceBelow));

  menuStyle.value = {
    left: `${rect.left}px`,
    width: `${rect.width}px`,
    maxHeight: `${maxHeight}px`,
    ...(openUp.value
      ? { bottom: `${window.innerHeight - rect.top + MENU_GAP}px` }
      : { top: `${rect.bottom + MENU_GAP}px` })
  };
};

const handleOutsidePointer = (event: Event) => {
  if (rootRef.value && !event.composedPath().includes(rootRef.value)) {
    close();
  }
};

// 页面或弹窗滚动、窗口缩放后菜单位置会失效，直接收起
const handleViewportChange = (event: Event) => {
  if (menuRef.value && event.target instanceof Node && menuRef.value.contains(event.target)) return;
  close();
};

const open = async () => {
  if (props.disabled || isOpen.value) return;

  updateMenuPosition();
  isOpen.value = true;
  activeIndex.value = Math.max(0, props.options.findIndex(option => option.value === props.modelValue));

  document.addEventListener('pointerdown', handleOutsidePointer, true);
  window.addEventListener('scroll', handleViewportChange, true);
  window.addEventListener('resize', handleViewportChange);

  // 让当前选中项出现在可视区域内
  await nextTick();
  menuRef.value?.querySelector('.is-selected')?.scrollIntoView({ block: 'nearest' });
};

function close() {
  if (!isOpen.value) return;
  isOpen.value = false;
  document.removeEventListener('pointerdown', handleOutsidePointer, true);
  window.removeEventListener('scroll', handleViewportChange, true);
  window.removeEventListener('resize', handleViewportChange);
}

const toggle = () => {
  if (isOpen.value) {
    close();
  } else {
    open();
  }
};

const selectOption = (option: DropdownOption) => {
  if (option.value !== props.modelValue) {
    emit('update:modelValue', option.value);
    emit('change', option.value);
  }
  close();
  triggerRef.value?.focus();
};

const moveActive = (step: number) => {
  const count = props.options.length;
  if (count === 0) return;
  activeIndex.value = (activeIndex.value + step + count) % count;
  nextTick(() => menuRef.value?.querySelector('.is-active')?.scrollIntoView({ block: 'nearest' }));
};

const handleTriggerKeydown = (event: KeyboardEvent) => {
  if (props.disabled) return;

  switch (event.key) {
    case 'ArrowDown':
    case 'ArrowUp':
      event.preventDefault();
      if (!isOpen.value) {
        open();
      } else {
        moveActive(event.key === 'ArrowDown' ? 1 : -1);
      }
      break;
    case 'Enter':
    case ' ':
      if (isOpen.value) {
        event.preventDefault();
        const option = props.options[activeIndex.value];
        if (option) selectOption(option);
      }
      break;
    case 'Escape':
      if (isOpen.value) {
        event.preventDefault();
        event.stopPropagation();
        close();
      }
      break;
    case 'Tab':
      close();
      break;
  }
};

onBeforeUnmount(close);
</script>

<style scoped>
.dropdown {
  position: relative;
  display: block;
  min-width: 0;
}

.dropdown-trigger {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  width: 100%;
  box-sizing: border-box;
  padding: 8px 12px;
  font-family: inherit;
  font-size: 14px;
  line-height: 1.4;
  color: #374151;
  text-align: left;
  background: white;
  border: 1px solid #d1d5db;
  border-radius: 6px;
  cursor: pointer;
  transition: border-color 0.15s ease, box-shadow 0.15s ease;
}

.dropdown-trigger:hover:not(:disabled) {
  border-color: #9ca3af;
}

.dropdown-trigger:focus-visible,
.dropdown.is-open .dropdown-trigger {
  outline: none;
  border-color: #3b82f6;
  box-shadow: 0 0 0 3px rgba(59, 130, 246, 0.15);
}

.dropdown-trigger:disabled {
  color: #9ca3af;
  background: #f3f4f6;
  cursor: not-allowed;
}

.dropdown-value {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.dropdown-value.is-placeholder {
  color: #9ca3af;
}

.dropdown-arrow {
  width: 16px;
  height: 16px;
  flex-shrink: 0;
  color: #6b7280;
  transition: transform 0.15s ease;
}

.dropdown.is-open .dropdown-arrow {
  transform: rotate(180deg);
  color: #3b82f6;
}

.dropdown-menu {
  position: fixed;
  z-index: 2000;
  box-sizing: border-box;
  padding: 4px;
  overflow-y: auto;
  overscroll-behavior: contain;
  background: white;
  border: 1px solid #e5e7eb;
  border-radius: 8px;
  box-shadow: 0 4px 12px rgba(0, 0, 0, 0.1);
  animation: dropdown-in 0.12s ease-out;
}

.dropdown-menu.is-up {
  animation-name: dropdown-in-up;
}

.dropdown-menu::-webkit-scrollbar {
  width: 4px;
}

.dropdown-menu::-webkit-scrollbar-track {
  background: #f1f5f9;
  border-radius: 2px;
}

.dropdown-menu::-webkit-scrollbar-thumb {
  background: #cbd5e1;
  border-radius: 2px;
}

.dropdown-menu::-webkit-scrollbar-thumb:hover {
  background: #94a3b8;
}

.dropdown-option {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  width: 100%;
  box-sizing: border-box;
  padding: 8px 12px;
  font-family: inherit;
  font-size: 14px;
  line-height: 1.4;
  color: #374151;
  text-align: left;
  background: transparent;
  border: none;
  border-radius: 4px;
  cursor: pointer;
}

.dropdown-option.is-active {
  background: #f1f5f9;
}

.dropdown-option.is-selected {
  color: #3b82f6;
  font-weight: 600;
  background: #eff6ff;
}

.dropdown-option-label {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.dropdown-check {
  width: 14px;
  height: 14px;
  flex-shrink: 0;
}

@keyframes dropdown-in {
  from {
    opacity: 0;
    transform: translateY(-4px);
  }

  to {
    opacity: 1;
    transform: translateY(0);
  }
}

@keyframes dropdown-in-up {
  from {
    opacity: 0;
    transform: translateY(4px);
  }

  to {
    opacity: 1;
    transform: translateY(0);
  }
}

/* 手机和触屏：加大点击区域 */
@media (max-width: 768px) {
  .dropdown-trigger {
    min-height: 44px;
  }

  .dropdown-option {
    min-height: 44px;
  }
}

@media (hover: none), (pointer: coarse) {
  .dropdown-trigger {
    min-height: 44px;
  }

  .dropdown-option {
    min-height: 40px;
  }

  .dropdown-option.is-active:not(.is-selected) {
    background: transparent;
  }
}
</style>
