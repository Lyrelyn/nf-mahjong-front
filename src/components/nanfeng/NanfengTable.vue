<script setup lang="ts">
// 南丰牌桌：复用现有 `GameTableHud`（含 Three.js 牌桌、主题、动作表现），
// 只做两件事——把南丰状态投影成 HUD 要的视图、把 HUD 的事件翻成引擎动作。
//
// 规则判定、合法动作集合都由运行时提供；这里不判断任何牌型。
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import GameTableHud from '../table/GameTableHud.vue'
import { useAudio, useEffectPlayer } from '../../game/core/presentation/useAudio'
import { toCode } from '../../game/nanfeng/tileCodec'
import { projectToTable, tileOfHandIndex } from '../../game/nanfeng/projectToTable'
import { seatText, tileText } from '../../game/nanfeng/tileText'
import { useNanfengMatch, type NanfengMatchApi } from '../../game/nanfeng/useNanfengMatch'
import { fanText } from './fanText'
import type { TableThemeName } from '../table/three/tableTheme'

const props = withDefaults(defineProps<{
  autoPlay?: boolean
  seed?: number
  maCount?: number
  /** 5 人轮换的花名册（5 个名字，第一个是你）；不给就是固定 4 人局。 */
  roster?: readonly string[]
  /** 牌桌主题（由大厅顶栏切换，五个主题都沿用旧表现）。 */
  themeName?: TableThemeName
  /**
   * 由外部提供的对局 API：联机时是房主/客机的实现，为 `undefined` 时自己开一局单机。
   * 两边实现的是同一个 `NanfengMatchApi`，所以牌桌本身不区分单机与联机。
   */
  game?: NanfengMatchApi
}>(), { themeName: 'jade' })

/** 回大厅：本场作废（单机没有"座位保留"这回事，重进就是新的一场）。 */
const emit = defineEmits<{ returnLobby: [] }>()

// 洗牌的熵放在 UI 层：`src/game/nanfeng/**` 是纯净层，不许取时钟。
const seed = props.seed ?? Date.now() % 100000
// 音频层由 NanfengApp（页面根）建立 —— 顶栏的声音开关要用它。这里只取它提供的播放器；
// 万一牌桌被单独挂载（没有上层音频层）才自己建一套，否则会出现两层 BGM。
const injectedPlayer = useEffectPlayer()
const localAudio = injectedPlayer === null ? useAudio() : null
const playEffect = injectedPlayer ?? localAudio?.playEffect ?? (() => {})
// 联机时对局 API 由外部注入；只有单机才自己开一局。
const localGame = props.game === undefined
  ? useNanfengMatch({
      autoPlay: props.autoPlay,
      seed,
      maCount: props.maCount,
      roster: props.roster,
      playSound: playEffect,
    })
  : null
const game: NanfengMatchApi = props.game ?? localGame!
const snap = game.snapshot

/**
 * 手机上的出牌手势：**第一下点起来，再点一下打出去**。
 *
 * 旧表现是"双击出牌"——第二次必须在 360ms 内，慢一点就变成"点了没反应"。
 * 这里把"哪张牌被点起来了"记在本地：点同一张的第二次（不管隔多久）就打出去，
 * 点别的牌则换成把它点起来。
 */
const selected = ref(-1)

function onSelectTile(index: number) {
  if (selected.value === index) {
    onDiscard(index)
    selected.value = -1
    return
  }
  selected.value = index
}

/**
 * 出牌 / 鸣牌倒计时。
 *
 * 快照里只有"那一帧还剩几秒"（`turnSecondsLeft`），服务端不会每秒推帧 —— 所以在本地按秒递减：
 * 每收到一帧重新以服务端为准（`turnBase.at = 收到时刻`），中间靠一个 250ms 的钟自己数。
 * 这样两边不会越走越偏：慢了就追上来，快了下一次快照也会校正。
 */
