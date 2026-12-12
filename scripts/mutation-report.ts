export interface MutantRecord {
  readonly id: string
  readonly mutatorName?: string
  readonly replacement?: string
  readonly line?: number
  readonly status?: string
  readonly statusReason?: string
  readonly killedBy: ReadonlyArray<string>
}

export interface Finding {
  readonly kind: string
  readonly key?: string
  readonly test?: string
  readonly previousKillers: ReadonlyArray<string>
}

export interface MutationReport {
  readonly comparison: "available" | "unavailable"
  readonly findings: ReadonlyArray<Finding>
  readonly files: ReadonlyMap<string, ReadonlyArray<MutantRecord>>
  readonly touchedTests: ReadonlyArray<string>
  readonly addedTests: ReadonlyArray<string>
  readonly removedTests: ReadonlyArray<string>
}

export type DecodedReport = { readonly report: MutationReport } | { readonly problem: string }

export interface Review {
  readonly lines: ReadonlyArray<string>
  readonly exitCode: 0 | 1
}

interface Annotation {
  readonly level: "error" | "warning" | "notice"
  readonly title: string
  readonly message: string
  readonly file?: string
  readonly line?: number
}

type JsonObject = { readonly [field: string]: unknown }

const schemaVersion = "2"

const isObject = (value: unknown): value is JsonObject => typeof value === "object" && value !== null && !Array.isArray(value)

const text = (value: JsonObject, field: string): string | undefined => {
  const found = value[field]

  return typeof found === "string" ? found : undefined
}

const optional = <Field extends string, Value>(field: Field, value: Value | undefined): Partial<Readonly<Record<Field, Value>>> => {
  const entry: Partial<Record<Field, Value>> = {}

  if (value !== undefined) {
    entry[field] = value
  }

  return entry
}

const startLine = (value: unknown): number | undefined => {
  const start = isObject(value) ? value["start"] : undefined
  const line = isObject(start) ? start["line"] : undefined

  return typeof line === "number" ? line : undefined
}

const strings = (value: unknown): ReadonlyArray<string> => (Array.isArray(value) ? value.filter((item) => typeof item === "string") : [])

const changedTests = (value: unknown): ReadonlyArray<string> =>
  isObject(value) ? [...strings(value["changed"]), ...strings(value["removed"])] : []

const listedTests = (value: unknown, field: string): ReadonlyArray<string> => (isObject(value) ? strings(value[field]) : [])

const selectedTests = (value: unknown): ReadonlyArray<string> =>
  Array.isArray(value) ? value.flatMap((reason) => (isObject(reason) ? strings(reason["tests"]) : [])) : []

const decodeMutant = (value: unknown): ReadonlyArray<MutantRecord> => {
  if (!isObject(value) || typeof value["id"] !== "string") {
    return []
  }

  return [
    {
      id: value["id"],
      ...optional("mutatorName", text(value, "mutatorName")),
      ...optional("replacement", text(value, "replacement")),
      ...optional("line", startLine(value["location"])),
      ...optional("status", text(value, "status")),
      ...optional("statusReason", text(value, "statusReason")),
      killedBy: strings(value["killedBy"])
    }
  ]
}

const decodeFinding = (value: unknown): ReadonlyArray<Finding> => {
  if (!isObject(value) || typeof value["kind"] !== "string") {
    return []
  }

  return [
    {
      kind: value["kind"],
      ...optional("key", text(value, "key")),
      ...optional("test", text(value, "test")),
      previousKillers: strings(value["previousKillers"])
    }
  ]
}

const decodeFiles = (value: JsonObject): ReadonlyMap<string, ReadonlyArray<MutantRecord>> =>
  new Map(
    Object.entries(value).map(([file, entry]) => {
      const mutants = isObject(entry) ? entry["mutants"] : undefined

      return [file, Array.isArray(mutants) ? mutants.flatMap((mutant) => decodeMutant(mutant)) : []]
    })
  )

const describe = (value: unknown) => (value === undefined ? "ありません" : `${JSON.stringify(value)}です`)

