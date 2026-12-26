// 南丰 × 自有 WS 后端（`nf-mahjong-backend`）的对局客户端。
//
// 与 `useNanfengGuest` 同形：**收快照 → 渲染，动作 → 发出去**，实现同一个 `NanfengMatchApi`，
// 所以 `NanfengTable` 不用区分单机 / VibeHub P2P / WS。
//
// 和 P2P 的差别（都来自后端实测，见 `docs/nanfeng-online-integration-plan.md` §10）：
//   1. 权威在服务端，本端**不做任何规则判断**，非法动作由服务端回 `{kind:'error'}`；
//   2. 快照带 `seq`，`seq <= lastAppliedSeq` 直接丢（重连补发/重放）；
//   3. 事件帧（`discard_bc` / `meld_bc` / `settle` / `draw` …）**全部忽略** ——
//      每次状态变化服务端都会跟一份新快照，只吃快照不会掉状态；
//   4. 开局、换局、掉线代打都由服务端驱动，本端 `start()` / `nextRound()` 是空操作。
//
// 传输不在这里：调用方把 WS 收到的消息喂给 `receive(raw)`，把 `send(message)`
// 接到 `roomSocket.send`。这样这层可以在 node 里直接单测。
import { shallowRef } from 'vue'
import {
  createEmptyNanfengSnapshot,
  type NanfengMatchApi,
  type NanfengSnapshot,
} from '../useNanfengMatch'
import { wsSnapshotToNanfeng, type WsSnapshotPayload } from './wsSnapshot'
import { fromCode } from '../tileCodec'
import { tileAudioFile } from '../../core/rules/tiles'

export interface NanfengWsOptions {
  /** 本局座位名（首帧之前顶着用；收到快照后会被后端数据覆盖）。 */
  seatNames?: readonly string[]
  /** 发一条消息给服务端（调用方接 `roomSocket.send`）。 */
  send: (message: Record<string, unknown>) => void
  /**
   * 音效出口（与 `useNanfengMatch` 同一个签名）。
   *
   * WS 模式下引擎在服务端，没有 `GameEvent` 可播，所以靠**快照差分**判断该响什么：
   * 新牌进牌河 = 出牌、副露变多 = 碰/杠、结算出现 = 胡、自己摸到新牌 = 摸牌。
   */
  playSound?: (name: string, volume?: number) => void
}

export interface NanfengWsGame {
  api: NanfengMatchApi
  /** 把服务端发来的一帧喂进来（非 `state_snapshot` 会被忽略）。 */
  receive: (raw: unknown) => void
  /** 已应用到第几帧：调试/测试用。 */
  lastAppliedSeq: () => number
  /** 最近一次服务端返回的错误（`{kind:'error'}`）；没有则为 null。 */
  lastError: () => string | null
  /**
   * 后补音效出口：牌桌挂载时把自己的播放器塞进来。
   *
   * 比"从页面根组件一路传下来"可靠——`NanfengTable` 本来就是音频的消费方，
   * 单机时它也是这么取的，两边行为一致。重复调用以最后一次为准。
   */
  setSoundSink: (sink: (name: string, volume?: number) => void) => void
}

function isSnapshotFrame(raw: unknown): raw is WsSnapshotPayload & { kind: string } {
  return typeof raw === 'object' && raw !== null
    && (raw as { kind?: unknown }).kind === 'state_snapshot'
    && typeof (raw as { seq?: unknown }).seq === 'number'
}

/**
 * `?debug=1`：把鸣牌窗口/待决动作打到控制台。
 *
 * 排查"该弹碰/胡没弹"时，**第一步要分清是服务端没给窗口，还是前端没渲染**：
 * 客户端只能看到 `claim.pending` 里有没有自己的座位 —— 这句话就能定案。
 */
const DEBUG_PENDING = typeof window !== 'undefined'
  && new URLSearchParams(window.location.search).get('debug') === '1'

/**
 * 最近 60 帧的关键字段（滚动覆盖，**无条件记录**）。
 *
 * 为什么不是只在 `?debug=1` 下记：这类"该弹没弹"的毛病一闪而过、极难复刻 —— 等发现不对劲时，
 * 那一帧早被后面的快照盖掉了。所以常态留一个环形缓冲，出问题时在控制台敲
 *
 *     copy(JSON.stringify(nfLog()))
 *
 * 就能把最近 60 帧（含每帧的 `claim`）整段拷出来发人。
 */
