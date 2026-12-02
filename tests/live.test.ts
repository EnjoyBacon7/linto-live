import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { EventEmitter } from 'node:events'
import {
  LiveController, MSG_BOOT_FAILED, MSG_CAPTIONS_FORBIDDEN, MSG_CAPTIONS_REFUSED, MSG_NO_ORG, MSG_START_CANCELLED, MSG_OBS_HUNG, WATCHDOG_MS, WATCHDOG_MISSES, MSG_NO_STREAM, MSG_RTMP_ONLY, MSG_OBS_DOWN, MSG_OBS_NOT_READY, MSG_OBS_RESTARTED, MSG_OBS_SETUP_FAILED,
  MSG_NO_SCREEN_ACCESS, MSG_OUTPUT_FAILED, MSG_OVERLAY_FAILED, MSG_PRIMARY_FAILED, MSG_RECORD_FAILED, MSG_STREAM_RETRY, MSG_BROADCAST_FAILED, MSG_BROADCAST_NOT_STARTED,
  MSG_BROADCAST_STOPPED, MSG_BROADCAST_NO_SERVER, PREVIEW_MS, msgDeleted, msgTerminated,
  type LiveDeps
} from '../src/main/live'
import type { StreamState } from '../src/main/obs/controller'
import type { CaptionEvent } from '../src/main/linto/captions'
import { createNameCorrector } from '../src/main/linto/properNouns'
import type { PublishTarget } from '../src/main/broadcast/rtmp'
import type { Luma } from '../src/main/obs/fallback'
import type { LiveState } from '../src/shared/ipc'
import {
  ForbiddenError, NotFoundError, UnauthorizedError, type Session, type Settings, type TranscriptUpdate
} from '../src/shared/types'

const PICTURE: Luma = { mean: 0.4, max: 0.9 }
const BLACK: Luma = { mean: 16 / 255, max: 16 / 255 }

const SRT_A = 'srt://linto:9000?streamid=a'
const SRT_B = 'srt://linto:9000?streamid=b'

function session(over: Partial<Session> = {}, endpoint: string | null = SRT_A): Session {
  return {
    id: 's1',
    name: 'Conf',
    status: 'active',
    channels: [{ id: 7, name: 'Conf', ...(endpoint ? { streamEndpoints: { srt: endpoint } } : {}) }],
    ...over
  }
}

const REC_DIR = '/videos/LinTO Live'
/** Delay after which a startRecord OBS never confirmed is a failure (5 s), plus a margin. */
const RECORD_WAIT_MS = 5_100

function fakeController(log: string[]) {
  let stateCb: ((s: StreamState) => void) | null = null
  let recordCb: ((s: { active: boolean; path?: string }) => void) | null = null
  let vcamCb: ((active: boolean) => void) | null = null
  const c = {
    /** false: this OBS has no virtual camera (Linux without v4l2loopback). */
    vcamAvailable: true,
    autoStop: true,
    /** false: OBS accepts StartRecord but never reports the recording started. */
    recordStarts: true,
    recordPath: '/videos/LinTO Live/Conf 2026-11-13 10-00-00.mkv',
    /** stopStream() result: false = OBS answered "output not running" (e.g. still connecting). */
    stopSent: true,
    ensureScene: vi.fn(async () => {}),
    listVideoDevices: vi.fn(async () => [{ id: 'cam', name: 'Cam' }]),
    listAudioDevices: vi.fn(async () => [{ id: 'mic', name: 'Mic' }]),
    setSource: vi.fn(async (_slot: string, _src: unknown) => {}),
    setBackupVisible: vi.fn(async (_on: boolean) => {}),
    probePrimary: vi.fn(async () => 'data:image/png;base64,AAAA'),
    setAudioDevice: vi.fn(async () => {}),
    setAudioMonitor: vi.fn(async (_on: boolean) => {}),
    setMicGain: vi.fn(async (_db: number) => {}),
    setVideoArea: vi.fn(async (_h: number) => {}),
    setOverlayUrl: vi.fn(async () => {}),
    audioLevel$: vi.fn(() => () => {}),
    screenshot: vi.fn(async () => 'data:image/jpg;base64,AAAA'),
    startStream: vi.fn(async (s: { streamServiceSettings: { server: string } }) => {
      log.push(`startStream:${s.streamServiceSettings.server}`)
    }),
    stopStream: vi.fn(async (): Promise<boolean> => {
      log.push('stopStream')
      if (c.stopSent && c.autoStop) queueMicrotask(() => stateCb?.('stopped'))
      return c.stopSent
    }),
    streamState$: vi.fn((cb: (s: StreamState) => void) => {
      stateCb = cb
      return () => {
        if (stateCb === cb) stateCb = null
      }
    }),
    openOutputWindow: vi.fn(async () => {
      log.push('output-window')
    }),
    showLive: vi.fn(async () => {
      log.push('showLive')
    }),
    showPause: vi.fn(async () => {
      log.push('showPause')
    }),
    setRecordEncoder: vi.fn(async (e: { name: string; options: string }) => {
      log.push(`setRecordEncoder:${e.name}`)
    }),
    startRecord: vi.fn(async (_dir: string, base: string) => {
      log.push(`startRecord:${base}`)
      if (c.recordStarts) queueMicrotask(() => recordCb?.({ active: true }))
    }),
    startBroadcast: vi.fn(async (url: string) => {
      log.push(`startBroadcast:${url}`)
      if (c.recordStarts) queueMicrotask(() => recordCb?.({ active: true }))
    }),
    stopRecord: vi.fn(async (): Promise<string | null> => {
      log.push('stopRecord')
      queueMicrotask(() => recordCb?.({ active: false, path: c.recordPath }))
      return c.recordPath
    }),
    recordState$: vi.fn((cb: (s: { active: boolean; path?: string }) => void) => {
      recordCb = cb
      return () => {
        if (recordCb === cb) recordCb = null
      }
    }),
    virtualCamAvailable: vi.fn(async () => c.vcamAvailable),
    setVirtualCam: vi.fn(async (on: boolean) => {
      log.push(`virtualCam:${on}`)
    }),
    virtualCamState$: vi.fn((cb: (active: boolean) => void) => {
      vcamCb = cb
      return () => {
        if (vcamCb === cb) vcamCb = null
      }
    }),
    resetProjectorState: vi.fn(),
    disconnect: vi.fn(async () => {}),
    ping: vi.fn(async () => {}),
    emitVirtualCam: (active: boolean) => vcamCb?.(active),
    emitState: (s: StreamState) => stateCb?.(s),
    emitRecord: (s: { active: boolean; path?: string }) => recordCb?.(s)
  }
  return c
}
type FakeCtl = ReturnType<typeof fakeController>

function setup(opts: {
  sessions?: Session[]; settings?: Partial<Settings>; luma?: () => Luma | null; broadcastKey?: string; history?: CaptionEvent[]
  vcamPreflight?: () => Promise<string | null>
  canCaptureScreen?: () => boolean
  /** OBS records with a hardware encoder it can give up once for x264 (Linux NVENC). */
  hwEncoder?: boolean
} = {}) {
  const log: string[] = []
  const ctls: FakeCtl[] = []
  let port = 4000
  let hw = opts.hwEncoder === true
  const obs = Object.assign(new EventEmitter(), {
    start: vi.fn(async () => {
      const conn = { port: port++, password: 'pw' }
      obs.emit('ready', conn)
      return conn
    }),
    killHung: vi.fn(() => {
      log.push('obs.killHung')
    }),
    fallBackToSoftwareEncoder: vi.fn(() => {
      if (!hw) return null
      hw = false
      log.push('obs.fallBackToSoftwareEncoder')
      return { name: 'libx264', options: 'preset=veryfast' }
    }),
    stop: vi.fn(async () => {
      log.push('obs.stop')
      obs.emit('exit', 0)
    })
  })
  const controllerFactory = vi.fn(async () => {
    const c = fakeController(log)
    ctls.push(c)
    return c
  })
  const sessions = opts.sessions ?? [session()]
  const api = {
    searchSessions: vi.fn(async (_o: string, _n: string) => sessions),
    getSession: vi.fn(async (_o: string, id: string) => sessions.find((s) => s.id === id)!),
    createSession: vi.fn(async () => session({ id: 'new' })),
    terminateSession: vi.fn(async () => {
      log.push('terminateSession')
    }),
    clearSession: vi.fn(async () => {}),
    channelCaptions: vi.fn(async (_o: string, _s: string, _c: number, _max?: number): Promise<CaptionEvent[]> => opts.history ?? [])
  }
  const captions = Object.assign(new EventEmitter(), {
    open: vi.fn((sid: string, ch: number) => {
      log.push(`captions.open:${sid}/${ch}`)
    }),
    close: vi.fn(() => {
      log.push('captions.close')
    })
  })
  const overlay = {
    start: vi.fn(async () => ({ url: 'http://127.0.0.1:5555/?k=t' })),
    push: vi.fn(),
    stop: vi.fn(async () => {})
  }
  let data: Settings = {
    instance: 'https://studio.linto.ai',
    orgId: 'org1',
    profileId: 3,
    primarySource: { kind: 'device', id: 'cam' },
    audioDeviceId: 'mic',
    ...opts.settings
  }
  const settings = {
    get: vi.fn(() => ({ ...data })),
    update: vi.fn((p: Partial<Settings>) => {
      data = { ...data, ...p }
    }),
    setToken: vi.fn(),
    getToken: vi.fn(() => 'tok'),
    getBroadcastKey: vi.fn((): string | null => opts.broadcastKey ?? null)
  }
  const qrSvg = vi.fn(async (url: string) => `<svg>${url}</svg>`)
  const decodeLuma = vi.fn((_d: string) => (opts.luma ? opts.luma() : PICTURE))
  const mkdirp = vi.fn(async (dir: string) => {
    log.push(`mkdirp:${dir}`)
  })
  /** Fake platform connections: each one records its target, can fail to open, and can be dropped. */
  const broadcasts: { target: PublishTarget; closed: boolean; drop: (e: Error) => void }[] = []
  let broadcastError: Error | null = null
  const openBroadcast = vi.fn(async (target: PublishTarget) => {
    log.push(`openBroadcast:${target.server}`)
    if (broadcastError) throw broadcastError
    const listeners: ((e: Error | null) => void)[] = []
    const b = {
      target, closed: false,
      drop: (e: Error) => { b.closed = true; listeners.splice(0).forEach((l) => l(e)) }
    }
    broadcasts.push(b)
    return {
      url: `unix:/tmp/l${broadcasts.length}/obs.sock`,
      onClose: (cb: (e: Error | null) => void) => void listeners.push(cb),
      close: () => { b.closed = true; listeners.splice(0).forEach((l) => l(null)) }
    }
  })
  const deps = {
    obs, controllerFactory, api, captions, overlay, settings, qrSvg, decodeLuma, platform: 'darwin' as const,
    mkdirp, defaultRecordDir: REC_DIR,
    nameCorrector: (names: string[]) => createNameCorrector(names, new Set(['macro'])), openBroadcast,
    virtualCam: { unavailableReason: 'Pas de v4l2loopback', preflight: vi.fn(opts.vcamPreflight ?? (async () => null)) },
    ...(opts.canCaptureScreen ? { canCaptureScreen: opts.canCaptureScreen } : {})
  } satisfies LiveDeps
  const live = new LiveController(deps)
  const states: LiveState[] = []
  live.on('state', (s: LiveState) => states.push(s))
  const saved: string[] = []
  live.on('recording-saved', (p: string) => saved.push(p))
  const ctl = (): FakeCtl => ctls[ctls.length - 1]
  return {
    live, obs, controllerFactory, ctls, ctl, api, captions, overlay, settings, qrSvg, decodeLuma, mkdirp, log, states, saved,
    openBroadcast, broadcasts, failBroadcast: (e: Error | null) => { broadcastError = e },
    last: () => live.getState()
  }
}

const flush = async (): Promise<void> => {
  for (let i = 0; i < 20; i++) await Promise.resolve()
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
})
afterEach(() => {
  vi.useRealTimers()
})

