// 豆包（Seedance）WebView 生成执行引擎
// 链路：cookie 注入 → 显示豆包窗口 → 进入「视频生成」→ 时长滑块（JS PointerEvent + 键盘）
//       → 填 prompt（清理 chip）→ 提交
//       → 轮询「你的视频生成好了」→ 点击视频卡片 → 提取 mp4 URL
// 由 dispatch.ts 调用，不直接暴露给渲染进程。
// 窗口策略：默认隐藏；设置「显示豆包窗口」（showWebview=true，本地缓存，用于测试/观察）时可见。
//   注意：隐藏窗口下豆包发送事件可能不触发（Enter/点击在无焦点页面失效），测试时可开启显示。

import { app, BrowserWindow, dialog, session } from 'electron'
import { logGeneration } from './diagnostics'
import {
  raceDoubaoOperationWithClose,
  shouldAbortDoubaoUpload,
  shouldCloseDoubaoWindow,
  type DoubaoWindowTerminalReason
} from './webview-lifecycle-policy'
import { pickNewVideoResult } from './video-result-policy'
import { decideDoubaoChildWindow, findNewDoubaoFailureSignal, hasNewDoubaoFailureCount, shouldStartDoubaoManagedWindow } from './doubao-page-failure-policy'
import { summarizeDoubaoNetworkFailures, type DoubaoNetworkFailure } from './doubao-network-diagnostics'
import { hasConfirmRequestAfterPrompt } from './confirm-request-policy'
import { decideDoubaoUploadReadiness } from './doubao-upload-readiness-policy'
import { decideDoubaoPageReadiness, type DoubaoPageReadinessSnapshot } from './doubao-page-readiness-policy'
import { readFileSync } from 'node:fs'

declare global {
  interface Window {
    __qfRisk?: { type: string; detail?: string | null; at?: number }
    __qfRiskProbeHooked?: boolean
    __qfFetchHooked?: boolean
    __qfXhrHooked?: boolean
    __qfUploadCancel?: boolean
    __qfNetworkEpochs?: { upload: number; submit: number }
    __qfNetworkObservations?: Array<{ kind: 'upload' | 'submit'; epoch: number; status?: number | null; transportError?: boolean }>
  }
}

const PARTITION = 'persist:qf-p:doubao'
const DOUBAO_URL = 'https://www.doubao.com/chat/'
/** 统一 UA：必须与登录窗口、校验窗口一致（providers.ts CHROME_UA），避免服务端按设备指纹失效会话 */
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36'

export interface ProviderCookie {
  name: string
  value: string
  domain?: string
  path?: string
  httpOnly?: boolean
  secure?: boolean
  expires?: number
}

/** 多 origin 存储（与 providers.ts OriginStorage 保持一致） */
export interface OriginStorage {
  origin: string
  localStorage: Array<{ key: string; value: string }>
  sessionStorage?: Array<{ key: string; value: string }>
}

export interface DoubaoGenerateOptions {
  cookies: ProviderCookie[]
  /** 兼容旧：仅 www.doubao.com 单 origin localStorage。优先使用 storages 字段 */
  localStorage?: Array<{ key: string; value: string }>
  /** 新 v2 格式：多 origin storage（候选 A）。存在时优先于 localStorage */
  storages?: OriginStorage[]
  prompt: string
  /** 生成模式：text2video / img2video（当前支持） */
  mode?: string
  /** 模型：Seedance 2.0 Mini / Seedance 2.0 Fast（客户端默认 Fast；通过豆包页面模型选择器真实操作） */
  model?: string
  /** 清晰度：豆包规格无清晰度维度，仅透传记录 */
  resolution?: string
  /** 配音：on / off（尽力注入） */
  audio?: string
  /** 画面比例：9:16 / 16:9 / 1:1（尽力注入） */
  ratio?: string
  /** 本地图片路径（图生视频，主进程读取后以 data URL 注入页面上传） */
  images?: string[]
  /** 账号 id：用于隔离 WebView 分区（persist:qf-p:doubao:<keyId>），防多账号串号；登录窗口也共用该分区（候选 C） */
  keyId?: string
  /** 5 / 10 / 15，默认 5（1 点/次） */
  durationSec?: number
  /** 测试开关：true 时显示豆包 WebView 窗口（默认隐藏） */
  showWebview?: boolean
  /** 最长等待秒数，默认 360 */
  maxWaitSec?: number
  /** 取消/已提交状态：主进程注册表持有，提交前检查 aborted，提交后置 submitted */
  cancel?: { aborted: boolean; submitted: boolean }
  /** 批量模式自动确认：豆包以「聊天回复」要求确认参数时，自动回「确认」而不弹窗人工确认 */
  autoConfirm?: boolean
  onProgress?: (stage: string, detail?: unknown) => void
}

export interface DoubaoGenerateResult {
  ok: boolean
  providerId: 'doubao'
  videoUrl?: string
  posterUrl?: string | null
  error?: string
  /** 内容政策拒绝（侵权/肖像/版权）：与账号无关，不应切换账号重试 */
  blocked?: boolean
  /** 用户手动终止（提示词未发送） */
  cancelled?: boolean
  attempts: Array<{ providerId: string; ok: boolean; errorMessage?: string }>
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

/** 本地图片 → data URL（供页面注入上传）；超 10MB 或读取失败返回 null */
function fileToDataUrl(file: string): string | null {
  try {
    const mime = /\.png$/i.test(file)
      ? 'image/png'
      : /\.gif$/i.test(file)
        ? 'image/gif'
        : /\.webp$/i.test(file)
          ? 'image/webp'
          : 'image/jpeg'
    const buf = readFileSync(file)
    if (buf.length > 10 * 1024 * 1024) return null
    return `data:${mime};base64,${buf.toString('base64')}`
  } catch {
    return null
  }
}

/* ---------------- 页面脚本（executeJavaScript 字符串） ---------------- */

const inspectScript = (): unknown => {
  const norm = (s: string): string => (s || '').trim()
  const input = [...document.querySelectorAll('textarea, [contenteditable="true"], [contenteditable="plaintext-only"], [role="textbox"]')].find(
    (el) => (el as HTMLElement).offsetParent !== null
  ) || null
  const btns = [...document.querySelectorAll('button, [role="button"], [role="tab"]')]
    .filter((b) => (b as HTMLElement).offsetParent !== null)
    .map((b) =>
      norm((b as HTMLElement).textContent || '') ||
      norm(b.getAttribute('aria-label') || '') ||
      norm(b.getAttribute('title') || '')
    )
    .filter(Boolean)

  // 登录检测：豆包导航栏始终有「登录」按钮，不能单靠它判断
  // 真正未登录的特征：
  //   1) 登录墙出现：页面中央有大号按钮「扫码登录 / 立即登录 / 手机号登录」
  //   2) 没有任何用户头像/昵称元素
  const hasLoginWall = btns.some((t) => /^(扫码登录|立即登录|手机号登录|短信登录|验证码登录)$/.test(t))
  // 检测用户头像/昵称：已登录时导航栏显示用户信息
  const hasUserInfo = !!(
    document.querySelector('[class*="user-info" i], [class*="userinfo" i], [class*="avatar" i]') ||
    document.querySelector('img[class*="avatar" i], img[src*="avatar" i]')
  )
  const hasLogin = hasLoginWall || !hasUserInfo
  const videoEntryFound = btns.some((t) =>
    t === '视频生成' || (t.includes('视频生成') && !/额度|计算|说明|提示|帮助/.test(t))
  )

  return {
    url: location.href,
    title: document.title,
    inputFound: !!input,
    inputTag: input ? input.tagName.toLowerCase() : '',
    videoEntryFound,
    hasLogin,
    hasLoginWall,
    hasUserInfo,
    buttons: btns.slice(0, 12)
  }
}

const openVideoTabScript = (): unknown => {
  const norm = (s: string): string => (s || '').trim()
  const btns = [...document.querySelectorAll('button, [role="button"], [role="tab"]')].filter(
    (b) => (b as HTMLElement).offsetParent !== null
  )
  const textOf = (b: Element): string => norm((b as HTMLElement).textContent || '') || norm(b.getAttribute('aria-label') || '') || norm(b.getAttribute('title') || '')
  const hit =
    btns.find((b) => textOf(b) === '视频生成') ||
    btns.find((b) => {
      const t = textOf(b)
      return t.includes('视频生成') && !/额度|计算|说明|提示|帮助/.test(t)
    })
  if (!hit) return { ok: false, reason: '未找到「视频生成」入口' }
  ;(hit as HTMLElement).click()
  return { ok: true, text: textOf(hit).slice(0, 20) }
}

// macOS 上页面内 .click() 可能只触发普通聊天而未激活视频工具；页面脚本只返回入口中心点，点击由主进程发送。
const getDoubaoVideoTabClickPointScript = (): unknown => {
  const norm = (s: string): string => (s || '').trim()
  const btns = [...document.querySelectorAll('button, [role="button"], [role="tab"]')].filter(
    (b) => (b as HTMLElement).offsetParent !== null
  )
  const textOf = (b: Element): string => norm((b as HTMLElement).textContent || '') || norm(b.getAttribute('aria-label') || '') || norm(b.getAttribute('title') || '')
  const hit =
    btns.find((b) => textOf(b) === '视频生成') ||
    btns.find((b) => {
      const t = textOf(b)
      return t.includes('视频生成') && !/额度|计算|说明|提示|帮助/.test(t)
    })
  if (!hit) return { ok: false, reason: '未找到「视频生成」入口' }
  const rect = hit.getBoundingClientRect()
  return { ok: true, x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2) }
}

// 上传图片（图生视频）：找到上传 input，注入 File 并触发 change，动态检测上传状态
const uploadImagesScript = (
  dataUrls: string[],
  uploadFailureBaselineReady = false,
  baselineUploadFailureCount = 0,
  uploadNetworkEpoch = 0,
  decideReadiness: typeof decideDoubaoUploadReadiness
): unknown => {
  const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
  const findInput = (): HTMLInputElement | null => {
    const inputs = [...document.querySelectorAll<HTMLInputElement>('input[type="file"]')]
    return inputs.find((el) => el.offsetParent !== null) || inputs[0] || null
  }
  return (async () => {
    const results: Array<{ ok: boolean; reason?: string; count?: number }> = []
    const files: File[] = []
    for (let i = 0; i < dataUrls.length; i++) {
      let file: File | null = null
      try {
        const matched = dataUrls[i].match(/^data:([^;,]+);base64,([\s\S]+)$/)
        if (!matched) throw new Error('无效的图片数据')
        const mime = matched[1] || 'image/jpeg'
        const binary = atob(matched[2])
        const bytes = new Uint8Array(binary.length)
        for (let j = 0; j < binary.length; j++) bytes[j] = binary.charCodeAt(j)
        const ext = mime.includes('png')
          ? 'png'
          : mime.includes('gif')
            ? 'gif'
            : mime.includes('webp')
              ? 'webp'
              : 'jpg'
        file = new File([bytes], 'image-' + i + '.' + ext, { type: mime })
      } catch {}
      if (!file) {
        results.push({ ok: false, reason: '图片数据解析失败' })
        continue
      }
      files.push(file)
    }
    if (files.length === 0) {
      return { ok: false, results: results.length > 0 ? results : [{ ok: false, reason: '图片数据解析失败' }] }
    }
    const input = findInput()
    if (!input) {
      return { ok: false, results: [{ ok: false, reason: '未找到上传输入框' }] }
    }
    const dt = new DataTransfer()
    for (const file of files) dt.items.add(file)
    input.files = dt.files
    input.dispatchEvent(new Event('change', { bubbles: true }))
    input.dispatchEvent(new Event('input', { bubbles: true }))
    // 给页面一个事件循环窗口更新上传状态；不是固定上传等待。
    await sleep(300)
    let lastPendingText = ''
    let pendingObserved = false
    const startedAt = Date.now()
    for (let attempt = 0; attempt < 3; attempt++) {
      if (window.__qfUploadCancel) {
        return { ok: false, cancelled: true, reason: '已手动终止生成（提示词未发送）' }
      }
      const text = document.body ? document.body.innerText : ''
      const visibleUploadRetries = [...document.querySelectorAll<HTMLElement>('button, [role="button"], [aria-label], [title]')]
        .filter((el) => el.offsetParent !== null)
        .filter((el) => /重新上传|上传失败.{0,20}(重试|重新上传)|附件上传失败/.test(
          (el.innerText || el.textContent || el.getAttribute('aria-label') || el.getAttribute('title') || '').replace(/\s+/g, ' ').trim()
        )).length
      if (uploadFailureBaselineReady && visibleUploadRetries > baselineUploadFailureCount) {
        return {
          ok: false,
          reason: '豆包页面显示图片上传失败',
          results: [{ ok: false, count: files.length }],
          diagnostics: {
            elapsedMs: Date.now() - startedAt,
            fileCount: files.length,
            inputFileCount: input.files?.length ?? 0,
            lastPendingText: lastPendingText || null,
            uploadRetryVisible: true
          }
        }
      }
      const networkObservations = window.__qfNetworkObservations || []
      const uploadNetworkFailure = networkObservations.find((item) =>
        item.kind === 'upload' && item.epoch === uploadNetworkEpoch &&
        (item.transportError === true || (typeof item.status === 'number' && item.status >= 400))
      )
      if (uploadNetworkFailure) {
        return {
          ok: false,
          reason: '图片上传网络请求失败',
          results: [{ ok: false, count: files.length }],
          diagnostics: {
            elapsedMs: Date.now() - startedAt,
            fileCount: files.length,
            inputFileCount: input.files?.length ?? 0,
            lastPendingText: lastPendingText || null,
            networkFailure: {
              status: typeof uploadNetworkFailure.status === 'number' ? uploadNetworkFailure.status : null,
              transportError: uploadNetworkFailure.transportError === true
            }
          }
        }
      }
      const pendingMatch = text.match(/上传中|正在上传|压缩中|处理中/)
      const pending = !!pendingMatch
      if (pending) pendingObserved = true
      lastPendingText = pendingMatch?.[0] || ''
      const uploadSucceeded = networkObservations.some((item) =>
        item.kind === 'upload' && item.epoch === uploadNetworkEpoch &&
        item.transportError !== true && typeof item.status === 'number' && item.status >= 200 && item.status < 400
      )
      const decision = decideReadiness(
        attempt,
        uploadSucceeded || (pendingObserved && !pending),
        pending,
        input.files?.length ?? 0,
        files.length
      )
      if (decision.action === 'ready') {
        results.push({ ok: true, count: files.length })
        return {
          ok: true,
          results,
          diagnostics: {
            elapsedMs: Date.now() - startedAt,
            fileCount: files.length,
            inputFileCount: input.files?.length ?? 0,
            lastPendingText: null,
            attempts: attempt + 1
          }
        }
      }
      if (decision.action === 'wait') await sleep(decision.waitMs)
    }
    results.push({ ok: false, count: files.length })
    return {
      ok: false,
      reason: '图片同步状态连续三次未稳定',
      resyncSuggested: true,
      results,
      diagnostics: {
        elapsedMs: Date.now() - startedAt,
        fileCount: files.length,
        inputFileCount: input.files?.length ?? 0,
        lastPendingText: lastPendingText || null,
        attempts: 3
      }
    }
  })()
}