const FRAME_LOG_LIMIT = 60
interface FrameLogEntry {
  at: number
  seq: number
  phase: string
  turn: number
  humanSeat: number
  /** 服务端认为"谁该响应这张牌"（座位号）；没有鸣牌窗口时为 null。 */
  claimSeats: number[] | null
  /** `claimSeats` 里有没有我 —— false 就是"服务端没给我窗口"。 */
  mine: boolean
  claimOptions: string[] | null
  /** 前端最终映射出的待决动作：`'claim' | 'turn' | null`。 */
  pending: string | null
}
const frameLog: FrameLogEntry[] = []
if (typeof window !== 'undefined') {
  (window as Window & { nfLog?: () => FrameLogEntry[] }).nfLog = () => frameLog.slice()
}

export function useNanfengWsGame(options: NanfengWsOptions): NanfengWsGame {
  const snapshot = shallowRef<NanfengSnapshot>(
    createEmptyNanfengSnapshot(options.seatNames ?? ['本家', '下家', '对家', '上家']),
  )
  let sound = options.playSound ?? (() => {})
  let appliedSeq = -1
  let reqId = 0
  let lastError: string | null = null
  /** 开局音效只放一次（WS 模式没有本地开局演出，只能靠第一份真牌局快照触发）。 */
  let playedStart = false
  /** 本地假演：当前"已发到手上几张"；`null` = 演出结束（按真实手牌显示）。 */
  let revealed: number | null = null
  let revealTimer: ReturnType<typeof setInterval> | null = null

  /**
   * 本地补一段发牌动画：0 → 13 张，约 0.9 秒。
   *
   * 纯表现：不碰服务端状态，也不影响任何判定。演完 `revealed` 归 null，
   * 投影层就按真实手牌渲染（自摸那张仍然单独摆开）。
   */
  function startOpening(_dealer: number): void {
    if (revealTimer !== null) clearInterval(revealTimer)
    revealed = 0
    revealTimer = setInterval(() => {
      if (revealed === null) return
      revealed += 1
      const snap = snapshot.value
      snapshot.value = {
        ...snap,
        dealtCount: revealed,
        opening: { stage: 'deal', dice: snap.dice, thrower: snap.dealer, dealer: snap.dealer },
      }
      if (revealed >= 13) {
        if (revealTimer !== null) clearInterval(revealTimer)
        revealTimer = null
        revealed = null
        snapshot.value = { ...snapshot.value, dealtCount: null, opening: null }
      }
    }, 70)
  }
  /** 轮空观战时点头像选的镜头座位：纯本地表现，不会被快照覆盖。 */
  let spectatorView: number | null = null

  /**
   * 桌面动作字（碰 / 杠 / 胡）的序号与自动清除定时器。
   *
   * 单机由引擎事件直接给 cue，联机只有快照 —— 之前 `tableActionEvent` 恒为 null，
   * 于是**联机里别人碰、杠、胡都没有那张字牌飞出来的特效**（和单机手感差一大截）。
   */
  let cueSeq = 0
  let cueClearTimer: ReturnType<typeof setTimeout> | null = null
  function scheduleCueClear(): void {
    if (cueClearTimer !== null) clearTimeout(cueClearTimer)
    cueClearTimer = setTimeout(() => {
      cueClearTimer = null
      const snap = snapshot.value
      if (snap.tableActionEvent === null) return
      snapshot.value = { ...snap, tableActionEvent: null }
    }, 900)
  }

  function send(message: Record<string, unknown>): void {
    options.send(message)
  }

  /**
   * 靠快照差分补音效。
   *
   * 服务端只推快照，不发明细事件，所以只能比"上一帧 vs 这一帧"：
   * 牌河变长 → 出牌；副露变多 → 碰/杠；结算出现 → 胡；自己多了一张摸牌 → 摸牌。
   *
   * ⚠️ 音效文件名必须**真的在 `public/audio/` 里**。`playEffect` 找不到预载模板时会退回
   * `new Audio('audio/<name>')`，404 之后只触发一次 error 就被静默回收 —— 界面表现就是
   * "这个动作没声音"，很容易被当成逻辑没触发（实测踩过：写了 `discard.mp3` / `draw.mp3`，
   * 而真实文件叫 `dapai.mp3` / `deal.mp3`，于是只有 `gang.mp3` 响）。
   * 出牌报牌沿用单机口径：播**那张牌的名字**（`tileAudioFile`，如 `5m.mp3`），不是统一音效。
   */
  function playDiff(prev: NanfengSnapshot, next: NanfengSnapshot): void {
    const count = <T,>(list: readonly T[]): number => list.length
    const discards = (snap: NanfengSnapshot): number => snap.discards.reduce((sum, pile) => sum + count(pile), 0)
    const melds = (snap: NanfengSnapshot): number => snap.seats.reduce((sum, seat) => sum + count(seat.melds), 0)

    if (prev.status === 'playing' && next.status === 'round-over') {
      // 荒庄的 `settle.detail` 是空的（见 apply.test「荒庄也落进状态，且 detail 为空」）→ 不放胡牌音。
      // 胡牌按单机口径：全是自摸才 zimo，其余（含一炮多响里有点炮）放 hu。
      // 注意**不能**用 `next.outcome` 判断 —— WS 投影里 `outcome` 恒为 null（见 wsSnapshot.ts）。
      const lines = next.settle?.detail ?? []
      if (lines.length === 0) return
      sound(lines.every((line) => line.zimo) ? 'zimo.mp3' : 'hu.mp3')
      return
    }
    if (melds(next) > melds(prev)) {
      const last = next.seats.flatMap((seat) => seat.melds).slice(-1)[0]
      sound(last !== undefined && last.kind !== 'PENG' ? 'gang.mp3' : 'peng.mp3')
      return
    }
    if (discards(next) > discards(prev)) {
      const tile = next.lastDiscard === null ? null : tileAudioFile(fromCode(next.lastDiscard.tile))
      sound(tile ?? 'dapai.mp3')
      return
    }
    if (prev.own.drawn === null && next.own.drawn !== null) sound('deal.mp3')
  }

  function receive(raw: unknown): void {
    if (typeof raw === 'string') {
      try {
        receive(JSON.parse(raw) as unknown)
      } catch {
        // 坏包直接丢
      }
      return
    }
    if (typeof raw !== 'object' || raw === null) return

    const kind = (raw as { kind?: unknown }).kind
    if (kind === 'error') {
      const code = (raw as { code?: unknown }).code
      lastError = typeof code === 'string' ? code : 'ERROR'
      snapshot.value = { ...snapshot.value, lastError }
      return
    }
    if (kind === 'rejoin_err') {
      const code = (raw as { code?: unknown }).code
      lastError = typeof code === 'string' ? code : 'REJOIN_FAILED'
      snapshot.value = { ...snapshot.value, lastError }
      return
    }
    if (!isSnapshotFrame(raw)) return

    // 旧帧（重连补发 / 重放）直接丢
    if (raw.seq <= appliedSeq) return
    appliedSeq = raw.seq
    lastError = null

    // 观战时保留本地选的镜头；在桌上则永远从自己看出去。
    const viewerSeat = raw.viewer.kind === 'player' ? raw.viewer.seat : null
    const viewSeat = viewerSeat === null ? (spectatorView ?? undefined) : null

    // 开局演出（**本地假演**）：服务端一次就把 13/14 张全给你，没有"发牌过程"这回事。
    // 这里自己补一段 0→13 张的揭示动画 + 一声开局音，让进桌不是一个瞬间跳变。
    if (!playedStart && raw.phase !== 'LOBBY') {
      playedStart = true
      sound('game_start.mp3')
      startOpening(raw.dealer)
    }
    const previous = snapshot.value
    const next = wsSnapshotToNanfeng(raw, { viewSeat, lastError: null })
    // 演出期间覆盖"已发到手上几张"，投影层会把每家手牌截断到这个张数。
    if (revealed !== null) {
      next.dealtCount = revealed
      next.opening = { stage: 'deal', dice: next.dice, thrower: next.dealer, dealer: next.dealer }
    }
    // —— 动作字：单机由引擎事件驱动，联机靠差分补（见 scheduleCueClear 的说明）——
    if (previous.status === 'playing' && next.status === 'round-over') {
      const winner = next.settle?.detail[0]
      if (winner !== undefined) {
        next.tableActionEvent = {
          id: ++cueSeq,
          type: winner.zimo ? 'self-draw' : 'discard-win',
          actorIndex: winner.seat,
          sourceIndex: next.lastDiscard === null ? null : next.lastDiscard.seat,
          tile: next.lastDiscard === null ? 'm1' : fromCode(next.lastDiscard.tile),
          meldIndex: 0,
        }
        scheduleCueClear()
      }
    } else {
      const seatIndex = next.seats.findIndex((seat, index) =>
        seat.melds.length > (previous.seats[index]?.melds.length ?? 0))
      const seat = seatIndex >= 0 ? next.seats[seatIndex] : undefined
      const meld = seat?.melds[seat.melds.length - 1]
      if (seat !== undefined && meld !== undefined) {
        const type = meld.kind === 'PENG' ? 'peng'
          : meld.kind === 'AN_GANG' ? 'concealed-gang'
            : meld.kind === 'BU_GANG' ? 'added-gang' : 'discard-gang'
        next.tableActionEvent = {
          id: ++cueSeq,
          type,
          actorIndex: seatIndex,
          sourceIndex: null,
          tile: fromCode(meld.tile),
          meldIndex: 0,
        }
        scheduleCueClear()
      }
    }
    snapshot.value = next
    const entry: FrameLogEntry = {
      at: Date.now(),
      seq: raw.seq,
      phase: raw.phase,
      turn: raw.turn,
      humanSeat: next.humanSeat,
      claimSeats: raw.claim === null ? null : [...raw.claim.pending],
      mine: raw.claim !== null && next.humanSeat >= 0 && raw.claim.pending.includes(next.humanSeat),
      claimOptions: raw.claim === null ? null : raw.claim.options.map((option) => option.type),
      pending: next.pending?.kind ?? null,
    }
    frameLog.push(entry)
    if (frameLog.length > FRAME_LOG_LIMIT) frameLog.shift()
    if (DEBUG_PENDING && (entry.claimSeats !== null || entry.pending !== null)) {
      console.debug('[nanfeng] pending', entry)
    }
    if (revealed === null) playDiff(previous, next)
  }

  const api: NanfengMatchApi = {
    snapshot,
    /** 服务端开局由 REST `/start` 触发，这里不用做事。 */
    start() {},
    /** 换局同样由服务端自动推进。 */
    nextRound() {},
    discard(tile) {
      const snap = snapshot.value
      if (snap.humanSeat < 0) return
      if (snap.pending === null || snap.pending.kind !== 'turn' || snap.pending.seat !== snap.humanSeat) return
      send({ kind: 'action', type: 'DISCARD', tile, reqId: ++reqId })
    },
    submit(type) {
      const snap = snapshot.value
      if (snap.humanSeat < 0 || snap.pending === null || snap.pending.seat !== snap.humanSeat) return
      const option = snap.pending.options.find((item) => item.type === type)
      if (option === undefined) return
      send({ kind: 'action', type, tile: option.tile ?? null, reqId: ++reqId })
    },
    canAct() {
      const snap = snapshot.value
      return snap.humanSeat >= 0
        && snap.pending !== null
        && snap.pending.kind === 'turn'
        && snap.pending.seat === snap.humanSeat
    },
    setViewSeat(seat: number) {
      const snap = snapshot.value
      // 在桌上时锁死自己座位；轮空（买码）时只切镜头。
      if (snap.humanSeat >= 0) return
      if (!Number.isInteger(seat) || seat < 0 || seat >= 4) return
      spectatorView = seat
      snapshot.value = { ...snap, viewSeat: seat }
      // **告诉服务端你要看谁**：轮空者的快照里 `hand` 是 null（服务端不给暗牌），
      // 想看到被看那家的手牌只能由服务端按 `{kind:'view',seat}` 下发。
      // 不发这条消息的话，本地只能转镜头、看不到任何手牌。
      send({ kind: 'view', seat })
    },
    applyRemote() {
      return { ok: false, error: 'WS 模式由服务端权威，客户端不能替别人落子' }
    },
    // 牌桌会通过 `api.setSoundSink` 把播放器塞进来（`NanfengTable` 的 onMounted）。
    // 注意必须挂在 `api` 上：牌桌拿到的是 api，不是这个 composable 的返回对象。
    setSoundSink(sink) {
      sound = sink
    },
  }

  return {
    api,
    receive,
    lastAppliedSeq: () => appliedSeq,
    lastError: () => lastError,
    setSoundSink: (sink) => { sound = sink },
  }
}
