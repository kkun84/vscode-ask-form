import { evaluate, parse, type Expr, type Scope, type Value } from "./expression.ts"
import { stableHash } from "./hash.ts"
import type { Messages } from "./messages.ts"
import type { ChoiceField, Computed, Field, FormSpec, NumberRangeField, SearchChoiceField, TreeChoiceField, TreeNode } from "./spec.ts"

export type FieldValue = string | number | ReadonlyArray<string> | readonly [number, number]

export type Values = Readonly<Record<string, FieldValue>>

export type Comments = Readonly<Record<string, string>>

export type ComputedValues = Readonly<Record<string, Value | null>>

export interface CompiledForm {
  readonly spec: FormSpec
  readonly key: string
  readonly expressions: ReadonlyMap<string, Expr>
}

export const isMultiple = (field: ChoiceField | SearchChoiceField | TreeChoiceField): boolean => field.multiple === true

export const treeNodes = (nodes: ReadonlyArray<TreeNode>): ReadonlyArray<TreeNode> =>
  nodes.flatMap((node) => [node, ...treeNodes(node.children ?? [])])

export const treeAncestors = (nodes: ReadonlyArray<TreeNode>, values: ReadonlyArray<string>): ReadonlyArray<string> => {
  const found: Array<string> = []

  const walk = (list: ReadonlyArray<TreeNode>, path: ReadonlyArray<string>): void => {
    for (const node of list) {
      if (values.includes(node.value)) {
        found.push(...path)
      }

      walk(node.children ?? [], [...path, node.value])
    }
  }

  walk(nodes, [])

  return [...new Set(found)]
}

const selects = (value: FieldValue | undefined, anyOf: ReadonlyArray<string>): boolean =>
  Array.isArray(value) ? value.some((item) => anyOf.includes(String(item))) : typeof value === "string" && anyOf.includes(value)

export const followUpsOf = (spec: FormSpec): ReadonlyMap<string, ReadonlyArray<Field>> => {
  const groups = new Map<string, Array<Field>>()

  for (const field of spec.fields) {
    if (field.when !== undefined) {
      groups.set(field.when.field, [...(groups.get(field.when.field) ?? []), field])
    }
  }

  return groups
}

export const displayOrder = (spec: FormSpec): ReadonlyArray<Field> => {
  const followUps = followUpsOf(spec)
  const placed = (field: Field): ReadonlyArray<Field> => [field, ...(followUps.get(field.id) ?? []).flatMap((followUp) => placed(followUp))]

  return spec.fields.filter((field) => field.when === undefined).flatMap((field) => placed(field))
}

export const activeFields = (spec: FormSpec, values: Values): ReadonlyArray<Field> => {
  const shown = new Set<string>()

  return displayOrder(spec).filter((field) => {
    const visible = field.when === undefined || (shown.has(field.when.field) && selects(values[field.when.field], field.when.anyOf))

    if (visible) {
      shown.add(field.id)
    }

    return visible
  })
}

const filled = (fields: ReadonlyArray<Field>, values: Values): Values =>
  Object.fromEntries(fields.flatMap((field) => (values[field.id] === undefined ? [] : [[field.id, values[field.id] as FieldValue]])))

export const answerValues = (spec: FormSpec, values: Values): Values => filled(activeFields(spec, values), values)

export const heldFields = (spec: FormSpec, values: Values): ReadonlyArray<string> =>
  activeFields(spec, values)
    .filter((field) => values[field.id] === undefined)
    .map((field) => field.id)

export const commentsFor = (spec: FormSpec, values: Values, comments: Comments): Comments =>
  Object.fromEntries(
    activeFields(spec, values).flatMap((field) => {
      const comment = comments[field.id]?.trim() ?? ""

      return comment === "" ? [] : [[field.id, comment]]
    })
  )

const parseExpressions = (spec: FormSpec): ReadonlyMap<string, Expr> => {
  const expressions = new Map<string, Expr>()

  for (const item of spec.computed ?? []) {
    const result = parse(item.expression)

    if (result.ok) {
      expressions.set(item.id, result.expr)
    }
  }

  return expressions
}

export const prepare = (spec: FormSpec, raw: unknown): CompiledForm => ({
  spec,
  key: stableHash(raw),
  expressions: parseExpressions(spec)
})

const initialValue = (field: Field): FieldValue | undefined => {
  switch (field.type) {
    case "text":
      return field.default ?? ""
    case "number":
      return field.default
    case "choice":
    case "searchChoice":
    case "treeChoice":
      return field.default ?? (isMultiple(field) ? [] : undefined)
    case "textList":
      return field.default ?? []
    case "numberRange": {
      if (field.default === undefined) {
        return undefined
      }

      const [lower = field.min, upper = field.max] = field.default

      return [lower, upper]
    }

    case "date":
    case "time":
    case "ranking":
      return field.default
  }
}

