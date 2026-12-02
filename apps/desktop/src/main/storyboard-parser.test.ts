import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { findStoryboardFiles, parseStoryboardText } from './storyboard'

const oldFormat = `# 《旧格式》全剧分镜提示词

## V001｜旧格式第一段｜00:00—00:15

【场景】
@AS_L01_旧场景

【固定镜头1｜0.00—5.00秒】
动作：
角色A走到桌边，
拿起桌上的杯子。
表演触发：角色A确认杯子仍有余温。

【固定镜头2｜5.00—15.00秒】
动作：角色B抬头回应。

【对白】
｜ROLE_A｜：“Old line.”
`

const jimeng20Format = `# 《即梦标准格式》Seedance 2.0 提示词

**2 段 × 15 秒 · 横版 16:9 · 全能参考**

## S04

### E01-01｜09:45 门外

图片顺序

1. \`DMT_E03_Corridor_v01.png\` · 会议室外走廊的全景构图
2. \`DMT_C03_ChloeNeat_v01.png\` · 玫红西装女士

\`\`\`text
【首镜｜0.5 秒参考图全景】照 @图片1 固定全景，先保持 0.5 秒。

【参考绑定】@图片1 对应走廊；@图片2 对应女士。

【场面】当代欧美真人写实，原走廊室内光线。

【切镜1】女士走向双门，说 {The preview is ready.}。
\`\`\`

---

### E01-02｜取消通知压在下面

图片顺序

1. \`DMT_E12_Boardroom_DoorDry_v01.png\` · 会议室母景
2. [E01-02_椅位参考_西3西4.png](E01-02_椅位参考_西3西4.png) · 椅位参考

\`\`\`text
【首镜｜0.5 秒参考图全景】照 @图片1，从南门朝内拍。

【参考绑定】@图片1 对应会议室；@图片2 对应椅位参考。

【场面】窗侧自然日光，固定房间结构。

【首镜续拍】女士进入会议室。
\`\`\`
`

const newFormat = `# 《新格式》｜全片2段分镜提示词

## 使用与当前状态
说明文字不属于生成任务。

## PLAN1｜制作状态
这个带字母数字编号的说明标题也不属于生成任务。

## E01-V01｜新格式第一段｜00:00—00:15｜15秒

#### 【场景】
@AS_L01_新场景

#### 【固定镜头1｜0.00—6.00秒】
动作链：角色A收回票据。

#### 【固定镜头2｜6.00—15.00秒】
动作链：角色B松手并回应。

#### 【C层｜正式英文对白及发声时间】
- D001｜0.20—2.80秒｜MAYA：First new line.
- D002｜6.20—8.80秒｜NOAH：Second new line.

## E01-V02｜新格式第二段｜00:15—00:30｜15秒

#### 【场景】
@AS_L02_新场景

#### 【固定镜头1｜0.00—15.00秒】
动作链：角色A指出样稿上的名字。

#### 【C层｜正式英文对白及发声时间】
- D003｜1.00—4.00秒｜MAYA：Third new line.
`