describe('LiveController', () => {
  it('overlayPageUrl is null before boot, then the overlay server URL', async () => {
    const t = setup()
    expect(t.live.overlayPageUrl()).toBeNull()
    await t.live.boot()
    expect(t.live.overlayPageUrl()).toBe('http://127.0.0.1:5555/?k=t')
  })

  it('boot starts overlay and obs, ensures scene, applies saved devices and overlay url', async () => {
    const t = setup()
    await t.live.boot()
    expect(t.overlay.start).toHaveBeenCalled()
    expect(t.obs.start).toHaveBeenCalledTimes(1)
    expect(t.ctl().ensureScene).toHaveBeenCalledWith('darwin')
    expect(t.ctl().resetProjectorState).toHaveBeenCalled()
    expect(t.ctl().setSource).toHaveBeenCalledWith('primary', { kind: 'device', id: 'cam' })
    expect(t.ctl().setAudioDevice).toHaveBeenCalledWith('mic')
    expect(t.ctl().setOverlayUrl).toHaveBeenCalledWith('http://127.0.0.1:5555/?k=t')
    expect(t.last().obs).toBe('running')
    expect(t.last().phase).toBe('idle')
  })

  it('micro gain: applied at boot (0 dB when unset), then on change only, clamped', async () => {
    const t = setup()
    await t.live.boot()
    expect(t.ctl().setMicGain).toHaveBeenCalledWith(0)
    t.ctl().setMicGain.mockClear()
    await t.live.saveSettings({ micGainDb: -6 })
    expect(t.ctl().setMicGain).toHaveBeenLastCalledWith(-6)
    await t.live.saveSettings({ audioDeviceId: 'mic' })
    expect(t.ctl().setMicGain).toHaveBeenCalledTimes(1)
  })

  it('audio feedback is off at boot (also reset in OBS) and toggles on the attached OBS', async () => {
    const t = setup()
    await t.live.boot()
    expect(t.ctl().setAudioMonitor).toHaveBeenCalledWith(false)
    expect(t.last().audioMonitor).toBe(false)
    await t.live.setAudioMonitor(true)
    expect(t.ctl().setAudioMonitor).toHaveBeenLastCalledWith(true)
    expect(t.last().audioMonitor).toBe(true)
    expect(t.settings.update).not.toHaveBeenCalled() // never saved
    await t.live.setAudioMonitor(false)
    expect(t.ctl().setAudioMonitor).toHaveBeenLastCalledWith(false)
    expect(t.last().audioMonitor).toBe(false)
  })

  it('audio feedback is re-applied after an OBS restart', async () => {
    const t = setup()
    await t.live.boot()
    await t.live.setAudioMonitor(true)
    const first = t.ctl()
    t.obs.emit('restarting', 1)
    t.obs.emit('ready', { port: 4100, password: 'pw2' })
    await t.live.settled()
    expect(t.ctl()).not.toBe(first)
    expect(t.ctl().setAudioMonitor).toHaveBeenCalledWith(true)
    expect(t.last().audioMonitor).toBe(true)
  })

  it('audio feedback OBS refuses is reported and shown off', async () => {
    const t = setup()
    await t.live.boot()
    t.ctl().setAudioMonitor.mockRejectedValueOnce(new Error('boom'))
    await expect(t.live.setAudioMonitor(true)).rejects.toThrow('Retour audio indisponible : boom')
    expect(t.last().audioMonitor).toBe(false)
  })

  it('stop() is not blocked by a pending vcam preflight', async () => {
    let release!: (v: string | null) => void
    const t = setup({ vcamPreflight: () => new Promise((r) => { release = r }) })
    await t.live.boot()
    const v = t.live.setVirtualCam(true).catch(() => {})
    await flush()
    let stopped = false
    const s = t.live.stop().then(() => (stopped = true))
    await flush(); await flush()
    expect(stopped).toBe(true) // the polkit dialog is still open
    await s
    release(null)
    await v
    expect(t.live.getState().virtualCam).toBeFalsy()
  })

  it('virtual camera toggles on the attached OBS and is never saved', async () => {
    const t = setup()
    await t.live.boot()
    expect(t.last().virtualCamBlocked).toBeUndefined()
    expect(t.ctl().setVirtualCam).not.toHaveBeenCalled()
    await t.live.setVirtualCam(true)
    expect(t.ctl().setVirtualCam).toHaveBeenLastCalledWith(true)
    expect(t.last().virtualCam).toBe(true)
    expect(t.settings.update).not.toHaveBeenCalled()
    await t.live.setVirtualCam(false)
    expect(t.ctl().setVirtualCam).toHaveBeenLastCalledWith(false)
    expect(t.last().virtualCam).toBe(false)
  })

  it('virtual camera is re-applied after an OBS restart', async () => {
    const t = setup()
    await t.live.boot()
    await t.live.setVirtualCam(true)
    const first = t.ctl()
    t.obs.emit('restarting', 1)
    t.obs.emit('ready', { port: 4100, password: 'pw2' })
    await t.live.settled()
    expect(t.ctl()).not.toBe(first)
    expect(t.ctl().setVirtualCam).toHaveBeenCalledWith(true)
    expect(t.last().virtualCam).toBe(true)
  })

  it('virtual camera missing from OBS: blocked with the reason, never started', async () => {
    const t = setup()
    t.controllerFactory.mockImplementationOnce(async () => {
      const c = fakeController(t.log)
      c.vcamAvailable = false
      t.ctls.push(c)
      return c
    })
    await t.live.boot()
    expect(t.last().virtualCamBlocked).toBe('Pas de v4l2loopback')
    await expect(t.live.setVirtualCam(true)).rejects.toThrow('Pas de v4l2loopback')
    expect(t.ctl().setVirtualCam).not.toHaveBeenCalled()
    expect(t.last().virtualCam).toBeFalsy()
  })

  it('virtual camera preflight refusal is reported without asking OBS', async () => {
    const t = setup({ vcamPreflight: async () => 'Pas autorisée' })
    await t.live.boot()
    await expect(t.live.setVirtualCam(true)).rejects.toThrow('Pas autorisée')
    expect(t.ctl().setVirtualCam).not.toHaveBeenCalled()
    expect(t.last().virtualCam).toBeFalsy()
  })

  it('virtual camera OBS refuses is reported and shown off; OBS stopping it shows it off', async () => {
    const t = setup()
    await t.live.boot()
    t.ctl().setVirtualCam.mockRejectedValueOnce(new Error('boom'))
    await expect(t.live.setVirtualCam(true)).rejects.toThrow('Caméra virtuelle indisponible : boom')
    expect(t.last().virtualCam).toBe(false)
    await t.live.setVirtualCam(true)
    t.ctl().emitVirtualCam(false)
    expect(t.last().virtualCam).toBe(false)
  })

  it('start reused session streams and projects', async () => {
    const t = setup()
    await t.live.boot()
    const r = await t.live.start('  Conf ')
    expect(r).toEqual({ ok: true, reused: true, canStream: true })
    expect(t.captions.open).toHaveBeenCalledWith('s1', 7, 'org1')
    expect(t.overlay.push).toHaveBeenCalledWith({ type: 'reset' })
    expect(t.ctl().startStream).toHaveBeenCalledWith({
      streamServiceType: 'rtmp_custom',
      streamServiceSettings: { server: SRT_A, key: '' }
    })
    expect(t.ctl().showLive).toHaveBeenCalled()
    expect(t.ctl().openOutputWindow).not.toHaveBeenCalled() // the projector is the user's to open
    expect(t.settings.get().lastSessionName).toBe('Conf')
    expect(t.settings.get().orgId).toBe('org1')
    expect(t.last()).toMatchObject({ phase: 'live', output: 'off', session: { name: 'Conf', status: 'active' } })
    expect(t.last().warning).toBeUndefined()

    t.ctl().emitState('active')
    expect(t.last().stream).toBe('active')
    t.captions.emit('status', 'live')
    expect(t.last().captions).toBe('live')

    const updates: TranscriptUpdate[] = []
    t.live.on('transcript', (u: TranscriptUpdate) => updates.push(u))
    const nStates = t.states.length
    const astart = '2026-11-10T09:00:00.000Z'
    const at = Date.parse(astart) + 12_000
    t.captions.emit('partial', { segmentId: 1, text: 'Bonjour', astart, start: 12, lang: 'fr-FR' })
    t.captions.emit('final', { segmentId: 1, text: 'Bonjour à tous', locutor: 'Alice', astart, start: 12, end: 14.5, lang: 'fr-FR' })
    expect(t.overlay.push).toHaveBeenLastCalledWith({ type: 'final', text: 'Bonjour à tous' })
    const final = { id: 1, text: 'Bonjour à tous', at, endAt: at + 2500, lang: 'fr-FR', locutor: 'Alice' }
    expect(updates).toEqual([
      { kind: 'partial', segment: { id: 1, text: 'Bonjour', at, lang: 'fr-FR' } },
      { kind: 'final', segment: final }
    ])
    expect(t.states.length).toBe(nStates) // captions never re-send the live state

    t.overlay.push.mockClear()
    const show = { sessionName: 'Conf', startedAt: t.last().startedAt }
    await t.live.stop()
    expect(t.overlay.push).toHaveBeenCalledWith({ type: 'reset' })
    // The transcript outlives the show, until the next start.
    expect(t.live.getTranscript()).toEqual({ finals: [final], partial: null, ...show })
    await t.live.start('Conf')
    const restarted = { sessionName: 'Conf', startedAt: t.last().startedAt }
    expect(updates.at(-1)).toEqual({ kind: 'reset', ...restarted })
    expect(t.live.getTranscript()).toEqual({ finals: [], partial: null, ...restarted })
  })

  it('a resumed session shows what LinTO already holds before the live words (once each)', async () => {
    const astart = '2026-11-10T09:00:00.000Z'
    const before = '2026-11-10T08:00:00.000Z'
    const t = setup({
      history: [
        { segmentId: 0, text: 'Première prise', astart: before, start: 1, end: 2 },
        { segmentId: 0, text: 'bot', locutor: 'bot', astart: before },
        { segmentId: 0, text: 'Reprise', astart, start: 1, end: 2 }
      ]
    })
    await t.live.boot()
    const updates: TranscriptUpdate[] = []
    t.live.on('transcript', (u: TranscriptUpdate) => updates.push(u))
    await t.live.start('Conf')
    await vi.waitFor(() => expect(updates.at(-1)?.kind).toBe('snapshot'))
    expect(t.api.channelCaptions).toHaveBeenCalledWith('org1', 's1', 7, expect.any(Number))
    expect(t.live.getTranscript().finals.map((s) => s.text)).toEqual(['Première prise', 'Reprise'])
    // Already loaded: the same final from the socket counts once; a new one follows.
    t.captions.emit('final', { segmentId: 0, text: 'Reprise', astart, start: 1, end: 2 })
    t.captions.emit('final', { segmentId: 1, text: 'Suite', astart, start: 3, end: 4 })
    expect(t.live.getTranscript().finals.map((s) => s.text)).toEqual(['Première prise', 'Reprise', 'Suite'])
  })

  it('off air, selecting a session loads its transcript from LinTO; on air it keeps the show\'s', async () => {
    const t = setup({ history: [{ segmentId: 3, text: 'Déjà dit', astart: '2026-11-10T09:00:00.000Z', start: 0, end: 1 }] })
    await t.live.boot()
    const got = await t.live.viewTranscript('s1')
    expect(got).toMatchObject({ sessionName: 'Conf', finals: [{ id: 3, text: 'Déjà dit' }] })
    expect(t.api.getSession).toHaveBeenCalledWith('org1', 's1')

    await t.live.start('Conf')
    t.api.channelCaptions.mockClear()
    t.captions.emit('final', { segmentId: 9, text: 'En direct' })
    const onAir = await t.live.viewTranscript('s1')
    expect(t.api.channelCaptions).not.toHaveBeenCalled()
    expect(onAir.finals.at(-1)).toMatchObject({ text: 'En direct' })
  })

  it('corrects the expected proper nouns in finals only (band and transcript), never in partials', async () => {
    const t = setup({ settings: { properNouns: ['Linagora', 'Macron'], properNounsEnabled: true } })
    await t.live.boot()
    await t.live.start('Conf')
    const updates: TranscriptUpdate[] = []
    t.live.on('transcript', (u: TranscriptUpdate) => updates.push(u))
    t.captions.emit('partial', { segmentId: 1, text: 'chez lina gora' })
    expect(t.overlay.push).toHaveBeenLastCalledWith({ type: 'partial', text: 'chez lina gora' })
    t.captions.emit('final', { segmentId: 1, text: 'chez lina gora une macro et macron' })
    expect(t.overlay.push).toHaveBeenLastCalledWith({ type: 'final', text: 'chez Linagora une macro et Macron' })
    expect(updates.at(-1)).toMatchObject({ kind: 'final', segment: { text: 'chez Linagora une macro et Macron' } })
    // The toggle and the list are read live: switched off, nothing is corrected (the list is kept)...
    await t.live.saveSettings({ properNounsEnabled: false })
    t.captions.emit('final', { segmentId: 2, text: 'chez lina gora' })
    expect(t.overlay.push).toHaveBeenLastCalledWith({ type: 'final', text: 'chez lina gora' })
    await t.live.saveSettings({ properNounsEnabled: true })
    t.captions.emit('final', { segmentId: 3, text: 'chez lina gora' })
    expect(t.overlay.push).toHaveBeenLastCalledWith({ type: 'final', text: 'chez Linagora' })
    // ...and an empty list corrects nothing either.
    await t.live.saveSettings({ properNouns: [] })
    t.captions.emit('final', { segmentId: 4, text: 'chez lina gora' })
    expect(t.overlay.push).toHaveBeenLastCalledWith({ type: 'final', text: 'chez lina gora' })
  })

  it('does not correct proper nouns while the toggle is off (the default), even with a list', async () => {
    const t = setup({ settings: { properNouns: ['Linagora'] } })
    await t.live.boot()
    await t.live.start('Conf')
    t.captions.emit('final', { segmentId: 1, text: 'chez lina gora' })
    expect(t.overlay.push).toHaveBeenLastCalledWith({ type: 'final', text: 'chez lina gora' })
  })

  it('terminated returns message and starts nothing', async () => {
    const t = setup({ sessions: [session({ status: 'terminated' })] })
    await t.live.boot()
    const r = await t.live.start('Conf')
    expect(r).toEqual({
      ok: false,
      message: 'La session « Conf » est terminée et ne peut pas être reprise. Choisis un autre nom.'
    })
    expect(t.captions.open).not.toHaveBeenCalled()
    expect(t.ctl().startStream).not.toHaveBeenCalled()
    expect(t.ctl().openOutputWindow).not.toHaveBeenCalled()
    expect(t.ctl().showLive).not.toHaveBeenCalled()
    expect(t.last().phase).toBe('idle')
  })

  it('skips streaming when no endpoint', async () => {
    const t = setup({ sessions: [session({}, null)] })
    await t.live.boot()
    const r = await t.live.start('Conf')
    expect(r).toEqual({ ok: true, reused: true, canStream: false })
    expect(t.ctl().startStream).not.toHaveBeenCalled()
    expect(t.captions.open).toHaveBeenCalledWith('s1', 7, 'org1')
    expect(t.last()).toMatchObject({ phase: 'live', stream: 'unavailable', warning: MSG_NO_STREAM })
    expect(MSG_NO_STREAM).toMatch(/propriétaire de la session et aux gestionnaires de réunion/)
  })

  it('does not stream to an RTMP-only session (RTMP KO towards LinTO) and says why', async () => {
    const rtmpOnly = { ...session({}, null), channels: [{ id: 7, name: 'Conf', streamEndpoints: { rtmp: 'rtmp://linto:1935/live/k' } }] }
    const t = setup({ sessions: [rtmpOnly] })
    await t.live.boot()
    const r = await t.live.start('Conf')
    expect(r).toEqual({ ok: true, reused: true, canStream: false })
    expect(t.ctl().startStream).not.toHaveBeenCalled()
    expect(t.last()).toMatchObject({ phase: 'live', stream: 'unavailable', warning: MSG_RTMP_ONLY })
  })

  it('reapplies live state after obs restart', async () => {
    const t = setup()
    await t.live.boot()
    await t.live.start('Conf')
    await t.live.showOutputWindow()
    const first = t.ctl()
    t.obs.emit('restarting', 1)
    expect(t.last().obs).toBe('restarting')
    t.obs.emit('ready', { port: 4100, password: 'pw2' })
    await t.live.settled()
    expect(t.controllerFactory).toHaveBeenCalledTimes(2)
    expect(t.controllerFactory).toHaveBeenLastCalledWith({ port: 4100, password: 'pw2' })
    const c = t.ctl()
    expect(c).not.toBe(first)
    expect(c.ensureScene).toHaveBeenCalledWith('darwin')
    expect(c.resetProjectorState).toHaveBeenCalled()
    expect(c.setSource).toHaveBeenCalledWith('primary', { kind: 'device', id: 'cam' })
    expect(c.setAudioDevice).toHaveBeenCalledWith('mic')
    expect(c.setOverlayUrl).toHaveBeenCalledWith('http://127.0.0.1:5555/?k=t')
    expect(c.startStream).toHaveBeenCalledWith({ streamServiceType: 'rtmp_custom', streamServiceSettings: { server: SRT_A, key: '' } })
    expect(c.showLive).toHaveBeenCalled()
    expect(c.openOutputWindow).not.toHaveBeenCalled() // the restart closed the projector: reopened on demand
    expect(t.last()).toMatchObject({ phase: 'live', obs: 'running', output: 'off' })
    // old controller events are ignored (the only warning is the crash-restart notice, no stream retry)
    first.emitState('stopped')
    expect(t.last().warning).toBe(MSG_OBS_RESTARTED)
  })

  it('obs exit after giving up sets obs down and phase error', async () => {
    const t = setup()
    await t.live.boot()
    await t.live.start('Conf')
    t.obs.emit('exit', null)
    expect(t.last()).toMatchObject({ obs: 'down', phase: 'error', warning: MSG_OBS_DOWN })
  })

  it('obs exit after giving up during a show tears the show down (captions, session, timers)', async () => {
    const t = setup()
    await t.live.boot()
    await t.live.start('Conf')
    t.captions.emit('status', 'offline') // arms the stale-captions probe
    t.api.getSession.mockClear()
    t.obs.emit('exit', null)
    expect(t.captions.close).toHaveBeenCalled()
    const s = t.last()
    expect(s).toMatchObject({ obs: 'down', phase: 'error', stream: 'off', captions: 'offline', warning: MSG_OBS_DOWN })
    expect(s).not.toHaveProperty('session')
    expect(s).not.toHaveProperty('startedAt')
    await vi.advanceTimersByTimeAsync(60_000)
    expect(t.api.getSession).not.toHaveBeenCalled()
    // Arrêter still works and returns to idle
    await t.live.stop()
    expect(t.last().phase).toBe('idle')
  })

  it('keeps obs running on auth error', async () => {
    const t = setup()
    await t.live.boot()
    await t.live.start('Conf')
    const authReq = vi.fn()
    t.live.on('auth-required', authReq)
    t.api.getSession.mockRejectedValueOnce(new UnauthorizedError()) // LinTO confirms: the token is dead
    t.captions.emit('authError')
    await vi.waitFor(() => expect(authReq).toHaveBeenCalledTimes(1))
    expect(t.last()).toMatchObject({ phase: 'live', captions: 'offline' })
    expect(t.ctl().stopStream).not.toHaveBeenCalled()
    expect(t.obs.stop).not.toHaveBeenCalled()
    expect(t.settings.setToken).not.toHaveBeenCalled()
  })

  it('resumeCaptions reopens same session', async () => {
    const t = setup()
    await t.live.boot()
    await t.live.start('Conf')
    t.captions.emit('authError')
    t.live.resumeCaptions()
    expect(t.captions.open).toHaveBeenCalledTimes(2)
    expect(t.captions.open).toHaveBeenLastCalledWith('s1', 7, 'org1')
  })

  it('a failed write of lastSessionName does not abort the start', async () => {
    const t = setup()
    await t.live.boot()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    t.settings.update.mockImplementationOnce(() => {
      throw new Error('EROFS: read-only file system')
    })
    const r = await t.live.start('Conf')
    warn.mockRestore()
    expect(r.ok).toBe(true)
    expect(t.last().phase).toBe('live')
  })

  it('a failed token clear in reportUnauthorized does not throw out of the caller', async () => {
    const t = setup()
    await t.live.boot()
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    t.settings.setToken.mockImplementationOnce(() => {
      throw new Error('ENOSPC')
    })
    const authReq = vi.fn()
    t.live.on('auth-required', authReq)
    expect(() => t.live.reportUnauthorized()).not.toThrow()
    err.mockRestore()
    expect(authReq).toHaveBeenCalled()
  })

  it('unauthorized during start when not live clears token and asks for login', async () => {
    const t = setup()
    await t.live.boot()
    t.api.searchSessions.mockRejectedValueOnce(new UnauthorizedError())
    const authReq = vi.fn()
    t.live.on('auth-required', authReq)
    const r = await t.live.start('Conf')
    expect(r.ok).toBe(false)
    expect(authReq).toHaveBeenCalled()
    expect(t.settings.setToken).toHaveBeenCalledWith(null)
    expect(t.last().phase).toBe('idle')
  })

  describe('following a session sent from another device', () => {
    it('goes live without streaming, even with the right to: captions open, no warning', async () => {
      const t = setup()
      await t.live.boot()
      const r = await t.live.start('Conf', undefined, true)
      expect(r).toEqual({ ok: true, reused: true, canStream: true })
      expect(t.ctl().startStream).not.toHaveBeenCalled()
      expect(t.captions.open).toHaveBeenCalledWith('s1', 7, 'org1')
      expect(t.overlay.push).toHaveBeenCalledWith({ type: 'reset' })
      expect(t.last()).toMatchObject({ phase: 'live', stream: 'following', session: { name: 'Conf' } })
      expect(t.last().warning).toBeUndefined()
    })

    it('a session without the right to stream is followed without the « Impossible d\'envoyer » warning', async () => {
      const t = setup({ sessions: [session({}, null)] })
      await t.live.boot()
      await t.live.start('Conf', undefined, true)
      expect(t.last()).toMatchObject({ phase: 'live', stream: 'following' })
      expect(t.last().warning).toBeUndefined()
    })

    it('switching on air from a followed session to one started normally streams again', async () => {
      const t = setup({ sessions: [session(), session({ id: 's2', name: 'Autre' }, SRT_B)] })
      await t.live.boot()
      await t.live.start('Conf', undefined, true)
      await t.live.start('Autre')
      expect(t.ctl().startStream).toHaveBeenCalledWith({
        streamServiceType: 'rtmp_custom',
        streamServiceSettings: { server: SRT_B, key: '' }
      })
      expect(t.last()).toMatchObject({ phase: 'live', stream: 'starting', session: { name: 'Autre' } })
    })

    it('Arrêter ends the follow idle, without a warning or terminating the session', async () => {
      const t = setup()
      await t.live.boot()
      await t.live.start('Conf', undefined, true)
      await t.live.stop()
      expect(t.captions.close).toHaveBeenCalled()
      expect(t.api.terminateSession).not.toHaveBeenCalled()
      expect(t.last()).toMatchObject({ phase: 'idle', stream: 'off' })
      expect(t.last().warning).toBeUndefined()
    })
  })

  it('stop does not call terminateSession', async () => {
    const t = setup()
    await t.live.boot()
    await t.live.start('Conf')
    await t.live.showOutputWindow()
    await t.live.stop()
    expect(t.api.terminateSession).not.toHaveBeenCalled()
    expect(t.ctl().stopStream).toHaveBeenCalled()
    expect(t.ctl().showPause).not.toHaveBeenCalled() // the projector keeps showing the camera
    expect(t.captions.close).toHaveBeenCalled()
    expect(t.last()).toMatchObject({ phase: 'idle', stream: 'off', output: 'shown' }) // window kept open
    expect(t.last().warning).toBeUndefined()
  })

  it('terminate stops the stream, terminates the session, then tears down captions', async () => {
    const t = setup()
    await t.live.boot()
    await t.live.start('Conf')
    t.ctl().emitState('active')
    t.log.length = 0
    const states = t.states.length
    await t.live.terminate()
    expect(t.api.terminateSession).toHaveBeenCalledWith('org1', 's1')
    expect(t.log.indexOf('stopStream')).toBeGreaterThanOrEqual(0)
    expect(t.log.indexOf('stopStream')).toBeLessThan(t.log.indexOf('terminateSession'))
    expect(t.log.indexOf('terminateSession')).toBeLessThan(t.log.indexOf('captions.close'))
    expect(t.log).not.toContain('showPause')
    expect(t.last().phase).toBe('idle')
    // no false stream error / retry on the way
    expect(t.states.slice(states).some((s) => s.stream === 'error' || s.warning === MSG_STREAM_RETRY)).toBe(false)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(t.ctl().startStream).toHaveBeenCalledTimes(1)
  })

  it('a failed terminate resumes the stream and keeps the show live', async () => {
    const t = setup()
    await t.live.boot()
    await t.live.start('Conf')
    t.ctl().emitState('active')
    t.api.terminateSession.mockRejectedValueOnce(new Error('LinTO HTTP 500'))
    await expect(t.live.terminate()).rejects.toThrow('LinTO HTTP 500')
    expect(t.last().phase).toBe('live')
    expect(t.ctl().startStream).toHaveBeenCalledTimes(2)
    expect(t.captions.close).not.toHaveBeenCalled()
  })

  it('waits for stopped before switching target', async () => {
    const t = setup({ sessions: [session(), session({ id: 's2', name: 'Autre' }, SRT_B)] })
    t.api.searchSessions.mockImplementation(async (_o: string, name: string) =>
      [session(), session({ id: 's2', name: 'Autre' }, SRT_B)].filter((s) => s.name === name)
    )
    await t.live.boot()
    await t.live.start('Conf')
    const c = t.ctl()
    c.emitState('active')
    c.autoStop = false
    const p = t.live.start('Autre')
    await flush()
    expect(c.stopStream).toHaveBeenCalledTimes(1)
    expect(c.startStream).toHaveBeenCalledTimes(1)
    c.emitState('stopped')
    const r = await p
    expect(r).toEqual({ ok: true, reused: true, canStream: true })
    expect(c.startStream).toHaveBeenCalledTimes(2)
    expect(c.startStream).toHaveBeenLastCalledWith({ streamServiceType: 'rtmp_custom', streamServiceSettings: { server: SRT_B, key: '' } })
    expect(t.log.indexOf('stopStream')).toBeLessThan(t.log.lastIndexOf(`startStream:${SRT_B}`))
    expect(t.last().warning).toBeUndefined()
    expect(t.last().session?.name).toBe('Autre')
  })

  it('Arrêter during the SRT connect is prompt; a stream that connects afterwards is stopped', async () => {
    const t = setup()
    await t.live.boot()
    await t.live.start('Conf')
    const c = t.ctl()
    c.emitState('starting')
    c.stopSent = false // OBS: output not running yet
    let done = false
    const p = t.live.stop().then(() => (done = true))
    await flush()
    expect(done).toBe(true) // no 10 s wait for a 'stopped' that will not come
    await p
    expect(t.last()).toMatchObject({ phase: 'idle', stream: 'off' })
    c.stopStream.mockClear()
    c.stopSent = true
    c.emitState('active') // the connect succeeded after Arrêter
    expect(c.stopStream).toHaveBeenCalledTimes(1)
    await flush()
    expect(t.last()).toMatchObject({ phase: 'idle', stream: 'off' })
    expect(t.last().warning).toBeUndefined()
  })

  it('a stream becoming active while idle is stopped', async () => {
    const t = setup()
    await t.live.boot()
    const c = t.ctl()
    c.emitState('starting')
    c.emitState('active')
    expect(c.stopStream).toHaveBeenCalled()
    expect(t.last()).toMatchObject({ phase: 'idle', stream: 'off' })
  })

  describe('OBS watchdog (issue #6)', () => {
    it('kills an OBS that stops answering pings so it restarts', async () => {
      const t = setup()
      await t.live.boot()
      t.ctl().ping.mockRejectedValue(new Error('OBS ne répond pas (GetVersion).'))
      await vi.advanceTimersByTimeAsync(WATCHDOG_MS * (WATCHDOG_MISSES - 1))
      expect(t.obs.killHung).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(WATCHDOG_MS)
      expect(t.obs.killHung).toHaveBeenCalledTimes(1)
      expect(t.last().warning).toBe(MSG_OBS_HUNG)
      await vi.advanceTimersByTimeAsync(WATCHDOG_MS * 5)
      expect(t.obs.killHung).toHaveBeenCalledTimes(1) // once per hang: the restart attaches a new watchdog
    })

    it('an isolated missed ping is forgiven', async () => {
      const t = setup()
      await t.live.boot()
      const ping = t.ctl().ping
      for (let i = 0; i < 6; i++) {
        if (i % 2 === 0) ping.mockRejectedValueOnce(new Error('slow'))
        await vi.advanceTimersByTimeAsync(WATCHDOG_MS)
      }
      expect(ping.mock.calls.length).toBeGreaterThanOrEqual(6)
      expect(t.obs.killHung).not.toHaveBeenCalled()
    })

    it('runs even while the queue waits on OBS', async () => {
      const t = setup()
      await t.live.boot()
      const c = t.ctl()
      c.setSource.mockImplementation(() => new Promise(() => {})) // OBS frozen mid-request
      c.ping.mockImplementation(() => new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 15_000)))
      void t.live.saveSettings({ primarySource: { kind: 'device', id: 'capture-card' } }).catch(() => {})
      await vi.advanceTimersByTimeAsync((WATCHDOG_MS + 15_000) * WATCHDOG_MISSES)
      expect(t.obs.killHung).toHaveBeenCalledTimes(1)
    })
  })

  it('serializes start, then stop', async () => {
    const t = setup()
    await t.live.boot()
    const a = t.live.start('Conf')
    await a
    const b = t.live.stop()
    await b
    expect(t.log.indexOf(`startStream:${SRT_A}`)).toBeLessThan(t.log.lastIndexOf('stopStream'))
    expect(t.last().phase).toBe('idle')
  })

  it('Arrêter cancels a start queued before it (issue #6)', async () => {
    const t = setup()
    await t.live.boot()
    const a = t.live.start('Conf')
    const b = t.live.stop()
    expect(await a).toEqual({ ok: false, message: MSG_START_CANCELLED, cancelled: true })
    await b
    expect(t.ctl().startStream).not.toHaveBeenCalled()
    expect(t.last().phase).toBe('idle')
  })

  it('Arrêter does not wait behind a switch stuck on LinTO: the old show stops right away (issue #6)', async () => {
    const t = setup()
    await t.live.boot()
    await t.live.start('Conf')
    t.api.searchSessions.mockImplementationOnce(() => new Promise(() => {})) // LinTO accepts, never answers
    const sw = t.live.start('Atelier')
    await vi.advanceTimersByTimeAsync(10)
    const stop = t.live.stop()
    expect(await sw).toMatchObject({ ok: false, cancelled: true })
    await stop
    expect(t.last()).toMatchObject({ phase: 'idle', stream: 'off' })
    expect(t.log).toContain('captions.close')
  })

  it('Arrêter does not wait behind a termination stuck on LinTO (issue #6)', async () => {
    const t = setup()
    await t.live.boot()
    await t.live.start('Conf')
    t.api.terminateSession.mockImplementationOnce(() => new Promise(() => {}))
    const term = t.live.terminate()
    await vi.advanceTimersByTimeAsync(10)
    const stop = t.live.stop()
    await term
    await stop
    expect(t.last().phase).toBe('idle')
  })

  it('Arrêter does not wait behind a stream-retry probe stuck on LinTO (issue #6)', async () => {
    const t = setup()
    await t.live.boot()
    await t.live.start('Conf')
    const c = t.ctl()
    c.emitState('active')
    c.startStream.mockRejectedValue(new Error('SRT refused'))
    c.emitState('stopped')
    await vi.advanceTimersByTimeAsync(2_000 + 5_000) // two retries on the old endpoint
    t.api.getSession.mockImplementation(() => new Promise(() => {})) // LinTO accepts, never answers
    await vi.advanceTimersByTimeAsync(10_000) // third retry probes the session first
    expect(t.api.getSession).toHaveBeenCalled() // the probe is pending
    const stop = t.live.stop()
    await vi.advanceTimersByTimeAsync(10_000)
    await stop
    expect(t.last().phase).toBe('idle')
  })

  it('retries stream after unrequested stop', async () => {
    const t = setup()
    await t.live.boot()
    await t.live.start('Conf')
    const c = t.ctl()
    c.emitState('active')
    c.emitState('stopped')
    expect(t.last()).toMatchObject({ phase: 'live', stream: 'error', warning: MSG_STREAM_RETRY })
    expect(MSG_STREAM_RETRY).toBe('Envoi audio interrompu — nouvelle tentative…')
    expect(c.startStream).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1999)
    expect(c.startStream).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(c.startStream).toHaveBeenCalledTimes(2)
    c.emitState('stopped')
    await vi.advanceTimersByTimeAsync(4999)
    expect(c.startStream).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(1)
    expect(c.startStream).toHaveBeenCalledTimes(3)
    c.startStream.mockRejectedValueOnce(new Error('nope'))
    c.emitState('stopped')
    await vi.advanceTimersByTimeAsync(10_000)
    expect(c.startStream).toHaveBeenCalledTimes(4)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(c.startStream).toHaveBeenCalledTimes(5)
    c.emitState('active')
    expect(t.last()).toMatchObject({ stream: 'active' })
    expect(t.last().warning).toBeUndefined()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(c.startStream).toHaveBeenCalledTimes(5)
  })

  it('shutdown stops then quits obs and overlay', async () => {
    const t = setup()
    await t.live.boot()
    await t.live.start('Conf')
    await t.live.shutdown()
    expect(t.ctl().stopStream).toHaveBeenCalled()
    expect(t.obs.stop).toHaveBeenCalled()
    expect(t.overlay.stop).toHaveBeenCalled()
    expect(t.api.terminateSession).not.toHaveBeenCalled()
    expect(t.log.indexOf('stopStream')).toBeLessThan(t.log.indexOf('obs.stop'))
  })

  describe('recovery paths', () => {
    it('boot failure (after every retry) shows obs down with a warning', async () => {
      const t = setup()
      t.obs.start.mockRejectedValue(new Error('spawn ENOENT'))
      const p = t.live.boot()
      const done = expect(p).rejects.toThrow()
      await vi.advanceTimersByTimeAsync(2_000 + 5_000 + 10_000 + 30_000)
      await done
      expect(t.obs.start).toHaveBeenCalledTimes(5)
      expect(t.last()).toMatchObject({ obs: 'down', warning: MSG_BOOT_FAILED })
      expect(MSG_BOOT_FAILED).toBe('Impossible de démarrer le moteur vidéo (OBS).')
    })

    it('overlay url failure still marks obs running and reapplies the show', async () => {
      const t = setup()
      await t.live.boot()
      await t.live.start('Conf')
      t.controllerFactory.mockImplementationOnce(async () => {
        const c = fakeController(t.log)
        c.setOverlayUrl.mockRejectedValue(new Error('no browser source'))
        t.ctls.push(c)
        return c
      })
      t.obs.emit('restarting', 1)
      t.obs.emit('ready', { port: 1, password: 'x' })
      await t.live.settled()
      expect(t.last()).toMatchObject({ obs: 'running', phase: 'live' })
      expect(t.last().warning).toBe(MSG_OVERLAY_FAILED + 'no browser source')
      expect(t.ctl().startStream).toHaveBeenCalled()
    })

    it('ensureScene failure sets obs down with a warning', async () => {
      const t = setup()
      t.controllerFactory.mockImplementationOnce(async () => {
        const c = fakeController(t.log)
        c.ensureScene.mockRejectedValue(new Error('scene boom'))
        t.ctls.push(c)
        return c
      })
      await expect(t.live.boot()).rejects.toThrow()
      expect(t.last().obs).toBe('down')
      expect(t.ctl().disconnect).toHaveBeenCalled()
      t.obs.emit('ready', { port: 2, password: 'y' })
      await t.live.settled()
      expect(t.last().obs).toBe('running')
      expect(t.last().warning).toBeUndefined()
      expect(MSG_OBS_SETUP_FAILED).toMatch(/OBS/)
    })

    it('failed session switch while live keeps the transcript and stream supervision', async () => {
      const t = setup()
      await t.live.boot()
      await t.live.start('Conf')
      const c = t.ctl()
      c.emitState('active')
      t.api.searchSessions.mockImplementationOnce(
        () => new Promise((_, rej) => setTimeout(() => rej(new Error('LinTO HTTP 500')), 1_000))
      )
      t.captions.emit('final', { segmentId: 1, text: 'Bonjour' })
      const p = t.live.start('Autre')
      await vi.advanceTimersByTimeAsync(400)
      c.emitState('stopped') // stream drops during resolution: still supervised
      expect(t.last()).toMatchObject({ phase: 'live', stream: 'error', warning: MSG_STREAM_RETRY })
      await vi.advanceTimersByTimeAsync(600)
      expect(await p).toEqual({ ok: false, message: 'LinTO HTTP 500' })
      expect(t.last()).toMatchObject({ phase: 'live', session: { name: 'Conf' } })
      await vi.advanceTimersByTimeAsync(2_000)
      expect(c.startStream).toHaveBeenCalledTimes(2)
      expect(t.live.getTranscript().finals).toMatchObject([{ id: 1, text: 'Bonjour' }])
    })

    it('shutdown waits at most 3 s for the stream to stop', async () => {
      const t = setup()
      await t.live.boot()
      await t.live.start('Conf')
      t.ctl().emitState('active')
      t.ctl().autoStop = false
      let done = false
      const p = t.live.shutdown().then(() => (done = true))
      await vi.advanceTimersByTimeAsync(2_999)
      expect(done).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      await p
      expect(t.obs.stop).toHaveBeenCalled()
    })
  })
})

