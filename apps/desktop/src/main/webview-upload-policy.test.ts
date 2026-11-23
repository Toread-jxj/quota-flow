import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { decideDoubaoUploadReadiness } from './doubao-upload-readiness-policy'

function source(): string {
  return readFileSync(resolve(process.cwd(), 'src/main/webview-engine.ts'), 'utf8')
}

describe('豆包图片上传就绪门禁', () => {
  it('第一次检测有完成证据且状态稳定时立即继续，不做固定等待', () => {
    expect(decideDoubaoUploadReadiness(0, true, false, 1, 1)).toEqual({ action: 'ready' })
  })

  it('没有完成证据时不能因为文案暂时为空而提前提交', () => {
    expect(decideDoubaoUploadReadiness(0, false, false, 1, 1)).toEqual({ action: 'wait', waitMs: 3000 })
  })

  it('第一次和第二次不稳定时分别退避3秒和2秒', () => {
    expect(decideDoubaoUploadReadiness(0, false, true, 1, 1)).toEqual({ action: 'wait', waitMs: 3000 })
    expect(decideDoubaoUploadReadiness(1, true, false, 0, 1)).toEqual({ action: 'wait', waitMs: 2000 })
  })

  it('第三次仍不稳定时要求用户决定是否重新同步', () => {
    expect(decideDoubaoUploadReadiness(2, false, true, 1, 1)).toEqual({ action: 'prompt-resync' })
  })

  it('上传失败或未确认完成时，主流程不得进入提示词提交分支', () => {
    const text = source()
    const uploadLoop = text.indexOf('while (!uploadResult.ok) {')
    const submitBranch = text.indexOf("insertPromptAndSubmitScript.toString()")
    expect(uploadLoop).toBeGreaterThan(-1)
    expect(submitBranch).toBeGreaterThan(uploadLoop)
    expect(text.slice(uploadLoop, submitBranch)).toContain("return fail('图片上传失败")
    expect(text.slice(uploadLoop, submitBranch)).toContain("return fail('图片同步未完成")
  })

  it('重新同步复用当前窗口并串行等待上传结果', () => {
    const text = source()
    expect(text).toContain("message: '图片同步未完成，是否重新同步？'")
    expect(text).toContain('await clearDoubaoUploadDraft(win)')
    expect(text).toContain('await runDoubaoImageUploadAttempt(')
    expect(text).toContain('raceDoubaoOperationWithClose(dialog.showMessageBox(win')
    expect(text).toContain("if (!('value' in choiceOperation)) return failUserClosed()")
    expect(text).not.toContain('new BrowserWindow({\n      show: true,\n      width: 1280,\n      height: 900,\n      title: \'图片重新同步\'')
  })

  it('上传期间关窗后不再读取已销毁页面的网络诊断', () => {
    const text = source()
    const closeGuard = text.indexOf("if (!!(detail as { userClosed?: boolean })?.userClosed || userClosed || win.isDestroyed() || win.webContents.isDestroyed())")
    const diagnostics = text.indexOf("readDoubaoNetworkFailures(win, 'upload', epoch)", closeGuard)
    expect(closeGuard).toBeGreaterThan(-1)
    expect(diagnostics).toBeGreaterThan(closeGuard)
  })

  it('重新同步清理必须找到输入区和文件输入并确认文件数归零', () => {
    const text = source()
    expect(text).toContain("if (!editor || inputs.length === 0) return { ok: false }")
    expect(text).toContain("return { ok: inputFileCount === 0, inputFileCount }")
  })

  it('二次确认回复只在明确检测到豆包确认请求后发送', () => {
    const text = source()
    expect(text).toContain('needConfirm = hasConfirmRequestAfterPrompt(pageText, submitPrompt)')
    expect(text).toContain('if (needConfirm && !confirmRequested)')
  })
})