describe('parseStoryboardText', () => {
  it('优先解析即梦2.0三级标题、图片顺序和text代码块', () => {
    const shots = parseStoryboardText(jimeng20Format)
    expect(shots).toHaveLength(2)
    expect(shots.map((shot) => ({ id: shot.id, title: shot.title, durationSec: shot.durationSec }))).toEqual([
      { id: 'E01-01', title: '09:45 门外', durationSec: 15 },
      { id: 'E01-02', title: '取消通知压在下面', durationSec: 15 }
    ])
    expect(shots[0].refs).toEqual(['DMT_E03_Corridor_v01', 'DMT_C03_ChloeNeat_v01'])
    expect(shots[1].refs).toEqual(['DMT_E12_Boardroom_DoorDry_v01', 'E01-02_椅位参考_西3西4'])
    expect(shots[0].prompt).toContain('【首镜｜0.5 秒参考图全景】照 @图片1 固定全景')
    expect(shots[0].prompt).toContain('【切镜1】女士走向双门')
    expect(shots[0].prompt).not.toContain('图片顺序')
    expect(shots[0].prompt).not.toContain('```text')
  })

  it('Markdown 图片链接使用链接目标文件名而不是显示文字', () => {
    const text = jimeng20Format.replace(
      '[E01-02_椅位参考_西3西4.png](E01-02_椅位参考_西3西4.png)',
      '[椅位参考](assets/E01-02_椅位参考_西3西4.png)'
    )
    const shots = parseStoryboardText(text)
    expect(shots[1].refs).toEqual(['DMT_E12_Boardroom_DoorDry_v01', 'E01-02_椅位参考_西3西4'])
  })

  it('即梦2.0任一分段缺少标准结构时明确报错而不是静默少段', () => {
    const broken = jimeng20Format.replace('```text\n【首镜｜0.5 秒参考图全景】照 @图片1，从南门朝内拍。', '【首镜】缺少代码围栏')
    expect(() => parseStoryboardText(broken)).toThrow('E01-02')
  })

  it('即梦2.0标题缺少分隔符时明确报错而不是静默少段', () => {
    const broken = jimeng20Format.replace('### E01-02｜取消通知压在下面', '### E01-02 取消通知压在下面')
    expect(() => parseStoryboardText(broken)).toThrow('标题格式错误')
  })

  it('即梦2.0段号必须连续且唯一', () => {
    const skipped = jimeng20Format.replace('### E01-02｜取消通知压在下面', '### E01-03｜取消通知压在下面')
    expect(() => parseStoryboardText(skipped)).toThrow('段号不连续')

    const duplicated = jimeng20Format.replace('### E01-02｜取消通知压在下面', '### E01-01｜取消通知压在下面')
    expect(() => parseStoryboardText(duplicated)).toThrow('段号重复')
  })

  it('即梦2.0保留重复图片的列表位置', () => {
    const repeated = jimeng20Format.replace(
      '2. `DMT_C03_ChloeNeat_v01.png` · 玫红西装女士',
      '2. `DMT_E03_Corridor_v01.png` · 再次绑定同一走廊'
    )
    expect(parseStoryboardText(repeated)[0].refs).toEqual(['DMT_E03_Corridor_v01', 'DMT_E03_Corridor_v01'])
  })

  it('即梦2.0与旧任务标题混合时明确报错', () => {
    const mixed = `${jimeng20Format}\n\n${oldFormat}`
    expect(() => parseStoryboardText(mixed)).toThrow('不能混用')
  })

  it('工作目录自动发现时即梦2.0标准文件优先于旧格式', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'qf-storyboard-'))
    const jimengFile = join(dir, 'seedance.md')
    const oldFile = join(dir, 'old.md')
    try {
      writeFileSync(jimengFile, jimeng20Format, 'utf8')
      writeFileSync(oldFile, newFormat, 'utf8')
      const files = await findStoryboardFiles(dir)
      expect(files[0]).toBe(jimengFile)
      expect(files).toContain(oldFile)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('保留旧 V001 三字段格式的解析行为', () => {
    const shots = parseStoryboardText(oldFormat)
    expect(shots).toHaveLength(1)
    expect(shots[0]).toMatchObject({
      id: 'V001',
      title: '旧格式第一段',
      durationSec: 15,
      actions: ['角色A走到桌边，\n拿起桌上的杯子', '角色B抬头回应']
    })
    expect(shots[0].dialogue).toEqual([{ role: 'ROLE_A', line: 'Old line.' }])
  })

  it('兼容 E01-V01 四字段格式且忽略前置说明章节', () => {
    const shots = parseStoryboardText(newFormat)
    expect(shots).toHaveLength(2)
    expect(shots.map((shot) => shot.id)).toEqual(['E01-V01', 'E01-V02'])
    expect(shots.map((shot) => shot.durationSec)).toEqual([15, 15])
  })

  it('兼容动作链字段和新式对白行', () => {
    const shots = parseStoryboardText(newFormat)
    expect(shots[0].actions).toEqual(['角色A收回票据', '角色B松手并回应'])
    expect(shots[0].dialogue).toEqual([
      { role: 'MAYA', line: 'First new line.' },
      { role: 'NOAH', line: 'Second new line.' }
    ])
    expect(shots[1].actions).toEqual(['角色A指出样稿上的名字'])
    expect(shots[1].dialogue).toEqual([{ role: 'MAYA', line: 'Third new line.' }])
  })

  it('每个 E01-Vxx 段仍只形成一个生成任务，不按内部镜头拆分', () => {
    const shots = parseStoryboardText(newFormat)
    expect(shots).toHaveLength(2)
    expect(shots[0].prompt).toContain('【固定镜头1｜0.00—6.00秒】')
    expect(shots[0].prompt).toContain('【固定镜头2｜6.00—15.00秒】')
  })

  it('内部镜头识别异常时仍以分段标题总时长同步到 15 秒档', () => {
    const text = `## V012｜汤姆的求婚｜全片02:45—03:00.54

【A层｜项目、版本与生成任务】本视频15.54秒，内含四固定镜头，不拆称四次生成。

【固定镜头一｜0.00—2.13秒】动作已完成。
【固定镜头二｜2.13—9.29秒】继续播放。
【固定镜头三｜9.29—13.41秒】人物聆听。
【固定镜头四｜13.41—15.54秒】保持末态。
`
    const shots = parseStoryboardText(text)
    expect(shots).toHaveLength(1)
    expect(shots[0]).toMatchObject({ id: 'V012', durationSec: 15 })
  })

  it('完整量产文件解析为预期任务数', () => {
    const fixture = process.env.QF_STORYBOARD_FIXTURE
    if (!fixture) return
    const shots = parseStoryboardText(readFileSync(fixture, 'utf8'))
    const expectedCount = Number(process.env.QF_STORYBOARD_EXPECTED_COUNT || '43')
    expect(shots).toHaveLength(expectedCount)

    if (/^###\s*E\d+-\d+[｜|]/m.test(readFileSync(fixture, 'utf8'))) {
      expect(shots[0]).toMatchObject({ id: 'E01-01', durationSec: 15 })
      expect(shots[shots.length - 1]?.id).toBe(`E01-${String(expectedCount).padStart(2, '0')}`)
      expect(shots.every((shot) => shot.durationSec === 15 && shot.refs.length > 0)).toBe(true)
      expect(shots.every((shot) => !shot.prompt.includes('图片顺序') && !shot.prompt.includes('```text'))).toBe(true)
      return
    }

    expect(shots[0]).toMatchObject({ id: 'E01-V01', title: '收回私人邀请', durationSec: 15 })
    expect(shots[shots.length - 1]?.id).toBe(`E01-V${String(expectedCount).padStart(2, '0')}`)
    for (const shot of shots) {
      expect(shot.actions).toHaveLength(4)
      expect(shot.actions.every(Boolean)).toBe(true)
      expect(shot.prompt.match(/【[^】]*镜头\d+[^】]*】/g)).toHaveLength(4)
    }
  })
})