describe('LiveController final fixes', () => {
  describe('output window', () => {
    const opened = (t: ReturnType<typeof setup>): number => t.log.filter((l) => l === 'output-window').length

    it('only opens on demand, off or on air; stop keeps it on the camera', async () => {
      const t = setup()
      await t.live.boot()
      await t.live.start('Conf')
      expect(opened(t)).toBe(0) // Démarrer never opens it
      await t.live.stop()
      await t.live.showOutputWindow() // idle: opens (placed on the second screen before the show)
      expect(opened(t)).toBe(1)
      expect(t.last()).toMatchObject({ phase: 'idle', output: 'shown' })
      await t.live.start('Conf')
      await t.live.stop()
      expect(opened(t)).toBe(1)
      expect(t.ctl().showPause).not.toHaveBeenCalled()
      expect(t.last()).toMatchObject({ phase: 'idle', output: 'shown' })
      expect(t.obs.stop).not.toHaveBeenCalled()
    })

    it('showOutputWindow opens another window even if one is open', async () => {
      const t = setup()
      await t.live.boot()
      await t.live.start('Conf')
      await t.live.showOutputWindow()
      await t.live.showOutputWindow()
      expect(opened(t)).toBe(2)
      expect(t.last().output).toBe('shown')
      await t.live.stop()
      await t.live.showOutputWindow() // idle but attached: still opens
      expect(opened(t)).toBe(3)
      expect(t.obs.stop).not.toHaveBeenCalled()
    })

    it('showOutputWindow without OBS attached does nothing', async () => {
      const t = setup()
      await expect(t.live.showOutputWindow()).resolves.toBeUndefined()
      expect(opened(t)).toBe(0)
      expect(t.last().output).toBe('off')
    })

    it('an OBS restart marks the window closed; nothing reopens it by itself', async () => {
      const t = setup()
      await t.live.boot()
      await t.live.showOutputWindow()
      t.obs.emit('restarting', 1)
      expect(t.last().output).toBe('off')
      t.obs.emit('ready', { port: 4300, password: 'p' })
      await t.live.settled()
      await t.live.start('Conf')
      expect(opened(t)).toBe(1)
      expect(t.last().output).toBe('off')
    })

    it('a failure to open the window is reported, the show goes on', async () => {
      const t = setup()
      await t.live.boot()
      await t.live.start('Conf')
      t.ctl().openOutputWindow.mockRejectedValueOnce(new Error('nope'))
      await t.live.showOutputWindow()
      expect(t.ctl().startStream).toHaveBeenCalled()
      expect(t.last()).toMatchObject({ phase: 'live', output: 'off', warning: 'Fenêtre de sortie : nope' })
    })

    it('startedAt is set when the session goes live and cleared on stop', async () => {
      const t = setup()
      await t.live.boot()
      expect(t.last().startedAt).toBeUndefined()
      const before = Date.now()
      await t.live.start('Conf')
      const at = t.last().startedAt
      expect(typeof at).toBe('number')
      expect(at!).toBeGreaterThanOrEqual(before)
      expect(at!).toBeLessThanOrEqual(Date.now())
      await t.live.stop()
      expect(t.last()).not.toHaveProperty('startedAt')
    })
  })

  describe('transcript', () => {
    it('a partial left when the show stops is dropped; the finals stay', async () => {
      const t = setup()
      await t.live.boot()
      await t.live.start('Conf')
      const updates: TranscriptUpdate[] = []
      t.live.on('transcript', (u: TranscriptUpdate) => updates.push(u))
      t.captions.emit('final', { segmentId: 1, text: 'Bonjour' })
      t.captions.emit('partial', { segmentId: 2, text: 'et bien' })
      t.captions.emit('partial', { segmentId: 3, text: '   ' }) // blank: ignored
      expect(t.live.getTranscript().partial).toMatchObject({ id: 2, text: 'et bien' })
      await t.live.stop()
      expect(updates.at(-1)).toEqual({ kind: 'partial', segment: null })
      expect(t.live.getTranscript()).toMatchObject({ finals: [{ id: 1, text: 'Bonjour' }], partial: null })
    })
  })

  describe('without a camera (plain LinTO client)', () => {
    it('Démarrer streams and transcribes but opens no output window', async () => {
      const t = setup()
      await t.live.saveSettings({ primarySource: { kind: 'none' } })
      await t.live.boot()
      expect(t.ctl().setSource).toHaveBeenCalledWith('primary', { kind: 'none' })
      await t.live.start('Conf')
      expect(t.ctl().startStream).toHaveBeenCalled()
      expect(t.captions.open).toHaveBeenCalledWith('s1', 7, 'org1')
      expect(t.ctl().openOutputWindow).not.toHaveBeenCalled()
      expect(t.last()).toMatchObject({ phase: 'live', output: 'off' })
      await t.live.showOutputWindow() // still available on demand (menu)
      expect(t.ctl().openOutputWindow).toHaveBeenCalledTimes(1)
    })

    it('choosing a camera during the show does not open the output window', async () => {
      const t = setup()
      await t.live.saveSettings({ primarySource: { kind: 'none' } })
      await t.live.boot()
      await t.live.start('Conf')
      await t.live.saveSettings({ primarySource: { kind: 'device', id: 'cam' } })
      expect(t.ctl().setSource).toHaveBeenLastCalledWith('primary', { kind: 'device', id: 'cam' })
      expect(t.ctl().openOutputWindow).not.toHaveBeenCalled()
      expect(t.last().output).toBe('off')
    })
  })

  it('choosing no camera empties the OBS video source', async () => {
    const t = setup()
    await t.live.boot()
    await t.live.saveSettings({ primarySource: { kind: 'none' } })
    expect(t.ctl().setSource).toHaveBeenLastCalledWith('primary', { kind: 'none' })
  })

  it('an image as primary source is applied once, and again when its file changes', async () => {
    const t = setup()
    await t.live.boot()
    const n = t.ctl().setSource.mock.calls.length
    await t.live.saveSettings({ primarySource: { kind: 'image', path: '/a.png' } })
    await t.live.saveSettings({ primarySource: { kind: 'image', path: '/a.png' } })
    await t.live.saveSettings({ primarySource: { kind: 'image', path: '/b.png' } })
    expect(t.ctl().setSource.mock.calls.slice(n)).toEqual([
      ['primary', { kind: 'image', path: '/a.png' }],
      ['primary', { kind: 'image', path: '/b.png' }]
    ])
  })

  describe('camera preview only while someone looks at it', () => {
    it('no screenshots until the renderer subscribes; none after it unsubscribes', async () => {
      const t = setup()
      await t.live.boot()
      await vi.advanceTimersByTimeAsync(1000)
      expect(t.ctl().screenshot).not.toHaveBeenCalled()
      const previews: string[] = []
      t.live.on('preview', (d: string) => previews.push(d))
      t.live.setPreviewSubscribed(true)
      await vi.advanceTimersByTimeAsync(PREVIEW_MS)
      expect(previews).toEqual(['data:image/jpg;base64,AAAA'])
      t.live.setPreviewSubscribed(false)
      await vi.advanceTimersByTimeAsync(1000)
      expect(t.ctl().screenshot).toHaveBeenCalledTimes(1)
    })

    it('a subscription made before OBS is attached starts the preview on attach; it stops when OBS exits', async () => {
      const t = setup()
      t.live.setPreviewSubscribed(true)
      await t.live.boot()
      await vi.advanceTimersByTimeAsync(PREVIEW_MS)
      expect(t.ctl().screenshot).toHaveBeenCalledTimes(1)
      t.obs.emit('exit', null)
      await vi.advanceTimersByTimeAsync(1000)
      expect(t.ctl().screenshot).toHaveBeenCalledTimes(1)
    })

    it('pauses while the window is hidden or minimised, resumes when shown', async () => {
      const t = setup()
      await t.live.boot()
      t.live.setPreviewSubscribed(true)
      t.live.setWindowVisible(false)
      await vi.advanceTimersByTimeAsync(1000)
      expect(t.ctl().screenshot).not.toHaveBeenCalled()
      t.live.setWindowVisible(true)
      await vi.advanceTimersByTimeAsync(PREVIEW_MS)
      expect(t.ctl().screenshot).toHaveBeenCalledTimes(1)
    })
  })

  describe('audio level only while someone looks at it', () => {
    it('audio levels are not forwarded while the window is hidden', async () => {
      const t = setup()
      await t.live.boot()
      const cb = (t.ctl().audioLevel$.mock.calls as unknown as [(db: number) => void][])[0][0]
      const levels: number[] = []
      t.live.on('audio-level', (db: number) => levels.push(db))
      cb(-20)
      t.live.setWindowVisible(false)
      cb(-10)
      t.live.setWindowVisible(true)
      cb(-5)
      expect(levels).toEqual([-20, -5])
    })
  })

  describe('I2 OBS down is recoverable', () => {
    it('boot retries obs start with backoff', async () => {
      const t = setup()
      t.obs.start.mockRejectedValueOnce(new Error('not yet'))
      const p = t.live.boot()
      await vi.advanceTimersByTimeAsync(2_000)
      await p
      expect(t.obs.start).toHaveBeenCalledTimes(2)
      expect(t.last().obs).toBe('running')
      expect(t.last().warning).toBeUndefined()
    })

    it('start when obs is down restarts obs first, then goes live', async () => {
      const t = setup()
      await t.live.boot()
      await t.live.start('Conf')
      t.obs.emit('exit', null) // restarts exhausted
      expect(t.last()).toMatchObject({ obs: 'down', phase: 'error' })
      const r = await t.live.start('Conf')
      await t.live.settled()
      expect(r).toEqual({ ok: true, reused: true, canStream: true })
      expect(t.obs.start).toHaveBeenCalledTimes(2)
      expect(t.controllerFactory).toHaveBeenCalledTimes(2) // the queued 'ready' does not attach twice
      expect(t.ctl().startStream).toHaveBeenCalledTimes(1)
      expect(t.last()).toMatchObject({ phase: 'live', obs: 'running' })
      expect(t.last().warning).toBeUndefined()
    })

    it('start after an attach failure restarts obs', async () => {
      const t = setup()
      t.controllerFactory.mockImplementationOnce(async () => {
        const c = fakeController(t.log)
        c.ensureScene.mockRejectedValue(new Error('scene boom'))
        t.ctls.push(c)
        return c
      })
      await expect(t.live.boot()).rejects.toThrow()
      const r = await t.live.start('Conf')
      expect(r.ok).toBe(true)
      expect(t.obs.stop).toHaveBeenCalledTimes(1)
      expect(t.obs.start).toHaveBeenCalledTimes(2)
      expect(t.last()).toMatchObject({ phase: 'live', obs: 'running' })
    })

    it('start when obs cannot be restarted reports the failure', async () => {
      const t = setup()
      await t.live.boot()
      t.obs.emit('exit', null)
      t.obs.start.mockRejectedValue(new Error('dead'))
      const p = t.live.start('Conf')
      await vi.advanceTimersByTimeAsync(2_000 + 5_000 + 10_000 + 30_000)
      expect(await p).toEqual({ ok: false, message: MSG_BOOT_FAILED })
      expect(t.last()).toMatchObject({ obs: 'down', warning: MSG_BOOT_FAILED })
      expect(t.captions.open).not.toHaveBeenCalled()
    })

    it('start while obs is still booting is refused without killing the booting OBS', async () => {
      const t = setup()
      let release: () => void = () => {}
      t.obs.start.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            release = () => {
              const conn = { port: 4900, password: 'pw' }
              t.obs.emit('ready', conn)
              resolve(conn)
            }
          })
      )
      const boot = t.live.boot()
      await flush()
      expect(await t.live.start('Conf')).toEqual({ ok: false, message: MSG_OBS_NOT_READY })
      expect(t.obs.stop).not.toHaveBeenCalled()
      expect(t.obs.start).toHaveBeenCalledTimes(1)
      release()
      await boot
      expect(t.last().obs).toBe('running')
      expect((await t.live.start('Conf')).ok).toBe(true)
      expect(t.obs.start).toHaveBeenCalledTimes(1)
    })

    it('start while obs is restarting is refused', async () => {
      const t = setup()
      await t.live.boot()
      t.obs.emit('restarting', 1)
      expect(await t.live.start('Conf')).toEqual({ ok: false, message: MSG_OBS_NOT_READY })
    })

    it('a crash restart shows a notice, cleared by the next start or stop', async () => {
      const t = setup()
      await t.live.boot()
      await t.live.start('Conf')
      t.obs.emit('restarting', 1)
      t.obs.emit('ready', { port: 4200, password: 'p' })
      await t.live.settled()
      expect(t.last().warning).toBe(MSG_OBS_RESTARTED)
      expect(MSG_OBS_RESTARTED).toBe('OBS a redémarré automatiquement.')
      await t.live.stop()
      expect(t.last().warning).toBeUndefined()
      t.obs.emit('restarting', 1)
      t.obs.emit('ready', { port: 4201, password: 'p' })
      await t.live.settled()
      expect(t.last().warning).toBe(MSG_OBS_RESTARTED)
      await t.live.start('Conf')
      expect(t.last().warning).toBeUndefined()
    })
  })

  describe('I4 captions offline while live', () => {
    it('after 30 s offline probes the session; 401 asks for login and stops the captions', async () => {
      const t = setup()
      await t.live.boot()
      await t.live.start('Conf')
      const authReq = vi.fn()
      t.live.on('auth-required', authReq)
      t.api.getSession.mockClear()
      t.api.getSession.mockRejectedValue(new UnauthorizedError())
      t.captions.emit('status', 'offline')
      await vi.advanceTimersByTimeAsync(29_999)
      expect(t.api.getSession).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      expect(t.api.getSession).toHaveBeenCalledWith('org1', 's1')
      expect(authReq).toHaveBeenCalledTimes(1)
      expect(t.captions.close).toHaveBeenCalled()
      expect(t.settings.setToken).not.toHaveBeenCalled()
      expect(t.last()).toMatchObject({ phase: 'live', captions: 'offline' })
      t.captions.emit('status', 'offline')
      await vi.advanceTimersByTimeAsync(120_000)
      expect(t.api.getSession).toHaveBeenCalledTimes(1)
      expect(authReq).toHaveBeenCalledTimes(1)
      t.live.resumeCaptions() // after re-login, supervision resumes
      t.captions.emit('status', 'connecting')
      await vi.advanceTimersByTimeAsync(30_000)
      expect(t.api.getSession).toHaveBeenCalledTimes(2)
    })

    it('other probe errors keep waiting and probe again', async () => {
      const t = setup()
      await t.live.boot()
      await t.live.start('Conf')
      const authReq = vi.fn()
      t.live.on('auth-required', authReq)
      t.api.getSession.mockClear()
      t.api.getSession.mockRejectedValue(new Error('LinTO HTTP 502'))
      t.captions.emit('status', 'offline')
      await vi.advanceTimersByTimeAsync(30_000)
      expect(t.api.getSession).toHaveBeenCalledTimes(1)
      expect(authReq).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(30_000)
      expect(t.api.getSession).toHaveBeenCalledTimes(2)
      expect(t.captions.close).not.toHaveBeenCalled()
    })

    it('a session terminated elsewhere is detected by the probe: the show stops with a message', async () => {
      const t = setup()
      await t.live.boot()
      await t.live.start('Conf')
      t.ctl().emitState('active')
      t.api.getSession.mockResolvedValue(session({ status: 'terminated' }))
      t.captions.emit('status', 'offline')
      await vi.advanceTimersByTimeAsync(30_000)
      await t.live.settled()
      expect(t.ctl().stopStream).toHaveBeenCalled()
      expect(t.captions.close).toHaveBeenCalled()
      expect(t.last()).toMatchObject({ phase: 'error', stream: 'off', warning: msgTerminated('Conf') })
      expect(t.last()).not.toHaveProperty('session')
      expect(t.api.terminateSession).not.toHaveBeenCalled()
    })

    it('a session terminated elsewhere is detected after failed stream retries', async () => {
      const t = setup()
      await t.live.boot()
      await t.live.start('Conf')
      const c = t.ctl()
      t.captions.emit('status', 'live')
      c.emitState('active')
      t.api.getSession.mockResolvedValue(session({ status: 'terminated' }))
      c.startStream.mockRejectedValue(new Error('SRT refused'))
      c.emitState('stopped')
      await vi.advanceTimersByTimeAsync(2_000 + 5_000 + 10_000 + 30_000)
      await t.live.settled()
      expect(t.last()).toMatchObject({ phase: 'error', stream: 'off', warning: msgTerminated('Conf') })
      const n = c.startStream.mock.calls.length
      await vi.advanceTimersByTimeAsync(120_000)
      expect(c.startStream.mock.calls.length).toBe(n) // no more retries
    })

    it('captions back live before 30 s cancels the probe', async () => {
      const t = setup()
      await t.live.boot()
      await t.live.start('Conf')
      t.api.getSession.mockClear()
      t.captions.emit('status', 'offline')
      await vi.advanceTimersByTimeAsync(20_000)
      t.captions.emit('status', 'live')
      await vi.advanceTimersByTimeAsync(60_000)
      expect(t.api.getSession).not.toHaveBeenCalled()
    })

    it('no probe once stopped', async () => {
      const t = setup()
      await t.live.boot()
      await t.live.start('Conf')
      t.api.getSession.mockClear()
      t.captions.emit('status', 'offline')
      await t.live.stop()
      await vi.advanceTimersByTimeAsync(60_000)
      expect(t.api.getSession).not.toHaveBeenCalled()
    })

    it('stale captions: hides the overlay box after 30 s offline, restores on next caption', async () => {
      const t = setup()
      await t.live.boot()
      await t.live.start('Conf')
      t.captions.emit('status', 'live')
      t.captions.emit('final', { segmentId: 1, text: 'Bonjour' })
      expect(t.overlay.push).toHaveBeenLastCalledWith({ type: 'final', text: 'Bonjour' })
      t.captions.emit('status', 'offline')
      await vi.advanceTimersByTimeAsync(29_000)
      expect(t.overlay.push).toHaveBeenLastCalledWith({ type: 'final', text: 'Bonjour' })
      await vi.advanceTimersByTimeAsync(1_000)
      expect(t.overlay.push).toHaveBeenLastCalledWith({ type: 'reset' })
      t.captions.emit('status', 'live')
      t.captions.emit('partial', { segmentId: 2, text: 'à tous' })
      expect(t.overlay.push).toHaveBeenLastCalledWith({ type: 'partial', text: 'à tous' })
    })
  })

  describe('auth loss is a single transition', () => {
    it('two consecutive REST 401 while live emit auth-required once; captions untouched', async () => {
      const t = setup()
      await t.live.boot()
      await t.live.start('Conf')
      t.captions.emit('status', 'live')
      const authReq = vi.fn()
      t.live.on('auth-required', authReq)
      t.live.reportUnauthorized()
      t.live.reportUnauthorized()
      expect(authReq).toHaveBeenCalledTimes(1)
      expect(t.last()).toMatchObject({ phase: 'live', captions: 'live' })
      expect(t.captions.close).not.toHaveBeenCalled()
      expect(t.settings.setToken).not.toHaveBeenCalled()
    })

    it('a REST 401 does not disable caption supervision', async () => {
      const t = setup()
      await t.live.boot()
      await t.live.start('Conf')
      t.live.reportUnauthorized()
      t.api.getSession.mockClear()
      t.captions.emit('status', 'offline')
      await vi.advanceTimersByTimeAsync(30_000)
      expect(t.api.getSession).toHaveBeenCalledTimes(1)
    })

    it('a caption socket auth failure after a REST 401 marks captions offline without a second emission', async () => {
      const t = setup()
      await t.live.boot()
      await t.live.start('Conf')
      t.captions.emit('status', 'live')
      const authReq = vi.fn()
      t.live.on('auth-required', authReq)
      t.live.reportUnauthorized()
      t.captions.emit('authError')
      expect(authReq).toHaveBeenCalledTimes(1)
      expect(t.last().captions).toBe('offline')
    })

    it('re-login (resumeCaptions) and stop re-arm the notification', async () => {
      const t = setup()
      await t.live.boot()
      await t.live.start('Conf')
      const authReq = vi.fn()
      t.live.on('auth-required', authReq)
      t.live.reportUnauthorized()
      t.live.resumeCaptions()
      t.live.reportUnauthorized()
      expect(authReq).toHaveBeenCalledTimes(2)
      await t.live.stop()
      t.live.reportUnauthorized()
      expect(authReq).toHaveBeenCalledTimes(3)
    })
  })

  it('a later successful output window clears the output failure warning', async () => {
    const t = setup()
    await t.live.boot()
    t.ctl().openOutputWindow.mockRejectedValueOnce(new Error('boom'))
    await t.live.showOutputWindow()
    expect(t.last().warning).toBe(MSG_OUTPUT_FAILED + 'boom')
    await t.live.showOutputWindow()
    expect(t.last().warning).toBeUndefined()
    expect(t.last().output).toBe('shown')
  })
})