const turnClock = ref(Date.now())
const turnBase = ref({ at: Date.now(), left: 0 })
watch(() => snap.value.turnSecondsLeft, (left) => {
  turnBase.value = { at: Date.now(), left: typeof left === 'number' ? left : 0 }
}, { immediate: true })
const turnSeconds = computed(() => {
  const { at, left } = turnBase.value
  if (left <= 0) return 0
  return Math.max(0, Math.ceil(left - (turnClock.value - at) / 1000))
})
let turnClockTimer: ReturnType<typeof setInterval> | null = null
onMounted(() => { turnClockTimer = setInterval(() => { turnClock.value = Date.now() }, 250) })
onBeforeUnmount(() => { if (turnClockTimer !== null) clearInterval(turnClockTimer); turnClockTimer = null })

const view = computed(() => ({ ...projectToTable(snap.value, selected.value), turnSeconds: turnSeconds.value }))

// 轮次/窗口一变，之前点起来的那张就不该还立着。
watch(() => `${snap.value.pending?.kind ?? ''}@${snap.value.pending?.seat ?? -1}:${snap.value.turn}`, () => {
  selected.value = -1
})

// `?debug=1` 时显示投影/状态的关键数字：判断"没牌"是投影没给，还是 3D 没画。
const showDebug = new URLSearchParams(window.location.search).get('debug') === '1'
const debugText = computed(() => {
  const s = snap.value
  const projected = view.value
  return [
    `humanSeat=${s.humanSeat}`,
    `view=${s.viewSeat}`,
    `own.tiles=${s.own.tiles.length}`,
    `own.drawn=${s.own.drawn ?? '-'}`,
    `players[0].hand=${projected.players[0]?.hand.length ?? -1}`,
    `players[0].ctc=${projected.players[0]?.concealedTileCount ?? '-'}`,
    `phase=${projected.phase}`,
    `opening=${s.opening?.stage ?? '-'}`,
    `dealt=${s.dealtCount === null ? 'full' : s.dealtCount}`,
    `anim=${s.dealAnimation.playerIndex}/${s.dealAnimation.count}`,
    `isUserTurn=${projected.isUserTurn}`,
    `pending=${s.pending ? `${s.pending.kind}@${s.pending.seat}` : '-'}`,
    `outcome=${s.outcome?.kind ?? '-'}`,
    `dealer=${s.dealer}`,
    `deltas=${s.settle ? s.settle.deltas.join(',') : '-'}`,
    `detail=${s.settle ? s.settle.detail.length : '-'}`,
    `wall=${s.wallCount}`,
    `ma=${s.ma.count}/${s.ma.delta}/${s.ma.score}`,
  ].join(' | ')
})

// 进桌即开局。漏了这一行就是"牌桌渲染出来了但没有任何牌"——快照停在初始状态，
// 手牌/牌墙/弃牌全是空的。
onMounted(() => {
  // 联机（服务端权威）时引擎在外面：把本组件的播放器交给它，这样出牌/碰杠/胡/开局才有声。
  game.setSoundSink?.(playEffect)
  game.start()
})

function onDiscard(index: number) {
  const tile = tileOfHandIndex(snap.value, index)
  if (tile !== null) game.discard(tile)
}

/** HUD 的杠按钮只给"哪张牌"，具体是暗杠还是补杠由运行时的选项决定。 */
function onGang(tile: string) {
  const code = toCode(tile as never)
  const pending = snap.value.pending
  const option = pending?.options.find(
    (item) => (item.type === 'AN_GANG' || item.type === 'BU_GANG') && item.tile === code,
  )
  if (option !== undefined) game.submit(option.type)
}

function onHu() { game.submit('HU') }
function onPeng() { game.submit('PENG') }
function onGangFromDiscard() { game.submit('MING_GANG') }
function onPass() { game.submit('PASS') }

const outcomeTitle = computed(() => {
  const outcome = snap.value.outcome
  if (outcome?.kind === 'HUANG_ZHUANG') return '荒庄（庄家赔每家 1 分）'
  const winners = outcome?.kind === 'HU' ? outcome.winners : []
  if (winners.length === 0) return '本局结束'
  const names = winners.map((winner) => nameOf(winner.seat))
  // 自摸 / 点炮要分开说：一炮多响里只要有一家是点炮，就按点炮写，并把放炮的人也点出来。
  const allZimo = winners.every((winner) => winner.zimo)
  const loser = outcome?.kind === 'HU' ? outcome.loserSeat : null
  const who = `${names.join('、')} ${allZimo ? '自摸' : '胡牌'}`
  return !allZimo && loser !== null ? `${who} · ${nameOf(loser)} 点炮` : who
})