/** 重新同步前清理当前窗口中尚未提交的编辑区和文件输入，不创建新窗口。 */
async function clearDoubaoUploadDraft(win: BrowserWindow): Promise<boolean> {
  if (win.isDestroyed() || win.webContents.isDestroyed()) return false
  const result = await win.webContents.executeJavaScript(`(() => {
    const editors = [...document.querySelectorAll('[class*="ProseMirror"], [class*="tiptap"], [contenteditable="true"], [contenteditable="plaintext-only"], [role="textbox"]')]
      .filter((el) => el.offsetParent !== null);
    const editor = editors[0];
    const inputs = [...document.querySelectorAll('input[type="file"]')];
    if (!editor || inputs.length === 0) return { ok: false };
    editor.focus();
    try { document.execCommand('selectAll', false); document.execCommand('delete', false); } catch {}
    try { editor.innerHTML = ''; } catch {}
    editor.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'deleteContentBackward' }));
    for (const input of inputs) {
      try {
        const empty = new DataTransfer();
        input.files = empty.files;
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.dispatchEvent(new Event('change', { bubbles: true }));
      } catch {}
    }
    const inputFileCount = inputs.reduce((sum, input) => sum + (input.files?.length ?? 0), 0);
    return { ok: inputFileCount === 0, inputFileCount };
  })()`, true) as { ok?: boolean }
  return result?.ok === true
}

// 图生视频：保留已上传图片，写入并聚焦提示词；Enter 由主进程发送真实输入事件。
const insertPromptAndSubmitScript = (prompt: string): unknown => {
  const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
  const norm = (s: string): string => (s || '').trim()
  const findEditor = (): HTMLElement | null => {
    const sels = ['[class*="ProseMirror"]', '[class*="tiptap"]', '[contenteditable="true"]', '[contenteditable="plaintext-only"]', '[role="textbox"]']
    for (const s of sels) {
      const els = [...document.querySelectorAll<HTMLElement>(s)].filter((el) => el.offsetParent !== null)
      if (els.length) return els[0]
    }
    return null
  }
  const findView = (): { state?: unknown; dispatch?: (tr: unknown) => void } | null => {
    try {
      const pm = document.querySelector<HTMLElement>('[class*="ProseMirror"], [class*="tiptap"], [contenteditable="true"]')
      const desc = pm && (pm as unknown as { pmViewDesc?: { view?: unknown } }).pmViewDesc
      if (desc && desc.view) return desc.view as { state?: unknown; dispatch?: (tr: unknown) => void }
    } catch {}
    return null
  }
  return (async () => {
    const editor = findEditor()
    if (!editor) return { ok: false, reason: '未找到输入框' }
    try {
      const view = findView()
      if (view && view.state && view.dispatch) {
        const state = view.state as {
          doc: { descendants: (fn: (node: Record<string, unknown>, pos: number) => void) => void }
          tr: { delete: (from: number, to: number) => void; docChanged: boolean }
        }
        const tr = state.tr
        state.doc.descendants((rawNode, pos) => {
          const node = rawNode as { text?: string; attrs?: Record<string, string>; nodeSize?: number }
          const label = String(node.text || (node.attrs && (node.attrs.label || node.attrs.text)) || '').trim()
          if (/^\d{1,2}s$/.test(label) || (/自动/.test(label) && /\d{1,2}s/.test(label))) {
            tr.delete(pos, pos + (node.nodeSize ?? 1))
          }
        })
        if (tr.docChanged) view.dispatch(tr)
        await sleep(300)
      }
    } catch {}
    try {
      for (const el of [...editor.querySelectorAll('*')]) {
        if (/^\d{1,2}s$/.test(norm(el.textContent || ''))) el.remove()
      }
    } catch {}
    const headCore = prompt.split(/[，,]/)[0].substring(0, 6)
    let inserted = norm(editor.innerText || editor.textContent || '').includes(headCore)
    for (let i = 0; i < 4 && !inserted; i++) {
      editor.focus()
      try {
        const selection = window.getSelection()
        const range = document.createRange()
        range.selectNodeContents(editor)
        range.collapse(false)
        selection?.removeAllRanges()
        selection?.addRange(range)
      } catch {}
      try {
        document.execCommand('insertText', false, prompt)
      } catch {}
      editor.dispatchEvent(new InputEvent('beforeinput', { bubbles: true, cancelable: true, inputType: 'insertText', data: prompt }))
      editor.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: prompt }))
      await sleep(600)
      inserted = headCore.length > 0 && norm(editor.innerText || editor.textContent || '').includes(headCore)
    }
    if (!inserted) return { ok: false, reason: '提示词未成功进入输入框，已中止提交' }
    editor.focus()
    return { ok: true }
  })()
}

// 豆包可能以「聊天回复」的形式要求先确认参数（如「确认后我再开始生成视频」），此时视频并未开始生成、
// 也没有可点的弹窗。用此脚本检测页面是否出现这类「等待确认」回复，供主进程决定是否回一条确认。
// 确认回复必须追加到当前对话输入框，不能复用会清空编辑器/图片状态的主 prompt 提交脚本。
const appendAndSubmitTextScript = (text: string): unknown => {
  const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))
  const findEditor = (): HTMLElement | null => {
    for (const selector of ['[class*="ProseMirror"]', '[class*="tiptap"]', '[contenteditable="true"]', '[role="textbox"]']) {
      const editor = [...document.querySelectorAll<HTMLElement>(selector)].find((el) => el.offsetParent !== null)
      if (editor) return editor
    }
    return null
  }
  return (async () => {
    const editor = findEditor()
    if (!editor) return { ok: false, reason: '未找到确认输入框' }
    editor.focus()
    try {
      const selection = window.getSelection()
      const range = document.createRange()
      range.selectNodeContents(editor)
      range.collapse(false)
      selection?.removeAllRanges()
      selection?.addRange(range)
    } catch {}
    document.execCommand('insertText', false, text)
    editor.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }))
    const enter = { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true }
    editor.dispatchEvent(new KeyboardEvent('keydown', enter))
    editor.dispatchEvent(new KeyboardEvent('keypress', enter))
    editor.dispatchEvent(new KeyboardEvent('keyup', enter))
    await sleep(1200)
    const editorAfter = (editor.innerText || editor.textContent || '').trim()
    const sent = !editorAfter.includes(text)
    return sent ? { ok: true } : { ok: false, reason: '页面未确认二次确认消息发送成功' }
  })()
}

const readPageTextScript = (): string => document.body ? document.body.innerText : ''

/**
 * 采集当前页面可见的发送/上传失败控件。只记录稳定分类和可见短文本，不依赖 CSS Modules 哈希。
 * 调用方会与提交前 baseline 做多重集差，避免历史失败消息误伤本次生成。
 */
const readPageFailureSignalsScript = (): string[] => {
  const norm = (value: string | null | undefined): string => (value || '').replace(/\s+/g, ' ').trim()
  const signals: string[] = []
  const candidates = [...document.querySelectorAll<HTMLElement>('button, [role="button"], [aria-label], [title]')]
    .filter((el) => el.offsetParent !== null)
  for (const el of candidates) {
    const text = norm(el.innerText || el.textContent || el.getAttribute('aria-label') || el.getAttribute('title'))
    if (!text) continue
    if (/^(重发|重新发送|点击重试|重试)$/.test(text) || /发送失败.{0,20}(重发|重试)|消息发送失败/.test(text)) {
      signals.push('send-retry-visible')
    } else if (/重新上传|上传失败.{0,20}(重试|重新上传)|附件上传失败/.test(text)) {
      signals.push('upload-retry-visible')
    }
  }
  return signals
}

// 填入 prompt：先清空编辑器（ProseMirror 可能含时长 chip），再插入干净文本，校验后回车提交
const fillAndSubmitScript = (prompt: string): unknown => {
  const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
  const norm = (s: string): string => (s || '').trim()
  const findEditor = (): HTMLElement | null => {
    const sels = ['[class*="ProseMirror"]', '[class*="tiptap"]', '[contenteditable="true"]', '[contenteditable="plaintext-only"]', '[role="textbox"]']
    for (const s of sels) {
      const els = [...document.querySelectorAll<HTMLElement>(s)].filter((el) => el.offsetParent !== null)
      if (els.length) return els[0]
    }
    return null
  }
  const findTiptap = (): { commands?: { setContent?: (c: string, emit?: boolean) => void }; getText?: () => string } | null => {
    try {
      for (const k of Object.keys(window)) {
        try {
          const v = (window as unknown as Record<string, unknown>)[k]
          if (
            v &&
            typeof v === 'object' &&
            (v as { commands?: unknown }).commands &&
            typeof (v as { commands?: { setContent?: unknown } }).commands?.setContent === 'function'
          ) {
            return v as { commands?: { setContent?: (c: string, emit?: boolean) => void }; getText?: () => string }
          }
        } catch {}
      }
    } catch {}
    return null
  }
  const setText = (el: HTMLElement, text: string): void => {
    el.focus()
    try {
      document.execCommand('selectAll', false)
      document.execCommand('delete', false)
    } catch {}
    // 强清理：selectAll 可能选不中 ProseMirror 的 chip 节点，直接清空 DOM 内容兜底
    try {
      const cur = norm(el.innerText || el.textContent || '')
      if (cur !== '' && !cur.includes(text.slice(0, 8))) {
        el.innerHTML = ''
      }
    } catch {}
    try {
      document.execCommand('insertText', false, text)
    } catch {}
    el.dispatchEvent(new InputEvent('beforeinput', { bubbles: true, cancelable: true, inputType: 'insertText', data: text }))
    el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }))
  }
  return (async () => {
    const editor = findEditor()
    if (!editor) return { ok: false, reason: '未找到输入框，可能未登录或页面结构不同' }
    // 1) 优先用 TipTap 编辑器 API 设置内容：能真正清掉 ProseMirror 状态里的时长 chip（DOM 清理清不掉状态）
    let contentOk = false
    try {
      const tiptap = findTiptap()
      if (tiptap && tiptap.commands && typeof tiptap.commands.setContent === 'function') {
        tiptap.commands.setContent(prompt, false)
        await sleep(400)
        const t = norm(tiptap.getText ? tiptap.getText() : '')
        if (t === prompt) contentOk = true
      }
    } catch {}
    // 2) DOM 兜底：清空 → 插入 → 校验（UI 可能自动附加时长 chip，反复清理）
    if (!contentOk) {
      for (let i = 0; i < 5; i++) {
        setText(editor, prompt)
        await sleep(350)
        const text = norm(editor.innerText || editor.textContent || '')
        if (text === prompt) break
      }
      editor.focus()
      setText(editor, prompt)
      await sleep(350)
    }
    const finalText = norm(editor.innerText || editor.textContent || '')
    // 豆包会把 prompt 片段（如 16：9 比例、8K、PBR、UE5）自动转成 chip，innerText 不再逐字等于原始文本，
    // 精确相等会误报「编辑器内容未清理干净」而杀掉整条任务。改为容忍性兜底校验：
    // 只要提交内容开头（首个逗号前的核心句前 6 字）已完整落到编辑器，即视为写入成功；
    // 残留的 UI 自动 chip（比例/时长等）不影响豆包按提示词解析，故不再拦截。
    const headCore = prompt.split(/[，,]/)[0].substring(0, 6)
    const cleanOk = finalText === prompt || (headCore.length > 0 && finalText.includes(headCore))
    if (!cleanOk) {
      return { ok: false, reason: '编辑器内容校验失败（未检测到提示词核心片段）' }
    }
    editor.focus()
    return { ok: true }
  })()
}