describe('LiveController and LinTO access rights', () => {
  const live = async (over: Parameters<typeof setup>[0] = {}) => {
    const t = setup(over)
    await t.live.boot()
    await t.live.start('Conf')
    const authReq = vi.fn()
    t.live.on('auth-required', authReq)
    return { t, authReq }
  }

  it('caption socket refused with a valid token: no re-login, warning, joins again after 30 s', async () => {
    const { t, authReq } = await live()
    t.captions.emit('authError')
    await flush()
    expect(authReq).not.toHaveBeenCalled()
    expect(t.settings.setToken).not.toHaveBeenCalled()
    expect(t.last()).toMatchObject({ phase: 'live', captions: 'offline', warning: MSG_CAPTIONS_REFUSED })
    expect(t.captions.open).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(t.captions.open).toHaveBeenCalledTimes(2)
    t.captions.emit('status', 'live')
    expect(t.last().warning).toBeUndefined()
  })

  it('caption socket refused and session refused (403): access lost, the stream goes on, no re-login', async () => {
    const { t, authReq } = await live()
    t.ctl().emitState('active')
    t.api.getSession.mockRejectedValue(new ForbiddenError(403, '', 'Not allowed to do this'))
    t.captions.emit('authError')
    await flush()
    expect(authReq).not.toHaveBeenCalled()
    expect(t.last()).toMatchObject({ phase: 'live', stream: 'active', captions: 'offline', warning: MSG_CAPTIONS_FORBIDDEN })
    expect(t.captions.close).toHaveBeenCalled()
    t.api.getSession.mockClear()
    await vi.advanceTimersByTimeAsync(120_000)
    expect(t.api.getSession).not.toHaveBeenCalled() // no more probing
    expect(t.captions.open).toHaveBeenCalledTimes(1)
  })

  it('LinTO unreachable when the socket refuses: the socket is believed (re-login asked)', async () => {
    const { t, authReq } = await live()
    t.api.getSession.mockRejectedValueOnce(new Error('ECONNRESET'))
    t.captions.emit('authError')
    await flush()
    expect(authReq).toHaveBeenCalledTimes(1)
  })

  it('caption socket refused because the session was deleted: the show ends and says so', async () => {
    const { t, authReq } = await live()
    t.api.getSession.mockRejectedValue(new NotFoundError(404, ''))
    t.captions.emit('authError')
    await flush()
    await t.live.settled()
    expect(authReq).not.toHaveBeenCalled()
    expect(t.last()).toMatchObject({ phase: 'error', stream: 'off', warning: msgDeleted('Conf') })
  })

  it('stale captions and a deleted session: the show ends', async () => {
    const { t } = await live()
    t.api.getSession.mockRejectedValue(new NotFoundError(404, ''))
    t.captions.emit('status', 'offline')
    await vi.advanceTimersByTimeAsync(30_000)
    await t.live.settled()
    expect(t.last()).toMatchObject({ phase: 'error', warning: msgDeleted('Conf') })
  })

  it('stale captions and access lost: warned once, probing stops', async () => {
    const { t, authReq } = await live()
    t.api.getSession.mockRejectedValue(new ForbiddenError(403, ''))
    t.captions.emit('status', 'offline')
    await vi.advanceTimersByTimeAsync(30_000)
    expect(t.last()).toMatchObject({ phase: 'live', warning: MSG_CAPTIONS_FORBIDDEN })
    t.api.getSession.mockClear()
    t.captions.emit('status', 'offline')
    await vi.advanceTimersByTimeAsync(120_000)
    expect(t.api.getSession).not.toHaveBeenCalled()
    expect(authReq).not.toHaveBeenCalled()
  })

  it('terminate refused (role): explained, the show and its stream go on', async () => {
    const { t } = await live()
    t.ctl().emitState('active')
    t.api.terminateSession.mockRejectedValueOnce(new ForbiddenError(403, '', 'Not allowed to do this'))
    await expect(t.live.terminate()).rejects.toThrow(/terminer cette session.*gestionnaire de réunion/)
    expect(t.last().phase).toBe('live')
    expect(t.ctl().startStream).toHaveBeenCalledTimes(2)
  })

  it('terminate on a session deleted meanwhile just ends the show', async () => {
    const { t } = await live()
    t.api.terminateSession.mockRejectedValueOnce(new NotFoundError(404, ''))
    await t.live.terminate()
    expect(t.last()).toMatchObject({ phase: 'idle', stream: 'off' })
  })

  it('a refused session creation is explained and nothing starts', async () => {
    const t = setup({ sessions: [] })
    await t.live.boot()
    t.api.createSession.mockRejectedValueOnce(new ForbiddenError(403, '', 'Organization does not have the required permission'))
    const r = await t.live.start('Nouvelle')
    expect(r).toEqual({ ok: false, message: expect.stringMatching(/sessions ne sont pas activées/) })
    expect(t.last().phase).toBe('idle')
    expect(t.captions.open).not.toHaveBeenCalled()
  })

  it('without a transcriber profile an existing session still starts; without an org nothing does', async () => {
    const t = setup()
    await t.live.boot()
    t.settings.update({ profileId: undefined })
    expect((await t.live.start('Conf')).ok).toBe(true)
    await t.live.stop()
    t.settings.update({ orgId: undefined })
    expect(await t.live.start('Conf')).toEqual({ ok: false, message: MSG_NO_ORG })
  })

  it('stream retries pick up new stream endpoints handed out by LinTO', async () => {
    const { t } = await live()
    const c = t.ctl()
    c.emitState('active')
    c.startStream.mockRejectedValue(new Error('SRT refused'))
    c.emitState('stopped')
    await vi.advanceTimersByTimeAsync(2_000 + 5_000) // two retries on the old endpoint
    t.api.getSession.mockResolvedValue(session({}, SRT_B))
    c.startStream.mockResolvedValue(undefined)
    await vi.advanceTimersByTimeAsync(10_000) // third retry probes the session first
    await t.live.settled()
    const last = c.startStream.mock.calls.at(-1)?.[0] as { server?: string } | undefined
    expect(JSON.stringify(last)).toContain('streamid=b')
  })
})