export const decodeReport = (value: unknown): DecodedReport => {
  if (!isObject(value)) {
    return { problem: "JSONのオブジェクトではありません。" }
  }

  if (value["schemaVersion"] !== schemaVersion) {
    return { problem: `schemaVersionが${describe(value["schemaVersion"])}。このスクリプトは${schemaVersion}だけを読みます。` }
  }

  const comparison = value["comparison"]
  const findings = value["findings"]
  const files = value["files"]

  if (comparison !== "available" && comparison !== "unavailable") {
    return { problem: `comparisonが${describe(comparison)}。` }
  }

  if (!Array.isArray(findings)) {
    return { problem: "findingsの配列がありません。" }
  }

  if (!isObject(files)) {
    return { problem: "filesのオブジェクトがありません。" }
  }

  return {
    report: {
      comparison,
      findings: findings.flatMap((finding) => decodeFinding(finding)),
      files: decodeFiles(files),
      touchedTests: [...new Set([...changedTests(value["testChanges"]), ...selectedTests(value["selectionReasons"])])],
      addedTests: listedTests(value["testChanges"], "added"),
      removedTests: listedTests(value["testChanges"], "removed")
    }
  }
}

const escapeData = (value: string) => value.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A")

const escapeProperty = (value: string) => escapeData(value).replaceAll(":", "%3A").replaceAll(",", "%2C")

export const formatAnnotation = (annotation: Annotation) => {
  const properties = [
    ...(annotation.file === undefined ? [] : [`file=${escapeProperty(annotation.file)}`]),
    ...(annotation.line === undefined ? [] : [`line=${annotation.line}`]),
    `title=${escapeProperty(annotation.title)}`
  ]

  return `::${annotation.level} ${properties.join(",")}::${escapeData(annotation.message)}`
}

export const failure = (title: string, message: string): Review => ({
  lines: [formatAnnotation({ level: "error", title, message })],
  exitCode: 1
})

export const placeMutant = (report: MutationReport, key: string) => {
  const found = [...report.files]
    .flatMap(([file, mutants]) => mutants.filter((mutant) => mutant.id === key).map((mutant) => ({ file, mutant })))
    .at(0)

  return {
    change: found?.mutant.mutatorName === undefined ? "" : `(${found.mutant.mutatorName}で${found.mutant.replacement ?? ""}に置き換え)`,
    place: { ...optional("file", found?.file), ...optional("line", found?.mutant.line) }
  }
}

const regressionTitle = "テストが弱くなった"
const noKillsTitle = "何も検出しない新しいテスト"
const gapTitle = "テストが検出できないミュータント"

const regression = (report: MutationReport, finding: Finding): Annotation => {
  const key = finding.key ?? ""
  const { change, place } = placeMutant(report, key)
  const killers = finding.previousKillers.length === 0 ? "テスト" : finding.previousKillers.map((killer) => `「${killer}」`).join("、")

  return {
    level: "error",
    title: regressionTitle,
    message: `変わっていないコードのミュータント${key}${change}を、前は${killers}が検出していましたが、今はどのテストも検出しません。mutator acceptで通さないでください。弱めたアサーションや消したテストを戻すか、同じ振る舞いを確かめるテストを足してください。`,
    ...place
  }
}

const testFile = (test: string) => {
  const at = test.indexOf("#")

  return at <= 0 ? {} : { file: test.slice(0, at) }
}

const noKills = (finding: Finding): Annotation => {
  const test = finding.test ?? ""

  return {
    level: "warning",
    title: noKillsTitle,
    message: `${test}は、測ったミュータントを1つも検出しません。アサーションを確かめてください。`,
    ...testFile(test)
  }
}

const removedTitle = "テストを消した"
const retitledTitle = "テストの題が変わったか、テストを消した"

const splitTest = (test: string) => {
  const at = test.indexOf("#")

  return at <= 0 ? { file: "", name: test } : { file: test.slice(0, at), name: test.slice(at + 1) }
}

const quote = (tests: ReadonlyArray<string>) => tests.map((test) => `「${test}」`).join("、")

const removedTest = (test: string, newcomers: ReadonlyArray<string>): Annotation =>
  newcomers.length === 0
    ? {
        level: "warning",
        title: removedTitle,
        message: `${test}を消しました。消したテストが検出していたミュータントは、他のテストも検出しているので、失敗にはしません。意図した削除かを、人が確かめてください。`,
        ...testFile(test)
      }
    : {
        level: "warning",
        title: retitledTitle,
        message: `${test}が無くなり、同じファイルに${quote(newcomers)}が増えました。題を変えただけなら問題ありません。消したのなら、検出していたミュータントは他のテストも検出しているので失敗にはしませんが、意図した削除かを、人が確かめてください。`,
        ...testFile(test)
      }

