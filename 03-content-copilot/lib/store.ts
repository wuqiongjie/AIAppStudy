import { randomBytes } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'

import type { FormDefinition, Submission } from './form-contract'

/**
 * 本地 JSON 存储层。业务代码只调这里，不直接碰 fs。
 * 三个工程约束：并发写串行化、原子写、data 目录不入库。
 */

const DATA_DIR = path.join(process.cwd(), 'data')
const FORMS_FILE = path.join(DATA_DIR, 'forms.json')
const SUBMISSIONS_FILE = path.join(DATA_DIR, 'submissions.json')

/** 模块级 Promise 队列：把所有读写串成一条，避免 await 期间交错写导致数据丢失。 */
let queue: Promise<unknown> = Promise.resolve()

function withLock<T>(task: () => Promise<T>): Promise<T> {
  const run = queue.then(task, task)
  queue = run.then(
    () => undefined,
    () => undefined,
  )
  return run
}

async function readJson<T>(file: string): Promise<T[]> {
  try {
    const text = await readFile(file, 'utf8')
    const parsed: unknown = JSON.parse(text)
    return Array.isArray(parsed) ? (parsed as T[]) : []
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
}

async function appendJson<T>(file: string, item: T): Promise<void> {
  await mkdir(DATA_DIR, { recursive: true })
  const items = await readJson<T>(file)
  items.push(item)

  // 先写临时文件再 rename：进程中断也不会留下半截 JSON。
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  await writeFile(tmp, JSON.stringify(items, null, 2), 'utf8')
  await rename(tmp, file)
}

export function newId(prefix: 'form' | 'sub'): string {
  return `${prefix}_${Date.now().toString(36)}_${randomBytes(4).toString('hex')}`
}

export function listForms(): Promise<FormDefinition[]> {
  return withLock(() => readJson<FormDefinition>(FORMS_FILE))
}

export function getForm(id: string): Promise<FormDefinition | null> {
  return withLock(async () => {
    const forms = await readJson<FormDefinition>(FORMS_FILE)
    return forms.find((form) => form.id === id) ?? null
  })
}

export function saveForm(definition: FormDefinition): Promise<void> {
  return withLock(() => appendJson(FORMS_FILE, definition))
}

export function listSubmissions(formId?: string): Promise<Submission[]> {
  return withLock(async () => {
    const all = await readJson<Submission>(SUBMISSIONS_FILE)
    return formId ? all.filter((item) => item.formId === formId) : all
  })
}

export function saveSubmission(submission: Submission): Promise<void> {
  return withLock(() => appendJson(SUBMISSIONS_FILE, submission))
}