describe('subtitle language', () => {
  const bilingual = (): Session => ({
    ...session(),
    channels: [{ id: 7, name: 'Conf', streamEndpoints: { srt: SRT_A }, languages: ['fr-FR'], translations: ['en'] }]
  })

  it('the on-air session exposes its language options (from the channel LinTO returned)', async () => {
    const t = setup({ sessions: [bilingual()] })
    await t.live.boot()
    await t.live.start('Conf')
    expect(t.last().session?.languages).toEqual([
      { value: 'original', label: 'Langue originale' },
      { value: 'en', label: 'Anglais' }
    ])
  })

  it('translation choice sends only that language to the overlay', async () => {
    const t = setup({ sessions: [bilingual()] })
    t.settings.update({ subtitleLanguages: { s1: 'en' } })
    await t.live.boot()
    await t.live.start('Conf')
    t.overlay.push.mockClear()
    t.captions.emit('final', { segmentId: 1, text: 'Bonjour', lang: 'fr-FR' })
    t.captions.emit('translation', { segmentId: 1, text: 'Hello', sourceLang: 'fr-FR', targetLang: 'en', final: true })
    t.captions.emit('translation', { segmentId: 1, text: 'Hallo', sourceLang: 'fr-FR', targetLang: 'de', final: true })
    expect(t.overlay.push.mock.calls).toEqual([[{ type: 'final', text: 'Hello' }]])
    expect(t.live.getTranscript().finals).toMatchObject([{ id: 1, text: 'Bonjour' }])
  })

  it('switching language resets the band', async () => {
    const t = setup({ sessions: [bilingual()] })
    await t.live.boot()
    await t.live.start('Conf')
    t.captions.emit('partial', { segmentId: 1, text: 'Bonjour' })
    expect(t.overlay.push).toHaveBeenLastCalledWith({ type: 'partial', text: 'Bonjour' })
    t.overlay.push.mockClear()
    await t.live.setSubtitleLanguage('s1', 'en')
    expect(t.settings.get().subtitleLanguages).toEqual({ s1: 'en' })
    expect(t.overlay.push.mock.calls).toEqual([[{ type: 'reset' }]])
    t.captions.emit('final', { segmentId: 1, text: 'Bonjour à tous' })
    t.captions.emit('translation', { segmentId: 1, text: 'Hello everyone', sourceLang: 'fr-FR', targetLang: 'en', final: true })
    expect(t.overlay.push.mock.calls).toEqual([[{ type: 'reset' }], [{ type: 'final', text: 'Hello everyone' }]])
  })

  it('smoothing holds captions back until stable; a language switch drops what is queued', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] })
    const t = setup({ sessions: [bilingual()], settings: { subtitleSmoothingMs: 1000 } })
    await t.live.boot()
    await t.live.start('Conf')
    t.overlay.push.mockClear()
    t.captions.emit('partial', { segmentId: 1, text: 'Bonjour' })
    expect(t.overlay.push).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1000)
    expect(t.overlay.push).toHaveBeenLastCalledWith({ type: 'partial', text: 'Bonjour' })
    t.captions.emit('final', { segmentId: 1, text: 'Bonjour à tous les amis' })
    t.overlay.push.mockClear()
    await t.live.setSubtitleLanguage('s1', 'en')
    await vi.advanceTimersByTimeAsync(5000)
    expect(t.overlay.push.mock.calls).toEqual([[{ type: 'reset' }]])
  })

  it('choosing the language of a session not on air only saves it', async () => {
    const t = setup()
    await t.live.boot()
    await t.live.start('Conf')
    t.overlay.push.mockClear()
    await t.live.setSubtitleLanguage('other', 'en')
    expect(t.settings.get().subtitleLanguages).toEqual({ other: 'en' })
    expect(t.overlay.push).not.toHaveBeenCalled()
  })

  it('cross subtitles show each speaker in the other spoken language', async () => {
    const t = setup({ sessions: [{
      ...session(),
      channels: [{ id: 7, name: 'Conf', streamEndpoints: { srt: SRT_A }, languages: ['fr-FR', 'en-US'], translations: ['en', 'fr'] }]
    }] })
    t.settings.update({ subtitleLanguages: { s1: 'crossSubtitles' } })
    await t.live.boot()
    await t.live.start('Conf')
    t.overlay.push.mockClear()
    t.captions.emit('final', { segmentId: 1, text: 'Bonjour', lang: 'fr-FR' })
    t.captions.emit('translation', { segmentId: 1, text: 'Hello', sourceLang: 'fr-FR', targetLang: 'en', final: true })
    t.captions.emit('translation', { segmentId: 1, text: 'Bonjour', sourceLang: 'fr-FR', targetLang: 'fr', final: true })
    t.captions.emit('final', { segmentId: 2, text: 'Thanks', lang: 'en-US' })
    t.captions.emit('translation', { segmentId: 2, text: 'Merci', sourceLang: 'en-US', targetLang: 'fr', final: true })
    expect(t.overlay.push.mock.calls).toEqual([[{ type: 'final', text: 'Hello' }], [{ type: 'final', text: 'Merci' }]])
  })

  it('translations are ignored in the original language', async () => {
    const t = setup({ sessions: [bilingual()] })
    await t.live.boot()
    await t.live.start('Conf')
    t.overlay.push.mockClear()
    t.captions.emit('translation', { segmentId: 1, text: 'Hello', sourceLang: 'fr-FR', targetLang: 'en', final: true })
    t.captions.emit('final', { segmentId: 1, text: 'Bonjour', lang: 'fr-FR' })
    expect(t.overlay.push.mock.calls).toEqual([[{ type: 'final', text: 'Bonjour' }]])
  })

  it('a choice the session no longer offers falls back to the original language', async () => {
    const t = setup({ sessions: [bilingual()] })
    t.settings.update({ subtitleLanguages: { s1: 'de' } })
    await t.live.boot()
    await t.live.start('Conf')
    t.overlay.push.mockClear()
    t.captions.emit('translation', { segmentId: 1, text: 'Hallo', sourceLang: 'fr-FR', targetLang: 'de', final: true })
    t.captions.emit('final', { segmentId: 1, text: 'Bonjour', lang: 'fr-FR' })
    expect(t.overlay.push.mock.calls).toEqual([[{ type: 'final', text: 'Bonjour' }]])
  })

  it('choosing the language already shown does nothing', async () => {
    const t = setup({ sessions: [bilingual()] })
    t.settings.update({ subtitleLanguages: { s1: 'en' } })
    await t.live.boot()
    await t.live.start('Conf')
    t.overlay.push.mockClear()
    t.settings.update.mockClear()
    await t.live.setSubtitleLanguage('s1', 'en')
    expect(t.settings.update).not.toHaveBeenCalled()
    expect(t.overlay.push).not.toHaveBeenCalled()
  })

  it('« Sous-titres croisés » at creation: the new session starts in cross subtitles', async () => {
    const created: Session = {
      ...session({ id: 'new', name: 'Nouvelle' }),
      channels: [{ id: 7, name: 'Nouvelle', streamEndpoints: { srt: SRT_A }, languages: ['fr-FR', 'en-US'], translations: ['en', 'fr'] }]
    }
    const t = setup({ sessions: [] })
    t.api.getSession.mockResolvedValue(created)
    await t.live.boot()
    await t.live.start('Nouvelle', { translations: ['en', 'fr'], visibility: 'organization', crossSubtitles: true })
    expect(t.settings.get().subtitleLanguages).toEqual({ new: 'crossSubtitles' })
    t.overlay.push.mockClear()
    t.captions.emit('final', { segmentId: 1, text: 'Bonjour', lang: 'fr-FR' })
    t.captions.emit('translation', { segmentId: 1, text: 'Hello', sourceLang: 'fr-FR', targetLang: 'en', final: true })
    expect(t.overlay.push.mock.calls).toEqual([[{ type: 'final', text: 'Hello' }]])
  })

  it('« Sous-titres croisés » is not set when LinTO did not give the session both translations', async () => {
    const created: Session = {
      ...session({ id: 'new', name: 'Nouvelle' }),
      channels: [{ id: 7, name: 'Nouvelle', streamEndpoints: { srt: SRT_A }, languages: ['fr-FR', 'en-US'], translations: ['en'] }]
    }
    const t = setup({ sessions: [] })
    t.api.getSession.mockResolvedValue(created)
    await t.live.boot()
    await t.live.start('Nouvelle', { translations: ['en', 'fr'], visibility: 'organization', crossSubtitles: true })
    expect(t.settings.get().subtitleLanguages).toBeUndefined()
  })

  it('start passes create options to createSession', async () => {
    const t = setup({ sessions: [] })
    await t.live.boot()
    await t.live.start('Nouvelle', { translations: ['en'], visibility: 'public' })
    expect(t.api.createSession).toHaveBeenCalledWith('org1', 'Nouvelle', 3, { translations: ['en'], visibility: 'public' })
  })
})

