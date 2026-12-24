// dsh-gif-sight · 让模型看见动图
// 不改 DSH 本体、不碰聊天里已经保存的附件：
//   1) 存进附件库的 GIF 原件另存一份到 ~/.dsh/gif-sight/originals/
//   2) 只把「给模型取的请求图」换成分镜图（最多 12 帧，带帧号和时间）
//   3) 界面读的规范化首帧不动；宁可退回原图，也不能拖坏发图
import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, appendFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const name = 'dsh-gif-sight'
export const inject = ['attachments']

const execFileP = promisify(execFile)
const HERE = dirname(fileURLToPath(import.meta.url))
const SCRIPT = join(HERE, 'storyboard.py')
const ROOT = process.env.GIF_SIGHT_ROOT || join(homedir(), '.dsh', 'gif-sight')
const ORIG = join(ROOT, '原件')
const SHEETS = join(ROOT, '分镜')
const LOGDIR = join(ROOT, 'logs')
const LOG = join(LOGDIR, 'gif-sight.log')
const INDEX = join(ROOT, '索引.json')
const PY = process.env.GIF_SIGHT_PYTHON || 'python'

function log(msg) {
  try {
    mkdirSync(LOGDIR, { recursive: true })
    try { if (statSync(LOG).size > 512 * 1024) writeFileSync(LOG, '', 'utf8') } catch {}
    appendFileSync(LOG, `[${new Date().toISOString()}] ${msg}\n`, 'utf8')
  } catch {}
}

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex')
}

function atomicWrite(file, data) {
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(tmp, data)
  renameSync(tmp, file)
}

function readJson(file) {
  try { return JSON.parse(readFileSync(file, 'utf8')) } catch { return undefined }
}

function isGif(input) {
  if (!input || !input.data) return false
  const d = input.data
  if (d.byteLength < 6) return false
  const sig = Buffer.from(d.buffer, d.byteOffset, 6).toString('latin1')
  return sig === 'GIF87a' || sig === 'GIF89a'
}

let index = new Map()
const inflight = new Map()

function loadIndex() {
  const raw = readJson(INDEX)
  index = new Map(raw && typeof raw === 'object' ? Object.entries(raw) : [])
  log(`loaded index: ${index.size}`)
}

function persistIndex() {
  atomicWrite(INDEX, JSON.stringify(Object.fromEntries(index), null, 2))
}

function vaultInput(input) {
  try {
    if (!isGif(input)) return undefined
    const buf = Buffer.from(input.data.buffer, input.data.byteOffset, input.data.byteLength)
    const hash = sha256(buf)
    mkdirSync(ORIG, { recursive: true })
    const originalPath = join(ORIG, `${hash}.gif`)
    if (!existsSync(originalPath)) atomicWrite(originalPath, buf)
    return {
      hash,
      name: typeof input.name === 'string' ? input.name : '',
      bytes: buf.length,
      originalPath,
      savedAt: new Date().toISOString(),
    }
  } catch (e) {
    log(`vault failed: ${e && e.stack || e}`)
    return undefined
  }
}

function rememberRefs(inputs, refs) {
  let changed = false
  for (let i = 0; i < refs.length; i++) {
    const entry = vaultInput(inputs[i])
    if (!entry || !refs[i]) continue
    index.set(String(refs[i].attachmentId), entry)
    changed = true
    log(`vaulted gif ${entry.hash.slice(0, 12)} as ${String(refs[i].attachmentId).slice(0, 24)}`)
  }
  if (changed) {
    try { persistIndex() } catch (e) { log(`persist index failed: ${e}`) }
  }
}

async function runStoryboard(entry, out, target, limit) {
  const args = [SCRIPT, '--gif', entry.originalPath, '--out', out,
    '--max-width', String(target.width), '--max-height', String(target.height), '--max-bytes', String(limit)]
  const { stdout } = await execFileP(PY, args, {
    timeout: 45000,
    maxBuffer: 2 * 1024 * 1024,
    windowsHide: true,
    encoding: 'utf8',
    env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
  })
  const meta = JSON.parse(String(stdout).trim().split(/\r?\n/).pop())
  return meta
}