const removedTests = (report: MutationReport, renames: ReadonlyMap<string, string>): ReadonlyArray<Annotation> => {
  const added = new Set(report.addedTests)

  const killers = new Set(
    report.findings.filter((finding) => finding.kind === "detectionRegression").flatMap((finding) => finding.previousKillers)
  )

  const movedTo = (test: string) => {
    const { file, name } = splitTest(test)

    return file === "" ? "" : `${renames.get(file) ?? file}#${name}`
  }

  const moved = new Set(report.removedTests.map((test) => movedTo(test)).filter((test) => added.has(test)))

  return report.removedTests
    .filter((test) => !moved.has(movedTo(test)) && !killers.has(test))
    .map((test) => {
      const { file } = splitTest(test)
      const place = renames.get(file) ?? file

      return removedTest(
        test,
        report.addedTests.filter((other) => file !== "" && !moved.has(other) && splitTest(other).file === place)
      )
    })
}

const guide = "node_modules/@mizchi/mutator/skills/mutation-test-loop/SKILL.md"

const gap = (report: MutationReport, finding: Finding): Annotation => {
  const key = finding.key ?? ""
  const { change, place } = placeMutant(report, key)

  return {
    level: "warning",
    title: gapTitle,
    message: `ミュータント${key}${change}は、どのテストも検出しません。テストが足りないのか、コードが要らないのかを見直してください。テストを足すときは、呼び出す側から見える振る舞いを確かめます。どんな入力でも振る舞いが変わらないミュータントだけをmutator acceptで記録します。手順は${guide}にあります。`,
    ...place
  }
}

const unmeasured: Annotation = {
  level: "error",
  title: "比べる基準を使えなかった",
  message:
    "mutatorが比べる基準(変更前のコミットで全件を実行した結果)を使えなかったため、テストが弱くなったかを確かめられません。基準と今とで、Node.jsの版、package.json、ロックファイル、tsconfig.json、pnpm-workspace.yaml、Vitestの設定、mutatorの設定のどれかが違います。基準はpnpm mutation:diff(scripts/mutation-diff.sh)で作ってください。そのうえで起きるなら、scripts/mutation-diff.shが基準へ写すファイルが足りません。"
}

const settings: ReadonlySet<string> = new Set([
  "mutator.config.ts",
  "mutator.config.mts",
  "mutator.config.mjs",
  "mutator.config.js",
  "mutator.config.json",
  "mutator.accepted.json",
  "vitest.mutation.config.ts"
])

const judges: ReadonlySet<string> = new Set(["scripts/vitest-files.ts", "package.json", "lefthook.yml"])

const isJudge = (file: string) =>
  judges.has(file) ||
  file.startsWith(".github/workflows/") ||
  (/^scripts\/mutation-[^/]+$/.test(file) && !/\.(test|spec)\.[^/]+$/.test(file))

const isTsconfig = (file: string) => /^tsconfig[^/]*\.json$/.test(file)

const settingTitle = (file: string, testSetup: boolean) =>
  testSetup
    ? "テストの設定か準備のファイルが変わった"
    : isJudge(file)
      ? "判定のスクリプトか呼び出し方が変わった"
      : isTsconfig(file)
        ? "TypeScriptの設定が変わった"
        : "ミューテーションテストの設定が変わった"

const settingMessage = (file: string, testSetup: boolean) =>
  testSetup
    ? `${file}が変わりました。テストを集める範囲を狭めていないか、アサーションを無力化していないかを、人が確かめてください。ミューテーションテストの判定では見つけられません。`
    : isJudge(file)
      ? `${file}が変わりました。テストが弱くなったかの判定を緩めたり、呼ばないようにしたりしていないかを、人が確かめてください。`
      : isTsconfig(file)
        ? `${file}が変わりました。型の検査で外れるミュータントが変わります。外れたミュータントは分岐点の設定に戻して数え直しますが、検査する範囲が狭まっていないかを確かめてください。`
        : `${file}が変わりました。検査する範囲が狭まっていないか、動作の変わる壊し方を記録していないかを確かめてください。`

const settingWarning = (file: string, testSetup: boolean) =>
  formatAnnotation({ level: "warning", title: settingTitle(file, testSetup), file, message: settingMessage(file, testSetup) })

export const reviewSettingChanges = (
  changedFiles: ReadonlyArray<string>,
  testSetupFiles: ReadonlyArray<string> = []
): ReadonlyArray<string> => [
  ...testSetupFiles.flatMap((file) => (changedFiles.includes(file) ? [settingWarning(file, true)] : [])),
  ...changedFiles
    .filter((file) => (settings.has(file) || isJudge(file) || isTsconfig(file)) && !testSetupFiles.includes(file))
    .toSorted()
    .map((file) => settingWarning(file, false))
]