const extractResultScript = (): unknown => {
  const vids = [...document.querySelectorAll('video')]
    .map((v) => ({ src: (v as HTMLVideoElement).currentSrc || (v as HTMLVideoElement).src || '', poster: (v as HTMLVideoElement).poster || '' }))
    .filter((v) => /^https?:/.test(v.src))
  const mp4s: string[] = []
  const seen = new Set<string>()
  try {
    for (const el of document.querySelectorAll('*')) {
      for (const attr of ['src', 'href', 'data-src', 'data-url']) {
        const v = el.getAttribute && el.getAttribute(attr)
        if (v && /\.mp4([?#]|$)/i.test(v) && !seen.has(v)) {
          seen.add(v)
          mp4s.push(v)
        }
      }
    }
  } catch {}
  const text = document.body ? document.body.innerText : ''
  // 内容政策拒绝，但其并非"免责声明/承诺"弹窗文案：
  // 免责声明（"均已获充分授权…相关责任需由你自行承担"）只是用户确认弹窗，不应判失败。
  const isDisclaimer = /均已获充分授权|无侵权违法风险|责任需由你自行承担|自行承担|免责声明/.test(text)
  // 豆包内容政策拒绝：侵权/肖像/版权等拒绝文案（非视频结果）→ 直接判失败
  let blockedText: string | null = null
  if (!isDisclaimer) {
    const blockedMatch = text.match(
      /生成内容中疑似包含侵权[^，。\n]{0,80}|出于肖像保护考虑[^，。\n]{0,80}|由于版权相关限制[^，。\n]{0,80}|无法返回该内容|换个主题|分身认证|侵权|违规|肖像保护|版权相关限制/
    )
    if (blockedMatch) {
      const idx = blockedMatch.index ?? 0
      const lineStart = text.lastIndexOf('\n', idx) + 1
      let lineEnd = text.indexOf('\n', idx)
      if (lineEnd === -1) lineEnd = text.length
      blockedText = text.slice(lineStart, lineEnd).trim().slice(0, 120) || blockedMatch[0].slice(0, 80)
    }
  }
  return {
    vids,
    mp4s: mp4s.slice(0, 8),
    hasDone: /你的视频生成好了|生成完成|生成成功|生成完毕/.test(text),
    blockedText,
    textTail: text.slice(-240)
  }
}

const clickVideoCardScript = (): unknown => {
  let clicked = 0
  const seen = new Set<Element>()
  const clickEl = (el: Element): void => {
    if (!el || seen.has(el)) return
    seen.add(el)
    try {
      ;(el as HTMLElement).click()
      clicked += 1
    } catch {}
  }
  const imgs = [...document.querySelectorAll('img')].filter(
    (img) => (img as HTMLImageElement).src.includes('video_dsz_watermark') || /video/i.test((img as HTMLImageElement).src || '')
  )
  for (const img of imgs.slice(0, 5)) {
    try {
      const card =
        img.closest('[class*="video" i], [class*="card" i], [class*="message" i], [class*="content" i]') ||
        img.parentElement
      if (!card) continue
      const play = card.querySelector('button, [role="button"], [class*="play" i]')
      if (play) clickEl(play)
      else clickEl(card)
    } catch {}
  }
  const playEls = [...document.querySelectorAll('[class*="play" i]')].filter(
    (el) => (el as HTMLElement).offsetParent !== null && /video|play/i.test((el.className || '') + ' ' + (el.getAttribute('aria-label') || ''))
  )
  for (const el of playEls.slice(0, 6)) clickEl(el)
  return { clicked, found: imgs.length }
}

/* ---------------- 时长滑块 DOM 操作（豆包 Radix Slider，2026-08-11 实测/修正） ----------------
 * 实测结构：
 *   trigger: button[aria-haspopup="menu"]，文本「自动 · 10s」
 *   menu:    div[role="menu"][data-state="open"]（含「比例」网格 +「时长」滑块）
 *   slider:  span[data-slot="slider"] 根 / span[data-slot="slider-track"] 轨道
 *            span[role="slider"][data-slot="slider-thumb"]：aria-valuemin=0、aria-valuemax=11
 *   映射：value = 秒数 - 4（4s→0 ... 15s→11）；手柄支持 ArrowLeft/Right 逐档调节
 *   15s 仅会员，普通账号滑块拖不动（UI 已禁用 15s）。
 *
 * 2026-08-11 修正（App 全局 disableHardwareAcceleration → 软件合成）：
 *   - CDP Input.dispatchMouseEvent / sendInputEvent 在软件渲染下点击不生效（实测 3/3 丢失）
 *     → 改用页面内 JS PointerEvent 打开菜单（Radix 接受非可信事件，隐藏窗口也可用）
 *   - 滑块改值用键盘：focus 手柄后逐次 ArrowLeft/Right，一次一步 + 读值校验
 *     （React 状态批处理，连发 N 次只生效最后一步，实测 5 连发只动 1 档）
 *   - 窗口恢复隐藏（不再依赖 12px 露头 + CDP 可信输入）
 */

/* 读取时长状态：按钮文本 + 菜单是否打开（严格 data-state="open"）+ 滑块手柄值 */
const readDurationStateScript = (): unknown => {
  const norm = (s: string): string => (s || '').trim()
  const textOf = (b: Element): string =>
    norm((b as HTMLElement).textContent || '') ||
    norm(b.getAttribute('aria-label') || '') ||
    norm(b.getAttribute('title') || '')
  const btns = [...document.querySelectorAll('button, [role="button"], [role="tab"]')].filter(
    (b) => (b as HTMLElement).offsetParent !== null
  )
  const durBtn =
    btns.find((b) => /^自动/.test(textOf(b))) ||
    btns.find((b) => /自动/.test(textOf(b))) ||
    btns.find((b) => /时长/.test(textOf(b))) ||
    btns.find((b) => /\d+\s*s/i.test(textOf(b)))
  // 严格只认 data-state="open"：隐藏窗口下菜单关闭动画不完成，closed 内容会残留 DOM
  const menu =
    [...document.querySelectorAll('[role="menu"][data-state="open"]')]
      .filter((el) => (el as HTMLElement).offsetParent !== null)
      .sort((a, b) => b.getBoundingClientRect().width - a.getBoundingClientRect().width)[0] || null
  const thumb = menu
    ? [...menu.querySelectorAll('[data-slot="slider-thumb"], [role="slider"]')].find(
        (el) => (el as HTMLElement).offsetParent !== null
      ) || null
    : null
  return {
    triggerText: durBtn ? textOf(durBtn).slice(0, 40) : '',
    triggerExpanded: durBtn ? durBtn.getAttribute('aria-expanded') : null,
    menuOpen: !!menu,
    thumbValue: thumb ? thumb.getAttribute('aria-valuenow') : null,
    thumbMin: thumb ? thumb.getAttribute('aria-valuemin') : null,
    thumbMax: thumb ? thumb.getAttribute('aria-valuemax') : null
  }
}

/* 打开时长菜单：JS PointerEvent 序列（软件渲染下 CDP 输入失效，此路可用） */
const openDurationMenuScript = (): unknown => {
  const norm = (s: string): string => (s || '').trim()
  const textOf = (b: Element): string =>
    norm((b as HTMLElement).textContent || '') ||
    norm(b.getAttribute('aria-label') || '') ||
    norm(b.getAttribute('title') || '')
  const btns = [...document.querySelectorAll('button, [role="button"], [role="tab"]')].filter(
    (b) =>
      (b as HTMLElement).offsetParent !== null &&
      (b as HTMLButtonElement).disabled !== true &&
      b.getAttribute('aria-disabled') !== 'true'
  )
  const hit =
    btns.find((b) => /^自动/.test(textOf(b))) ||
    btns.find((b) => /自动/.test(textOf(b))) ||
    btns.find((b) => /时长/.test(textOf(b))) ||
    btns.find((b) => /\d+\s*s/i.test(textOf(b)))
  if (!hit) return { ok: false, reason: '未找到时长选择器' }
  // 幂等：菜单已开则不再点击（Radix trigger 点击是 toggle，重复点击会把它关掉）
  const alreadyOpen =
    hit.getAttribute('aria-expanded') === 'true' || !!document.querySelector('[role="menu"][data-state="open"]')
  if (alreadyOpen) return { ok: true, alreadyOpen: true }
  const r = hit.getBoundingClientRect()
  const base = {
    bubbles: true,
    cancelable: true,
    composed: true,
    pointerId: 9,
    pointerType: 'mouse',
    isPrimary: true,
    clientX: r.x + r.width / 2,
    clientY: r.y + r.height / 2,
    button: 0,
    buttons: 1,
    view: window
  }
  hit.dispatchEvent(new PointerEvent('pointerover', { ...base, buttons: 0 }))
  hit.dispatchEvent(new PointerEvent('pointermove', { ...base, buttons: 0 }))
  hit.dispatchEvent(new PointerEvent('pointerdown', base))
  hit.dispatchEvent(new MouseEvent('mousedown', base))
  hit.dispatchEvent(new PointerEvent('pointerup', { ...base, buttons: 0 }))
  hit.dispatchEvent(new MouseEvent('mouseup', { ...base, buttons: 0 }))
  hit.dispatchEvent(new MouseEvent('click', { ...base, buttons: 0 }))
  return { ok: true, text: textOf(hit).slice(0, 40) }
}

/* 聚焦时长滑块手柄；方向键由主进程发送真实输入事件。 */
const focusDurationSliderScript = (): unknown => {
  const menu =
    [...document.querySelectorAll('[role="menu"][data-state="open"]')]
      .filter((el) => (el as HTMLElement).offsetParent !== null)
      .sort((a, b) => b.getBoundingClientRect().width - a.getBoundingClientRect().width)[0] || null
  if (!menu) return { ok: false, reason: '时长菜单未打开' }
  const thumb =
    [...menu.querySelectorAll('[data-slot="slider-thumb"], [role="slider"]')].find(
      (el) => (el as HTMLElement).offsetParent !== null
    ) || null
  if (!thumb) return { ok: false, reason: '未找到时长滑块手柄' }
  ;(thumb as HTMLElement).focus()
  return { ok: document.activeElement === thumb }
}

/* 关闭时长菜单：Escape + 外部 pointerdown（不做 trigger 点击，避免把已关的菜单重新打开） */
const closeDurationMenuScript = (): unknown => {
  document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
  const outside = {
    bubbles: true,
    cancelable: true,
    composed: true,
    pointerId: 12,
    pointerType: 'mouse',
    isPrimary: true,
    clientX: 8,
    clientY: 8,
    button: 0,
    buttons: 1,
    view: window
  }
  document.body.dispatchEvent(new PointerEvent('pointerdown', outside))
  document.body.dispatchEvent(new PointerEvent('pointerup', { ...outside, buttons: 0 }))
  return { ok: true }
}

/* ---------------- 比例网格 DOM 操作（豆包「自动 · Ns」菜单内） ----------------
 * 与时长同菜单：菜单打开时含「比例」网格 +「时长」滑块。
 * 比例项为 button，文本形如「9:16 / 3:4 / 21:9」，选中态通过 class
 * border-dbx-text-highlight 判定（实测 2026-08-22，无 aria-checked/data-state）。
 */

/* 读取比例网格状态：菜单是否打开 + 比例项列表 + 当前选中 */
const readRatioStateScript = (): unknown => {
  const norm = (s: string): string => (s || '').trim()
  const visible = (el: Element): boolean => (el as HTMLElement).offsetParent !== null
  const menu =
    [...document.querySelectorAll('[role="menu"][data-state="open"]')]
      .filter(visible)
      .sort((a, b) => b.getBoundingClientRect().width - a.getBoundingClientRect().width)[0] || null
  const items = menu
    ? [...menu.querySelectorAll('button, [role="button"]')]
        .filter((el) => visible(el) && /^\d+\s*:\s*\d+$/.test(norm(el.textContent || '')))
        .map((el) => ({
          t: norm(el.textContent || ''),
          selected: /border-dbx-text-highlight/.test((el.className || '').toString()),
          tag: el.tagName,
          cls: (el.className || '').toString().slice(0, 80)
        }))
    : []
  return { menuOpen: !!menu, items }
}

/* 点击比例网格中匹配 target 的比例项 */
const clickRatioScript = (target: string): unknown => {
  const norm = (s: string): string => (s || '').trim()
  const visible = (el: Element): boolean => (el as HTMLElement).offsetParent !== null
  const menu =
    [...document.querySelectorAll('[role="menu"][data-state="open"]')]
      .filter(visible)
      .sort((a, b) => b.getBoundingClientRect().width - a.getBoundingClientRect().width)[0] || null
  if (!menu) return { ok: false, reason: '比例菜单未打开' }
  const targetNorm = target.replace(/\s+/g, '')
  const els = [...menu.querySelectorAll('button, [role="button"]')].filter(
    (el) => visible(el) && norm(el.textContent || '').replace(/\s+/g, '') === targetNorm
  )
  if (els.length === 0) return { ok: false, reason: '未找到比例项 ' + target }
  const el = els[els.length - 1] as HTMLElement
  // 已选中则跳过
  if (/border-dbx-text-highlight/.test((el.className || '').toString())) {
    return { ok: true, already: true }
  }
  const r = el.getBoundingClientRect()
  const base = {
    bubbles: true,
    cancelable: true,
    composed: true,
    pointerId: 11,
    pointerType: 'mouse',
    isPrimary: true,
    clientX: r.x + r.width / 2,
    clientY: r.y + r.height / 2,
    button: 0,
    buttons: 1,
    view: window
  }
  el.dispatchEvent(new PointerEvent('pointerover', { ...base, buttons: 0 }))
  el.dispatchEvent(new PointerEvent('pointermove', { ...base, buttons: 0 }))
  el.dispatchEvent(new PointerEvent('pointerdown', base))
  el.dispatchEvent(new MouseEvent('mousedown', base))
  el.dispatchEvent(new PointerEvent('pointerup', { ...base, buttons: 0 }))
  el.dispatchEvent(new MouseEvent('mouseup', { ...base, buttons: 0 }))
  el.dispatchEvent(new MouseEvent('click', { ...base, buttons: 0 }))
  return { ok: true, text: norm(el.textContent || '').slice(0, 20) }
}

/* ---------------- 模型选择器 DOM 操作（豆包视频页） ----------------
 * 模型选择器：trigger 按钮文本含「Seedance」或「模型」，aria-haspopup="menu"；
 * 菜单打开后含模型选项（文本形如「Seedance 2.0 Mini日常生成使用」）。
 * 选中态通过菜单项 data-selected="true" 判定（实测 2026-08-22，无 aria-checked/data-state）。
 */

/* 读取模型选择器状态：trigger 文本 + 菜单是否打开 + 模型选项列表 */
const readModelStateScript = (): unknown => {
  const norm = (s: string): string => (s || '').trim()
  const textOf = (b: Element): string =>
    norm((b as HTMLElement).textContent || '') ||
    norm(b.getAttribute('aria-label') || '') ||
    norm(b.getAttribute('title') || '')
  const visible = (el: Element): boolean => (el as HTMLElement).offsetParent !== null
  const btns = [...document.querySelectorAll('button, [role="button"], [role="tab"], [role="combobox"]')].filter(
    (b) => visible(b) && (b as HTMLButtonElement).disabled !== true
  )
  const trigger =
    btns.find((b) => /seedance/i.test(textOf(b)) && (b.getAttribute('aria-haspopup') || '').includes('menu')) ||
    btns.find((b) => /seedance/i.test(textOf(b))) ||
    btns.find((b) => /^模型/.test(textOf(b))) ||
    null
  const menu =
    [...document.querySelectorAll('[role="menu"][data-state="open"], [role="listbox"][data-state="open"]')]
      .filter(visible)
      .sort((a, b) => b.getBoundingClientRect().width - a.getBoundingClientRect().width)[0] || null
  const options = menu
    ? [...menu.querySelectorAll('button, [role="menuitem"], [role="option"], [role="radio"]')]
        .filter(visible)
        .map((el) => ({
          t: textOf(el).slice(0, 50),
          selected: el.getAttribute('data-selected') === 'true',
          checked: el.getAttribute('aria-checked'),
          pressed: el.getAttribute('aria-pressed'),
          state: el.getAttribute('data-state'),
          tag: el.tagName
        }))
        .filter((o) => o.t)
    : []
  return {
    triggerText: trigger ? textOf(trigger).slice(0, 50) : '',
    triggerExpanded: trigger ? trigger.getAttribute('aria-expanded') : null,
    menuOpen: !!menu,
    options
  }
}

/* 打开模型菜单：JS PointerEvent 序列（与时长菜单同法，软件渲染兼容） */
const openModelMenuScript = (): unknown => {
  const norm = (s: string): string => (s || '').trim()
  const textOf = (b: Element): string =>
    norm((b as HTMLElement).textContent || '') ||
    norm(b.getAttribute('aria-label') || '') ||
    norm(b.getAttribute('title') || '')
  const visible = (el: Element): boolean => (el as HTMLElement).offsetParent !== null
  const btns = [...document.querySelectorAll('button, [role="button"], [role="tab"], [role="combobox"]')].filter(
    (b) => visible(b) && (b as HTMLButtonElement).disabled !== true
  )
  const trigger =
    btns.find((b) => /seedance/i.test(textOf(b)) && (b.getAttribute('aria-haspopup') || '').includes('menu')) ||
    btns.find((b) => /seedance/i.test(textOf(b))) ||
    btns.find((b) => /^模型/.test(textOf(b))) ||
    null
  if (!trigger) return { ok: false, reason: '未找到模型选择器' }
  const alreadyOpen =
    trigger.getAttribute('aria-expanded') === 'true' || !!document.querySelector('[role="menu"][data-state="open"]')
  if (alreadyOpen) return { ok: true, alreadyOpen: true }
  const r = trigger.getBoundingClientRect()
  const base = {
    bubbles: true,
    cancelable: true,
    composed: true,
    pointerId: 13,
    pointerType: 'mouse',
    isPrimary: true,
    clientX: r.x + r.width / 2,
    clientY: r.y + r.height / 2,
    button: 0,
    buttons: 1,
    view: window
  }
  trigger.dispatchEvent(new PointerEvent('pointerover', { ...base, buttons: 0 }))
  trigger.dispatchEvent(new PointerEvent('pointermove', { ...base, buttons: 0 }))
  trigger.dispatchEvent(new PointerEvent('pointerdown', base))
  trigger.dispatchEvent(new MouseEvent('mousedown', base))
  trigger.dispatchEvent(new PointerEvent('pointerup', { ...base, buttons: 0 }))
  trigger.dispatchEvent(new MouseEvent('mouseup', { ...base, buttons: 0 }))
  trigger.dispatchEvent(new MouseEvent('click', { ...base, buttons: 0 }))
  return { ok: true, text: textOf(trigger).slice(0, 50) }
}

/* 点击模型菜单中匹配 target 的选项 */
const clickModelScript = (target: string): unknown => {
  const norm = (s: string): string => (s || '').trim()
  const textOf = (el: Element): string =>
    norm((el as HTMLElement).textContent || '') ||
    norm(el.getAttribute('aria-label') || '') ||
    norm(el.getAttribute('title') || '')
  const visible = (el: Element): boolean => (el as HTMLElement).offsetParent !== null
  const menu =
    [...document.querySelectorAll('[role="menu"][data-state="open"], [role="listbox"][data-state="open"]')]
      .filter(visible)
      .sort((a, b) => b.getBoundingClientRect().width - a.getBoundingClientRect().width)[0] || null
  if (!menu) return { ok: false, reason: '模型菜单未打开' }
  const targetNorm = norm(target).toLowerCase().replace(/\s+/g, '')
  const els = [...menu.querySelectorAll('button, [role="menuitem"], [role="option"], [role="radio"]')].filter(
    (el) => visible(el) && textOf(el).toLowerCase().replace(/\s+/g, '').includes(targetNorm)
  )
  if (els.length === 0) return { ok: false, reason: '未找到模型选项 ' + target }
  const el = els[els.length - 1] as HTMLElement
  if (el.getAttribute('data-selected') === 'true' || el.getAttribute('aria-checked') === 'true' || el.getAttribute('data-state') === 'selected') {
    return { ok: true, already: true }
  }
  const r = el.getBoundingClientRect()
  const base = {
    bubbles: true,
    cancelable: true,
    composed: true,
    pointerId: 15,
    pointerType: 'mouse',
    isPrimary: true,
    clientX: r.x + r.width / 2,
    clientY: r.y + r.height / 2,
    button: 0,
    buttons: 1,
    view: window
  }
  el.dispatchEvent(new PointerEvent('pointerover', { ...base, buttons: 0 }))
  el.dispatchEvent(new PointerEvent('pointermove', { ...base, buttons: 0 }))
  el.dispatchEvent(new PointerEvent('pointerdown', base))
  el.dispatchEvent(new MouseEvent('mousedown', base))
  el.dispatchEvent(new PointerEvent('pointerup', { ...base, buttons: 0 }))
  el.dispatchEvent(new MouseEvent('mouseup', { ...base, buttons: 0 }))
  el.dispatchEvent(new MouseEvent('click', { ...base, buttons: 0 }))
  return { ok: true, text: textOf(el).slice(0, 50) }
}

/** 通过豆包真实 UI 设置时长（页面内 JS PointerEvent + 键盘，隐藏窗口可用，无需 CDP）。失败时调用方应终止任务。 */
async function sendDoubaoNativeSliderKey(win: BrowserWindow, dir: 'left' | 'right'): Promise<void> {
  if (win.isDestroyed() || win.webContents.isDestroyed()) throw new Error('豆包窗口已关闭')
  const keyCode = dir === 'left' ? 'LEFT' : 'RIGHT'
  win.webContents.sendInputEvent({ type: 'keyDown', keyCode })
  win.webContents.sendInputEvent({ type: 'keyUp', keyCode })
}

async function applyDoubaoDuration(
  win: BrowserWindow,
  durationSec: number
): Promise<{ ok: boolean; reason?: string }> {
  const exec = (script: string, arg?: string): Promise<unknown> =>
    win.webContents.executeJavaScript('(' + script + ')(' + (arg !== undefined ? JSON.stringify(arg) : '') + ')', true)
  const target = durationSec === 10 ? 10 : durationSec === 15 ? 15 : 5
  const targetValue = Math.max(0, Math.min(11, target - 4))
  const parseThumbValue = (value: unknown): number | null => {
    if (typeof value !== 'string' || value.trim() === '') return null
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : null
  }

  // 1) 读取选择器状态；真实时长只认菜单内滑块 aria-valuenow。
  let state: {
    triggerText?: string
    menuOpen?: boolean
    thumbValue?: string | null
  } = {}
  try {
    state = (await exec(readDurationStateScript.toString())) as typeof state
  } catch {
    return { ok: false, reason: '读取时长选择器失败' }
  }
  // 2) 打开菜单（JS PointerEvent，幂等：已开则跳过点击；重试 3 次）
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      state = (await exec(readDurationStateScript.toString())) as typeof state
      if (state.menuOpen) break
    } catch {}
    try {
      const open = (await exec(openDurationMenuScript.toString())) as { ok?: boolean; reason?: string }
      if (!open.ok) {
        if (attempt === 2) return { ok: false, reason: open.reason || '未找到时长选择器' }
        await sleep(600)
        continue
      }
    } catch {
      if (attempt === 2) return { ok: false, reason: '打开时长菜单失败' }
      await sleep(600)
      continue
    }
    for (let i = 0; i < 10; i++) {
      await sleep(500)
      try {
        state = (await exec(readDurationStateScript.toString())) as typeof state
        if (state.menuOpen) break
      } catch {}
    }
    if (state.menuOpen) break
  }
  if (!state.menuOpen) {
    return { ok: false, reason: '时长菜单未打开' }
  }

  // 3) 原生键盘逐档调值：每按一步都必须读到 aria-valuenow，且恰好移动一档。
  let cur = parseThumbValue(state.thumbValue)
  if (cur === null) return { ok: false, reason: '无法读取时长滑块当前值' }
  for (let i = 0; i < 15 && cur !== targetValue; i++) {
    const dir: 'left' | 'right' = targetValue > cur ? 'right' : 'left'
    const expected: number = cur + (dir === 'right' ? 1 : -1)
    try {
      const focused = (await exec(focusDurationSliderScript.toString())) as { ok?: boolean; reason?: string }
      if (!focused.ok) return { ok: false, reason: focused.reason || '时长滑块无法聚焦' }
      await sendDoubaoNativeSliderKey(win, dir)
    } catch (e) {
      return { ok: false, reason: `调整时长失败：${e instanceof Error ? e.message : String(e)}` }
    }
    await sleep(300)
    try {
      state = (await exec(readDurationStateScript.toString())) as typeof state
    } catch {
      return { ok: false, reason: '调整后无法读取时长滑块值' }
    }
    const next = parseThumbValue(state.thumbValue)
    if (next === null) return { ok: false, reason: '调整后时长滑块值无效' }
    if (next !== expected) return { ok: false, reason: `时长滑块未按预期移动（${cur} → ${next}）` }
    cur = next
  }

  // 4) 最终只认滑块 aria-valuenow；按钮文案可能是自动估时，不能作为 15 秒成功证据。
  if (cur !== targetValue) {
    return { ok: false, reason: `时长未生效（滑块值：${cur}，目标：${targetValue}）` }
  }

  // 5) 关闭菜单（尽力而为；隐藏窗口下关闭动画不完成，残留 closed 内容不影响后续 fill/submit）
  try {
    await exec(closeDurationMenuScript.toString())
  } catch {}
  await sleep(600)
  return { ok: true }
}