export const initialValues = (spec: FormSpec): Values =>
  Object.fromEntries(
    spec.fields.flatMap((field) => {
      const value = initialValue(field)

      return value === undefined ? [] : [[field.id, value]]
    })
  )

export const unansweredFields = (spec: FormSpec, values: Values, held: ReadonlySet<string> = new Set()): ReadonlyArray<Field> =>
  activeFields(spec, values).filter((field) => values[field.id] === undefined && !held.has(field.id))

const scopeValue = (field: Field, value: FieldValue | undefined): Value | undefined => {
  if (value === undefined) {
    return undefined
  }

  if (
    ((field.type === "choice" || field.type === "searchChoice" || field.type === "treeChoice") && isMultiple(field)) ||
    field.type === "textList"
  ) {
    return Array.isArray(value) ? value.length : undefined
  }

  return Array.isArray(value) ? undefined : (value as Value)
}

export const computeValues = (form: CompiledForm, values: Values): ComputedValues => {
  const scope = new Map<string, Value | undefined>()

  for (const field of activeFields(form.spec, values)) {
    scope.set(field.id, scopeValue(field, values[field.id]))
  }

  return Object.fromEntries(
    (form.spec.computed ?? []).map((item) => {
      const expr = form.expressions.get(item.id)
      const value = expr === undefined ? undefined : evaluate(expr, scope as Scope)
      scope.set(item.id, value)

      return [item.id, value ?? null]
    })
  )
}

const sameValue = (field: Field, a: FieldValue | undefined, b: FieldValue | undefined): boolean => {
  if ((field.type === "ranking" || field.type === "numberRange") && Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((value, index) => value === b[index])
  }

  if (Array.isArray(a) && Array.isArray(b)) {
    const sortedB = b.toSorted()

    return a.length === b.length && a.toSorted().every((value, index) => value === sortedB[index])
  }

  return a === b
}

export interface Answered {
  readonly values: Values
  readonly comments?: Comments
}

export const changedFields = (spec: FormSpec, before: Values, after: Values): ReadonlyArray<string> =>
  activeFields(spec, after)
    .filter((field) => !sameValue(field, before[field.id], after[field.id]))
    .map((field) => field.id)

const affixed = (text: string, prefix: string | undefined, suffix: string | undefined): string => `${prefix ?? ""}${text}${suffix ?? ""}`

export const formatNumber = (value: number, decimals?: number): string =>
  value.toLocaleString(
    "en-US",
    decimals === undefined
      ? { maximumFractionDigits: 4 }
      : {
          minimumFractionDigits: decimals,
          maximumFractionDigits: decimals
        }
  )

const describeRange = (field: NumberRangeField, value: FieldValue, m: Messages): string =>
  Array.isArray(value) ? value.map((bound) => affixed(formatNumber(Number(bound)), field.prefix, field.suffix)).join(m.rangeSeparator) : "—"

const formatDate = (value: string, locale: string): string => {
  const date = new Date(`${value}T00:00:00Z`)

  return Number.isNaN(date.getTime())
    ? value
    : date.toLocaleDateString(locale, { timeZone: "UTC", year: "numeric", month: "2-digit", day: "2-digit", weekday: "short" })
}

const labelsOf = (known: ReadonlyArray<{ readonly value: string; readonly label: string }>, value: FieldValue): ReadonlyArray<string> =>
  (Array.isArray(value) ? value : [value]).map((item) => known.find((node) => node.value === item)?.label ?? String(item))

const joined = (labels: ReadonlyArray<string>, m: Messages): string => (labels.length === 0 ? m.none : labels.join(m.listSeparator))

export const describeValue = (field: Field, value: FieldValue | undefined, m: Messages): string => {
  if (value === undefined) {
    return m.held
  }

  switch (field.type) {
    case "text":
      return typeof value === "string" && value !== "" ? value : m.empty
    case "number":
      return typeof value === "number" ? affixed(formatNumber(value), field.prefix, field.suffix) : "—"
    case "textList":
      return joined(Array.isArray(value) ? value.map(String) : [], m)
    case "numberRange":
      return describeRange(field, value, m)
    case "date":
      return formatDate(String(value), m.locale)
    case "time":
      return String(value)
    case "choice":
    case "searchChoice":
      return joined(labelsOf(field.options, value), m)
    case "treeChoice":
      return joined(labelsOf(treeNodes(field.nodes), value), m)
    case "ranking":
      return labelsOf(field.options, value).join(" → ")
  }
}