/** 座位显示名：5 人换座之后名字才是稳定身份（"本家/下家"会随换座变）。 */
function nameOf(seat: number): string {
  return snap.value.seatNames[seat] ?? seatText(seat, snap.value.humanSeat, snap.value.seats.length)
}

/** 轮空观战时点头像 → 视角切到那一家。 */
function onSelectSeat(seat: number) {
  game.setViewSeat(seat)
}

/** 买码席上"指向谁"的文字：码牌方位是相对庄家算的，所以庄家额外标一下。 */
function maTargetText(seat: number): string {
  const name = nameOf(seat)
  return seat === snap.value.dealer ? `${name}（庄）` : name
}

/** 带符号的分数：`+3` / `-2` / `0`。 */
function signed(value: number): string {
  return value > 0 ? `+${value}` : `${value}`
}

/** 码牌局中不公开，`tiles === null` 表示还没到结算。 */
const maRevealed = computed(() => snap.value.ma.tiles !== null)

/**
 * 本局杠分（开杠即入账、荒庄也保留）。
 *
 * 结算里的 `settle.deltas` **只算胡牌**，有杠的局光看分差会对不上账 —— 所以单独列出来。
 */
const gangLines = computed(() =>
  (snap.value.roundGangScore ?? [])
    .map((score, seat) => ({ seat, score }))
    .filter((item) => item.score !== 0))

/**
 * 局间「继续」：点一次就发 ready，之后按钮置灰等开局。
 *
 * 服务端 60 秒兜底会自己开，所以点了没反应也不会卡死；`secondsLeft` 由快照带下来，
 * 直接当倒计时用（服务端每次广播都会刷）。
 */
const continueSent = ref(false)
const continueLabel = computed(() => {
  if (snap.value.matchFinished) return '再来一场'
  const wait = snap.value.interlude
  if (wait?.pending !== true) return '下一局'
  return continueSent.value ? `已准备（${wait.secondsLeft} 秒）` : `继续（${wait.secondsLeft} 秒）`
})
function onContinue(): void {
  if (continueSent.value) return
  continueSent.value = true
  game.nextRound()
}
watch(() => snap.value.status, (status) => { if (status !== 'round-over') continueSent.value = false })


/** 买码席可以收起（有些人嫌它挡牌桌右上角）；收起后留一个小「码」按钮点回来。 */
const maHidden = ref(false)
const hasMaSeat = computed(() => snap.value.ma.count > 0 || snap.value.ma.buyerName !== '')

/**
 * 浏览器全屏：手机上地址栏会占掉一条，全屏后牌桌能顶到屏幕边。
 * iOS Safari 的 iPhone 不支持元素全屏，会抛错——静默忽略，按钮保持原样。
 */
const isFullscreen = ref(false)
function syncFullscreen() {
  isFullscreen.value = document.fullscreenElement !== null
}
async function toggleFullscreen() {
  try {
    if (document.fullscreenElement === null) await document.documentElement.requestFullscreen()
    else await document.exitFullscreen()
  } catch {
    // 不支持就算了
  }
  syncFullscreen()
}
onMounted(() => document.addEventListener('fullscreenchange', syncFullscreen))
onBeforeUnmount(() => document.removeEventListener('fullscreenchange', syncFullscreen))
</script>

