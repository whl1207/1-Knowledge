<template>
  <div class="cua-panel scoll">
    <div class="cua-head">
      <div class="cua-title"><i class="fa fa-desktop"></i><span>{{ zh ? '电脑操作' : 'Computer Use' }}</span></div>
      <button class="cua-icon-btn" :title="zh ? '刷新' : 'Refresh'" @click="load"><i class="fa fa-refresh" :class="{ 'fa-spin': loading }"></i></button>
    </div>
    <div v-if="!rootId" class="cua-empty"><i class="fa fa-desktop"></i><span>{{ zh ? '当前会话还没有运行过智能体；运行后这里会显示应用授权与操作记录。' : 'Run an agent in this chat first; app grants and operation history will appear here.' }}</span></div>
    <div v-else-if="!state.available" class="cua-empty"><i class="fa fa-exclamation-circle"></i><span>{{ state.error || (zh ? '电脑操作当前不可用（仅 Windows / Linux 桌面版）' : 'Computer Use is unavailable (Windows / Linux desktop only)') }}</span></div>
    <template v-else>
      <div class="cua-toolbar">
        <button class="cua-btn" :class="{ danger: state.paused }" @click="togglePause"><i class="fa" :class="state.paused ? 'fa-play' : 'fa-pause'"></i> {{ state.paused ? (zh ? '恢复操作' : 'Resume') : (zh ? '暂停操作' : 'Pause') }}</button>
        <label class="cua-switch" :title="zh ? '允许模型在需要时请求真实系统鼠标键盘。开启不代表直接授权：本会话第一次系统键鼠操作会在对话中询问，拒绝后本次会话不再询问；重启或换会话后失效。关闭后模型无法使用真实键鼠，仍可使用无障碍树、invoke/setValue 与后台操作。' : 'Allow the model to request real system keyboard and mouse input. This switch alone does not grant it: the first system-input operation in a session asks for consent, a denial lasts for that session, and approval expires on restart or a new session. When off, accessibility and background operations remain available.'">
          <input type="checkbox" :checked="state.systemInputAllowed" @change="toggleSystemInput" />
          <span class="cua-switch-track"></span>
          <span>{{ zh ? '允许键鼠请求' : 'Allow input requests' }}</span>
        </label>
      </div>
      <div class="cua-hint">
        <template v-if="!state.systemInputAllowed">{{ zh ? '已禁止请求真实系统键鼠：Windows 文字输入/粘贴、滚轮与 Linux 坐标/键盘输入不可用；无障碍操作仍可用。' : 'System-input requests are disabled: Windows typing/paste and scrolling, and Linux coordinate/keyboard input are unavailable; accessibility operations still work.' }}</template>
        <template v-else-if="state.systemInputApproved">{{ zh ? '本会话已授权系统键鼠；仅当前会话有效，重启 AI-KM 或新会话后需要重新同意。' : 'Real system input is approved for this session only; restarting AI-KM or starting another session requires fresh consent.' }}</template>
        <template v-else>{{ zh ? '尚未授权真实键鼠：模型首次请求系统输入时会在对话中弹出授权，同意后 DSH 式流程会自动激活目标窗口并执行该次操作。' : 'Real system input is not approved yet: the first request shows a consent card in the conversation, then the DSH-style flow activates the target window and runs that operation.' }}</template>
      </div>
      <div class="cua-section-title">{{ zh ? '应用授权' : 'Application grants' }} <span>{{ state.grants.length }}</span></div>
      <div v-if="!state.grants.length" class="cua-hint">{{ zh ? '还没有授权任何应用。智能体调用 cua.getApp() 时会在对话中请求授权。' : 'No apps authorized yet. An approval card appears when the agent calls cua.getApp().' }}</div>
      <div v-for="g in state.grants" :key="g.appId" class="cua-grant-row" :class="g.decision">
        <i class="fa" :class="g.decision === 'allow' ? 'fa-check-circle' : 'fa-ban'"></i>
        <span class="cua-grow" :title="g.appId"><span class="cua-name">{{ g.appName }}</span><span class="cua-sub">{{ g.decision === 'allow' ? (zh ? '允许' : 'Allowed') : (zh ? '拒绝' : 'Denied') }} · {{ g.scope === 'always' ? (zh ? '始终' : 'Always') : (zh ? '此会话' : 'This session') }}</span></span>
        <button class="cua-link-btn" :title="zh ? '撤销/清除这条授权决定' : 'Revoke this grant'" @click="revoke(g)">{{ zh ? '撤销' : 'Revoke' }}</button>
      </div>
      <div class="cua-section-title">{{ zh ? '最近操作' : 'Recent operations' }} <span>{{ state.recent.length }}</span></div>
      <div v-if="!state.recent.length" class="cua-hint">{{ zh ? '暂无操作记录' : 'No operations yet' }}</div>
      <div v-for="(r, i) in state.recent.slice(0, 30)" :key="i" class="cua-op-row" :class="{ fail: !r.ok }" :title="r.detail || ''">
        <i class="fa" :class="r.ok ? 'fa-circle-o' : 'fa-exclamation-triangle'"></i>
        <span class="cua-grow"><span class="cua-name">{{ r.method }}<template v-if="r.appName"> · {{ r.appName }}</template></span><span class="cua-sub">{{ timeLabel(r.at) }}<template v-if="r.detail"> · {{ r.detail }}</template></span></span>
      </div>
    </template>
  </div>
