export type DoubaoUploadReadinessDecision =
  | { action: 'ready' }
  | { action: 'wait'; waitMs: number }
  | { action: 'prompt-resync' }

/**
 * 豆包图片上传的动态检测策略。
 *
 * completionObserved 表示本轮已观察到上传完成证据：上传请求成功，或页面曾出现
 * 处理中状态且当前已消失。仅“当前没有处理中 文案”不能证明上传完成。
 * attempt 从 0 开始：首次不稳定等 3 秒，第二次不稳定等 2 秒，
 * 第三次仍不稳定则交由用户决定是否在原窗口重新同步。
 * 该函数会被序列化后注入 WebView，因此必须保持为无外部依赖的纯函数。
 */
export function decideDoubaoUploadReadiness(
  attempt: number,
  completionObserved: boolean,
  pending: boolean,
  acceptedFileCount: number,
  expectedFileCount: number
): DoubaoUploadReadinessDecision {
  if (completionObserved && !pending && acceptedFileCount === expectedFileCount) {
    return { action: 'ready' }
  }
  if (attempt === 0) return { action: 'wait', waitMs: 3000 }
  if (attempt === 1) return { action: 'wait', waitMs: 2000 }
  return { action: 'prompt-resync' }
}