<template>
  <div class="nf-hud">
    <div class="has-three-scene">
      <GameTableHud
        v-bind="view"
        :theme-name="themeName"
        :seats-selectable="snap.humanSeat < 0"
        @discard="onDiscard"
        @gang="onGang"
        @hu="onHu"
        @peng="onPeng"
        @gang-from-discard="onGangFromDiscard"
        @pass="onPass"
        @select-seat="onSelectSeat"
        @select-tile="onSelectTile"
        @clear-selection="selected = -1"
      />
    </div>

    <div v-if="snap.lastError" class="nf-error">
      <strong>对局已停止</strong>
      <span>{{ snap.lastError }}</span>
      <button class="nf-next" @click="game.start()">重开一局</button>
    </div>

    <!-- 第 5 个参与者：买码位（5 人换座时就是本局轮空的那个人）。码牌局中不公开，局末才翻面。 -->
    <section v-if="hasMaSeat && !maHidden" class="nf-ma">
      <button class="nf-ma-close" type="button" aria-label="隐藏买码" title="隐藏买码" @click="maHidden = true">×</button>
      <header class="nf-ma-head">
        <span class="nf-ma-badge">码</span>
        <span class="nf-ma-name">
          {{ snap.ma.isHumanBuyer ? '你' : snap.ma.buyerName || '买码位' }}
          <small v-if="snap.ma.isHumanBuyer">· 本局轮空，买码观战</small>
        </span>
        <span class="nf-ma-count">{{ snap.ma.count }} 张</span>
      </header>
      <div v-if="snap.ma.count > 0" class="nf-ma-tiles">
        <template v-if="maRevealed">
          <span
            v-for="(item, index) in snap.ma.detail"
            :key="index"
            class="nf-ma-tile"
            :class="{ 'is-plus': item.delta > 0, 'is-minus': item.delta < 0 }"
          >
            <b>{{ tileText(item.tile) }}</b>
            <i>{{ maTargetText(item.seat) }}</i>
            <em>{{ signed(item.delta) }}</em>
          </span>
        </template>
        <template v-else>
          <span v-for="n in snap.ma.count" :key="n" class="nf-ma-back" aria-label="码牌（未翻开）"></span>
        </template>
      </div>
      <footer class="nf-ma-foot">
        <template v-if="snap.ma.count === 0">本局不买码</template>
        <template v-else-if="maRevealed">本局 {{ signed(snap.ma.delta) }}</template>
        <template v-else>局末翻开</template>
        <em v-if="snap.ma.isHumanBuyer" class="nf-ma-hint">· 点头像可切视角</em>
      </footer>
    </section>

    <button
      v-if="hasMaSeat && maHidden"
      class="nf-ma-restore"
      type="button"
      aria-label="显示买码"
      title="显示买码"
      @click="maHidden = false"
    >码</button>

    <div v-if="showDebug" class="nf-debug">{{ debugText }}</div>

    <section v-if="snap.status === 'round-over'" class="nf-settle">
      <h3>{{ outcomeTitle }}</h3>
      <ul v-if="snap.settle" class="nf-detail">
        <li v-for="(item, index) in snap.settle.detail" :key="index">
          <span>{{ nameOf(item.seat) }} · {{ fanText(item.tags) }}</span>
          <span>
            {{ item.zimo ? '自摸' : '点炮' }} · {{ item.fan }} 炮（单家 {{ item.unit }}）→ +{{ item.income }}
          </span>
        </li>
      </ul>
      <!-- 杠分单列：`deltas` 只算胡牌，有杠的局不加这一段就对不上账（直杠 2 / 补杠 1 / 暗杠 2） -->
      <ul v-if="gangLines.length" class="nf-detail nf-gang">
        <li v-for="item in gangLines" :key="`gang-${item.seat}`">
          <span>{{ nameOf(item.seat) }} · 本局杠分</span>
          <span>{{ signed(item.score) }}</span>
        </li>
      </ul>
      <div class="nf-deltas">
        <span v-for="(delta, seat) in snap.settle?.deltas ?? []" :key="seat">
          {{ nameOf(seat) }}：{{ signed(delta) }}
        </span>
        <span v-if="snap.ma.buyerName || snap.ma.count > 0" class="nf-ma-total">
          {{ snap.ma.isHumanBuyer ? '你（买码）' : (snap.ma.buyerName || '买码位') }}：{{ signed(snap.ma.delta) }}
        </span>
      </div>
      <ul v-if="snap.ma.count > 0 && snap.ma.detail.length > 0" class="nf-detail nf-ma-detail">
        <li v-for="(item, index) in snap.ma.detail" :key="`ma-${index}`">
          <span>码牌 {{ tileText(item.tile) }} → {{ maTargetText(item.seat) }}</span>
          <span>{{ signed(item.delta) }}</span>
        </li>
      </ul>
      <p class="nf-note">牌墙剩余 {{ snap.wallCount }} 张 · 本局最后一打：{{ snap.lastDiscard ? tileText(snap.lastDiscard.tile) : '—' }}</p>
      <p v-if="gangLines.length" class="nf-note">总账 = 胡牌分差 + 上列杠分（杠分开杠即入账，荒庄也保留）</p>
      <div class="nf-settle-actions">
        <!-- 标签分两种：整场打完是「再来一场」（重新开局），局间是「下一局」。
             服务端目前结算完会自己开下一局（`_begin_round`），所以这个按钮要么来不及点、
             要么点在被服务端忽略的 ready 上 —— 一旦后端改成"全员 ready 才开下一局"，
             这里不用再动。 -->
        <button class="nf-next" :disabled="continueSent" @click="onContinue">{{ continueLabel }}</button>
        <button class="nf-back" @click="emit('returnLobby')">返回大厅</button>
      </div>
    </section>

    <!-- 对局中也能回大厅（本场作废，单机没有座位保留这回事）。 -->
    <button class="nf-lobby-link" type="button" @click="emit('returnLobby')">← 大厅</button>
  </div>