/** 通过豆包真实 UI 设置比例（「自动 · Ns」菜单内的比例网格，JS PointerEvent 点击）。
 *  目标比例已在网格选中时跳过；未找到目标比例项或菜单打不开则失败。 */
async function applyDoubaoRatio(
  win: BrowserWindow,
  ratio: string
): Promise<{ ok: boolean; reason?: string; already?: boolean }> {
  const exec = (script: string, arg?: string): Promise<unknown> =>
    win.webContents.executeJavaScript('(' + script + ')(' + (arg !== undefined ? JSON.stringify(arg) : '') + ')', true)
  const target = (ratio || '').replace(/\s+/g, '')
  if (!target) return { ok: false, reason: '比例为空' }

  // 1) 打开「自动 · Ns」菜单（与时长同菜单；幂等 + 重试 3 次）
  let state: { menuOpen?: boolean; items?: Array<{ t?: string; selected?: boolean }> } = {}
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      state = (await exec(readRatioStateScript.toString())) as typeof state
      if (state.menuOpen) break
    } catch {}
    try {
      const open = (await exec(openDurationMenuScript.toString())) as { ok?: boolean; reason?: string }
      if (!open.ok) {
        if (attempt === 2) return { ok: false, reason: open.reason || '未找到比例入口' }
        await sleep(600)
        continue
      }
    } catch {
      if (attempt === 2) return { ok: false, reason: '打开比例菜单失败' }
      await sleep(600)
      continue
    }
    for (let i = 0; i < 10; i++) {
      await sleep(500)
      try {
        state = (await exec(readRatioStateScript.toString())) as typeof state
        if (state.menuOpen) break
      } catch {}
    }
    if (state.menuOpen) break
  }
  if (!state.menuOpen) return { ok: false, reason: '比例菜单未打开' }

  // 2) 目标已选中则直接成功
  if ((state.items || []).some((it) => it.t && it.t.replace(/\s+/g, '') === target && it.selected === true)) {
    try {
      await exec(closeDurationMenuScript.toString())
    } catch {}
    return { ok: true, already: true }
  }

  // 3) 点击目标比例项
  let click: { ok?: boolean; reason?: string } = {}
  try {
    click = (await exec(clickRatioScript.toString(), target)) as typeof click
  } catch (e) {
    click = { ok: false, reason: e instanceof Error ? e.message : String(e) }
  }
  if (!click.ok) {
    try {
      await exec(closeDurationMenuScript.toString())
    } catch {}
    return { ok: false, reason: click.reason || '点击比例失败' }
  }
  await sleep(700)

  // 4) 校验：网格内目标项 border-dbx-text-highlight 高亮
  let after: { items?: Array<{ t?: string; selected?: boolean }> } = {}
  try {
    after = (await exec(readRatioStateScript.toString())) as typeof after
  } catch {}
  const ok = (after.items || []).some(
    (it) => it.t && it.t.replace(/\s+/g, '') === target && it.selected === true
  )
  try {
    await exec(closeDurationMenuScript.toString())
  } catch {}
  if (!ok) return { ok: false, reason: '比例未生效：' + target }
  return { ok: true }
}

/** 通过豆包真实 UI 设置模型（页面模型选择器下拉，JS PointerEvent 点击）。
 *  目标模型已选中时跳过；找不到模型选择器/选项则失败（默认不阻断，返回 ok 表示未变更）。 */
async function applyDoubaoModel(
  win: BrowserWindow,
  model: string
): Promise<{ ok: boolean; reason?: string; changed?: boolean }> {
  const exec = (script: string, arg?: string): Promise<unknown> =>
    win.webContents.executeJavaScript('(' + script + ')(' + (arg !== undefined ? JSON.stringify(arg) : '') + ')', true)
  const target = (model || '').trim()
  if (!target) return { ok: true } // 无模型要求，跳过

  // 1) 读取模型选择器状态
  let state: { triggerText?: string; menuOpen?: boolean; options?: Array<{ t?: string; selected?: boolean }> } = {}
  try {
    state = (await exec(readModelStateScript.toString())) as typeof state
  } catch {
    return { ok: false, reason: '读取模型选择器失败' }
  }
  if (!state.triggerText) return { ok: false, reason: '未找到模型选择器' }
  // 目标已选中（trigger 文本含目标）则跳过
  if (state.triggerText.toLowerCase().replace(/\s+/g, '').includes(target.toLowerCase().replace(/\s+/g, ''))) {
    return { ok: true, changed: false }
  }

  // 2) 打开模型菜单
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      state = (await exec(readModelStateScript.toString())) as typeof state
      if (state.menuOpen) break
    } catch {}
    try {
      const open = (await exec(openModelMenuScript.toString())) as { ok?: boolean; reason?: string }
      if (!open.ok) {
        if (attempt === 2) return { ok: false, reason: open.reason || '未找到模型选择器' }
        await sleep(600)
        continue
      }
    } catch {
      if (attempt === 2) return { ok: false, reason: '打开模型菜单失败' }
      await sleep(600)
      continue
    }
    for (let i = 0; i < 10; i++) {
      await sleep(500)
      try {
        state = (await exec(readModelStateScript.toString())) as typeof state
        if (state.menuOpen) break
      } catch {}
    }
    if (state.menuOpen) break
  }
  if (!state.menuOpen) return { ok: false, reason: '模型菜单未打开' }

  // 3) 目标选项已选中则直接成功
  if ((state.options || []).some((o) => o.t && o.t.toLowerCase().replace(/\s+/g, '').includes(target.toLowerCase().replace(/\s+/g, '')) && o.selected === true)) {
    try {
      await exec(closeDurationMenuScript.toString())
    } catch {}
    return { ok: true, changed: false }
  }

  // 4) 点击目标模型选项
  let click: { ok?: boolean; reason?: string } = {}
  try {
    click = (await exec(clickModelScript.toString(), target)) as typeof click
  } catch (e) {
    click = { ok: false, reason: e instanceof Error ? e.message : String(e) }
  }
  if (!click.ok) {
    try {
      await exec(closeDurationMenuScript.toString())
    } catch {}
    return { ok: false, reason: click.reason || '点击模型失败' }
  }
  await sleep(700)

  // 5) 校验：trigger 文本或选项 data-selected 已含目标
  let after: { triggerText?: string; options?: Array<{ t?: string; selected?: boolean }> } = {}
  try {
    after = (await exec(readModelStateScript.toString())) as typeof after
  } catch {}
  const ok =
    (after.triggerText || '').toLowerCase().replace(/\s+/g, '').includes(target.toLowerCase().replace(/\s+/g, '')) ||
    (after.options || []).some(
      (o) => o.t && o.t.toLowerCase().replace(/\s+/g, '').includes(target.toLowerCase().replace(/\s+/g, '')) && o.selected === true
    )
  try {
    await exec(closeDurationMenuScript.toString())
  } catch {}
  if (!ok) return { ok: false, reason: '模型未生效：' + target }
  return { ok: true, changed: true }
}