export interface Scope {
  readonly tests: ReadonlyArray<string>
  readonly sources: ReadonlyArray<string>
}

const dropped = (
  before: ReadonlyArray<string>,
  after: ReadonlyArray<string>,
  renames: ReadonlyMap<string, string>,
  exists: (file: string) => boolean
) =>
  before.flatMap((original) => {
    const file = renames.get(original) ?? original

    return !after.includes(file) && exists(file) ? [file] : []
  })

export const reviewScope = (
  base: Scope,
  current: Scope,
  renames: ReadonlyMap<string, string>,
  exists: (file: string) => boolean
): Review => {
  const tests = dropped(base.tests, current.tests, renames, exists).map((file) =>
    formatAnnotation({
      level: "error",
      title: "テストファイルを集めなくなった",
      file,
      message: `${file}は、分岐点のVitestの設定では集めていましたが、今の設定では集めません。ファイルは残っているので、テストを外して弱めた変更として失敗にします。Vitestのinclude、exclude、projectsを戻してください。`
    })
  )

  const sources = dropped(base.sources, current.sources, renames, exists).map((file) =>
    formatAnnotation({
      level: "error",
      title: "ミューテーションテストの対象から外れた",
      file,
      message: `${file}は、分岐点のmutatorの設定では対象でしたが、今の設定では対象外です。ファイルは残っているので、検査を外して弱めた変更として失敗にします。mutator.config.jsonのinclude、excludeを戻してください。`
    })
  )

  return { lines: [...tests, ...sources], exitCode: tests.length + sources.length === 0 ? 0 : 1 }
}

export const reviewFindings = (report: MutationReport, renames: ReadonlyMap<string, string> = new Map()): Review => {
  if (report.comparison === "unavailable") {
    return { lines: [formatAnnotation(unmeasured)], exitCode: 1 }
  }

  const regressed = report.findings.filter((finding) => finding.kind === "detectionRegression")
  const regressedKeys = new Set(regressed.map((finding) => finding.key))
  const regressions = regressed.map((finding) => regression(report, finding))
  const idle = report.findings.filter((finding) => finding.kind === "newTestNoKills").map((finding) => noKills(finding))

  const gaps = report.findings
    .filter((finding) => finding.kind === "mutationGap" && !regressedKeys.has(finding.key))
    .map((finding) => gap(report, finding))

  return {
    lines: [...regressions, ...idle, ...gaps, ...removedTests(report, renames)].map((annotation) => formatAnnotation(annotation)),
    exitCode: regressions.length === 0 ? 0 : 1
  }
}

const annotationPattern = /^::(error|warning|notice)(?: ([^:]*))?::/

const titleOf = (properties: string) =>
  (properties.split(",").find((property) => property.startsWith("title=")) ?? "")
    .slice("title=".length)
    .replaceAll("%2C", ",")
    .replaceAll("%3A", ":")
    .replaceAll("%0A", "\n")
    .replaceAll("%0D", "\r")
    .replaceAll("%25", "%")

const count = (list: ReadonlyArray<{ readonly title: string }>, title: string) =>
  list.filter((annotation) => annotation.title === title).length

export const summarize = (output: string, failed: boolean): Review => {
  const annotations = output.split("\n").flatMap((line) => {
    const found = annotationPattern.exec(line)

    return found === null ? [] : [{ level: found[1] ?? "", title: titleOf(found[2] ?? "") }]
  })

  const unexplained = failed && !annotations.some((annotation) => annotation.level === "error")
  const errors = annotations.filter((annotation) => annotation.level === "error")
  const warnings = annotations.filter((annotation) => annotation.level === "warning")
  const idle = count(warnings, noKillsTitle)
  const gaps = count(warnings, gapTitle)
  const removed = count(warnings, removedTitle)

  return {
    lines: [
      ...(unexplained
        ? [
            formatAnnotation({
              level: "error",
              title: "判定が失敗した",
              message: "判定のスクリプトが、注釈を出さずに失敗しました。上の出力を確かめてください。"
            })
          ]
        : []),
      `判定の結果: 失敗 ${errors.length + (unexplained ? 1 : 0)}件(うちテストが弱くなった箇所 ${count(errors, regressionTitle)}件)、警告 ${warnings.length}件(うち何も検出しない新しいテスト ${idle}件、テストが検出できないミュータント ${gaps}件、消したテスト ${removed}件、人が確かめる変更 ${warnings.length - idle - gaps - removed}件)`
    ],
    exitCode: failed || errors.length > 0 ? 1 : 0
  }
}