</template>

<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { ElMessage } from 'element-plus'
import { emptyCuaState, getCuaState, revokeCuaApp, setCuaPaused, setCuaSystemInput, type CuaGrant, type CuaState } from '@/lib/cuaClient'

const props = defineProps<{ rootId: string; zh: boolean }>()
const state = ref<CuaState>(emptyCuaState(props.rootId))
const loading = ref(false)
let timer: ReturnType<typeof setInterval> | null = null

const load = async () => {
  if (!props.rootId) { state.value = emptyCuaState(''); return }
  loading.value = true
  try { state.value = await getCuaState(props.rootId) } catch (e: any) { state.value = { ...emptyCuaState(props.rootId), error: e?.message || String(e) } } finally { loading.value = false }
}
const togglePause = async () => {
  try { await setCuaPaused(props.rootId, !state.value.paused); await load() } catch (e: any) { ElMessage.error(e?.message || String(e)) }
}
const toggleSystemInput = async () => {
  const next = !state.value.systemInputAllowed
  try {
    await setCuaSystemInput(next); await load()
    ElMessage[next ? 'success' : 'info'](next
      ? (props.zh ? '已允许模型请求系统键鼠：首次使用时会在对话中询问，不会自动授予真实键鼠' : 'The model may now request system input; the first use asks for consent and is never granted silently')
      : (props.zh ? '已禁止模型请求系统键鼠：真实鼠标键盘、Windows 文字输入/粘贴与滚轮不可用；无障碍操作仍可用' : 'System-input requests are disabled: real mouse/keyboard, Windows typing/paste and scrolling are unavailable; accessibility operations still work'))
  } catch (e: any) { ElMessage.error(e?.message || String(e)) }
}
const revoke = async (g: CuaGrant) => {
  try { state.value = await revokeCuaApp(props.rootId, g.appId) } catch (e: any) { ElMessage.error(e?.message || String(e)) }
}
const timeLabel = (at: number): string => {
  try { return new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }) } catch { return '' }
}
watch(() => props.rootId, () => { void load() })
onMounted(() => { void load(); timer = setInterval(() => { void load() }, 2000) })
onBeforeUnmount(() => { if (timer) clearInterval(timer) })
</script>

<style scoped>
.cua-panel { height: 100%; overflow-y: auto; padding: 10px 12px 18px; box-sizing: border-box; font-size: 12px; color: var(--fontColor); }
.cua-head { display: flex; align-items: center; justify-content: space-between; margin-bottom: 8px; }
.cua-title { display: flex; align-items: center; gap: 6px; font-weight: 600; }
.cua-icon-btn, .cua-link-btn { border: 0; background: transparent; color: var(--fontColor); cursor: pointer; padding: 3px 5px; }
.cua-icon-btn:hover, .cua-link-btn:hover { color: var(--fontActiveColor); }
.cua-empty { display: flex; flex-direction: column; align-items: center; gap: 8px; padding: 28px 12px; text-align: center; opacity: .72; line-height: 1.5; }
.cua-empty i { font-size: 22px; opacity: .5; }
.cua-toolbar { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; padding-bottom: 8px; border-bottom: 1px solid var(--borderColor); }
.cua-btn { display: inline-flex; align-items: center; gap: 5px; height: 26px; padding: 0 9px; border: 1px solid var(--borderColor); border-radius: 5px; background: transparent; color: var(--fontColor); cursor: pointer; font-size: 12px; }
.cua-btn:hover { border-color: var(--fontActiveColor); color: var(--fontActiveColor); }
.cua-btn.danger { color: #d35400; border-color: #d35400; }
.cua-switch { display: inline-flex; align-items: center; gap: 5px; cursor: pointer; user-select: none; }
.cua-switch input { display: none; }
.cua-switch-track { width: 27px; height: 15px; border-radius: 10px; background: var(--borderColor); position: relative; transition: background .15s; }
.cua-switch-track::after { content: ''; position: absolute; width: 11px; height: 11px; left: 2px; top: 2px; border-radius: 50%; background: var(--menuColor); transition: transform .15s; }
.cua-switch input:checked + .cua-switch-track { background: #e67e22; }
.cua-switch input:checked + .cua-switch-track::after { transform: translateX(12px); }
.cua-section-title { display: flex; justify-content: space-between; margin: 12px 0 4px; font-size: 11px; opacity: .62; }
.cua-hint { opacity: .6; line-height: 1.5; padding: 5px 2px; }
.cua-grant-row, .cua-op-row { display: flex; align-items: flex-start; gap: 7px; padding: 5px 2px; border-bottom: 1px solid color-mix(in srgb, var(--borderColor) 55%, transparent); }
.cua-grant-row > i, .cua-op-row > i { margin-top: 2px; opacity: .72; }
.cua-grant-row.allow > i { color: #27ae60; opacity: 1; }
.cua-grant-row.deny > i, .cua-op-row.fail > i { color: #d35400; opacity: 1; }
.cua-grow { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 1px; }
.cua-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.cua-sub { opacity: .58; font-size: 11px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.cua-link-btn { font-size: 11px; padding: 0 3px; opacity: .72; }
</style>