</template>

<style scoped>
.nf-hud { position: absolute; inset: 0; }
.nf-error {
  position: fixed; left: 50%; top: calc(var(--safe-top) + var(--topbar-height) + 10px); transform: translateX(-50%); z-index: 70;
  display: flex; gap: 12px; align-items: center; max-width: calc(100vw - 32px);
  padding: 10px 14px; border-radius: 10px; font-size: 13px;
  background: rgba(120, 24, 24, 0.94); border: 1px solid rgba(255, 160, 160, 0.6); color: #ffe8e8;
}
.nf-debug {
  position: fixed; left: 8px; top: calc(var(--safe-top) + var(--topbar-height) + 8px); z-index: 60; max-width: calc(100vw - 16px);
  font: 12px/1.5 ui-monospace, Menlo, Consolas, monospace; color: #d9f2e6;
  background: rgba(0, 0, 0, 0.72); border: 1px solid rgba(255, 255, 255, 0.18);
  border-radius: 6px; padding: 6px 8px; pointer-events: none; white-space: normal;
}
.nf-settle {
  position: fixed; left: 50%; bottom: 24px; transform: translateX(-50%); z-index: 40;
  width: min(560px, calc(100vw - 32px)); padding: 16px 18px; border-radius: 12px;
  background: rgba(8, 24, 20, 0.94); color: #e9f4ef; border: 1px solid rgba(255, 212, 121, 0.4);
  box-shadow: 0 12px 40px rgba(0, 0, 0, 0.45);
}
.nf-settle h3 { margin: 0 0 10px; font-size: 16px; color: #ffe6ad; }
.nf-detail { margin: 0; padding-left: 18px; font-size: 13px; }
.nf-detail li { display: flex; justify-content: space-between; gap: 16px; }
/* 杠分：用金色跟胡牌分差区分开（同一个面板里两组数不能看起来像一回事）。 */
.nf-gang { margin-top: 8px; color: #e3b948; }
.nf-gang span:last-child { font-weight: 700; }
.nf-next-hint { font-size: 12px; color: #9fc0b3; align-self: center; }
.nf-deltas { display: flex; flex-wrap: wrap; gap: 14px; margin: 12px 0; font-size: 14px; }
.nf-note { margin: 0 0 10px; font-size: 12px; color: #9fc0b3; }
.nf-next {
  min-width: 96px; min-height: 40px; padding: 8px 18px; border-radius: 8px; cursor: pointer; font-size: 15px;
  border: 1px solid #ffd479; background: rgba(255, 212, 121, 0.16); color: #ffe6ad;
}
.nf-settle-actions { display: flex; gap: 10px; flex-wrap: wrap; }
.nf-back {
  min-width: 96px; min-height: 40px; padding: 8px 18px; border-radius: 8px; cursor: pointer; font-size: 14px;
  border: 1px solid rgba(255, 255, 255, 0.28); background: rgba(255, 255, 255, 0.06); color: #cfe6dc;
}
.nf-back:hover { background: rgba(255, 255, 255, 0.14); }
/* 对局中的"回大厅"：低调放在左下角，别抢牌桌的视觉重心 */
.nf-lobby-link {
  position: fixed; left: 12px; bottom: 12px; z-index: 46;
  padding: 6px 12px; border-radius: 8px; cursor: pointer; font-size: 12px;
  border: 1px solid rgba(255, 255, 255, 0.18); background: rgba(8, 24, 20, 0.62); color: #9fc0b3;
}
.nf-lobby-link:hover { color: #ffe6ad; border-color: rgba(255, 212, 121, 0.5); }
/* 买码席（第 5 个参与者）：浮在右上角，不动 HUD 的 4 座布局 */
.nf-ma {
  /* 顶栏（主题/声音/规则）占了顶部一条，买码席让开它 */
  position: fixed; right: 16px; top: calc(var(--safe-top) + var(--topbar-height) + 10px); z-index: 45;
  /* 纯展示：不吃点击，避免挡住牌桌/HUD 上的按钮 */
  pointer-events: none;
  width: min(216px, calc(100vw - 32px)); padding: 10px 12px; border-radius: 10px;
  background: rgba(8, 24, 20, 0.86); color: #e9f4ef; font-size: 12px;
  border: 1px solid rgba(255, 212, 121, 0.28); box-shadow: 0 8px 24px rgba(0, 0, 0, 0.35);
}
.nf-ma-head { display: flex; align-items: center; gap: 6px; margin-bottom: 8px; }
.nf-ma-badge {
  width: 22px; height: 22px; border-radius: 50%; display: grid; place-items: center;
  background: rgba(255, 212, 121, 0.18); border: 1px solid rgba(255, 212, 121, 0.45);
  color: #ffe6ad; font-size: 12px; font-weight: 700;
}
.nf-ma-name { flex: 1; font-size: 13px; color: #ffe6ad; }
.nf-ma-count { color: #9fc0b3; }
.nf-ma-tiles { display: flex; flex-wrap: wrap; gap: 6px; min-height: 36px; }
.nf-ma-back {
  width: 26px; height: 36px; border-radius: 4px;
  background: linear-gradient(160deg, #2d5b4a, #16352c);
  border: 1px solid rgba(255, 255, 255, 0.22);
  box-shadow: inset 0 0 0 2px rgba(255, 255, 255, 0.06);
}
.nf-ma-tile {
  display: grid; place-items: center; gap: 1px; padding: 3px 6px; border-radius: 6px; min-width: 46px;
  background: rgba(255, 255, 255, 0.08); border: 1px solid rgba(255, 255, 255, 0.16);
}
.nf-ma-tile b { font-size: 13px; font-weight: 600; }
.nf-ma-tile i { font-style: normal; font-size: 10px; color: #9fc0b3; }
.nf-ma-tile em { font-style: normal; font-size: 11px; }
.nf-ma-tile.is-plus em { color: #8fe0a8; }
.nf-ma-tile.is-minus em { color: #ff9b9b; }
.nf-ma-foot { margin-top: 8px; color: #9fc0b3; }
.nf-ma-hint { font-style: normal; color: #ffe6ad; }
.nf-ma-name small { margin-left: 4px; font-size: 10px; color: #9fc0b3; font-weight: 400; }
.nf-ma-total { color: #ffe6ad; }
.nf-ma-close {
  position: absolute; top: 4px; right: 4px;
  width: 22px; height: 22px; padding: 0; border-radius: 6px; cursor: pointer;
  border: 1px solid rgba(255, 255, 255, 0.18); background: rgba(0, 0, 0, 0.2); color: #9fc0b3;
  font-size: 14px; line-height: 1;
  /* 卡片本身 pointer-events: none（不吃牌桌点击），关闭按钮要单独放开 */
  pointer-events: auto;
}
.nf-ma-close:hover { color: #ffe6ad; border-color: rgba(255, 212, 121, 0.5); }
.nf-ma-restore {
  position: fixed; right: 16px; top: calc(var(--safe-top) + var(--topbar-height) + 10px); z-index: 45;
  width: 30px; height: 30px; padding: 0; border-radius: 50%; cursor: pointer;
  border: 1px solid rgba(255, 212, 121, 0.45); background: rgba(8, 24, 20, 0.86); color: #ffe6ad;
  font-size: 12px; font-weight: 700;
}
.nf-ma-restore:hover { background: rgba(255, 212, 121, 0.2); }
.nf-ma-detail li span:last-child { color: #ffe6ad; }
</style>