/* ---------------- 风控探针（豆包服务端风控/验证码检测，2026-08-12） ----------------
 * 信号：
 *   /chat/completion 响应体：verify_scene / decision.type=verify（风控验证）、
 *     710022002 / 710022004（限流）、async_task（任务已创建）
 *   DOM：安全验证 / 滑块 / 人机验证 / captcha iframe
 * 页面脚本写入 window.__qfRisk，主进程每轮询 tick 读取。
 */

const riskProbeScript = (): unknown => {
  if (window.__qfRiskProbeHooked) return { ok: true, already: true }
  window.__qfRisk = { type: 'none', detail: null, at: 0 }
  const setRisk = (type: string, detail: string | null): void => {
    window.__qfRisk = { type, detail: detail ? detail.slice(-400) : null, at: Date.now() }
  }
  const analyze = (acc: string): void => {
    if (!acc) return
    if (/async_task|"task_id"/.test(acc)) {
      // 任务已创建 = 验证已通过并进入正常生成：无条件解除验证态（原逻辑用了
      // type !== 'verify'，但验证态正是 verify，导致验证成功后永远清不掉，卡在 riskMode）
      setRisk('ok', null)
      return
    }
    if (/710022002|710022004/.test(acc)) {
      setRisk('limit', /710022002/.test(acc) ? '710022002' : '710022004')
      return
    }
    if (/verify_scene|decision[^}]{0,80}verify/i.test(acc)) {
      setRisk('verify', 'verification-required')
    }
  }
  window.__qfNetworkEpochs = { upload: 0, submit: 0 }
  window.__qfNetworkObservations = []
  const requestKind = (url: string): 'upload' | 'submit' | null =>
    /upload|image\/upload|file\/upload|attachment/i.test(url)
      ? 'upload'
      : /chat\/completion|samantha\/chat/i.test(url)
        ? 'submit'
        : null
  const requestEpoch = (kind: 'upload' | 'submit'): number => window.__qfNetworkEpochs?.[kind] ?? 0
  const recordNetwork = (kind: 'upload' | 'submit', epoch: number, status?: number | null, transportError = false): void => {
    const observations = window.__qfNetworkObservations || []
    observations.push({ kind, epoch, status: status ?? null, transportError })
    window.__qfNetworkObservations = observations.slice(-30)
  }
  const grab = (url: string, p: Promise<Response>, kind: 'upload' | 'submit', epoch: number): void => {
    p.then((resp) => {
      recordNetwork(kind, epoch, resp?.status ?? null, false)
      try {
        if (!resp || !resp.body || !resp.clone || !resp.body.getReader) return
        const clone = resp.clone()
        if (!clone.body) return
        const reader = clone.body.getReader()
        const decoder = new TextDecoder()
        let acc = ''
        const pump = (): void => {
          reader
            .read()
            .then(({ done, value }) => {
              if (done) return
              acc += decoder.decode(value, { stream: true })
              if (acc.length > 300000) acc = acc.slice(-200000)
              analyze(acc)
              pump()
            })
            .catch(() => {})
        }
        pump()
      } catch {}
    }).catch(() => {
      recordNetwork(kind, epoch, null, true)
    })
  }
  const origFetch = window.fetch
  if (origFetch && !window.__qfFetchHooked) {
    window.fetch = function (...args: unknown[]): Promise<Response> {
      let u = ''
      try {
        u = typeof args[0] === 'string' ? (args[0] as string) : ((args[0] as { url?: string })?.url || '')
      } catch {}
      const kind = requestKind(u)
      const epoch = kind ? requestEpoch(kind) : 0
      const p = origFetch.apply(this, args as [RequestInfo | URL, RequestInit?])
      if (kind) grab(u, p, kind, epoch)
      return p
    }
    window.__qfFetchHooked = true
  }
  const origOpen = XMLHttpRequest.prototype.open
  const origSend = XMLHttpRequest.prototype.send
  if (origOpen && origSend && !window.__qfXhrHooked) {
    XMLHttpRequest.prototype.open = function (m: string, u: string): void {
      ;(this as unknown as { __qfUrl: string }).__qfUrl = String(u)
      return origOpen.apply(this, arguments as unknown as Parameters<typeof XMLHttpRequest.prototype.open>)
    }
    XMLHttpRequest.prototype.send = function (...args: unknown[]): void {
      const x = this as unknown as XMLHttpRequest & { __qfUrl?: string }
      const kind = requestKind(x.__qfUrl || '')
      const epoch = kind ? requestEpoch(kind) : 0
      if (kind) {
        // 只观察网页自身的请求结果，不修改豆包原有超时策略；慢网络/代理环境由页面自行决定生命周期。
        x.addEventListener('load', () => {
          recordNetwork(kind, epoch, x.status || null, false)
          try {
            if (kind === 'submit') analyze(x.responseText || '')
          } catch {}
        })
        x.addEventListener('error', () => recordNetwork(kind, epoch, null, true))
        x.addEventListener('abort', () => recordNetwork(kind, epoch, null, true))
        x.addEventListener('timeout', () => recordNetwork(kind, epoch, null, true))
      }
      return origSend.apply(this, args as [Document | XMLHttpRequestBodyInit | null | undefined])
    }
    window.__qfXhrHooked = true
  }
  try {
    const mo = new MutationObserver(() => {
      try {
        const t = document.body ? document.body.innerText : ''
        const riskShown = /安全验证|滑块验证|请完成验证|拖动滑块|人机验证|验证码/.test(t) ||
          document.querySelector('[class*="captcha" i], iframe[src*="captcha" i]')
        // 免责/安全确认弹窗：只标记为 disclaimer（实时），不进持久 verify，避免窗口点完不恢复
        const disclaimerShown = /免责声明|安全确认|充分授权|素材授权|内容授权/.test(t)
        if (disclaimerShown) {
          if ((window.__qfRisk as { type?: string }).type !== 'limit') {
            window.__qfRisk = { type: 'disclaimer', at: Date.now() }
          }
        } else if (riskShown) {
          if ((window.__qfRisk as { type?: string }).type !== 'ok') {
            window.__qfRisk = { type: 'verify', detail: 'dom-verify', at: Date.now() }
          }
        }
      } catch {}
    })
    mo.observe(document.body || document.documentElement, { childList: true, subtree: true, characterData: true })
  } catch {}
  return { ok: true }
}

const readRiskScript = (): unknown => {
  const w = (window.__qfRisk || { type: 'none' }) as { type?: string; detail?: string | null; at?: number }
  let domVerify = false
  let disclaimer = false
  try {
    const t = document.body ? document.body.innerText : ''
    if (/安全验证|滑块验证|请完成验证|拖动滑块|人机验证|验证码/.test(t)) domVerify = true
    // 免责/安全确认弹窗：完全由实时 DOM 判断（弹窗消失即不再命中），避免类型残留导致窗口不恢复
    if (/免责声明|安全确认|充分授权|素材授权|内容授权/.test(t)) disclaimer = true
    if (document.querySelector('[class*="captcha" i], iframe[src*="captcha" i]')) domVerify = true
  } catch {}
  let type: 'verify' | 'limit' | 'disclaimer' | 'none' = 'none'
  if (w.type === 'limit') type = 'limit'
  else if (w.type === 'ok') type = 'none' // 任务已创建/验证已解除：优先采纳，避免 DOM 残留字样把状态顶回 verify 卡住
  else if (disclaimer) type = 'disclaimer'
  else if (w.type === 'verify') type = 'verify'
  else if (domVerify) type = 'verify'
  // 宽限解封：verify 仅来自 __qfRisk 历史残留（fetch 未抓到 async_task 时不会置 ok），
  // 但 DOM 已长时间无验证/免责元素说明用户已完成验证并进入生成。给一个短宽限期
  // （兼顾「响应先到、验证 DOM 后渲染」的时序差），超期即解封，避免永远卡在「等待验证中」。
  if (type === 'verify' && !domVerify && !disclaimer && w.type !== 'ok' && w.at && Date.now() - w.at > 8000) {
    type = 'none'
  }
  return { type, detail: w.detail || null, domVerify, disclaimer }
}

async function sendDoubaoNativeClick(win: BrowserWindow, x: number, y: number): Promise<void> {
  if (win.isDestroyed() || win.webContents.isDestroyed()) throw new Error('豆包窗口已关闭')
  win.webContents.sendInputEvent({ type: 'mouseMove', x, y })
  win.webContents.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: 1 })
  win.webContents.sendInputEvent({ type: 'mouseUp', x, y, button: 'left', clickCount: 1 })
  await sleep(300)
}

async function sendDoubaoNativeEnter(win: BrowserWindow): Promise<void> {
  if (win.isDestroyed() || win.webContents.isDestroyed()) throw new Error('豆包窗口已关闭')
  win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'ENTER' })
  win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'ENTER' })
  await sleep(300)
}

async function beginDoubaoNetworkOperation(win: BrowserWindow, kind: 'upload' | 'submit'): Promise<number> {
  return await win.webContents.executeJavaScript(
    `(() => {
      const epochs = window.__qfNetworkEpochs || { upload: 0, submit: 0 };
      epochs[${JSON.stringify(kind)}] = (epochs[${JSON.stringify(kind)}] || 0) + 1;
      window.__qfNetworkEpochs = epochs;
      return epochs[${JSON.stringify(kind)}];
    })()`,
    true
  ) as number
}

async function readDoubaoNetworkFailures(
  win: BrowserWindow,
  kind: 'upload' | 'submit',
  epoch: number
): Promise<DoubaoNetworkFailure[]> {
  try {
    const observations = await win.webContents.executeJavaScript('window.__qfNetworkObservations || []', true) as Array<{
      kind: 'upload' | 'submit'
      epoch: number
      status?: number | null
      transportError?: boolean
    }>
    return summarizeDoubaoNetworkFailures(observations, { kind, epoch })
  } catch {
    return []
  }
}

/** 读取风控状态（主进程） */
async function readDoubaoRisk(win: BrowserWindow): Promise<{ type: string; detail?: string | null }> {
  try {
    return (await win.webContents.executeJavaScript(
      '(' + readRiskScript.toString() + ')()',
      true
    )) as { type: string; detail?: string | null }
  } catch {
    return { type: 'none' }
  }
}

/** 风控/验证时显示窗口交用户处理 */
function showRiskWindow(win: BrowserWindow): void {
  try {
    win.show()
    win.focus()
    win.center()
  } catch {}
}

/* ---------------- 主流程 ---------------- */

function progress(opts: DoubaoGenerateOptions, stage: string, detail?: unknown): void {
  opts.onProgress?.(stage, detail)
}

async function injectCookies(cookies: ProviderCookie[], partition: string): Promise<number> {
  const ses = session.fromPartition(partition)
  ses.setUserAgent(UA)
  let injected = 0
  for (const c of cookies) {
    try {
      const cleanDomain = (c.domain || '').replace(/^\./, '') || 'www.doubao.com'
      const cookieUrl = `${c.secure === false ? 'http' : 'https'}://${cleanDomain}${c.path || '/'}`
      // 显式设置 domain：保留原始域 cookie 语义（如 .doubao.com），
      // 否则 Electron 会将其设为 host-only cookie，www.doubao.com 收不到
      await ses.cookies.set({
        url: cookieUrl,
        domain: c.domain || undefined,
        name: c.name,
        value: c.value,
        httpOnly: !!c.httpOnly,
        secure: c.secure !== false,
        expirationDate: c.expires && c.expires > 0 ? Math.floor(c.expires / 1000) : undefined
      })
      injected += 1
    } catch {
      // 单条失败不阻断
    }
  }
  return injected
}

const openDoubaoWindows = new Map<string, BrowserWindow>()
const doubaoGenerationStarting = new Set<string>()

