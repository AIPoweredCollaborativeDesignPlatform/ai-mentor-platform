<script setup lang="ts">
import { computed, onUnmounted, ref, watch } from 'vue';
import { t, type MessageKey } from '../../i18n';
import { useRoomStore } from '../../stores/room';
import { useRoomAi } from '../../composables/useRoomAi';
import type { DesignStage } from '../../types';

/**
 * Double Diamond display, drawn vertically in the empty margin beside the chat (no background).
 * Hidden where the margin is too narrow (phones, tablets, whiteboard open): the chat keeps all the space. Stage and milestones
 * come from the AI's assessments (rooms/{id}.progress, functions/src/engine.js updateProgress).
 * The parent must be position: relative; this component takes no space in the layout.
 */
// Time of the chat part being read (scrolled up); null = live
const props = defineProps<{ viewAt?: number | null }>();

const roomStore = useRoomStore();
const { aiEnabled } = useRoomAi();
const progress = computed(() => roomStore.currentRoom?.progress);
const visible = computed(() => aiEnabled.value && !!roomStore.currentRoom?.session);

// Vertical diamonds in a 40 x 240 box: discover / define, then develop / deliver
const STAGES: { key: DesignStage; label: MessageKey; points: string; y: number }[] = [
  { key: 'discover', label: 'dd.discover', points: '20,2 38,60 2,60', y: 36 },
  { key: 'define', label: 'dd.define', points: '2,60 38,60 20,118', y: 84 },
  { key: 'develop', label: 'dd.develop', points: '20,122 38,180 2,180', y: 156 },
  { key: 'deliver', label: 'dd.deliver', points: '2,180 38,180 20,238', y: 204 }
];
// A milestone counts at the viewed time only if it was reached by then (rooms from before reachedAt: always)
const reached = (key: string) => {
  const p = progress.value;
  if (!p?.milestones?.[key as keyof typeof p.milestones]) return false;
  if (props.viewAt == null) return true;
  const at = p.reachedAt?.[key];
  return at == null || at <= props.viewAt;
};
const NODES: { y: number; label: MessageKey; reached: () => boolean }[] = [
  { y: 60, label: 'dd.nodePain', reached: () => reached('pain_points') },
  { y: 120, label: 'dd.nodeProblem', reached: () => reached('problem_statement') },
  { y: 180, label: 'dd.nodeIdeas', reached: () => reached('ideas') },
  { y: 236, label: 'dd.nodeConcept', reached: () => reached('concept_selected') && reached('model3d') }
];
// Live: the current stage; scrolled up: the stage in force at that point of the chat
const stageKey = computed(() => {
  const p = progress.value;
  if (props.viewAt == null || !p?.history?.length) return p?.stage || null;
  return [...p.history].reverse().find(h => h.at <= props.viewAt!)?.stage || null;
});
const stage = computed(() => STAGES.find(s => s.key === stageKey.value) || null);
const viewTime = computed(() => (props.viewAt == null ? '' : new Date(props.viewAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false })));
const nextNode = computed(() => NODES.find(n => !n.reached()) || null);
// Details stay in the tooltip so the diagram itself carries almost no text
const hint = computed(() => [t('dd.title') + (stage.value ? `: ${t(stage.value.label)}` : ''), nextNode.value ? t('dd.next') + t(nextNode.value.label) : t('dd.allReached'), t('dd.hint')].join('\n'));

// Width of the margin left of the centred chat column (max-w-5xl = 1024px)
const root = ref<HTMLElement | null>(null);
const margin = ref(0);
const width = ref(0);
let observer: ResizeObserver | undefined;
// The root only exists once the room (session, ai) has loaded, which can be after mount (read-only entry
// from Admin, reloads): measure whenever it appears, not just on mount, or the margin stays 0 and it never shows
watch(root, el => {
  observer?.disconnect();
  observer = undefined;
  const parent = el?.parentElement;
  if (!parent) return;
  observer = new ResizeObserver(([e]) => {
    width.value = e.contentRect.width;
    margin.value = (e.contentRect.width - 1024) / 2;
  });
  observer.observe(parent);
}, { flush: 'post' });
onUnmounted(() => observer?.disconnect());
// full: diagram with stage names in the free margin. compact: when the margin is too small (browser zoom 125%+,
// smaller laptops) the diagram alone, and the chat is padded so it gets its own gutter. none: phones, narrow chat
// beside an open whiteboard: the chat keeps all the space.
const RAIL_WIDTH = 132;
const COMPACT_MIN_WIDTH = 640;
const COMPACT_GUTTER = 56;
const mode = computed<'full' | 'compact' | 'none'>(() =>
  margin.value >= RAIL_WIDTH ? 'full' : width.value >= COMPACT_MIN_WIDTH ? 'compact' : 'none'
);
const emit = defineEmits<{ (e: 'gutter', px: number): void }>();
watch(() => (visible.value && mode.value === 'compact' ? COMPACT_GUTTER : 0), px => emit('gutter', px), { immediate: true });
</script>

<template>
  <div v-if="visible" ref="root" class="absolute left-3 top-1/2 -translate-y-1/2 z-10 text-slate-400 select-none" :title="hint">
    <div v-if="mode !== 'none'" :class="mode === 'full' ? 'w-24' : 'w-10'">
      <div class="relative h-[240px]">
        <svg viewBox="0 0 40 240" class="absolute left-0 top-0 w-10 h-[240px]" role="img" :aria-label="t('dd.title')">
          <polygon
            v-for="s in STAGES"
            :key="s.key"
            :points="s.points"
            stroke-width="1"
            :class="stage?.key === s.key ? 'fill-sky-500/30 stroke-sky-400' : 'fill-transparent stroke-slate-600'"
          />
          <circle
            v-for="n in NODES"
            :key="n.y"
            cx="20"
            :cy="n.y"
            r="3.5"
            stroke-width="1.5"
            :class="n.reached() ? 'fill-emerald-500 stroke-emerald-500' : 'fill-slate-950 stroke-slate-500'"
          >
            <title>{{ t(n.label) }}</title>
          </circle>
        </svg>
        <span
          v-for="s in (mode === 'full' ? STAGES : [])"
          :key="s.key"
          class="absolute left-12 -translate-y-1/2 text-[11px] whitespace-nowrap"
          :class="stage?.key === s.key ? 'text-sky-300 font-semibold' : ''"
          :style="{ top: `${s.y}px` }"
        >{{ t(s.label) }}</span>
      </div>
      <!-- Scrolled up: the time of the chat part this stage belongs to -->
      <p v-if="viewTime" class="mt-1 text-[10px] font-mono text-slate-500">{{ viewTime }}</p>
    </div>
  </div>
</template>