describe('QR code', () => {
  const lastStyle = (t: ReturnType<typeof setup>) =>
    t.overlay.push.mock.calls.map((c) => c[0]).filter((m) => m.type === 'style').at(-1)

  it('qr is sent on air only when displayed', async () => {
    const t = setup()
    t.settings.update({ qr: { display: true, pinned: false, frequency: 60, duration: 15 } })
    await t.live.boot()
    await t.live.saveSettings({ subtitlesVisible: true })
    expect(lastStyle(t)).toMatchObject({ qr: null })
    await t.live.start('Conf')
    expect(lastStyle(t)).toMatchObject({
      qr: { svg: '<svg>https://studio.linto.ai/interface/org1/sessions/s1</svg>', display: true, pinned: false, frequency: 60, duration: 15 }
    })
    await t.live.saveSettings({ qr: { display: false, pinned: false, frequency: 60, duration: 15 } })
    expect(lastStyle(t)).toMatchObject({ qr: null })
    await t.live.saveSettings({ qr: { display: true, pinned: true, frequency: 30, duration: 5 } })
    expect(lastStyle(t)).toMatchObject({ qr: { pinned: true, frequency: 30, duration: 5 } })
    await t.live.stop()
    expect(lastStyle(t)).toMatchObject({ qr: null })
  })
})

describe('primary source unavailable on attach', () => {
  const failingPrimary = (t: ReturnType<typeof setup>): void => {
    const make = t.controllerFactory.getMockImplementation()!
    t.controllerFactory.mockImplementationOnce(async () => {
      const c = await make()
      c.setSource.mockImplementation(async (slot: string) => {
        if (slot === 'primary') throw new Error('fichier introuvable')
      })
      return c
    })
  }

  it('is a warning', async () => {
    const t = setup()
    failingPrimary(t)
    await t.live.boot()
    expect(t.last()).toMatchObject({ obs: 'running', warning: MSG_PRIMARY_FAILED + 'fichier introuvable' })
  })

  it('is cleared once another primary source is set', async () => {
    const t = setup()
    failingPrimary(t)
    await t.live.boot()
    t.ctl().setSource.mockImplementation(async () => {})
    await t.live.saveSettings({ primarySource: { kind: 'device', id: 'cam2' } })
    expect(t.last().warning).toBeUndefined()
  })

  it('does not replace an OBS warning (crash restart notice)', async () => {
    const t = setup()
    await t.live.boot()
    failingPrimary(t)
    t.obs.emit('restarting', 1)
    t.obs.emit('ready', { port: 4100, password: 'pw2' })
    await t.live.settled()
    expect(t.last().warning).toBe(MSG_OBS_RESTARTED)
  })
})

describe('screen and window capture', () => {
  const screenSrc = { kind: 'screen', id: 'UUID-1', name: 'Écran intégré' } as const

  it('without the screen recording access, a saved capture is not handed to OBS and says why', async () => {
    const t = setup({ settings: { primarySource: screenSrc, backupSource: { kind: 'window', id: '42', name: 'Slides' } }, canCaptureScreen: () => false })
    await t.live.boot()
    expect(t.ctl().setSource.mock.calls).toEqual([['primary', { kind: 'none' }]])
    expect(t.last()).toMatchObject({ obs: 'running', warning: MSG_PRIMARY_FAILED + MSG_NO_SCREEN_ACCESS })
  })

  it('with the access, a capture is set like any source, and a new window id is a change', async () => {
    const t = setup({ canCaptureScreen: () => true })
    await t.live.boot()
    t.ctl().setSource.mockClear()
    await t.live.saveSettings({ primarySource: screenSrc })
    await t.live.saveSettings({ primarySource: screenSrc })
    await t.live.saveSettings({ primarySource: { kind: 'window', id: '42', name: 'Slides' } })
    await t.live.saveSettings({ primarySource: { kind: 'window', id: '43', name: 'Slides' } })
    expect(t.ctl().setSource.mock.calls.map((c) => (c[1] as { id: string }).id)).toEqual(['UUID-1', '42', '43'])
  })

  it('choosing a capture without the access fails (nothing is asked of OBS)', async () => {
    const t = setup({ canCaptureScreen: () => false })
    await t.live.boot()
    t.ctl().setSource.mockClear()
    await expect(t.live.saveSettings({ primarySource: screenSrc })).rejects.toThrow(MSG_NO_SCREEN_ACCESS)
    expect(t.ctl().setSource).not.toHaveBeenCalled()
  })
})

describe('OBS exit during a show', () => {
  it('drops the QR code and the session watermark from the overlay, like Arrêter', async () => {
    const t = setup({ sessions: [session({ meta: { '@watermark': { display: true, pinned: true, content: 'Salle A' } } })] })
    t.settings.update({ qr: { display: true, pinned: false, frequency: 60, duration: 15 } })
    await t.live.boot()
    await t.live.start('Conf')
    const styles = () => t.overlay.push.mock.calls.map((c) => c[0]).filter((m) => m.type === 'style')
    expect(styles().at(-1)).toMatchObject({ qr: { display: true }, watermark: { display: true, content: 'Salle A' } })
    t.obs.emit('exit', null)
    expect(styles().at(-1)).toMatchObject({ qr: null, watermark: { display: false, pinned: false } })
    // Changing a setting afterwards does not bring them back.
    await t.live.saveSettings({ subtitlesVisible: true })
    expect(styles().at(-1)).toMatchObject({ qr: null, watermark: { display: false } })
  })
})

describe('stream retry backoff across shows', () => {
  it('starts the next show with the first (short) retry delay', async () => {
    const t = setup()
    await t.live.boot()
    await t.live.start('Conf')
    const c = t.ctl()
    c.startStream.mockRejectedValue(new Error('refused'))
    for (let i = 0; i < 4; i++) {
      c.emitState('stopped')
      await vi.advanceTimersByTimeAsync(31_000)
    }
    await t.live.stop()
    await t.live.start('Conf')
    const afterStart = c.startStream.mock.calls.length
    c.emitState('stopped')
    await vi.advanceTimersByTimeAsync(2_500)
    expect(c.startStream.mock.calls.length - afterStart).toBe(1)
  })
})