async function runDoubaoGenerationInternal(options: DoubaoGenerateOptions): Promise<DoubaoGenerateResult> {
  const partition = options.keyId ? `persist:qf-p:doubao:${options.keyId}` : PARTITION
  const winKey = options.keyId ?? PARTITION
  const attempts: Array<{ providerId: string; ok: boolean; errorMessage?: string }> = []
  const trace = (event: string, data?: unknown): void => {
    logGeneration(`doubao-${event}`, { accountId: options.keyId ?? null, partition, data })
  }
  const closeWindow = (reason: DoubaoWindowTerminalReason, detail?: unknown): void => {
    const close = shouldCloseDoubaoWindow(reason)
    trace('window-decision', { reason, close, detail })
    if (!win || win.isDestroyed()) return
    terminalCloseRequested = close
    if (!close) {
      retainGenerationWindow(options.keyId, win)
      try {
        win.show()
        win.focus()
      } catch {}
      return
    }
    try { win.destroy() } catch {}
  }
  const fail = (error: string): DoubaoGenerateResult => {
    trace('failed', { error })
    attempts.push({ providerId: 'doubao', ok: false, errorMessage: error })
    return { ok: false, providerId: 'doubao', error, attempts }
  }
  /** 内容政策拒绝：错误原文照搬豆包回复，标记 blocked（调用方不再切换账号重试） */
  const failBlocked = (_blockedText: string): DoubaoGenerateResult => {
    // 页面正文可能包含用户提示词或其他敏感文本，日志和 jobs 只保留稳定分类，不落原文。
    const r = fail('豆包拒绝本次生成（内容政策）')
    return { ...r, blocked: true }
  }
  let win: BrowserWindow | null = null
  const cancelState = options.cancel
  let userClosed = false
  let terminalCloseRequested = false
  let signalWindowClosed!: () => void
  const windowClosed = new Promise<void>((resolve) => { signalWindowClosed = resolve })
  const failUserClosed = (): DoubaoGenerateResult => {
    attempts.push({ providerId: 'doubao', ok: false, errorMessage: '豆包窗口被用户关闭，生成未完成' })
    return { ok: false, providerId: 'doubao', error: '豆包窗口被用户关闭，生成未完成', attempts }
  }
  const failCancelled = (): DoubaoGenerateResult => {
    attempts.push({ providerId: 'doubao', ok: false, errorMessage: '已手动终止生成（提示词未发送）' })
    return { ok: false, providerId: 'doubao', cancelled: true, error: '已手动终止生成（提示词未发送）', attempts }
  }
  /** 提交前阶段边界检查：用户已点「终止生成」则销毁窗口并返回中断结果 */
  const abortIfCancelled = (): DoubaoGenerateResult | null => {
    if (!cancelState?.aborted) return null
    closeWindow('cancelled', { stage: 'pre-submit-cancel' })
    return failCancelled()
  }
  /** 可中断等待：每 200ms 检查一次取消标记，被取消时立即返回（调用方 return abortNow()） */
  const waitOrAbort = async (ms: number): Promise<boolean> => {
    const step = 200
    const end = Date.now() + ms
    while (Date.now() < end) {
      if (cancelState?.aborted || userClosed) return true
      await sleep(Math.min(step, end - Date.now()))
    }
    return cancelState?.aborted === true || userClosed
  }
  const abortNow = (): DoubaoGenerateResult => {
    if (userClosed) return failUserClosed()
    return abortIfCancelled() ?? failCancelled()
  }

  if (options.mode && options.mode !== 'text2video' && options.mode !== 't2v' && options.mode !== 'img2video') {
    return fail('暂仅支持文生视频/图生视频（豆包），当前模式：' + options.mode)
  }

  progress(options, 'inject-cookies')
  const injected = await injectCookies(options.cookies, partition)
  if (injected === 0) {
    // 候选 C 兜底：若分区已存在登录态（登录窗口=生成分区），注入失败但可能仍可使用
    // 继续往下走，由 inspect 登录态检查决定
  }
  {
    const aborted = abortIfCancelled()
    if (aborted) return aborted
  }

  progress(options, 'open-page')
  win = new BrowserWindow({
    // 默认隐藏；设置里开启「显示豆包窗口」后可见（用于测试/观察/处理验证码）
    show: options.showWebview === true,
    width: 1280,
    height: 900,
    title: '豆包生成 - FramePilot',
    autoHideMenuBar: true,
    backgroundColor: '#0c0c0c',
    webPreferences: {
      partition,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  })
  retainGenerationWindow(options.keyId, win)
  if (options.showWebview === true) {
    try {
      win.center()
    } catch {}
  }
  // 候选 B：webContents 也统一 UA（与登录/校验一致）
  win.webContents.setUserAgent(UA)
  win.webContents.setWindowOpenHandler(({ url }) => {
    const decision = decideDoubaoChildWindow(url)
    if (decision === 'focus-main') {
      try {
        win.show()
        win.focus()
      } catch {}
      trace('child-window-blocked', { reason: 'doubao-main-page' })
      return { action: 'deny' }
    }
    if (decision === 'deny') {
      trace('child-window-blocked', { reason: 'invalid-protocol' })
      return { action: 'deny' }
    }
    return { action: 'allow', overrideBrowserWindowOptions: { width: 560, height: 720 } }
  })

  let loadError: { code: number; desc: string; url: string } | null = null
  win.on('close', () => {
    if (terminalCloseRequested) return
    userClosed = true
    signalWindowClosed()
  })
  win.on('closed', () => {
    if (terminalCloseRequested) return
    trace('window-closed-by-user', { stage: 'webview' })
  })
  win.webContents.on('did-fail-load', (_e, code, desc, url) => {
    // ERR_ABORTED(-3) 是页面被中止/重定向/重载的预期内结果（如 storage 注入后的 location.reload、
    // SPA 内部跳转），不代表真正加载失败。忽略它，避免把正常页面误判成「加载失败」。
    if (code !== -3) {
      loadError = { code, desc, url }
    }
  })
  try {
    await Promise.race([
      win.loadURL(DOUBAO_URL),
      waitOrAbort(90000).then((ab) => {
        if (ab) throw new Error('已取消')
        throw new Error('页面加载超时')
      })
    ])
  } catch (e) {
    loadError = { code: -1, desc: e instanceof Error ? e.message : String(e), url: DOUBAO_URL }
  }
  if (await waitOrAbort(4000)) return abortNow()
  if (userClosed) return failUserClosed()

  // 归一化 effectiveStorages：优先用 storages（v2 多 origin），否则 fallback localStorage（v1）
  const effectiveStorages: OriginStorage[] = []
  if (Array.isArray(options.storages) && options.storages.length > 0) {
    effectiveStorages.push(...options.storages)
  } else if (Array.isArray(options.localStorage) && options.localStorage.length > 0) {
    effectiveStorages.push({
      origin: 'https://www.doubao.com',
      localStorage: options.localStorage
    })
  }

  // 注入当前页面 origin 的 storage，然后刷新页面
  if (effectiveStorages.length > 0) {
    try {
      const storageOperation = await raceDoubaoOperationWithClose(win.webContents.executeJavaScript(
        `(() => {
          const all = ${JSON.stringify(effectiveStorages)};
          const main = all.find((s) => location.origin === s.origin) || all.find((s) => (s.origin || '').includes('doubao.com'));
          if (main && main.localStorage) {
            for (const { key, value } of main.localStorage) {
              try { localStorage.setItem(key, value); } catch {}
            }
            if (main.sessionStorage) {
              for (const { key, value } of main.sessionStorage) {
                try { sessionStorage.setItem(key, value); } catch {}
              }
            }
          }
        })()`,
        true
      ), windowClosed)
      if (!('value' in storageOperation)) return failUserClosed()
      const reloadOperation = await raceDoubaoOperationWithClose(win.webContents.executeJavaScript('location.reload()', true), windowClosed)
      if (!('value' in reloadOperation)) return failUserClosed()
      if (await waitOrAbort(3500)) return abortNow()
    } catch {
      if (userClosed) return failUserClosed()
      // storage 注入失败不阻断，页面可能仅依赖 cookie
    }
  }

  type PageInspect = DoubaoPageReadinessSnapshot & {
    inputTag?: string
    hasLogin?: boolean
    url?: string
  }
  let inspect: PageInspect = {}
  let readiness = decideDoubaoPageReadiness(inspect, false)
  const pageReadyDeadline = Date.now() + 15000
  progress(options, 'wait-page-ready')
  while (!loadError) {
    try {
      const inspectOperation = await raceDoubaoOperationWithClose(
        win.webContents.executeJavaScript('(' + inspectScript.toString() + ')()', true),
        windowClosed
      )
      if (!('value' in inspectOperation)) return failUserClosed()
      inspect = inspectOperation.value as PageInspect
    } catch {
      if (userClosed) return failUserClosed()
    }
    readiness = decideDoubaoPageReadiness(inspect, Date.now() >= pageReadyDeadline)
    if (readiness !== 'wait') break
    if (await waitOrAbort(1000)) return abortNow()
  }
  if (loadError || readiness === 'timeout') {
    trace('page-inspect-failed', { loadError, inspect, readiness })
    if (loadError) closeWindow('timeout', { stage: 'page-load', loadError })
    else closeWindow('submit-failed', { stage: 'page-inspect', inspect, readiness })
    return fail(loadError ? `页面加载失败 (${loadError.code}: ${loadError.desc})` : '豆包页面未就绪（未找到输入框或视频生成入口），窗口已保留')
  }
  if (readiness === 'login-required') {
    closeWindow('account-auth-failed', { stage: 'login-check', inspect })
    return fail(
      '豆包账号未登录（cookie 可能已失效），请在厂商页重新登录后重试' +
        ` (loginWall=${inspect.hasLoginWall}, userInfo=${inspect.hasUserInfo})`
    )
  }

  // 风控探针：包装 /chat/completion 响应 + DOM 验证 UI 检测（提交前挂载）
  try {
    const riskProbeOperation = await raceDoubaoOperationWithClose(win.webContents.executeJavaScript('(' + riskProbeScript.toString() + ')()', true), windowClosed)
    if (!('value' in riskProbeOperation)) return failUserClosed()
  } catch {
    if (userClosed) return failUserClosed()
  }

  {
    const aborted = abortIfCancelled()
    if (aborted) return aborted
  }
  // 等「视频生成」入口出现（SPA 渲染，最多 ~15s）
  progress(options, 'wait-tab')
  let tabReady = false
  for (let i = 0; i < 15; i++) {
    try {
      const tabOperation = await raceDoubaoOperationWithClose(win.webContents.executeJavaScript(
        `(() => {
          const norm = (s) => (s || '').trim();
          const textOf = (b) => norm(b.textContent || '') || norm(b.getAttribute('aria-label') || '') || norm(b.getAttribute('title') || '');
          return [...document.querySelectorAll('button, [role="button"], [role="tab"]')].some((b) => {
            if (b.offsetParent === null) return false;
            const t = textOf(b);
            return t === '视频生成' || (t.includes('视频生成') && !/额度|计算|说明|提示|帮助/.test(t));
          });
        })()`,
        true
      ), windowClosed)
      if (!('value' in tabOperation)) return failUserClosed()
      if (tabOperation.value) {
        tabReady = true
        break
      }
    } catch {
      if (userClosed) return failUserClosed()
    }
    if (await waitOrAbort(1000)) return abortNow()
  }
  if (!tabReady) {
    // 未找到「视频生成」入口：不阻断任务，继续尝试直接发送提示词。
    // 豆包会从提示词文本解析生成模式（见下方 submitPrompt 拼接），即使没点到页签也能触发生成。
  }

  {
    const aborted = abortIfCancelled()
    if (aborted) return aborted
  }
  // 点击页签 → 轮询视频界面出现；失败则 Escape 关弹层重试
  progress(options, 'open-video-tab')
  let entered = false
  for (let attempt = 0; attempt < 2 && !entered; attempt++) {
    try {
      const escapeOperation = await raceDoubaoOperationWithClose(win.webContents.executeJavaScript(
        `(() => { document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); })()`,
        true
      ), windowClosed)
      if (!('value' in escapeOperation)) return failUserClosed()
    } catch {
      if (userClosed) return failUserClosed()
    }
    if (await waitOrAbort(500)) return abortNow()
    try {
      if (process.platform === 'darwin') {
        app.focus({ steal: true })
        win.show()
        win.focus()
        await sleep(300)
        const pointOperation = await raceDoubaoOperationWithClose(win.webContents.executeJavaScript(
          '(' + getDoubaoVideoTabClickPointScript.toString() + ')()',
          true
        ), windowClosed)
        if (!('value' in pointOperation)) return failUserClosed()
        const clickPoint = pointOperation.value as { ok?: boolean; x?: number; y?: number }
        if (clickPoint.ok && typeof clickPoint.x === 'number' && typeof clickPoint.y === 'number') {
          await sendDoubaoNativeClick(win, clickPoint.x, clickPoint.y)
        }
      } else {
        const openTabOperation = await raceDoubaoOperationWithClose(win.webContents.executeJavaScript('(' + openVideoTabScript.toString() + ')()', true), windowClosed)
        if (!('value' in openTabOperation)) return failUserClosed()
      }
    } catch {
      if (userClosed) return failUserClosed()
    }
    for (let i = 0; i < 8; i++) {
      if (await waitOrAbort(1500)) return abortNow()
      try {
        if (process.platform === 'darwin') {
          const modeOperation = await raceDoubaoOperationWithClose(win.webContents.executeJavaScript(
            '(' + readDurationStateScript.toString() + ')()',
            true
          ), windowClosed)
          if (!('value' in modeOperation)) return failUserClosed()
          const modeState = modeOperation.value as { triggerText?: string }
          if (typeof modeState.triggerText === 'string' && /^自动\s*·\s*\d+\s*s$/i.test(modeState.triggerText.trim())) {
            entered = true
            break
          }
        } else {
          const inspectTabOperation = await raceDoubaoOperationWithClose(win.webContents.executeJavaScript(
            '(' + inspectScript.toString() + ')()',
            true
          ), windowClosed)
          if (!('value' in inspectTabOperation)) return failUserClosed()
          const vv = inspectTabOperation.value as { inputFound?: boolean; inputTag?: string }
          if (vv && vv.inputFound && vv.inputTag === 'div') {
            entered = true
            break
          }
        }
      } catch {
        if (userClosed) return failUserClosed()
      }
    }
  }
  if (process.platform === 'darwin' && !entered) {
    closeWindow('submit-failed', { stage: 'open-video-tab', platform: 'darwin' })
    return fail('macOS 未能进入豆包视频生成模式，已停止自动提交，窗口已保留')
  }
  if (!entered) {
    // Windows 保持既有行为：未确认进入视频生成界面时继续按提示词文本解析生成模式。
  }

  {
    const aborted = abortIfCancelled()
    if (aborted) return aborted
  }
  // 模型：真实 UI 模型选择器（页面无选择器/设置失败均不阻断，继续按提示词发送）
  if (options.model) {
    progress(options, 'apply-model', { model: options.model })
    const modelOperation = await raceDoubaoOperationWithClose(applyDoubaoModel(win, options.model), windowClosed)
    if (!('value' in modelOperation)) return failUserClosed()
    const modelApply = modelOperation.value
    if (process.platform === 'darwin' && !modelApply.ok) {
      closeWindow('submit-failed', { stage: 'apply-model', model: options.model, reason: modelApply.reason || null })
      return fail(`macOS 未能设置指定模型 ${options.model}：${modelApply.reason || '模型选择失败'}，窗口已保留`)
    }
    if (!modelApply.ok) {
      // 模型设置失败：不阻断任务，跳过模型切换，继续发送
    }
  }

  const durationSec = options.durationSec === 10 ? 10 : options.durationSec === 15 ? 15 : 5
  // 时长必须真实生效；否则继续上传会用错误时长生成。
  progress(options, 'apply-duration', { durationSec })
  const durationOperation = await raceDoubaoOperationWithClose(applyDoubaoDuration(win, durationSec), windowClosed)
  if (!('value' in durationOperation)) return failUserClosed()
  const durApply = durationOperation.value
  if (!durApply.ok) {
    closeWindow('submit-failed', { stage: 'apply-duration', durationSec, reason: durApply.reason || null })
    return fail(`未能设置为 ${durationSec} 秒：${durApply.reason || '时长选择失败'}，窗口已保留`)
  }

  // 比例：真实 UI 网格点击；失败时回退文本拼接（页面结构变化时不阻断任务）
  let ratioViaDom = false
  if (options.ratio) {
    const ratioOperation = await raceDoubaoOperationWithClose(applyDoubaoRatio(win, options.ratio), windowClosed)
    if (!('value' in ratioOperation)) return failUserClosed()
    const ratioApply = ratioOperation.value
    if (ratioApply.ok) ratioViaDom = true
  }

  // 参数统一拼进提示词（豆包会从提示词解析）：生成模式 + 比例(兜底) + 配音 + 分辨率 + 单视频约束
  // 时长/比例走真实 UI 后不再拼文本，避免「文本 vs chip」冲突；比例 DOM 失败时才拼文本兜底
  const modeLabel = options.mode === 'img2video' ? '图生视频' : '文生视频'
  const parts: string[] = [options.prompt, modeLabel]
  if (options.ratio && !ratioViaDom) parts.push(options.ratio)
  if (options.audio === 'on') parts.push('带配音')
  else if (options.audio === 'off') parts.push('关闭配音')
  if (options.resolution) parts.push(`分辨率${options.resolution}p`)
  // 单视频约束：置于最后，作为最明确的指令，覆盖 prompt 里列举多个实体导致的「生成多个视频」
  parts.push('仅生成1个视频')
  const submitPrompt = parts.join('，')
  progress(options, 'apply-params', { mode: modeLabel, model: options.model, ratio: options.ratio, ratioViaDom, audio: options.audio, resolution: options.resolution, submitPrompt })

  {
    const aborted = abortIfCancelled()
    if (aborted) return aborted
  }
  // 提交前分别记录页面已有视频和已有失败控件。两类 baseline 独立采集，避免一类读取失败污染另一类判断。
  // 视频 baseline 失败不阻止提交；此时不自动认领结果，窗口保留给既有人工兜底处理。
  const baseline = new Set<string>()
  let baselineReady = false
  let preserveWindowVisible = false
  let failureSignalBaseline: string[] = []
  let failureSignalBaselineReady = false
  try {
    const baselineOperation = await raceDoubaoOperationWithClose(win.webContents.executeJavaScript('(' + extractResultScript.toString() + ')()', true), windowClosed)
    if (!('value' in baselineOperation)) return failUserClosed()
    const pre = baselineOperation.value as {
      vids?: Array<{ src: string }>
      mp4s?: string[]
    }
    for (const v of pre.vids ?? []) if (v.src) baseline.add(v.src)
    for (const m of pre.mp4s ?? []) baseline.add(m)
    baselineReady = true
    trace('baseline-captured', { ready: true, existingVideoCount: baseline.size })
  } catch (e) {
    preserveWindowVisible = true
    trace('baseline-captured', { ready: false, error: e })
    showRiskWindow(win)
    progress(options, 'baseline-unavailable', {
      message: '未能读取提交前的视频记录，将继续提交并保留窗口，不自动认领视频'
    })
  }
  try {
    const failureBaselineOperation = await raceDoubaoOperationWithClose(win.webContents.executeJavaScript(
      '(' + readPageFailureSignalsScript.toString() + ')()',
      true
    ), windowClosed)
    if (!('value' in failureBaselineOperation)) return failUserClosed()
    failureSignalBaseline = Array.isArray(failureBaselineOperation.value) ? failureBaselineOperation.value as string[] : []
    failureSignalBaselineReady = true
    trace('failure-baseline-captured', { ready: true, existingFailureSignalCount: failureSignalBaseline.length })
  } catch (e) {
    trace('failure-baseline-captured', { ready: false, error: e })
  }
  progress(options, 'submit')
  let fillResult: { ok?: boolean; reason?: string } = {}
  const isImg2Video = options.mode === 'img2video'
  if (isImg2Video && (!options.images || options.images.length === 0)) {
    closeWindow('submit-failed', { stage: 'validate-images', reason: 'missing-images' })
    return fail('图生视频需要上传图片')
  }
  let submitNetworkEpoch = 0
  if (isImg2Video) {
    // 图生视频：先上传图片，再在保留图片的编辑器里插入 prompt 并提交
    const dataUrls: string[] = []
    for (const p of options.images ?? []) {
      const d = fileToDataUrl(p)
      if (d) dataUrls.push(d)
    }
    if (dataUrls.length === 0) {
      closeWindow('submit-failed', { stage: 'read-images', reason: 'no-readable-images' })
      return fail('图片读取失败（路径无效或超过 10MB）')
    }
    progress(options, 'upload-images', { count: dataUrls.length })
    const uploadFailureBaselineCount = failureSignalBaseline.filter((signal) => signal === 'upload-retry-visible').length
    const runDoubaoImageUploadAttempt = async (): Promise<{
      detail: unknown
      epoch: number
      ok: boolean
      cancelled: boolean
      networkFailures: DoubaoNetworkFailure[]
    }> => {
      const epoch = await beginDoubaoNetworkOperation(win, 'upload')
      let detail: unknown = null
      try {
        await win.webContents.executeJavaScript('window.__qfUploadCancel = false', true)
        let uploadSettled = false
        const uploadPromise = win.webContents.executeJavaScript(
          '(' + uploadImagesScript.toString() + ')(' +
            JSON.stringify(dataUrls) + ',' +
            failureSignalBaselineReady + ',' +
            uploadFailureBaselineCount + ',' +
            epoch + ',' +
            decideDoubaoUploadReadiness.toString() + ')',
          true
        )
        const abortUploadPromise = (async () => {
          while (!uploadSettled) {
            if (shouldAbortDoubaoUpload(cancelState?.aborted === true, userClosed)) {
              if (!userClosed) {
                try {
                  await win.webContents.executeJavaScript('window.__qfUploadCancel = true', true)
                } catch {}
              }
              return { cancelled: cancelState?.aborted === true, userClosed }
            }
            await sleep(200)
          }
          return null
        })()
        detail = await Promise.race([uploadPromise, abortUploadPromise])
        uploadSettled = true
      } catch {}
      if (!!(detail as { userClosed?: boolean })?.userClosed || userClosed || win.isDestroyed() || win.webContents.isDestroyed()) {
        return {
          detail: { ...(detail && typeof detail === 'object' ? detail : {}), userClosed: true },
          epoch,
          ok: false,
          cancelled: false,
          networkFailures: []
        }
      }
      return {
        detail,
        epoch,
        ok: !!((detail as { ok?: boolean })?.ok),
        cancelled: !!((detail as { cancelled?: boolean })?.cancelled),
        networkFailures: await readDoubaoNetworkFailures(win, 'upload', epoch)
      }
    }

    let uploadResult = await runDoubaoImageUploadAttempt()
    while (!uploadResult.ok) {
      progress(options, 'upload-images-result', uploadResult.detail)
      trace('upload-result', uploadResult.detail)
      if (userClosed || !!(uploadResult.detail as { userClosed?: boolean })?.userClosed) {
        return failUserClosed()
      }
      if (uploadResult.cancelled) {
        closeWindow('cancelled', uploadResult.detail)
        return abortNow()
      }
      if (uploadResult.networkFailures.length > 0) {
        trace('upload-network-failed', { networkFailures: uploadResult.networkFailures })
        closeWindow('upload-check-failed', { uploadDetail: uploadResult.detail, networkFailures: uploadResult.networkFailures })
        return fail('图片上传网络请求失败，窗口已保留，请检查豆包页面和网络后重试')
      }
      if (!(uploadResult.detail as { resyncSuggested?: boolean })?.resyncSuggested) {
        closeWindow('upload-check-failed', { uploadDetail: uploadResult.detail })
        return fail('图片上传失败（豆包界面未确认图片上传完成），窗口已保留，请检查豆包页面后重试')
      }

      showRiskWindow(win)
      const choiceOperation = await raceDoubaoOperationWithClose(dialog.showMessageBox(win, {
        type: 'warning',
        title: '图片同步未完成',
        message: '图片同步未完成，是否重新同步？',
        detail: '重新同步会在当前豆包窗口中清空尚未提交的输入内容和附件，然后重新上传。',
        buttons: ['重新同步', '保留窗口人工处理'],
        defaultId: 0,
        cancelId: 1,
        noLink: true
      }), windowClosed)
      if (!('value' in choiceOperation)) return failUserClosed()
      const choice = choiceOperation.value
      trace('upload-resync-decision', { resync: choice.response === 0 })
      if (choice.response !== 0) {
        closeWindow('upload-check-failed', { uploadDetail: uploadResult.detail, resyncDeclined: true })
        return fail('图片同步未完成，窗口已保留供人工处理')
      }
      if (userClosed || win.isDestroyed() || win.webContents.isDestroyed()) return failUserClosed()
      const cleared = await clearDoubaoUploadDraft(win)
      if (!cleared) {
        closeWindow('upload-check-failed', { stage: 'clear-upload-draft' })
        return fail('重新同步前清理输入区失败，窗口已保留供人工处理')
      }
      progress(options, 'upload-images-resync', { count: dataUrls.length })
      uploadResult = await runDoubaoImageUploadAttempt()
    }
    progress(options, 'upload-images-result', uploadResult.detail)
    trace('upload-result', uploadResult.detail)
    if (failureSignalBaselineReady) {
      try {
        const uploadFailureSignalsOperation = await raceDoubaoOperationWithClose(win.webContents.executeJavaScript(
          '(' + readPageFailureSignalsScript.toString() + ')()',
          true
        ), windowClosed)
        if (!('value' in uploadFailureSignalsOperation)) return failUserClosed()
        const uploadFailureSignals = Array.isArray(uploadFailureSignalsOperation.value) ? uploadFailureSignalsOperation.value as string[] : []
        const newUploadFailure = findNewDoubaoFailureSignal(failureSignalBaseline, uploadFailureSignals)
        if (newUploadFailure === 'upload-retry-visible') {
          trace('upload-page-failed', { signal: newUploadFailure })
          closeWindow('upload-check-failed', { signal: newUploadFailure })
          return fail('豆包页面显示图片上传失败，窗口已保留，请检查后重试')
        }
      } catch (e) {
        if (userClosed) return failUserClosed()
        trace('upload-failure-check-error', { error: e })
      }
    }
    submitNetworkEpoch = await beginDoubaoNetworkOperation(win, 'submit')
    progress(options, 'submit-img2video')
    trace('submit-start', { mode: 'img2video' })
    try {
      const submitOperation = await raceDoubaoOperationWithClose(win.webContents.executeJavaScript(
        '(' + insertPromptAndSubmitScript.toString() + ')(' + JSON.stringify(submitPrompt) + ')',
        true
      ), windowClosed)
      if (!('value' in submitOperation)) return failUserClosed()
      fillResult = submitOperation.value as typeof fillResult
    } catch (e) {
      fillResult = { ok: false, reason: e instanceof Error ? e.message : String(e) }
    }
  } else {
    submitNetworkEpoch = await beginDoubaoNetworkOperation(win, 'submit')
    trace('submit-start', { mode: 'text2video' })
    try {
      const submitOperation = await raceDoubaoOperationWithClose(win.webContents.executeJavaScript(
        '(' + fillAndSubmitScript.toString() + ')(' + JSON.stringify(submitPrompt) + ')',
        true
      ), windowClosed)
      if (!('value' in submitOperation)) return failUserClosed()
      fillResult = submitOperation.value as typeof fillResult
    } catch (e) {
      fillResult = { ok: false, reason: e instanceof Error ? e.message : String(e) }
    }
  }
  trace('prompt-insert-result', fillResult)
  if (!fillResult.ok) {
    closeWindow('submit-failed', fillResult)
    return fail(fillResult.reason || '提示词写入失败，窗口已保留供检查')
  }
  try {
    await sendDoubaoNativeEnter(win)
    trace('submit-result', { ok: true, input: 'native-enter' })
  } catch (e) {
    if (userClosed) return failUserClosed()
    const reason = e instanceof Error ? e.message : String(e)
    trace('submit-result', { ok: false, input: 'native-enter', reason })
    closeWindow('submit-failed', { reason })
    return fail('豆包原生提交失败，窗口已保留供检查')
  }
  const immediateSubmitFailures = await readDoubaoNetworkFailures(win, 'submit', submitNetworkEpoch)
  if (immediateSubmitFailures.length > 0) {
    trace('submit-network-failed', { networkFailures: immediateSubmitFailures })
    closeWindow('submit-failed', { stage: 'submit-network-failed', networkFailures: immediateSubmitFailures })
    return fail('豆包提交网络请求失败，窗口已保留，请在原窗口重发或关闭后重试')
  }
  // 脚本执行期间用户点了停止：即使脚本已跑完，也按中断处理，不再继续（杜绝「点了停止还在生成」）
  {
    const aborted = abortIfCancelled()
    if (aborted) return aborted
  }
  // 提示词已发送：此后不允许再终止（主进程 cancel 会因 submitted=true 拒绝）
  if (cancelState) cancelState.submitted = true

  // 提交后检查风控：verify → 显示窗口交用户；limit → 直接失败
  if (await waitOrAbort(1500)) return abortNow()
  const initialRiskOperation = await raceDoubaoOperationWithClose(readDoubaoRisk(win), windowClosed)
  if (!('value' in initialRiskOperation)) return failUserClosed()
  let risk = initialRiskOperation.value
  if (risk.type === 'limit') {
    closeWindow('rate-limited', { stage: 'post-submit-risk', detail: risk.detail || null })
    return fail('豆包风控/限流：' + (risk.detail || '请稍后再试'))
  }
  let riskMode = false
  let riskSince = 0
  const RISK_TIMEOUT_MS = 900000 // 风控/确认验证等待上限：15 分钟（给足人工确认/修改提示词的时间）
  if (risk.type === 'verify') {
    riskMode = true
    riskSince = Date.now()
    showRiskWindow(win)
    progress(options, 'risk-verify', { message: '豆包要求验证，请在弹出的豆包窗口中完成验证' })
  }

  // 内容政策拒绝：豆包返回侵权/肖像/版权等拒绝文案 → 直接失败（不扣额度）
  let submitCheck: { blockedText?: string | null } = {}
  try {
    const submitCheckOperation = await raceDoubaoOperationWithClose(win.webContents.executeJavaScript(
      '(' + extractResultScript.toString() + ')()',
      true
    ), windowClosed)
    if (!('value' in submitCheckOperation)) return failUserClosed()
    submitCheck = submitCheckOperation.value as typeof submitCheck
  } catch {
    if (userClosed) return failUserClosed()
  }
  if (submitCheck.blockedText) {
    closeWindow('blocked', { stage: 'post-submit-blocked' })
    return failBlocked(submitCheck.blockedText)
  }

  progress(options, 'waiting')
  const maxWaitMs = (options.maxWaitSec ?? 900) * 1000
  const started = Date.now()
  let cardClicked = false
  let doneTicks = 0
  let confirmRequested = false
  let confirmReplied = false
  let final: { videoUrl?: string; posterUrl?: string | null } | null = null

  while (Date.now() - started < maxWaitMs) {
    if (await waitOrAbort(5000)) return abortNow()
    let r: {
      vids?: Array<{ src: string; poster?: string }>
      mp4s?: string[]
      hasDone?: boolean
      blockedText?: string | null
      textTail?: string
    } = {}
    try {
      const extractOperation = await raceDoubaoOperationWithClose(win.webContents.executeJavaScript('(' + extractResultScript.toString() + ')()', true), windowClosed)
      if (!('value' in extractOperation)) return failUserClosed()
      r = extractOperation.value as typeof r
      if (userClosed) return failUserClosed()
    } catch {
      r = {}
    }
    // 风控处理：verify → 弹窗交用户；limit → 失败；用户解决后恢复/隐藏
    let riskTick: { type: string; detail?: string | null } = { type: 'none' }
    try {
      const riskOperation = await raceDoubaoOperationWithClose(readDoubaoRisk(win), windowClosed)
      if (!('value' in riskOperation)) return failUserClosed()
      riskTick = riskOperation.value
    } catch {
      if (userClosed) return failUserClosed()
    }
    if ((riskTick.type === 'verify' || riskTick.type === 'disclaimer') && !riskMode) {
      riskMode = true
      riskSince = Date.now()
      showRiskWindow(win)
      progress(options, 'risk-verify', { message: riskTick.type === 'disclaimer' ? '豆包弹出安全确认，请在弹出的豆包窗口点确认' : '豆包要求验证，请在弹出的豆包窗口中完成验证' })
    }
    if (riskTick.type === 'limit') {
      closeWindow('rate-limited', { stage: 'waiting-risk', detail: riskTick.detail || null })
      return fail('豆包风控/限流：' + (riskTick.detail || '请稍后再试'))
    }
    if (riskMode) {
      if (riskTick.type !== 'verify' && riskTick.type !== 'disclaimer') {
        riskMode = false
        // 风控窗口一旦展示便持续保留，直到明确成功；后续异常可直接交人工接手。
        preserveWindowVisible = true
        progress(options, 'risk-resolved')
      } else if (Date.now() - riskSince > RISK_TIMEOUT_MS) {
        closeWindow('timeout', { stage: 'risk-timeout', waitedMs: Date.now() - riskSince })
        return fail('豆包风控验证未完成，请手动重试')
      }
    }
    // 内容政策拒绝：侵权/肖像/版权 → 直接失败
    if (r.blockedText) {
      closeWindow('blocked', { stage: 'waiting-blocked' })
      return failBlocked(r.blockedText)
    }
    // 豆包可能先接收 Enter，再异步把消息/附件标成发送失败并显示「重发」。
    // 只比较提交前后的失败信号计数，避免历史失败消息误伤本次生成。
    try {
      const failureSignalsOperation = await raceDoubaoOperationWithClose(win.webContents.executeJavaScript(
        '(' + readPageFailureSignalsScript.toString() + ')()',
        true
      ), windowClosed)
      if (!('value' in failureSignalsOperation)) return failUserClosed()
      const currentFailureSignals = Array.isArray(failureSignalsOperation.value) ? failureSignalsOperation.value as string[] : []
      const newFailureSignal = failureSignalBaselineReady
        ? findNewDoubaoFailureSignal(failureSignalBaseline, currentFailureSignals)
        : null
      const submitNetworkFailures = await readDoubaoNetworkFailures(win, 'submit', submitNetworkEpoch)
      if (newFailureSignal || submitNetworkFailures.length > 0) {
        trace('page-send-failed', { signal: newFailureSignal, networkFailures: submitNetworkFailures })
        closeWindow('submit-failed', { stage: 'page-send-failed', signal: newFailureSignal, networkFailures: submitNetworkFailures })
        return fail('豆包页面显示本次消息发送失败，窗口已保留，请在原窗口重发或关闭后重试')
      }
    } catch (e) {
      if (userClosed) return failUserClosed()
      trace('page-send-failure-check-error', { error: e })
    }
    // 豆包在主提示词提交后可能要求二次确认。单段显示原窗口供人工修改/确认；批量才自动追加回复。
    if (!confirmReplied) {
      let needConfirm = false
      try {
        const pageTextOperation = await raceDoubaoOperationWithClose(win.webContents.executeJavaScript(
          '(' + readPageTextScript.toString() + ')()',
          true
        ), windowClosed)
        if (!('value' in pageTextOperation)) return failUserClosed()
        const pageText = pageTextOperation.value as string
        needConfirm = hasConfirmRequestAfterPrompt(pageText, submitPrompt)
      } catch {
        if (userClosed) return failUserClosed()
        needConfirm = false
      }
      if (needConfirm && !confirmRequested) {
        confirmRequested = true
        trace('confirm-requested', { autoConfirm: !!options.autoConfirm })
        if (options.autoConfirm) {
          try {
            const confirmOperation = await raceDoubaoOperationWithClose(win.webContents.executeJavaScript('(' + appendAndSubmitTextScript.toString() + ')(' + JSON.stringify('确认，直接开始生成') + ')', true), windowClosed)
            if (!('value' in confirmOperation)) return failUserClosed()
            const confirmRes = confirmOperation.value as { ok?: boolean; reason?: string } | undefined
            confirmReplied = !!confirmRes?.ok
            trace('confirm-result', { autoConfirm: true, ok: confirmReplied, reason: confirmRes?.reason ?? null })
            if (!confirmReplied) {
              showRiskWindow(win)
              progress(options, 'risk-verify', { message: '自动确认失败，请在窗口中手动确认' })
            } else {
              progress(options, 'waiting', { message: '豆包参数确认已发送，继续等待生成' })
            }
          } catch (e) {
            if (userClosed) return failUserClosed()
            trace('confirm-result', { autoConfirm: true, ok: false, error: e })
            showRiskWindow(win)
            progress(options, 'risk-verify', { message: '自动确认异常，请在窗口中手动确认' })
          }
        } else {
          showRiskWindow(win)
          progress(options, 'risk-verify', { message: '豆包要求确认参数，请在窗口中检查提示词并手动确认' })
          trace('confirm-result', { autoConfirm: false, ok: false, handedToUser: true })
        }
      }
    }
    const newVideo = pickNewVideoResult(baselineReady, baseline, r.vids ?? [], r.mp4s ?? [])
    if (newVideo) {
      final = newVideo
      trace('new-video-detected', { baselineReady, existingVideoCount: baseline.size, source: newVideo.posterUrl ? 'video' : 'mp4' })
      break
    }
    if (r.hasDone) {
      doneTicks += 1
      if (doneTicks >= 2 && !cardClicked) {
        cardClicked = true
        try {
          const cardOperation = await raceDoubaoOperationWithClose(win.webContents.executeJavaScript('(' + clickVideoCardScript.toString() + ')()', true), windowClosed)
          if (!('value' in cardOperation)) return failUserClosed()
        } catch {
          if (userClosed) return failUserClosed()
        }
      }
    } else {
      doneTicks = 0
    }
  }

  if (!final?.videoUrl) {
    closeWindow('timeout', { waitedMs: Date.now() - started })
    return fail('等待超时未取到视频 URL')
  }
  if (userClosed) return failUserClosed()
  closeWindow('success', { waitedMs: Date.now() - started, hasVideoUrl: true })
  attempts.push({ providerId: 'doubao', ok: true })
  return {
    ok: true,
    providerId: 'doubao',
    videoUrl: final.videoUrl,
    posterUrl: final.posterUrl ?? null,
    attempts
  }
}

export async function runDoubaoGeneration(options: DoubaoGenerateOptions): Promise<DoubaoGenerateResult> {
  const partition = options.keyId ? `persist:qf-p:doubao:${options.keyId}` : PARTITION
  const winKey = options.keyId ?? PARTITION
  const existing = openDoubaoWindows.get(winKey)
  const hasExisting = !!existing && !existing.isDestroyed()
  if (!shouldStartDoubaoManagedWindow(hasExisting, doubaoGenerationStarting.has(winKey))) {
    try {
      existing?.show()
      existing?.focus()
    } catch {}
    logGeneration('doubao-window-reused-blocked', {
      accountId: options.keyId ?? null,
      partition,
      hasExisting,
      generationStarting: doubaoGenerationStarting.has(winKey)
    })
    return {
      ok: false,
      providerId: 'doubao',
      error: '该账号已有豆包窗口待处理，请在原窗口处理或关闭后再重试',
      attempts: [{ providerId: 'doubao', ok: false, errorMessage: '该账号已有豆包窗口待处理' }]
    }
  }

  doubaoGenerationStarting.add(winKey)
  try {
    return await runDoubaoGenerationInternal(options)
  } catch (error) {
    const retained = openDoubaoWindows.get(winKey)
    try {
      retained?.show()
      retained?.focus()
    } catch {}
    logGeneration('doubao-unhandled-exception', { accountId: options.keyId ?? null, partition, error })
    return {
      ok: false,
      providerId: 'doubao',
      error: '豆包生成发生未处理异常，窗口已保留，请检查后重试',
      attempts: [{ providerId: 'doubao', ok: false, errorMessage: '豆包生成发生未处理异常' }]
    }
  } finally {
    doubaoGenerationStarting.delete(winKey)
  }
}

/** 打开的豆包窗口引用（keyId → 窗口），供失败现场与「下载最新」共用。 */
function retainGenerationWindow(keyId: string | undefined, generationWindow: BrowserWindow): void {
  const winKey = keyId ?? PARTITION
  openDoubaoWindows.set(winKey, generationWindow)
  generationWindow.on('closed', () => {
    if (openDoubaoWindows.get(winKey) === generationWindow) openDoubaoWindows.delete(winKey)
  })
}

/** 打开豆包页面（供自动化失败时人工兜底）。复用持久化分区登录态；窗口引用保存供后续提取下载。 */
export function openDoubaoPage(keyId?: string): { ok: boolean; error?: string } {
  const partition = keyId ? `persist:qf-p:doubao:${keyId}` : PARTITION
  const winKey = keyId ?? PARTITION
  const existing = openDoubaoWindows.get(winKey)
  if (existing && !existing.isDestroyed()) {
    existing.show()
    existing.focus()
    return { ok: true }
  }
  if (doubaoGenerationStarting.has(winKey)) {
    return { ok: false, error: '该账号的豆包生成窗口正在打开，请稍后再试' }
  }
  const win = new BrowserWindow({
    show: true,
    width: 1280,
    height: 900,
    title: '豆包页面 - FramePilot',
    autoHideMenuBar: true,
    backgroundColor: '#0c0c0c',
    webPreferences: {
      partition,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  })
  win.webContents.setUserAgent(UA)
  win.webContents.setWindowOpenHandler(({ url }) => {
    const decision = decideDoubaoChildWindow(url)
    if (decision === 'focus-main') {
      try {
        win.show()
        win.focus()
      } catch {}
      logGeneration('doubao-child-window-blocked', {
        accountId: keyId ?? null,
        partition,
        reason: 'doubao-main-page'
      })
      return { action: 'deny' }
    }
    if (decision === 'deny') {
      logGeneration('doubao-child-window-blocked', {
        accountId: keyId ?? null,
        partition,
        reason: 'invalid-protocol'
      })
      return { action: 'deny' }
    }
    return { action: 'allow', overrideBrowserWindowOptions: { width: 560, height: 720 } }
  })
  openDoubaoWindows.set(winKey, win)
  win.on('closed', () => {
    if (openDoubaoWindows.get(winKey) === win) openDoubaoWindows.delete(winKey)
  })
  void win.loadURL(DOUBAO_URL)
  return { ok: true }
}

/** 从已打开的豆包窗口提取最新视频 URL（人工看到视频后手动触发下载用）。 */
export async function extractLatestDoubaoVideoUrl(keyId?: string): Promise<{ ok: boolean; videoUrl?: string; error?: string }> {
  const winKey = keyId ?? PARTITION
  const win = openDoubaoWindows.get(winKey)
  if (!win || win.isDestroyed()) return { ok: false, error: '豆包窗口未打开，请先点「打开豆包」' }
  try {
    const r = (await win.webContents.executeJavaScript('(' + extractResultScript.toString() + ')()', true)) as {
      vids?: Array<{ src: string; poster?: string }>
      mp4s?: string[]
    }
    const vids = (r.vids ?? []).filter((v) => /^https?:/.test(v.src))
    const mp4s = (r.mp4s ?? []).filter((m) => /\.mp4([?#]|$)/i.test(m))
    // 取 DOM 顺序最后一条（豆包聊天页最新消息在底部）
    const url = vids[vids.length - 1]?.src || mp4s[mp4s.length - 1]
    if (!url) return { ok: false, error: '页面里没找到视频，请确认视频已生成' }
    return { ok: true, videoUrl: url }
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) }
  }
}

/** 从已打开的豆包窗口提取所有视频 URL（供「选视频」兜底用：用户挑任意一条下载，非只取最后一条）。 */
export async function extractAllDoubaoVideos(keyId?: string): Promise<{ ok: boolean; videos?: Array<{ src: string; poster?: string }>; error?: string }> {
  const winKey = keyId ?? PARTITION
  const win = openDoubaoWindows.get(winKey)
  if (!win || win.isDestroyed()) return { ok: false, error: '豆包窗口未打开，请先点「打开豆包」' }
  try {
    const r = (await win.webContents.executeJavaScript('(' + extractResultScript.toString() + ')()', true)) as {
      vids?: Array<{ src: string; poster?: string }>
      mp4s?: string[]
    }
    const vids = (r.vids ?? []).filter((v) => /^https?:/.test(v.src))
    const mp4s = (r.mp4s ?? []).filter((m) => /\.mp4([?#]|$)/i.test(m))
    // vids 优先（带 poster 缩略图）；mp4s 去重兜底（无 poster）
    const videos = vids.map((v) => ({ src: v.src, poster: v.poster || '' }))
    for (const m of mp4s) {
      if (!videos.some((v) => v.src === m)) videos.push({ src: m, poster: '' })
    }
    if (videos.length === 0) return { ok: false, error: '页面里没找到视频，请确认视频已生成' }
    return { ok: true, videos }
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) }
  }
}