async function storyboardVersion(ref, target, base) {
  const entry = index.get(String(ref.attachmentId))
  if (!entry) return base
  if (!existsSync(entry.originalPath)) {
    log(`original missing for ${String(ref.attachmentId)}`)
    return base
  }
  const limit = Math.max(1024, Math.min(target.maxImageBytes, target.imageTargetBytes || target.maxImageBytes))
  const tag = `${entry.hash}-${target.width}x${target.height}-${limit}`
  const out = join(SHEETS, `${tag}.jpg`)
  const metaFile = `${out}.json`
  let meta = readJson(metaFile)
  if (meta && meta.animated !== false && !existsSync(out)) meta = undefined
  if (meta && meta.animated !== false && existsSync(out)) {
    const cached = statSync(out)
    if (cached.size !== meta.bytes) meta = undefined
  }
  if (!meta) {
    let p = inflight.get(out)
    if (!p) {
      mkdirSync(SHEETS, { recursive: true })
      p = runStoryboard(entry, out, target, limit).finally(() => inflight.delete(out))
      inflight.set(out, p)
    }
    meta = await p
  }
  if (!meta || meta.animated === false) return base
  const data = readFileSync(out)
  if (data.byteLength > target.maxImageBytes) {
    log(`storyboard too big ${data.byteLength} > ${target.maxImageBytes}; fallback`)
    return base
  }
  log(`storyboard ${entry.hash.slice(0, 12)}: ${meta.shown}/${meta.frames_total} frames ${meta.out_w}x${meta.out_h} ${data.byteLength}B`)
  return {
    ...base,
    variantId: `sha256:${sha256(data)}`,
    data: new Uint8Array(data),
    mediaType: 'image/jpeg',
    bytes: data.byteLength,
    width: meta.out_w,
    height: meta.out_h,
    depth: 'uchar',
    space: 'srgb',
    hasAlpha: false,
  }
}

function findOwner(obj, prop) {
  for (let p = obj; p && p !== Object.prototype; p = Object.getPrototypeOf(p)) {
    const d = Object.getOwnPropertyDescriptor(p, prop)
    if (d && typeof d.value === 'function') return p
  }
  return undefined
}

export function apply(ctx) {
  try {
    mkdirSync(ORIG, { recursive: true })
    mkdirSync(SHEETS, { recursive: true })
    loadIndex()
    const a = ctx.attachments
    log(`apply: attachments=${a && a.constructor && a.constructor.name}; proto=${Object.getPrototypeOf(a)?.constructor?.name}`)

    const oSI = findOwner(a, 'saveImages')
    const oS = findOwner(a, 'saveImage')
    const oR = findOwner(a, 'readImageRequest')
    const oRI = findOwner(a, 'readImage')
    if (!oSI || !oS || !oR || !oRI) throw new Error('attachment methods not found')

    if (oSI.saveImages.__dshGifSight || oR.readImageRequest.__dshGifSight) {
      log('already patched, skip')
      return
    }

    const origSaveImages = oSI.saveImages
    const origSaveImage = oS.saveImage
    const origRead = oR.readImageRequest
    const origReadImage = oRI.readImage

    const wrappedSaveImages = async function (inputs) {
      const refs = await origSaveImages.call(this, inputs)
      try { rememberRefs(inputs, refs) } catch (e) { log(`rememberRefs failed: ${e && e.stack || e}`) }
      return refs
    }
    wrappedSaveImages.__dshGifSight = true

    const wrappedSaveImage = async function (input) {
      const ref = await origSaveImage.call(this, input)
      try { rememberRefs([input], [ref]) } catch (e) { log(`rememberRef failed: ${e && e.stack || e}`) }
      return ref
    }
    wrappedSaveImage.__dshGifSight = true

    const wrappedRead = async function (ref, target, signal) {
      const base = await origRead.call(this, ref, target, signal)
      try {
        const version = await storyboardVersion(ref, target, base)
        return version
      } catch (e) {
        log(`storyboard fallback: ${e && e.stack || e}`)
        return base
      }
    }
    wrappedRead.__dshGifSight = true

    // 界面 / 附件接口走 readImage：这里把已登记的 GIF 原件原样还回去，
    // 让浏览器还能看到动图；模型那条路走 readImageRequest，拿的是分镜。
    const wrappedReadImage = async function (ref, signal) {
      try {
        const entry = index.get(String(ref.attachmentId))
        if (entry && existsSync(entry.originalPath)) {
          const buf = readFileSync(entry.originalPath)
          const width = buf.readUInt16LE(6)
          const height = buf.readUInt16LE(8)
          return {
            ref: { ...ref, mediaType: 'image/gif', bytes: buf.length, width, height },
            data: new Uint8Array(buf),
          }
        }
      } catch (e) {
        log(`readImage original fallback: ${e && e.stack || e}`)
      }
      return origReadImage.call(this, ref, signal)
    }
    wrappedReadImage.__dshGifSight = true

    oSI.saveImages = wrappedSaveImages
    oS.saveImage = wrappedSaveImage
    oR.readImageRequest = wrappedRead
    oRI.readImage = wrappedReadImage

    const dispose = () => {
      try {
        if (oSI.saveImages === wrappedSaveImages) oSI.saveImages = origSaveImages
        if (oS.saveImage === wrappedSaveImage) oS.saveImage = origSaveImage
        if (oR.readImageRequest === wrappedRead) oR.readImageRequest = origRead
        if (oRI.readImage === wrappedReadImage) oRI.readImage = origReadImage
        log('restored attachment methods')
      } catch (e) { log(`restore failed: ${e}`) }
    }
    if (ctx && typeof ctx.on === 'function') ctx.on('dispose', dispose)
    log('patched saveImages/saveImage/readImageRequest')
  } catch (e) {
    log(`apply failed: ${e && e.stack || e}`)
  }
}