describe('backup source', () => {
  const BACKUP = { kind: 'image', path: '/secours.png' } as const

  it('applies both sources on attach', async () => {
    const t = setup({ settings: { backupSource: BACKUP } })
    await t.live.boot()
    expect(t.ctl().setSource).toHaveBeenCalledWith('primary', { kind: 'device', id: 'cam' })
    expect(t.ctl().setSource).toHaveBeenCalledWith('backup', BACKUP)
    expect(t.ctl().setBackupVisible).toHaveBeenCalledWith(false)
    expect(t.last().videoOnAir).toBe('primary')
  })

  it('monitor shows the backup when the primary goes black', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] })
    const t = setup({ settings: { backupSource: BACKUP }, luma: () => BLACK })
    await t.live.boot()
    await vi.advanceTimersByTimeAsync(1500)
    expect(t.ctl().setBackupVisible).not.toHaveBeenCalledWith(true)
    await vi.advanceTimersByTimeAsync(1000)
    expect(t.ctl().setBackupVisible).toHaveBeenLastCalledWith(true)
    expect(t.last().videoOnAir).toBe('backup')
  })

  it('a black primary is not absent when blackIsAbsent is off (read live)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] })
    const t = setup({ settings: { backupSource: BACKUP, blackIsAbsent: false }, luma: () => BLACK })
    await t.live.boot()
    await vi.advanceTimersByTimeAsync(3000)
    expect(t.ctl().setBackupVisible).not.toHaveBeenCalledWith(true)
    await t.live.saveSettings({ blackIsAbsent: true })
    await vi.advanceTimersByTimeAsync(3000)
    expect(t.ctl().setBackupVisible).toHaveBeenLastCalledWith(true)
  })

  it('monitor stops on OBS restart and resumes on attach', async () => {
    const t = setup({ settings: { backupSource: BACKUP } })
    await t.live.boot()
    const first = t.ctl()
    await vi.advanceTimersByTimeAsync(1000)
    expect(first.probePrimary).toHaveBeenCalled()
    t.obs.emit('restarting', 1)
    const n = first.probePrimary.mock.calls.length
    await vi.advanceTimersByTimeAsync(5000)
    expect(first.probePrimary).toHaveBeenCalledTimes(n)
    t.obs.emit('ready', { port: 4100, password: 'pw2' })
    await t.live.settled()
    const second = t.ctl()
    expect(second).not.toBe(first)
    expect(second.setSource).toHaveBeenCalledWith('backup', BACKUP)
    await vi.advanceTimersByTimeAsync(1000)
    expect(second.probePrimary).toHaveBeenCalled()
    expect(first.probePrimary).toHaveBeenCalledTimes(n)
  })

  it('no monitor without backup', async () => {
    const t = setup()
    await t.live.boot()
    await vi.advanceTimersByTimeAsync(5000)
    expect(t.ctl().probePrimary).not.toHaveBeenCalled()
    expect(t.ctl().setSource).toHaveBeenCalledWith('backup', { kind: 'none' })
    expect(t.ctl().setBackupVisible).toHaveBeenCalledWith(false) // hides a backup left visible by an earlier OBS run
    expect(t.last()).not.toHaveProperty('videoOnAir')
  })

  it('choosing a backup starts the monitor, removing it stops it and hides it', async () => {
    const t = setup()
    await t.live.boot()
    await t.live.saveSettings({ backupSource: BACKUP })
    expect(t.ctl().setSource).toHaveBeenLastCalledWith('backup', BACKUP)
    await vi.advanceTimersByTimeAsync(1000)
    expect(t.ctl().probePrimary).toHaveBeenCalled()
    expect(t.last().videoOnAir).toBe('primary')
    await t.live.saveSettings({ backupSource: { kind: 'none' } })
    expect(t.ctl().setSource).toHaveBeenLastCalledWith('backup', { kind: 'none' })
    expect(t.ctl().setBackupVisible).toHaveBeenLastCalledWith(false)
    const n = t.ctl().probePrimary.mock.calls.length
    await vi.advanceTimersByTimeAsync(5000)
    expect(t.ctl().probePrimary).toHaveBeenCalledTimes(n)
    expect(t.last()).not.toHaveProperty('videoOnAir')
  })

  it('another backup file keeps the running monitor and what is on air', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] })
    const t = setup({ settings: { backupSource: BACKUP }, luma: () => BLACK })
    await t.live.boot()
    await vi.advanceTimersByTimeAsync(2500)
    expect(t.last().videoOnAir).toBe('backup')
    const visibility = t.ctl().setBackupVisible.mock.calls.length
    await t.live.saveSettings({ backupSource: { kind: 'video', path: '/boucle.mp4' } })
    expect(t.ctl().setSource).toHaveBeenLastCalledWith('backup', { kind: 'video', path: '/boucle.mp4' })
    expect(t.ctl().setBackupVisible).toHaveBeenCalledTimes(visibility)
    expect(t.last().videoOnAir).toBe('backup')
  })

  it('OBS restarting while the backup is being set: no monitor on the dead controller', async () => {
    const t = setup()
    await t.live.boot()
    const first = t.ctl()
    let release!: () => void
    first.setSource.mockImplementationOnce(() => new Promise<void>((r) => (release = r)))
    const saving = t.live.saveSettings({ backupSource: BACKUP })
    await flush()
    t.obs.emit('restarting', 1)
    release()
    await saving
    await vi.advanceTimersByTimeAsync(5000)
    expect(first.probePrimary).not.toHaveBeenCalled()
    expect(t.last()).not.toHaveProperty('videoOnAir')
  })

  it('a backup that cannot be set up on attach runs no monitor', async () => {
    const t = setup({ settings: { backupSource: BACKUP } })
    t.controllerFactory.mockImplementationOnce(async () => {
      const c = fakeController(t.log)
      c.setSource.mockImplementation(async (slot: string) => {
        if (slot === 'backup') throw new Error('fichier introuvable')
      })
      t.ctls.push(c)
      return c
    })
    await t.live.boot()
    await vi.advanceTimersByTimeAsync(5000)
    expect(t.ctl().probePrimary).not.toHaveBeenCalled()
    expect(t.ctl().setBackupVisible).toHaveBeenCalledWith(false)
    expect(t.last()).not.toHaveProperty('videoOnAir')
  })
})

describe('LiveController online broadcast', () => {
  const SERVER = 'rtmp://a.rtmp.youtube.com/live2'
  const bc = (over: Partial<Settings> = {}) => ({ broadcastEnabled: true, broadcastServer: SERVER, ...over })

  it('publishes with the key read at Démarrer, then points OBS at the local relay — never at the key', async () => {
    const t = setup({ settings: bc({ recordEnabled: true }), broadcastKey: 'abcd-1234' })
    await t.live.boot()
    await t.live.start('Conf')
    await flush()
    expect(t.openBroadcast).toHaveBeenCalledWith({ server: SERVER, key: 'abcd-1234' })
    expect(t.ctl().startBroadcast).toHaveBeenCalledWith('unix:/tmp/l1/obs.sock')
    expect(t.log.filter((l) => /Broadcast/.test(l))).toEqual([`openBroadcast:${SERVER}`, 'startBroadcast:unix:/tmp/l1/obs.sock'])
    expect(t.ctl().startRecord).not.toHaveBeenCalled()
    expect(t.mkdirp).not.toHaveBeenCalled()
    expect(t.last()).toMatchObject({ phase: 'live', recording: 'on', recordingTarget: 'broadcast' })
    await t.live.stop()
    await flush()
    expect(t.ctl().stopRecord).toHaveBeenCalledTimes(1)
    expect(t.broadcasts[0].closed).toBe(true)
    expect(t.last()).toMatchObject({ phase: 'idle', recording: 'off' })
    expect(t.last()).not.toHaveProperty('recordingTarget')
    expect(t.saved).toEqual([]) // a broadcast leaves no file
  })

  it('a recording says so in the state too', async () => {
    const t = setup({ settings: { recordEnabled: true } })
    await t.live.boot()
    await t.live.start('Conf')
    await flush()
    expect(t.last()).toMatchObject({ recording: 'on', recordingTarget: 'file' })
  })

  it('without a server: an error, the show goes on', async () => {
    const t = setup({ settings: { broadcastEnabled: true } })
    await t.live.boot()
    await t.live.start('Conf')
    await flush()
    expect(t.openBroadcast).not.toHaveBeenCalled()
    expect(t.last()).toMatchObject({ phase: 'live', recording: 'error', warning: MSG_BROADCAST_FAILED + MSG_BROADCAST_NO_SERVER })
  })

  it('the platform refuses: its reason, OBS not started, the show goes on', async () => {
    const t = setup({ settings: bc(), broadcastKey: 'k' })
    t.failBroadcast(new Error('le serveur refuse la diffusion (NetStream.Publish.BadName) : vérifier la clé de stream.'))
    await t.live.boot()
    await t.live.start('Conf')
    await flush()
    expect(t.ctl().startBroadcast).not.toHaveBeenCalled()
    expect(t.last()).toMatchObject({
      phase: 'live', recording: 'error',
      warning: MSG_BROADCAST_FAILED + 'le serveur refuse la diffusion (NetStream.Publish.BadName) : vérifier la clé de stream.'
    })
  })

  it('OBS never starts sending: error after the wait, the platform connection closed', async () => {
    const t = setup({ settings: bc(), broadcastKey: 'k' })
    await t.live.boot()
    t.ctl().recordStarts = false
    await t.live.start('Conf')
    await vi.advanceTimersByTimeAsync(RECORD_WAIT_MS)
    expect(t.last()).toMatchObject({ phase: 'live', recording: 'error', warning: MSG_BROADCAST_FAILED + MSG_BROADCAST_NOT_STARTED })
    expect(t.broadcasts[0].closed).toBe(true)
  })

  it('the platform drops the connection during the show: its reason, nothing announced', async () => {
    const t = setup({ settings: bc(), broadcastKey: 'k' })
    await t.live.boot()
    await t.live.start('Conf')
    await flush()
    t.broadcasts[0].drop(new Error('le serveur de diffusion a fermé la connexion.'))
    t.ctl().emitRecord({ active: false, path: 'unix:/tmp/l/obs.sock' }) // the relay then ends OBS's output
    expect(t.last()).toMatchObject({ phase: 'live', recording: 'error', warning: MSG_BROADCAST_FAILED + 'le serveur de diffusion a fermé la connexion.' })
    expect(t.saved).toEqual([])
  })

  it('OBS stops its output by itself: broadcast error, the platform connection closed', async () => {
    const t = setup({ settings: bc(), broadcastKey: 'k' })
    await t.live.boot()
    await t.live.start('Conf')
    await flush()
    t.ctl().emitRecord({ active: false, path: 'unix:/tmp/l/obs.sock' })
    expect(t.last()).toMatchObject({ recording: 'error', warning: MSG_BROADCAST_FAILED + MSG_BROADCAST_STOPPED })
    expect(t.broadcasts[0].closed).toBe(true)
  })

  it('OBS restart: publishes again with the key of this show; a new key applies at the next Démarrer', async () => {
    let key = 'old'
    const t = setup({ settings: bc() })
    t.settings.getBroadcastKey.mockImplementation(() => key)
    await t.live.boot()
    await t.live.start('Conf')
    await flush()
    key = 'new'
    t.obs.emit('restarting', 1)
    expect(t.broadcasts[0].closed).toBe(true) // that OBS run is gone
    await t.obs.start()
    await t.live.settled()
    await flush()
    expect(t.openBroadcast).toHaveBeenLastCalledWith({ server: SERVER, key: 'old' })
    expect(t.ctl().startBroadcast).toHaveBeenCalledWith('unix:/tmp/l2/obs.sock')
    await t.live.stop()
    await t.live.start('Conf')
    await flush()
    expect(t.openBroadcast).toHaveBeenLastCalledWith({ server: SERVER, key: 'new' })
  })
})