export const describeComputed = (item: Computed, value: Value | null | undefined, m: Messages): string => {
  if (value === null || value === undefined) {
    return "—"
  }

  if (typeof value === "number") {
    return affixed(formatNumber(value, item.decimals), item.prefix, item.suffix)
  }

  if (typeof value === "boolean") {
    return value ? m.yes : m.no
  }

  return affixed(value, item.prefix, item.suffix)
}

export interface HeldForm {
  readonly title: string
  readonly fields: ReadonlyArray<Field>
}

const withoutWhen = ({ when: _when, ...field }: Field): Field => field

const heldForm = (spec: FormSpec, held: ReadonlyArray<string>): HeldForm => ({
  title: spec.title,
  fields: displayOrder(spec)
    .filter((field) => held.includes(field.id))
    .map((field) => (field.when === undefined || held.includes(field.when.field) ? field : withoutWhen(field)))
})

export type Outcome =
  | {
      readonly status: "submitted"
      readonly values: Values
      readonly held: ReadonlyArray<string>
      readonly changedByUser: ReadonlyArray<string>
      readonly computed: ComputedValues
      readonly comments?: Comments
      readonly heldForm?: HeldForm
      readonly note?: string
    }
  | { readonly status: "answer_in_chat" }
  | { readonly status: "unavailable" }

export const maxNoteLength = 2000

export const maxCommentLength = 500

export const maxListItems = 20

export const maxListItemLength = 200

const maxCommentPresets = 8

export const appendPreset = (current: string, preset: string): string => {
  const text = current.trim()

  if (text === "") {
    return preset
  }

  return /[\u3000-\u30FF\u4E00-\u9FFF\uFF00-\uFFEF]$/u.test(text) ? `${text}${preset}` : `${text} ${preset}`
}

export const commentPresetsFrom = (input: unknown): ReadonlyArray<string> | undefined =>
  Array.isArray(input)
    ? input
        .filter((item): item is string => typeof item === "string")
        .map((item) => item.trim())
        .filter((item) => item !== "" && item.length <= maxCommentLength)
        .slice(0, maxCommentPresets)
    : undefined

export type Action = "submit" | "chat"

export interface AnswerInput {
  readonly values: Values
  readonly comments?: Comments
  readonly note?: string | undefined
}

export const outcomeFor = (form: CompiledForm, action: Action, answer: AnswerInput): Outcome => {
  switch (action) {
    case "submit": {
      const { values, note } = answer
      const held = heldFields(form.spec, values)
      const comments = commentsFor(form.spec, values, answer.comments ?? {})

      return {
        status: "submitted",
        values,
        held,
        changedByUser: changedFields(form.spec, initialValues(form.spec), values).filter((id) => values[id] !== undefined),
        computed: computeValues(form, values),
        ...(Object.keys(comments).length === 0 ? {} : { comments }),
        ...(held.length === 0 ? {} : { heldForm: heldForm(form.spec, held) }),
        ...(note === undefined ? {} : { note })
      }
    }

    case "chat":
      return { status: "answer_in_chat" }
  }
}

export const outcomeText = (outcome: Outcome): string => {
  const json = JSON.stringify(outcome)

  switch (outcome.status) {
    case "submitted":
      return `The user submitted the form. Treat fields listed in changedByUser as explicit decisions and the rest of values as accepted recommendations. An empty string in values means the user deliberately left that field blank. comments maps field ids to comments the user wrote on those questions: follow each for its field, over the value if they contradict. Fields listed in held have no value: the user did not answer them, and their comment says why or what to do, for example to decide other requirements first, that the question is unclear, to research before deciding, to let you decide, or that the question does not matter. If it asks to decide other requirements first, settle those and then ask again. If it says the question is unclear, explain it better when you ask again. If it asks you to research, research first and ask again with what you found. If it lets you decide, choose a value and tell the user what you chose and why. If it says the question does not matter, drop it. Otherwise do not assume a value; continue with the work that does not depend on it, and when you need one, ask again with this form tool, starting from heldForm (the original definitions of the held fields) and updating it with what you have learned. If note is present, it is a message the user wrote to go with the answers: follow it over any value it contradicts, and use it when it answers a held field. Continue the task.\n${json}`
    case "answer_in_chat":
      return `The user cancelled the form without answering and will respond in the chat instead. End your turn now and wait for the user's next message.\n${json}`
    case "unavailable":
      return `The form was not shown, or was withdrawn while it waited: the user turned on the chat.autoReply setting, so they are not available to answer and will review your work later. Do not ask these questions again in this turn. Continue with the values you recommended as defaults; where you gave no default, use your best judgment and tell the user which assumptions you made.\n${json}`
  }
}