describe('LiveController recording', () => {
  it('is off before any show', () => {
    expect(setup().last().recording).toBe('off')
  })

  it('records when enabled at Démarrer', async () => {
    const t = setup({ settings: { recordEnabled: true } })
    await t.live.boot()
    await t.live.start('Conf')
    await flush()
    expect(t.ctl().startRecord).toHaveBeenCalledWith(REC_DIR, 'Conf')
    // OBS does not create the record directory: it is created first, after the show is applied.
    expect(t.log.filter((l) => /^(mkdirp|startRecord|startStream)/.test(l))).toEqual([
      `startStream:${SRT_A}`, `mkdirp:${REC_DIR}`, 'startRecord:Conf'
    ])
    expect(t.last()).toMatchObject({ phase: 'live', recording: 'on' })
    await t.live.stop()
    await flush()
    expect(t.ctl().stopRecord).toHaveBeenCalledTimes(1)
    expect(t.last()).toMatchObject({ phase: 'idle', recording: 'off' })
    expect(t.saved).toEqual([t.ctl().recordPath]) // once, though OBS also reports the stop
  })

  it('records into the chosen folder', async () => {
    const t = setup({ settings: { recordEnabled: true, recordDir: '/mnt/rec' } })
    await t.live.boot()
    await t.live.start('Conf')
    expect(t.mkdirp).toHaveBeenCalledWith('/mnt/rec')
    expect(t.ctl().startRecord).toHaveBeenCalledWith('/mnt/rec', 'Conf')
  })

  it('does not record when disabled', async () => {
    const t = setup()
    await t.live.boot()
    await t.live.start('Conf')
    await t.live.stop()
    expect(t.ctl().startRecord).not.toHaveBeenCalled()
    expect(t.ctl().stopRecord).not.toHaveBeenCalled()
    expect(t.mkdirp).not.toHaveBeenCalled()
    expect(t.last().recording).toBe('off')
  })

  it('ticking during a show changes nothing until the next Démarrer', async () => {
    const t = setup()
    await t.live.boot()
    await t.live.start('Conf')
    await t.live.saveSettings({ recordEnabled: true })
    expect(t.ctl().startRecord).not.toHaveBeenCalled()
    expect(t.last().recording).toBe('off')
    await t.live.stop()
    await t.live.start('Conf')
    expect(t.ctl().startRecord).toHaveBeenCalledTimes(1)
  })

  it('unticking during a show keeps recording it', async () => {
    const t = setup({ settings: { recordEnabled: true } })
    await t.live.boot()
    await t.live.start('Conf')
    await flush()
    await t.live.saveSettings({ recordEnabled: false })
    expect(t.ctl().stopRecord).not.toHaveBeenCalled()
    expect(t.last().recording).toBe('on')
  })

  it('OBS restart resumes recording', async () => {
    const t = setup({ settings: { recordEnabled: true } })
    await t.live.boot()
    await t.live.start('Conf')
    await flush()
    const first = t.ctl()
    t.obs.emit('restarting', 1)
    expect(t.last().recording).toBe('off')
    t.obs.emit('ready', { port: 9, password: 'x' })
    await t.live.settled()
    await flush()
    expect(t.ctl()).not.toBe(first)
    expect(t.ctl().startRecord).toHaveBeenCalledWith(REC_DIR, 'Conf') // a new file (new timestamp)
    expect(first.startRecord).toHaveBeenCalledTimes(1)
    expect(t.last()).toMatchObject({ phase: 'live', recording: 'on' })
  })

  it('session switch closes and reopens the file', async () => {
    const t = setup({ sessions: [session({ id: 'a', name: 'A' }), session({ id: 'b', name: 'B' }, SRT_B)], settings: { recordEnabled: true } })
    await t.live.boot()
    await t.live.start('A')
    await flush()
    t.log.length = 0
    await t.live.start('B')
    await flush()
    expect(t.log.filter((l) => /Record/.test(l))).toEqual(['stopRecord', 'startRecord:B'])
    expect(t.saved).toHaveLength(1)
    expect(t.last()).toMatchObject({ phase: 'live', recording: 'on', session: { name: 'B' } })
  })

  it('session switch waits for OBS to report the old recording stopped before starting the new file', async () => {
    const t = setup({ sessions: [session({ id: 'a', name: 'A' }), session({ id: 'b', name: 'B' }, SRT_B)], settings: { recordEnabled: true } })
    await t.live.boot()
    await t.live.start('A')
    await flush()
    const c = t.ctl()
    // StopRecord answers before the output has stopped; OBS refuses StartRecord (OutputRunning) until then.
    let outputStopped = false
    c.stopRecord.mockImplementationOnce(async () => {
      t.log.push('stopRecord')
      setTimeout(() => {
        outputStopped = true
        c.emitRecord({ active: false, path: c.recordPath })
      }, 300)
      return c.recordPath
    })
    const startRecord = c.startRecord.getMockImplementation()!
    c.startRecord.mockImplementation(async (dir: string, base: string) => {
      if (!outputStopped) throw Object.assign(new Error('output running'), { code: 500 })
      return startRecord(dir, base)
    })
    t.log.length = 0
    const started = t.live.start('B')
    await vi.advanceTimersByTimeAsync(400)
    await started
    await flush()
    expect(t.log.filter((l) => /Record/.test(l))).toEqual(['stopRecord', 'startRecord:B'])
    expect(c.startRecord).toHaveBeenCalledTimes(2) // A, then B once: no refused attempt
    expect(t.saved).toEqual([c.recordPath])
    expect(t.last()).toMatchObject({ phase: 'live', recording: 'on', session: { name: 'B' } })
  })

  it('StartRecord refused with OutputRunning is retried a few times', async () => {
    const t = setup({ settings: { recordEnabled: true } })
    await t.live.boot()
    const outputRunning = Object.assign(new Error('output running'), { code: 500 })
    t.ctl().startRecord.mockRejectedValueOnce(outputRunning).mockRejectedValueOnce(outputRunning)
    const started = t.live.start('Conf')
    await vi.advanceTimersByTimeAsync(1_000)
    await started
    await flush()
    expect(t.ctl().startRecord).toHaveBeenCalledTimes(3)
    expect(t.last().recording).toBe('on')
  })

  it('StartRecord still refused with OutputRunning after the retries is a recording failure', async () => {
    const t = setup({ settings: { recordEnabled: true } })
    await t.live.boot()
    t.ctl().startRecord.mockRejectedValue(Object.assign(new Error('output running'), { code: 500 }))
    const started = t.live.start('Conf')
    await vi.advanceTimersByTimeAsync(5_000)
    await started
    await flush()
    const n = t.ctl().startRecord.mock.calls.length
    expect(n).toBeGreaterThan(1)
    expect(n).toBeLessThanOrEqual(6)
    expect(t.last()).toMatchObject({ phase: 'live', recording: 'error' })
    expect(t.last().warning).toMatch(new RegExp('^' + MSG_RECORD_FAILED))
  })

  it('switching to a session after unticking stops recording', async () => {
    const t = setup({ sessions: [session({ id: 'a', name: 'A' }), session({ id: 'b', name: 'B' }, SRT_B)], settings: { recordEnabled: true } })
    await t.live.boot()
    await t.live.start('A')
    await t.live.saveSettings({ recordEnabled: false })
    await t.live.start('B')
    expect(t.ctl().stopRecord).toHaveBeenCalledTimes(1)
    expect(t.ctl().startRecord).toHaveBeenCalledTimes(1)
    expect(t.last().recording).toBe('off')
  })

  it('record failure is a warning, the show goes on', async () => {
    const t = setup({ settings: { recordEnabled: true } })
    await t.live.boot()
    t.ctl().startRecord.mockRejectedValueOnce(new Error('disque plein'))
    const r = await t.live.start('Conf')
    expect(r.ok).toBe(true)
    expect(t.last()).toMatchObject({ phase: 'live', recording: 'error', warning: MSG_RECORD_FAILED + 'disque plein' })
    expect(t.ctl().startStream).toHaveBeenCalled()
  })

  it('a folder that cannot be created is a record failure', async () => {
    const t = setup({ settings: { recordEnabled: true } })
    await t.live.boot()
    t.mkdirp.mockRejectedValueOnce(new Error('EACCES'))
    await t.live.start('Conf')
    expect(t.ctl().startRecord).not.toHaveBeenCalled()
    expect(t.last()).toMatchObject({ phase: 'live', recording: 'error' })
    expect(t.last().warning?.startsWith(MSG_RECORD_FAILED)).toBe(true)
  })

  it('OBS not reporting the recording started within 5 s is a failure', async () => {
    const t = setup({ settings: { recordEnabled: true } })
    await t.live.boot()
    t.ctl().recordStarts = false
    await t.live.start('Conf')
    await flush()
    expect(t.last().recording).toBe('off')
    await vi.advanceTimersByTimeAsync(4_900)
    expect(t.last().recording).toBe('off')
    await vi.advanceTimersByTimeAsync(200)
    expect(t.last()).toMatchObject({ phase: 'live', recording: 'error' })
    expect(t.last().warning?.startsWith(MSG_RECORD_FAILED)).toBe(true)
    // It starts late after all: the indicator and the warning follow.
    t.ctl().emitRecord({ active: true })
    expect(t.last().recording).toBe('on')
    expect(t.last().warning).toBeUndefined()
  })

  describe('hardware record encoder', () => {
    it('an output that never starts falls back to x264 and starts again', async () => {
      const t = setup({ settings: { recordEnabled: true }, hwEncoder: true })
      await t.live.boot()
      t.ctl().recordStarts = false
      await t.live.start('Conf')
      t.ctl().recordStarts = true
      await vi.advanceTimersByTimeAsync(RECORD_WAIT_MS)
      await flush()
      expect(t.log.filter((l) => /Record|fallBack/.test(l))).toEqual([
        'startRecord:Conf', 'obs.fallBackToSoftwareEncoder', 'setRecordEncoder:libx264', 'startRecord:Conf'
      ])
      expect(t.last()).toMatchObject({ phase: 'live', recording: 'on' })
      expect(t.last().warning).toBeUndefined()
    })

    it('StartRecord refused falls back to x264 at once', async () => {
      const t = setup({ settings: { recordEnabled: true }, hwEncoder: true })
      await t.live.boot()
      t.ctl().startRecord.mockRejectedValueOnce(new Error('encoder'))
      await t.live.start('Conf')
      await flush()
      expect(t.ctl().setRecordEncoder).toHaveBeenCalledWith({ name: 'libx264', options: 'preset=veryfast' })
      expect(t.ctl().startRecord).toHaveBeenCalledTimes(2)
      expect(t.last().recording).toBe('on')
    })

    it('falls back once only: a second failure is reported', async () => {
      const t = setup({ settings: { recordEnabled: true }, hwEncoder: true })
      await t.live.boot()
      t.ctl().recordStarts = false
      await t.live.start('Conf')
      await vi.advanceTimersByTimeAsync(2 * RECORD_WAIT_MS)
      await flush()
      expect(t.obs.fallBackToSoftwareEncoder).toHaveBeenCalledTimes(2) // the second one has nothing left
      expect(t.ctl().startRecord).toHaveBeenCalledTimes(2)
      expect(t.last()).toMatchObject({ phase: 'live', recording: 'error' })
      expect(t.last().warning?.startsWith(MSG_RECORD_FAILED)).toBe(true)
    })

    it('a folder that cannot be created is not blamed on the encoder', async () => {
      const t = setup({ settings: { recordEnabled: true }, hwEncoder: true })
      await t.live.boot()
      t.mkdirp.mockRejectedValueOnce(new Error('EACCES'))
      await t.live.start('Conf')
      expect(t.obs.fallBackToSoftwareEncoder).not.toHaveBeenCalled()
      expect(t.last().recording).toBe('error')
    })
  })

  it('no failure after a start that is reported in time', async () => {
    const t = setup({ settings: { recordEnabled: true } })
    await t.live.boot()
    await t.live.start('Conf')
    await vi.advanceTimersByTimeAsync(10_000)
    expect(t.last().recording).toBe('on')
  })

  it('Arrêter stops the stream even if stopRecord throws', async () => {
    const t = setup({ settings: { recordEnabled: true } })
    await t.live.boot()
    await t.live.start('Conf')
    t.ctl().emitState('active')
    t.ctl().stopRecord.mockRejectedValueOnce(new Error('boom'))
    await t.live.stop()
    expect(t.ctl().stopStream).toHaveBeenCalled()
    expect(t.last()).toMatchObject({ phase: 'idle', stream: 'off', recording: 'off' })
    expect(t.saved).toEqual([])
  })

  it('Arrêter does not wait forever for OBS to stop the recording', async () => {
    const t = setup({ settings: { recordEnabled: true } })
    await t.live.boot()
    await t.live.start('Conf')
    t.ctl().stopRecord.mockImplementationOnce(() => new Promise(() => {}))
    const stopped = t.live.stop()
    await vi.advanceTimersByTimeAsync(10_000)
    await stopped
    expect(t.last()).toMatchObject({ phase: 'idle', recording: 'off' })
  })

  it('a stop that gave up waiting still announces the file when OBS reports it stopped', async () => {
    const t = setup({ settings: { recordEnabled: true } })
    await t.live.boot()
    await t.live.start('Conf')
    await flush()
    t.ctl().stopRecord.mockImplementationOnce(() => new Promise(() => {}))
    const stopped = t.live.stop()
    await vi.advanceTimersByTimeAsync(10_000)
    await stopped
    expect(t.saved).toEqual([])
    t.ctl().emitRecord({ active: false, path: '/videos/LinTO Live/late.mkv' })
    expect(t.saved).toEqual(['/videos/LinTO Live/late.mkv'])
    expect(t.last()).toMatchObject({ phase: 'idle', recording: 'off' })
    expect(t.last().warning).toBeUndefined()
  })

  it('a stop OBS never reported does not double-announce the next file', async () => {
    const t = setup({ settings: { recordEnabled: true } })
    await t.live.boot()
    await t.live.start('Conf')
    await flush()
    t.ctl().stopRecord.mockImplementationOnce(() => new Promise(() => {})) // and no STOPPED either
    const stopped = t.live.stop()
    await vi.advanceTimersByTimeAsync(10_000)
    await stopped
    await t.live.start('Conf')
    await flush()
    t.ctl().recordPath = '/videos/LinTO Live/second.mkv'
    await t.live.stop()
    await flush()
    expect(t.saved).toEqual(['/videos/LinTO Live/second.mkv'])
  })

  it('after a stop OBS never reported, an unexpected stop of the next file is still a failure', async () => {
    const t = setup({ settings: { recordEnabled: true } })
    await t.live.boot()
    await t.live.start('Conf')
    await flush()
    t.ctl().stopRecord.mockImplementationOnce(() => new Promise(() => {}))
    const stopped = t.live.stop()
    await vi.advanceTimersByTimeAsync(10_000)
    await stopped
    await t.live.start('Conf')
    await flush()
    t.ctl().emitRecord({ active: false, path: '/videos/LinTO Live/cut.mkv' })
    expect(t.last()).toMatchObject({ phase: 'live', recording: 'error' })
    expect(t.last().warning?.startsWith(MSG_RECORD_FAILED)).toBe(true)
    expect(t.saved).toEqual(['/videos/LinTO Live/cut.mkv'])
  })

  it('quitting waits for the stream and the recording within one shutdown deadline', async () => {
    const t = setup({ settings: { recordEnabled: true } })
    await t.live.boot()
    await t.live.start('Conf')
    t.ctl().emitState('active')
    t.ctl().autoStop = false // OBS never reports the stream stopped
    t.ctl().stopRecord.mockImplementationOnce(() => new Promise(() => {})) // nor the recording
    let done = false
    void t.live.shutdown().then(() => (done = true))
    await vi.advanceTimersByTimeAsync(2_900)
    expect(done).toBe(false)
    await vi.advanceTimersByTimeAsync(200) // 3 s in all, not 3 s + 3 s
    expect(done).toBe(true)
    expect(t.ctl().stopRecord).toHaveBeenCalled()
  })

  it('a record failure does not hide a stream warning', async () => {
    const t = setup({ sessions: [session({}, null)], settings: { recordEnabled: true } })
    await t.live.boot()
    t.ctl().startRecord.mockRejectedValueOnce(new Error('disque plein'))
    await t.live.start('Conf')
    expect(t.last()).toMatchObject({ phase: 'live', recording: 'error', warning: MSG_NO_STREAM })
  })

  it('a record timeout does not hide the stream retry warning', async () => {
    const t = setup({ settings: { recordEnabled: true } })
    await t.live.boot()
    t.ctl().recordStarts = false
    await t.live.start('Conf')
    t.ctl().emitState('stopped') // the stream drops: retrying
    expect(t.last().warning).toBe(MSG_STREAM_RETRY)
    await vi.advanceTimersByTimeAsync(RECORD_WAIT_MS)
    expect(t.last()).toMatchObject({ recording: 'error', warning: MSG_STREAM_RETRY })
  })

  it('the start timer does not fire after Arrêter', async () => {
    const t = setup({ settings: { recordEnabled: true } })
    await t.live.boot()
    t.ctl().recordStarts = false
    await t.live.start('Conf')
    await t.live.stop()
    await vi.advanceTimersByTimeAsync(10_000)
    expect(t.last()).toMatchObject({ phase: 'idle', recording: 'off' })
    expect(t.last().warning).toBeUndefined()
  })

  it("the start timer does not fire after OBS 'restarting' while the first startRecord is pending", async () => {
    const t = setup({ settings: { recordEnabled: true } })
    await t.live.boot()
    const first = t.ctl()
    first.recordStarts = false
    let accept!: () => void
    first.startRecord.mockImplementationOnce(() => new Promise<void>((r) => (accept = r)))
    const started = t.live.start('Conf')
    await flush()
    expect(first.startRecord).toHaveBeenCalled()
    t.obs.emit('restarting', 1)
    accept()
    await started
    await vi.advanceTimersByTimeAsync(10_000)
    expect(t.last().recording).toBe('off')
    expect(t.last().warning?.startsWith(MSG_RECORD_FAILED)).not.toBe(true)
    t.obs.emit('ready', { port: 9, password: 'x' })
    await t.live.settled()
    await flush()
    expect(t.last()).toMatchObject({ phase: 'live', recording: 'on' })
  })

  it('terminate stops the recording', async () => {
    const t = setup({ settings: { recordEnabled: true } })
    await t.live.boot()
    await t.live.start('Conf')
    await t.live.terminate()
    expect(t.ctl().stopRecord).toHaveBeenCalledTimes(1)
    expect(t.last().recording).toBe('off')
    // The next show follows the setting read at its own Démarrer.
    t.settings.update({ recordEnabled: false })
    await t.live.start('Conf')
    expect(t.ctl().startRecord).toHaveBeenCalledTimes(1)
  })

  it('OBS stopping the recording by itself is a failure and the file is announced', async () => {
    const t = setup({ settings: { recordEnabled: true } })
    await t.live.boot()
    await t.live.start('Conf')
    await flush()
    t.ctl().emitRecord({ active: false, path: '/videos/LinTO Live/cut.mkv' })
    expect(t.last()).toMatchObject({ phase: 'live', recording: 'error' })
    expect(t.last().warning?.startsWith(MSG_RECORD_FAILED)).toBe(true)
    expect(t.saved).toEqual(['/videos/LinTO Live/cut.mkv'])
  })

  it('a recording that starts when no show wants one is stopped', async () => {
    const t = setup()
    await t.live.boot()
    t.ctl().emitRecord({ active: true })
    await flush()
    expect(t.ctl().stopRecord).toHaveBeenCalled()
    expect(t.last().recording).toBe('off')
  })

  it('a hung StopStream does not hold Arrêter past the stop deadline', async () => {
    const t = setup()
    await t.live.boot()
    await t.live.start('Conf')
    const c = t.ctl()
    c.emitState('active')
    c.stopStream.mockImplementation(() => new Promise<boolean>((r) => setTimeout(() => r(true), 15_000)))
    let done = false
    const p = t.live.stop().then(() => { done = true })
    await vi.advanceTimersByTimeAsync(10_500)
    expect(done).toBe(true)
    await vi.advanceTimersByTimeAsync(5_000)
    await p
  })

  it('a hung StopStream does not hold Arrêter when the stream had already dropped', async () => {
    const t = setup()
    await t.live.boot()
    await t.live.start('Conf')
    const c = t.ctl()
    c.emitState('active')
    c.emitState('stopped')
    c.stopStream.mockImplementation(() => new Promise<boolean>((r) => setTimeout(() => r(true), 15_000)))
    let done = false
    const p = t.live.stop().then(() => { done = true })
    await vi.advanceTimersByTimeAsync(10_500)
    expect(done).toBe(true)
    await vi.advanceTimersByTimeAsync(5_000)
    await p
  })
})

describe('stream state when OBS is lost (A-001)', () => {
  it('leaves "active" when OBS restarts, and shows "error" if the re-attach fails', async () => {
    const t = setup()
    await t.live.boot()
    await t.live.start('Conf')
    t.ctl().emitState('active')
    expect(t.last()).toMatchObject({ phase: 'live', stream: 'active' })
    t.controllerFactory.mockImplementationOnce(async () => {
      const c = fakeController(t.log)
      c.ensureScene.mockRejectedValue(new Error('boom'))
      t.ctls.push(c)
      return c
    })
    t.obs.emit('restarting', 1)
    expect(t.last().stream).toBe('starting')
    t.obs.emit('ready', { port: 1, password: 'x' })
    await t.live.settled()
    expect(t.last()).toMatchObject({ obs: 'down', stream: 'error' })
  })
})

describe('Arrêter during an OBS revive (A-005)', () => {
  it('stops without waiting for the remaining obs.start retries', async () => {
    const t = setup()
    await t.live.boot()
    t.obs.emit('exit', 1)
    t.obs.start.mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 20_000))
      throw new Error('no')
    })
    const s = t.live.start('Conf')
    await flush()
    let done = false
    const p = t.live.stop().then(() => { done = true })
    // the in-flight obs.start may finish (20 s), but no further attempt nor backoff is waited for
    await vi.advanceTimersByTimeAsync(20_100)
    expect(t.obs.start).toHaveBeenCalledTimes(2) // boot + the one revive attempt in flight at stop()
    expect(done).toBe(true)
    await expect(s).resolves.toMatchObject({ ok: false, cancelled: true })
    await p
  })
})
